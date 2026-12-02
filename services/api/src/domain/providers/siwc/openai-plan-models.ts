/**
 * The authorized ChatGPT-plan model catalog (plan SO-35, wave 3 item 5).
 *
 * Sibling of services/api/src/domain/providers/siwc/openai-plan-invocation.ts:
 * both materialize an OpenAI credential at their own transport boundary, and
 * NO code is shared — this module's `deps` reuse the invocation's injected
 * TYPES (token supplier, cancel registry), its sequence is the family's
 * standard materialization beat (resolve token → Bearer → track → transport),
 * and its wire policy is the catalog's own pinned models GET, which the
 * Responses transport must never accept. This is the second materialization
 * in the family; a third must be unified into a shared helper rather than
 * copied.
 *
 * Wire facts (official SIWC models-and-inference page): the authorized model
 * list is `GET https://api.openai.com/v1/models` with the Bearer access
 * token, answering `models[]` entries that carry `slug`, `display_name` and
 * `visibility`; only `visibility == "list"` entries are offered, in the
 * server's order. This differs from the API-key surface (`data[]` with `id`),
 * whose parser in the openai-compatible protocol adapter stays untouched — a
 * `data[]` body is not a plan catalog and is refused as unusable.
 *
 * Refusal order — every refusal happens BEFORE any request:
 * 1. the binding's saved-account readiness, read from SO-23's ONE readiness
 *    derivation (the account service's facts: signed-out, credential-missing
 *    and unregistered bindings are `needs_sign_in`; a credential without the
 *    granted `chatgpt.tokens.use.direct` scope is identity-only,
 *    `permission_required`). Readiness is never inferred from
 *    `hasStoredApiKey` or any profile field;
 * 2. a helper binding refuses (`helper_not_ready`) until the wave-4 helper
 *    transport exists;
 * 3. the token — SO-23's token manager resolves (or refuses with) the access
 *    token before this module sends anything.
 *
 * The mapping lands in the EXISTING saved model cache shape (the consumers —
 * the provider orchestrator and adapter — keep their enrichment merge and
 * cache writes). No model is ever picked automatically: a successful listing
 * writes the cache and nothing else.
 *
 * The one composed catalog for this process lives here too (the module that
 * owns the type — the bindModelOracleRuntime module-state pattern): SO-24's
 * composition root installs it next to the plan invocation, and the provider
 * orchestrator/adapter read it for a plan profile's discovery and test call.
 *
 * @module providers/siwc/openai-plan-models
 */

import { CHATGPT_PLAN_ENDPOINT, PROVIDER_AUTH_KIND, PROVIDER_PLAN_BINDING_KIND, resolveProviderAuthorization, type ProviderAuthorization, type ProviderPlanBinding, type StoredProviderProfileWithAuthorization } from "@vibe-tavern/domain";
import type { ProviderOAuthAccountSummary } from "@vibe-tavern/api-contracts";
import { validation, providerError } from "../../../shared/errors.js";
import type { ProviderFetch } from "../provider-fetch-factory.js";
import { assertSiwcOwnerAdmission } from "../../mobile-access/mobile-auth.js";
import { MODEL_LIST_TIMEOUT_MS, type ProviderModelOption } from "../provider-transport.js";
import type { OpenAiPlanTokenOutcome } from "./openai-plan-tokens.js";
import type { AccountPlanCallRegistry } from "./provider-oauth-account-service.js";

// ---------------------------------------------------------------------------
// Failure vocabulary — fixed, credential-free words for SO-37's classifier
// ---------------------------------------------------------------------------

/**
 * Why no catalog is available. The first four are pre-request refusal states
 * (checked before any token resolution or request): `not_ready` is the
 * un-composed transport (SO-14's fail-closed family), `helper_not_ready` the
 * wave-4 helper gap, `needs_sign_in`/`permission_required` the saved account's
 * own readiness. The next four are SO-23's token outcomes; `provider_error`
 * is OpenAI refusing the listing or answering an unusable body.
 */
export type OpenAiPlanCatalogFailure =
  | "not_ready"
  | "helper_not_ready"
  | "needs_sign_in"
  | "permission_required"
  | "terminal_grant"
  | "transient"
  | "invalid_client"
  | "vault_unavailable"
  | "provider_error";

/** The subset resolvable before any request or token resolution — the
 *  binding-shape refusal, the saved-account readiness states, and an
 *  unreadable facts source. */
