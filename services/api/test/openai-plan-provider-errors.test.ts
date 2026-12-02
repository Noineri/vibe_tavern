/**
 * SO-37 — typed ChatGPT plan error codes and their recovery states (plan
 * SUBSCRIPTION_OAUTH_SIWC wave 3 items 6–7).
 *
 * The contract under test: sanitized actionable errors survive pre-stream
 * JSON, SSE (`response.failed`), and the account road with ONE typed code and
 * status shape; a plan usage limit is distinct from an ordinary rate limit
 * (it never retries and never replays); no secret reaches a surfaced message.
 *
 * The wire vocabulary is `ProviderErrorCategory` in
 * `packages/api-contracts/src/wire-types.ts` — the seven plan states ride as
 * new literal members the Wave 6 web consumers (SO-63) will read.
 *
 * fork #3 of services/api/test/openai-plan-model-wrapper.test.ts — the
 * recording fetch, invocation, and SSE fixture doubles (count header there;
 * openai-plan-executors.test.ts is fork #1, openai-plan-catalog.test.ts fork
 * #2; a fourth occurrence must unify).
 *
 * Testing L1:
 * 1. Paths — repo-relative workspace imports; no filesystem use at all (the
 *    SSE bodies are in-memory `Response` objects); no absolute or out-of-repo
 *    literals.
 * 2. Restores — no process-global state exists: the recording fetch, token
 *    supplier, and invocation are per-test constructed doubles passed as
 *    arguments; no `globalThis` patch, no env or i18n mutation, so nothing to
 *    restore.
 * 3. Determinism — zero sleeps: waits are awaited `generateText`/`streamText`
 *    outcomes and awaited rejections; the plan-limit path is terminal on the
 *    first attempt, so the real ai-core retry never parks a backoff delay in
 *    these tests (the temporary-failure pin asserts the retryable FLAG rather
 *    than waiting out the SDK's backoff).
 * 4. Platform — no path or OS assumptions; the pinned endpoint is enforced by
 *    the transport's own fail-closed check, not re-asserted here.
 * 5. Shared worker pool — nothing global to leak; every test builds its own
 *    doubles.
 * 6. Stable state — every assertion reads a settled outcome (awaited results,
 *    awaited rejections, requests captured after settle).
 * 7. Setup cost — no DB, no migrations, no listeners; fixtures are plain
 *    fixture strings.
 */

import { describe, expect, it } from "bun:test";
import { generateText, streamText } from "ai";
import type { LanguageModel, ModelMessage } from "ai";
import { APICallError } from "@ai-sdk/provider";
import type { LanguageModelV4, LanguageModelV4Prompt } from "@ai-sdk/provider";
import {
  classifyOpenAiPlanError,
  classifyProviderError,
  extractProviderErrorStatusCode,
  OPENAI_PLAN_TERMINAL_RECOVERY_CATEGORIES,
} from "../src/infrastructure/ai/provider-error-classifier.js";
import { extractProviderErrorMessage } from "../src/infrastructure/ai/provider-error-message.js";
import { wrapProviderExecutionError } from "../src/infrastructure/ai/provider-error-wrapper.js";
import { OpenAiPlanResponsesError, createOpenAiPlanResponsesModel } from "../src/infrastructure/ai/openai-plan-model-wrapper.js";
import { createMappedStream } from "../src/infrastructure/ai/stream-helpers.js";
import { detectPrefillRejection } from "../src/infrastructure/ai/prefill-rejection-detector.js";
import { OpenAiPlanBackgroundDeniedError, OpenAiPlanInvocationError, createOpenAiPlanInvocation } from "../src/domain/providers/siwc/openai-plan-invocation.js";
import { PROVIDER_PLAN_BINDING_KIND } from "@vibe-tavern/domain";
import { DomainError, providerError } from "../src/shared/errors.js";
import { ProviderExecutionError } from "../src/infrastructure/ai/provider-execution-types.js";
import type { ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";

// ─── Fixtures (fork #3 of openai-plan-model-wrapper.test.ts) ────────────────

const ACCOUNT_ID = "acct_plan_errors_1";
const SYNTHETIC_TOKEN = "vt-synthetic-plan-error-token";
const PLAN_MODEL = "gpt-5.2";
const LIMIT_PROVIDER_MESSAGE = "You've hit your plan usage limit for this fixture.";
const UNAVAILABLE_PROVIDER_MESSAGE = "Plan usage is temporarily unavailable for this fixture.";

/** The v4 call prompt the direct doGenerate/doStream pins ride. */
const PLAN_PROMPT: LanguageModelV4Prompt = [
  { role: "user", content: [{ type: "text", text: "Say hello." }] },
];

/** The ai-level prompt the real generateText/streamText pipeline rides. */
const SDK_PROMPT: ModelMessage[] = [{ role: "user", content: "Say hello." }];

function sseResponse(events: unknown[]): Response {
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const RESPONSE_CREATED = { type: "response.created", response: { id: "resp_err", created_at: 1, model: PLAN_MODEL } };

// The message item lifecycle the SDK's full pipeline requires before a text
// delta can exist (see the fork source's OUTPUT_ITEM_ADDED note).
const OUTPUT_ITEM_ADDED = {
  type: "response.output_item.added",
  output_index: 0,
  item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
};

const textDelta = (delta: string): unknown => ({ type: "response.output_text.delta", item_id: "msg_1", delta });

const RESPONSE_FAILED_LIMIT = {
  type: "response.failed",
  sequence_number: 7,
  response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: LIMIT_PROVIDER_MESSAGE } },
};

