/**
 * Access-token refresh and remote revocation for a saved OpenAI
 * "Sign in with ChatGPT" registration (plan SO-23, wave 2 item 8).
 *
 * Wire facts (official SIWC token-reference and errors-and-recovery pages):
 * - the access token lives one hour (`expires_in: 3600`); the refresh token
 *   lives 30 days and ROTATES — every refresh returns a replacement with a
 *   fresh lifetime;
 * - a refresh is a form-encoded POST to the pinned token endpoint with the
 *   saved ISSUED client id (never `dynamic_agent_client`), the saved refresh
 *   token, and `resource=https://api.openai.com/v1`, with `scope` omitted so
 *   the grant is retained;
 * - the token response carries `earliest_refresh_at` (format undocumented on
 *   the official pages — parsed tolerantly), which the manager honors by
 *   waiting before sending a refresh;
 * - terminal refresh errors (`invalid_grant`, `invalid_refresh_token`,
 *   `token_expired`, `refresh_token_expired`, `refresh_token_invalidated`,
 *   `refresh_token_reused`) make the grant unusable: the stored credential is
 *   cleared and OAuth is repeated with the saved client id;
 * - a network error, a 5xx, or a timeout is transient: the tokens are
 *   preserved — a bad connection never signs the user out. `invalid_client`
 *   is a configuration defect: reported as such, never looped on;
 * - revocation goes to the discovery-supplied `revocation_endpoint` as a
 *   form POST of `token=<refresh>`, `token_type_hint=refresh_token`, and the
 *   issued client id; an empty 200 is success, including for an
 *   already-invalid token (idempotent). Network failures and 5xx retry with
 *   backoff while the refresh token is still available, within a small bound.
 *
 * Serialization: refreshes are serialized PER ACCOUNT so two callers never
 * race a rotating token. {@link OpenAiPlanTokenManager.runExclusively} is the
 * per-account queue; every refresh holds it across read → wait → POST → save,
 * and sign-out (SO-23's account service) runs inside the same queue so a
 * revocation always names the token actually stored. Do not nest
 * `runExclusively` calls for one account.
 *
 * Security invariants: tokens live in the vault record only — never a log, a
 * response body, or a diagnostic. Provider response bodies are parsed but
 * never surfaced; every failure reason is a fixed, credential-free word.
 *
 * @module providers/siwc/openai-plan-tokens
 */

import { z } from "zod";
import { CHATGPT_PLAN_ENDPOINT, SIWC_DIRECT_SCOPE, isProviderPlanBindingId } from "@vibe-tavern/domain";
import {
  fetchOpenIdConfiguration, PROVIDER_FETCH_TIMEOUT_MS, SIWC_TOKEN_ENDPOINT, type OpenIdConfiguration,
} from "./oidc-discovery.js";
import { parseGrantedScopes } from "./openai-plan-oauth.js";
import { type ProviderOAuthCredentialRecord, type ProviderOAuthVault } from "./provider-oauth-vault.js";

/** A token this close to expiry is renewed instead of returned, so a call that
 * starts on a still-valid token cannot die mid-stream moments later. */
export const TOKEN_REFRESH_MARGIN_MS = 60_000;

/** Bounded revocation: at most this many attempts (the first plus retries),
 * with a fixed backoff between attempts on network failure or 5xx. */
export const REVOCATION_ATTEMPTS = 3;
export const REVOCATION_BACKOFF_MS = 1_000;

/** Why no access token is available. Fixed, credential-free vocabulary for
 * SO-37's classifier: `terminal_grant` and `needs_sign_in` recover through
 * sign-in; `transient` recovers through retry; `invalid_client` is a local
 * configuration defect; `vault_unavailable` is local storage. */
export type OpenAiPlanTokenFailure =
  | "needs_sign_in"
  | "permission_required"
  | "terminal_grant"
  | "transient"
  | "invalid_client"
  | "vault_unavailable";

export type OpenAiPlanTokenOutcome =
  | { readonly ok: true; readonly accessToken: string }
  | { readonly ok: false; readonly reason: OpenAiPlanTokenFailure };

export type OpenAiPlanRevocation = "confirmed" | "unconfirmed";

export interface OpenAiPlanTokenDeps {
  readonly vault: ProviderOAuthVault;
  /** Production binds the protected record to its live, exact registration. */
  readonly authorizeCredential?: (record: ProviderOAuthCredentialRecord) => Promise<boolean>;
  /** Epoch milliseconds; owns expiry and hint comparisons. */
  readonly clock: () => number;
  /** All OpenAI token/revocation/discovery traffic goes through this seam. */
  readonly fetch: typeof fetch;
  /** Injected wait for `earliest_refresh_at` and revocation backoff. */
  readonly delay: (ms: number) => Promise<void>;
}

