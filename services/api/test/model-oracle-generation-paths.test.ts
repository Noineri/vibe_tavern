import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer } from "@vibe-tavern/db";
import { COAUTHOR_TRANSPORT, type AssemblePromptResponse } from "@vibe-tavern/domain";
import { buildAgentProviderDeps } from "../src/api/adapters/experience-copilot-provider-deps.js";
import { streamAgentTurn } from "../src/domain/agent/agent-stream.js";
import { createAiAssistantDeps } from "../src/domain/ai-assistant/ai-assistant-deps.js";
import { streamAiAssistant } from "../src/domain/ai-assistant/ai-assistant-stream.js";
import { generateStructuredActionChoice } from "../src/domain/interactive/experience-model-effect-structured.js";
import { getModelOracleRuntime, replaceModelOracleRuntime, type ModelPolicyInput, type ModelPolicySnapshot } from "../src/domain/providers/model-oracle-runtime.js";
import { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import { streamProviderExecutor } from "../src/infrastructure/ai/stream-provider-executor.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { testFetch } from "./test-fetch-seam.js";

const originalFetch = globalThis.fetch;
const originalRuntime = getModelOracleRuntime();
beforeEach(() => { globalThis.fetch = originalFetch; replaceModelOracleRuntime(originalRuntime); });
afterAll(() => { globalThis.fetch = originalFetch; replaceModelOracleRuntime(originalRuntime); });
guardModelDiscovery("oracle-paths.invalid");

const endpoint = "https://oracle-paths.invalid/v1";
const prompt: AssemblePromptResponse = {
  layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [],
  finalPayload: { messages: [{ role: "user", content: "choose" }] },
};
const usage = { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 };

function snapshot({ profile, modelId, transport }: ModelPolicyInput): ModelPolicySnapshot {
  return {
    providerProfileId: profile.id ?? null, providerPreset: profile.providerPreset,
    modelId, transport, requested: profile.reasoningEffort, configuration: "fixture", direction: "lower",
    facts: { capabilities: { reasoning: true, reasoningEffort: { supportedEfforts: ["low", "high"] } } },
  };
}

async function fixture() {
  const stores = await createStoreContainer(":memory:", await mkdtemp(join(tmpdir(), "vt-oracle-paths-")));
  const rp = await stores.providers.create({ name: "RP", providerPreset: "openai_compat", endpoint, defaultModel: "base", reasoningEffort: "medium", proxyMode: "direct", bindPerModel: true });
  const coauthor = await stores.providers.create({ name: "Co-Author", providerPreset: "openai_compat", endpoint, defaultModel: "coauthor", reasoningEffort: "high", proxyMode: "direct" });
  await stores.providers.upsertModelSettings(rp.id, "alternate", { reasoningEffort: "max" });
  await stores.providers.saveCachedModels(rp.id, ["base", "alternate"].map(modelSlug => ({ modelSlug, modelName: modelSlug, capabilities: { vision: false } })));
  await stores.providers.saveCachedModels(coauthor.id, [{ modelSlug: "gpt-5.2", modelName: "GPT 5.2", capabilities: { vision: false } }]);

  const captured: ModelPolicyInput[] = [];
  replaceModelOracleRuntime({ findCatalogEntry: () => undefined, async capturePolicySnapshot(input) {
    captured.push(input);
    return snapshot(input);
  } });
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  globalThis.fetch = testFetch((url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method !== "POST" || (path !== "/v1/chat/completions" && path !== "/v1/responses")) throw new Error(`Unexpected request ${path}`);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ path, body });
    if (path.endsWith("/responses")) return Response.json({
      id: "resp", object: "response", created_at: 1, status: "completed", model: body.model,
      output: [{ id: "msg", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
      usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4 },
    });
    const common = { id: "reply", created: 1, model: body.model };
    if (body.stream) {
      const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      const content = JSON.stringify(body.messages).includes("import character fixture") ? '{"name":"Fixture"}' : "ok";
      return new Response(chunk({ role: "assistant", content }, null) + chunk({}, "stop") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    }
    return Response.json({ ...common, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: body.response_format ? '{"actionId":"go"}' : "ok" }, finish_reason: "stop" }], usage });
  });
  return { stores, rp, coauthor, calls, captured };
}

