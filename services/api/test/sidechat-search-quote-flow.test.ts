/** SQC-12: real HTTP/adapters/run/SQLite/SDK; only the remote provider is fake.
 * Backend half of search -> quote: load the actual old body, then submit a fixed
 * client-wire fixture. Client selection/serialization is NOT reimplemented here;
 * the real composer suite and isolated Camoufox run cover that half.
 * L1: (1) relative imports, join(tmpdir()) roots; (2) no env/registry/module
 * mutation, discovery guard restores fetch, owned provider servers stop after
 * each case; (3) parked provider gates and terminal SSE, no sleeps/timeouts;
 * (4) runtime paths/ports and explicit row order; (5) fresh stores, no mock.module;
 * (6) committed rows, complete replay and captured SDK request assertions;
 * (7) template-backed containers, unique vt- roots, capability-bearing model
 * cache and fail-on-discovery guard; no builds, real migration replay or images.
 */
import { afterEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer } from "@vibe-tavern/db";
import { agentFeedResponseSchema, sidechatSearchResponseSchema } from "@vibe-tavern/api-contracts";
import { brandId, isRecord, type ExperienceCopilotMessageId } from "@vibe-tavern/domain";
import { ExperienceCopilotAdapter } from "../src/api/adapters/experience-copilot-adapter.js";
import { AgentFeedAdapter } from "../src/api/adapters/agent-feed-adapter.js";
import { SidechatSearchAdapter } from "../src/api/adapters/sidechat-search-adapter.js";
import { createApp } from "../src/server/app-factory.js";
import { makeRuntimeApi } from "./routes-test-builders.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";

// These independent expected bytes pin the public client/server wire, not a
// second implementation of the formatter. Newlines inside the literal excerpt
// are entities; its surrounding ordinary quote and typed text stay lossless.
const RAW = "needle & [literal]\n  line🌙";
const QUOTE = "> <p>Frozen&#32;source</p>\n>\n> <p>needle&#32;&#38;&#32;&#91;literal&#93;&#10;&#32;&#32;line🌙</p>";
const MIXED = `${QUOTE}\n\n \tA new question\r\n  `;
const REPLY = "Fixture provider reply";
const cleanups: Array<() => Promise<void>> = [];
guardModelDiscovery("127.0.0.1");
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
type Frame = { event: string; data: unknown };
function frames(text: string): Frame[] {
  return text.split(/\r?\n\r?\n/u).filter((part) => part.includes("data:")).map((part) => {
    const event = part.split(/\r?\n/u).find((line) => line.startsWith("event:"))?.slice(6).trim();
    const data = part.split(/\r?\n/u).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!event) throw new Error("Expected named SSE event");
    return { event, data: JSON.parse(data) };
  });
}
function savedId(events: Frame[]): ExperienceCopilotMessageId {
  const receipts = events.filter((event) => event.event === "user-message-saved");
  expect(receipts).toHaveLength(1);
  const data = receipts[0]?.data;
  if (!isRecord(data) || typeof data.messageId !== "string") throw new Error("Missing durable row identity");
  expect(data.messageId.trim()).not.toBe("");
  return brandId<ExperienceCopilotMessageId>(data.messageId);
}
function countInput(request: Record<string, unknown>, content: string): number {
  if (!Array.isArray(request.messages)) throw new Error("Missing SDK messages");
  return request.messages.filter((message) => isRecord(message) && message.role === "user" && message.content === content).length;
}