const RESPONSE_FAILED_UNAVAILABLE = {
  type: "response.failed",
  sequence_number: 7,
  response: { error: { code: "subscription_sharing_usage_unavailable", message: UNAVAILABLE_PROVIDER_MESSAGE } },
};

/** The marked plain-object shape `@ai-sdk/openai`'s stream transform enqueues
 * as an error part for an AFTER-output response.failed frame (verified in the
 * installed provider: `createProviderStreamError` carries message, code,
 * statusCode, isRetryable, data). */
const STREAM_LIMIT_ERROR_OBJECT = {
  message: LIMIT_PROVIDER_MESSAGE,
  type: "response.failed",
  code: "subscription_sharing_usage_limit_exceeded",
  statusCode: 500,
  isRetryable: true,
  data: RESPONSE_FAILED_LIMIT,
};

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly bodyText: string | null;
}

/** Recording base fetch double — the family's cast-free `typeof fetch`
 * derivation (Bun's fetch type carries `preconnect`). */
function makeRecordingFetch(respond: (request: { url: string; init: RequestInit }) => Response): {
  fetch: ProviderFetch;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const sealed: ProviderFetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const requestInit: RequestInit = init ?? {};
      requests.push({
        url,
        method: requestInit.method ?? "GET",
        headers: new Headers(requestInit.headers),
        bodyText: typeof requestInit.body === "string" ? requestInit.body : null,
      });
      return Promise.resolve(respond({ url, init: requestInit }));
    },
    { preconnect: globalThis.fetch.preconnect },
  );
  return { fetch: sealed, requests };
}

/** Narrow the wrapped model union to the v4 member the plan path always is —
 * a string identifier or a wrong spec version is a defect this suite must not
 * paper over (the fork source's asV4Model guard). */
function asV4Model(model: LanguageModel): LanguageModelV4 {
  if (typeof model === "string") throw new Error("the plan model resolved to a string identifier");
  if (model.specificationVersion !== "v4") throw new Error(`expected a v4 model, got '${model.specificationVersion}'`);
  return model;
}

/** The plan transport over the recording fetch: the same materialization beat
 * as the production composition, with the token supplier injected. */
function makePlanModel(fetch: ProviderFetch): LanguageModelV4 {
  const invocation = createOpenAiPlanInvocation({
    getAccessToken: async (accountId) => {
      if (accountId !== ACCOUNT_ID) return { ok: false as const, reason: "needs_sign_in" as const };
      return { ok: true as const, accessToken: SYNTHETIC_TOKEN };
    },
  });
  return asV4Model(createOpenAiPlanResponsesModel({ model: PLAN_MODEL, transportFetch: invocation.transportFetch(ACCOUNT_ID, fetch) }));
}

/** Drain a mapped stream to its terminal rejection (the SSE road's walk
 * throws on the in-band error part). */
async function drainToRejection(stream: AsyncIterable<unknown>): Promise<unknown> {
  try {
    for await (const _part of stream) {
      // Consume until the walk throws.
    }
  } catch (error) {
    return error;
  }
  throw new Error("the mapped stream ended without the expected rejection");
}