/** Production wait; tests inject a recording or gated double instead. */
export function timerDelay(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

export interface OpenAiPlanTokenManager {
  /** A current access token for the account, refreshed on demand under the
   * per-account queue. Never throws for an expected failure — the typed
   * outcome is the boundary SO-31 materializes the token at. */
  getAccessToken(accountId: string): Promise<OpenAiPlanTokenOutcome>;
  /** Bounded revocation of the credential's refresh token through the
   * discovery-supplied endpoint with the issued client id. Idempotent. */
  revoke(credential: ProviderOAuthCredentialRecord): Promise<OpenAiPlanRevocation>;
  /** Run `operation` as the only token operation for this account; sign-out
   * uses this to serialize against an in-flight refresh. */
  runExclusively<T>(accountId: string, operation: () => Promise<T>): Promise<T>;
}

/** Terminal refresh errors: the official errors-and-recovery page's unusable-
 * refresh-token codes. Anything else a provider sends preserves the tokens. */
const TERMINAL_REFRESH_ERRORS: ReadonlySet<string> = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

// Non-strict on purpose: the documented refresh response carries additional
// fields (token_type, earliest_refresh_at, …) that must not fail the refresh.
const opaqueValuePattern = /^[\x21-\x7E]+$/;
const refreshResponseSchema = z.object({
  access_token: z.string().min(1).max(16_384).regex(opaqueValuePattern),
  // Rotation is documented for every successful refresh; a success without a
  // replacement is not a documented success and is treated as transient.
  refresh_token: z.string().min(1).max(16_384).regex(opaqueValuePattern),
  id_token: z.string().min(1).max(16_384).regex(opaqueValuePattern).nullish(),
  expires_in: z.number().int().positive().max(31_536_000),
  scope: z.string().max(4_096).optional(),
  earliest_refresh_at: z.unknown().optional(),
});

const grantErrorSchema = z.object({ error: z.string() });

/** The official pages carry `earliest_refresh_at` in the token response but
 * document no format; accept epoch seconds, epoch milliseconds, or an ISO
 * string, and ignore anything not strictly in the future. */
function parseEarliestRefreshAt(value: unknown, nowMs: number): number | null {
  let parsedMs: number | null = null;
  if (typeof value === "number" && Number.isFinite(value)) {
    parsedMs = value >= 1e11 ? value : value * 1000;
  } else if (typeof value === "string" && value.length > 0 && value.length <= 64) {
    const fromString = Date.parse(value);
    if (Number.isFinite(fromString)) parsedMs = fromString;
  }
  return parsedMs !== null && parsedMs > nowMs ? parsedMs : null;
}

function usablePlanBearer(credential: ProviderOAuthCredentialRecord): OpenAiPlanTokenOutcome {
  return credential.scopes.includes(SIWC_DIRECT_SCOPE)
    ? { ok: true, accessToken: credential.accessToken }
    : { ok: false, reason: "permission_required" };
}

export function createOpenAiPlanTokenManager(deps: OpenAiPlanTokenDeps): OpenAiPlanTokenManager {
  /** Tail of the per-account operation queue; a rejected tail never poisons
   * the next operation. Entries are bounded by the number of accounts. */
  const operations = new Map<string, Promise<unknown>>();
  /** In-memory refresh-timing hints, valid only for the token chain that set
   * them: a re-login stores a different refresh token, so a stale hint is
   * ignored rather than delaying the fresh chain's first refresh. */
  const earliestRefreshHints = new Map<string, { refreshToken: string; earliestAtMs: number }>();

  function runExclusively<T>(accountId: string, operation: () => Promise<T>): Promise<T> {
    const tail = operations.get(accountId) ?? Promise.resolve();
    const run = tail.then(operation, operation);
    operations.set(accountId, run.then(() => undefined, () => undefined));
    return run;
  }

  async function refreshCredential(accountId: string, stored: ProviderOAuthCredentialRecord): Promise<OpenAiPlanTokenOutcome> {
    // Without a saved refresh token there is nothing to rotate: the account
    // needs a fresh sign-in, and nothing is destroyed on this path.
    if (stored.refreshToken === null) return { ok: false, reason: "needs_sign_in" };
    const hint = earliestRefreshHints.get(accountId);
    if (hint !== undefined && hint.refreshToken === stored.refreshToken) {
      const waitMs = hint.earliestAtMs - deps.clock();
      if (waitMs > 0) await deps.delay(waitMs);
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: stored.clientId,
      refresh_token: stored.refreshToken,
      resource: CHATGPT_PLAN_ENDPOINT,
    });
    let response: Response;
    try {
      response = await deps.fetch(SIWC_TOKEN_ENDPOINT, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(PROVIDER_FETCH_TIMEOUT_MS),
      });
    } catch {
      // Network error or timeout: preserve the tokens — a bad connection
      // never signs the user out.
      return { ok: false, reason: "transient" };
    }
    if (!response.ok) {
      let detail: unknown = null;
      try {
        detail = await response.json();
      } catch {
        detail = null;
      }
      const grantError = grantErrorSchema.safeParse(detail);
      const code = grantError.success ? grantError.data.error : null;
      if (code !== null && TERMINAL_REFRESH_ERRORS.has(code)) {
        earliestRefreshHints.delete(accountId);
        try {
          await deps.vault.remove(accountId);
        } catch {
          return { ok: false, reason: "vault_unavailable" };
        }
        return { ok: false, reason: "terminal_grant" };
      }
      if (code === "invalid_client") return { ok: false, reason: "invalid_client" };
      // 5xx, 429, and any undocumented code: transient, tokens preserved.
      return { ok: false, reason: "transient" };
    }
    let parsed: z.infer<typeof refreshResponseSchema>;
    try {
      parsed = refreshResponseSchema.parse(await response.json());
    } catch {
      return { ok: false, reason: "transient" };
    }
    // An omitted OAuth scope retains the grant. An explicitly returned scope
    // replaces it, even when empty: never assume permission was retained.
    const granted = parsed.scope === undefined ? stored.scopes : parseGrantedScopes(parsed.scope);
    const rotated: ProviderOAuthCredentialRecord = {
      ...stored,
      accessToken: parsed.access_token,
      refreshToken: parsed.refresh_token,
      idToken: parsed.id_token ?? stored.idToken,
      expiresAt: new Date(deps.clock() + parsed.expires_in * 1000).toISOString(),
      scopes: granted,
    };
    try {
      await deps.vault.save(rotated);
    } catch {
      // The rotated tokens could not be persisted; nothing usable is returned.
      return { ok: false, reason: "vault_unavailable" };
    }
    const earliestAtMs = parseEarliestRefreshAt(parsed.earliest_refresh_at, deps.clock());
    if (earliestAtMs !== null) {
      earliestRefreshHints.set(accountId, { refreshToken: parsed.refresh_token, earliestAtMs });
    } else {
      earliestRefreshHints.delete(accountId);
    }
    return usablePlanBearer(rotated);
  }

  return {
    getAccessToken: (accountId) => {
      if (!isProviderPlanBindingId(accountId)) return Promise.resolve({ ok: false as const, reason: "needs_sign_in" as const });
      return runExclusively(accountId, async (): Promise<OpenAiPlanTokenOutcome> => {
        let stored: ProviderOAuthCredentialRecord | null;
        try {
          stored = await deps.vault.read(accountId);
          if (stored === null || stored.registrationId !== accountId ||
            (deps.authorizeCredential && !(await deps.authorizeCredential(stored)))) {
            return { ok: false, reason: "needs_sign_in" };
          }
        } catch {
          return { ok: false, reason: "vault_unavailable" };
        }
        const bearer = usablePlanBearer(stored);
        if (!bearer.ok) return bearer;
        const expiresAtMs = Date.parse(stored.expiresAt);
        if (Number.isFinite(expiresAtMs) && expiresAtMs > deps.clock() + TOKEN_REFRESH_MARGIN_MS) {
          return bearer;
        }
        return refreshCredential(accountId, stored);
      });
    },
    revoke: async (credential) => {
      // No refresh token, nothing revocable to name in the POST: report
      // honestly instead of pretending the remote session ended.
      if (credential.refreshToken === null) return "unconfirmed";
      let discovery: OpenIdConfiguration;
      try {
        discovery = await fetchOpenIdConfiguration(deps.fetch);
      } catch {
        return "unconfirmed";
      }
      if (discovery.revocationEndpoint === null) return "unconfirmed";
      const body = new URLSearchParams({
        token: credential.refreshToken,
        token_type_hint: "refresh_token",
        client_id: credential.clientId,
      });
      for (let attempt = 1; attempt <= REVOCATION_ATTEMPTS; attempt += 1) {
        let response: Response;
        try {
          response = await deps.fetch(discovery.revocationEndpoint, {
            method: "POST",
            redirect: "error",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: body.toString(),
            signal: AbortSignal.timeout(PROVIDER_FETCH_TIMEOUT_MS),
          });
        } catch {
          if (attempt === REVOCATION_ATTEMPTS) return "unconfirmed";
          await deps.delay(REVOCATION_BACKOFF_MS);
          continue;
        }
        // An empty 200 is the documented success — including for an
        // already-invalid token — so revocation is idempotent.
        if (response.ok) return "confirmed";
        if (response.status >= 500) {
          if (attempt === REVOCATION_ATTEMPTS) return "unconfirmed";
          await deps.delay(REVOCATION_BACKOFF_MS);
          continue;
        }
        // A 4xx names a request problem no retry fixes; report unconfirmed.
        return "unconfirmed";
      }
      return "unconfirmed";
    },
    runExclusively,
  };
}
