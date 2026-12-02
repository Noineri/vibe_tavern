/**
 * Private credential materialization seam for the ChatGPT-plan Responses
 * transport (plan SO-31, wave 3 item 1).
 *
 * This module is the ONLY place a ChatGPT plan access token becomes an
 * outbound HTTP credential: `createOpenAiPlanInvocation` turns a token
 * supplier plus the account cancel registry into the `fetch` the plan model
 * is constructed with. At request time that fetch
 *
 * 1. resolves a current access token for the bound account through the
 *    injected supplier (SO-23's token manager satisfies it structurally);
 * 2. sets `Authorization: Bearer <token>` on the outgoing request — the
 *    token is materialized per request at this boundary and is never copied
 *    into a provider profile, a model object, a log, or a response;
 * 3. registers the call with the account cancel registry for its lifetime,
 *    so an account sign-out aborts it mid-flight (SO-23's `calls`);
 * 4. enforces the shared wire sanitizer ({@link sanitizeOpenAiPlanResponsesRequest})
 *    on the actual outgoing request body, whatever the caller passed.
 *
 * The transport accepts exactly one request shape: a POST to the pinned
 * Responses endpoint (`CHATGPT_PLAN_ENDPOINT` + `/responses`) with a JSON
 * body. Anything else fails closed — one wire policy, on both the direct and
 * the helper route (wave 4 reuses {@link sanitizeOpenAiPlanResponsesRequest}).
 *
 * Every failure is a fixed, credential-free word ({@link OpenAiPlanInvocationError.reason});
 * SO-37's classifier owns the user-facing mapping.
 *
 * @module providers/siwc/openai-plan-invocation
 */

import {
  CHATGPT_PLAN_ENDPOINT, PROVIDER_AUTH_KIND, PROVIDER_PLAN_BINDING_KIND,
  type ProviderAuthorization, type ProviderPlanBinding,
} from "@vibe-tavern/domain";
import type { ProviderFetch } from "../provider-fetch-factory.js";
import { assertSiwcOwnerAdmission } from "../../mobile-access/mobile-auth.js";
import type { OpenAiPlanTokenOutcome } from "./openai-plan-tokens.js";
import type { AccountPlanCallRegistry } from "./provider-oauth-account-service.js";

// ---------------------------------------------------------------------------
// Wire policy — the shared sanitizer
// ---------------------------------------------------------------------------

/** Request fields the plan route forbids (the plan's omit list, verbatim).
 * The sanitizer deletes them from the actual outgoing body whatever the
 * caller or the SDK produced. */
export const OPENAI_PLAN_RESPONSES_OMITTED_FIELDS = [
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
] as const;

/** Fixed, credential-free failure vocabulary. The token-failure reasons are
 * SO-23's {@link OpenAiPlanTokenOutcome} reasons; the last two name transport
 * misuse (a request that is not the pinned JSON Responses POST). */
export type OpenAiPlanInvocationFailureReason =
  | "needs_sign_in"
  | "permission_required"
  | "terminal_grant"
  | "transient"
  | "invalid_client"
  | "vault_unavailable"
  | "unsupported_request"
  | "invalid_request_body";

const ERROR_MESSAGES: Record<OpenAiPlanInvocationFailureReason, string> = {
  needs_sign_in: "This ChatGPT account needs a fresh sign-in before it can run plan requests.",
  permission_required: "This ChatGPT account has not granted ChatGPT plan usage.",
  terminal_grant: "This ChatGPT account's plan authorization is no longer usable; sign in again.",
  transient: "The ChatGPT plan token service is temporarily unavailable; try again.",
  invalid_client: "This Vibe Tavern installation's OpenAI registration is misconfigured.",
  vault_unavailable: "Local ChatGPT plan credential storage is unavailable.",
  unsupported_request: "The ChatGPT plan transport only accepts POST requests to the pinned Responses endpoint.",
  invalid_request_body: "The ChatGPT plan transport only accepts a JSON Responses request body.",
};

