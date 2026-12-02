/**
 * SO-31 outbound pins for the ChatGPT-plan Responses transport.
 *
 * The strict model policy is asserted at the ACTUAL outgoing request: an
 * injected base fetch records exactly what the SDK hands the plan transport
 * (URL, headers, sanitized JSON body), never a hand-rolled success
 * substitute. The real @ai-sdk/openai stack runs end to end through
 * `resolveModel` — no network, no `mock.module`.
 *
 * Testing L1:
 * 1. Paths — repo-relative workspace imports only; no filesystem, no path
 *    literals (the only URL literals are the wire facts under test).
 * 2. Restores — no process-global state exists: every double (base fetch,
 *    token supplier, cancel registry) is constructed per test and passed as
 *    an argument; no `globalThis.fetch` patch, no env, no i18n mutation.
 * 3. Determinism — zero sleeps; waits are parked deferred promises (the
 *    gated base fetch resolves `called` when reached and rejects on demand).
 * 4. Platform — no path separator, locale, or OS assumptions; URL checks are
 *    exact string equality against the pinned endpoint.
 * 5. Shared worker pool — nothing global to leak; each test builds its own
 *    invocation, registry, and fetch doubles.
 * 6. Stable state — every assertion reads a settled outcome (an awaited
 *    result, an awaited rejection, or a captured request after settle).
 * 7. Setup cost — no DB, no migrations, no listeners; SSE fixtures are
 *    in-memory Response bodies.
 *
 * forks: 3 — services/api/test/openai-plan-executors.test.ts (SO-32's
 * executor-level end-to-end suite forks the fetch/registry/invocation/SSE
 * fixture doubles declared here; a fourth occurrence must unify),
 * services/api/test/openai-plan-catalog.test.ts (SO-35's catalog/test-call
 * suite reaches the same doubles through fork #1),
 * services/api/test/openai-plan-provider-errors.test.ts (SO-37's error-road
 * suite reaches the same doubles through fork #1).
 */

import { describe, expect, it } from "bun:test";
import type { LanguageModelV4, LanguageModelV4Prompt, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import {
  CHATGPT_PLAN_ENDPOINT,
  COAUTHOR_TRANSPORT,
  GENERATION_MODE,
  PROVIDER_AUTH_KIND,
  PROVIDER_PLAN_BINDING_KIND,
} from "@vibe-tavern/domain";
import type { LanguageModel } from "ai";
import {
  OPENAI_PLAN_RESPONSES_OMITTED_FIELDS,
  OpenAiPlanInvocationError,
  createOpenAiPlanInvocation,
  sanitizeOpenAiPlanResponsesRequest,
} from "../src/domain/providers/siwc/openai-plan-invocation.js";
import type { OpenAiPlanTokenOutcome } from "../src/domain/providers/siwc/openai-plan-tokens.js";
import type { AccountPlanCallRegistry } from "../src/domain/providers/siwc/provider-oauth-account-service.js";
import type { ProviderFetch } from "../src/domain/providers/provider-fetch-factory.js";
import { resolveModel } from "../src/infrastructure/ai/provider-executor-utils.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";

// ─── Fixtures ────────────────────────────────────────────────────────────────

const ACCOUNT_ID = "acct_plan_1";
const SYNTHETIC_TOKEN = "vt-synthetic-plan-token";

/** A saved plan profile exactly as SO-14's route locks it: OpenAI preset,
 * pinned endpoint, chat mode, Responses transport, no API key. */
function makePlanProfile(planBinding: { kind: "local"; accountId: string } | { kind: "helper"; linkId: string }) {
  return {
    ...makeProviderProfileRow({
      providerPreset: "openai",
      endpoint: CHATGPT_PLAN_ENDPOINT,
      coauthorTransport: COAUTHOR_TRANSPORT.responses,
      generationMode: GENERATION_MODE.chat,
      apiKey: null,
    }),
    authorization: { authKind: PROVIDER_AUTH_KIND.chatgptPlan, planBinding },
  };
}

const LOCAL_PROFILE = makePlanProfile({ kind: PROVIDER_PLAN_BINDING_KIND.local, accountId: ACCOUNT_ID });

const PLAN_PROMPT: LanguageModelV4Prompt = [
  { role: "system", content: "You are a tavern keeper." },
  { role: "user", content: [{ type: "text", text: "Say hello." }] },
];

const SCENARIO_PROMPT: LanguageModelV4Prompt = [
  { role: "system", content: "<LORE> section." },
  { role: "system", content: "<NPC_list> section." },
  { role: "user", content: [{ type: "text", text: "Continue the scene." }] },
];

const ROLL_DICE_TOOL = {
  type: "function",
  name: "roll_dice",
  description: "Roll a die.",
  inputSchema: { type: "object", properties: { sides: { type: "number" } }, required: ["sides"], additionalProperties: false },
} as const;

function sseResponse(events: unknown[]): Response {
  const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const RESPONSE_CREATED = { type: "response.created", response: { id: "resp_test", created_at: 1, model: "gpt-5.2" } };

const textDelta = (delta: string): unknown => ({ type: "response.output_text.delta", item_id: "msg_1", delta });

const RESPONSE_COMPLETED = {
  type: "response.completed",
  response: { usage: { input_tokens: 3, output_tokens: 5, total_tokens: 8 } },
};

const RESPONSE_FAILED = {
  type: "response.failed",
  sequence_number: 7,
  response: { error: { code: "subscription_sharing_usage_limit_exceeded", message: "usage limit reached for this fixture" } },
};

const RESPONSE_INCOMPLETE = {
  type: "response.incomplete",
  response: { incomplete_details: { reason: "max_output_tokens" } },
};

/** A captured outgoing request as the plan transport received it. */
interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly bodyText: string | null;
}

function parseCapturedBody(request: CapturedRequest): Record<string, unknown> {
  if (typeof request.bodyText !== "string") throw new Error("the captured request carried no string JSON body");
  const parsed: unknown = JSON.parse(request.bodyText);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("the captured request body is not a JSON object");
  }
  return parsed as Record<string, unknown>;
}