test("RP stream/non-stream and both Co-Author transports use their own captured settings", async () => {
  const { rp, coauthor, calls, captured } = await fixture();
  const stream = await streamProviderExecutor({ profile: rp, model: "base", prompt });
  for await (const _part of stream.stream) { /* drain real SDK stream */ }
  expect(await stream.text).toBe("ok");
  const explicit = { ...snapshot({ profile: rp, modelId: "base", transport: COAUTHOR_TRANSPORT.chatCompletions }), direction: "higher" } as const;
  expect((await nonstreamingProviderExecute({ profile: rp, model: "base", prompt, policySnapshot: explicit })).text).toBe("ok");
  for (const transport of Object.values(COAUTHOR_TRANSPORT)) {
    expect((await nonstreamingProviderExecute({ profile: coauthor, model: "gpt-5.2", transport, prompt })).text).toBe("ok");
  }
  expect(calls.map(({ path, body }) => [path, body.model, body.reasoning_effort ?? body.reasoning])).toEqual([
    ["/v1/chat/completions", "base", "low"], ["/v1/chat/completions", "base", "high"],
    ["/v1/chat/completions", "gpt-5.2", "high"], ["/v1/responses", "gpt-5.2", { effort: "high", summary: "detailed" }],
  ]);
  expect(calls[3]?.body.store).toBe(false);
  expect(captured.map(input => input.profile.id)).toEqual([rp.id, coauthor.id, coauthor.id]);
});

test("agent, stateless assistant and structured action reach the real SDK with the effective model overlay", async () => {
  const { stores, rp, calls, captured } = await fixture();
  const agentDeps = buildAgentProviderDeps({ stores });
  const thread = { id: "thread", scriptId: "script", contextLinks: [] };
  const agentEvents: string[] = [];
  for await (const event of streamAgentTurn({ threadId: thread.id, content: "choose", providerProfileId: rp.id, model: "alternate" }, {
    ...agentDeps, store: {
      getById: async () => thread, listMessages: async () => [], appendMessage: async () => ({ id: "message" }),
      setToolResultOutput: async () => undefined, updateContextMetrics: async () => undefined,
    },
  }, {
    logChannelPrefix: "test.oracle", threadLabel: "Agent",
    limits: { contextBudgetTokens: 100_000, responseReserveTokens: 4_000, toolLoopCeiling: 20 },
    loadContext: async () => null, resolveProfile: async () => ({}), buildTools: () => ({}),
    assemble: async () => ({ systemMessage: "choose", messages: [{ role: "user", content: "choose" }], tokenAccounting: { system: 1, digest: 0, history: 1, attached: 0, total: 2 } }),
  })) agentEvents.push(event.event);
  expect(agentEvents).toContain("finish");

  const assistant = createAiAssistantDeps(stores, new SessionRuntime(stores, { getActiveProviderProfile: async () => null }));
  const chunks = [];
  for await (const chunk of streamAiAssistant({ mode: "md_import", providerProfileId: rp.id, model: "alternate", instruction: "import character fixture", enabledLayers: [] }, assistant)) chunks.push(chunk);
  expect(chunks.filter(chunk => chunk.type === "error")).toEqual([]);

  const effective = await agentDeps.getEffectiveProviderProfile(rp.id, "alternate");
  expect(await generateStructuredActionChoice({ profile: effective, model: "alternate", prompt, legalActions: [{ type: "go", label: "Go" }] })).toEqual({ kind: "structured", text: '{"actionId":"go"}' });
  expect(captured.map(({ profile, modelId }) => [profile.id, profile.reasoningEffort, modelId])).toEqual(Array.from({ length: 3 }, () => [rp.id, "max", "alternate"]));
  expect(calls.map(({ body }) => [body.model, body.reasoning_effort])).toEqual(Array.from({ length: 3 }, () => ["alternate", "high"]));
});
