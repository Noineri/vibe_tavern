import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore, characters, chats, chatBranches } from "@vibe-tavern/db";
import { chatOpenRouterQuotaRecordSchema } from "@vibe-tavern/api-contracts";
import { Hono } from "hono";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { createChatQuotaRoutes } from "../src/domain/chat/chat-events-feature.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { nonstreamingProviderExecute } from "../src/infrastructure/ai/nonstreaming-provider-executor.js";
import { prepareOpenRouterRpFetch } from "../src/infrastructure/ai/openrouter-rp-routing.js";
import { serializeOpenRouterWarmRequest } from "../src/infrastructure/ai/openrouter-warm-request.js";
import type { OpenRouterPinWire } from "../src/domain/providers/provider-transport.js";
import type { OpenRouterForegroundCandidate } from "../src/infrastructure/ai/provider-execution-types.js";
import { observeOpenRouterResponse } from "../src/infrastructure/ai/openrouter-observation.js";
import { testFetch } from "./test-fetch-seam.js";
import { estimateOpenRouterCache, type OpenRouterCacheFact } from "../src/domain/chat/openrouter-cache-state.js";
import { prepareManualDispatch } from "../src/domain/chat/openrouter-manual-dispatch.js";
import { prepareOpenRouterManualWarm } from "../src/domain/chat/openrouter-manual-warm-prepare.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";

test("cache estimate rejects legacy bindings and anchors proven writes to observed time", () => {
  const legacy: OpenRouterCacheFact = { requestId: "write", sentAt: new Date(0).toISOString(), branchId: "branch", providerProfileId: "profile", keyRevision: "key", cacheModel: "model", cachePolicy: "claude", cacheRequestTtl: "5m", cachePrefixIdentity: "prefix", cacheRouteTag: "route", cacheReadTokens: 0, cacheWriteTokens: 2048, cacheEventAt: null };
  expect(estimateOpenRouterCache([legacy], "branch", 0)).toBeNull();
  const proven = { ...legacy, cacheEventAt: 35_000 };
  expect(estimateOpenRouterCache([proven], "branch", 0)?.warmUntil).toBe(new Date(335_000).toISOString());
});

test("cache estimate follows sent order, identity and write-time TTL", () => {
  const base: OpenRouterCacheFact = { requestId: "write", sentAt: new Date(0).toISOString(), branchId: "branch", providerProfileId: "profile", keyRevision: "key", cacheModel: "model", cachePolicy: "claude", cacheRequestTtl: "5m", cachePrefixIdentity: "prefix", cacheRouteTag: "route", cacheReadTokens: 0, cacheWriteTokens: 2, cacheEventAt: 0 };
  const read: OpenRouterCacheFact = { ...base, requestId: "read", sentAt: new Date(240_000).toISOString(), cacheEventAt: 240_000, cacheRequestTtl: "1h", cacheReadTokens: 4, cacheWriteTokens: 0 };
  expect(estimateOpenRouterCache([], "branch", 0)).toBeNull();
  expect(estimateOpenRouterCache([read], "branch", 240_000)).toBeNull();
  // Finish order is reversed: the later-sent read settles before the earlier write.
  expect(estimateOpenRouterCache([read, base], "branch", 300_000)).toMatchObject({
    state: "warm", warmUntil: new Date(540_000).toISOString(), provenance: { requestId: "write", ttl: "5m" },
  });
  expect(estimateOpenRouterCache([base, { ...read, cachePrefixIdentity: "other" }], "branch", 300_000)?.warmUntil).toBe(new Date(300_000).toISOString());
  expect(estimateOpenRouterCache([base, { ...read, cacheReadTokens: 0 }], "branch", 300_000)?.state).toBe("expired");
  expect(estimateOpenRouterCache([{ ...base, cacheEventAt: 35_000 }, { ...read, cacheEventAt: 10_000 }], "branch", 0)?.warmUntil).toBe(new Date(335_000).toISOString());
  expect(estimateOpenRouterCache([{ ...base, cacheWriteTokens: null, cacheReadTokens: null }], "branch", 0)).toBeNull();
  expect(estimateOpenRouterCache([base, { ...read, cacheWriteTokens: 1, cachePrefixIdentity: "longer" }], "branch", 300_000)).toMatchObject({
    warmUntil: new Date(3_840_000).toISOString(), provenance: { requestId: "read", ttl: "1h", prefixIdentity: "longer" },
  });
  expect(estimateOpenRouterCache([base, { ...read, sentAt: new Date(300_000).toISOString(), cacheEventAt: 300_000 }], "branch", 300_000)?.state).toBe("expired");
  const fixed = { ...base, cacheRequestTtl: "1h" as const };
  expect(estimateOpenRouterCache([fixed, read], "branch", 300_000)?.warmUntil).toBe(new Date(3_600_000).toISOString());
  const gemini = { ...base, cachePolicy: "gemini" as const };
  expect(estimateOpenRouterCache([gemini, { ...read, cachePolicy: "gemini" as const }], "branch", 300_000)?.warmUntil).toBe(new Date(300_000).toISOString());
  expect(estimateOpenRouterCache([{ ...gemini, cacheModel: "google/gemini-4-carbon", cacheRouteTag: "google-ai-studio/flex" }], "branch", 0)).toBeNull();
  for (const change of [{ cacheRouteTag: "different" }, { keyRevision: "other" }, { branchId: "other" }, { cacheModel: "other" }]) {
    const other = { ...read, ...change };
    expect(estimateOpenRouterCache([base, other], other.branchId ?? "", 240_000)).toBeNull();
  }
});