/** Recording base fetch double — the same cast-free `typeof fetch` derivation
 * as the composition root's globalFetchSeam (Bun's fetch type carries
 * `preconnect`). */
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

/** Parked base fetch for the mid-flight abort test: resolves `called` when
 * the request arrives, then rejects only when the fetch's abort signal fires. */
function makeGatedFetch(): {
  fetch: ProviderFetch;
  called: Promise<void>;
} {
  let releaseCalled: (() => void) | undefined;
  const called = new Promise<void>((resolve) => { releaseCalled = resolve; });
  const sealed: ProviderFetch = Object.assign(
    (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      new Promise<Response>((_resolve, reject) => {
        releaseCalled?.();
        init?.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")), { once: true });
      }),
    { preconnect: globalThis.fetch.preconnect },
  );
  return { fetch: sealed, called };
}

interface RecordingRegistry extends AccountPlanCallRegistry {
  readonly trackedAccountIds: string[];
  disposedCount(): number;
  abortAll(): number;
}

function makeRecordingRegistry(): RecordingRegistry {
  const trackedAccountIds: string[] = [];
  const aborters = new Set<() => void>();
  let disposed = 0;
  const registry: RecordingRegistry = {
    trackedAccountIds,
    disposedCount: () => disposed,
    abortAll: () => {
      let count = 0;
      for (const onAbort of [...aborters]) {
        count += 1;
        onAbort();
      }
      return count;
    },
    track: (accountId, onAbort) => {
      trackedAccountIds.push(accountId);
      aborters.add(onAbort);
      return { dispose: () => { disposed += 1; aborters.delete(onAbort); } };
    },
    abortAllFor: (accountId) => {
      if (!trackedAccountIds.includes(accountId)) return 0;
      return registry.abortAll();
    },
  };
  return registry;
}

function makeInvocation(input: {
  tokens?: OpenAiPlanTokenOutcome[];
  registry?: AccountPlanCallRegistry;
}): { invocation: ReturnType<typeof createOpenAiPlanInvocation>; requestedTokens: string[] } {
  const queue = input.tokens ?? [{ ok: true, accessToken: SYNTHETIC_TOKEN }];
  const requestedTokens: string[] = [];
  return {
    invocation: createOpenAiPlanInvocation({
      getAccessToken: async (accountId) => {
        requestedTokens.push(accountId);
        return queue.length > 1 ? (queue.shift() as OpenAiPlanTokenOutcome) : (queue[0] as OpenAiPlanTokenOutcome);
      },
      ...(input.registry !== undefined ? { calls: input.registry } : {}),
    }),
    requestedTokens,
  };
}

/** Narrow `resolveModel`'s LanguageModel union to the v4 member the plan
 * path always resolves — a string identifier or a wrong spec version is a
 * defect this suite must not paper over. */
function asV4Model(model: LanguageModel): LanguageModelV4 {
  if (typeof model === "string") throw new Error("resolveModel returned a string model identifier");
  if (model.specificationVersion !== "v4") throw new Error(`expected a v4 model, got '${model.specificationVersion}'`);
  return model;
}

function resolvePlanModel(input: {
  profile?: ReturnType<typeof makePlanProfile>;
  invocation?: ReturnType<typeof createOpenAiPlanInvocation>;
  fetch?: ProviderFetch;
  transport?: Parameters<typeof resolveModel>[2];
}): LanguageModelV4 {
  return asV4Model(resolveModel(
    input.profile ?? LOCAL_PROFILE,
    "gpt-5.2",
    input.transport ?? COAUTHOR_TRANSPORT.responses,
    input.fetch,
    undefined,
    input.invocation === undefined ? undefined : { plan: input.invocation },
  ));
}

// ─── Credential materialization at the private transport boundary ───────────

describe("ChatGPT plan Responses transport — credential materialization", () => {
  it("materializes the supplier token at the transport on the pinned endpoint, never the profile key", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Hello."), RESPONSE_COMPLETED]));
    const { invocation, requestedTokens } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    const result = await model.doGenerate({ prompt: PLAN_PROMPT });

    expect(requestedTokens).toEqual([ACCOUNT_ID]);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(`${CHATGPT_PLAN_ENDPOINT}/responses`);
    expect(requests[0].method).toBe("POST");
    expect(requests[0].headers.get("authorization")).toBe(`Bearer ${SYNTHETIC_TOKEN}`);
    expect(LOCAL_PROFILE.apiKey).toBeNull();
    expect(result.content).toEqual([{ type: "text", text: "Hello." }]);
  });

  it("materializes a fresh token per request instead of copying one into the profile", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Hi."), RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({ tokens: [{ ok: true, accessToken: "tok_first" }, { ok: true, accessToken: "tok_second" }] });
    const model = resolvePlanModel({ invocation, fetch });

    await model.doGenerate({ prompt: PLAN_PROMPT });
    await model.doGenerate({ prompt: PLAN_PROMPT });

    expect(requests.map((request) => request.headers.get("authorization"))).toEqual(["Bearer tok_first", "Bearer tok_second"]);
    expect(LOCAL_PROFILE.apiKey).toBeNull();
  });

  it("fails the call before any outbound request when the supplier cannot produce a token", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({ tokens: [{ ok: false, reason: "needs_sign_in" }] });
    const model = resolvePlanModel({ invocation, fetch });

    await expect(model.doGenerate({ prompt: PLAN_PROMPT })).rejects.toBeInstanceOf(OpenAiPlanInvocationError);
    expect(requests).toHaveLength(0);
  });

  it("tracks the call with the account cancel registry for its lifetime and disposes after settle", async () => {
    const registry = makeRecordingRegistry();
    const { fetch } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Ok."), RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({ registry });
    const model = resolvePlanModel({ invocation, fetch });

    await model.doGenerate({ prompt: PLAN_PROMPT });

    expect(registry.trackedAccountIds).toEqual([ACCOUNT_ID]);
    expect(registry.disposedCount()).toBe(1);
  });

  it("owns cancellation until the response body ends, not just until headers arrive", async () => {
    const registry = makeRecordingRegistry();
    let sourceCancelled = false;
    let signal: AbortSignal | null | undefined;
    const { fetch } = makeRecordingFetch(({ init }) => {
      signal = init.signal;
      return new Response(new ReadableStream({ cancel() { sourceCancelled = true; } }));
    });
    const { invocation } = makeInvocation({ registry });
    const transport = invocation.transportFetch(ACCOUNT_ID, fetch);
    const response = await transport(`${CHATGPT_PLAN_ENDPOINT}/responses`, { method: "POST", body: '{"input":[]}' });
    const reader = response.body?.getReader();
    if (!reader) throw new Error("Expected the streamed response body");
    try {
      expect(registry.disposedCount()).toBe(0);
      expect(registry.abortAll()).toBe(1);
      expect(signal?.aborted).toBe(true);
      await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
      expect(sourceCancelled).toBe(true);
      expect(registry.disposedCount()).toBe(1);
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  });

  it("a sign-out abort during an in-flight call rejects the call and disposes the registration", async () => {
    const registry = makeRecordingRegistry();
    const { fetch, called } = makeGatedFetch();
    const { invocation } = makeInvocation({ registry });
    const model = resolvePlanModel({ invocation, fetch });

    const pending = model.doGenerate({ prompt: PLAN_PROMPT });
    await called;
    expect(registry.abortAll()).toBe(1);
    await expect(pending).rejects.toThrow();
    expect(registry.disposedCount()).toBe(1);
  });
});