export type OpenAiPlanCatalogPreRequestFailure =
  | "not_ready"
  | "helper_not_ready"
  | "needs_sign_in"
  | "permission_required"
  | "vault_unavailable";

const PRE_REQUEST_FAILURES: ReadonlySet<OpenAiPlanCatalogFailure> = new Set([
  "not_ready",
  "helper_not_ready",
  "needs_sign_in",
  "permission_required",
  "vault_unavailable",
] as const);

const ERROR_MESSAGES: Record<OpenAiPlanCatalogFailure, string> = {
  not_ready: "ChatGPT plan model discovery is not available without an authorized plan transport.",
  helper_not_ready: "ChatGPT plan model discovery over a helper link is not available until the wave-4 helper transport.",
  needs_sign_in: "This ChatGPT account needs a fresh sign-in before its models can be listed.",
  permission_required: "This ChatGPT account has not granted the ChatGPT plan permission; enable it before listing models.",
  terminal_grant: "This ChatGPT account's plan authorization is no longer usable; sign in again.",
  transient: "The ChatGPT plan transport is temporarily unavailable; try again.",
  invalid_client: "This Vibe Tavern installation's OpenAI registration is misconfigured.",
  vault_unavailable: "Local ChatGPT plan credential storage is unavailable.",
  provider_error: "OpenAI refused the ChatGPT plan model listing.",
};

/** The fixed credential-free word for one catalog failure — the ONE source
 *  for surfaces that carry the message without the typed details (the
 *  saved-profile connection probe's result shape). */
export function describeOpenAiPlanCatalogFailure(reason: OpenAiPlanCatalogFailure): string {
  return ERROR_MESSAGES[reason];
}

// ---------------------------------------------------------------------------
// The parser — the documented authenticated catalog shape
// ---------------------------------------------------------------------------

/** The parse result: `ok:false` bodies (the API-key `data[]` shape included)
 *  are not plan catalogs — the caller maps them to `provider_error`. */
export type OpenAiPlanCatalogParse =
  | { readonly ok: true; readonly models: ProviderModelOption[] }
  | { readonly ok: false };

/**
 * Parse one authenticated `models[]` catalog body: keep only
 * `visibility == "list"` entries, map `slug` → option id and
 * `display_name` → label (falling back to the slug), preserving the server's
 * order. Malformed entries are skipped, never fatal — a partial catalog is
 * still the provider's answer.
 */
export function parseOpenAiPlanModelsResponse(body: unknown): OpenAiPlanCatalogParse {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { ok: false };
  const models = (body as { models?: unknown }).models;
  if (!Array.isArray(models)) return { ok: false };

  const parsed: ProviderModelOption[] = [];
  for (const entry of models) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as { slug?: unknown; display_name?: unknown; visibility?: unknown };
    if (record.visibility !== "list") continue;
    const slug = typeof record.slug === "string" ? record.slug.trim() : "";
    if (!slug) continue;
    const displayName = typeof record.display_name === "string" ? record.display_name.trim() : "";
    parsed.push({ id: slug, label: displayName || slug });
  }
  return { ok: true, models: parsed };
}

// ---------------------------------------------------------------------------
// The catalog — SO-23's facts + token materialized at the transport boundary
// ---------------------------------------------------------------------------

/** Deps of the authorized catalog. SO-24's composition root satisfies them
 *  from its one account service, token manager, and fetch seam; tests inject
 *  doubles. */
export interface OpenAiPlanCatalogDeps {
  /** The saved-account facts with their live readiness — SO-23's account
   *  service `listAccounts` (the ONE readiness derivation). */
  readonly listAccounts: () => Promise<readonly ProviderOAuthAccountSummary[]>;
  /** Access-token supplier for a bound local account — SO-23's token
   *  manager (`getAccessToken`) satisfies this structurally. */
  readonly getAccessToken: (accountId: string) => Promise<OpenAiPlanTokenOutcome>;
  /** The composed transport (the composition root's fetch seam — the same
   *  seam the token manager and flows ride). Required: OpenAI traffic always
   *  has exactly one owned source. Per-call proxy policies pass their own
   *  baseFetch to {@link OpenAiPlanCatalog.listModels}. */
  readonly baseFetch: ProviderFetch;
  /** In-flight plan-call registry — SO-23's account service `calls`; an
   *  account sign-out aborts the listing mid-flight. */
  readonly calls?: AccountPlanCallRegistry;
}