// ─── The seven states distinguish one from another (wave 3 item 6) ──────────

describe("typed plan error categories — the seven states", () => {
  it("a plan usage limit is plan_usage_limit — not the ordinary rate_limit", () => {
    expect(classifyProviderError(STREAM_LIMIT_ERROR_OBJECT)).toBe("plan_usage_limit");
    // The SAME status without the typed code stays the ordinary category.
    expect(classifyProviderError({ statusCode: 429 })).toBe("rate_limit");
    // A 429 carrying the code is the plan limit, not rate_limit.
    expect(classifyProviderError({
      statusCode: 429,
      data: { error: { code: "subscription_sharing_usage_limit_exceeded", message: LIMIT_PROVIDER_MESSAGE } },
    })).toBe("plan_usage_limit");
  });

  it("revoked or expired authorization is plan_authorization", () => {
    expect(classifyProviderError({
      statusCode: 401,
      data: { response: { error: { code: "subscription_sharing_invalid_user", message: "identity not accepted" } } },
    })).toBe("plan_authorization");
    // The account road's terminal token outcomes land in the same state.
    expect(classifyOpenAiPlanError(new OpenAiPlanInvocationError("needs_sign_in"))).toBe("plan_authorization");
    expect(classifyOpenAiPlanError(new OpenAiPlanInvocationError("terminal_grant"))).toBe("plan_authorization");
  });

  it("missing consent is plan_consent_required", () => {
    expect(classifyOpenAiPlanError(new OpenAiPlanBackgroundDeniedError({ kind: PROVIDER_PLAN_BINDING_KIND.local, accountId: ACCOUNT_ID }))).toBe("plan_consent_required");
    // The identity-only credential (the "Enable ChatGPT plan" state) is the
    // same consent state on the catalog road.
    expect(classifyProviderError(providerError("This ChatGPT account has not granted the ChatGPT plan permission; enable it before listing models.", {
      code: "chatgpt-plan-catalog",
      reason: "permission_required",
    }))).toBe("plan_consent_required");
  });

  it("an ineligible workspace is plan_ineligible", () => {
    expect(classifyProviderError({
      statusCode: 403,
      responseBody: JSON.stringify({ error: { code: "subscription_sharing_user_not_eligible", message: "workspace not eligible" } }),
    })).toBe("plan_ineligible");
  });

  it("unsupported input and unsupported routes are plan_unsupported", () => {
    expect(classifyProviderError({
      statusCode: 400,
      data: { error: { code: "subscription_sharing_unsupported_capability", message: "capability not supported" } },
    })).toBe("plan_unsupported");
    expect(classifyProviderError({
      statusCode: 403,
      data: { error: { code: "subscription_sharing_route_not_supported", message: "route not supported" } },
    })).toBe("plan_unsupported");
    // The wrapper's own pre-request tool refusal is the same state.
    expect(classifyProviderError(new OpenAiPlanResponsesError("tool_choice_unsupported", "The plan route cannot force the tool 'x'."))).toBe("plan_unsupported");
  });

  it("temporary provider failure is plan_provider_unavailable — the bounded-retry state", () => {
    expect(classifyProviderError({
      statusCode: 503,
      data: { error: { code: "subscription_sharing_usage_unavailable", message: UNAVAILABLE_PROVIDER_MESSAGE } },
    })).toBe("plan_provider_unavailable");
    expect(classifyProviderError({
      statusCode: 503,
      data: { response: { error: { code: "subscription_sharing_user_unavailable", message: "user unavailable" } } },
    })).toBe("plan_provider_unavailable");
    // The token service's transient outcome is the same temporary state.
    expect(classifyOpenAiPlanError(new OpenAiPlanInvocationError("transient"))).toBe("plan_provider_unavailable");
    expect(classifyProviderError(providerError("OpenAI refused the ChatGPT plan model listing.", {
      code: "chatgpt-plan-catalog",
      reason: "provider_error",
    }))).toBe("plan_provider_unavailable");
  });

  it("helper unavailability is plan_helper_unavailable (reserved; only the pre-helper gates route there)", () => {
    expect(classifyProviderError(providerError("ChatGPT plan execution over a helper link is not available until the wave-4 helper transport.", {
      code: "chatgpt-plan-helper-not-ready",
    }))).toBe("plan_helper_unavailable");
    expect(classifyProviderError(providerError("ChatGPT plan model discovery over a helper link is not available until the wave-4 helper transport.", {
      code: "chatgpt-plan-catalog",
      reason: "helper_not_ready",
    }))).toBe("plan_helper_unavailable");
  });

  it("terminal recovery set: everything but the temporary state halts retries", () => {
    for (const category of ["plan_usage_limit", "plan_authorization", "plan_consent_required", "plan_ineligible", "plan_unsupported", "plan_helper_unavailable"] as const) {
      expect(OPENAI_PLAN_TERMINAL_RECOVERY_CATEGORIES.has(category)).toBe(true);
    }
    expect(OPENAI_PLAN_TERMINAL_RECOVERY_CATEGORIES.has("plan_provider_unavailable")).toBe(false);
  });

  it("local-infrastructure failures keep today's untyped behavior (fixed message is the action)", () => {
    expect(classifyProviderError(providerError("ChatGPT plan model discovery is not available without an authorized plan transport.", {
      code: "chatgpt-plan-catalog",
      reason: "not_ready",
    }))).toBe("unknown");
    expect(classifyProviderError(new OpenAiPlanInvocationError("vault_unavailable"))).toBe("unknown");
    expect(classifyProviderError(new OpenAiPlanInvocationError("invalid_client"))).toBe("unknown");
  });

  it("detection reads structured fields only — a code quoted in message text is not a plan error", () => {
    expect(classifyProviderError({ statusCode: 500, message: `upstream said ${"subscription_sharing_usage_limit_exceeded"} verbatim` })).toBe("server_error");
  });

  it("a bare detail body keeps its HTTP status mapping — the text is diagnostic only", () => {
    expect(classifyProviderError({ statusCode: 401, responseBody: JSON.stringify({ detail: "identity not accepted" }) })).toBe("authentication");
    expect(classifyProviderError({ statusCode: 403, responseBody: JSON.stringify({ detail: "region blocked" }) })).toBe("authentication");
    expect(extractProviderErrorMessage({ statusCode: 401, responseBody: JSON.stringify({ detail: "identity not accepted" }), message: "identity not accepted" })).toBe("identity not accepted");
  });
});

