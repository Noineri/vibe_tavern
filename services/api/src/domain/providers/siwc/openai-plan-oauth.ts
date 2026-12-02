/**
 * The OpenAI "Sign in with ChatGPT" browser sign-in flow (plan SO-22, wave 2
 * items 3–7).
 *
 * One flow is one in-memory attempt owned by the initiating app session/editor
 * identity (`owner` — an opaque string; SO-24 binds it to the real app session
 * at the route). Each attempt binds a real numeric loopback listener
 * (`127.0.0.1:<ephemeral>`) BEFORE any navigation, mints a one-use launch
 * ticket whose validated navigation is what sends the browser to OpenAI, and
 * exchanges the authorization code form-encoded with no client secret and the
 * identical redirect URI. Identity is validated by
 * {@link ./openai-plan-identity.js} before credentials reach the vault, and
 * only after a final ownership check immediately before committing.
 *
 * Wire facts (plan constraints + the official SIWC sign-in page):
 * - authorize/token endpoints are pinned and re-validated against discovery;
 * - the redirect URI is `http://127.0.0.1:<port>/auth/callback` — numeric
 *   loopback, never `localhost`, identical in authorize and exchange;
 * - scopes `openid profile email offline_access resource.invoke
 *   chatgpt.tokens.use.direct` plus `resource=https://api.openai.com/v1`;
 * - PKCE S256, fresh `state` and `nonce` per attempt;
 * - new registration: `client_id=dynamic_agent_client`,
 *   `agent_name_hint=Vibe Tavern`, `ext_agent_host_id` = the stable host ID;
 *   the callback must carry the issued `oaiapp_…` client id, which is what
 *   the exchange uses (the entrypoint id is never saved or exchanged);
 * - re-login: the stored issued client id with its own hints — a retained
 *   `id_token_hint` (may be expired, omitted after sign-out) and `login_hint`
 *   from the same registration — never another client's token set;
 *   `ext_agent_host_id` accompanies every authorization for the same host,
 *   while `agent_name_hint` is an initial-registration-only parameter.
 *
 * Security invariants:
 * - Tokens go to the vault record only — never a status, the finish page, a
 *   log, or any returned object. Errors are fixed, credential-free messages.
 * - Every listener response carries `Cache-Control: no-store` and
 *   `Referrer-Policy: no-referrer`.
 * - The finish/retry page is plain fixed-text HTML with no script and no
 *   `window.opener`, and never echoes a provider response, code, state, or
 *   error detail.
 * - Exactly one terminal result per flow. A cancel arriving while a callback
 *   completion is in flight awaits that result instead of racing it, so a
 *   half-committed sign-in can never be reported as cancelled.
 * - The listener is stopped the moment a flow settles and by `closeAll`.
 *
 * @module providers/siwc/openai-plan-oauth
 */

import { createHash, randomBytes } from "node:crypto";
import {
  CHATGPT_PLAN_ENDPOINT, SIWC_DIRECT_SCOPE, SIWC_SCOPES, isProviderPlanBindingId,
} from "@vibe-tavern/domain";
import {
  providerOAuthLaunchPath, type ProviderOAuthFlowStatus, type ProviderOAuthLoginResponse,
} from "@vibe-tavern/api-contracts";
import { z } from "zod";
import {
  PROVIDER_FETCH_TIMEOUT_MS, SIWC_AUTHORIZATION_ENDPOINT, SIWC_ISSUER,
  fetchJsonWebKeySet, fetchOpenIdConfiguration, type JsonWebKeyRecord, type OpenIdConfiguration,
} from "./oidc-discovery.js";
import { validatePlanSignInIdentity } from "./openai-plan-identity.js";
import {
  ProviderOAuthVaultError, type ProviderOAuthCredentialRecord, type ProviderOAuthVault,
} from "./provider-oauth-vault.js";

/** The whole sign-in window, owned by the server. Ten minutes covers a human
 * completing OpenAI consent; the UI re-attempts explicitly after an expiry. */
export const FLOW_TTL_MS = 10 * 60_000;