/** The pre-request verdict for one binding: ready, or the typed refusal. */
export type OpenAiPlanCatalogReadiness =
  | { readonly ready: true }
  | { readonly ready: false; readonly reason: OpenAiPlanCatalogPreRequestFailure };

/** The listing outcome: the mapped catalog options, or the typed refusal. */
export type OpenAiPlanCatalogOutcome =
  | { readonly ok: true; readonly models: ProviderModelOption[] }
  | { readonly ok: false; readonly reason: OpenAiPlanCatalogFailure };

export interface OpenAiPlanCatalog {
  /** The typed pre-request refusal for a binding. NEVER performs a request
   *  or a token resolution — the facts come from the saved-account
   *  derivation, so a refused call leaves zero OpenAI traffic. */
  checkBinding(binding: ProviderPlanBinding): Promise<OpenAiPlanCatalogReadiness>;
  /** The authorized model listing: the readiness gate, then the token, then
   *  exactly one GET of the pinned models endpoint with the materialized
   *  Bearer token. `baseFetch` overrides the composed transport (the
   *  caller's proxy-aware fetch). */
  listModels(binding: ProviderPlanBinding, baseFetch?: ProviderFetch): Promise<OpenAiPlanCatalogOutcome>;
}

export function createOpenAiPlanCatalog(deps: OpenAiPlanCatalogDeps): OpenAiPlanCatalog {
  const pinnedUrl = `${CHATGPT_PLAN_ENDPOINT}/models`;

  /** The readiness gate — SO-23's facts, never a profile field, never a
   *  request. Ready resolves the NARROWED local account id; a refusal names
   *  the typed pre-request state (including an unreadable facts source). */
  async function resolveReadyAccount(binding: ProviderPlanBinding): Promise<{ ok: true; accountId: string } | { ok: false; reason: OpenAiPlanCatalogPreRequestFailure }> {
    assertSiwcOwnerAdmission();
    if (binding.kind !== PROVIDER_PLAN_BINDING_KIND.local) return { ok: false, reason: "helper_not_ready" };
    const accountId = binding.accountId;
    let accounts: readonly ProviderOAuthAccountSummary[];
    try {
      accounts = await deps.listAccounts();
    } catch {
      // The saved-account facts are unreadable (store or vault fault): the
      // binding cannot be verified, so it must not be used.
      return { ok: false, reason: "vault_unavailable" };
    }
    const account = accounts.find((entry) => entry.accountId === accountId);
    if (account === undefined) return { ok: false, reason: "needs_sign_in" };
    if (account.readiness === "ready") return { ok: true, accountId };
    return account.readiness === "permission_required" ? { ok: false, reason: "permission_required" } : { ok: false, reason: "needs_sign_in" };
  }

  return {
    checkBinding: async (binding) => {
      const resolved = await resolveReadyAccount(binding);
      return resolved.ok ? { ready: true } : { ready: false, reason: resolved.reason };
    },

    listModels: async (binding, baseFetch) => {
      // 1. The readiness gate — zero requests on any refusal.
      const resolved = await resolveReadyAccount(binding);
      if (!resolved.ok) return { ok: false, reason: resolved.reason };
      const accountId = resolved.accountId;

      // Own the request through bearer acquisition and response consumption.
      const transport = baseFetch ?? deps.baseFetch;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MODEL_LIST_TIMEOUT_MS);
      const handle = deps.calls?.track(accountId, () => controller.abort());
      try {
        const outcome = await deps.getAccessToken(accountId);
        if (controller.signal.aborted) return { ok: false, reason: "transient" };
        if (!outcome.ok) return { ok: false, reason: outcome.reason };
        let response: Response;
        try {
          response = await transport(pinnedUrl, {
            method: "GET",
            redirect: "error",
            headers: { authorization: `Bearer ${outcome.accessToken}` },
            signal: controller.signal,
          });
        } catch {
          // Network faults (and an account sign-out's registry abort) are
          // transport-level: the next attempt re-runs the readiness gate.
          return { ok: false, reason: "transient" };
        }
        if (!response.ok) return { ok: false, reason: "provider_error" };
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          return { ok: false, reason: "provider_error" };
        }
        if (controller.signal.aborted) return { ok: false, reason: "transient" };
        const parsed = parseOpenAiPlanModelsResponse(body);
        return parsed.ok ? { ok: true, models: parsed.models } : { ok: false, reason: "provider_error" };
      } finally {
        clearTimeout(timer);
        handle?.dispose();
      }
    },
  };
}

