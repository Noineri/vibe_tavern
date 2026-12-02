/**
 * Classify SDK and external-provider errors into stable UI categories.
 * Retry wrappers and VT errors take precedence over HTTP status mapping;
 * network/message heuristics cover non-SDK provider failures.
 */

import { NoOutputGeneratedError } from "ai";
import { APICallError, JSONParseError, TypeValidationError } from "@ai-sdk/provider";
import { isRecord } from "@vibe-tavern/domain";

import { ProviderExecutionError } from "./provider-execution-types.js";
import type { ProviderErrorCategory } from "./provider-execution-types.js";
import { isDomainError } from "../../shared/errors.js";
import { OpenAiPlanBackgroundDeniedError, OpenAiPlanInvocationError } from "../../domain/providers/siwc/openai-plan-invocation.js";
import type { OpenAiPlanInvocationFailureReason } from "../../domain/providers/siwc/openai-plan-invocation.js";

// ─── external-provider error shapes ───────────────────────────────────────

interface ApiCallErrorLike {
  statusCode?: number;
  isRetryable?: boolean;
  data?: unknown;
  responseBody?: string;
  message?: string;
  url?: string;
  responseHeaders?: unknown;
  cause?: unknown;
}

interface RetryErrorLike {
  errors: unknown[];
  lastError?: unknown;
  reason?: string;
}

// ─── helpers ───────────────────────────────────────────────────────────────

function asRetryError(error: unknown): RetryErrorLike | null {
  if (!isRecord(error)) return null;
  const errors = error.errors;
  if (!Array.isArray(errors) || errors.length === 0) return null;
  return { errors, lastError: error.lastError, reason: typeof error.reason === "string" ? error.reason : undefined };
}

function asApiCallError(error: unknown): ApiCallErrorLike | null {
  if (APICallError.isInstance(error)) return error;
  if (!isRecord(error)) return null;
  // APICallError carries statusCode as a number; presence of other SDK fields
  // strengthens the match but statusCode alone is sufficient and is what the
  // status-mapping below keys off.
  if (typeof error.statusCode !== "number") return null;
  return {
    statusCode: error.statusCode,
    isRetryable: typeof error.isRetryable === "boolean" ? error.isRetryable : undefined,
    data: error.data,
    responseBody: typeof error.responseBody === "string" ? error.responseBody : undefined,
    message: typeof error.message === "string" ? error.message : undefined,
    url: typeof error.url === "string" ? error.url : undefined,
    responseHeaders: error.responseHeaders,
    cause: error.cause,
  };
}

const NETWORK_ERRNOS = new Set([
  "ENOTFOUND",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  // Bun fetch: the configured proxy refused the CONNECT tunnel.
  "ERR_PROXY_TUNNEL",
]);

const NETWORK_MESSAGE_RE = /fetch failed|getaddrinfo|socket hang up|write ECONN|network error|internet connection/i;

function isNetworkError(error: unknown): boolean {
  // Node system errors surface as `Error` with a `code` property (ENOTFOUND, …).
  // AI SDK wraps these as APICallError with statusCode undefined and the native
  // error in `cause`; `fetch failed` appears verbatim in the message.
  const rec = isRecord(error) ? error : null;
  if (rec) {
    const code = typeof rec.code === "string" ? rec.code : undefined;
    if (code && NETWORK_ERRNOS.has(code)) return true;
    const causeCode = isRecord(rec.cause) && typeof rec.cause.code === "string" ? rec.cause.code : undefined;
    if (causeCode && NETWORK_ERRNOS.has(causeCode)) return true;
  }
  if (error instanceof Error && NETWORK_MESSAGE_RE.test(error.message)) return true;
  if (typeof error === "string" && NETWORK_MESSAGE_RE.test(error)) return true;
  return false;
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    // Bare `{ name: 'AbortError' }` objects from some SDK paths.
    return isRecord(error) && error.name === "AbortError";
  }
  if (error.name === "AbortError") return true;
  // Playwright/Node DOMException for an aborted signal.
  if (error.name === "DOMException" && /abort/i.test(error.message)) return true;
  if ((error as Error & { code?: string }).code === "ABORT_ERR") return true;
  return false;
}