test("metering settles overlapping sends out of order and quota projects the write provenance", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-facts-"));
  const stores = await createStoreContainer(":memory:", root);
  const start = Date.now() - 10_000;
  const timestamp = new Date(start).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: "chat", characterId: "character", activeBranchId: "branch", title: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: "branch", chatId: "chat", label: "Branch", createdAt: timestamp }).run();
  const requests = new OpenRouterRequestStore(stores.db);
  const meter = new OpenRouterMetering(requests);
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture" });
  if (!profile.keyRevision) throw new Error("The fixture must have a stored key revision");
  const dispatch = { providerProfileId: profile.id, keyRevision: profile.keyRevision, chatId: "chat", branchId: "branch", purpose: "chat", freeAttempt: false, model: "model" };
  const finishWrite = meter.dispatch({ ...dispatch, sentAt: start });
  const finishRead = meter.dispatch({ ...dispatch, sentAt: start + 1_000 });
  const binding = { cachePolicy: "claude" as const, cacheRequestTtl: "5m" as const, cachePrefixIdentity: "prefix", cacheRouteTag: "route" };
  finishRead({ sentAt: start + 1_000, ...binding, cacheReadTokens: 10, cacheEventAt: start + 1_000 });
  expect(estimateOpenRouterCache(requests.listByChat("chat"), "branch", start + 2_000)).toBeNull();
  finishWrite({ sentAt: start, ...binding, cacheWriteTokens: 10, cacheEventAt: start });
  const app = new Hono().route("/", createChatQuotaRoutes({ chats: stores.chats, openRouterRequests: requests, providers: stores.providers }));
  const response = await app.request("/api/chats/chat/quota");
  expect(response.status).toBe(200);
  const quota = chatOpenRouterQuotaRecordSchema.parse(await response.json());
  expect(quota.cacheEstimate).toMatchObject({ state: "warm", warmUntil: new Date(start + 301_000).toISOString(), provenance: { providerProfileId: profile.id, model: "model", routeTag: "route", branchId: "branch", ttl: "5m" } });
  expect(quota.cacheEstimate?.provenance).not.toHaveProperty("keyRevision");
  expect(quota.cacheEstimate?.provenance).not.toHaveProperty("prefixIdentity");

  await stores.providers.update(profile.id, { apiKey: "fixture-rotated" });
  const afterRotation = chatOpenRouterQuotaRecordSchema.parse(await (await app.request("/api/chats/chat/quota")).json());
  expect(afterRotation.cacheEstimate).toBeUndefined();
  expect(afterRotation.totals).toEqual(quota.totals);
  expect(afterRotation.lastReply).toEqual(quota.lastReply);
});

