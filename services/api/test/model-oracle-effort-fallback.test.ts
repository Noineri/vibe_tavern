import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateText, streamText } from "ai";
import { createStoreContainer } from "@vibe-tavern/db";
import type { ModelOracleNotice } from "@vibe-tavern/api-contracts";
import { COAUTHOR_TRANSPORT, isRecord } from "@vibe-tavern/domain";
import { getModelOracleRuntime, replaceModelOracleRuntime } from "../src/domain/providers/model-oracle-runtime.js";
import { ModelOracleService } from "../src/domain/providers/model-oracle-service.js";
import { resolveModel } from "../src/infrastructure/ai/provider-executor-utils.js";
import { testFetch } from "./test-fetch-seam.js";

const originalRuntime = getModelOracleRuntime();
afterEach(() => replaceModelOracleRuntime(originalRuntime));
afterAll(() => replaceModelOracleRuntime(originalRuntime));

const FIXTURE_MODEL = "unknown-model";
const successful = { id: "chat", object: "chat.completion", created: 0, model: FIXTURE_MODEL,
  choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
function refuse(param = "reasoning_effort", code = "unsupported_value") {
  return Response.json({ error: { type: "invalid_request_error", code, param, message: "Fixture refusal" } }, { status: 400 });
}
function sse({ fail = false }: { fail?: boolean } = {}) {
  const chunk = (delta: object, reason: string | null) => `data: ${JSON.stringify({ id: "chat", model: FIXTURE_MODEL,
    choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
  return new Response(chunk({ content: "ok" }, null) + (fail
    ? 'data: {"error":{"message":"late fixture error","code":"unsupported_value","param":"reasoning_effort"}}\n\n'
    : chunk({}, "stop")) + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), "vt-oracle-effort-"));
  const stores = await createStoreContainer(":memory:", dataDir);
  const profile = await stores.providers.create({ name: "Fixture", providerPreset: "openai_compat",
    endpoint: "https://oracle-fallback.invalid/v1", reasoningEffort: "medium", proxyMode: "direct" });
  const oracle = await ModelOracleService.create({ stores, dataDir, freshnessMs: 10_000 });
  const notices: ModelOracleNotice[] = [];
  oracle.subscribe(notice => notices.push(notice));
  oracle.start();
  const bodies: Record<string, unknown>[] = [];
  function model(respond: (effort: unknown, body: Record<string, unknown>) => Response, options: {
    requested?: string; responses?: boolean; modelId?: string;
  } = {}) {
    return resolveModel({ ...profile, reasoningEffort: options.requested ?? "medium" }, options.modelId ?? FIXTURE_MODEL,
      options.responses ? COAUTHOR_TRANSPORT.responses : COAUTHOR_TRANSPORT.chatCompletions,
      testFetch((_url, init) => {
        if (init?.method !== "POST") throw new Error("Generation attempted discovery");
        const body: unknown = JSON.parse(String(init.body));
        if (!isRecord(body)) throw new Error("Missing wire body");
        bodies.push(body);
        return respond(isRecord(body.reasoning) ? body.reasoning.effort : body.reasoning_effort, body);
      }));
  }
  return { stores, profile, oracle, notices, bodies, model };
}

test("a proven refusal retries once with unchanged prompt, learns and scopes reuse by direction", async () => {
  const f = await fixture();
  const respond = (effort: unknown) => effort === "medium" ? refuse() : Response.json(successful);
  const run = () => generateText({ model: f.model(respond), prompt: "original prompt", maxRetries: 0 });
  expect((await run()).text).toBe("ok");
  expect(f.bodies).toHaveLength(2);
  expect(f.bodies[1]).toEqual({ ...f.bodies[0], reasoning_effort: "high" });
  expect(f.notices).toEqual([expect.objectContaining({ kind: "effort-fallback", providerProfileId: f.profile.id,
    modelId: FIXTURE_MODEL, requested: "medium", accepted: "high" })]);
  await run();
  await f.stores.uiSettings.update({ reasoningEffortFallbackDirection: "lower" });
  await run();
  expect(f.bodies.map(body => body.reasoning_effort)).toEqual(["medium", "high", "high", "medium", "low"]);
  expect(f.notices).toHaveLength(1);
  expect(await f.stores.providers.getCachedModels(f.profile.id)).toEqual([]);
});

test("Responses retry changes only reasoning.effort and preserves store false", async () => {
  const f = await fixture();
  const model = f.model(effort => effort === "medium" ? refuse("reasoning.effort") : Response.json({
    id: "resp", object: "response", created_at: 1, status: "completed", model: "gpt-5.2",
    output: [{ id: "msg", type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "ok", annotations: [] }] }],
    usage: { input_tokens: 2, output_tokens: 2, total_tokens: 4 },
  }), { responses: true, modelId: "gpt-5.2" });
  expect((await generateText({ model, prompt: "original prompt", providerOptions: { openai: { store: false } }, maxRetries: 0 })).text).toBe("ok");
  expect(f.bodies).toHaveLength(2);
  expect(f.bodies[1]).toEqual({ ...f.bodies[0], store: false, reasoning: { effort: "high", summary: "detailed" } });
  expect(f.oracle.effortCache.size()).toBe(1);
});

test.each([
  ["off", "reasoning_effort", "unsupported_value"], ["medium", "temperature", "unsupported_value"],
  ["medium", "reasoning_effort", "invalid_request"],
] as const)("does not guess for %s / %s / %s", async (requested, field, code) => {
  const f = await fixture();
  await expect(generateText({ model: f.model(() => refuse(field, code), { requested }), prompt: "p", maxRetries: 0 })).rejects.toThrow();
  expect(f.bodies).toHaveLength(1);
  expect(f.oracle.effortCache.size()).toBe(0);
});

test("learns a retry only on a clean terminal stream, never on an error after output", async () => {
  const f = await fixture();
  async function run(fail: boolean) {
    const result = streamText({ model: f.model(effort => effort === "medium" ? refuse() : sse({ fail })), prompt: "p", maxRetries: 0, onError: () => undefined });
    const parts = [];
    for await (const part of result.fullStream) parts.push(part.type);
    return parts;
  }
  expect(await run(true)).toContain("error");
  expect(f.oracle.effortCache.size()).toBe(0);
  expect(f.notices).toEqual([]);
  expect(await run(false)).toContain("finish");
  expect(f.bodies.map(body => body.reasoning_effort)).toEqual(["medium", "high", "medium", "high"]);
  expect(f.oracle.effortCache.size()).toBe(1);
});

test("a stale learned value is evicted on attributable refusal and replaced only on success", async () => {
  const f = await fixture();
  const run = (respond: (effort: unknown) => Response) => generateText({ model: f.model(respond), prompt: "p", maxRetries: 0 });
  await run(effort => effort === "medium" ? refuse() : Response.json(successful));
  await run(effort => effort === "high" ? refuse() : Response.json(successful));
  await run(() => Response.json(successful));
  expect(f.bodies.map(body => body.reasoning_effort)).toEqual(["medium", "high", "high", "xhigh", "xhigh"]);
  expect(f.oracle.effortCache.size()).toBe(1);
  expect(f.notices).toHaveLength(1);
});

test("a known ladder without a rung in the selected direction does not retry", async () => {
  const f = await fixture();
  await f.stores.providers.saveCachedModels(f.profile.id, [{ modelName: FIXTURE_MODEL, modelSlug: FIXTURE_MODEL,
    capabilities: { vision: false, reasoning: true, reasoningEffort: { supportedEfforts: ["low", "high"] } } }]);
  await expect(generateText({ model: f.model(() => refuse(), { requested: "high" }), prompt: "p", maxRetries: 0 })).rejects.toThrow();
  expect(f.bodies.map(body => body.reasoning_effort)).toEqual(["high"]);
  expect(f.oracle.effortCache.size()).toBe(0);
});

test("Stop during admission does not retry or learn", async () => {
  const f = await fixture();
  const stop = new AbortController();
  const model = f.model(() => { stop.abort(); return refuse(); });
  await expect(generateText({ model, prompt: "p", abortSignal: stop.signal, maxRetries: 0 })).rejects.toThrow();
  expect(f.bodies.map(body => body.reasoning_effort)).toEqual(["medium"]);
  expect(f.oracle.effortCache.size()).toBe(0);
});

test("refusal on a later provider step cannot replay an admitted operation", async () => {
  const f = await fixture();
  const model = f.model((_effort, body) => JSON.stringify(body.messages).includes("second step") ? refuse() : Response.json(successful));
  await generateText({ model, prompt: "first step", maxRetries: 0 });
  await expect(generateText({ model, prompt: "second step", maxRetries: 0 })).rejects.toThrow();
  expect(f.bodies.map(body => body.reasoning_effort)).toEqual(["medium", "medium"]);
  expect(f.oracle.effortCache.size()).toBe(0);
});
