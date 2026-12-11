import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore } from "@vibe-tavern/db";
import type { ChatOpenRouterQuotaRecord } from "@vibe-tavern/api-contracts";
import { brandId, EventBus, type ChatId } from "@vibe-tavern/domain";
import { ChatAdapter } from "../src/api/adapters/chat-adapter.js";
import { createChatRoutes } from "../src/api/routes/chat.js";
import { AssetService } from "../src/domain/asset/asset-service.js";
import { createChatQuotaRoutes } from "../src/domain/chat/chat-events-feature.js";
import { ChatSummaryService } from "../src/domain/chat/chat-summary-service.js";
import { LiveChatOrchestrator } from "../src/domain/chat/live-chat-orchestrator.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { ProviderOrchestrator } from "../src/domain/providers/provider-orchestrator.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { testFetch } from "./test-fetch-seam.js";

const originalFetch = globalThis.fetch;
const originalMirror = getOpenRouterEndpointsMirror();
beforeEach(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });
afterAll(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });
guardModelDiscovery("openrouter.ai");

const OPENROUTER = "https://openrouter.ai/api/v1";
const COMPLETIONS = `${OPENROUTER}/chat/completions`;
const FREE_MODEL = "vendor/model:free";
const PAID_MODEL = "vendor/model";
const CATALOGUE_MODEL = "vendor/catalogue";
const FLEX_TAG = "example/flex";