test("observed response settles only proven cache events through quota", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-evidence-"));
  const stores = await createStoreContainer(":memory:", root);
  const start = Date.parse("2026-01-01T00:00:00Z");
  const timestamp = new Date(start).toISOString();
  stores.db.insert(characters).values({ id: "evidence-character", name: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: "evidence-chat", characterId: "evidence-character", activeBranchId: "evidence-branch", title: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: "evidence-branch", chatId: "evidence-chat", label: "Branch", createdAt: timestamp }).run();
  const model = "anthropic/test";
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: model, openRouterModelPreferences: { [model]: { routeTag: "anthropic", cache: { enabled: true, ttl: "5m" } } } });
  if (!profile.keyRevision) throw new Error("Missing credential revision");
  const previous = getOpenRouterEndpointsMirror();
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  const requests = new OpenRouterRequestStore(stores.db);
  const meter = new OpenRouterMetering(requests);
  let now = start;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  let provider: string | undefined = "Anthropic";
  let tier: string | undefined = "default";
  let ambiguous = false;
  let ambiguousTier: string | null = null;
  let streaming = true;
  let content = true;
  let contradictory = false;
  let calls = 0;
  try {
    const transport = testFetch((url) => {
      calls++;
      if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [
        { tag: "anthropic", provider_name: "Anthropic", service_tier: null, supports_implicit_caching: false, pricing: { input_cache_write: "0.01" } },
        { tag: "bedrock", provider_name: "Amazon Bedrock", service_tier: "flex", pricing: {} },
        ...(ambiguous ? [{ tag: "other", provider_name: "Anthropic", service_tier: ambiguousTier, pricing: {} }] : []),
      ] } });
      const usage = { prompt_tokens: 3000, prompt_tokens_details: { cache_write_tokens: 2048 }, cost: "0.02" };
      if (!streaming) return Response.json({ id: `g${calls}`, provider, service_tier: tier, choices: [{ message: { content: "hello" } }], usage });
      const encoder = new TextEncoder();
      let step = 0;
      return new Response(new ReadableStream<Uint8Array>({ pull(controller) {
        if (step === 0) { now = start + 10_000; controller.enqueue(encoder.encode(': heartbeat\n\ndata: {"choices":[{"delta":{"role":"assistant"}}]}\n\n')); }
        else if (step === 1) { now = start + 35_000; controller.enqueue(encoder.encode(content ? 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' : ': heartbeat\n\n')); }
        else if (step === 2) { now = start + 70_000; controller.enqueue(encoder.encode(`${contradictory ? 'data: {"provider":"Amazon Bedrock","service_tier":"default"}\n\n' : ''}data: ${JSON.stringify({ id: `g${calls}`, provider, service_tier: tier, usage })}\n\n`)); }
        else controller.close();
        step++;
      } }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
    });
    const run = async () => {
      now = start;
      const prepared = await prepareOpenRouterRpFetch({ profile, model, rpRouting: true, prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: {} },
        openRouterDispatch: ({ sentAt, freeAttempt }) => meter.dispatch({ sentAt, freeAttempt, providerProfileId: profile.id, keyRevision: profile.keyRevision!, chatId: "evidence-chat", branchId: "evidence-branch", purpose: "chat", model }) }, transport);
      await (await prepared.fetch!("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model, messages: [{ role: "system", content: "stable" }, { role: "user", content: "tail" }] }) })).text();
      return requests.listByChat("evidence-chat").at(-1)!;
    };
    const first = await run();
    expect(first).toMatchObject({ provider: "Anthropic", serviceTier: "default", endpointTag: null, cost: "0.02", cacheWriteTokens: 2048, cacheEventAt: start + 35_000 });
    expect(estimateOpenRouterCache([first], "evidence-branch", start)?.warmUntil).toBe(new Date(start + 335_000).toISOString());
    const beforeQuota = calls;
    const app = new Hono().route("/", createChatQuotaRoutes({ chats: stores.chats, openRouterRequests: requests, providers: stores.providers }));
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await app.request("/api/chats/evidence-chat/quota")).json());
    expect(quota.cacheEstimate?.warmUntil).toBe(new Date(start + 335_000).toISOString());
    expect(calls).toBe(beforeQuota);
    streaming = false;
    expect((await run()).cacheEventAt).toBe(start);
    streaming = true; content = false;
    expect((await run()).cacheEventAt).toBe(start);
    content = true; contradictory = true;
    expect((await run()).cacheEventAt).toBeNull();
    contradictory = false; provider = "Amazon Bedrock"; tier = "flex";
    const mismatch = await run();
    expect(mismatch).toMatchObject({ provider, serviceTier: tier, endpointTag: null, pinMismatch: true, cost: "0.02", cacheEventAt: null });
    expect(estimateOpenRouterCache([mismatch], "evidence-branch", start)).toBeNull();
    provider = undefined; tier = "default";
    expect((await run()).cacheEventAt).toBeNull();
    provider = "Anthropic"; tier = undefined;
    expect((await run()).cacheEventAt).toBeNull();
    tier = "default"; ambiguous = true;
    expect((await run()).cacheEventAt).toBeNull();
    ambiguousTier = "fast";
    expect((await run()).cacheEventAt).toBeNull();
  } finally { clock.mockRestore(); setOpenRouterEndpointsMirror(previous); }
});