async function setup(mode: "success" | "error" | "held" = "success", history = 0) {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-sidechat-search-quote-flow-"));
  const stores = await createStoreContainer(":memory:", dataRoot);
  await stores.uiSettings.ensureDefaults();
  const preset = await stores.presets.ensureDefault();
  const requests: Record<string, unknown>[] = [];
  const unexpected: string[] = [];
  const entered = deferred();
  const release = deferred();
  const encoder = new TextEncoder();
  function chunk(delta: Record<string, unknown>, reason: string | null = null) {
    return `data: ${JSON.stringify({ id: "fixture-completion", object: "chat.completion.chunk", created: 0, model: "fixture-model", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
  }
  const provider = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/chat/completions") {
        unexpected.push(`${request.method} ${request.url}`);
        return new Response("Unexpected provider request", { status: 400 });
      }
      const body: unknown = await request.json();
      if (!isRecord(body)) throw new Error("Expected provider request object");
      requests.push(body);
      entered.resolve();
      if (mode === "error") return Response.json({ error: { message: "Fixture provider refusal", type: "invalid_request_error" } }, { status: 400 });
      let cancelled = false;
      request.signal.addEventListener("abort", () => { cancelled = true; release.resolve(); }, { once: true });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(encoder.encode(chunk({ role: "assistant", content: REPLY }))); },
        async pull(controller) {
          if (mode === "held") await release.promise;
          if (cancelled) return;
          controller.enqueue(encoder.encode(chunk({}, "stop") + "data: [DONE]\n\n"));
          controller.close();
        },
        cancel() { cancelled = true; release.resolve(); },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  cleanups.push(async () => { release.resolve(); await provider.stop(true); expect(unexpected).toEqual([]); });
  const profile = await stores.providers.create({
    name: "Quote-flow fixture", providerPreset: "openai_compat", endpoint: `http://127.0.0.1:${provider.port}/v1`,
    defaultModel: "fixture-model", contextBudget: 65_536, maxTokens: 256, proxyMode: "direct",
  });
  await stores.providers.saveCachedModels(profile.id, [{ modelSlug: "fixture-model", modelName: "Fixture", contextLength: 65_536, capabilities: { vision: false } }]);
  const character = await stores.characters.create({ name: "Quote fixture", description: "An isolated fixture." });
  const chat = await stores.chats.createChat({ characterId: character.id, promptPresetId: preset.id, title: "Quote fixture" });
  const thread = await stores.experienceCopilot.startNewChatSession(chat.id, chat.activeBranchId, "sidechat-ooc");
  const source = await stores.experienceCopilot.appendMessage(thread.id, { role: "assistant", content: `Before ${"padding ".repeat(120)}${RAW}${" tail".repeat(120)} after` });
  for (let index = 0; index < history; index++) await stores.experienceCopilot.appendMessage(thread.id, { role: "assistant", content: `Historical filler ${index}` });
  const adapter = new ExperienceCopilotAdapter(stores);
  const app = await createApp({ runtime: makeRuntimeApi({
    experienceCopilot: adapter,
    agentFeed: new AgentFeedAdapter(stores),
    sidechatSearch: new SidechatSearchAdapter(stores),
  }, "SQC integrated real adapters") });
  const path = `/api/experience-copilot/${thread.id}`;
  function send(content?: string, regenerate = false) {
    return app.request(`${path}/stream`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...(content !== undefined ? { content } : {}), ...(regenerate ? { regenerate: true } : {}), providerProfileId: profile.id }),
    });
  }
  async function feed(query = "limit=20") {
    const response = await app.request(`/api/agent/threads/${thread.id}/feed?${query}`);
    expect(response.status).toBe(200);
    return agentFeedResponseSchema.parse(await response.json());
  }
  async function replay() {
    const response = await app.request(`${path}/run`);
    expect(response.status).toBe(200);
    return frames(await response.text());
  }
  return { stores, app, thread, source, path, requests, entered, send, feed, replay };
}

async function expectDurable(fixture: Awaited<ReturnType<typeof setup>>, content: string, events: Frame[]) {
  const id = savedId(events);
  const stored = await fixture.stores.experienceCopilot.listMessages(fixture.thread.id);
  expect(stored.filter((message) => message.role === "user").map((message) => ({ id: message.id, content: message.content })))
    .toEqual([{ id, content }]);
  expect(fixture.requests).toHaveLength(1);
  expect(countInput(fixture.requests[0]!, content)).toBe(1);
  expect(JSON.stringify(fixture.requests)).not.toContain("quoteIds");
  const page = await fixture.feed("limit=100");
  expect(page.messages.find((message) => message.id === id)?.content).toBe(content);
  expect(savedId(await fixture.replay())).toBe(id);
  expect(await fixture.stores.experienceCopilot.listMessages(fixture.thread.id)).toEqual(stored);
  expect(fixture.requests).toHaveLength(1);
  return id;
}