function isNoOutputGenerated(error: unknown): boolean {
  if (NoOutputGeneratedError.isInstance(error)) return true;
  if (!isRecord(error)) return false;
  if (typeof error.message === "string" && /no output generated/i.test(error.message)) return true;
  return false;
}

function isParseError(error: unknown): boolean {
  if (JSONParseError.isInstance(error) || TypeValidationError.isInstance(error)) return true;
  if (error instanceof SyntaxError) return true;
  if (isRecord(error)) {
    if (typeof error.message === "string" && /unexpected token|invalid json|json parse|unexpected end of json/i.test(error.message)) return true;
  }
  return false;
}

function classifyByStatus(statusCode: number): ProviderErrorCategory | null {
  if (statusCode === 401 || statusCode === 403) return "authentication";
  if (statusCode === 429) return "rate_limit";
  if (statusCode === 408 || statusCode === 504) return "timeout";
  if (statusCode === 400 || statusCode === 422) return "invalid_request";
  if (statusCode >= 500 && statusCode < 600) return "server_error";
  return null;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Non-JSON body — the expected outcome for plain-text provider errors;
    // callers treat undefined as "no envelope" and fall through.
    return undefined;
  }
}

const PROXY_ERROR_MESSAGE_RE = /proxy_error/i;

/** NovelAI rejects trial (recaptcha) and tier-limited generations with a
 *  provider message that is NOT an invalid-key signal — the key itself is
 *  valid, but the account lacks an active subscription. Match the two texts
 *  NovelAI returns so they classify as `subscription_required` rather than the
 *  status mapping's `invalid_request` / `authentication`. */
const NOVELAI_SUBSCRIPTION_RE =
  /recaptcha token is required for trial generations|model not allowed for user tier/i;

/** The local Antigravity proxy wraps its own upstream failures as
 *  `{"error":{"message":…,"type":"proxy_error"}}` — with a WRONG 4xx
 *  status (live incident 2026-08-17: HTTP 400 for a dead upstream socket).
 *  The envelope means the failure is proxy-side and transient, so it must be
 *  classified BEFORE the status mapping, where a literal 400 would wrongly
 *  read as the client's invalid request. */
function isProxyErrorEnvelope(apiLike: ApiCallErrorLike): boolean {
  if (apiLike.responseBody !== undefined) {
    const parsed = tryParseJson(apiLike.responseBody);
    if (isRecord(parsed) && isRecord(parsed.error) && parsed.error.type === "proxy_error") return true;
  }
  // Message fallback for proxies that surface the envelope type only in the
  // error text (no parseable body).
  return apiLike.message !== undefined && PROXY_ERROR_MESSAGE_RE.test(apiLike.message);
}

/** NovelAI subscription/tier rejection — matched against the parsed body
 *  `message` and the error message itself. Like the proxy-envelope check, it
 *  runs BEFORE the status mapping: a 400 recaptcha is not the client's invalid
 *  request and a 403 tier rejection is not a bad key. */
function isNovelaiSubscriptionError(apiLike: ApiCallErrorLike): boolean {
  if (apiLike.responseBody !== undefined) {
    const parsed = tryParseJson(apiLike.responseBody);
    if (isRecord(parsed) && typeof parsed.message === "string" && NOVELAI_SUBSCRIPTION_RE.test(parsed.message)) {
      return true;
    }
  }
  return apiLike.message !== undefined && NOVELAI_SUBSCRIPTION_RE.test(apiLike.message);
}

// ─── ChatGPT plan route states (SO-37, wave 3 items 6–7) ──────────────────

/**
 * The plan-route recovery states — the slice of {@link ProviderErrorCategory}
 * this module's plan classifier produces. The wire contract lives in
 * `packages/api-contracts/src/wire-types.ts` (the literals there); the seven
 * states distinguish plan usage limits, revoked/expired authorization,
 * missing consent, ineligible workspace, unsupported input, temporary
 * provider failure, and helper unavailability.
 */
export type ProviderPlanErrorCategory =
  | "plan_usage_limit"
  | "plan_authorization"
  | "plan_consent_required"
  | "plan_ineligible"
  | "plan_unsupported"
  | "plan_provider_unavailable"
  | "plan_helper_unavailable";

