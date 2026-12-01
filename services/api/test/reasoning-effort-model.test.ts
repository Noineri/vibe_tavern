import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { Output, generateText, jsonSchema, streamText } from "ai";
import {
  COAUTHOR_TRANSPORT,
  GENERATION_MODE,
  MODEL_CAPABILITY_SOURCE,
  REASONING_EFFORT_FALLBACK_DIRECTION,
  type ModelCapabilities,
  type StoredProviderProfileRecord,
} from "@vibe-tavern/domain";

import {
  getModelOracleRuntime,
  replaceModelOracleRuntime,
  type ModelPolicySnapshot,
} from "../src/domain/providers/model-oracle-runtime.js";
import { resolveModel } from "../src/infrastructure/ai/provider-executor-utils.js";
import {
  ReasoningEffortIncompatibleError,
  resolveReasoningWirePlan,
} from "../src/infrastructure/ai/reasoning-effort-model.js";
import { buildSamplerConfig } from "../src/infrastructure/ai/sampler-mapper.js";
import { ProviderExecutionError } from "../src/infrastructure/ai/provider-execution-types.js";
import { makeProviderProfileRow } from "./copilot-test-builders.js";
import { testFetch } from "./test-fetch-seam.js";

function makeProfile(
  providerPreset: string,
  overrides: Partial<StoredProviderProfileRecord> = {},
): StoredProviderProfileRecord {
  return makeProviderProfileRow({
    id: "test-profile",
    name: "Test",
    providerPreset,
    endpoint: "https://example.invalid/v1",
    apiKey: "test-key",
    defaultModel: null,
    contextBudget: null,
    temperature: 0.9,
    topP: 0.95,
    maxTokens: 4096,
    minP: 0.05,
    topK: 80,
    topA: 0.4,
    typicalP: 0.97,
    tfsZ: 0.9,
    adaptiveTarget: -1,
    adaptiveDecay: 0.9,
    dynatempRange: 0,
    dynatempExponent: 1,
    topNSigma: 0,
    smoothingFactor: 0,
    repeatLastN: 256,
    mirostat: 2,
    mirostatTau: 6,
    mirostatEta: 0.2,
    dryMultiplier: 0.8,
    dryBase: 1.75,
    dryAllowedLength: 3,
    dryPenaltyLastN: -1,
    drySequenceBreakers: ["\n", ":", "\""],
    bannedStrings: [],
    xtcThreshold: 0.12,
    xtcProbability: 0.4,
    frequencyPenalty: 0.5,
    presencePenalty: 0.3,
    repetitionPenalty: 1.15,
    stopSequences: ["\\n\\n", "STOP"],
    logitBias: [],
    seed: "42",
    reasoningEffort: "high",
    showReasoning: false,
    thinkingMode: "auto",
    streamResponse: false,
    customSamplers: true,
    isActive: true,
    createdAt: "2025-01-01",
    updatedAt: "2025-01-01",
    ...overrides,
  });
}

function makeSnapshot(input: {
  profile: StoredProviderProfileRecord;
  modelId: string;
  transport?: string;
  direction?: "lower" | "higher";
  capabilities?: ModelCapabilities;
}): ModelPolicySnapshot {
  return {
    providerProfileId: input.profile.id,
    modelId: input.modelId,
    providerPreset: input.profile.providerPreset,
    transport: input.transport ?? COAUTHOR_TRANSPORT.chatCompletions,
    configuration: "cfg-digest",
    requested: input.profile.reasoningEffort,
    direction: input.direction ?? REASONING_EFFORT_FALLBACK_DIRECTION.higher,
    facts: input.capabilities ? { capabilities: input.capabilities } : {},
  };
}

function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canon(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function changedKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => canon(a[k]) !== canon(b[k])).sort();
}

const OPENAI_CHAT_OK = {
  id: "chat-1",
  object: "chat.completion",
  created: 0,
  model: "test-model",
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

const OPENAI_CHAT_SSE =
  'data: {"id":"chat-1","object":"chat.completion.chunk","created":0,"model":"test-model","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}\n\n' +
  'data: {"id":"chat-1","object":"chat.completion.chunk","created":0,"model":"test-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
  "data: [DONE]\n\n";

const OPENAI_RESPONSES_OK = {
  id: "resp_1",
  object: "response",
  created_at: 0,
  status: "completed",
  model: "gpt-5.2",
  output: [
    {
      id: "msg_1",
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "ok", annotations: [] }],
    },
  ],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
};

const ANTHROPIC_OK = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: "claude-sonnet-4-6",
  content: [{ type: "text", text: "ok" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 1, output_tokens: 1 },
};

const GOOGLE_OK = {
  candidates: [
    {
      content: { role: "model", parts: [{ text: "ok" }] },
      finishReason: "STOP",
      index: 0,
    },
  ],
  usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  modelVersion: "test-model",
};

const INTERACTIONS_OK = {
  status: "completed",
  steps: [{ type: "model_output", content: [{ type: "text", text: "ok" }] }],
};

const KOBOLD_OK = { results: [{ text: "ok" }] };
const NOVELAI_OK = { output: "ok" };
const OLLAMA_OK = { message: { role: "assistant", content: "ok" }, done: true, done_reason: "stop" };

function captureJsonFetch(responseBody: object): {
  bodies: Array<Record<string, unknown>>;
  fetch: typeof globalThis.fetch;
} {
  const bodies: Array<Record<string, unknown>> = [];
  const fetch = testFetch((_url, init) => {
    bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
    return Response.json(responseBody, { status: 200 });
  });
  return { bodies, fetch };
}

