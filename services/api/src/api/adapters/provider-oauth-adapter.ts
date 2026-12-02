import {
  ProviderOAuthStore,
  type ProviderOAuthLink, type StoreContainer,
} from "@vibe-tavern/db";
import { PROVIDER_AUTH_KIND } from "@vibe-tavern/domain";
import { type ProviderOAuthLinkSummary, type ProviderOAuthStatus } from "@vibe-tavern/api-contracts";
import { DomainError, conflict, internal, notFound, validation } from "../../shared/errors.js";
import { OpenAiPlanOAuthError, createOpenAiPlanOAuthFlowManager } from "../../domain/providers/siwc/openai-plan-oauth.js";
import { createOpenAiPlanTokenManager, timerDelay } from "../../domain/providers/siwc/openai-plan-tokens.js";
import { createOpenAiPlanInvocation, OpenAiPlanInvocationError, type OpenAiPlanInvocation } from "../../domain/providers/siwc/openai-plan-invocation.js";
import { createOpenAiPlanCatalog, getActiveOpenAiPlanCatalog, listPlanModelsForBinding, setActiveOpenAiPlanCatalog } from "../../domain/providers/siwc/openai-plan-models.js";
import { createProviderOAuthVault, type ProviderOAuthCredentialRecord, type ProviderOAuthVault } from "../../domain/providers/siwc/provider-oauth-vault.js";
import { ProviderOAuthAccountError, createProviderOAuthAccountService } from "../../domain/providers/siwc/provider-oauth-account-service.js";
import { getActiveOpenAiPlanInvocation, setActiveOpenAiPlanInvocation } from "../../infrastructure/ai/provider-execution-types.js";
import type { ProviderOAuthRuntimeApi } from "../contract/provider-oauth-api.js";
import type { SiwcHeadlessRuntime } from "../../domain/providers/siwc/helper-headless-runtime.js";
import { createSiwcLocalHelper } from "../../domain/providers/siwc/helper-local-runtime.js";
import { createSiwcHelperProviderOperations } from "../../domain/providers/siwc/helper-provider-events.js";
import { createSiwcHelperTransportFetch } from "../../infrastructure/ai/helper-plan-model.js";
import { resolveProviderFetchForProfile } from "../../domain/providers/provider-fetch-factory.js";

/**
 * The SO-24 composition of the ChatGPT-plan sign-in slice: this adapter owns
 * the ONLY construction of the SO-21 vault, SO-22 flow manager, and SO-23
 * account service in the runtime, binds them to the real stores, and exposes
 * the typed `providerOAuth` members the routes consume.
 *
 * Layering: the flow manager already owns flow custody (owner identity,
 * server-owned expiry, one terminal result, listener cleanup, final
 * ownership check before any credential write); the account service already
 * owns serialized sign-out with bounded revocation; the vault already owns
 * protected install-local storage. What this adapter adds is exactly the
 * composition-root duty SO-22 left to SO-24 — the token-free registration
 * persistence around the commit seam (`commitRegistration`: metadata write,
 * signed-in marking, and the display-label/consent summary the terminal
 * status reports) and the store-backed projections for the sanitized status.
 *
 * The sign-in device and headless role advertise only the capabilities they compose.
 */
export interface ProviderOAuthAdapterDeps {
  readonly stores: StoreContainer;
  /** The server's data directory; the vault owns `<dataDir>/local-provider-auth`. */
  readonly dataDir: string;
  /** In this mode the runtime must never construct the local OAuth stack. */
  readonly headless?: SiwcHeadlessRuntime;
  /** Epoch-millisecond clock; injectable for tests, wall clock in production. */
  readonly clock?: () => number;
  /** All OpenAI discovery/JWKS/token traffic goes through here; injectable
   * for tests (the no-network rule), global fetch in production. */
  readonly fetch?: typeof fetch;
  /** Protected credential storage; injectable for tests, the real
   * owner-only install-local vault in production. */
  readonly vault?: ProviderOAuthVault;
}

/** The composed slice plus the runtime-lifecycle teardown the composition
 * root registers (the flow manager's loopback listeners must not outlive the
 * process). The RuntimeApi member itself stays the narrow contract. */
export type ProviderOAuthAdapterInstance = ProviderOAuthRuntimeApi & { readonly dispose: () => Promise<void> };