// ─── The strict wire policy on the actual outgoing request ──────────────────

describe("ChatGPT plan Responses transport — strict wire policy", () => {
  it("sends the exact minimal wire body: developer input array, store false, stream true", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Hello."), RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    await model.doGenerate({ prompt: PLAN_PROMPT });

    const body = parseCapturedBody(requests[0]);
    expect(Object.keys(body).sort()).toEqual(["include", "input", "model", "store", "stream"]);
    expect(body.model).toBe("gpt-5.2");
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect(body.input).toEqual([
      { role: "developer", content: "You are a tavern keeper." },
      { role: "user", content: [{ type: "input_text", text: "Say hello." }] },
    ]);
  });

  it("maps every system message to a developer item in trace order", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Ok."), RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    await model.doGenerate({ prompt: SCENARIO_PROMPT });

    const body = parseCapturedBody(requests[0]);
    expect(body.input).toEqual([
      { role: "developer", content: "<LORE> section." },
      { role: "developer", content: "<NPC_list> section." },
      { role: "user", content: [{ type: "input_text", text: "Continue the scene." }] },
    ]);
  });

  it("strips the caller's sampler fields so they never reach the wire", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Ok."), RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    await model.doGenerate({
      prompt: PLAN_PROMPT,
      temperature: 0.7,
      topP: 0.9,
      maxOutputTokens: 256,
      seed: 11,
      stopSequences: ["STOP"],
      providerOptions: { openai: { previousResponseId: "resp_old" } },
    });

    const body = parseCapturedBody(requests[0]);
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_p");
    expect(body).not.toHaveProperty("max_output_tokens");
    expect(body).not.toHaveProperty("previous_response_id");
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
  });

  it("declares SDK function tools in a developer item and strips hosted tool types from the wire", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Ok."), RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    await model.doGenerate({
      prompt: PLAN_PROMPT,
      tools: [ROLL_DICE_TOOL, { type: "provider", id: "openai.web_search", name: "web_search", args: {} }],
      toolChoice: { type: "auto" },
    });

    const body = parseCapturedBody(requests[0]);
    expect(body).not.toHaveProperty("tools");
    expect(Array.isArray(body.input) ? body.input[0] : undefined).toEqual({
      type: "additional_tools",
      role: "developer",
      tools: [{
        type: "function",
        name: "roll_dice",
        description: "Roll a die.",
        parameters: { type: "object", properties: { sides: { type: "number" } }, required: ["sides"], additionalProperties: false },
        strict: false,
      }],
    });
    expect(body.tool_choice).toBe("auto");
  });

  it("refuses a tool choice naming a stripped tool before any outbound request", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    await expect(model.doGenerate({
      prompt: PLAN_PROMPT,
      tools: [{ type: "provider", id: "openai.web_search", name: "web_search", args: {} }],
      toolChoice: { type: "tool", toolName: "web_search" },
    })).rejects.toThrow();
    expect(requests).toHaveLength(0);
  });

  it("streams through the same wire policy with stream events intact", async () => {
    const { fetch, requests } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Hello."), RESPONSE_COMPLETED]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    const parts: LanguageModelV4StreamPart[] = [];
    const result = await model.doStream({ prompt: PLAN_PROMPT });
    for await (const part of result.stream) parts.push(part);

    expect(requests).toHaveLength(1);
    const body = parseCapturedBody(requests[0]);
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(parts.some((part) => part.type === "text-delta" && part.delta === "Hello.")).toBe(true);
    const finish = parts.find((part) => part.type === "finish");
    expect(finish?.type === "finish" && finish.finishReason.unified === "stop").toBe(true);
  });
});