function captureSseFetch(ssePayload: string): {
  bodies: Array<Record<string, unknown>>;
  fetch: typeof globalThis.fetch;
} {
  const bodies: Array<Record<string, unknown>> = [];
  const fetch = testFetch((_url, init) => {
    bodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
    return new Response(ssePayload, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  });
  return { bodies, fetch };
}

async function runChatCall(input: {
  profile: StoredProviderProfileRecord;
  modelId: string;
  transport?: (typeof COAUTHOR_TRANSPORT)[keyof typeof COAUTHOR_TRANSPORT];
  responseBody?: object;
  policySnapshot?: ModelPolicySnapshot;
  extraProviderOptions?: Record<string, Record<string, import("@ai-sdk/provider").JSONValue>>;
}): Promise<{ body: Record<string, unknown> }> {
  const { bodies, fetch } = captureJsonFetch(input.responseBody ?? OPENAI_CHAT_OK);
  const transport = input.transport ?? COAUTHOR_TRANSPORT.chatCompletions;
  const model = resolveModel(
    input.profile,
    input.modelId,
    transport,
    fetch,
    undefined,
    input.policySnapshot ? { policySnapshot: input.policySnapshot } : undefined,
  );
  const sampler = transport === COAUTHOR_TRANSPORT.responses
    ? { maxOutputTokens: input.profile.maxTokens }
    : buildSamplerConfig(input.profile, input.modelId);
  const mergedProviderOptions = input.extraProviderOptions || sampler.providerOptions
    ? {
        ...sampler.providerOptions,
        ...input.extraProviderOptions,
      }
    : undefined;

  await generateText({
    model,
    prompt: "Hi",
    ...sampler,
    ...(mergedProviderOptions ? { providerOptions: mergedProviderOptions } : {}),
  });

  expect(bodies).toHaveLength(1);
  return { body: bodies[0]! };
}

const initialRuntime = getModelOracleRuntime();

afterEach(() => {
  replaceModelOracleRuntime(initialRuntime);
});

afterAll(() => {
  replaceModelOracleRuntime(initialRuntime);
});

describe("reasoning-effort-model: shared SDK wire serializer", () => {
  describe("transferred application reasoning wire pins (originally sampler-mapper.test.ts)", () => {
    it("emits wire reasoning_effort alongside sampler fields for openai, openrouter, nanogpt, deepseek, groq, and perplexity", async () => {
      for (const preset of ["openai", "openrouter", "nanogpt", "deepseek", "groq", "perplexity"]) {
        const p = makeProfile(preset, { reasoningEffort: "high" });
        const { body } = await runChatCall({ profile: p, modelId: "custom-model" });
        expect(body.reasoning_effort).toBe("high");
        if (preset === "openrouter" || preset === "nanogpt") {
          expect(body.top_k).toBe(80);
          expect(body.min_p).toBe(0.05);
        }
        if (preset === "deepseek") {
          expect(body.frequency_penalty).toBe(0.5);
          expect(body.seed).toBeUndefined();
        }
        if (preset === "groq") {
          expect(body.seed).toBe(42);
          expect(body.frequency_penalty).toBeUndefined();
        }
      }
    });

    it("routes Anthropic either/or families (opus 4.5/4.6, sonnet 4.6..4.9) via output_config.effort with NO thinking — temperature & top_k survive", async () => {
      const eitherOr = [
        "claude-opus-4-5",
        "claude-opus-4-6",
        "claude-opus-4-6-20260101",
        "claude-sonnet-4-6",
        "claude-sonnet-4-9-20260202",
      ];
      for (const modelId of eitherOr) {
        const p = makeProfile("anthropic", { reasoningEffort: "high" });
        const { body } = await runChatCall({
          profile: p,
          modelId,
          responseBody: ANTHROPIC_OK,
        });
        expect(body.output_config).toEqual({ effort: "high" });
        expect(body.thinking).toBeUndefined();
        expect(body.temperature).toBe(0.9);
        expect(body.top_k).toBe(80);
      }
    });

    it("routes Anthropic sampling-rejected adaptive families (opus 4.7/4.8, opus 5, sonnet 5) via adaptive thinking + output_config.effort", async () => {
      for (const modelId of ["claude-opus-4-7", "claude-opus-4-8", "claude-opus-5", "claude-sonnet-5"]) {
        const p = makeProfile("anthropic", { reasoningEffort: "high" });
        const { body } = await runChatCall({
          profile: p,
          modelId,
          responseBody: ANTHROPIC_OK,
        });
        expect(canon(body.thinking)).toBe(canon({ type: "adaptive", display: "summarized" }));
        expect(body.output_config).toEqual({ effort: "high" });
      }
    });

    it("routes Anthropic legacy/budget families without effort support through extended thinking budget", async () => {
      const legacy = [
        "claude-3-5-sonnet-20240620",
        "claude-opus-4-1",
        "claude-sonnet-4-5",
        "claude-haiku-4-5",
        "",
      ];
      for (const modelId of legacy) {
        const p = makeProfile("anthropic", { reasoningEffort: "high" });
        const { body } = await runChatCall({
          profile: p,
          modelId,
          responseBody: ANTHROPIC_OK,
        });
        expect(body.output_config).toBeUndefined();
        const thinking = body.thinking as Record<string, unknown>;
        expect(thinking.type).toBe("enabled");
        expect(typeof thinking.budget_tokens).toBe("number");
      }
    });

    it("sends no thinking/output_config when Anthropic reasoningEffort is auto", async () => {
      const p = makeProfile("anthropic", { reasoningEffort: "auto" });
      const { body } = await runChatCall({
        profile: p,
        modelId: "claude-sonnet-4-6",
        responseBody: ANTHROPIC_OK,
      });
      expect(body.thinking).toBeUndefined();
      expect(body.output_config).toBeUndefined();
      expect(body.temperature).toBe(0.9);
      expect(body.top_k).toBe(80);
    });

    it("routes Google classic low reasoningEffort to generationConfig.thinkingConfig and omits it on auto", async () => {
      const low = await runChatCall({
        profile: makeProfile("google", { reasoningEffort: "low" }),
        modelId: "gemini-3-flash-preview",
        responseBody: GOOGLE_OK,
      });
      const auto = await runChatCall({
        profile: makeProfile("google", { reasoningEffort: "auto" }),
        modelId: "gemini-3-flash-preview",
        responseBody: GOOGLE_OK,
      });
      const lowGen = low.body.generationConfig as Record<string, unknown>;
      const autoGen = auto.body.generationConfig as Record<string, unknown>;
      expect(lowGen.thinkingConfig).toEqual({ thinkingLevel: "low" });
      expect(autoGen.thinkingConfig).toBeUndefined();
      expect(changedKeys(lowGen, autoGen)).toEqual(["thinkingConfig"]);
    });

    it("routes Google Interactions low reasoningEffort to generation_config.thinking_level and omits it on auto", async () => {
      const low = await runChatCall({
        profile: makeProfile("google_interactions", { reasoningEffort: "low" }),
        modelId: "gemini-3-flash-preview",
        responseBody: INTERACTIONS_OK,
      });
      const auto = await runChatCall({
        profile: makeProfile("google_interactions", { reasoningEffort: "auto" }),
        modelId: "gemini-3-flash-preview",
        responseBody: INTERACTIONS_OK,
      });
      const lowGen = low.body.generation_config as Record<string, unknown>;
      const autoGen = auto.body.generation_config as Record<string, unknown>;
      expect(lowGen.thinking_level).toBe("low");
      expect(autoGen.thinking_level).toBeUndefined();
      expect(changedKeys(lowGen, autoGen)).toEqual(["thinking_level"]);
    });
  });

  describe("full seven-choice scale on unknown/unmatched OpenAI-compatible models", () => {
    it("auto sends no literal reasoning_effort even when customSamplers is enabled", async () => {
      const p = makeProfile("openrouter", { reasoningEffort: "auto", customSamplers: true });
      const { body } = await runChatCall({ profile: p, modelId: "unknown/model" });
      expect("reasoning_effort" in body).toBe(false);
      expect(body.top_k).toBe(80);
    });

    it("off/lowest/low/medium/high/max apply even when customSamplers is false", async () => {
      const expected: Array<[string, string]> = [
        ["off", "none"],
        ["lowest", "minimal"],
        ["low", "low"],
        ["medium", "medium"],
        ["high", "high"],
        ["max", "max"],
      ];
      for (const [requested, wire] of expected) {
        const p = makeProfile("openai", { reasoningEffort: requested, customSamplers: false });
        const { body } = await runChatCall({ profile: p, modelId: "unlisted-model" });
        expect(body.reasoning_effort).toBe(wire);
      }
    });

    it("preserves local llamacpp/unsloth sampler options alongside resolved reasoning_effort", async () => {
      const llamaProfile = makeProfile("llamacpp", {
        reasoningEffort: "off",
        adaptiveTarget: 0.5,
        adaptiveDecay: 0.9,
      });
      const llama = await runChatCall({ profile: llamaProfile, modelId: "qwen3-local" });
      expect(llama.body.reasoning_effort).toBe("none");
      expect(Array.isArray(llama.body.samplers)).toBe(true);

      const unslothProfile = makeProfile("unsloth", {
        reasoningEffort: "lowest",
        showReasoning: true,
      });
      const unsloth = await runChatCall({ profile: unslothProfile, modelId: "qwen3-unsloth" });
      expect(unsloth.body.reasoning_effort).toBe("minimal");
      expect(unsloth.body.enable_thinking).toBe(true);
    });

    it("retains the manual baseline when catalog reports an explicitly empty or opaque ladder", async () => {
      const profile = makeProfile("openrouter", { reasoningEffort: "high" });
      const emptySnap = makeSnapshot({
        profile,
        modelId: "vendor/empty-ladder",
        capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: [] } },
      });
      const opaqueSnap = makeSnapshot({
        profile,
        modelId: "vendor/opaque-ladder",
        capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ["turbo-next"] } },
      });

      expect((await runChatCall({ profile, modelId: "vendor/empty-ladder", policySnapshot: emptySnap })).body.reasoning_effort).toBe("high");
      expect((await runChatCall({ profile, modelId: "vendor/opaque-ladder", policySnapshot: opaqueSnap })).body.reasoning_effort).toBe("high");
    });

    it("uses Z.ai thinking.type=disabled when Off is requested on zai/zai-coding", async () => {
      for (const preset of ["zai", "zai-coding"]) {
        const p = makeProfile(preset, { reasoningEffort: "off" });
        const { body } = await runChatCall({ profile: p, modelId: "glm-5.2" });
        expect(body.thinking).toEqual({ type: "disabled" });
        expect(body.reasoning_effort).toBeUndefined();
      }
    });
  });

  describe("known capability ladders, direction preference, and strict incompatibility on OpenAI-compat", () => {
    const holeCapabilities: ModelCapabilities = {
      reasoning: true,
      reasoningEffort: { supportedEfforts: ["max", "high", "low", "none"] },
    };

    it("resolves missing intermediate levels according to policy direction (higher vs lower)", async () => {
      const p = makeProfile("openrouter", { reasoningEffort: "medium" });
      const higherBody = await runChatCall({
        profile: p,
        modelId: "deepseek/deepseek-v4.1-flash-1017",
        policySnapshot: makeSnapshot({
          profile: p,
          modelId: "deepseek/deepseek-v4.1-flash-1017",
          direction: "higher",
          capabilities: holeCapabilities,
        }),
      });
      const lowerBody = await runChatCall({
        profile: p,
        modelId: "deepseek/deepseek-v4.1-flash-1017",
        policySnapshot: makeSnapshot({
          profile: p,
          modelId: "deepseek/deepseek-v4.1-flash-1017",
          direction: "lower",
          capabilities: holeCapabilities,
        }),
      });

      expect(higherBody.body.reasoning_effort).toBe("high");
      expect(lowerBody.body.reasoning_effort).toBe("low");
    });

    it("picks model-relative lowest/max from known ladder and supports custom 'off' disable token", async () => {
      const pLowest = makeProfile("openrouter", { reasoningEffort: "lowest" });
      const lowestBody = await runChatCall({
        profile: pLowest,
        modelId: "deepseek/deepseek-v4.1-flash-1017",
        policySnapshot: makeSnapshot({
          profile: pLowest,
          modelId: "deepseek/deepseek-v4.1-flash-1017",
          capabilities: holeCapabilities,
        }),
      });
      expect(lowestBody.body.reasoning_effort).toBe("low");

      const pCustomOff = makeProfile("openrouter", { reasoningEffort: "off" });
      const offBody = await runChatCall({
        profile: pCustomOff,
        modelId: "vendor/off-token",
        policySnapshot: makeSnapshot({
          profile: pCustomOff,
          modelId: "vendor/off-token",
          capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ["low", "high", "off"] } },
        }),
      });
      expect(offBody.body.reasoning_effort).toBe("off");
    });

    it("reads synchronous static + bound runtime catalog facts when no explicit policySnapshot is passed", async () => {
      const p = makeProfile("deepseek", { reasoningEffort: "medium" });
      const { body } = await runChatCall({ profile: p, modelId: "deepseek-v4-pro" });
      // Static map documents supportedEfforts: ["low", "high", "max"]; default direction = higher.
      expect(body.reasoning_effort).toBe("high");

      replaceModelOracleRuntime({
        findCatalogEntry: (modelId) =>
          modelId === "vendor/hole"
            ? { id: modelId, capabilities: holeCapabilities }
            : undefined,
      });
      const fallback = await runChatCall({
        profile: makeProfile("openrouter", { reasoningEffort: "lowest" }),
        modelId: "vendor/hole",
      });
      expect(fallback.body.reasoning_effort).toBe("low");
    });

    it("handles reasoning=false models: Off sends no override; enabled levels fail without network calls", async () => {
      const caps: ModelCapabilities = { reasoning: false };
      const offProfile = makeProfile("openrouter", { reasoningEffort: "off" });
      const offBody = await runChatCall({
        profile: offProfile,
        modelId: "vendor/non-reasoning",
        policySnapshot: makeSnapshot({ profile: offProfile, modelId: "vendor/non-reasoning", capabilities: caps }),
      });
      expect("reasoning_effort" in offBody.body).toBe(false);

      const { bodies, fetch } = captureJsonFetch(OPENAI_CHAT_OK);
      const onProfile = makeProfile("openrouter", { reasoningEffort: "low" });
      const model = resolveModel(onProfile, "vendor/non-reasoning", COAUTHOR_TRANSPORT.chatCompletions, fetch, undefined, {
        policySnapshot: makeSnapshot({ profile: onProfile, modelId: "vendor/non-reasoning", capabilities: caps }),
      });
      await expect(generateText({ model, prompt: "Hi" })).rejects.toBeInstanceOf(ReasoningEffortIncompatibleError);
      expect(bodies).toHaveLength(0);
    });

    it("rejects Off on mandatory-reasoning models, no-candidate direction holes, disable-only ladders, and unrecognized values", async () => {
      const cases: Array<{ requested: string; direction?: "lower" | "higher"; capabilities?: ModelCapabilities }> = [
        {
          requested: "off",
          capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ["max", "xhigh", "high", "medium", "low"], mandatory: true } },
        },
        {
          requested: "low",
          direction: "lower",
          capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ["medium", "high"] } },
        },
        {
          requested: "medium",
          capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ["none"] } },
        },
        {
          requested: "legacy-unsupported-value",
          capabilities: undefined,
        },
      ];

      for (const testCase of cases) {
        const { bodies, fetch } = captureJsonFetch(OPENAI_CHAT_OK);
        const p = makeProfile("openrouter", { reasoningEffort: testCase.requested });
        const model = resolveModel(p, "test/model", COAUTHOR_TRANSPORT.chatCompletions, fetch, undefined, {
          policySnapshot: makeSnapshot({
            profile: p,
            modelId: "test/model",
            direction: testCase.direction,
            capabilities: testCase.capabilities,
          }),
        });
        let thrown: unknown;
        try {
          await generateText({ model, prompt: "Hi" });
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(ReasoningEffortIncompatibleError);
        expect(thrown).toBeInstanceOf(ProviderExecutionError);
        expect((thrown as ProviderExecutionError).category).toBe("invalid_request");
        expect(bodies).toHaveLength(0);
      }
    });
  });

  describe("native authority vs OpenRouter route constraints (MCE-6b)", () => {
    // The real GLM catalog records (z-ai owner, 2026-11-30 snapshot) mark
    // reasoning.mandatory=true with the router's own effort ladder. Those are
    // OpenRouter ROUTE facts: on the direct native Z.AI presets they must not
    // refuse Off before the native disable branch, and they must not round
    // native choices.
    const glmCatalogFacts: ModelCapabilities = {
      reasoning: true,
      sources: { reasoning: MODEL_CAPABILITY_SOURCE.catalog },
      reasoningEffort: {
        supportedEfforts: ["max", "high", "low"],
        defaultEffort: "max",
        defaultEnabled: true,
        mandatory: true,
        sources: {
          supportedEfforts: MODEL_CAPABILITY_SOURCE.catalog,
          defaultEffort: MODEL_CAPABILITY_SOURCE.catalog,
          defaultEnabled: MODEL_CAPABILITY_SOURCE.catalog,
          mandatory: MODEL_CAPABILITY_SOURCE.catalog,
        },
      },
    };

    it("sends Z.AI thinking.type=disabled for Off even when the catalog route mandates reasoning", async () => {
      for (const preset of ["zai", "zai-coding"]) {
        const p = makeProfile(preset, { reasoningEffort: "off" });
        const { body } = await runChatCall({
          profile: p,
          modelId: "glm-5.3-flash",
          policySnapshot: makeSnapshot({ profile: p, modelId: "glm-5.3-flash", capabilities: glmCatalogFacts }),
        });
        expect(body.thinking).toEqual({ type: "disabled" });
        expect(body.reasoning_effort).toBeUndefined();
      }
    });

    it("keeps native Z.AI choices on the manual baseline instead of the router ladder", async () => {
      const medium = await runChatCall({
        profile: makeProfile("zai-coding", { reasoningEffort: "medium" }),
        modelId: "glm-5.3-flash",
        policySnapshot: makeSnapshot({
          profile: makeProfile("zai-coding", { reasoningEffort: "medium" }),
          modelId: "glm-5.3-flash",
          direction: "higher",
          capabilities: glmCatalogFacts,
        }),
      });
      expect(medium.body.reasoning_effort).toBe("medium");

      const lowest = await runChatCall({
        profile: makeProfile("zai-coding", { reasoningEffort: "lowest" }),
        modelId: "glm-5.3-flash",
        policySnapshot: makeSnapshot({
          profile: makeProfile("zai-coding", { reasoningEffort: "lowest" }),
          modelId: "glm-5.3-flash",
          capabilities: glmCatalogFacts,
        }),
      });
      expect(lowest.body.reasoning_effort).toBe("minimal");
    });

    it("still refuses OpenRouter Off where its own route requires reasoning", async () => {
      const { bodies, fetch } = captureJsonFetch(OPENAI_CHAT_OK);
      const p = makeProfile("openrouter", { reasoningEffort: "off" });
      const model = resolveModel(p, "z-ai/glm-5.3-flash", COAUTHOR_TRANSPORT.chatCompletions, fetch, undefined, {
        policySnapshot: makeSnapshot({ profile: p, modelId: "z-ai/glm-5.3-flash", capabilities: glmCatalogFacts }),
      });
      await expect(generateText({ model, prompt: "Hi" })).rejects.toBeInstanceOf(ReasoningEffortIncompatibleError);
      expect(bodies).toHaveLength(0);
    });
  });

  describe("OpenAI Responses envelope across known, unknown, non-OpenAI, and incompatible cases", () => {
    it("preserves providerOptions.openai.store=false and omits reasoning on Auto", async () => {
      const p = makeProfile("openai", { reasoningEffort: "auto" });
      const { body } = await runChatCall({
        profile: p,
        modelId: "gpt-5.2",
        transport: COAUTHOR_TRANSPORT.responses,
        responseBody: OPENAI_RESPONSES_OK,
        extraProviderOptions: { openai: { store: false } },
      });
      expect(body.store).toBe(false);
      expect(body.reasoning).toBeUndefined();
    });

    it("serializes gpt-5.2 Off/Lowest/Max accurately while preserving store=false", async () => {
      const offCall = await runChatCall({
        profile: makeProfile("openai", { reasoningEffort: "off" }),
        modelId: "gpt-5.2",
        transport: COAUTHOR_TRANSPORT.responses,
        responseBody: OPENAI_RESPONSES_OK,
        extraProviderOptions: { openai: { store: false } },
      });
      expect(offCall.body.reasoning).toEqual({ effort: "none" });
      expect(offCall.body.store).toBe(false);

      const lowestCall = await runChatCall({
        profile: makeProfile("openai", { reasoningEffort: "lowest" }),
        modelId: "gpt-5.2",
        transport: COAUTHOR_TRANSPORT.responses,
        responseBody: OPENAI_RESPONSES_OK,
      });
      expect(lowestCall.body.reasoning).toEqual({ effort: "low", summary: "detailed" });

      const maxCall = await runChatCall({
        profile: makeProfile("openai", { reasoningEffort: "max" }),
        modelId: "gpt-5.2",
        transport: COAUTHOR_TRANSPORT.responses,
        responseBody: OPENAI_RESPONSES_OK,
      });
      expect(maxCall.body.reasoning).toEqual({ effort: "xhigh", summary: "detailed" });
    });

    it("never upgrades gpt-5 Off to minimal and rejects enabled choices on non-reasoning gpt-4o", async () => {
      const { bodies: offBodies, fetch: offFetch } = captureJsonFetch(OPENAI_RESPONSES_OK);
      const gpt5Off = resolveModel(makeProfile("openai", { reasoningEffort: "off" }), "gpt-5", COAUTHOR_TRANSPORT.responses, offFetch);
      await expect(generateText({ model: gpt5Off, prompt: "Hi" })).rejects.toBeInstanceOf(ReasoningEffortIncompatibleError);
      expect(offBodies).toHaveLength(0);

      const gpt4oOff = await runChatCall({
        profile: makeProfile("openai", { reasoningEffort: "off" }),
        modelId: "gpt-4o",
        transport: COAUTHOR_TRANSPORT.responses,
        responseBody: OPENAI_RESPONSES_OK,
      });
      expect(gpt4oOff.body.reasoning).toBeUndefined();

      const { bodies: gpt4oBodies, fetch: gpt4oFetch } = captureJsonFetch(OPENAI_RESPONSES_OK);
      const gpt4oHigh = resolveModel(makeProfile("openai", { reasoningEffort: "high" }), "gpt-4o", COAUTHOR_TRANSPORT.responses, gpt4oFetch);
      await expect(generateText({ model: gpt4oHigh, prompt: "Hi" })).rejects.toBeInstanceOf(ReasoningEffortIncompatibleError);
      expect(gpt4oBodies).toHaveLength(0);
    });

    it("forces reasoning serialization on unrecognized/non-OpenAI Responses models instead of silently dropping it", async () => {
      for (const [requested, effort, expectSummary] of [
        ["off", "none", false],
        ["lowest", "minimal", true],
        ["max", "max", true],
      ] as const) {
        const { body } = await runChatCall({
          profile: makeProfile("deepseek", { reasoningEffort: requested }),
          modelId: "custom-responses-model",
          transport: COAUTHOR_TRANSPORT.responses,
          responseBody: OPENAI_RESPONSES_OK,
          extraProviderOptions: { openai: { store: false } },
        });
        expect(body.store).toBe(false);
        expect(body.reasoning).toEqual(expectSummary ? { effort, summary: "detailed" } : { effort });
      }
    });
  });

  describe("direct Anthropic and Google protocol boundaries (disable, extrema, aggregator isolation)", () => {
    it("does NOT project OpenRouter aggregator mandatory constraints onto direct Anthropic or Google 2.5 Flash", async () => {
      const anthropicProfile = makeProfile("anthropic", { reasoningEffort: "off" });
      const catalogMandatoryCaps: ModelCapabilities = {
        reasoning: true,
        sources: { reasoning: MODEL_CAPABILITY_SOURCE.catalog },
        reasoningEffort: {
          supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
          mandatory: true,
          sources: {
            supportedEfforts: MODEL_CAPABILITY_SOURCE.catalog,
            mandatory: MODEL_CAPABILITY_SOURCE.catalog,
          },
        },
      };
      const ant = await runChatCall({
        profile: anthropicProfile,
        modelId: "claude-opus-4-6",
        responseBody: ANTHROPIC_OK,
        policySnapshot: makeSnapshot({
          profile: anthropicProfile,
          modelId: "claude-opus-4-6",
          capabilities: catalogMandatoryCaps,
        }),
      });
      expect(ant.body.thinking).toEqual({ type: "disabled" });
      expect(ant.body.output_config).toBeUndefined();

      const googleProfile = makeProfile("google", { reasoningEffort: "off" });
      const ggl = await runChatCall({
        profile: googleProfile,
        modelId: "gemini-2.5-flash",
        responseBody: GOOGLE_OK,
        policySnapshot: makeSnapshot({
          profile: googleProfile,
          modelId: "gemini-2.5-flash",
          capabilities: catalogMandatoryCaps,
        }),
      });
      expect((ggl.body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingBudget: 0 });
    });

    it("Anthropic direct handles Off, Lowest, Max on either/or, adaptive, non-disableable, and budget families", async () => {
      // Either/or 4.5 vs 4.6
      const opus45Max = await runChatCall({
        profile: makeProfile("anthropic", { reasoningEffort: "max" }),
        modelId: "claude-opus-4-5",
        responseBody: ANTHROPIC_OK,
      });
      expect(opus45Max.body.output_config).toEqual({ effort: "high" });
      expect(opus45Max.body.thinking).toBeUndefined();
      expect(opus45Max.body.temperature).toBe(0.9);
      expect(opus45Max.body.top_k).toBe(80);

      const sonnet46Lowest = await runChatCall({
        profile: makeProfile("anthropic", { reasoningEffort: "lowest" }),
        modelId: "claude-sonnet-4-6",
        responseBody: ANTHROPIC_OK,
      });
      expect(sonnet46Lowest.body.output_config).toEqual({ effort: "low" });
      expect(sonnet46Lowest.body.thinking).toBeUndefined();

      const sonnet46Max = await runChatCall({
        profile: makeProfile("anthropic", { reasoningEffort: "max" }),
        modelId: "claude-sonnet-4-6",
        responseBody: ANTHROPIC_OK,
      });
      expect(sonnet46Max.body.output_config).toEqual({ effort: "max" });
      expect(sonnet46Max.body.thinking).toBeUndefined();

      const opus47Off = await runChatCall({
        profile: makeProfile("anthropic", { reasoningEffort: "off" }),
        modelId: "claude-opus-4-7",
        responseBody: ANTHROPIC_OK,
      });
      expect(opus47Off.body.thinking).toEqual({ type: "disabled" });

      // Non-disableable Anthropic models reject Off rather than silently picking between_tools / low
      for (const nonDisableable of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"]) {
        const { bodies, fetch } = captureJsonFetch(ANTHROPIC_OK);
        const model = resolveModel(makeProfile("anthropic", { reasoningEffort: "off" }), nonDisableable, undefined, fetch);
        await expect(generateText({ model, prompt: "Hi" })).rejects.toBeInstanceOf(ReasoningEffortIncompatibleError);
        expect(bodies).toHaveLength(0);
      }

      // Budget family scales Lowest < Low and High < Max
      const budgetLowest = await runChatCall({
        profile: makeProfile("anthropic", { reasoningEffort: "lowest", maxTokens: undefined }),
        modelId: "claude-sonnet-4-5",
        responseBody: ANTHROPIC_OK,
      });
      const budgetLow = await runChatCall({
        profile: makeProfile("anthropic", { reasoningEffort: "low", maxTokens: undefined }),
        modelId: "claude-sonnet-4-5",
        responseBody: ANTHROPIC_OK,
      });
      const budgetMax = await runChatCall({
        profile: makeProfile("anthropic", { reasoningEffort: "max", maxTokens: undefined }),
        modelId: "claude-sonnet-4-5",
        responseBody: ANTHROPIC_OK,
      });
      expect((budgetLowest.body.thinking as { budget_tokens: number }).budget_tokens)
        .toBeLessThan((budgetLow.body.thinking as { budget_tokens: number }).budget_tokens);
      expect((budgetMax.body.thinking as { budget_tokens: number }).budget_tokens)
        .toBeGreaterThan((budgetLow.body.thinking as { budget_tokens: number }).budget_tokens);

      const budgetOff = await runChatCall({
        profile: makeProfile("anthropic", { reasoningEffort: "off" }),
        modelId: "claude-sonnet-4-5",
        responseBody: ANTHROPIC_OK,
      });
      expect(budgetOff.body.thinking).toEqual({ type: "disabled" });
    });

    it("Google classic handles Gemini 3 Flash/Pro, Gemini 4 Hydrogen, Gemini 2.5 Flash/Pro, and strict Off rules", async () => {
      expect(((await runChatCall({
        profile: makeProfile("google", { reasoningEffort: "lowest" }),
        modelId: "gemini-3-flash-preview",
        responseBody: GOOGLE_OK,
      })).body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingLevel: "minimal" });

      expect(((await runChatCall({
        profile: makeProfile("google", { reasoningEffort: "max" }),
        modelId: "gemini-3-flash-preview",
        responseBody: GOOGLE_OK,
      })).body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingLevel: "high" });

      expect(((await runChatCall({
        profile: makeProfile("google", { reasoningEffort: "lowest" }),
        modelId: "gemini-3-pro-preview",
        responseBody: GOOGLE_OK,
      })).body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingLevel: "low" });

      expect(((await runChatCall({
        profile: makeProfile("google", { reasoningEffort: "max" }),
        modelId: "gemini-4-hydrogen",
        responseBody: GOOGLE_OK,
      })).body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingLevel: "xhigh" });

      expect(((await runChatCall({
        profile: makeProfile("google", { reasoningEffort: "max" }),
        modelId: "gemini-2.5-flash",
        responseBody: GOOGLE_OK,
      })).body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ thinkingBudget: 24576 });

      // Gemini 3 level models & Gemini 2.5 Pro reject Off instead of downgrading to minimal/low/128
      for (const nonDisableable of ["gemini-3-flash-preview", "gemini-3-pro-preview", "gemini-2.5-pro"]) {
        const { bodies, fetch } = captureJsonFetch(GOOGLE_OK);
        const model = resolveModel(makeProfile("google", { reasoningEffort: "off" }), nonDisableable, undefined, fetch);
        await expect(generateText({ model, prompt: "Hi" })).rejects.toBeInstanceOf(ReasoningEffortIncompatibleError);
        expect(bodies).toHaveLength(0);
      }
    });

    it("Google Interactions maps Lowest/Max within Interactions Zod limits and rejects Off cleanly", async () => {
      expect(((await runChatCall({
        profile: makeProfile("google_interactions", { reasoningEffort: "lowest" }),
        modelId: "gemini-3-flash-preview",
        responseBody: INTERACTIONS_OK,
      })).body.generation_config as Record<string, unknown>).thinking_level).toBe("minimal");

      expect(((await runChatCall({
        profile: makeProfile("google_interactions", { reasoningEffort: "max" }),
        modelId: "gemini-3-flash-preview",
        responseBody: INTERACTIONS_OK,
      })).body.generation_config as Record<string, unknown>).thinking_level).toBe("high");

      expect(((await runChatCall({
        profile: makeProfile("google_interactions", { reasoningEffort: "max" }),
        modelId: "gemini-4-hydrogen",
        responseBody: INTERACTIONS_OK,
      })).body.generation_config as Record<string, unknown>).thinking_level).toBe("xhigh");

      const { bodies, fetch } = captureJsonFetch(INTERACTIONS_OK);
      const model = resolveModel(
        makeProfile("google_interactions", { reasoningEffort: "off" }),
        "gemini-3-flash-preview",
        undefined,
        fetch,
      );
      await expect(generateText({ model, prompt: "Hi" })).rejects.toBeInstanceOf(ReasoningEffortIncompatibleError);
      expect(bodies).toHaveLength(0);
    });
  });

  describe("unsupported protocols and modes", () => {
    it("allows Auto cleanly while rejecting non-Auto reasoning settings without issuing network requests", async () => {
      const unsupported: Array<{ preset: string; modelId: string; mode?: "chat" | "completion"; okBody: object }> = [
        { preset: "koboldcpp", modelId: "kobold-model", okBody: KOBOLD_OK },
        { preset: "novelai", modelId: "kayra-v1", okBody: NOVELAI_OK },
        { preset: "ollama", modelId: "llama3.2", okBody: OLLAMA_OK },
        { preset: "novelai_oa", modelId: "glm-4-6", okBody: OPENAI_CHAT_OK },
        { preset: "lmstudio", modelId: "local-tc", mode: GENERATION_MODE.completion, okBody: { id: "c1", object: "text_completion", created: 0, model: "local-tc", choices: [{ text: "ok", index: 0, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } },
      ];

      for (const entry of unsupported) {
        const autoProfile = makeProfile(entry.preset, {
          reasoningEffort: "auto",
          ...(entry.mode ? { generationMode: entry.mode } : {}),
        });
        await runChatCall({ profile: autoProfile, modelId: entry.modelId, responseBody: entry.okBody });

        for (const requested of ["off", "high"]) {
          const { bodies, fetch } = captureJsonFetch(entry.okBody);
          const p = makeProfile(entry.preset, {
            reasoningEffort: requested,
            ...(entry.mode ? { generationMode: entry.mode } : {}),
          });
          const model = resolveModel(p, entry.modelId, undefined, fetch);
          await expect(generateText({ model, prompt: "Hi" })).rejects.toBeInstanceOf(ReasoningEffortIncompatibleError);
          expect(bodies).toHaveLength(0);
        }
      }
    });
  });

  describe("streaming, structured Output.object, and snapshot authority isolation", () => {
    it("applies resolved wire effort on streamText and structured Output.object calls", async () => {
      const p = makeProfile("openrouter", { reasoningEffort: "max" });
      const sse = captureSseFetch(OPENAI_CHAT_SSE);
      const streamModel = resolveModel(p, "unknown/stream-model", COAUTHOR_TRANSPORT.chatCompletions, sse.fetch);
      const streamResult = streamText({ model: streamModel, prompt: "Hi" });
      expect(await streamResult.text).toBe("ok");
      expect(sse.bodies).toHaveLength(1);
      expect(sse.bodies[0]!.reasoning_effort).toBe("max");

      const structuredFetch = captureJsonFetch({
        ...OPENAI_CHAT_OK,
        choices: [{ index: 0, message: { role: "assistant", content: "{\"actionId\":\"pass\"}" }, finish_reason: "stop" }],
      });
      const structModel = resolveModel(p, "unknown/struct-model", COAUTHOR_TRANSPORT.chatCompletions, structuredFetch.fetch);
      const out = await generateText({
        model: structModel,
        prompt: "Pick",
        output: Output.object({ schema: jsonSchema({ type: "object", properties: { actionId: { type: "string" } }, required: ["actionId"] }) }),
      });
      expect(out.output).toEqual({ actionId: "pass" });
      expect(structuredFetch.bodies[0]!.reasoning_effort).toBe("max");
    });

    it("locks in-flight policy to captured snapshot even if profile or runtime catalog changes afterwards", async () => {
      const mutableProfile = makeProfile("openrouter", { reasoningEffort: "medium" });
      const snapshot = makeSnapshot({
        profile: mutableProfile,
        modelId: "deepseek/deepseek-v4.1-flash-1017",
        direction: "lower",
        capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ["max", "high", "low", "none"] } },
      });

      mutableProfile.reasoningEffort = "max";
      replaceModelOracleRuntime({
        findCatalogEntry: () => ({ id: "deepseek/deepseek-v4.1-flash-1017", capabilities: { reasoning: false } }),
      });

      const { body } = await runChatCall({
        profile: mutableProfile,
        modelId: "deepseek/deepseek-v4.1-flash-1017",
        policySnapshot: snapshot,
      });
      expect(body.reasoning_effort).toBe("low");
    });

    it("surfaces resolveReasoningWirePlan decisions without mutating input snapshots", () => {
      const p = makeProfile("openrouter", { reasoningEffort: "auto" });
      const snap = makeSnapshot({ profile: p, modelId: "any" });
      expect(resolveReasoningWirePlan({ profile: p, modelId: "any", policySnapshot: snap })).toEqual({ action: "none" });
      const samplerConfig = buildSamplerConfig(makeProfile("openai", { reasoningEffort: "high" }));
      expect("reasoning" in samplerConfig).toBe(false);
    });
  });
});