// ---------------------------------------------------------------------------
// The saved-profile helpers — the ONE typed-refusal mapping for the consumers
// ---------------------------------------------------------------------------

/** Map a catalog failure to the app error vocabulary: the pre-request
 *  refusals are the SO-14 fail-closed family (Validation); token and
 *  provider faults are provider faults. The typed reason rides `details` for
 *  SO-37's classifier; messages are this module's fixed credential-free
 *  words. */
function catalogFailureError(reason: OpenAiPlanCatalogFailure): Error {
  const details = { code: "chatgpt-plan-catalog", reason } as const;
  return PRE_REQUEST_FAILURES.has(reason)
    ? validation(ERROR_MESSAGES[reason], details)
    : providerError(ERROR_MESSAGES[reason], details);
}

/**
 * Refuse any binding the saved-account facts do not authorize, before any
 * request. Returns the narrowed catalog so callers keep type-level custody:
 * an un-composed transport is the typed `not_ready` refusal (SO-14's
 * fail-closed continuation), never an anonymous OpenAI request.
 */
export async function requireReadyPlanBinding(binding: ProviderPlanBinding, catalog: OpenAiPlanCatalog | undefined): Promise<OpenAiPlanCatalog> {
  if (catalog === undefined) throw catalogFailureError("not_ready");
  const readiness = await catalog.checkBinding(binding);
  if (!readiness.ready) throw catalogFailureError(readiness.reason);
  return catalog;
}

/**
 * The authorized catalog options for a saved plan profile: the readiness
 * refusal, the token materialization, and the pinned listing — through the
 * composed catalog (or the explicitly passed one). API-key profiles are a
 * caller error: discovery keeps its own protocol paths.
 */
export async function listSavedProfilePlanModels(
  profile: Pick<StoredProviderProfileWithAuthorization, "authorization">,
  catalog: OpenAiPlanCatalog | undefined,
  baseFetch?: ProviderFetch,
): Promise<ProviderModelOption[]> {
  const authorization: ProviderAuthorization = resolveProviderAuthorization(profile.authorization);
  if (authorization.authKind !== PROVIDER_AUTH_KIND.chatgptPlan) {
    throw validation("Model discovery through the ChatGPT plan transport requires a plan profile.", { code: "chatgpt-plan-catalog" });
  }
  return listPlanModelsForBinding(authorization.planBinding, catalog, baseFetch);
}

/** Same exact-binding catalog for saved profiles and first-run drafts; no writes. */
export async function listPlanModelsForBinding(
  binding: ProviderPlanBinding,
  catalog: OpenAiPlanCatalog | undefined,
  baseFetch?: ProviderFetch,
): Promise<ProviderModelOption[]> {
  const ready = await requireReadyPlanBinding(binding, catalog);
  const outcome = await ready.listModels(binding, baseFetch);
  if (!outcome.ok) throw catalogFailureError(outcome.reason);
  return outcome.models;
}

// ---------------------------------------------------------------------------
// The one composed catalog for this process (the bindModelOracleRuntime
// module-state pattern — the seam lives in the module that owns the type)
// ---------------------------------------------------------------------------

/**
 * The ONE composed ChatGPT-plan model catalog for this process, installed by
 * the SO-24 adapter next to the plan invocation: it resolves the saved-account
 * readiness facts and the authorized `/models` listing through the adapter's
 * account service, token manager, and fetch seam. The provider
 * orchestrator/adapter read it through {@link getActiveOpenAiPlanCatalog} for
 * a plan profile's discovery and test call; unset (harnesses, tests,
 * pre-composition) keeps the fail-closed refusal — never an anonymous OpenAI
 * request, never a `hasStoredApiKey` readiness guess.
 */
let activeOpenAiPlanCatalog: OpenAiPlanCatalog | undefined;

/** Install (or clear, with `undefined`) the process plan catalog. */
export function setActiveOpenAiPlanCatalog(catalog: OpenAiPlanCatalog | undefined): void {
  activeOpenAiPlanCatalog = catalog;
}

/** The currently installed process plan catalog, if any. */
export function getActiveOpenAiPlanCatalog(): OpenAiPlanCatalog | undefined {
  return activeOpenAiPlanCatalog;
}