// ─── Recorded categories and cause upgrades survive the boundaries ──────────

describe("recorded categories, cause upgrades, and message survival", () => {
  it("a DomainError carrying a boundary-recorded category returns it verbatim", () => {
    expect(classifyProviderError(providerError(LIMIT_PROVIDER_MESSAGE, { category: "plan_usage_limit" }))).toBe("plan_usage_limit");
    // An unknown string is not a category — the kind mapping applies.
    expect(classifyProviderError(providerError("x", { category: "bogus" }))).toBe("unknown");
    // The existing DomainError pins keep their behavior (no details).
    expect(classifyProviderError(new DomainError({ kind: "Provider", message: "provider failed" }))).toBe("unknown");
  });

  it("a ProviderExecutionError upgrades from its cause's typed plan code", () => {
    const aggregate = new OpenAiPlanResponsesError("stream_without_completion", LIMIT_PROVIDER_MESSAGE, { cause: STREAM_LIMIT_ERROR_OBJECT });
    expect(classifyProviderError(aggregate)).toBe("plan_usage_limit");
    // Without a plan-coded cause the stored category stands (SO-31's pin).
    const plain = new OpenAiPlanResponsesError("stream_without_completion", "ended without completion");
    expect(classifyProviderError(plain)).toBe("empty_response");
  });

  it("the marked stream error object's message survives (the SSE road's text)", () => {
    expect(extractProviderErrorMessage(STREAM_LIMIT_ERROR_OBJECT)).toBe(LIMIT_PROVIDER_MESSAGE);
    // And the response.failed frame shape through APICallError data.
    const beforeOutput = new APICallError({
      message: LIMIT_PROVIDER_MESSAGE,
      url: "https://api.openai.com/v1/responses",
      requestBodyValues: {},
      statusCode: 500,
      responseBody: JSON.stringify(RESPONSE_FAILED_LIMIT),
      data: RESPONSE_FAILED_LIMIT,
      isRetryable: true,
    });
    expect(extractProviderErrorMessage(beforeOutput)).toBe(LIMIT_PROVIDER_MESSAGE);
    expect(classifyProviderError(beforeOutput)).toBe("plan_usage_limit");
  });

  it("no secret reaches the surfaced shape", () => {
    const error = new APICallError({
      message: LIMIT_PROVIDER_MESSAGE,
      url: "https://api.openai.com/v1/responses",
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders: { "x-fixture": `Bearer ${SYNTHETIC_TOKEN}` },
      responseBody: JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded", message: LIMIT_PROVIDER_MESSAGE } }),
      data: { error: { code: "subscription_sharing_usage_limit_exceeded", message: LIMIT_PROVIDER_MESSAGE } },
      isRetryable: false,
    });
    const wrapped = wrapProviderExecutionError(error, "openai");
    expect(wrapped).toBeInstanceOf(ProviderExecutionError);
    expect(wrapped.category).toBe("plan_usage_limit");
    expect(wrapped.statusCode).toBe(429);
    expect(wrapped.message).toBe(LIMIT_PROVIDER_MESSAGE);
    expect(wrapped.message.includes(SYNTHETIC_TOKEN)).toBe(false);
    expect(wrapped.message.includes("Bearer")).toBe(false);
  });
});