/** Raised at the transport boundary with a fixed, credential-free reason. */
export class OpenAiPlanInvocationError extends Error {
  constructor(readonly reason: OpenAiPlanInvocationFailureReason, message: string = ERROR_MESSAGES[reason]) {
    super(message);
    this.name = "OpenAiPlanInvocationError";
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The supported tool subset on the plan route: function tools and custom
 * tools only — every hosted/provider tool type is stripped. */
function isSupportedPlanToolEntry(entry: unknown): entry is Record<string, unknown> & { name: string } {
  return isJsonObject(entry) && typeof entry.name === "string" && (entry.type === "function" || entry.type === "custom");
}

/** Normalize one Responses input item: an explicit `role: "system"` item is
 * rejected by the plan route, so the wire carries developer items instead.
 * The model wrapper maps prompts at the SDK seam; this rewrite is the last
 * defense that keeps the outgoing request on the approved shape. */
function normalizeInputItem(item: unknown): unknown {
  if (isJsonObject(item) && item.role === "system") return { ...item, role: "developer" };
  return item;
}

/** Keep `tool_choice` only when it still names surviving tools: a named tool
 * that was stripped cannot be honored, and an `allowed_tools` list is
 * filtered to the surviving names (dropped entirely when none survive). */
function sanitizeToolChoice(toolChoice: unknown, keptToolNames: ReadonlySet<string>): unknown {
  if (!isJsonObject(toolChoice)) return toolChoice;
  if (toolChoice.type === "tool" || toolChoice.type === "function" || toolChoice.type === "custom") {
    return typeof toolChoice.name === "string" && keptToolNames.has(toolChoice.name) ? toolChoice : undefined;
  }
  if (toolChoice.type === "allowed_tools" && Array.isArray(toolChoice.tools)) {
    const kept = toolChoice.tools.filter(
      (entry) => isJsonObject(entry) && entry.type === "function" && typeof entry.name === "string" && keptToolNames.has(entry.name),
    );
    return kept.length > 0 ? { ...toolChoice, tools: kept } : undefined;
  }
  return toolChoice;
}

/**
 * Enforce the shared plan wire policy on one outgoing Responses request body.
 *
 * Returns the sanitized JSON string to send. Rules: `store:false` and
 * `stream:true` are mandatory; `input` must be an array of context items;
 * explicit system items ride as developer items; `previous_response_id` and
 * the full {@link OPENAI_PLAN_RESPONSES_OMITTED_FIELDS} omit list are deleted;
 * supported function/custom tools ride in developer `additional_tools` input
 * items, not flat SDK top-level declarations. Keep a named `tool_choice` only
 * if that tool survived. A helper hop can apply the same policy again without
 * adding a second declaration.
 */
export function sanitizeOpenAiPlanResponsesRequest(body: unknown): string {
  let parsed: unknown = body;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw new OpenAiPlanInvocationError("invalid_request_body");
    }
  }
  if (!isJsonObject(parsed)) throw new OpenAiPlanInvocationError("invalid_request_body");

  const sanitized: Record<string, unknown> = { ...parsed };
  sanitized.store = false;
  sanitized.stream = true;

  if (!Array.isArray(sanitized.input)) throw new OpenAiPlanInvocationError("invalid_request_body");
  const keptToolNames = new Set<string>();
  const declareTools = (value: unknown) => {
    if (!Array.isArray(value)) return [];
    const tools = value.filter(isSupportedPlanToolEntry);
    for (const tool of tools) keptToolNames.add(tool.name);
    return tools.length > 0 ? [{ type: "additional_tools", role: "developer", tools }] : [];
  };
  sanitized.input = [
    ...declareTools(sanitized.tools),
    ...sanitized.input.flatMap((item: unknown): unknown[] => {
      if (!isJsonObject(item) || item.type !== "additional_tools") return [normalizeInputItem(item)];
      if (item.role !== "developer" || !Array.isArray(item.tools)) throw new OpenAiPlanInvocationError("invalid_request_body");
      return declareTools(item.tools);
    }),
  ];
  delete sanitized.tools;

  // Stateless route: the full history travels in `input` every time.
  delete sanitized.previous_response_id;
  for (const field of OPENAI_PLAN_RESPONSES_OMITTED_FIELDS) delete sanitized[field];
  const choice = sanitizeToolChoice(sanitized.tool_choice, keptToolNames);
  if (choice === undefined) delete sanitized.tool_choice;
  else sanitized.tool_choice = choice;

  return JSON.stringify(sanitized);
}

// ---------------------------------------------------------------------------
// Background activity admission (SO-36, wave 3 item 4)
// ---------------------------------------------------------------------------