// ─── Completion semantics of the aggregated nonstreaming call ───────────────

describe("ChatGPT plan Responses transport — aggregated completion semantics", () => {
  it("reports a truncated streaming result as an error instead of a successful finish", async () => {
    const { fetch } = makeRecordingFetch(() => sseResponse([RESPONSE_CREATED, textDelta("Partial.")]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });
    const { stream } = await model.doStream({ prompt: PLAN_PROMPT });
    const parts = await Array.fromAsync(stream);
    expect(parts.some((part) => part.type === "text-delta" && part.delta === "Partial.")).toBe(true);
    expect(parts.some((part) => part.type === "finish")).toBe(false);
    expect(parts.find((part) => part.type === "error")).toMatchObject({ error: { reason: "stream_without_completion" } });
  });

  it("aggregates text, finish reason, and usage through response.completed", async () => {
    const { fetch } = makeRecordingFetch(({ url }) => sseResponse([
      RESPONSE_CREATED,
      textDelta("Hello from "),
      textDelta("the tavern."),
      RESPONSE_COMPLETED,
    ]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    const result = await model.doGenerate({ prompt: PLAN_PROMPT });

    expect(result.content).toEqual([{ type: "text", text: "Hello from the tavern." }]);
    expect(result.finishReason.unified).toBe("stop");
    expect(result.usage.inputTokens.total).toBe(3);
    expect(result.usage.outputTokens.total).toBe(5);
  });

  it("a stream that ends without response.completed is a failure, never a silent partial", async () => {
    const { fetch } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Partial only.")]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    await expect(model.doGenerate({ prompt: PLAN_PROMPT })).rejects.toThrow();
  });

  it("a response.failed event mid-stream fails the aggregated call with the provider error", async () => {
    const { fetch } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Hel"), RESPONSE_FAILED]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    await expect(model.doGenerate({ prompt: PLAN_PROMPT })).rejects.toThrow("usage limit reached for this fixture");
  });

  it("a response.incomplete event is not a completion", async () => {
    const { fetch } = makeRecordingFetch(({ url }) => sseResponse([RESPONSE_CREATED, textDelta("Trunc"), RESPONSE_INCOMPLETE]));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    await expect(model.doGenerate({ prompt: PLAN_PROMPT })).rejects.toThrow();
  });

  it("a pre-stream admission failure keeps its HTTP status and fails the call", async () => {
    const { fetch } = makeRecordingFetch(() => new Response(JSON.stringify({ detail: "identity not accepted" }), { status: 401 }));
    const { invocation } = makeInvocation({});
    const model = resolvePlanModel({ invocation, fetch });

    let failure: unknown;
    try {
      await model.doGenerate({ prompt: PLAN_PROMPT });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as { statusCode?: number }).statusCode).toBe(401);
  });
});

// ─── The seam stays fail-closed outside the authorized transport ────────────

describe("ChatGPT plan Responses transport — seam custody", () => {
  it("a plan profile without an authorized transport stays fail-closed", () => {
    expect(() => resolvePlanModel({})).toThrow("ChatGPT plan execution is not available");
  });

  it("a helper-link binding has no transport until the wave-4 helper exists", () => {
    const profile = makePlanProfile({ kind: PROVIDER_PLAN_BINDING_KIND.helper, linkId: "link_1" });
    const { invocation } = makeInvocation({});
    expect(() => resolvePlanModel({ profile, invocation })).toThrow("helper link");
  });

  it("an explicit chat-completions transport is refused for a plan profile", () => {
    const { invocation } = makeInvocation({});
    expect(() => resolvePlanModel({ invocation, transport: COAUTHOR_TRANSPORT.chatCompletions })).toThrow("Responses transport");
  });
});

// ─── The shared wire sanitizer, pinned directly ─────────────────────────────

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSanitized(body: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(sanitizeOpenAiPlanResponsesRequest(body));
  if (!isJsonObject(parsed)) throw new Error("sanitizer lost the object");
  return parsed;
}

describe("sanitizeOpenAiPlanResponsesRequest", () => {
  const UNSAFE_BODY: Record<string, unknown> = {
    model: "gpt-5.2",
    input: [
      { role: "system", content: "System item." },
      { role: "developer", content: "Developer item." },
    ],
    store: true,
    stream: false,
    previous_response_id: "resp_old",
    background: true,
    conversation: { id: "conv_1" },
    max_output_tokens: 256,
    max_tool_calls: 3,
    metadata: { source: "vt" },
    moderation: "auto",
    multi_agent: { enabled: true },
    prompt: { id: "pmpt_1" },
    prompt_cache_retention: "24h",
    safety_identifier: "user_1",
    temperature: 0.7,
    top_logprobs: 5,
    top_p: 0.9,
    truncation: "auto",
    user: "user_1",
    tools: [
      { type: "function", name: "fn_tool", parameters: {} },
      { type: "custom", name: "notes_tool", format: { type: "text" } },
      { type: "web_search" },
      { type: "code_interpreter", container: { type: "auto" } },
    ],
    tool_choice: { type: "tool", name: "web_search" },
  };

  it("forces store/stream, rewrites system items, deletes the omit list and previous_response_id", () => {
    const sanitized = parseSanitized(JSON.stringify(UNSAFE_BODY));

    expect(sanitized.store).toBe(false);
    expect(sanitized.stream).toBe(true);
    expect(sanitized.previous_response_id).toBeUndefined();
    expect(sanitized.input).toEqual([
      { type: "additional_tools", role: "developer", tools: [
        { type: "function", name: "fn_tool", parameters: {} },
        { type: "custom", name: "notes_tool", format: { type: "text" } },
      ] },
      { role: "developer", content: "System item." },
      { role: "developer", content: "Developer item." },
    ]);
    for (const field of OPENAI_PLAN_RESPONSES_OMITTED_FIELDS) {
      expect(sanitized).not.toHaveProperty(field);
    }
  });

  it("sanitizes developer tool items once across a repeated transport pass and drops a dangling tool choice", () => {
    const sanitized = parseSanitized(JSON.stringify(UNSAFE_BODY));
    expect(sanitized).not.toHaveProperty("tools");
    expect(sanitized.tool_choice).toBeUndefined();
    expect(parseSanitized(JSON.stringify(sanitized))).toEqual(sanitized);

    const fn = { type: "function", name: "fn_tool", parameters: {} };
    const toolItem = { type: "additional_tools", role: "developer", tools: [fn] };
    const toolChoice = { type: "function", name: fn.name };
    const nested = parseSanitized(JSON.stringify({
      input: [{ ...toolItem, tools: [fn, { type: "web_search" }] }],
      tool_choice: toolChoice,
    }));
    expect(nested.input).toEqual([toolItem]);
    expect(nested.tool_choice).toEqual(toolChoice);
    expect(() => parseSanitized(JSON.stringify({
      input: [{ ...toolItem, role: "user" }],
    }))).toThrow(OpenAiPlanInvocationError);
  });

  it("keeps a tool choice that names a surviving tool", () => {
    const sanitized = parseSanitized(JSON.stringify({
      input: [],
      tools: [{ type: "function", name: "fn_tool", parameters: {} }],
      tool_choice: { type: "tool", name: "fn_tool" },
    }));

    expect(sanitized.tool_choice).toEqual({ type: "tool", name: "fn_tool" });
  });

  it("refuses a request whose input is not an array of items", () => {
    expect(() => sanitizeOpenAiPlanResponsesRequest(JSON.stringify({ input: "string" }))).toThrow(OpenAiPlanInvocationError);
    expect(() => sanitizeOpenAiPlanResponsesRequest(JSON.stringify({}))).toThrow(OpenAiPlanInvocationError);
  });

  it("refuses a body that is not valid JSON", () => {
    expect(() => sanitizeOpenAiPlanResponsesRequest("not json")).toThrow(OpenAiPlanInvocationError);
  });
});