/** The provider's typed `subscription_sharing_*` codes (SIWC errors-and-
 * recovery) → the plan state each prescribes. A plan limit must never read
 * as `rate_limit` off its 429, and a before-output `response.failed` frame's
 * SDK-derived 500 must never read as `server_error` — so this mapping runs
 * BEFORE the status mapping. */
const PLAN_CATEGORY_BY_PROVIDER_CODE: Record<string, ProviderPlanErrorCategory> = {
  subscription_sharing_usage_limit_exceeded: "plan_usage_limit",
  subscription_sharing_invalid_user: "plan_authorization",
  subscription_sharing_user_not_eligible: "plan_ineligible",
  subscription_sharing_unsupported_capability: "plan_unsupported",
  subscription_sharing_route_not_supported: "plan_unsupported",
  subscription_sharing_usage_unavailable: "plan_provider_unavailable",
  subscription_sharing_user_unavailable: "plan_provider_unavailable",
};

/** The SO-31 invocation transport's fixed failure vocabulary → plan states.
 * The local-infrastructure and transport-misuse reasons stay untyped: their
 * fixed credential-free message is the honest action, and no plan state
 * matches a broken vault, a misconfigured registration, or our own
 * request-shape bug. */
const PLAN_CATEGORY_BY_INVOCATION_REASON: Record<OpenAiPlanInvocationFailureReason, ProviderPlanErrorCategory | undefined> = {
  needs_sign_in: "plan_authorization",
  permission_required: "plan_consent_required",
  terminal_grant: "plan_authorization",
  transient: "plan_provider_unavailable",
  invalid_client: undefined,
  vault_unavailable: undefined,
  unsupported_request: undefined,
  invalid_request_body: undefined,
};

/** SO-35's catalog refusal vocabulary (openai-plan-models.ts) → plan states,
 * read off the DomainError `details` the catalog refusals carry. The
 * `not_ready`, `invalid_client`, and `vault_unavailable` reasons stay untyped
 * for the same reason as the invocation module's local failures. */
const PLAN_CATEGORY_BY_CATALOG_REASON: Record<string, ProviderPlanErrorCategory> = {
  needs_sign_in: "plan_authorization",
  permission_required: "plan_consent_required",
  terminal_grant: "plan_authorization",
  helper_not_ready: "plan_helper_unavailable",
  transient: "plan_provider_unavailable",
  provider_error: "plan_provider_unavailable",
};

/**
 * The plan states whose prescribed recovery is NOT a bounded retry. The AI
 * SDK's retry predicate keys on `APICallError.isRetryable === true`; the plan
 * model wrapper clears that flag for these states, so a plan usage limit —
 * and every other terminal plan failure — halts automatic retries and cannot
 * silently replay. `plan_provider_unavailable` deliberately stays outside:
 * the temporary-failure state keeps its prescribed bounded retry.
 */
export const OPENAI_PLAN_TERMINAL_RECOVERY_CATEGORIES: ReadonlySet<ProviderPlanErrorCategory> = new Set([
  "plan_usage_limit",
  "plan_authorization",
  "plan_consent_required",
  "plan_ineligible",
  "plan_unsupported",
  "plan_helper_unavailable",
] as const);

const SUBSCRIPTION_SHARING_CODE_RE = /^subscription_sharing_/;

/** Walk a parsed body/data envelope for the typed code — the carrier chain
 * the SDK produces (`error.code`, `data.error.code`, the `response.failed`
 * frame's `data.response.error.code`). Depth-bounded to the frame's shape. */
function firstSubscriptionSharingCode(value: unknown, depth: number): string | null {
  if (depth > 3 || !isRecord(value)) return null;
  const code = value.code;
  if (typeof code === "string" && SUBSCRIPTION_SHARING_CODE_RE.test(code)) return code;
  for (const key of ["error", "response"] as const) {
    const found = firstSubscriptionSharingCode(value[key], depth + 1);
    if (found !== null) return found;
  }
  return null;
}

