/**
 * Saved ChatGPT-plan account operations (plan SO-23, wave 2 items 9–10): the
 * saved-account picker, the sign-out warning preview, and the sign-out
 * sequence.
 *
 * Accounts are keyed by their registration id (issuer and subject) — never by
 * email. Two registrations may share an email address and stay fully
 * isolated: every operation here addresses exactly one `accountId`, and no
 * method reads, writes, or deletes another account's data.
 *
 * Sign-out order (wave 2 item 9):
 * 1. stop new account use — the operation runs inside the token manager's
 *    per-account queue, so no refresh can start or finish after this point
 *    until sign-out completes;
 * 2. cancel only this account's active plan calls/links through the registry
 *    seam ({@link AccountPlanCallRegistry} — SO-31/SO-32 thread the provider
 *    executors' abort signals into `track`; helper-link transports register
 *    the same way from SO-43 on);
 * 3. attempt bounded HTTPS revocation with the credential's ISSUED client id
 *    (idempotent; retries bounded in {@link ./openai-plan-tokens.js});
 * 4. clear the local tokens while RETAINING the registration for a future
 *    sign-in — there is deliberately no registration-removal path here.
 *
 * Dependent profiles are never deleted or rewritten at sign-out: they stay
 * visible as needing reconnection, which SO-12/SO-14 already guarantee. The
 * service only counts the affected profiles and helper links for the
 * sign-out warning ({@link ProviderOAuthAccountService.describeSignOut});
 * the count is what the UI confirms before signing out. Helper links do not
 * exist until wave 4, so the link count is zero by construction today.
 *
 * The result is `signed_out` plus `confirmed`/`unconfirmed` revocation; when
 * unconfirmed (no revocable token, no usable revocation endpoint, or
 * exhausted retries) the caller exposes the official Usage link
 * `https://chatgpt.com/settings/usage`. The route exposing this is SO-24's.
 *
 * @module providers/siwc/provider-oauth-account-service
 */

import type { ProviderOAuthAccountSummary, ProviderOAuthSignOutResponse } from "@vibe-tavern/api-contracts";
import { isProviderPlanBindingId, SIWC_DIRECT_SCOPE } from "@vibe-tavern/domain";
import { type OpenAiPlanRevocation, type OpenAiPlanTokenManager } from "./openai-plan-tokens.js";
import { ProviderOAuthVaultError, type ProviderOAuthCredentialRecord, type ProviderOAuthVault } from "./provider-oauth-vault.js";

const ERROR_MESSAGES = {
  account_not_found: "No saved OpenAI plan account matches this identifier.",
  vault_unavailable: "Local provider credential storage is unavailable.",
} as const;

/** Fixed, credential-free messages only. */
export class ProviderOAuthAccountError extends Error {
  constructor(readonly code: keyof typeof ERROR_MESSAGES) {
    super(ERROR_MESSAGES[code]);
    this.name = "ProviderOAuthAccountError";
  }
}

/** Token-free registration facts the composition root projects from the
 * provider OAuth store (SO-24 wires the rows into this shape). */
export interface ProviderOAuthRegistrationFact {
  readonly accountId: string;
  readonly email: string | null;
  readonly displayLabel: string;
  readonly signedOut: boolean;
  readonly backgroundConsent: boolean;
  readonly welcomeAcknowledged: boolean;
}

/** A plan call or helper link registered while in flight for one account. */
export interface PlanCallHandle {
  /** Unregister after the call finished on its own; `onAbort` never fires. */
  dispose(): void;
}

/** The cancel registry for wave 2 item 9's "cancels only its active plan
 * calls/links": register in-flight work by account, abort by account. */
export interface AccountPlanCallRegistry {
  /** Track one in-flight plan call/link for an account; `onAbort` fires
   * exactly once if the account signs out while the call is live. */
  track(accountId: string, onAbort: () => void): PlanCallHandle;
  /** Abort and drop every tracked call for this account; returns the count. */
  abortAllFor(accountId: string): number;
}

export function createAccountPlanCallRegistry(): AccountPlanCallRegistry {
  const tracked = new Map<string, Set<() => void>>();
  return {
    track: (accountId, onAbort) => {
      let set = tracked.get(accountId);
      if (set === undefined) {
        set = new Set();
        tracked.set(accountId, set);
      }
      set.add(onAbort);
      return { dispose: () => {
        set.delete(onAbort);
        if (set.size === 0 && tracked.get(accountId) === set) tracked.delete(accountId);
      } };
    },
    abortAllFor: (accountId) => {
      const set = tracked.get(accountId);
      if (set === undefined) return 0;
      // Snapshot first: an onAbort that tracks new work must not join the set
      // being aborted.
      const pending = [...set];
      tracked.delete(accountId);
      let count = 0;
      for (const onAbort of pending) {
        count += 1;
        onAbort();
      }
      return count;
    },
  };
}

/** Affected profiles and helper links for the sign-out confirmation dialog. */
export interface ProviderOAuthSignOutPreview {
  readonly profiles: number;
  readonly links: number;
}