async function observeTimedCacheFrames(frames: Array<{ at: number; data?: object; raw?: string }>) {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-frames-"));
  const stores = await createStoreContainer(":memory:", root);
  const start = Date.parse("2026-01-01T00:00:00Z");
  const timestamp = new Date(start).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: "chat", characterId: "character", activeBranchId: "branch", title: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: "branch", chatId: "chat", label: "Branch", createdAt: timestamp }).run();
  const requests = new OpenRouterRequestStore(stores.db);
  const meter = new OpenRouterMetering(requests);
  const settle = meter.dispatch({ sentAt: start, providerProfileId: "profile", keyRevision: "key", chatId: "chat", branchId: "branch", purpose: "chat", freeAttempt: false, model: "model" });
  let now = start;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const observations: import("../src/infrastructure/ai/provider-execution-types.js").OpenRouterObservation[] = [];
  try {
    let index = 0;
    const encoder = new TextEncoder();
    const source = new ReadableStream<Uint8Array>({ pull(controller) {
      const frame = frames[index++];
      if (!frame) return controller.close();
      now = start + frame.at;
      controller.enqueue(encoder.encode(frame.raw ?? `data: ${JSON.stringify(frame.data)}\n\n`));
    } }, { highWaterMark: 0 });
    const response = observeOpenRouterResponse(new Response(source, { headers: { "content-type": "text/event-stream" } }), observations, start,
      { providerName: "Anthropic", tier: "default", knownProviderNames: ["Anthropic"], providerTierUnambiguous: true }, { settle },
      { cachePolicy: "claude", cacheRequestTtl: "5m", cachePrefixIdentity: "prefix", cacheRouteTag: "anthropic" });
    const raw = await response.text();
    const row = requests.listByChat("chat")[0]!;
    return { start, row, raw, observations, estimate: estimateOpenRouterCache([row], "branch", start) };
  } finally { clock.mockRestore(); }
}

const cacheUsage = { prompt_tokens: 3000, prompt_tokens_details: { cache_write_tokens: 2048 }, cost: "0.02" };

test("whitespace stream frames do not establish the write anchor", async () => {
  const result = await observeTimedCacheFrames([
    { at: 10_000, data: { id: "g1", choices: [{ delta: { content: " \n " } }] } },
    { at: 35_000, data: { id: "g1", choices: [{ delta: { content: "Hello" } }] } },
    { at: 70_000, data: { id: "g1", provider: "Anthropic", service_tier: "default", usage: cacheUsage } },
  ]);
  expect(result.row).toMatchObject({ generationId: "g1", firstResponseAt: result.start + 10_000, cacheEventAt: result.start + 35_000, cost: "0.02", cacheWriteTokens: 2048 });
  expect(result.estimate?.warmUntil).toBe(new Date(result.start + 335_000).toISOString());
});

test("foreign generation route evidence cannot authorize the settled generation", async () => {
  const result = await observeTimedCacheFrames([
    { at: 35_000, data: { id: "g1", choices: [{ delta: { content: "Hello" } }] } },
    { at: 60_000, data: { id: "g2", provider: "Anthropic", service_tier: "default" } },
    { at: 70_000, data: { id: "g1", usage: cacheUsage } },
  ]);
  expect(result.row).toMatchObject({ generationId: "g1", provider: null, serviceTier: null, endpointTag: null, cost: "0.02", cacheWriteTokens: 2048, cacheEventAt: null });
  expect(result.estimate).toBeNull();
  expect(result.raw).toContain('"id":"g2"');
});

test("unidentifiable long content falls back and id-less continuation retains matching evidence", async () => {
  const continuation = await observeTimedCacheFrames([
    { at: 10_000, data: { id: "g1", choices: [{ delta: { content: " ".repeat(5000) } }] } },
    { at: 35_000, data: { choices: [{ delta: { content: "Hello" } }] } },
    { at: 70_000, data: { id: "g1", provider: "Anthropic", service_tier: "default", usage: cacheUsage } },
  ]);
  expect(continuation.row).toMatchObject({ generationId: "g1", cacheEventAt: continuation.start, cost: "0.02", cacheWriteTokens: 2048 });
  expect(continuation.estimate?.warmUntil).toBe(new Date(continuation.start + 300_000).toISOString());
  const ordinary = await observeTimedCacheFrames([
    { at: 10_000, data: { id: "g1", choices: [{ delta: { content: " " } }] } },
    { at: 35_000, data: { choices: [{ delta: { content: "Hello" } }] } },
    { at: 70_000, data: { id: "g1", provider: "Anthropic", service_tier: "default", usage: cacheUsage } },
  ]);
  expect(ordinary.row.cacheEventAt).toBe(ordinary.start + 35_000);
  const split = await observeTimedCacheFrames([
    { at: 10_000, raw: 'data: {"id":"g1","choices":[{"delta":{"content":" \\u0020' },
    { at: 35_000, raw: 'Hello"}}]}\n\n' },
    { at: 70_000, data: { id: "g1", provider: "Anthropic", service_tier: "default", usage: cacheUsage } },
  ]);
  expect(split.row).toMatchObject({ firstResponseAt: split.start + 10_000, cacheEventAt: split.start + 35_000 });
});

const originalFetch = globalThis.fetch;
const originalMirror = getOpenRouterEndpointsMirror();
beforeEach(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });
afterAll(() => { globalThis.fetch = originalFetch; setOpenRouterEndpointsMirror(originalMirror); });

