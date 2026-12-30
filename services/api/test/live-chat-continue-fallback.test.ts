/**
 * CPF-2b — Continue prefill fallback at the orchestrator boundary.
 *
 * WHAT THIS PROVES
 *   1. Clean-rejection retry-once, BOTH seams: a backend 400 carrying the
 *      real multiai/Gemini rejection text («The conversation cannot end with a
 *      model response. …») triggers exactly ONE re-issue, whose request shape
 *      is the fallback (target message IN history + trailing user
 *      instruction, NO assistant prefill), and whose reply is stitched onto
 *      the original variant text via mergeContinuation (overlap trimmed).
 *   2. Rejection memory: a second Continue click on the same orchestrator
 *      sends the fallback request FIRST — no doomed prefill call in between.
 *   3. Non-prefill errors (5xx, even with a matching message) never retry —
 *      the detector's status corroboration — and surface exactly as before
 *      (non-streaming: thrown; streaming: `error` SSE event, no variant).
 *   4. Trace lifecycle across the retry: the rejected attempt's pending trace
 *      is discarded (never consumed), the fallback assembly opts into
 *      setPendingTrace and its patch clears `prefill` (nothing rode).
 *   5. Runtime-level (REAL ChatRuntime): setPendingTrace attributes the
 *      fallback variant (model + preset flow through the append) and
 *      patchPendingTrace({prefill: null}) clears a stale preset prefill.
 *   6. CPF-3 direct entry: Continue on a `prefill: false` protocol (google)
 *      runs the fallback FIRST — exactly ONE wire call in fallback shape
 *      (target IN history, trailing user instruction), a stitched variant,
 *      and NO prefill attempt (no exclusion assembly, no discard, no error).
 *
 * HOW: the real orchestrator methods with the REAL executors — the stub sits
 * at the external boundary (globalThis.fetch, queue of prepared Responses),
 * no executor mocks, no mock.module (tier policy: T2 true external boundary).
 * Prompt assembly is stubbed at the chatRuntime DI seam (same harness as
 * live-chat-continue.test.ts) with different histories for the excluded
 * (prefill) and full (fallback) assemblies.
 */
import { describe, expect, it, beforeEach, afterEach, afterAll } from "bun:test";
import { brandId, EventBus } from "@vibe-tavern/domain";
import type { ChatBranchId, ChatId, MessageId, ProviderResponseTrace, StoredProviderProfileRecord } from "@vibe-tavern/domain";
import { LiveChatOrchestrator } from "../src/domain/chat/live-chat-orchestrator.js";
import { ChatGenerationQueueAdapter } from "../src/api/adapters/chat-generation-queue-adapter.js";
import type { ChatMessageRuntimeApi } from "../src/api/contract/chat-runtime-contracts.js";
import type { StoreContainer } from "@vibe-tavern/db";
import { withRequestLifetime } from "../src/infrastructure/ai/openrouter-flex-retry.js";
import type { RegexTextHook } from "../src/domain/chat/live-chat-regex-layer.js";
import type { ChatApplicationService } from "../src/domain/chat/chat-application-service.js";
import type { ProviderOrchestrator } from "../src/domain/providers/provider-orchestrator.js";
import { CoauthorModeStrategy, RpModeStrategy } from "../src/domain/chat/chat-mode-strategy.js";
import type { ChatModeStrategy } from "../src/domain/chat/chat-mode-strategy.js";
import { getProviderFetchFactory, setProviderFetchFactory } from "../src/domain/providers/provider-fetch-factory.js";
import { ChatRuntime } from "../src/runtime/session/session-runtime-chat.js";
import type { ChatRuntimeDeps } from "../src/runtime/session/session-runtime-chat.js";
import { makeChatRow, makeVariantRow } from "./insights-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { CONTINUATION_USER_INSTRUCTION } from "../src/infrastructure/ai/provider-executor-utils.js";
import { mergeContinuation } from "../src/infrastructure/ai/merge-continuation.js";
import { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import { streamProviderExecutor } from "../src/infrastructure/ai/stream-provider-executor.js";
import { ProviderExecutionError } from "../src/infrastructure/ai/provider-execution-types.js";
import { testFetch } from "./test-fetch-seam.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";

const CHAT = "chat_1";
const MESSAGE = "msg_1";
/** The selected variant's text — the continuation start. */
const ORIGINAL = "The night grew cold and the lantern flickered over broken wings.";
/** The model re-emits the tail (overlap) before continuing. */
const CONTINUATION_OVERLAP = "wings. And then the rain came down.";
/** Composition pin (not internals): overlap trimmed, single "wings.". */
const MERGED_OVERLAP = mergeContinuation(ORIGINAL, CONTINUATION_OVERLAP).content;
/** Mid-word continuation: no overlap — glued verbatim. */
const MID_WORD_ORIGINAL = "He opened the heavy doo";
const MID_WORD_CONTINUATION = "r creaked ominously.";
const MID_WORD_MERGED = "He opened the heavy door creaked ominously.";
const REJECTION_MESSAGE = "The conversation cannot end with a model response. Add a user or tool message before continuing.";

// ─── Wire stub (external boundary) ──────────────────────────────────────────

interface WireCall {
  url: string;
  messages: Array<{ role: string; content: string }>;
  /** The raw request body (native-protocol shapes carry no `messages`). */
  rawBody: string;
  headers: Headers;
}

const realFetch = globalThis.fetch;
let restoreFetch: (() => void) | null = null;

function installFetchQueue(responses: Array<() => Response>): WireCall[] {
  const calls: WireCall[] = [];
  let index = 0;
  globalThis.fetch = testFetch(async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input.toString();
    const rawBody = typeof init?.body === "string" ? init.body : "";
    let messages: Array<{ role: string; content: string }> = [];
    if (rawBody) {
      const parsed = JSON.parse(rawBody) as { messages?: Array<{ role: string; content: string }> };
      messages = parsed.messages ?? [];
    }
    calls.push({ url, messages, rawBody, headers: new Headers(init?.headers) });
    const next = responses[index];
    index += 1;
    if (!next) throw new Error(`unexpected provider fetch #${index} (${url})`);
    return next();
  });
  restoreFetch = () => {
    globalThis.fetch = realFetch;
    restoreFetch = null;
  };
  return calls;
}

beforeEach(() => {
  restoreFetch?.();
});
afterEach(() => {
  restoreFetch?.();
});
afterAll(() => {
  restoreFetch?.();
});

/** The real multiai/Gemini rejection body, verbatim (status configurable —
 *  the 5xx variant pins the detector's status corroboration). */