/** The provider's typed plan code, wherever the SDK put it — structured
 * fields only (the direct `code` field, the parsed `data` envelope, the raw
 * JSON body). The message text is NEVER scanned: a code quoted inside a
 * message is not a typed signal, and message scanning is how unsanitized
 * provider text leaks into decisions. */
function extractSubscriptionSharingCode(error: unknown): string | null {
  if (!isRecord(error)) return null;
  if (typeof error.code === "string" && SUBSCRIPTION_SHARING_CODE_RE.test(error.code)) return error.code;
  const fromData = firstSubscriptionSharingCode(error.data, 1);
  if (fromData !== null) return fromData;
  if (typeof error.responseBody === "string") {
    const fromBody = firstSubscriptionSharingCode(tryParseJson(error.responseBody), 1);
    if (fromBody !== null) return fromBody;
  }
  return null;
}

// ─── public API ────────────────────────────────────────────────────────────

/** Compiler-checked member list: a new wire category MUST be added here or
 * the recorded-category guard below silently stops honoring it (and the
 * compiler fails on the missing key). */
const PROVIDER_ERROR_CATEGORY_MEMBERS: Record<ProviderErrorCategory, true> = {
  network: true,
  authentication: true,
  subscription_required: true,
  rate_limit: true,
  invalid_request: true,
  server_error: true,
  timeout: true,
  aborted: true,
  empty_response: true,
  parse_error: true,
  plan_usage_limit: true,
  plan_authorization: true,
  plan_consent_required: true,
  plan_ineligible: true,
  plan_unsupported: true,
  plan_provider_unavailable: true,
  plan_helper_unavailable: true,
  unknown: true,
};

function isProviderErrorCategory(value: unknown): value is ProviderErrorCategory {
  return typeof value === "string" && value in PROVIDER_ERROR_CATEGORY_MEMBERS;
}

/**
 * The ONE ChatGPT-plan classification: VT's typed SIWC failures (the SO-36
 * background denial, the SO-31 invocation transport's fixed reasons) and the
 * provider's typed `subscription_sharing_*` codes, wherever the SDK carried
 * them. Returns `undefined` when the error carries no plan signal — callers
 * keep their ordinary classification. This is also the seam the plan model
 * wrapper uses to mark terminal plan failures non-retryable before the AI
 * SDK's automatic retry fires.
 */
export function classifyOpenAiPlanError(error: unknown): ProviderPlanErrorCategory | undefined {
  if (error instanceof OpenAiPlanBackgroundDeniedError) return "plan_consent_required";
  if (error instanceof OpenAiPlanInvocationError) return PLAN_CATEGORY_BY_INVOCATION_REASON[error.reason];
  const code = extractSubscriptionSharingCode(error);
  if (code === null) return undefined;
  // Only the seven documented codes map; an unknown subscription_sharing_*
  // variant stays untyped (today's status/message behavior) so a preview
  // change surfaces for the wave-7 re-verification instead of silently
  // masquerading as a state we guessed.
  return PLAN_CATEGORY_BY_PROVIDER_CODE[code];
}

/**
 * Map an error raised by the provider execution layer to a stable category.
 *
 * Unwraps AI SDK `RetryError` (to its `lastError`) and recognizes VT
 * `DomainError` short-circuits, then falls through to status-code and
 * network/abort heuristics. Returns `"unknown"` when no signal matches rather
 * than guessing — callers should treat `unknown` as "show the raw message".
 */