test.each([
  { model: "anthropic/test", tag: "anthropic", ttl: "5m", enabled: true, expected: "request" },
  { model: "anthropic/test", tag: "anthropic", ttl: "1h", enabled: true, expected: "request" },
  { model: "anthropic/test", tag: "anthropic", ttl: "5m", enabled: false, expected: "none" },
  { model: "google/gemini-3-test", tag: "google-ai-studio", ttl: "5m", enabled: true, expected: "block" },
  { model: "google/gemini-3-test", tag: "google-ai-studio", ttl: "1h", enabled: true, expected: "none" },
  { model: "google/gemini-4-neon", tag: "google-ai-studio", ttl: "5m", enabled: true, expected: "none" },
] as const)("fresh manual and foreground cache markers match for $model $ttl enabled=$enabled", async ({ model, tag, ttl, enabled, expected }) => {
  const root = await mkdtemp(join(tmpdir(), "vt-manual-marker-parity-"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const created = await runtime.character.createFromScratch({ name: "Fixture", description: "Fixture", firstMessage: "Hello" });
  const chatId = created.activeChatId;
  const chat = await stores.chats.getById(chatId);
  if (!chat?.activeBranchId) throw new Error("Missing fixture branch");
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1",
    apiKey: "fixture", defaultModel: model, openRouterModelPreferences: { [model]: { routeTag: tag, cache: { enabled, ttl } } } });
  await runtime.chatRuntime.prepareLiveTurn(chatId, "Question", model);
  const answer = await runtime.chatRuntime.appendAssistantReply(chatId, "Selected answer", 1);
  const mirror = new OpenRouterEndpointsMirror(root);
  setOpenRouterEndpointsMirror(mirror);
  const payload = { data: { id: model, endpoints: [{ tag, provider_name: "Fixture", service_tier: null, supports_implicit_caching: false,
    supported_parameters: ["max_tokens"], pricing: { prompt: "0.000002", completion: "0.00001", input_cache_write: "0.000001", input_cache_write_1h: "0.000002" } }] } };
  const refresh = await mirror.refresh(model, async () => payload);
  const endpoint = refresh.snapshot?.catalog.endpoints[0];
  if (!endpoint || !refresh.snapshot) throw new Error("Missing endpoint");
  const now = Date.now();
  const route = { refresh, pricesFreshSince: Date.parse(refresh.snapshot.lastSuccessAt) };
  const manual = await prepareManualDispatch({ chatId, branchId: chat.activeBranchId, message: { id: answer.messageId, role: "assistant" }, profile,
    chatRuntime: runtime.chatRuntime, route, now, revalidate: async () => ({ now }) });
  // ORR-108: the answer can now be a named refusal; this fixture's plain request is always admitted.
  if (!manual || !("candidate" in manual)) throw new Error("Expected manual admission");
  // This fixture's profile is pinned, so the admitted decision carries the pin's wire (ORR-109's
  // null wire is the Auto arm this fixture does not ride).
  const wire = manual.decision.wire;
  if (!wire) throw new Error("Expected the pinned manual wire");
  const unmarked = await prepareOpenRouterManualWarm({ chatId, message: { id: answer.messageId, role: "assistant" },
    route: { kind: "pin", wire, endpoint },
    profile: { ...profile, openRouterModelPreferences: { [model]: { routeTag: tag, cache: { enabled: false, ttl } } } }, chatRuntime: runtime.chatRuntime });
  if (!unmarked || !("messagesBytes" in unmarked)) throw new Error("Expected unmarked preparation");
  let foreground: Record<string, unknown> | undefined;
  const transport = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json(payload);
    foreground = JSON.parse(String(init?.body));
    return Response.json({ id: "fixture", choices: [], usage: {} });
  });
  const wrapped = await prepareOpenRouterRpFetch({ profile, model, rpRouting: true,
    prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: {} } }, transport);
  if (!wrapped.fetch) throw new Error("Missing foreground transport");
  await (await wrapped.fetch("https://openrouter.ai/api/v1/chat/completions", { method: "POST",
    body: serializeOpenRouterWarmRequest(unmarked, manual.decision.wire) })).text();
  const prepared = JSON.parse(serializeOpenRouterWarmRequest(manual.candidate, manual.decision.wire));
  expect(prepared).toEqual(foreground);
  expect(JSON.stringify(prepared)).not.toContain("Selected answer");
  if (expected === "request") expect(prepared.cache_control).toEqual(ttl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" });
  else expect(prepared.cache_control).toBeUndefined();
  if (expected === "block") expect(JSON.stringify(prepared.messages)).toContain('"cache_control":{"type":"ephemeral"}');
  if (expected === "none") expect(JSON.stringify(prepared)).not.toContain("cache_control");
});