async function setup({ endpoint = OPENROUTER, model = FREE_MODEL, flex = false, routeTag = flex ? FLEX_TAG : undefined }: { endpoint?: string; model?: string; flex?: boolean; routeTag?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "vt-openrouter-metering-"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const events = new EventBus();
  const profiles = createProviderProfileService(stores.providers, stores.proxies, events);
  const profile = await stores.providers.create({
    name: "Metering profile", providerPreset: endpoint === OPENROUTER ? "openrouter" : "multiai", endpoint,
    apiKey: "fixture-one", defaultModel: model, proxyMode: "direct",
    ...(routeTag ? { openRouterModelPreferences: { [model]: { routeTag } } } : {}),
  });
  await stores.providers.saveCachedModels(profile.id, [...new Set([model, FREE_MODEL, PAID_MODEL, CATALOGUE_MODEL, "openrouter/free"])].map((modelSlug) => ({
    modelSlug, modelName: modelSlug, capabilities: { vision: false },
  })));
  await profiles.activateProviderProfile(profile.id);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: profiles.resolveActiveProviderProfile });
  const created = await runtime.character.createFromScratch({ name: "Metered character", firstMessage: "Hello" });
  const chat = (await stores.chats.getById(created.activeChatId))!;
  const requests = new OpenRouterRequestStore(stores.db);
  const mirror = new OpenRouterEndpointsMirror(root);
  setOpenRouterEndpointsMirror(mirror);
  const orchestrator = new LiveChatOrchestrator(runtime.chatRuntime, runtime.chatApp, new ProviderOrchestrator(profiles), events,
    (id) => runtime.resolveChatModeStrategy(brandId<ChatId>(id)), undefined, undefined, undefined, new OpenRouterMetering(requests, events));
  const notifications: string[] = [];
  events.on("chat.notification", (n) => {
    if (n.kind === "openrouter.quota.updated") notifications.push(n.chatId);
  });
  const adapter = new ChatAdapter(stores, runtime, orchestrator, new ChatSummaryService(stores, runtime, profiles), profiles,
    new AssetService(join(root, "assets")), async () => null);
  const app = new Hono();
  app.route("/", createChatRoutes(adapter));
  app.route("/", createChatQuotaRoutes({ chats: stores.chats, openRouterRequests: requests, providers: stores.providers }));
  const request = (path: string, method = "GET", body?: object, signal?: AbortSignal) => app.request(`/api/chats/${chat.id}${path}`, {
    method, signal, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  return { stores, runtime, chat, profile, requests, mirror, adapter, request, notifications, rows: () => requests.listByChat(chat.id) };
}

function jsonReply(model: string, id: string, cost?: string) {
  return Response.json({ id, object: "chat.completion", created: 0, model, provider: "Reported provider", service_tier: "default",
    choices: [{ index: 0, message: { role: "assistant", content: "Provider reply" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5, is_free_tier: true, ...(cost === undefined ? {} : { cost }) },
  });
}

function endpoints(model: string, pricing = {}) {
  return { data: { id: model, endpoints: [{ tag: FLEX_TAG, provider_name: "Reported provider", service_tier: "flex", pricing }] } };
}

function useTransport(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const discoveryGuard = globalThis.fetch;
  globalThis.fetch = testFetch((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.pathname.endsWith("/models")) return discoveryGuard(input, init);
    return handler(url.href, init);
  });
}

test("RP native send and regenerate preserve exact charges and distinct dispatch identities", async () => {
  const h = await setup({ model: PAID_MODEL });
  await h.mirror.refresh(CATALOGUE_MODEL, async () => endpoints(CATALOGUE_MODEL, { prompt: "0", completion: "0", request: "0" }));
  let calls = 0;
  useTransport((url, init) => {
    expect(url).toBe(COMPLETIONS);
    const { model } = JSON.parse(String(init?.body));
    const id = `generation-${++calls}`;
    if (calls === 1) return new Response((JSON.stringify({ id, object: "chat.completion", created: 0, model,
      provider: "Reported provider", service_tier: "default",
      choices: [{ index: 0, message: { role: "assistant", content: "Provider reply" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5, prompt_tokens_details: { cached_tokens: 2, cache_write_tokens: 1 }, cost: "exact" },
    })).replace('"exact"', "4.16666666666667e-8"), { headers: { "content-type": "application/json" } });
    if (calls === 2) return jsonReply(model, id, "0");
    if (calls === 3) return jsonReply(model, id);
    return jsonReply(model, "generation-1", "0.0000000416666666666667");
  });
  expect((await h.request("/messages", "POST", { content: "A turn" })).status).toBe(200);
  const assistant = (await h.runtime.getSnapshot(brandId<ChatId>(h.chat.id))).messages.at(-1)!;
  const regenerate = `/messages/${assistant.id}/regenerate`;
  expect((await h.request(regenerate, "POST", {})).status).toBe(200);
  expect((await h.request(regenerate, "POST", { model: CATALOGUE_MODEL })).status).toBe(200);
  expect((await h.request(regenerate, "POST", { model: "openrouter/free" })).status).toBe(200);

  const rows = h.rows();
  expect(calls).toBe(4);
  expect(new Set(rows.map((row) => row.requestId)).size).toBe(4);
  expect(rows.every((row) => row.chatId === h.chat.id && row.branchId === h.chat.activeBranchId
    && row.providerProfileId === h.profile.id && row.keyRevision === h.profile.keyRevision && row.purpose === "chat")).toBe(true);
  expect(rows.find((row) => row.generationId === "generation-1")).toMatchObject({
    provider: "Reported provider", serviceTier: "default", cost: "0.0000000416666666666667", inputTokens: 4,
    cacheReadTokens: 2, cacheWriteTokens: 1, freeAttempt: false,
  });
  expect(rows.find((row) => row.generationId === "generation-2")).toMatchObject({ cost: "0", freeAttempt: false });
  expect(rows.find((row) => row.generationId === "generation-3")).toMatchObject({ cost: null, freeAttempt: true });
  expect(rows.find((row) => row.generationId === null)).toMatchObject({ cost: null, freeAttempt: true });
  expect(h.requests.chatTotal(h.chat.id)).toEqual({ knownCost: "0.0000000416666666666667", unknownCount: 2 });
});

test.each(["0.19", null])("detached replay and Stop keep one dispatch (observed cost: %s)", async (cost) => {
  const h = await setup();
  const dispatched = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  let upstream!: ReadableStreamDefaultController<Uint8Array>;
  let calls = 0;
  const chunk = { id: "partial-generation", object: "chat.completion.chunk", created: 0, model: FREE_MODEL };
  const frame = (part: object) => encoder.encode(`data: ${JSON.stringify({ ...chunk, ...part })}\n\n`);
  useTransport((url, init) => {
    expect(url).toBe(COMPLETIONS);
    calls++;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        upstream = controller;
        init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason), { once: true });
        dispatched.resolve();
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const client = new AbortController();
  const response = await h.request("/messages/stream", "POST", { content: "Stream this" }, client.signal);
  try {
    await dispatched.promise;
    client.abort();
    await response.body?.cancel();
    // Park before [DONE] to make explicit Stop end the turn. When sent,
    // usage is observed before the subscriber sees the partial text.
    if (cost !== null) upstream.enqueue(frame({ choices: [], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5, cost } }));
    upstream.enqueue(frame({ choices: [{ index: 0, delta: { content: "Partial answer" }, finish_reason: null }] }));
    const reader = (await h.request("/generation?after=0")).body!.getReader();
    const decoder = new TextDecoder();
    let replay = "";
    while (!replay.includes("Partial answer")) {
      const part = await reader.read();
      if (part.done) throw new Error("Replay ended before the partial reply");
      replay += decoder.decode(part.value, { stream: true });
    }
    await reader.cancel();
    expect(await (await h.request("/generation/stop", "POST")).json()).toEqual({ stopped: true });
    const finished = await (await h.request("/generation?after=0")).text();
    expect(finished).toContain("event: abort");
    expect(finished).toContain("Partial answer");
    expect(await (await h.request("/generation?after=0")).text()).toBe(finished);
    expect(calls).toBe(1);
    expect(h.rows()).toHaveLength(1);
    expect(h.rows()[0]).toMatchObject({ generationId: "partial-generation", cost, freeAttempt: true });
    const chatQuota = await (await h.request("/quota")).json() as ChatOpenRouterQuotaRecord;
    expect(chatQuota.totals).toEqual({
      requestCount: 1,
      knownCount: cost === null ? 0 : 1,
      unknownCount: cost === null ? 1 : 0,
      knownCostUsd: cost ?? "0",
    });
    expect(chatQuota.lastReply).toMatchObject({ generationId: "partial-generation", costUsd: cost });
    expect(h.notifications.length).toBeGreaterThanOrEqual(1);
    expect(h.notifications.every((chatId) => chatId === h.chat.id)).toBe(true);
  } finally {
    client.abort();
    h.adapter.stopChatGeneration(h.chat.id);
    const replay = h.adapter.subscribeChatGeneration(h.chat.id, 0);
    if (replay) for await (const _event of replay) { /* Join the owned run. */ }
  }
});

test("Flex capacity retry gets a new dispatch across UTC midnight but keeps the key that was sent", async () => {
  const h = await setup({ flex: true });
  const oldDay = "2026-12-08";
  const newDay = "2026-12-09";
  const clock = spyOn(Date, "now").mockReturnValue(Date.parse(`${oldDay}T23:59:59.999Z`));
  let calls = 0;
  let lookups = 0;
  const keys: (string | null)[] = [];
  useTransport(async (url, init) => {
    if (url.endsWith("/endpoints")) { lookups++; return Response.json(endpoints(FREE_MODEL)); }
    expect(url).toBe(COMPLETIONS);
    keys.push(new Headers(init?.headers).get("authorization"));
    if (++calls === 1) {
      clock.mockReturnValue(Date.parse(`${newDay}T00:00:00.000Z`));
      await h.stores.providers.update(h.profile.id, { apiKey: "fixture-two" });
      return new Response(null, { status: 503 });
    }
    return jsonReply(FREE_MODEL, `flex-${calls}`, "0.20");
  });
  try {
    expect((await h.request("/messages", "POST", { content: "Across midnight" })).status).toBe(200);
    expect((await h.request("/messages", "POST", { content: "New key" })).status).toBe(200);
    const current = (await h.stores.providers.getById(h.profile.id))!;
    expect(current.keyRevision).not.toBe(h.profile.keyRevision);
    expect(keys).toEqual(["Bearer fixture-one", "Bearer fixture-one", "Bearer fixture-two"]);
    expect(lookups).toBe(2);
    expect(h.rows()).toHaveLength(3);
    expect(h.rows().find((row) => row.generationId === null)).toMatchObject({ cost: "0", freeAttempt: true });
    expect(h.requests.chatTotal(h.chat.id)).toEqual({ knownCost: "0.4", unknownCount: 0 });
    const count = (revision: string, day: string) => h.requests.countFreeAttempts(h.profile.id, revision, day);
    expect(count(h.profile.keyRevision!, oldDay)).toBe(1);
    expect(count(h.profile.keyRevision!, newDay)).toBe(1);
    expect(count(current.keyRevision!, oldDay)).toBe(0);
    expect(count(current.keyRevision!, newDay)).toBe(1);
  } finally { clock.mockRestore(); }
});

test("Argon normal RP uses the saved Standard endpoint and does not substitute Studio after Vertex refuses", async () => {
  const model = "google/gemini-4-argon";
  const vertex = "google-vertex/global";
  const studio = "google-ai-studio";
  const pricing = { prompt: "0.000004", completion: "0.00002", input_cache_read: "0.0000002" };
  const h = await setup({ model, routeTag: vertex });
  const bodies: Record<string, unknown>[] = [];
  let refuses = false;
  useTransport((url, init) => {
    if (url.endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [
      { tag: vertex, provider_name: "Google", service_tier: null, pricing },
      { tag: studio, provider_name: "Google AI Studio", service_tier: null, pricing },
    ] } });
    expect(url).toBe(COMPLETIONS);
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (refuses) return Response.json({ error: { message: "Vertex unavailable" } }, { status: 400 });
    const provider = body.provider?.only?.[0] === vertex ? "Google" : "Google AI Studio";
    return Response.json({ id: `reply-${bodies.length}`, model, provider, service_tier: "default",
      choices: [{ index: 0, message: { role: "assistant", content: provider }, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5, cost: "0.01" } });
  });
  const send = () => h.request("/messages", "POST", { content: "An ordinary RP turn" });
  expect((await send()).status).toBe(200);
  expect(h.rows()).toContainEqual(expect.objectContaining({ generationId: "reply-1", provider: "Google", serviceTier: "default" }));
  refuses = true;
  expect((await send()).ok).toBe(false);
  expect(bodies).toHaveLength(2);
  refuses = false;
  await h.stores.providers.update(h.profile.id, { openRouterModelPreferences: { [model]: { routeTag: studio } } });
  expect((await send()).status).toBe(200);
  expect(h.rows()).toContainEqual(expect.objectContaining({ generationId: "reply-3", provider: "Google AI Studio", serviceTier: "default" }));
  await h.stores.providers.update(h.profile.id, { openRouterModelPreferences: { [model]: { routeTag: null } } });
  expect((await send()).status).toBe(200);
  for (const [i, tag] of [vertex, vertex, studio].entries()) {
    expect(bodies[i]).toMatchObject({ model, provider: { only: [tag], allow_fallbacks: false }, service_tier: "default" });
  }
  expect(bodies[3]).not.toHaveProperty("provider");
  expect(bodies[3]).not.toHaveProperty("service_tier");
});

test("a draft, an already cancelled native turn, and another provider record nothing", async () => {
  const h = await setup();
  let calls = 0;
  useTransport(() => { calls++; throw new Error("Aborted turn dispatched unexpectedly"); });
  await h.runtime.chatRuntime.assemblePromptPreview(brandId<ChatId>(h.chat.id), { model: FREE_MODEL });
  await expect(h.adapter.sendMessage(h.chat.id, { content: "Already stopped" }, AbortSignal.abort())).rejects.toThrow();
  expect(calls).toBe(0);
  expect(h.rows()).toEqual([]);

  const other = await setup({ endpoint: "https://other.invalid/v1" });
  const otherCalls: string[] = [];
  globalThis.fetch = testFetch((input) => {
    const url = input.toString();
    otherCalls.push(url);
    expect(url).toBe("https://other.invalid/v1/chat/completions");
    calls++;
    return jsonReply(FREE_MODEL, "unrelated-generation", "12.34");
  });
  expect((await other.request("/messages", "POST", { content: "Unrelated turn" })).status).toBe(200);
  expect(otherCalls).toEqual(["https://other.invalid/v1/chat/completions"]);
  expect(other.rows()).toEqual([]);
  expect(h.notifications).toEqual([]);
  expect(other.notifications).toEqual([]);
});