test("searched unloaded source becomes one lossless stored/model input after its source is edited", async () => {
  const fixture = await setup("success", 140);
  const tail = await fixture.feed();
  expect(tail.hasOlder).toBe(true);
  expect(tail.messages.some((message) => message.id === fixture.source.id)).toBe(false);
  const search = await fixture.app.request(`/api/agent/threads/${fixture.thread.id}/search?q=needle`);
  expect(search.status).toBe(200);
  const result = sidechatSearchResponseSchema.parse(await search.json());
  expect(result.results.map((hit) => hit.messageId)).toEqual([fixture.source.id]);
  expect(result.results[0]!.snippet.length).toBeLessThan(fixture.source.content.length);
  const around = await fixture.feed(`aroundMessageId=${fixture.source.id}&limit=20`);
  const actual = around.messages.find((message) => message.id === fixture.source.id);
  expect(actual?.content).toBe(fixture.source.content);
  expect(actual?.content.includes(RAW)).toBe(true);
  const edited = await fixture.app.request(`${fixture.path}/messages/${fixture.source.id}`, {
    method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ content: "Changed after capture" }),
  });
  expect(edited.status).toBe(200);
  const response = await fixture.send(MIXED);
  expect(response.status).toBe(200);
  const events = frames(await response.text());
  expect(events[0]?.event).toBe("user-message-saved");
  expect(events.at(-1)?.event).toBe("finish");
  await expectDurable(fixture, MIXED, events);
});

test("quote-only own save remains acknowledged after the real provider rejects generation", async () => {
  const fixture = await setup("error");
  const response = await fixture.send(QUOTE);
  expect(response.status).toBe(200);
  const events = frames(await response.text());
  expect(events[0]?.event).toBe("user-message-saved");
  expect(events.at(-1)?.event).toBe("error");
  await expectDurable(fixture, QUOTE, events);
});

test("saved quote survives server Stop and replay without another user append or provider POST", async () => {
  const fixture = await setup("held");
  const response = await fixture.send(MIXED);
  expect(response.status).toBe(200);
  const complete = response.text();
  await fixture.entered.promise;
  expect((await fixture.stores.experienceCopilot.listMessages(fixture.thread.id)).filter((message) => message.role === "user").map((message) => message.content)).toEqual([MIXED]);
  const stopped = await fixture.app.request(`${fixture.path}/stop`, { method: "POST" });
  expect(stopped.status).toBe(200);
  const events = frames(await complete);
  expect(events.at(-1)?.event).toBe("abort");
  await expectDurable(fixture, MIXED, events);
});

test("schema admission refusal does not append, acknowledge or contact the provider", async () => {
  const fixture = await setup();
  const before = await fixture.stores.experienceCopilot.listMessages(fixture.thread.id);
  const response = await fixture.send("x".repeat(50_001));
  expect(response.status).toBe(400);
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(await fixture.stores.experienceCopilot.listMessages(fixture.thread.id)).toEqual(before);
  expect(fixture.requests).toEqual([]);
  expect((await fixture.app.request(`${fixture.path}/run`)).status).toBe(204);
});

test("regenerate reuses the saved quote once and emits no second saved-user receipt", async () => {
  const fixture = await setup();
  const first = frames(await (await fixture.send(QUOTE)).text());
  const id = savedId(first);
  const response = await fixture.send(undefined, true);
  expect(response.status).toBe(200);
  const regenerated = frames(await response.text());
  expect(regenerated.some((event) => event.event === "user-message-saved")).toBe(false);
  expect(regenerated.at(-1)?.event).toBe("finish");
  expect(fixture.requests).toHaveLength(2);
  expect(fixture.requests.map((request) => countInput(request, QUOTE))).toEqual([1, 1]);
  const rows = await fixture.stores.experienceCopilot.listMessages(fixture.thread.id);
  expect(rows.filter((message) => message.role === "user").map((message) => ({ id: message.id, content: message.content }))).toEqual([{ id, content: QUOTE }]);
  expect((await fixture.feed()).messages.find((message) => message.id === id)?.content).toBe(QUOTE);
});