test("Claude caches the growing prefix at request level and records its binding", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-wire-"));
  const stores = await createStoreContainer(":memory:", root);
  const model = "anthropic/test";
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: { routeTag: "anthropic", cache: { enabled: true, ttl: "1h" } } } });
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  let body: Record<string, unknown> | undefined;
  let bodyBytes = "";
  let implicit = false;
  globalThis.fetch = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [{ tag: "anthropic", provider_name: "Anthropic", service_tier: null, supports_implicit_caching: implicit, pricing: { input_cache_write_1h: "0.01" } }] } });
    bodyBytes = String(init?.body);
    body = JSON.parse(bodyBytes);
    return Response.json({ id: "generation", object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: "Reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } });
  });
  const result = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages: [{ role: "system", content: "Stable" }, { role: "user", content: "Volatile" }] } } });
  expect(body?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
  expect(body?.messages).toEqual([{ role: "system", content: "Stable" }, { role: "user", content: "Volatile" }]);
  expect(result.openRouterObservations?.[0]).toMatchObject({ cacheRequestTtl: "1h", cachePolicy: "claude" });
  const firstHash = result.openRouterObservations?.[0]?.cachePrefixIdentity;
  expect(firstHash).toHaveLength(64);
  const prompt = { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages: [{ role: "system", content: "Stable" }, { role: "user", content: "Another tail" }] } };
  const second = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt });
  expect(second.openRouterObservations?.[0]?.cachePrefixIdentity).toBe(firstHash);
  const fiveMinute = { ...profile, openRouterModelPreferences: { [model]: { routeTag: "anthropic", cache: { enabled: true, ttl: "5m" as const } } } };
  const fiveMinuteResult = await nonstreamingProviderExecute({ profile: fiveMinute, model, rpRouting: true, prompt });
  expect(fiveMinuteResult.openRouterObservations?.[0]?.cachePrefixIdentity).toBe(firstHash);
  expect(body?.cache_control).toEqual({ type: "ephemeral" });
  const disabled = { ...profile, openRouterModelPreferences: { [model]: { routeTag: "anthropic", cache: { enabled: false, ttl: "1h" as const } } } };
  await nonstreamingProviderExecute({ profile: disabled, model, rpRouting: true, prompt });
  expect(body?.messages).toEqual(prompt.finalPayload.messages);
  const unmarkedBytes = bodyBytes;
  implicit = true;
  await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt });
  expect(bodyBytes).toBe(unmarkedBytes);
});


test("Gemini marks history immediately before the final user, excluding prefill and continuation", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-gemini-"));
  const stores = await createStoreContainer(":memory:", root);
  const model = "google/test";
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: { routeTag: "google-ai-studio", cache: { enabled: true, ttl: "5m" } } } });
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  let body: Record<string, unknown> | undefined;
  globalThis.fetch = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [{ tag: "google-ai-studio", provider_name: "Google", service_tier: null, supports_implicit_caching: false, pricing: { input_cache_write: "0.01" } }] } });
    body = JSON.parse(String(init?.body));
    return Response.json({ id: "generation", object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: "Reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } });
  });
  const messages = [{ role: "system", content: "Stable" }, { role: "user", content: "Earlier" }, { role: "assistant", content: "History" }, { role: "user", content: "Continue" }, { role: "assistant", content: "Prefill" }];
  const prompt = { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: { messages } };
  const result = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt });
  expect(body?.cache_control).toBeUndefined();
  expect(body?.messages).toEqual([messages[0], messages[1], { role: "assistant", content: [{ type: "text", text: "History", cache_control: { type: "ephemeral" } }] }, messages[3], messages[4]]);
  const hash = result.openRouterObservations?.[0]?.cachePrefixIdentity;
  expect(hash).toHaveLength(64);
  const changedTail = { ...prompt, finalPayload: { messages: [...messages.slice(0, 3), { role: "user", content: "Different continuation" }, messages[4]!] } };
  const samePrefix = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt: changedTail });
  expect(samePrefix.openRouterObservations?.[0]?.cachePrefixIdentity).toBe(hash);
  const changedHistory = { ...prompt, finalPayload: { messages: [messages[0]!, messages[1]!, { role: "assistant", content: "Changed history" }, ...messages.slice(3)] } };
  const differentPrefix = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt: changedHistory });
  expect(differentPrefix.openRouterObservations?.[0]?.cachePrefixIdentity).not.toBe(hash);
  const firstUser = { ...prompt, finalPayload: { messages: [{ role: "user", content: "First" }] } };
  const noBoundary = await nonstreamingProviderExecute({ profile, model, rpRouting: true, prompt: firstUser });
  expect(body?.messages).toEqual(firstUser.finalPayload.messages);
  expect(noBoundary.openRouterObservations?.[0]?.cachePrefixIdentity).toBeUndefined();
});