export function createProviderOAuthAdapter(deps: ProviderOAuthAdapterDeps): ProviderOAuthAdapterInstance {
  if (deps.headless) return createHeadlessOAuthAdapter(deps.headless);
  const oauth = new ProviderOAuthStore(deps.stores.db);
  const vault = deps.vault ?? createProviderOAuthVault(deps.dataDir);
  const clock = deps.clock ?? (() => Date.now());
  const fetchSeam = deps.fetch ?? globalFetchSeam();
  const authorizeCredential = async (credential: ProviderOAuthCredentialRecord): Promise<boolean> => {
    const row = await oauth.getRegistration(credential.registrationId);
    return row !== null && row.signedOutAt === null && row.issuer === credential.issuer
      && row.subject === credential.subject && row.clientId === credential.clientId;
  };
  const tokens = createOpenAiPlanTokenManager({ vault, authorizeCredential, clock, fetch: fetchSeam, delay: timerDelay });
  const flows = createOpenAiPlanOAuthFlowManager({
    vault, clock, fetch: fetchSeam,
    runAccountExclusive: tokens.runExclusively,
    markSignedIn: (accountId) => oauth.markRegistrationSignedIn(accountId),
    // Re-login facts: the retained issued client ID and subject, regardless
    // of signed-out state — the registration is retained precisely so a
    // future sign-in can reuse it (never another client's token set).
    findRegistration: async (accountId) => {
      const row = await oauth.getRegistration(accountId);
      return row === null ? null : { clientId: row.clientId, subject: row.subject, email: row.email };
    },
    commitRegistration: async (write) => {
      // The flow owns the token write and only marks the registration signed
      // in after the credential is committed inside the same account queue.
      await oauth.saveRegistration({
        id: write.accountId, issuer: write.issuer, subject: write.subject,
        clientId: write.clientId, email: write.email,
        displayLabel: write.email ?? "ChatGPT account",
      });
      const row = await oauth.getRegistration(write.accountId);
      return {
        displayLabel: row?.displayLabel ?? write.email ?? "ChatGPT account",
        backgroundConsent: row !== null && row.backgroundConsentAt !== null,
        welcomeAcknowledged: row !== null && row.welcomeAcknowledgedAt !== null,
      };
    },
  });
  const accountOps = createProviderOAuthAccountService({
    vault, tokens, authorizeCredential,
    listRegistrations: async () => (await oauth.listRegistrations()).map((row) => ({
      accountId: row.id,
      email: row.email,
      displayLabel: row.displayLabel,
      signedOut: row.signedOutAt !== null,
      backgroundConsent: row.backgroundConsentAt !== null,
      welcomeAcknowledged: row.welcomeAcknowledgedAt !== null,
    })),
    markRegistrationSignedOut: (accountId) => oauth.markRegistrationSignedOut(accountId),
    countAccountProfiles: async (accountId) => {
      const profiles = await deps.stores.providers.listAll();
      return profiles.filter((row) => row.authorization?.authKind === PROVIDER_AUTH_KIND.chatgptPlan
        && row.authorization.planBinding.kind === "local"
        && row.authorization.planBinding.accountId === accountId).length;
    },
    countAccountLinks: async (accountId) => (await oauth.listLinks())
      .filter((row) => row.localAccountId === accountId && row.revokedAt === null).length,
  });

  // SO-32: this is the ONE process plan transport. The invocation seam keeps
  // credential materialization inside SO-31's private boundary over THIS
  // composition's token manager and account cancel registry; the provider
  // executors resolve it through the process seam for calls that carry no
  // explicit per-call transport (the setProviderFetchFactory startup pattern).
  // Install/uninstall is lifecycle-symmetric: dispose uninstalls OUR OWN
  // transport only, so a stale dispose can never clear a newer composition's
  // install and the shared test process never inherits a stale transport.
  const planInvocation = createOpenAiPlanInvocation({
    getAccessToken: (accountId) => tokens.getAccessToken(accountId),
    calls: accountOps.calls,
  });
  setActiveOpenAiPlanInvocation(planInvocation);

  // SO-35: the ONE process plan catalog, composed over the same token
  // manager, account-service readiness facts (the ONE readiness derivation),
  // cancel registry, and fetch seam — the authorized `/models` surface for
  // the provider orchestrator/adapter. Refusals happen inside the catalog
  // before any request, so an unopened or identity-only binding never
  // reaches OpenAI.
  const planCatalog = createOpenAiPlanCatalog({
    listAccounts: () => accountOps.listAccounts(),
    getAccessToken: (accountId) => tokens.getAccessToken(accountId),
    baseFetch: fetchSeam,
    calls: accountOps.calls,
  });
  setActiveOpenAiPlanCatalog(planCatalog);
  const helperLocal = createSiwcLocalHelper({
    dataDir: deps.dataDir, oauth, listAccounts: accountOps.listAccounts,
    calls: accountOps.calls, runAccountExclusive: tokens.runExclusively,
    operations: createSiwcHelperProviderOperations({ invocation: planInvocation, catalog: planCatalog, fetch: fetchSeam }),
  });

  return {
    helperLocal,
    dispose: () => {
      helperLocal.close();
      if (getActiveOpenAiPlanInvocation() === planInvocation) setActiveOpenAiPlanInvocation(undefined);
      if (getActiveOpenAiPlanCatalog() === planCatalog) setActiveOpenAiPlanCatalog(undefined);
      return flows.closeAll();
    },
    status: async () => {
      const [accounts, links] = await Promise.all([accountOps.listAccounts(), oauth.listLinks()]);
      return {
        capabilities: PROVIDER_OAUTH_CAPABILITIES,
        accounts: await Promise.all(accounts.map(async (account) => account.readiness === "needs_sign_in" ? account : {
          ...account, signOutImpact: await accountOps.describeSignOut(account.accountId),
        })),
        links: links.map((row) => toLinkSummary(row, helperLocal.isConnected(row.id) &&
          accounts.some((account) => account.accountId === row.localAccountId && account.readiness === "ready"))),
      };
    },
    listDraftModels: async (binding) => listPlanModelsForBinding(binding, planCatalog, await resolveProviderFetchForProfile({ proxyMode: "inherit", proxyId: null })),
    startLogin: (owner, accountId) => flows.startSignIn({ owner, accountId }).catch(fail),
    flowStatus: (flowId, owner) => flows.getStatus(flowId, owner).catch(fail),
    cancelLogin: (flowId, owner) => flows.cancel(flowId, owner).catch(fail),
    launchTarget: (flowId, owner) => flows.launchSignIn(flowId, owner).catch(fail),
    signOut: async (accountId) => {
      await flows.cancelForAccount(accountId);
      return accountOps.signOut(accountId).catch(fail);
    },
    acknowledgeWelcome: async (accountId) => {
      await requireRegistration(oauth, accountId);
      await oauth.acknowledgeRegistrationWelcome(accountId);
      const row = await oauth.getRegistration(accountId);
      // The store only acknowledges signed-in registrations; a signed-out or
      // concurrently signed-out account must not read as acknowledged.
      if (row === null || row.welcomeAcknowledgedAt === null) {
        throw conflict("The welcome acknowledgment requires a signed-in account.");
      }
      return { acknowledged: true };
    },
    setBackgroundConsent: async (binding, allowed) => {
      if (binding.kind === "local") {
        const existing = await oauth.getRegistration(binding.accountId);
        if (existing === null) throw unknownAccount();
        // Enabling requires a signed-in registration (store-verified); clearing
        // always works, so a stale consent never survives a sign-out.
        if (allowed && (await oauth.setRegistrationBackgroundConsent(binding.accountId, true)) === null) {
          throw conflict("Background use requires a signed-in account.");
        }
        if (!allowed) await oauth.setRegistrationBackgroundConsent(binding.accountId, false);
      } else {
        const existing = await oauth.getLink(binding.linkId);
        if (existing === null) throw unknownLink();
        if (allowed && (await oauth.setLinkBackgroundConsent(binding.linkId, true)) === null) {
          throw conflict("Background use requires an unrevoked helper link.");
        }
        if (!allowed) await oauth.setLinkBackgroundConsent(binding.linkId, false);
      }
      return { planBinding: binding, allowed };
    },
  };
}