function multiaiRejection(status = 400): () => Response {
  return () => new Response(JSON.stringify({ error: { message: REJECTION_MESSAGE } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A plain OpenAI-compatible chat completion (non-streaming success). */
function completion(text: string): () => Response {
  return () => new Response(JSON.stringify({
    id: "chatcmpl-1",
    object: "chat.completion",
    created: 0,
    model: "model-1",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }), { status: 200, headers: { "content-type": "application/json" } });
}

/** An OpenAI-compatible SSE completion stream (streaming success). */
function sseCompletion(deltas: string[]): () => Response {
  return () => {
    const encoder = new TextEncoder();
    const chunk = (payload: Record<string, unknown>): string => `data: ${JSON.stringify(payload)}\n\n`;
    const parts = deltas.map((delta) => chunk({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 0,
      model: "model-1",
      choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
    }));
    parts.push(chunk({
      id: "chatcmpl-1",
      object: "chat.completion.chunk",
      created: 0,
      model: "model-1",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    }));
    parts.push("data: [DONE]\n\n");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of parts) controller.enqueue(encoder.encode(part));
        controller.close();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

// ─── Orchestrator harness (real executors, stubbed runtime + strategy) ──────

function makeProfile(): StoredProviderProfileRecord {
  // "multiai" is not a known preset → normalizes to openai_compat (the
  // aggregator protocol; prefill-capable — the gate under test).
  return makeProviderProfileRow({
    id: "profile_1",
    name: "profile",
    providerPreset: "multiai",
    generationMode: "chat",
    endpoint: "http://127.0.0.1:9/v1",
    apiKey: "test-key",
    defaultModel: "model-1",
    contextBudget: 16000,
    pinContextBudget: false,
    tokenPadding: 0,
    bindPerModel: false,
    modelFreeOnly: false,
    modelGroupByOwner: false,
    maxTokens: 512,
    stopSequences: [],
    bannedStrings: [],
    logitBias: [],
    seed: null,
    showReasoning: false,
    streamResponse: true,
    customSamplers: false,
    proxyMode: "direct",
    proxyId: null,
  });
}

interface ContinueCalls {
  assemblies: Array<{ excludeMessageId?: MessageId; setPendingTrace?: boolean }>;
  appendedVariants: Array<{ messageId: string; content: string }>;
  tracePatches: Array<{ prefill?: string | null; sentConfig?: unknown; providerResponse?: unknown }>;
  discards: number;
}

function makeCalls(): ContinueCalls {
  return { assemblies: [], appendedVariants: [], tracePatches: [], discards: 0 };
}

/** Required-but-unused orchestrator deps (chatApp / providers — the continue
 *  paths never touch them). One strict double: every member access throws
 *  labeled (objective-service-fixture.ts's unusedObjectiveDeps semantics
 *  through the strictTestDouble seam) — the same loud failure class the old
 *  erasure produced, with the real dep types and no cast. */
const UNSET: ChatApplicationService & ProviderOrchestrator = strictTestDouble<
  ChatApplicationService & ProviderOrchestrator
>({}, "LiveChatOrchestrator unset deps (live-chat-continue-fallback)");

/** chatRuntime DI stub: the prefill assembly EXCLUDES the target message (so
 *  the executor's prefill push is the only trailing assistant), the fallback
 *  assembly keeps it in history — mirroring the real assembly contract. */
function makeOrchestrator(calls: ContinueCalls, executors?: {
  nonstreaming: typeof nonstreamingProviderExecute;
  stream: typeof streamProviderExecutor;
}, hooks?: { onUserInput: RegexTextHook; onAiOutput: RegexTextHook; onReasoning: RegexTextHook }, mode?: ChatModeStrategy): LiveChatOrchestrator {
  const prefillHistory = [{ role: "user", content: "Tell me a story." }];
  const fallbackHistory = [
    { role: "user", content: "Tell me a story." },
    { role: "assistant", content: ORIGINAL },
  ];
  const runtime = strictTestDouble<ChatRuntime>(
    {
      async assemblePromptPreview(_chatId: string, options: { excludeMessageId?: MessageId; setPendingTrace?: boolean }) {
        calls.assemblies.push({ excludeMessageId: options.excludeMessageId, setPendingTrace: options.setPendingTrace });
        return {
          layers: [],
          tokenAccounting: {},
          activatedLoreEntries: [],
          scriptInjections: [],
          retrievedMemories: [],
          prefill: null,
          finalPayload: { messages: options.excludeMessageId ? prefillHistory : fallbackHistory },
        };
      },
      async appendMessageVariant(_chatId: string, messageId: MessageId, input: { content: string }) {
        calls.appendedVariants.push({ messageId, content: input.content });
        return { messages: [], promptTrace: null, overflowAlerts: [] };
      },
      patchPendingTrace(_chatId: string, patch: { prefill?: string | null; sentConfig?: unknown; providerResponse?: unknown }) {
        calls.tracePatches.push({ prefill: patch.prefill, sentConfig: patch.sentConfig, providerResponse: patch.providerResponse });
      },
      discardPendingPromptTrace() {
        calls.discards += 1;
      },
      // The orchestrator reads this through `?.() ?? null` (stream-start
      // metadata); the erased literal answered undefined → null, the double
      // must answer the same value explicitly.
      peekPendingPresetName() {
        return null;
      },
    },
    "ChatRuntime (live-chat-continue-fallback)",
  );
  // The REAL RP strategy — dependency-free, pass-through provider resolution:
  // better fidelity than a stub for the continue paths under test.
  const strategy = mode ?? new RpModeStrategy();
  // regexHooks + executors omitted → REAL infrastructure executors run; the
  // only test double is globalThis.fetch (the external boundary). The 5xx
  // corroboration case injects an executor stub through the same DI seam
  // instead (see that test for why).
  return new LiveChatOrchestrator(
    runtime,
    UNSET,
    UNSET,
    new EventBus(),
    async () => strategy,
    undefined,
    hooks,
    executors,
  );
}

function continueInput(continuationText: string) {
  return {
    chatId: CHAT,
    messageId: MESSAGE,
    continuationText,
    profile: makeProfile(),
    model: "model-1",
  };
}

// ─── Wire-shape helpers ─────────────────────────────────────────────────────

function lastMessage(call: WireCall): { role: string; content: string } {
  const last = call.messages[call.messages.length - 1];
  if (!last) throw new Error("no messages on the wire");
  return last;
}

function historyContains(call: WireCall, role: string, content: string): boolean {
  return call.messages.some((m) => m.role === role && m.content === content);
}

// ─── Cases ──────────────────────────────────────────────────────────────────

describe("OpenRouter RP saved route wire", () => {
  it("extends the original native request after Flex resolution through the real generation queue", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr24-queue-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    let release!: () => void;
    const parked = new Promise<void>((resolve) => { release = resolve; });
    let dispatched!: () => void;
    const reached = new Promise<void>((resolve) => { dispatched = resolve; });
    const stores = strictTestDouble<StoreContainer>({
      chats: { getById: async () => makeChatRow() },
      characters: { getById: async () => null },
    }, "Flex native queue");
    class NativeQueue extends ChatGenerationQueueAdapter {
      regenerateMessageStream: ChatMessageRuntimeApi["regenerateMessageStream"] = async function* () {};
      run<T>(produce: (signal: AbortSignal) => Promise<T>) {
        return this.runNativeGeneration(CHAT, { operation: "continue", messageId: MESSAGE }, undefined, produce);
      }
    }
    const adapter = new NativeQueue(stores);
    const ordinaryAdapter = new NativeQueue(stores);
    const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider/flex" } } };
    const standardProfile = { ...profile, openRouterModelPreferences: { "vendor/actual": { routeTag: "standard" } } };
    globalThis.fetch = testFetch(async (url) => {
      if (String(url).includes("/endpoints")) return Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }, { tag: "standard", provider_name: "Standard", service_tier: null, pricing: {} }] } });
      dispatched();
      await parked;
      return completion(CONTINUATION_OVERLAP)();
    });
    restoreFetch = () => { globalThis.fetch = realFetch; restoreFetch = null; };
    const server = Bun.serve({ port: 0, idleTimeout: 1, fetch(request, instance) {
      return withRequestLifetime(request, instance, async () => {
        const isFlex = new URL(request.url).pathname === "/flex";
        await (isFlex ? adapter : ordinaryAdapter).run((signal) => makeOrchestrator(makeCalls()).continueMessage({ ...continueInput(ORIGINAL), profile: isFlex ? profile : standardProfile, model: "vendor/actual", signal }));
        return new Response("finished");
      });
    } });
    const timeoutCalls: number[] = [];
    const origTimeout = server.timeout.bind(server);
    server.timeout = (request, seconds) => { timeoutCalls.push(seconds); return origTimeout(request, seconds); };
    try {
      // The flex lane rides a POST with a body: Bun's idle sweep never cuts a
      // pending body-carrying request (oven-sh/bun#51770), so the connection
      // survives the window BEFORE extendFlexRequestLifetime() disarms it at
      // flex resolution. A fresh GET is not safe there on bun 1.4.4: its
      // 4-second sweep tick can sever the socket before the extension lands,
      // arbitrarily early when another socket already armed the sweep
      // (oven-sh/bun#46211, fixed by #46528) — the intermittent full-suite
      // failure this shape avoids. The ordinary lane stays a GET: without an
      // extension it is the lane the idle sweep cuts, the contrast that keeps
      // the extension meaningful.
      const flex = realFetch(new URL("/flex", server.url), { method: "POST", body: JSON.stringify({ operation: "continue", messageId: MESSAGE }) }).then((response) => response.text()).catch(() => "disconnected");
      await reached;
      expect(timeoutCalls).toEqual([0]);
      const ordinary = realFetch(new URL("/ordinary", server.url)).then((response) => response.text()).catch(() => "disconnected");
      expect(await ordinary).toBe("disconnected");
      release();
      expect(await flex).toBe("finished");
      expect(timeoutCalls).toEqual([0]);
    } finally { release(); server.stop(true); setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  }, 12000);
  it("waits through Flex capacity refusals and resends the identical pin wire", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr24-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const catalog = () => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }] } });
      const capacity = () => new Response(null, { status: 503, headers: { "retry-after": "0" } });
      const wire = installFetchQueue([catalog, capacity, capacity, capacity, completion(CONTINUATION_OVERLAP)]);
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider/flex" } } };
      await makeOrchestrator(makeCalls()).continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" });
      expect(wire).toHaveLength(5);
      for (const call of wire.slice(2)) expect(call.rawBody).toBe(wire[1]!.rawBody);
      expect(JSON.parse(wire[1]!.rawBody)).toMatchObject({ model: "vendor/actual", provider: { only: ["provider/flex"], allow_fallbacks: false }, service_tier: "flex" });
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  }, 15000);
  it("leaves SDK default retry behavior intact except for an explicit Flex pin", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr24-retries-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const refusal = () => Response.json({ error: { message: "rate limited" } }, { status: 429, headers: { "retry-after": "0" } });
      const base = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1" };
      const flex = { ...base, openRouterModelPreferences: { "vendor/actual": { routeTag: "provider/flex" } } };
      const catalog = () => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }] } });
      for (const [profile, responses, expected] of [
        [flex, [catalog, refusal], 2],
        [base, [refusal, refusal, refusal], 3],
        [makeProfile(), [refusal, refusal, refusal], 3],
      ] as const) {
        const wire = installFetchQueue([...responses]);
        await expect(makeOrchestrator(makeCalls()).continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" })).rejects.toThrow();
        expect(wire).toHaveLength(expected);
        const requests = wire.filter((call) => call.rawBody);
        for (const call of requests) expect(call.rawBody).toBe(requests[0]!.rawBody);
      }
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("sends the actual continuation model with its saved pin", async () => {
    const orchestrator = makeOrchestrator(makeCalls());
    const root = await mkdtemp(join(tmpdir(), "vt-orr22-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const wire = installFetchQueue([() => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }] } }), completion(CONTINUATION_OVERLAP)]);
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", defaultModel: "other/default", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider/flex" } } };
      await orchestrator.continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" });
      expect(wire[0]!.url).toBe("https://openrouter.ai/api/v1/models/vendor/actual/endpoints");
      expect(JSON.parse(wire[1]!.rawBody)).toMatchObject({ model: "vendor/actual", provider: { only: ["provider/flex"], allow_fallbacks: false }, service_tier: "flex", max_tokens: 512, temperature: 1 });
      expect(wire[1]!.headers.get("http-referer")).toBeTruthy();
      expect(wire[1]!.headers.get("x-openrouter-title")).toBeTruthy();
    } finally {
      setOpenRouterEndpointsMirror(previous);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not fall back after an accepted Flex stream reports a prefill-shaped error", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr24-accepted-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const catalog = () => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }] } });
      const acceptedError = () => new Response(`data: ${JSON.stringify({ error: { message: REJECTION_MESSAGE } })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
      const wire = installFetchQueue([catalog, acceptedError, catalog, sseCompletion(["unexpected retry"])]);
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider/flex" } } };
      const events = [];
      for await (const event of makeOrchestrator(makeCalls()).continueMessageStream({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" })) events.push(event);
      expect(events.some((event) => event.event === "error")).toBe(true);
      expect(wire).toHaveLength(2);
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("does not fall back after an uncertain Flex non-streaming failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr24-uncertain-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const catalog = () => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }] } });
      const wire = installFetchQueue([catalog, () => { throw new Error(REJECTION_MESSAGE); }, catalog, completion("unexpected retry")]);
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider/flex" } } };
      await expect(makeOrchestrator(makeCalls()).continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" })).rejects.toThrow(REJECTION_MESSAGE);
      expect(wire).toHaveLength(2);
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("does not fall back on a Flex rate limit carrying a prefill-shaped message", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr24-rate-limit-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const catalog = () => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }] } });
      const limited = () => Response.json({ error: { message: REJECTION_MESSAGE } }, { status: 429 });
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider/flex" } } };
      for (const stream of [false, true]) {
        const wire = installFetchQueue([catalog, limited, catalog, stream ? sseCompletion(["unexpected retry"]) : completion("unexpected retry")]);
        const orchestrator = makeOrchestrator(makeCalls());
        const input = { ...continueInput(ORIGINAL), profile, model: "vendor/actual" };
        if (stream) {
          const events = [];
          for await (const event of orchestrator.continueMessageStream(input)) events.push(event);
          expect(events.some((event) => event.event === "error")).toBe(true);
        } else await expect(orchestrator.continueMessage(input)).rejects.toThrow(REJECTION_MESSAGE);
        expect(wire).toHaveLength(2);
      }
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("keeps the pin across streaming prefill rejection and fallback", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr22-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const catalog = () => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider/flex", provider_name: "Provider", service_tier: "flex", pricing: {} }] } });
      const wire = installFetchQueue([catalog, multiaiRejection(), catalog, sseCompletion([CONTINUATION_OVERLAP])]);
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", defaultModel: "other/default", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider/flex" } } };
      const events = [];
      for await (const event of makeOrchestrator(makeCalls()).continueMessageStream({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" })) events.push(event);
      expect(events.some((event) => event.event === "finish")).toBe(true);
      expect(wire).toHaveLength(4);
      for (const index of [1, 3]) expect(JSON.parse(wire[index]!.rawBody)).toMatchObject({ model: "vendor/actual", provider: { only: ["provider/flex"], allow_fallbacks: false }, service_tier: "flex", stream: true });
      expect(lastMessage(wire[1]!).role).toBe("assistant");
      expect(lastMessage(wire[3]!).role).toBe("user");
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("uses the strategy's dispatched model for regeneration, not the incoming model", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr22-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      class OverrideStrategy extends RpModeStrategy {
        override async resolveProvider(input: Parameters<RpModeStrategy["resolveProvider"]>[0]) { return { ...input, model: "vendor/actual" }; }
      }
      const wire = installFetchQueue([() => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider", provider_name: "Provider", service_tier: null, pricing: {} }] } }), completion("Regenerated")]);
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", defaultModel: "other/default", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider" } } };
      await makeOrchestrator(makeCalls(), undefined, undefined, new OverrideStrategy()).regenerateMessage({ ...continueInput(ORIGINAL), profile });
      expect(JSON.parse(wire[1]!.rawBody)).toMatchObject({ model: "vendor/actual", provider: { only: ["provider"], allow_fallbacks: false }, service_tier: "default" });
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("keeps the pin across non-streaming prefill fallback", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr22-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const catalog = () => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider", provider_name: "Provider", service_tier: null, pricing: {} }] } });
      const wire = installFetchQueue([catalog, multiaiRejection(), catalog, completion("continued")]);
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider" } } };
      await makeOrchestrator(makeCalls()).continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" });
      expect(wire).toHaveLength(4);
      for (const index of [1, 3]) expect(JSON.parse(wire[index]!.rawBody)).toMatchObject({ model: "vendor/actual", provider: { only: ["provider"], allow_fallbacks: false }, service_tier: "default" });
      expect(lastMessage(wire[3]!).role).toBe("user");
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("does not broaden on catalogue failure or upstream rejection", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr22-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider" } } };
      const input = { ...continueInput(ORIGINAL), profile, model: "vendor/actual" };
      const failedLookup = installFetchQueue([() => new Response(null, { status: 503 })]);
      await expect(makeOrchestrator(makeCalls()).continueMessage(input)).rejects.toThrow("OpenRouter pin unavailable");
      expect(failedLookup).toHaveLength(1);
      const rejected = installFetchQueue([() => Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider", provider_name: "Provider", service_tier: null, pricing: {} }] } }), () => Response.json({ error: { message: "route unavailable" } }, { status: 400 })]);
      await expect(makeOrchestrator(makeCalls()).continueMessage(input)).rejects.toThrow("route unavailable");
      expect(rejected).toHaveLength(2);
      expect(JSON.parse(rejected[1]!.rawBody)).toMatchObject({ provider: { only: ["provider"], allow_fallbacks: false } });
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("rejects missing tags without an inference request", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr22-"));
    const previous = getOpenRouterEndpointsMirror();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const wire = installFetchQueue([() => Response.json({ data: { id: "vendor/actual", endpoints: [] } })]);
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", openRouterModelPreferences: { "vendor/actual": { routeTag: "missing" } } };
      await expect(makeOrchestrator(makeCalls()).continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" })).rejects.toThrow("OpenRouter pin unavailable");
      expect(wire).toHaveLength(1);
    } finally { setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });

  it("leaves Auto, non-OpenRouter and Co-Author requests on their old wire without lookup", async () => {
    const base = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1" };
    const pinned = { ...base, openRouterModelPreferences: { "vendor/actual": { routeTag: "provider" } } };
    const cases = [
      { profile: base, mode: new RpModeStrategy() },
      { profile: { ...makeProfile(), openRouterModelPreferences: pinned.openRouterModelPreferences }, mode: new RpModeStrategy() },
      { profile: pinned, mode: new CoauthorModeStrategy() },
    ];
    for (const { profile, mode } of cases) {
      const wire = installFetchQueue([completion("ok")]);
      await makeOrchestrator(makeCalls(), undefined, undefined, mode).continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" });
      expect(wire).toHaveLength(1);
      const body = JSON.parse(wire[0]!.rawBody);
      expect(body.provider).toBeUndefined();
      expect(body.service_tier).toBeUndefined();
      expect(Boolean(wire[0]!.headers.get("http-referer"))).toBe(profile.providerPreset === "openrouter");
    }
  });

  it("uses the resolved proxy for both catalogue and inference and never falls back to direct", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-orr22-"));
    const previous = getOpenRouterEndpointsMirror();
    const previousFactory = getProviderFetchFactory();
    setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
    try {
      const proxyCalls: string[] = [];
      const wire = installFetchQueue([]);
      const proxy = testFetch(async (url, init) => {
        proxyCalls.push(String(url));
        if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: "vendor/actual", endpoints: [{ tag: "provider", provider_name: "Provider", service_tier: null, pricing: {} }] } });
        expect(JSON.parse(String(init?.body))).toMatchObject({ provider: { only: ["provider"], allow_fallbacks: false }, service_tier: "default" });
        return completion("ok")();
      });
      setProviderFetchFactory({ resolveFetch: async () => proxy });
      const profile = { ...makeProfile(), providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", proxyMode: "proxy" as const, proxyId: "proxy", openRouterModelPreferences: { "vendor/actual": { routeTag: "provider" } } };
      await makeOrchestrator(makeCalls()).continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" });
      expect(proxyCalls).toHaveLength(2);
      expect(wire).toHaveLength(0);
      setProviderFetchFactory({ resolveFetch: async () => { throw new Error("Proxy unavailable"); } });
      await expect(makeOrchestrator(makeCalls()).continueMessage({ ...continueInput(ORIGINAL), profile, model: "vendor/actual" })).rejects.toThrow("Proxy unavailable");
      expect(wire).toHaveLength(0);
    } finally { setProviderFetchFactory(previousFactory); setOpenRouterEndpointsMirror(previous); await rm(root, { recursive: true, force: true }); }
  });
});

describe("LiveChatOrchestrator — continue prefill fallback, streaming (CPF-2b)", () => {
  it("retries once on a clean rejection: call 1 rides the assistant prefill, call 2 the user instruction, one stitched variant", async () => {
    const calls = makeCalls();
    const orchestrator = makeOrchestrator(calls);
    const wire = installFetchQueue([
      multiaiRejection(),
      sseCompletion(["wings.", " And then the rain came down."]),
    ]);

    const events: Array<{ event: string; data: string }> = [];
    for await (const event of orchestrator.continueMessageStream(continueInput(ORIGINAL))) {
      events.push(event);
    }

    // Exactly one wire re-issue; the rejected attempt never reached the client.
    expect(wire).toHaveLength(2);
    expect(events.some((e) => e.event === "error")).toBe(false);
    expect(events.some((e) => e.event === "text-delta")).toBe(true);
    expect(events.some((e) => e.event === "finish")).toBe(true);
    // Call 1: the prefill shape — history WITHOUT the target, trailing assistant prefill.
    expect(lastMessage(wire[0]!).role).toBe("assistant");
    expect(lastMessage(wire[0]!).content).toBe(ORIGINAL);
    expect(wire[0]!.messages).toHaveLength(2);
    // Call 2: the fallback shape — target IN history, trailing user instruction.
    expect(historyContains(wire[1]!, "assistant", ORIGINAL)).toBe(true);
    expect(lastMessage(wire[1]!).role).toBe("user");
    expect(lastMessage(wire[1]!).content).toBe(CONTINUATION_USER_INSTRUCTION);
    // One variant, stitched (overlap trimmed — a single "wings.").
    expect(calls.appendedVariants).toHaveLength(1);
    expect(calls.appendedVariants[0]!.messageId).toBe(MESSAGE);
    expect(calls.appendedVariants[0]!.content).toBe(MERGED_OVERLAP);
    // Trace lifecycle: rejected pending trace discarded, fallback assembly traced, prefill cleared.
    expect(calls.discards).toBe(1);
    expect(calls.assemblies).toEqual([
      { excludeMessageId: MESSAGE, setPendingTrace: undefined },
      { excludeMessageId: undefined, setPendingTrace: true },
    ]);
    expect(calls.tracePatches[0]!.prefill).toBe(ORIGINAL);
    expect(calls.tracePatches[calls.tracePatches.length - 1]!.prefill).toBe(null);
  });

  it("memory: a second Continue click sends the fallback request FIRST (no rejected call in between)", async () => {
    const calls = makeCalls();
    const orchestrator = makeOrchestrator(calls);
    const wire = installFetchQueue([
      multiaiRejection(),
      completion(CONTINUATION_OVERLAP),
      completion(CONTINUATION_OVERLAP),
    ]);

    const first = await orchestrator.continueMessage(continueInput(ORIGINAL));
    expect(first.reply).toBe(MERGED_OVERLAP);
    const wireAfterFirstClick = wire.length;

    const second = await orchestrator.continueMessage(continueInput(ORIGINAL));

    // Click 2 issued exactly ONE call — the fallback shape directly.
    expect(wire).toHaveLength(wireAfterFirstClick + 1);
    expect(lastMessage(wire[2]!).role).toBe("user");
    expect(lastMessage(wire[2]!).content).toBe(CONTINUATION_USER_INSTRUCTION);
    expect(historyContains(wire[2]!, "assistant", ORIGINAL)).toBe(true);
    expect(second.reply).toBe(MERGED_OVERLAP);
    // Click 2 assembled ONCE — no exclude, still traced, no prefill patch.
    expect(calls.assemblies).toHaveLength(3);
    expect(calls.assemblies[2]).toEqual({ excludeMessageId: undefined, setPendingTrace: true });
    expect(calls.appendedVariants).toHaveLength(2);
  });

  it("a 5xx error (even with a matching message) never retries — detector status corroboration", async () => {
    const calls = makeCalls();
    // Injected at the executor DI seam, NOT the wire: the real SDK retries a
    // 5xx twice itself (~6s of deterministic internal backoff — over bun's
    // 5s per-test budget), which would pin the SDK's retries, not ours. This
    // test pins the ORCHESTRATOR wiring: a ProviderExecutionError carrying
    // statusCode 500 + a matching message → detector's 5xx corroboration
    // forces false → no fallback call, existing discard + rethrow.
    const executorInputs: Array<{ prefill?: string; continuationFallback?: boolean }> = [];
    const orchestrator = makeOrchestrator(calls, {
      nonstreaming: async (input) => {
        executorInputs.push(input);
        throw new ProviderExecutionError(REJECTION_MESSAGE, "server_error", "openai_compat", { statusCode: 500 });
      },
      stream: async () => {
        throw new Error("stream executor is not exercised by this test");
      },
    });

    await expect(orchestrator.continueMessage(continueInput(ORIGINAL))).rejects.toMatchObject({ message: REJECTION_MESSAGE });
    expect(executorInputs).toHaveLength(1); // the one prefill attempt — no fallback re-issue
    expect(executorInputs[0]!.prefill).toBe(ORIGINAL);
    expect(calls.appendedVariants).toHaveLength(0);
    expect(calls.discards).toBe(1);
    expect(calls.assemblies).toHaveLength(1); // no re-assembly either
  });

  it("a generic streaming error forwards the error event unchanged — no retry, no variant", async () => {
    const calls = makeCalls();
    const orchestrator = makeOrchestrator(calls);
    // Generic 400 (non-retryable for the SDK, no internal backoff). On the
    // stream path the wire status is already lost by the time the error event
    // is emitted (the executor error is flattened to a message), so the
    // 5xx-status corroboration is pinned on the non-streaming case above —
    // here the pin is: message does NOT match the detector → forward.
    const wire = installFetchQueue([() => new Response(JSON.stringify({ error: { message: "internal server error" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    })]);

    const events: Array<{ event: string; data: string }> = [];
    for await (const event of orchestrator.continueMessageStream(continueInput(ORIGINAL))) {
      events.push(event);
    }

    expect(wire).toHaveLength(1);
    expect(calls.appendedVariants).toHaveLength(0);
    const errorEvents = events.filter((e) => e.event === "error");
    expect(errorEvents).toHaveLength(1);
    expect(JSON.parse(errorEvents[0]!.data as string).message).toBe("internal server error");
  });

  it("no-overlap continuation glues mid-word: merged variant is original + continuation verbatim", async () => {
    const calls = makeCalls();
    const orchestrator = makeOrchestrator(calls);
    const wire = installFetchQueue([
      multiaiRejection(),
      sseCompletion(["r creaked ominously."]),
    ]);

    const events: Array<{ event: string; data: string }> = [];
    for await (const event of orchestrator.continueMessageStream(continueInput(MID_WORD_ORIGINAL))) {
      events.push(event);
    }

    expect(wire).toHaveLength(2);
    expect(calls.appendedVariants).toHaveLength(1);
    // Composition pin: nothing trimmed, nothing glued extra.
    expect(calls.appendedVariants[0]!.content).toBe(MID_WORD_MERGED);
    expect(events.some((e) => e.event === "error")).toBe(false);
  });

  it("stitches BEFORE the AI_OUTPUT regex hook (order parity with non-stream): overlap trimmed, hook applied to the merged text", async () => {
    // CPF-fix1 order pin: the hook uppercases the head of the continuation
    // (exactly where the overlap lives). Merging on the TRANSFORMED text
    // (pre-fix order) defeats the case-sensitive overlap trim → duplicated
    // tail; merging on the RAW text first (non-stream order) trims, then the
    // hook transforms the merged whole. Installed through the orchestrator's
    // `regexHooks` constructor seam (regex-hooks.test.ts precedent) — a
    // persist-mode AI_OUTPUT preset would fire the same seam.
    const upperHook = {
      onUserInput: (text: string) => text,
      onAiOutput: (text: string) => text.toUpperCase(),
      onReasoning: (text: string) => text,
    };
    const expected = MERGED_OVERLAP.toUpperCase();

    // Stream path: rejection → fallback stream with the hook armed.
    const streamCalls = makeCalls();
    const streamOrchestrator = makeOrchestrator(streamCalls, undefined, upperHook);
    const streamEvents: Array<{ event: string; data: string }> = [];
    installFetchQueue([
      multiaiRejection(),
      sseCompletion([CONTINUATION_OVERLAP]),
    ]);
    for await (const event of streamOrchestrator.continueMessageStream(continueInput(ORIGINAL))) {
      streamEvents.push(event);
    }
    expect(streamEvents.some((e) => e.event === "error")).toBe(false);
    expect(streamCalls.appendedVariants).toHaveLength(1);
    // Hook applied to the MERGED text (not just the continuation).
    expect(streamCalls.appendedVariants[0]!.content).toBe(expected);
    // Overlap trimmed exactly once — a single "WINGS." (pre-fix: the raw
    // ORIGINAL tail "wings." plus the uppercased re-emit "WINGS.").
    expect(streamCalls.appendedVariants[0]!.content.split("WINGS.")).toHaveLength(2);

    // Non-stream parity: the same click with streamResponse toggled yields
    // the same variant text when the hook is non-idempotent.
    const nonStreamCalls = makeCalls();
    const nonStreamOrchestrator = makeOrchestrator(nonStreamCalls, undefined, upperHook);
    installFetchQueue([
      multiaiRejection(),
      completion(CONTINUATION_OVERLAP),
    ]);
    const result = await nonStreamOrchestrator.continueMessage(continueInput(ORIGINAL));
    expect(result.reply).toBe(expected);
    expect(nonStreamCalls.appendedVariants[0]!.content).toBe(streamCalls.appendedVariants[0]!.content);
  });
});

describe("LiveChatOrchestrator — continue prefill fallback, non-streaming (CPF-2b)", () => {
  it("retries once on a clean rejection: same wire swap, merged reply, honest trace", async () => {
    const calls = makeCalls();
    const orchestrator = makeOrchestrator(calls);
    const wire = installFetchQueue([
      multiaiRejection(),
      completion(CONTINUATION_OVERLAP),
    ]);

    const result = await orchestrator.continueMessage(continueInput(ORIGINAL));

    expect(wire).toHaveLength(2);
    expect(lastMessage(wire[0]!).role).toBe("assistant");
    expect(lastMessage(wire[0]!).content).toBe(ORIGINAL);
    expect(lastMessage(wire[1]!).role).toBe("user");
    expect(lastMessage(wire[1]!).content).toBe(CONTINUATION_USER_INSTRUCTION);
    expect(historyContains(wire[1]!, "assistant", ORIGINAL)).toBe(true);
    expect(result.reply).toBe(MERGED_OVERLAP);
    expect(calls.appendedVariants).toHaveLength(1);
    expect(calls.appendedVariants[0]!.content).toBe(MERGED_OVERLAP);
    expect(calls.discards).toBe(1);
    expect(calls.assemblies).toEqual([
      { excludeMessageId: MESSAGE, setPendingTrace: undefined },
      { excludeMessageId: undefined, setPendingTrace: true },
    ]);
    // The prefill patch from the rejected attempt, then the fallback patch clearing prefill.
    expect(calls.tracePatches[0]!.prefill).toBe(ORIGINAL);
    expect(calls.tracePatches[calls.tracePatches.length - 1]!.prefill).toBe(null);
  });
});

describe("LiveChatOrchestrator — continue direct fallback on prefill:false protocols (CPF-3)", () => {
  function makeGoogleProfile(): StoredProviderProfileRecord {
    return {
      ...makeProfile(),
      providerPreset: "google",
      endpoint: "https://generativelanguage.googleapis.com",
      apiKey: "test-key",
      defaultModel: "gemini-test",
    };
  }

  function continueGoogleInput(continuationText: string) {
    return {
      chatId: CHAT,
      messageId: MESSAGE,
      continuationText,
      profile: makeGoogleProfile(),
      model: "gemini-test",
    };
  }

  /** A Google-native generateContent response (non-streaming success). */
  function googleCompletion(text: string): () => Response {
    return () => new Response(JSON.stringify({
      candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  }

  /** A Google-native SSE stream (streaming success). */
  function googleStream(deltas: string[]): () => Response {
    return () => {
      const encoder = new TextEncoder();
      const parts = deltas.map((text) => `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text }] }, index: 0 }],
      })}\n\n`);
      parts.push(`data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      })}\n\n`);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) controller.enqueue(encoder.encode(part));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
  }

  interface GoogleWireContent {
    role: string;
    text: string;
  }

  /** Google-native wire body → the contents list as (role, text) pairs. */
  function googleContents(call: WireCall): GoogleWireContent[] {
    const parsed = JSON.parse(call.rawBody) as { contents?: Array<{ role: string; parts: Array<{ text?: string }> }> };
    if (!parsed.contents) throw new Error("no contents on the google wire body");
    return parsed.contents.map((content) => ({
      role: content.role,
      text: content.parts.map((part) => part.text ?? "").join(""),
    }));
  }

  it("non-streaming: ONE wire call in fallback shape, stitched variant, no prefill attempt, no error", async () => {
    const calls = makeCalls();
    const orchestrator = makeOrchestrator(calls);
    const wire = installFetchQueue([googleCompletion(CONTINUATION_OVERLAP)]);

    const result = await orchestrator.continueMessage(continueGoogleInput(ORIGINAL));

    // Direct entry — exactly ONE wire call, no rejected prefill attempt.
    expect(wire).toHaveLength(1);
    // Fallback shape: the target IN history (model turn) + the trailing user instruction.
    const contents = googleContents(wire[0]!);
    expect(contents).toEqual([
      { role: "user", text: "Tell me a story." },
      { role: "model", text: ORIGINAL },
      { role: "user", text: CONTINUATION_USER_INSTRUCTION },
    ]);
    // One variant, stitched (overlap trimmed — a single "wings.").
    expect(result.reply).toBe(MERGED_OVERLAP);
    expect(calls.appendedVariants).toHaveLength(1);
    expect(calls.appendedVariants[0]!.messageId).toBe(MESSAGE);
    expect(calls.appendedVariants[0]!.content).toBe(MERGED_OVERLAP);
    // No exclusion assembly (a single traced assembly), nothing discarded,
    // and no prefill ever rode (the single patch clears it).
    expect(calls.assemblies).toEqual([{ excludeMessageId: undefined, setPendingTrace: true }]);
    expect(calls.discards).toBe(0);
    expect(calls.tracePatches).toHaveLength(1);
    expect(calls.tracePatches[0]!.prefill).toBe(null);
  });

  it("streaming: ONE wire call in fallback shape, deltas stream, stitched variant, no error event", async () => {
    const calls = makeCalls();
    const orchestrator = makeOrchestrator(calls);
    const wire = installFetchQueue([googleStream(["wings.", " And then the rain came down."])]);

    const events: Array<{ event: string; data: string }> = [];
    for await (const event of orchestrator.continueMessageStream(continueGoogleInput(ORIGINAL))) {
      events.push(event);
    }

    // Direct entry — exactly ONE wire call, and the client saw no error.
    expect(wire).toHaveLength(1);
    expect(events.some((e) => e.event === "error")).toBe(false);
    expect(events.some((e) => e.event === "text-delta")).toBe(true);
    expect(events.some((e) => e.event === "finish")).toBe(true);
    // Fallback shape: the target IN history (model turn) + the trailing user instruction.
    const contents = googleContents(wire[0]!);
    expect(contents).toEqual([
      { role: "user", text: "Tell me a story." },
      { role: "model", text: ORIGINAL },
      { role: "user", text: CONTINUATION_USER_INSTRUCTION },
    ]);
    // One variant, stitched (overlap trimmed — a single "wings.").
    expect(calls.appendedVariants).toHaveLength(1);
    expect(calls.appendedVariants[0]!.messageId).toBe(MESSAGE);
    expect(calls.appendedVariants[0]!.content).toBe(MERGED_OVERLAP);
    // No exclusion assembly, nothing discarded, no prefill ever rode.
    expect(calls.assemblies).toEqual([{ excludeMessageId: undefined, setPendingTrace: true }]);
    expect(calls.discards).toBe(0);
    expect(calls.tracePatches).toHaveLength(1);
    expect(calls.tracePatches[0]!.prefill).toBe(null);
  });
});

describe("LiveChatOrchestrator — continue fallback behind a local gateway relaying Gemini", () => {
  // The owner's proxy profile shape: no preset (openai_compat, prefill-capable
  // — so the CPF-3 direct entry never fires) pointed at a local gateway that
  // forwards to a Gemini model. Gemini refuses the prefill with its own
  // wording, and the gateway relays it as HTTP 502 wrapping "upstream 400: …".
  const GEMINI_MODEL_TURN_MESSAGE = "Requests ending with a model turn are not supported.";
  const GATEWAY_WRAPPED_MESSAGE = `upstream 400: ${JSON.stringify(
    { error: { code: 400, message: GEMINI_MODEL_TURN_MESSAGE, status: "INVALID_ARGUMENT" } },
    null,
    2,
  )}\n`;

  function continueGatewayInput(continuationText: string) {
    return {
      chatId: CHAT,
      messageId: MESSAGE,
      continuationText,
      profile: {
        ...makeProfile(),
        providerPreset: "",
        endpoint: "http://127.0.0.1:9/v1/",
        apiKey: null,
        defaultModel: "gemini-3.8-flash-high",
        streamResponse: false,
      } as StoredProviderProfileRecord,
      model: "gemini-3.8-flash-high",
    };
  }

  it("non-streaming: a gateway 502 wrapping the upstream 400 retries once as a continuation, later clicks skip the prefill", async () => {
    const calls = makeCalls();
    // The 502 is injected at the executor DI seam (the real SDK would retry a
    // 5xx itself with internal backoff — see the 5xx corroboration test);
    // every later call runs the REAL executor against the wire stub.
    const executorInputs: Array<{ prefill?: string; continuationFallback?: boolean }> = [];
    const orchestrator = makeOrchestrator(calls, {
      nonstreaming: async (input) => {
        executorInputs.push(input);
        if (executorInputs.length === 1) {
          throw new ProviderExecutionError(GATEWAY_WRAPPED_MESSAGE, "server_error", "openai_compat", { statusCode: 502 });
        }
        return nonstreamingProviderExecute(input);
      },
      stream: async () => {
        throw new Error("stream executor is not exercised by this test");
      },
    });
    const wire = installFetchQueue([
      completion(CONTINUATION_OVERLAP),
      completion(CONTINUATION_OVERLAP),
    ]);

    const result = await orchestrator.continueMessage(continueGatewayInput(ORIGINAL));

    expect(executorInputs).toHaveLength(2);
    expect(executorInputs[0]!.prefill).toBe(ORIGINAL);
    expect(executorInputs[1]!.prefill).toBeUndefined();
    expect(executorInputs[1]!.continuationFallback).toBe(true);
    expect(lastMessage(wire[0]!).role).toBe("user");
    expect(lastMessage(wire[0]!).content).toBe(CONTINUATION_USER_INSTRUCTION);
    expect(historyContains(wire[0]!, "assistant", ORIGINAL)).toBe(true);
    expect(result.reply).toBe(MERGED_OVERLAP);
    expect(calls.appendedVariants).toHaveLength(1);
    expect(calls.discards).toBe(1);

    // Click 2: rejection memory keyed on profile + model — no doomed prefill.
    await orchestrator.continueMessage(continueGatewayInput(ORIGINAL));
    expect(executorInputs).toHaveLength(3);
    expect(executorInputs[2]!.prefill).toBeUndefined();
    expect(executorInputs[2]!.continuationFallback).toBe(true);
    expect(wire).toHaveLength(2);
    expect(calls.appendedVariants).toHaveLength(2);
  });

  it("streaming: the Gemini model-turn 400 is swallowed and retried as a continuation", async () => {
    const calls = makeCalls();
    const orchestrator = makeOrchestrator(calls);
    const wire = installFetchQueue([
      () => new Response(JSON.stringify({ error: { code: 400, message: GEMINI_MODEL_TURN_MESSAGE, status: "INVALID_ARGUMENT" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
      sseCompletion([CONTINUATION_OVERLAP]),
    ]);

    const events: Array<{ event: string; data: string }> = [];
    for await (const event of orchestrator.continueMessageStream(continueGatewayInput(ORIGINAL))) {
      events.push(event);
    }

    expect(wire).toHaveLength(2);
    expect(lastMessage(wire[0]!).role).toBe("assistant");
    expect(lastMessage(wire[1]!).content).toBe(CONTINUATION_USER_INSTRUCTION);
    expect(events.some((e) => e.event === "error")).toBe(false);
    expect(calls.appendedVariants).toHaveLength(1);
    expect(calls.appendedVariants[0]!.content).toBe(MERGED_OVERLAP);
  });
});

describe("ChatRuntime — setPendingTrace (CPF-2b fallback trace attribution)", () => {
  function makeRealRuntime() {
    const addVariantCalls: Array<{ messageId: string; content: string; modelId: string | null; presetName: string | null }> = [];
    const savedTraces: Array<{ model: string; presetName: string; prefill?: string | null; finalPayload?: Record<string, unknown>; variantId?: string | null }> = [];
    const finalPayload = { messages: [{ role: "user", content: "Tell me a story." }, { role: "assistant", content: ORIGINAL }] };
    // Strict deps double: the provided members are checked against the REAL
    // ChatRuntimeDeps signatures; the nominal store/app members the trace
    // path never touches (chatApp, diceRolls, uiSettings, experiences, the
    // response builders, chatOrder) are simply OMITTED — a call into one
    // throws labeled instead of the old whole-object erasure.
    const runtime = new ChatRuntime(strictTestDouble<ChatRuntimeDeps>(
      {
        chats: {
          getById: async () => makeChatRow(),
        },
        messages: {
          // Real MessageStore.addVariant returns the newly added variant — the
          // writer consumes it to link the trace to the swipe it produced (SC-23b).
          addVariant: async (messageId, content, _finishReason, _reasoning, _duration, modelId, presetName) => {
            addVariantCalls.push({ messageId, content, modelId: modelId ?? null, presetName: presetName ?? null });
            return makeVariantRow({
              id: `mvar_fallback_${addVariantCalls.length}`,
              messageId,
              variantIndex: addVariantCalls.length,
              content,
              modelId: modelId ?? null,
              presetName: presetName ?? null,
            });
          },
        },
        traces: {
          saveTrace: async (data) => {
            savedTraces.push({ model: data.model, presetName: data.presetName, prefill: data.prefill, finalPayload: data.finalPayload, variantId: data.variantId });
            return {
              id: `trace_${savedTraces.length}`,
              chatId: data.chatId,
              branchId: data.branchId,
              messageId: data.messageId,
              variantId: data.variantId ?? null,
              model: data.model,
              presetName: data.presetName,
              assembledLayers: data.assembledLayers,
              tokenAccounting: data.tokenAccounting,
              finalPayload: data.finalPayload ?? {},
              activatedLoreEntries: data.activatedLoreEntries,
              activatedLoreDetail: data.activatedLoreDetail,
              retrievedMemories: data.retrievedMemories,
              scriptInjections: data.scriptInjections,
              latencyMs: data.latencyMs,
              createdAt: "2026-10-21T00:00:00.000Z",
              prefill: data.prefill,
            };
          },
        },
        assemblePrompt: async () => ({
          branchId: brandId<ChatBranchId>("branch_1"),
          prompt: {
            layers: [],
            tokenAccounting: {},
            activatedLoreEntries: [],
            scriptInjections: [],
            retrievedMemories: [],
            finalPayload,
          },
          promptTraceDraft: {
            chatId: brandId<ChatId>(CHAT),
            branchId: brandId<ChatBranchId>("branch_1"),
            model: "model-1",
            presetId: null,
            presetName: "Fallback Preset",
            assembledLayers: [],
            tokenAccounting: {},
            finalPayload,
            activatedLoreEntries: [],
            activatedLoreDetail: [],
            retrievedMemories: [],
            scriptInjections: [],
            latencyMs: 0,
            prefill: "Stale preset prefill",
          },
          tools: undefined,
          maxSteps: undefined,
          coauthorModuleId: undefined,
          coauthorSkillId: null,
        }),
        buildMessageResponse: async () => ({ messages: [], promptTrace: null }),
        // persistUnscopedReview reads this through `?.()` on the direct
        // (non-scoped) append path; the omitted key answered undefined →
        // skip, an inert no-op is the same observable no-persistence.
        persistCoauthorReview: async () => {},
      },
      "ChatRuntimeDeps (CPF-2b trace)",
    ));
    return { runtime, addVariantCalls, savedTraces };
  }

  it("a no-exclude assembly with setPendingTrace attributes the variant and saves the fallback trace", async () => {
    const { runtime, addVariantCalls, savedTraces } = makeRealRuntime();
    await runtime.assemblePromptPreview(brandId<ChatId>(CHAT), { model: "model-1", setPendingTrace: true });
    await runtime.appendMessageVariant(brandId<ChatId>(CHAT), brandId<MessageId>(MESSAGE), { content: MERGED_OVERLAP, latencyMs: 7 });

    // The (b2) attribution hole, pinned: model + preset flow to the variant.
    expect(addVariantCalls).toHaveLength(1);
    expect(addVariantCalls[0]!.modelId).toBe("model-1");
    expect(addVariantCalls[0]!.presetName).toBe("Fallback Preset");
    // And the saved trace describes the fallback request's payload, linked to
    // the swipe that produced it (SC-23b).
    expect(savedTraces).toHaveLength(1);
    expect(savedTraces[0]!.model).toBe("model-1");
    expect(savedTraces[0]!.variantId).toBe("mvar_fallback_1");
  });

  it("without setPendingTrace a no-exclude assembly stays untraced (unchanged preview behavior)", async () => {
    const { runtime, addVariantCalls, savedTraces } = makeRealRuntime();
    await runtime.assemblePromptPreview(brandId<ChatId>(CHAT), { model: "model-1" });
    await runtime.appendMessageVariant(brandId<ChatId>(CHAT), brandId<MessageId>(MESSAGE), { content: MERGED_OVERLAP, latencyMs: 7 });

    expect(addVariantCalls[0]!.modelId).toBe(null);
    expect(savedTraces).toHaveLength(0);
  });

  it("patchPendingTrace({ prefill: null }) clears a stale preset prefill (fallback honesty)", async () => {
    const { runtime, savedTraces } = makeRealRuntime();
    await runtime.assemblePromptPreview(brandId<ChatId>(CHAT), { model: "model-1", setPendingTrace: true });
    runtime.patchPendingTrace(brandId<ChatId>(CHAT), {
      providerResponse: { mode: "stream", steps: [] } satisfies ProviderResponseTrace,
      prefill: null,
    });
    await runtime.appendMessageVariant(brandId<ChatId>(CHAT), brandId<MessageId>(MESSAGE), { content: MERGED_OVERLAP, latencyMs: 7 });

    expect(savedTraces).toHaveLength(1);
    expect(savedTraces[0]!.prefill).toBe(null);
  });
});