// ─── Pre-stream road: one typed code and status shape, no repeated calls ────

describe("pre-stream plan-limit 429 through the real pipeline", () => {
  it("classifies plan_usage_limit with its status and fires exactly one request", async () => {
    const { fetch, requests } = makeRecordingFetch(() => new Response(
      JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded", message: LIMIT_PROVIDER_MESSAGE } }),
      { status: 429, headers: { "content-type": "application/json" } },
    ));
    let failure: unknown;
    try {
      await generateText({ model: makePlanModel(fetch), prompt: SDK_PROMPT });
    } catch (error) {
      failure = error;
    }
    expect(APICallError.isInstance(failure)).toBe(true);
    expect(classifyProviderError(failure)).toBe("plan_usage_limit");
    expect(extractProviderErrorStatusCode(failure)).toBe(429);
    expect(extractProviderErrorMessage(failure)).toBe(LIMIT_PROVIDER_MESSAGE);
    expect(requests).toHaveLength(1);
    // The boundary the JSON road reads: one ProviderExecutionError shape.
    const wrapped = wrapProviderExecutionError(failure, "openai");
    expect(wrapped.category).toBe("plan_usage_limit");
    expect(wrapped.statusCode).toBe(429);
    expect(wrapped.message.includes(SYNTHETIC_TOKEN)).toBe(false);
  });

  for (const code of ["chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context"]) {
    it(`a signed-permission 403 (${code}) keeps its status and asks for grant recovery without retries`, async () => {
      const { fetch, requests } = makeRecordingFetch(() => Response.json({
        error: { code, message: "The signed permission context does not allow this operation." },
      }, { status: 403 }));
      let failure: unknown;
      try {
        await generateText({ model: makePlanModel(fetch), prompt: SDK_PROMPT });
      } catch (error) {
        failure = error;
      }
      expect(wrapProviderExecutionError(failure, "openai")).toMatchObject({ category: "plan_consent_required", statusCode: 403 });
      expect(requests).toHaveLength(1);
    });
  }

  it("an ineligible 403 keeps its status and never reads as authentication", async () => {
    const { fetch, requests } = makeRecordingFetch(() => new Response(
      JSON.stringify({ error: { code: "subscription_sharing_user_not_eligible", message: "workspace not eligible" } }),
      { status: 403, headers: { "content-type": "application/json" } },
    ));
    let failure: unknown;
    try {
      await generateText({ model: makePlanModel(fetch), prompt: SDK_PROMPT });
    } catch (error) {
      failure = error;
    }
    expect(classifyProviderError(failure)).toBe("plan_ineligible");
    expect(extractProviderErrorStatusCode(failure)).toBe(403);
    expect(requests).toHaveLength(1);
  });
});

// ─── Before-output response.failed: the plan limit halts the SDK retry ──────