test("Gemini block-array boundary: text tail is marked, non-text tail fails closed", async () => {
  // Owner ruling 2026-12-09: the OpenRouter cache doc shows cache_control only on text
  // blocks, so a boundary whose last content block is NOT text is unmarkable — no marker,
  // byte-identical request, no cache binding (a marker on a media part risks a silent
  // cache miss or an upstream 4xx). The block-array boundary itself is the pre-existing
  // wire shape (user attachments go multimodal, tool-call histories end in a text part),
  // driven here at the rp-routing seam that owns the marking.
  const root = await mkdtemp(join(tmpdir(), "vt-cache-gemini-blocks-"));
  const stores = await createStoreContainer(":memory:", root);
  const model = "google/test";
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: { routeTag: "google-ai-studio", cache: { enabled: true, ttl: "5m" } } } });
  const mirror = new OpenRouterEndpointsMirror(root);
  await mirror.refresh(model, async () => ({ data: { id: model, endpoints: [{ tag: "google-ai-studio", provider_name: "Google", service_tier: null, supports_implicit_caching: false, pricing: { input_cache_write: "0.01" } }] } }));
  setOpenRouterEndpointsMirror(mirror);
  let body: Record<string, unknown> | undefined;
  let bodyBytes = "";
  const transport = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [{ tag: "google-ai-studio", provider_name: "Google", service_tier: null, supports_implicit_caching: false, pricing: { input_cache_write: "0.01" } }] } });
    bodyBytes = String(init?.body);
    body = JSON.parse(bodyBytes);
    return Response.json({ id: "generation", object: "chat.completion", created: 0, model, choices: [{ index: 0, message: { role: "assistant", content: "Reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } });
  });
  const { fetch: rpFetch } = await prepareOpenRouterRpFetch({ profile, model, rpRouting: true, prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: {} } }, transport);
  expect(rpFetch).toBeDefined();
  const send = (messages: unknown[]) => rpFetch!("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model, messages }) });
  // (a) pre-existing block array ending in text: the marker lands on the last text block only.
  const textBlocks = [{ role: "system", content: "Stable" }, { role: "user", content: "Earlier" }, { role: "assistant", content: [{ type: "text", text: "Part one" }, { type: "text", text: "Part two" }] }, { role: "user", content: "Continue" }];
  await send(textBlocks);
  expect(body?.cache_control).toBeUndefined();
  expect(body?.messages).toEqual([textBlocks[0], textBlocks[1], { role: "assistant", content: [{ type: "text", text: "Part one" }, { type: "text", text: "Part two", cache_control: { type: "ephemeral" } }] }, textBlocks[3]]);
  // (b) block array ending in a non-text block (media): fail closed — no marker anywhere,
  // byte-identical messages, no cache binding on the observation.
  const mediaBlocks = [{ role: "system", content: "Stable" }, { role: "user", content: "Earlier" }, { role: "user", content: [{ type: "text", text: "Look at this" }, { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] }, { role: "user", content: "Continue" }];
  await send(mediaBlocks);
  expect(body?.messages).toEqual(mediaBlocks);
  expect(JSON.stringify(body)).not.toContain("cache_control");
  expect(bodyBytes).toBe(JSON.stringify({ model, messages: mediaBlocks, provider: { only: ["google-ai-studio"], allow_fallbacks: false }, service_tier: "default" }));
});

test("Carbon Flex ignores a saved explicit marker while preserving reported usage", async () => {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-carbon-"));
  const stores = await createStoreContainer(":memory:", root);
  const model = "google/gemini-4-carbon";
  const tag = "google-ai-studio/flex";
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: { routeTag: tag, cache: { enabled: true, ttl: "5m" } } } });
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  const messages = [{ role: "system", content: "Stable" }, { role: "user", content: "Next" }];
  let wire: unknown;
  const transport = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [{ tag, provider_name: "Google AI Studio", service_tier: "flex", supports_implicit_caching: false, pricing: { prompt: "0.000002", input_cache_read: "0.0000001", input_cache_write: "0.000001" } }] } });
    wire = JSON.parse(String(init?.body));
    return Response.json({ id: "generation", provider: "Google AI Studio", service_tier: "flex", usage: { prompt_tokens: 5000, prompt_tokens_details: { cached_tokens: 4500 }, cost: "0.001" } });
  });
  const prepared = await prepareOpenRouterRpFetch({ profile, model, rpRouting: true, prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: {} } }, transport);
  await (await prepared.fetch!("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify({ model, messages }) })).text();
  expect(wire).toEqual({ model, messages, provider: { only: [tag], allow_fallbacks: false }, service_tier: "flex" });
  expect(prepared.observations?.[0]).toMatchObject({ cacheReadTokens: 4500, cost: "0.001" });
  expect(prepared.observations?.[0]?.cachePolicy).toBeUndefined();
});