/** Why a caller asks to run on a plan binding. An ACTIVITY cause means the
 * user asked for this run (a manual summary or compaction, an owner-requested
 * route); BACKGROUND means automatic maintenance (automatic summaries,
 * automatic compaction). Opening a pane or pairing a server is never consent —
 * only the stored per-binding record counts. */
export type OpenAiPlanActivityCause = "activity" | "background";

/** The structural slice of the SO-12 consent store the reader needs
 * (`ProviderOAuthStore` satisfies it; `ProviderPlanMetadata` in
 * provider-plan-authority.ts is the same pick). */
export interface OpenAiPlanConsentMetadata {
  getRegistration(id: string): Promise<{ backgroundConsentAt: string | null; signedOutAt: string | null } | null>;
  getLink(id: string): Promise<{ backgroundConsentAt: string | null; revokedAt: string | null } | null>;
}

/** Whether a plan binding's CURRENT stored record grants background use.
 * Every call re-reads the rows, so a revocation (or a sign-out, which clears
 * the marker) stops the next admission at once — never a cached answer. */
export type OpenAiPlanBackgroundConsentReader = (binding: ProviderPlanBinding) => Promise<boolean>;

/** Compose the consent reader over the SO-12 consent store: a local binding
 * reads its registration (consent marker AND a signed-in row), a helper
 * binding reads its link (consent marker AND an unrevoked row). */
export function readOpenAiPlanBackgroundConsent(metadata: OpenAiPlanConsentMetadata): OpenAiPlanBackgroundConsentReader {
  return async (binding) => {
    if (binding.kind === PROVIDER_PLAN_BINDING_KIND.local) {
      const row = await metadata.getRegistration(binding.accountId);
      return row !== null && row.signedOutAt === null && row.backgroundConsentAt !== null;
    }
    const row = await metadata.getLink(binding.linkId);
    return row !== null && row.revokedAt === null && row.backgroundConsentAt !== null;
  };
}

/** Raised when a background caller asks to run on a plan binding whose stored
 * record does not grant background use. Fixed, credential-free message; the
 * automatic callers mark the denial and perform zero provider calls — they
 * never fall back to another billing path. */
export class OpenAiPlanBackgroundDeniedError extends Error {
  constructor(readonly binding: ProviderPlanBinding, options?: ErrorOptions) {
    super("Automatic background use of this ChatGPT plan binding is not permitted.", options);
    this.name = "OpenAiPlanBackgroundDeniedError";
  }
}

/**
 * The ONE admission decision for a caller that wants to execute on a plan
 * binding (SO-36, wave 3 item 4): an activity cause is always admitted — the
 * user asked for this run; background use is admitted only when the binding's
 * CURRENT explicit per-binding permission answers true through `readConsent`
 * at admission time. An absent reader, a `false` answer, or a reader failure
 * all deny (fail closed); a denial throws
 * {@link OpenAiPlanBackgroundDeniedError} BEFORE any provider call. An
 * API-key authorization (or none) is not this route's concern and passes.
 */
export async function admitOpenAiPlanActivity(
  authorization: ProviderAuthorization | undefined,
  cause: OpenAiPlanActivityCause,
  readConsent?: OpenAiPlanBackgroundConsentReader,
): Promise<void> {
  if (authorization?.authKind !== PROVIDER_AUTH_KIND.chatgptPlan) return;
  assertSiwcOwnerAdmission();
  if (cause === "activity") return;
  const binding = authorization.planBinding;
  if (readConsent === undefined) throw new OpenAiPlanBackgroundDeniedError(binding);
  let granted: boolean;
  try {
    granted = await readConsent(binding);
  } catch (error) {
    // A consent read that cannot be answered cannot be granted: deny with the
    // cause preserved for diagnostics, never swallowed silently.
    throw new OpenAiPlanBackgroundDeniedError(binding, { cause: error });
  }
  if (!granted) throw new OpenAiPlanBackgroundDeniedError(binding);
}

// ---------------------------------------------------------------------------
// The invocation seam
// ---------------------------------------------------------------------------

/** Deps of the private plan transport. SO-23's token manager satisfies the
 * supplier structurally; SO-24 composes the one runtime instance. */