export interface ProviderOAuthAccountDeps {
  readonly vault: ProviderOAuthVault;
  readonly authorizeCredential?: (record: ProviderOAuthCredentialRecord) => Promise<boolean>;
  /** Owns the per-account serialization; sign-out runs inside its queue. */
  readonly tokens: OpenAiPlanTokenManager;
  /** Token-free registration facts, in picker order (store insertion order). */
  readonly listRegistrations: () => Promise<readonly ProviderOAuthRegistrationFact[]>;
  /** Marks the registration signed out; the row itself is retained. */
  readonly markRegistrationSignedOut: (accountId: string) => Promise<void>;
  /** Profiles whose plan binding references this account (warning count). */
  readonly countAccountProfiles: (accountId: string) => Promise<number>;
  /** Helper links bound to this account (warning count; zero until wave 4). */
  readonly countAccountLinks: (accountId: string) => Promise<number>;
}

export interface ProviderOAuthAccountService {
  /** Registry of in-flight plan calls/links by account; SO-24 composes this
   * one instance so sign-out and the executors share it. */
  readonly calls: AccountPlanCallRegistry;
  /** The saved-account picker: every saved registration with its live
   * readiness. Never includes secrets. */
  listAccounts(): Promise<ProviderOAuthAccountSummary[]>;
  /** The numbers the sign-out confirmation dialog presents. */
  describeSignOut(accountId: string): Promise<ProviderOAuthSignOutPreview>;
  /** The full sign-out sequence; see the module comment for the order. */
  signOut(accountId: string): Promise<ProviderOAuthSignOutResponse>;
}

export function createProviderOAuthAccountService(deps: ProviderOAuthAccountDeps): ProviderOAuthAccountService {
  const calls = createAccountPlanCallRegistry();

  async function requireRegistration(accountId: string): Promise<ProviderOAuthRegistrationFact> {
    if (!isProviderPlanBindingId(accountId)) throw new ProviderOAuthAccountError("account_not_found");
    const registrations = await deps.listRegistrations();
    const found = registrations.find((entry) => entry.accountId === accountId);
    if (found === undefined) throw new ProviderOAuthAccountError("account_not_found");
    return found;
  }

  async function readStoredCredential(accountId: string): Promise<ProviderOAuthCredentialRecord | null> {
    try {
      return await deps.vault.read(accountId);
    } catch (error) {
      if (error instanceof ProviderOAuthVaultError) throw new ProviderOAuthAccountError("vault_unavailable");
      throw error;
    }
  }

  /** Readiness for the picker. A signed-out registration never reads ready,
   * whatever lingers locally; a credential without the direct plan scope is
   * identity-only. A local storage fault leaves the credential unverifiable,
   * so the honest state is needs_sign_in until storage recovers (the contract
   * enum has no error variant — named deviation in the unit result). */
  async function resolveReadiness(entry: ProviderOAuthRegistrationFact): Promise<ProviderOAuthAccountSummary["readiness"]> {
    if (entry.signedOut) return "needs_sign_in";
    let stored: ProviderOAuthCredentialRecord | null;
    try {
      stored = await deps.vault.read(entry.accountId);
      if (stored && deps.authorizeCredential && !(await deps.authorizeCredential(stored))) return "needs_sign_in";
    } catch {
      return "needs_sign_in";
    }
    if (stored === null) return "needs_sign_in";
    return stored.scopes.includes(SIWC_DIRECT_SCOPE) ? "ready" : "permission_required";
  }

  return {
    calls,
    listAccounts: async () => {
      const registrations = await deps.listRegistrations();
      const accounts: ProviderOAuthAccountSummary[] = [];
      for (const entry of registrations) {
        accounts.push({
          accountId: entry.accountId,
          displayLabel: entry.displayLabel,
          email: entry.email,
          readiness: await resolveReadiness(entry),
          backgroundConsent: entry.backgroundConsent,
          welcomeAcknowledged: entry.welcomeAcknowledged,
        });
      }
      return accounts;
    },
    describeSignOut: async (accountId) => {
      await requireRegistration(accountId);
      return {
        profiles: await deps.countAccountProfiles(accountId),
        links: await deps.countAccountLinks(accountId),
      };
    },
    signOut: async (accountId) => {
      await requireRegistration(accountId);
      // Serialized with refresh by the token manager's per-account queue: an
      // in-flight refresh finishes first, so the revocation always names the
      // token actually stored, and no refresh can start mid-sign-out.
      return deps.tokens.runExclusively(accountId, async (): Promise<ProviderOAuthSignOutResponse> => {
        // Stop new use durably before remote I/O or removing the credential.
        // A vault failure during sign-out must not leave a usable bearer.
        calls.abortAllFor(accountId);
        await deps.markRegistrationSignedOut(accountId);
        // Bounded remote revocation with the issued client id.
        const stored = await readStoredCredential(accountId);
        let revocation: OpenAiPlanRevocation = "unconfirmed";
        if (stored !== null && stored.refreshToken !== null) {
          revocation = await deps.tokens.revoke(stored);
        }
        // Clear the local tokens; retain the marked registration.
        try {
          await deps.vault.remove(accountId);
        } catch (error) {
          if (error instanceof ProviderOAuthVaultError) throw new ProviderOAuthAccountError("vault_unavailable");
          throw error;
        }
        return { status: "signed_out", revocation };
      });
    },
  };
}