describe("before-output response.failed through the real ai-core retry", () => {
  it("a plan usage limit makes exactly one provider call (no automatic retry)", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => {
      void url;
      return sseResponse([RESPONSE_CREATED, RESPONSE_FAILED_LIMIT]);
    });
    let failure: unknown;
    try {
      await generateText({ model: makePlanModel(fetch), prompt: SDK_PROMPT });
    } catch (error) {
      failure = error;
    }
    // The ai-core default is two retries; the limit must be terminal on the
    // FIRST attempt — one request, one failure.
    expect(requests).toHaveLength(1);
    expect(APICallError.isInstance(failure)).toBe(true);
    expect((failure as APICallError).isRetryable).toBe(false);
    expect(classifyProviderError(failure)).toBe("plan_usage_limit");
    expect(extractProviderErrorMessage(failure)).toBe(LIMIT_PROVIDER_MESSAGE);
    expect(extractProviderErrorMessage(failure).includes(SYNTHETIC_TOKEN)).toBe(false);
  });

  it("the limit's terminal flag preserves the classification inputs", async () => {
    const { fetch } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, RESPONSE_FAILED_LIMIT]));
    let failure: unknown;
    try {
      await makePlanModel(fetch).doStream({ prompt: PLAN_PROMPT });
    } catch (error) {
      failure = error;
    }
    expect(APICallError.isInstance(failure)).toBe(true);
    const apiFailure = failure as APICallError;
    expect(apiFailure.isRetryable).toBe(false);
    expect(apiFailure.statusCode).toBe(500);
    expect(apiFailure.message).toBe(LIMIT_PROVIDER_MESSAGE);
    expect(classifyProviderError(apiFailure)).toBe("plan_usage_limit");
  });

  it("a temporary provider failure keeps the bounded-retry flag (ai-core may retry it)", async () => {
    const { fetch, requests } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, RESPONSE_FAILED_UNAVAILABLE]));
    let failure: unknown;
    try {
      await makePlanModel(fetch).doStream({ prompt: PLAN_PROMPT });
    } catch (error) {
      failure = error;
    }
    // One attempt at this seam; the FLAG is what the ai-core retry reads —
    // the temporary state must keep it retryable.
    expect(requests).toHaveLength(1);
    expect(APICallError.isInstance(failure)).toBe(true);
    expect((failure as APICallError).isRetryable).toBe(true);
    expect(classifyProviderError(failure)).toBe("plan_provider_unavailable");
  });
});

// ─── After-output response.failed: the SSE road keeps code and message ──────

describe("after-output response.failed through the real streamText pipeline", () => {
  it("the mapped stream records the typed category and the provider message", async () => {
    const { fetch } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Hel"), RESPONSE_FAILED_LIMIT]));
    const result = streamText({ model: makePlanModel(fetch), prompt: SDK_PROMPT });
    const { stream } = createMappedStream(result.stream);

    const failure = await drainToRejection(stream);
    expect(failure).toBeInstanceOf(DomainError);
    const domainFailure = failure as DomainError;
    expect(domainFailure.details?.category).toBe("plan_usage_limit");
    expect(classifyProviderError(domainFailure)).toBe("plan_usage_limit");
    expect(extractProviderErrorMessage(domainFailure)).toBe(LIMIT_PROVIDER_MESSAGE);
    expect(extractProviderErrorMessage(domainFailure).includes(SYNTHETIC_TOKEN)).toBe(false);
  });

  it("the nonstreaming aggregate upgrades through the kept cause", async () => {
    const { fetch } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, OUTPUT_ITEM_ADDED, textDelta("Hel"), RESPONSE_FAILED_LIMIT]));
    let failure: unknown;
    try {
      await makePlanModel(fetch).doGenerate({ prompt: PLAN_PROMPT });
    } catch (error) {
      failure = error;
    }
    const wrapped = wrapProviderExecutionError(failure, "openai");
    expect(wrapped).toBeInstanceOf(ProviderExecutionError);
    expect(wrapped.category).toBe("plan_usage_limit");
    expect(wrapped.message).toBe(LIMIT_PROVIDER_MESSAGE);
  });
});

// ─── Existing retry custody stays intact ────────────────────────────────────

describe("existing retry custody", () => {
  it("a plan-limit message never triggers the prefill continuation retry", () => {
    expect(detectPrefillRejection({ status: 429, message: LIMIT_PROVIDER_MESSAGE })).toBe(false);
    expect(detectPrefillRejection({ message: LIMIT_PROVIDER_MESSAGE, responseBody: JSON.stringify(RESPONSE_FAILED_LIMIT) })).toBe(false);
  });
});