/** Attempt history beyond this age is dropped from memory on the next start. */
const SETTLED_ATTEMPT_RETENTION_MS = 24 * 60 * 60_000;
const LAUNCH_PATH = "/auth/launch";
const CALLBACK_PATH = "/auth/callback";
const RANDOM_TOKEN_BYTES = 32;
const DYNAMIC_AGENT_CLIENT_ID = "dynamic_agent_client";
const SIWC_AGENT_NAME_HINT = "Vibe Tavern";
/** RFC 6749 opaque values and scope tokens (same rules the vault enforces). */
const OPAQUE_VALUE_PATTERN = /^[\x21-\x7E]+$/;
const SCOPE_TOKEN_PATTERN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

const FINISH_TEXT = "Vibe Tavern — sign-in complete. You can close this tab and return to Vibe Tavern.";
const RETRY_TEXT = "Vibe Tavern — sign-in was not completed. Close this tab and return to Vibe Tavern to try again.";

const PAGE_BODY = (text: string): string => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body>
<p>${text}</p>
</body>
</html>
`;

const FINISH_HTML = PAGE_BODY(FINISH_TEXT);
const RETRY_HTML = PAGE_BODY(RETRY_TEXT);

const ERROR_MESSAGES = {
  flow_not_found: "No sign-in flow matching this identifier is visible to this owner.",
  account_not_found: "No saved OpenAI plan account matches this identifier.",
  invalid_request: "The sign-in request is missing a valid owner identity.",
  listener_unavailable: "A local loopback listener for the sign-in flow could not be started.",
  vault_unavailable: "Local provider credential storage is unavailable.",
} as const;

export type OpenAiPlanOAuthErrorCode = keyof typeof ERROR_MESSAGES;

/** Fixed, credential-free messages only — flow internals are never surfaced. */
export class OpenAiPlanOAuthError extends Error {
  constructor(readonly code: OpenAiPlanOAuthErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = "OpenAiPlanOAuthError";
  }
}

export interface OpenAiPlanRegistrationLookup {
  readonly clientId: string;
  readonly subject: string;
  readonly email: string | null;
}

export interface OpenAiPlanRegistrationWrite {
  readonly accountId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly clientId: string;
  readonly email: string | null;
}

/** Token-free registration facts the commit seam returns for the terminal
 * status; the flow itself decides `readiness` from the granted scopes. */
export interface OpenAiPlanCommitSummary {
  readonly displayLabel: string;
  readonly backgroundConsent: boolean;
  readonly welcomeAcknowledged: boolean;
}

export interface OpenAiPlanSignInRequest {
  /** The initiating app session/editor attempt; opaque to this module. */
  readonly owner: string;
  /** An existing registration to re-authorize; omitted for a new account. */
  readonly accountId?: string;
}

export interface OpenAiPlanOAuthDeps {
  readonly vault: ProviderOAuthVault;
  /** Epoch milliseconds; owns the flow deadline (server-owned expiry). */
  readonly clock: () => number;
  /** All OpenAI discovery/JWKS/token traffic goes through this seam. */
  readonly fetch: typeof fetch;
  /** Token-free registration metadata for a re-login target. */
  readonly findRegistration: (accountId: string) => Promise<OpenAiPlanRegistrationLookup | null>;
  /** Token-free registration write; runs before the credential enters the vault. */
  readonly commitRegistration: (registration: OpenAiPlanRegistrationWrite) => Promise<OpenAiPlanCommitSummary>;
  /** The live runtime shares this queue with rotation and sign-out. */
  readonly runAccountExclusive?: <T>(accountId: string, work: () => Promise<T>) => Promise<T>;
  readonly markSignedIn?: (accountId: string) => Promise<unknown>;
}

export interface OpenAiPlanOAuthFlowManager {
  startSignIn(request: OpenAiPlanSignInRequest): Promise<ProviderOAuthLoginResponse>;
  /** One-use loopback navigation target for SO-24's launch route to 302 to. */
  launchSignIn(flowId: string, owner: string): Promise<string>;
  getStatus(flowId: string, owner: string): Promise<ProviderOAuthFlowStatus>;
  cancel(flowId: string, owner: string): Promise<ProviderOAuthFlowStatus>;
  cancelForAccount(accountId: string): Promise<void>;
  /** Stop every live listener; wired into the server shutdown lifecycle. */
  closeAll(): Promise<void>;
}

type FlowFailureReason = Extract<ProviderOAuthFlowStatus, { status: "failed" }>["reason"];
type AttemptState = "awaiting_callback" | "exchanging" | "committing" | "settled";

interface SignInAttempt {
  readonly flowId: string;
  readonly owner: string;
  readonly accountId: string;
  readonly kind: "new" | "returning";
  /** The client id sent on the authorize request (entrypoint or issued). */
  readonly authorizedClientId: string;
  /** Stored subject for a returning sign-in; null for a new registration. */
  readonly returningSubject: string | null;
  readonly expiresAtMs: number;
  readonly login: ProviderOAuthLoginResponse;
  readonly verifier: string;
  readonly nonce: string;
  readonly expectedState: string;
  readonly launchTicket: string;
  readonly exchangeAbort: AbortController;
  deadline?: ReturnType<typeof setTimeout>;
  /** Set after the listener binds; the redirect URI depends on the port. */
  port: number;
  redirectUri: string;
  authorizeUrl: string;
  server: Bun.Server<undefined> | null;
  launchTicketUsed: boolean;
  state: AttemptState;
  terminal: ProviderOAuthFlowStatus | null;
  readonly terminalWaiters: Array<(status: ProviderOAuthFlowStatus) => void>;
  settledAtMs: number | null;
}

// Non-strict on purpose: the documented token response carries additional
// fields (token_type, earliest_refresh_at, …) that must not fail the flow.
const tokenResponseSchema = z.object({
  access_token: z.string().min(1).max(16_384).regex(OPAQUE_VALUE_PATTERN),
  id_token: z.string().min(1).max(16_384).regex(OPAQUE_VALUE_PATTERN),
  refresh_token: z.string().min(1).max(16_384).regex(OPAQUE_VALUE_PATTERN).nullish(),
  expires_in: z.number().int().positive().max(31_536_000),
  scope: z.string().max(4_096).optional(),
});

const tokenGrantErrorSchema = z.object({ error: z.string() });

/** Exchange failures keep provider bodies out of every message. */
class TokenExchangeError extends Error {
  constructor(readonly reason: "invalid_grant" | "unusable") {
    super(reason === "invalid_grant"
      ? "The authorization code was rejected by the token endpoint."
      : "The token endpoint returned an unusable response.");
    this.name = "TokenExchangeError";
  }
}

function randomToken(): string {
  return randomBytes(RANDOM_TOKEN_BYTES).toString("base64url");
}

function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function isOpaqueValue(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength && OPAQUE_VALUE_PATTERN.test(value);
}

/** Fail closed: a response without a documented scope grants nothing.
 * Shared with the SO-23 refresh path — the one derivation of a granted-scope
 * string for both sign-in and rotation. */
export function parseGrantedScopes(scope: string | undefined): string[] {
  if (scope === undefined) return [];
  return scope.split(" ")
    .filter((token) => isOpaqueValue(token, 256) && SCOPE_TOKEN_PATTERN.test(token))
    .slice(0, 128);
}

function htmlResponse(body: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

function redirectResponse(location: string): Response {
  return new Response(null, {
    status: 302,
    headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" },
  });
}

function notFoundResponse(): Response {
  return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
}

export function createOpenAiPlanOAuthFlowManager(deps: OpenAiPlanOAuthDeps): OpenAiPlanOAuthFlowManager {
  const attempts = new Map<string, SignInAttempt>();
  let closed = false;

  function failedStatus(flowId: string, reason: FlowFailureReason): ProviderOAuthFlowStatus {
    return { status: "failed", flowId, reason };
  }

  function stopListener(attempt: SignInAttempt): void {
    const server = attempt.server;
    attempt.server = null;
    // Graceful stop: new connections are refused immediately (cleanup, one
    // terminal result), but the settle that happens WHILE serving the callback
    // must not force-close the connection the finish/retry page is still
    // writing on. The opposite choice (`stop(true)`) is the socks-bridge's —
    // it has no user-facing response in flight.
    if (server !== null) server.stop();
  }

  /** The once-only terminal transition; also the listener cleanup point. */
  function settle(attempt: SignInAttempt, status: ProviderOAuthFlowStatus): void {
    if (attempt.terminal !== null) return;
    attempt.terminal = status;
    attempt.state = "settled";
    attempt.settledAtMs = deps.clock();
    if (attempt.deadline) clearTimeout(attempt.deadline);
    attempt.exchangeAbort.abort();
    stopListener(attempt);
    for (const waiter of attempt.terminalWaiters.splice(0)) waiter(status);
  }

  function waitForTerminal(attempt: SignInAttempt): Promise<ProviderOAuthFlowStatus> {
    if (attempt.terminal !== null) return Promise.resolve(attempt.terminal);
    return new Promise((resolve) => { attempt.terminalWaiters.push(resolve); });
  }

  function requireAttempt(flowId: string, owner: string): SignInAttempt {
    const attempt = attempts.get(flowId);
    if (attempt === undefined || attempt.owner !== owner) throw new OpenAiPlanOAuthError("flow_not_found");
    return attempt;
  }

  /** The server-owned deadline includes the exchange, but not a write already admitted. */
  function settleExpired(attempt: SignInAttempt, deadlineReached = deps.clock() >= attempt.expiresAtMs): ProviderOAuthFlowStatus | null {
    if (attempt.terminal !== null || attempt.state === "committing" || !deadlineReached) return null;
    const expired: ProviderOAuthFlowStatus = { status: "expired", flowId: attempt.flowId };
    settle(attempt, expired);
    return expired;
  }

  function pruneSettledAttempts(): void {
    const nowMs = deps.clock();
    for (const [flowId, attempt] of attempts) {
      if (attempt.terminal !== null && attempt.settledAtMs !== null
        && nowMs - attempt.settledAtMs > SETTLED_ATTEMPT_RETENTION_MS) {
        attempts.delete(flowId);
      }
    }
  }

  function buildAuthorizeUrl(attempt: SignInAttempt, hostId: string, idTokenHint: string | null, email: string | null): string {
    const url = new URL(SIWC_AUTHORIZATION_ENDPOINT);
    const query = url.searchParams;
    query.set("response_type", "code");
    query.set("client_id", attempt.authorizedClientId);
    query.set("redirect_uri", attempt.redirectUri);
    query.set("scope", SIWC_SCOPES.join(" "));
    query.set("resource", CHATGPT_PLAN_ENDPOINT);
    query.set("state", attempt.expectedState);
    query.set("nonce", attempt.nonce);
    query.set("code_challenge", pkceChallenge(attempt.verifier));
    query.set("code_challenge_method", "S256");
    // The host identifier accompanies every authorization from this host; the
    // app-name hint is an initial dynamic-registration parameter only.
    query.set("ext_agent_host_id", hostId);
    if (attempt.kind === "new") query.set("agent_name_hint", SIWC_AGENT_NAME_HINT);
    if (idTokenHint !== null) query.set("id_token_hint", idTokenHint);
    if (email !== null) query.set("login_hint", email);
    return url.toString();
  }

  function handleLaunch(attempt: SignInAttempt, query: URLSearchParams): Response {
    const ticket = query.get("ticket");
    if (attempt.launchTicketUsed || attempt.state !== "awaiting_callback"
      || ticket === null || ticket !== attempt.launchTicket) {
      return htmlResponse(RETRY_HTML);
    }
    if (settleExpired(attempt) !== null) return htmlResponse(RETRY_HTML);
    attempt.launchTicketUsed = true;
    // The authorize URL leaves only as a top-level redirect, never as JSON.
    return redirectResponse(attempt.authorizeUrl);
  }

  function resolveIssuedClientId(attempt: SignInAttempt, callbackClientId: string | null): string | null {
    if (attempt.kind === "new") {
      // A new registration is complete only when the callback carries the
      // issued client id; the dynamic entrypoint id is never saved or used.
      if (callbackClientId === null || callbackClientId === DYNAMIC_AGENT_CLIENT_ID
        || !isOpaqueValue(callbackClientId, 1024)) {
        return null;
      }
      return callbackClientId;
    }
    // A returning callback may omit the client id; a supplied one must match
    // the pending registration exactly — never adopt another client's tokens.
    if (callbackClientId === null) return attempt.authorizedClientId;
    return callbackClientId === attempt.authorizedClientId ? attempt.authorizedClientId : null;
  }

  /** Claim the completion for this callback: fails on replays and on an
   * attempt that expired while the browser was away. */
  function claimCompletion(attempt: SignInAttempt): boolean {
    if (attempt.state !== "awaiting_callback" || attempt.terminal !== null) return false;
    if (settleExpired(attempt) !== null) return false;
    attempt.state = "exchanging";
    return true;
  }

  async function exchangeAuthorizationCode(attempt: SignInAttempt, issuedClientId: string, code: string, tokenEndpoint: string): Promise<z.infer<typeof tokenResponseSchema>> {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: attempt.verifier,
      redirect_uri: attempt.redirectUri,
      client_id: issuedClientId,
      resource: CHATGPT_PLAN_ENDPOINT,
    });
    let response: Response;
    try {
      response = await deps.fetch(tokenEndpoint, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.any([attempt.exchangeAbort.signal, AbortSignal.timeout(PROVIDER_FETCH_TIMEOUT_MS)]),
      });
    } catch {
      throw new TokenExchangeError("unusable");
    }
    if (!response.ok) {
      let detail: unknown = null;
      try {
        detail = await response.json();
      } catch {
        detail = null;
      }
      const grantError = tokenGrantErrorSchema.safeParse(detail);
      if (grantError.success && grantError.data.error === "invalid_grant") {
        throw new TokenExchangeError("invalid_grant");
      }
      throw new TokenExchangeError("unusable");
    }
    let parsed: z.infer<typeof tokenResponseSchema>;
    try {
      parsed = tokenResponseSchema.parse(await response.json());
    } catch {
      throw new TokenExchangeError("unusable");
    }
    return parsed;
  }

  async function completeSignIn(attempt: SignInAttempt, issuedClientId: string, code: string): Promise<Response> {
    const failWith = (reason: FlowFailureReason): Response => {
      settle(attempt, failedStatus(attempt.flowId, reason));
      return htmlResponse(RETRY_HTML);
    };
    let discovery: OpenIdConfiguration;
    try {
      discovery = await fetchOpenIdConfiguration(deps.fetch, attempt.exchangeAbort.signal);
      attempt.exchangeAbort.signal.throwIfAborted();
    } catch {
      return failWith("provider_unavailable");
    }
    let keys: JsonWebKeyRecord[];
    try {
      keys = await fetchJsonWebKeySet(deps.fetch, discovery.jwksUri, attempt.exchangeAbort.signal);
      attempt.exchangeAbort.signal.throwIfAborted();
    } catch {
      return failWith("provider_unavailable");
    }
    let token: z.infer<typeof tokenResponseSchema>;
    try {
      token = await exchangeAuthorizationCode(attempt, issuedClientId, code, discovery.tokenEndpoint);
    } catch (error) {
      return failWith(error instanceof TokenExchangeError && error.reason === "invalid_grant"
        ? "invalid_callback"
        : "provider_unavailable");
    }
    const grantedScopes = parseGrantedScopes(token.scope);
    const identity = validatePlanSignInIdentity({
      idToken: token.id_token,
      keys,
      expectedIssuer: SIWC_ISSUER,
      expectedClientId: issuedClientId,
      expectedNonce: attempt.nonce,
      nowMs: deps.clock(),
      existingSubject: attempt.returningSubject,
    });
    if (!identity.ok) return failWith(identity.reason);

    // The final ownership fence is inside the write queue, not before waiting
    // for it. Cancellation/expiry can settle the exchange without writing.
    const persist = async (): Promise<Response> => {
      if (attempt.terminal !== null || attempt.state !== "exchanging" || settleExpired(attempt) !== null) {
        return htmlResponse(RETRY_HTML);
      }
      attempt.state = "committing";
      const commit = await deps.commitRegistration({
        accountId: attempt.accountId, issuer: SIWC_ISSUER, subject: identity.subject,
        clientId: issuedClientId, email: identity.email,
      });
      const credential: ProviderOAuthCredentialRecord = {
        registrationId: attempt.accountId, issuer: SIWC_ISSUER, subject: identity.subject, clientId: issuedClientId,
        accessToken: token.access_token, refreshToken: token.refresh_token ?? null, idToken: token.id_token,
        expiresAt: new Date(deps.clock() + token.expires_in * 1000).toISOString(), scopes: grantedScopes,
      };
      await deps.vault.save(credential);
      await deps.markSignedIn?.(attempt.accountId);
      settle(attempt, {
        status: "signed_in",
        flowId: attempt.flowId,
        account: {
          accountId: attempt.accountId,
          displayLabel: commit.displayLabel,
          email: identity.email,
          readiness: grantedScopes.includes(SIWC_DIRECT_SCOPE) ? "ready" : "permission_required",
          backgroundConsent: commit.backgroundConsent,
          welcomeAcknowledged: commit.welcomeAcknowledged,
        },
      });
      return htmlResponse(FINISH_HTML);
    };
    try {
      return await (deps.runAccountExclusive ? deps.runAccountExclusive(attempt.accountId, persist) : persist());
    } catch {
      return failWith("vault_unavailable");
    }
  }

  async function handleCallback(attempt: SignInAttempt, query: URLSearchParams): Promise<Response> {
    // A callback whose state does not match the pending attempt is ignored
    // entirely: it consumes nothing and settles nothing.
    if (query.get("state") !== attempt.expectedState) return htmlResponse(RETRY_HTML);
    if (attempt.state !== "awaiting_callback") return htmlResponse(RETRY_HTML);
    if (settleExpired(attempt) !== null) return htmlResponse(RETRY_HTML);
    const oauthError = query.get("error");
    if (oauthError !== null) {
      settle(attempt, oauthError === "access_denied"
        ? { status: "declined", flowId: attempt.flowId }
        : failedStatus(attempt.flowId, "provider_unavailable"));
      return htmlResponse(RETRY_HTML);
    }
    const issuedClientId = resolveIssuedClientId(attempt, query.get("client_id"));
    if (issuedClientId === null) return failFastCallback(attempt, "invalid_callback");
    const code = query.get("code");
    if (code === null || !isOpaqueValue(code, 2048)) return failFastCallback(attempt, "invalid_callback");
    if (!claimCompletion(attempt)) return htmlResponse(RETRY_HTML);
    return completeSignIn(attempt, issuedClientId, code);
  }

  /** Settle a pre-exchange rejection: the state matched, so this callback
   * owns the attempt and the flow ends here. */
  function failFastCallback(attempt: SignInAttempt, reason: FlowFailureReason): Response {
    settle(attempt, failedStatus(attempt.flowId, reason));
    return htmlResponse(RETRY_HTML);
  }

  function routeListenerRequest(attempt: SignInAttempt, request: Request): Response | Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET") return notFoundResponse();
    if (url.pathname === LAUNCH_PATH) return handleLaunch(attempt, url.searchParams);
    if (url.pathname === CALLBACK_PATH) {
      return handleCallback(attempt, url.searchParams).catch(() => {
        // A completion bug must still leave exactly one terminal result and a
        // safe page; the underlying error is never echoed.
        if (attempt.terminal === null) settle(attempt, failedStatus(attempt.flowId, "provider_unavailable"));
        return htmlResponse(RETRY_HTML);
      });
    }
    return notFoundResponse();
  }

  async function startSignIn(request: OpenAiPlanSignInRequest): Promise<ProviderOAuthLoginResponse> {
    if (closed) throw new OpenAiPlanOAuthError("listener_unavailable");
    if (typeof request.owner !== "string" || !isOpaqueValue(request.owner, 256)) {
      throw new OpenAiPlanOAuthError("invalid_request");
    }
    let lookup: OpenAiPlanRegistrationLookup | null = null;
    let idTokenHint: string | null = null;
    if (request.accountId !== undefined) {
      if (!isProviderPlanBindingId(request.accountId)) throw new OpenAiPlanOAuthError("account_not_found");
      lookup = await deps.findRegistration(request.accountId);
      if (lookup === null) throw new OpenAiPlanOAuthError("account_not_found");
      try {
        const retained = await deps.vault.read(request.accountId);
        // The hint may be expired; it identifies the account. Omitted after a
        // sign-out cleared the retained token.
        idTokenHint = retained?.issuer === SIWC_ISSUER && retained.clientId === lookup.clientId
          && retained.subject === lookup.subject ? retained.idToken : null;
      } catch (error) {
        if (error instanceof ProviderOAuthVaultError) throw new OpenAiPlanOAuthError("vault_unavailable");
        throw error;
      }
    }
    let hostId: string;
    try {
      hostId = await deps.vault.getHostId();
    } catch (error) {
      if (error instanceof ProviderOAuthVaultError) throw new OpenAiPlanOAuthError("vault_unavailable");
      throw error;
    }

    if (closed) throw new OpenAiPlanOAuthError("listener_unavailable");
    pruneSettledAttempts();

    const flowId = `flow_${crypto.randomUUID()}`;
    const expiresAtMs = deps.clock() + FLOW_TTL_MS;
    const attempt: SignInAttempt = {
      flowId,
      owner: request.owner,
      accountId: request.accountId ?? `reg_${crypto.randomUUID()}`,
      kind: request.accountId === undefined ? "new" : "returning",
      authorizedClientId: lookup?.clientId ?? DYNAMIC_AGENT_CLIENT_ID,
      returningSubject: lookup?.subject ?? null,
      expiresAtMs,
      login: {
        flowId,
        launchPath: providerOAuthLaunchPath(flowId),
        expiresAt: new Date(expiresAtMs).toISOString(),
      },
      verifier: randomToken(),
      nonce: randomToken(),
      expectedState: randomToken(),
      launchTicket: randomToken(),
      exchangeAbort: new AbortController(),
      port: 0,
      redirectUri: "",
      authorizeUrl: "",
      server: null,
      launchTicketUsed: false,
      state: "awaiting_callback",
      terminal: null,
      terminalWaiters: [],
      settledAtMs: null,
    };
    try {
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => routeListenerRequest(attempt, req),
      });
      // The bound port is what makes the redirect URI; without it the listener
      // is unusable, so treat a missing port as a bind failure.
      const port = server.port;
      if (port === undefined) {
        server.stop();
        throw new OpenAiPlanOAuthError("listener_unavailable");
      }
      attempt.server = server;
      attempt.port = port;
    } catch (error) {
      if (error instanceof OpenAiPlanOAuthError) throw error;
      throw new OpenAiPlanOAuthError("listener_unavailable");
    }
    attempt.redirectUri = `http://127.0.0.1:${attempt.port}${CALLBACK_PATH}`;
    attempt.authorizeUrl = buildAuthorizeUrl(attempt, hostId, idTokenHint, lookup?.email ?? null);
    attempts.set(flowId, attempt);
    attempt.deadline = setTimeout(() => { settleExpired(attempt, true); }, FLOW_TTL_MS);
    attempt.deadline.unref();
    return attempt.login;
  }

  async function cancelAttempt(attempt: SignInAttempt): Promise<ProviderOAuthFlowStatus> {
    if (attempt.terminal !== null) return attempt.terminal;
    // Once a write starts it owns the outcome. A parked exchange does not.
    if (attempt.state === "committing") return waitForTerminal(attempt);
    const cancelled: ProviderOAuthFlowStatus = { status: "cancelled", flowId: attempt.flowId };
    settle(attempt, cancelled);
    return cancelled;
  }

  return {
    startSignIn,
    launchSignIn: async (flowId, owner) => {
      const attempt = requireAttempt(flowId, owner);
      if (attempt.terminal !== null || attempt.state !== "awaiting_callback"
        || settleExpired(attempt) !== null) {
        throw new OpenAiPlanOAuthError("flow_not_found");
      }
      return `http://127.0.0.1:${attempt.port}${LAUNCH_PATH}?ticket=${attempt.launchTicket}`;
    },
    getStatus: async (flowId, owner) => {
      const attempt = requireAttempt(flowId, owner);
      if (attempt.terminal !== null) return attempt.terminal;
      const expired = settleExpired(attempt);
      return expired ?? { status: "waiting", flowId: attempt.flowId };
    },
    cancel: async (flowId, owner) => cancelAttempt(requireAttempt(flowId, owner)),
    cancelForAccount: async (accountId) => {
      await Promise.all([...attempts.values()].filter((attempt) => attempt.accountId === accountId).map(cancelAttempt));
    },
    closeAll: async () => {
      closed = true;
      await Promise.all([...attempts.values()].map(cancelAttempt));
      attempts.clear();
    },
  };
}