function createHeadlessOAuthAdapter(helper: SiwcHeadlessRuntime): ProviderOAuthAdapterInstance {
  const invocation: OpenAiPlanInvocation = {
    transportFetch: () => { throw new OpenAiPlanInvocationError("needs_sign_in"); },
    helperTransportFetch: (linkId) => createSiwcHelperTransportFetch(linkId, helper.generate),
  };
  setActiveOpenAiPlanInvocation(invocation);
  setActiveOpenAiPlanCatalog(helper.catalog);
  const directUnavailable = (): never => {
    throw conflict("ChatGPT sign-in is not available on a headless Vibe Tavern. Connect an authorized local helper instead.");
  };
  return {
    helperHeadless: helper,
    dispose: () => {
      if (getActiveOpenAiPlanInvocation() === invocation) setActiveOpenAiPlanInvocation(undefined);
      if (getActiveOpenAiPlanCatalog() === helper.catalog) setActiveOpenAiPlanCatalog(undefined);
      return helper.close();
    },
    status: async () => ({
      capabilities: { directSignIn: false, localHelper: false, headlessPairing: true },
      accounts: [], links: await helper.listLinks(),
    }),
    listDraftModels: (binding) => listPlanModelsForBinding(binding, helper.catalog),
    startLogin: directUnavailable, flowStatus: directUnavailable, cancelLogin: directUnavailable,
    launchTarget: directUnavailable, signOut: directUnavailable, acknowledgeWelcome: directUnavailable,
    setBackgroundConsent: async (binding, allowed) => {
      if (binding.kind !== "helper") return directUnavailable();
      await helper.setBackgroundConsent(binding.linkId, allowed);
      return { planBinding: binding, allowed };
    },
  };
}