export function classifyProviderError(error: unknown): ProviderErrorCategory {
  // 0. ProviderExecutionError — already classified at the execution boundary;
  //    respect it instead of re-deriving. This matters because the class also
  //    carries a `statusCode`, which asApiCallError would duck-type and could
  //    map to a *different* category than the one the boundary chose (e.g. an
  //    aborted request that happens to surface a 504). Short-circuiting keeps
  //    the two paths consistent. ONE upgrade: a typed plan code in the kept
  //    cause (SO-31 keeps the `response.failed` payload as `cause` for exactly
  //    this classifier) is strictly more specific than the boundary's
  //    placeholder category — a plan limit must not stay `empty_response`.
  if (error instanceof ProviderExecutionError) {
    const planUpgrade = error.cause !== undefined ? classifyOpenAiPlanError(error.cause) : undefined;
    return planUpgrade ?? error.category;
  }

  // 0.5. VT's typed SIWC failures — fixed vocabulary, no provider text.
  const planTyped = classifyOpenAiPlanError(error);
  if (planTyped) return planTyped;

  // 1. VT DomainError — already typed on our side.
  if (isDomainError(error)) {
    // A boundary that saw the ORIGINAL error records its category in details
    // (stream-helpers keeps the in-band provider error's classification; the
    // app-factory error body writes the same `details.category` convention).
    // A valid recorded category is the most specific signal.
    const recorded = error.details?.category;
    if (isProviderErrorCategory(recorded)) return recorded;
    // The SIWC catalog/helper gates ride typed details codes.
    const detailsCode = error.details?.code;
    if (detailsCode === "chatgpt-plan-helper-not-ready") return "plan_helper_unavailable";
    if (detailsCode === "chatgpt-plan-catalog" && typeof error.details?.reason === "string") {
      const fromCatalog = PLAN_CATEGORY_BY_CATALOG_REASON[error.details.reason];
      if (fromCatalog) return fromCatalog;
    }
    switch (error.kind) {
      case "Cancelled":
        return "aborted";
      case "Unauthorized":
        return "authentication";
      // Provider / Internal / Validation / Conflict / NotFound — the original
      // cause is not preserved on DomainError, so we cannot classify further.
      default:
        return "unknown";
    }
  }

  // 2. AI SDK RetryError — unwrap to the last attempt, or honor an abort reason.
  const retry = asRetryError(error);
  if (retry) {
    if (retry.reason === "abort") return "aborted";
    const inner = retry.lastError ?? retry.errors[retry.errors.length - 1];
    return classifyProviderError(inner);
  }

  // 3. Explicit abort (signal aborted mid-request, no retry wrapper).
  if (isAbortError(error)) return "aborted";

  // 4. Empty generation — AI SDK NoOutputGeneratedError.
  if (isNoOutputGenerated(error)) return "empty_response";

  // 5. APICallError — the primary signal, keyed off statusCode. The plan
  //    route's typed subscription_sharing_* code is checked FIRST (a plan
  //    limit must not read as rate_limit off its 429; a before-output frame's
  //    SDK-derived 500 must not read as server_error), then the proxy-error
  //    envelope: it overrides the status code (a proxy-side failure wrapped
  //    as 400 is a transient server error, not the client's invalid request).
  const apiLike = asApiCallError(error);
  if (apiLike) {
    const fromPlanCode = classifyOpenAiPlanError(apiLike);
    if (fromPlanCode) return fromPlanCode;
    if (isProxyErrorEnvelope(apiLike)) return "server_error";
    if (isNovelaiSubscriptionError(apiLike)) return "subscription_required";
    const byStatus = apiLike.statusCode !== undefined ? classifyByStatus(apiLike.statusCode) : null;
    if (byStatus) return byStatus;
    // statusCode present but outside the mapped ranges, and no network/parse
    // signature — fall through to heuristics, then unknown.
  }

  // 6. Network / parse heuristics (apply to both the error itself and, for
  // APICallError, the underlying cause where Node errno lives).
  const probeTarget = apiLike?.cause ?? error;
  if (isNetworkError(probeTarget) || isNetworkError(error)) return "network";
  if (isParseError(error) || isParseError(apiLike?.cause)) return "parse_error";

  return "unknown";
}

/**
 * Extract the HTTP status code carried by an AI SDK / provider error, if any.
 * Unwraps RetryError first (mirroring {@link classifyProviderError}) so the
 * status of the real underlying APICallError is returned, not the wrapper's.
 * Companion to `classifyProviderError`; kept here so all duck-typing of SDK
 * error shapes lives in one module.
 */
export function extractProviderErrorStatusCode(error: unknown): number | undefined {
  const retry = asRetryError(error);
  if (retry) {
    const inner = retry.lastError ?? retry.errors[retry.errors.length - 1];
    return extractProviderErrorStatusCode(inner);
  }
  return asApiCallError(error)?.statusCode;
}