test.each([true, false])("prepares the same Carbon Flex text and thinking without changing foreground wire (auto %s)", async (warmingEnabled) => {
  const root = await mkdtemp(join(tmpdir(), "vt-replay-wire-"));
  const stores = await createStoreContainer(":memory:", root);
  const model = "google/gemini-4-carbon";
  const tag = "google-ai-studio/flex";
  const options = { routeTag: tag, warmingEnabled, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null } };
  const profile = await stores.providers.create({ name: "Replay", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1", apiKey: "fixture", defaultModel: model, openRouterModelPreferences: { [model]: options } });
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  const messages = [{ role: "system", content: "Resolved lore\nsecond line" }, { content: "A depth injection", role: "assistant" }, { role: "user", content: "Next" }];
  const body = { model, messages, reasoning: { effort: "low" }, max_tokens: 400, max_completion_tokens: 400, stream: true, stream_options: { include_usage: true } };
  const pin: OpenRouterPinWire = { model, provider: { only: [tag], allow_fallbacks: false }, service_tier: "flex" };
  const sent: string[] = [];
  const captured: (OpenRouterForegroundCandidate | undefined)[] = [];
  const transport = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [{ tag, provider_name: "Google AI Studio", service_tier: "flex", supports_implicit_caching: false, supported_parameters: ["max_tokens"], pricing: { prompt: "0.000002", input_cache_read: "0.0000001" } }] } });
    sent.push(String(init?.body));
    return Response.json({ id: "generation", provider: "Google AI Studio", service_tier: "flex", usage: { prompt_tokens: 5000, cost: "0.001" } });
  });
  const prompt = { layers: [], tokenAccounting: {}, activatedLoreEntries: ["lore"], scriptInjections: [], retrievedMemories: [], finalPayload: {} };
  const { fetch: prepared } = await prepareOpenRouterRpFetch({ profile, model, rpRouting: true, prompt, openRouterDispatch: ({ warmCandidate }) => {
    captured.push(warmCandidate);
    return () => undefined;
  } }, transport);
  const send = async (value: object) => (await prepared!("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify(value) })).text();
  await send(body);
  // Rewritten with the retired capture feed (owner ruling 2026-12-18): a warming-enabled
  // non-sliding foreground still carries its prepared replay; a warming-disabled one now
  // prepares nothing at all — the manual echo candidate it used to carry fed only the
  // retired capture buffer.
  if (!warmingEnabled) {
    expect(captured[0]).toBeUndefined();
  } else {
    expect(captured[0]).toMatchObject({ replayIdentity: expect.any(String), messagesBytes: JSON.stringify(messages), settings: { reasoning: body.reasoning }, providerProfileId: profile.id, keyRevision: profile.keyRevision, model, routeTag: tag, serviceTier: "flex" });
    const candidate = captured[0];
    if (!candidate || !("replayIdentity" in candidate)) throw new Error("Missing replay capture");
    const replay = serializeOpenRouterWarmRequest(candidate, pin);
    expect(JSON.parse(replay)).toEqual({ ...pin, reasoning: body.reasoning, max_tokens: 1, stream: false, messages });
    expect(replay.endsWith(`,"messages":${JSON.stringify(messages)}}`)).toBe(true);
  }
  expect(sent).toEqual([JSON.stringify({ ...body, ...pin })]);
  await send({ ...body, tools: [{ type: "function" }] });
  await send({ ...body, plugins: [{ id: "web" }] });
  await send({ ...body, messages: [{ role: "user", content: [{ type: "image_url" }] }] });
  // ORR-107 (owner ruling 2026-12-23: the warm is the request the generation sends): the tool
  // fields ride the warm under the serializer's byte-stability proof
  // (openrouter-manual-warm-attachments.test.ts), so a tools field now carries its prepared
  // replay; an unknown request field and an unknown content-part shape still refuse it. With
  // warming off the feed prepares nothing at all, as above.
  expect(captured.slice(1)).toEqual(warmingEnabled
    ? [expect.objectContaining({ replayIdentity: expect.any(String), settings: expect.objectContaining({ tools: [{ type: "function" }] }) }), undefined, undefined]
    : [undefined, undefined, undefined]);
  expect(sent).toHaveLength(4);
  const auto = { ...profile, openRouterModelPreferences: { [model]: { ...options, routeTag: null } } };
  const dispatch = () => { captured.push(undefined); return () => undefined; };
  const captureAuto = ({ warmCandidate }: { warmCandidate?: OpenRouterForegroundCandidate }) => {
    expect(warmCandidate).toBeUndefined();
    return dispatch();
  };
  for (const [route, rpRouting] of [[auto, true], [profile, false]] as const) {
    const result = await prepareOpenRouterRpFetch({ profile: route, model, rpRouting, prompt, openRouterDispatch: captureAuto }, transport);
    await (await result.fetch!("https://openrouter.ai/api/v1/chat/completions", { method: "POST", body: JSON.stringify(body) })).text();
    expect(sent.at(-1)).toBe(JSON.stringify(body));
  }
  expect(captured).toHaveLength(5);
});