/** The capability surface of the sign-in device (adapter-owned). */
const PROVIDER_OAUTH_CAPABILITIES: ProviderOAuthStatus["capabilities"] = {
  directSignIn: true,
  localHelper: true,
  headlessPairing: false,
};

/** The late-bound global fetch as a `typeof fetch` value: Bun's fetch type
 * carries the `preconnect` namespace member, which a bare delegation arrow
 * loses — carry it explicitly (the test-fetch-seam / completion-model
 * pattern, cast-free). Late-bound so a later seam install is honored. */
function globalFetchSeam(): typeof fetch {
  return Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => globalThis.fetch(input, init),
    { preconnect: globalThis.fetch.preconnect },
  );
}

/** The sanitized helper-link projection: alias as the display label, the
 * store's revocation marker as readiness, and the consent marker as stored. */
function toLinkSummary(row: ProviderOAuthLink, connected: boolean): ProviderOAuthLinkSummary {
  return {
    linkId: row.id,
    displayLabel: row.alias,
    readiness: row.revokedAt !== null ? "helper_revoked" : connected ? "ready" : "helper_offline",
    backgroundConsent: row.backgroundConsentAt !== null,
  };
}

async function requireRegistration(oauth: ProviderOAuthStore, accountId: string): Promise<void> {
  if ((await oauth.getRegistration(accountId)) === null) throw unknownAccount();
}

function unknownAccount(): DomainError {
  return notFound("Provider OAuth account", "No saved OpenAI plan account matches this identifier.");
}

function unknownLink(): DomainError {
  return notFound("Provider OAuth helper link", "No saved helper link matches this identifier.");
}

/** Domain custody errors become the app-level DomainError vocabulary; an
 * unknown error propagates unchanged to the generic handler. The messages
 * are the domain modules' own fixed, credential-free wording — one source. */
function fail(error: unknown): never {
  if (error instanceof OpenAiPlanOAuthError) {
    if (error.code === "flow_not_found") throw notFound("Provider OAuth flow", error.message);
    if (error.code === "account_not_found") throw unknownAccount();
    if (error.code === "invalid_request") throw validation(error.message);
    throw internal(error.message);
  }
  if (error instanceof ProviderOAuthAccountError) {
    if (error.code === "account_not_found") throw unknownAccount();
    throw internal(error.message);
  }
  throw error;
}

/**
 * The fail-closed slice for processes that compose `RuntimeApiAdapter`
 * without the sign-in runtime (lifecycle-only test harnesses): every member
 * refuses with a 500-shaped DomainError instead of silently misbehaving.
 */
export function createUnavailableProviderOAuthApi(reason: string): ProviderOAuthRuntimeApi {
  const refuse = (): never => {
    throw internal(`The provider OAuth slice is not available in this process: ${reason}`);
  };
  return {
    status: () => refuse(),
    listDraftModels: () => refuse(),
    startLogin: () => refuse(),
    flowStatus: () => refuse(),
    cancelLogin: () => refuse(),
    launchTarget: () => refuse(),
    signOut: () => refuse(),
    acknowledgeWelcome: () => refuse(),
    setBackgroundConsent: () => refuse(),
  };
}