export interface OpenAiPlanInvocationDeps {
  /** Access-token supplier for a bound local account — SO-23's token
   * manager (`getAccessToken`) satisfies this structurally. */
  readonly getAccessToken: (accountId: string) => Promise<OpenAiPlanTokenOutcome>;
  /** In-flight plan-call registry — SO-23's account service exposes it as
   * `calls`; an account sign-out aborts every tracked call mid-flight. */
  readonly calls?: AccountPlanCallRegistry;
}

/** The authorized ChatGPT-plan transport for an account binding. */
export interface OpenAiPlanInvocation {
  /** The `fetch` the plan model is constructed with: materializes the
   * account's bearer token per request, tracks the call for account
   * cancellation, and enforces the shared wire sanitizer on the actual
   * outgoing body. `baseFetch` is the underlying transport (the caller's
   * proxy-aware fetch); it defaults to the ambient fetch when omitted. */
  readonly transportFetch: (accountId: string, baseFetch?: ProviderFetch) => ProviderFetch;
  /** Only composed on the headless runtime. The local helper, not this process, materializes credentials. */
  readonly helperTransportFetch?: (linkId: string) => ProviderFetch;
}

/** The ambient fetch as a `typeof fetch` value: Bun's fetch type requires
 * `preconnect`, and this seam is the single cast-free derivation (same shape
 * as the SO-24 composition root's globalFetchSeam). */
function globalFetchSeam(): ProviderFetch {
  return Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => globalThis.fetch(input, init),
    { preconnect: globalThis.fetch.preconnect },
  );
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/** Keep the account/run lease through body EOF, failure, or consumer cancel.
 * A fetch promise only owns the headers; the inference still runs after it. */
function retainResponseLease(response: Response, signal: AbortSignal, release: () => void): Response {
  if (!response.body) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  let closed = false;
  const finish = () => {
    closed = true;
    signal.removeEventListener("abort", abort);
    release();
  };
  let abort = () => { finish(); };
  const body = new ReadableStream<Uint8Array>({
    start(stream) {
      abort = () => {
        if (closed) return;
        finish();
        stream.error(signal.reason);
        void reader.cancel(signal.reason).catch(() => undefined);
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    },
    async pull(stream) {
      try {
        const result = await reader.read();
        if (closed) return;
        if (result.done) {
          finish();
          stream.close();
        } else stream.enqueue(result.value);
      } catch (error) {
        if (closed) return;
        finish();
        stream.error(error);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason);
    },
  }, { highWaterMark: 0 });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}

/**
 * Build the private credential materialization seam. Constructed ONCE at the
 * composition root; every plan call goes through one of its transports.
 */
export function createOpenAiPlanInvocation(deps: OpenAiPlanInvocationDeps): OpenAiPlanInvocation {
  const pinnedUrl = `${CHATGPT_PLAN_ENDPOINT}/responses`;

  return {
    transportFetch: (accountId, baseFetch) => {
      const transport = baseFetch ?? globalFetchSeam();
      return Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
          assertSiwcOwnerAdmission();
          // One wire policy: exactly the pinned Responses POST, nothing else.
          if (requestUrl(input) !== pinnedUrl || (init?.method ?? "GET") !== "POST") {
            throw new OpenAiPlanInvocationError("unsupported_request");
          }
          if (typeof init?.body !== "string") throw new OpenAiPlanInvocationError("invalid_request_body");

          const body = sanitizeOpenAiPlanResponsesRequest(init.body);
          const outerSignal = init.signal;
          outerSignal?.throwIfAborted();
          const controller = new AbortController();
          const onOuterAbort = () => controller.abort(outerSignal?.reason);
          outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
          // Register before token acquisition: sign-out also fences a request
          // waiting for a refresh, even if that refresh returns a valid token.
          const handle = deps.calls?.track(accountId, () => controller.abort());
          const release = () => {
            handle?.dispose();
            outerSignal?.removeEventListener("abort", onOuterAbort);
          };
          try {
            const outcome = await deps.getAccessToken(accountId);
            controller.signal.throwIfAborted();
            if (!outcome.ok) throw new OpenAiPlanInvocationError(outcome.reason);
            const headers = new Headers(init.headers);
            headers.set("authorization", `Bearer ${outcome.accessToken}`);
            const response = await transport(input, { ...init, redirect: "error", headers, body, signal: controller.signal });
            return retainResponseLease(response, controller.signal, release);
          } catch (error) {
            release();
            throw error;
          }
        },
        { preconnect: transport.preconnect },
      );
    },
  };
}
