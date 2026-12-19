import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore, characters, chats, chatBranches } from "@vibe-tavern/db";
import { chatOpenRouterQuotaRecordSchema, type ChatOpenRouterManualWarmIntent } from "@vibe-tavern/api-contracts";
import { OPENROUTER_KEY_LIMIT_STATE, PROVIDER_QUOTA_KIND, EventBus, type AgentRunOwner, type OpenRouterModelPreference } from "@vibe-tavern/domain";
import { AgentRunRegistry } from "../src/domain/agent/agent-run-registry.js";
import { createChatQuotaRoutes } from "../src/domain/chat/chat-events-feature.js";
import { createOpenRouterCacheWarmService } from "../src/domain/chat/openrouter-cache-warm-factory.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { manualReplayIntent, OpenRouterManualCaptures } from "../src/domain/chat/openrouter-manual-replay.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { prepareOpenRouterRpFetch } from "../src/infrastructure/ai/openrouter-rp-routing.js";
import { testFetch } from "./test-fetch-seam.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { DomainError } from "../src/shared/errors.js";
import { OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS } from "../src/server/server-runtime.js";

guardModelDiscovery("openrouter.ai");

const previous = getOpenRouterEndpointsMirror();
beforeEach(() => setOpenRouterEndpointsMirror(previous));
afterAll(() => setOpenRouterEndpointsMirror(previous));

const api = "https://openrouter.ai/api/v1";
const chatId = "chat";
const branchId = "branch";
const origin = Date.parse("2040-01-01T00:00:00Z");
const messages = [{ role: "system", content: "Personality and resolved lore\nsecond line" }, { role: "user", content: "Now what?" }];
const reasoning = { effort: "low" };
const routes = [
  { model: "google/gemini-4-carbon", tag: "google-ai-studio/flex", provider: "Google AI Studio", tier: "flex", prompt: "0.000002", completion: "0.00001", read: "0.0000001", write: "0.0000001875" },
  { model: "google/gemini-4-carbon", tag: "google-vertex/global", provider: "Google", tier: "default", prompt: "0.000004", completion: "0.00002", read: "0.0000002", write: "0.000000375" },
  { model: "openai/gpt-5.6", tag: "openai", provider: "OpenAI", tier: "default", prompt: "0.000005", completion: "0.00003", read: "0.0000005", write: "0.00000625" },
] as const;
const neon = { ...routes[0], model: "google/gemini-4-neon" } as const;

class ReplayClock {
  private at = 0;
  private jobs = new Map<number, { at: number; run: () => void | Promise<void> }>();
  private ticket = 0;
  now = () => origin + this.at;
  schedule = (at: number, run: () => void | Promise<void>) => {
    const id = this.ticket++;
    this.jobs.set(id, { at, run });
    return () => { this.jobs.delete(id); };
  };
  jump(at: number) {
    this.at = at;
    const jobs: Promise<void>[] = [];
    for (const [id, job] of this.jobs) if (job.at <= this.now() && this.jobs.delete(id)) jobs.push(Promise.resolve(job.run()));
    return Promise.all(jobs);
  }
}

async function setup(route: typeof routes[number] | typeof neon = routes[0], options: Partial<OpenRouterModelPreference> = {}, freshManual = false) {
  const { model, tag, provider, tier } = route;
  const root = await mkdtemp(join(tmpdir(), "vt-replay-service-"));
  const stores = await createStoreContainer(":memory:", root);
  if (freshManual) await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const timestamp = new Date(origin).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: chatId, characterId: "character", activeBranchId: branchId, title: "Replay", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: branchId, chatId, label: "Branch", createdAt: timestamp }).run();
  const create = { routeTag: tag, warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null }, ...options };
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: api, apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: create } });
  if (freshManual) await stores.providers.saveCachedModels(profile.id, [{ modelSlug: model, modelName: "Fixture", capabilities: { vision: false } }]);
  const keyRevision = profile.keyRevision;
  if (!keyRevision) throw new Error("Missing fixture credential revision");
  let settings = create;
  const edit = async (patch: Partial<OpenRouterModelPreference>) => {
    settings = { ...settings, ...patch };
    return stores.providers.update(profile.id, { openRouterModelPreferences: { [model]: settings } });
  };
  const clock = new ReplayClock();
  const mirror = new OpenRouterEndpointsMirror(root, () => new Date(clock.now()));
  setOpenRouterEndpointsMirror(mirror);
  const events = new EventBus();
  const meter = new OpenRouterMetering(new OpenRouterRequestStore(stores.db), events);
  const registry = new AgentRunRegistry<AgentRunOwner>({ nowMs: clock.now });
  const warms: { body: unknown; bytes: string; signal?: AbortSignal | null; at: number }[] = [];
  function reply(id: string, cached = 4500, cost = "0.0009", output = 5) {
    return Response.json({ id, provider, service_tier: tier, choices: [{ finish_reason: "length", message: { role: "assistant", content: "Reply" } }],
      usage: { prompt_tokens: 5000, completion_tokens: output, completion_tokens_details: { reasoning_tokens: output }, prompt_tokens_details: { cached_tokens: cached }, cost } });
  }
  let onWarm = (): Response | Promise<Response> => reply(`warm-${warms.length}`);
  let foregroundCount = 0;
  // Every keyless catalogue lookup through the transport, with its clock offset and Authorization header.
  const lookups: { at: number; authorization: string | null }[] = [];
  let lookupFailure = false;
  let cataloguePricing: Record<string, string> | undefined;
  const transport = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) {
      lookups.push({ at: clock.now() - origin, authorization: new Headers(init?.headers).get("authorization") });
      if (lookupFailure) return new Response(null, { status: 503 });
      return Response.json({ data: { id: model, endpoints: [{ tag, provider_name: provider,
        service_tier: tier === "default" ? null : tier, supports_implicit_caching: false, supported_parameters: ["max_tokens", "reasoning"],
        pricing: cataloguePricing ?? { prompt: route.prompt, completion: route.completion, internal_reasoning: route.completion, input_cache_read: route.read, input_cache_write: route.write } }] } });
    }
    expect(url).toBe(`${api}/chat/completions`);
    expect(init?.method).toBe("POST");
    const bytes = String(init?.body);
    const body = JSON.parse(bytes);
    if (body.max_tokens !== 1) return reply(`foreground-${++foregroundCount}`, 0, "0.01");
    warms.push({ body, bytes, signal: init?.signal, at: clock.now() - origin });
    return onWarm();
  });
  const runtime = freshManual ? new SessionRuntime(stores, { getActiveProviderProfile: async () => null }) : undefined;
  const service = createOpenRouterCacheWarmService(meter, mirror, stores, () => stores.providers.getById(profile.id), { clock,
    resolveFetch: async () => transport, chatRuntime: runtime?.chatRuntime, manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS });
  service.bindForegroundRuns(registry);
  const lease = (id = "tab", visible = true) => service.setVisible(chatId, branchId, id, visible);
  const foreground = (run: () => void | Promise<void>) => registry.start(`chat:${chatId}`, { kind: "chat", chatId, mode: "rp" }, async function* () {
    await service.waitForWarm(chatId);
    await service.prepareForegroundAuthority(chatId, branchId);
    await run();
  }, { kind: "rp", title: "Fixture" }).done;
  const send = async (finishAt = 0) => foreground(async () => {
    const current = await stores.providers.getById(profile.id);
    if (!current) throw new Error("Missing profile");
    const prepared = await prepareOpenRouterRpFetch({ profile: current, model, rpRouting: true,
      prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: ["lore"], scriptInjections: [], retrievedMemories: [], finalPayload: {} },
      openRouterDispatch: (attempt) => meter.dispatch({ ...attempt, chatId, branchId, providerProfileId: profile.id, keyRevision, model, purpose: "chat" }),
    }, transport);
    await (await prepared.fetch!(`${api}/chat/completions`, { method: "POST", body: JSON.stringify({ model, messages, reasoning, max_tokens: 80 }) })).text();
    if (finishAt) await clock.jump(finishAt);
  });
  const visibleThrough = async (from: number, to: number) => {
    for (let at = from + 20_000; at < to; at += 20_000) { await clock.jump(at); lease(); }
    await clock.jump(to);
    lease();
  };
  const intentFor = async (id: string, branch: string) => {
    const capture = await service.getManualReplay(id, branch);
    if (!capture) throw new Error(`Missing local manual replay capture for ${id}`);
    return "intent" in capture ? capture.intent : manualReplayIntent(capture);
  };
  const manualIntent = async () => intentFor(chatId, branchId);
  const app = createChatQuotaRoutes({ chats: stores.chats, providers: stores.providers,
    openRouterRequests: new OpenRouterRequestStore(stores.db), warm: service });
  app.onError((error, c) => error instanceof DomainError && error.kind === "Conflict" ? c.json({ error: error.message }, 409) : c.json({ error: error.message }, 500));
  return { clock, lease, send, service, edit, profile, warms, visibleThrough, foreground, reply, manualIntent, intentFor, events, stores,
    lookups, failLookups: (value: boolean) => { lookupFailure = value; },
    setCataloguePricing: (pricing: Record<string, string> | undefined) => { cataloguePricing = pricing; },
    seedKeyLimit: async (remainingUsd: string, observedAt = new Date(clock.now()).toISOString()) => {
      const revision = profile.keyRevision;
      if (!revision) throw new Error("Missing fixture credential revision");
      await stores.quota.upsertSnapshot(profile.id, {
        snapshot: {
          kind: PROVIDER_QUOTA_KIND.windowed,
          providerProfileId: profile.id,
          capabilityId: "openrouter",
          capabilityVersion: 2,
          observedAt,
          windows: [],
          openRouterKey: { spendLimit: { state: OPENROUTER_KEY_LIMIT_STATE.limited, remainingUsd, limitUsd: "1", reset: null } },
        },
        transitionState: { capabilityId: "openrouter", capabilityVersion: 2, keyRevision: revision, thresholdPercent: 20, lowQuotaEnabled: false, observedAt, windows: {} },
        lastError: null,
      });
    },
    seedChat: async (id: string, branch: string, userContent: string) => {
      stores.db.insert(chats).values({ id, characterId: "character", activeBranchId: branch, title: id, createdAt: timestamp, updatedAt: timestamp }).run();
      stores.db.insert(chatBranches).values({ id: branch, chatId: id, label: "Branch", createdAt: timestamp }).run();
      await stores.messages.addMessage({ chatId: id, branchId: branch, role: "user", authorType: "user", content: userContent });
      await stores.messages.addMessage({ chatId: id, branchId: branch, role: "assistant", authorType: "character", content: "Selected answer" });
    },
    current: () => stores.providers.getById(profile.id),
    onWarm: (fn: typeof onWarm) => { onWarm = fn; },
    rows: () => meter.cacheReceipts(chatId).filter((row) => row.purpose === "warm"),
    rowsFor: (id: string) => meter.cacheReceipts(id).filter((row) => row.purpose === "warm"),
    quota: () => app.request(`/api/chats/${chatId}/quota`),
    postManual: (body: ChatOpenRouterManualWarmIntent) => app.request(`/api/chats/${chatId}/warming-once`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }),
  };
}

test("cold manual click prepares the current swipe without a previous capture", async () => {
  const h = await setup(neon, { warmingEnabled: false }, true);
  const notifications = new AbortController();
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Current question" });
    const target = await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    const before = await h.stores.traces.getTracesByChat(chatId);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    expect(h.warms).toHaveLength(0);
    expect(quota.manualWarm?.status).toBe("ready");
    if (quota.manualWarm?.status !== "ready") throw new Error("Cold chat must offer a manual action");
    const settled = (previousActionId: string) => {
      const done = Promise.withResolvers<ReturnType<typeof chatOpenRouterQuotaRecordSchema.parse>>();
      h.events.on("chat.notification", (event) => {
        if (event.kind !== "openrouter.quota.updated" || event.purpose !== "warm") return;
        void Promise.resolve(h.quota()).then((response) => response.json()).then((value: unknown) => {
          const current = chatOpenRouterQuotaRecordSchema.parse(value);
          if (current.manualWarm?.status === "ready" && current.manualWarm.lastResult && current.manualWarm.intent.actionId !== previousActionId) done.resolve(current);
        }).catch(done.reject);
      }, { signal: notifications.signal });
      return done.promise;
    };
    const firstSettled = settled(quota.manualWarm.intent.actionId);
    const pending = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    expect((await h.postManual(quota.manualWarm.intent)).status).toBe(202);
    await posted.promise;
    expect(chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json()).manualWarm).toEqual({ status: "pending", intent: quota.manualWarm.intent });
    pending.resolve(h.reply("warm-1"));
    const first = await firstSettled;
    expect(first.manualWarm).toMatchObject({ status: "ready", lastResult: { costUsd: "0.0009", cachedTokens: 4500 } });
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ model: neon.model, provider: { only: [neon.tag], allow_fallbacks: false },
      service_tier: "flex", max_tokens: 1, stream: false });
    expect(h.warms[0]?.bytes).not.toContain("cache_control");
    expect(h.warms[0]?.bytes).not.toContain("Selected answer");
    expect(h.warms[0]?.bytes).toContain("Current question");
    expect(h.rows()).toHaveLength(1);
    expect(h.rows()[0]).toMatchObject({ purpose: "warm", chatId, branchId, generationId: "warm-1", cost: "0.0009", cacheReadTokens: 4500 });
    if (first.manualWarm?.status !== "ready") throw new Error("Expected next action");
    expect(first.manualWarm.intent.actionId).not.toBe(quota.manualWarm.intent.actionId);
    const secondSettled = settled(first.manualWarm.intent.actionId);
    h.onWarm(() => h.reply("warm-2"));
    expect((await h.postManual(first.manualWarm.intent)).status).toBe(202);
    expect((await secondSettled).manualWarm).toMatchObject({ status: "ready", lastResult: { costUsd: "0.0009", cachedTokens: 4500 } });
    expect(h.warms).toHaveLength(2);
    expect(h.rows()).toHaveLength(2);
    expect(h.rows()[1]).toMatchObject({ purpose: "warm", chatId, branchId, generationId: "warm-2", cost: "0.0009", cacheReadTokens: 4500 });
    expect(await h.stores.traces.getTracesByChat(chatId)).toEqual(before);
    expect(await h.stores.messages.getVariants(target.id)).toHaveLength(1);
  } finally { notifications.abort(); h.service.dispose(); }
});

test("fresh actions reject stale swipes, edits and duplicate claims without losing a valid branch action", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    const target = await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    const first = await h.manualIntent();
    expect(await h.service.getManualReplay(chatId, "wrong-branch")).toBeUndefined();
    expect(await h.service.startManualReplay(chatId, { ...first, branchId: "wrong-branch" })).toBeUndefined();
    expect((await h.manualIntent()).actionId).toBe(first.actionId);
    await h.stores.messages.addVariant(target.id, "Answer");
    expect((await h.postManual(first)).status).toBe(409);
    const swipe = await h.manualIntent();
    expect(swipe.actionId).not.toBe(first.actionId);
    await h.stores.messages.editMessage(target.id, "Edited answer");
    expect((await h.postManual(swipe)).status).toBe(409);
    const edited = await h.manualIntent();
    expect(edited.actionId).not.toBe(swipe.actionId);
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const [one, two] = await Promise.all([h.postManual(edited), h.postManual(edited)]);
    expect([one.status, two.status].sort()).toEqual([202, 409]);
    await posted.promise;
    parked.resolve(h.reply("duplicate-check"));
    await h.service.waitForWarm(chatId);
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

test.each(routes)("runs and settles one replay on $tag without inventing expiry", async (route) => {
  const h = await setup(route);
  try {
    h.lease(); h.lease("second");
    h.onWarm(() => h.reply("miss", 0));
    await h.send(10_000);
    h.lease();
    await h.visibleThrough(10_000, 279_999);
    expect(h.warms).toHaveLength(0);
    await h.clock.jump(280_000);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toEqual({ model: route.model, provider: { only: [route.tag], allow_fallbacks: false }, service_tier: route.tier, stream: false, max_tokens: 1, messages, reasoning });
    expect(h.warms[0]?.bytes.endsWith(`,"messages":${JSON.stringify(messages)}}`)).toBe(true);
    expect(h.rows()).toEqual([expect.objectContaining({ branchId, generationId: "miss", cost: "0.0009", cacheReadTokens: 0, cacheEventAt: null })]);
    const quota = await (await h.quota()).json();
    expect(quota).not.toHaveProperty("cacheEstimate");
    expect(quota).toMatchObject({ lastReply: { costUsd: "0.01" } });
    await h.visibleThrough(280_000, 600_000);
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

test("keeps a local exact Carbon capture with auto OFF and no lease, then discards it on a chat edit", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.send();
    const retained = await h.service.getManualReplay(chatId, branchId);
    if (!retained || "intent" in retained) throw new Error("Expected a retained request");
    expect(retained?.candidate).toMatchObject({ model: routes[0].model, routeTag: routes[0].tag, serviceTier: "flex", messagesBytes: JSON.stringify(messages) });
    expect(retained?.foreground).toMatchObject({ generationId: "foreground-1", cost: "0.01" });
    expect(await h.service.getManualReplay(chatId, "other-branch")).toBeUndefined();
    await h.clock.jump(300_000);
    expect(h.warms).toEqual([]);
    h.service.invalidateChat(chatId);
    expect(await h.service.getManualReplay(chatId, branchId)).toBeUndefined();
  } finally { h.service.dispose(); }
});

test("changing the saved route makes a retained prompt unavailable", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.send();
    expect(await h.service.getManualReplay(chatId, branchId)).toBeDefined();
    await h.edit({ routeTag: null });
    expect(await h.service.getManualReplay(chatId, branchId)).toBeUndefined();
    expect(h.warms).toEqual([]);
  } finally { h.service.dispose(); }
});

test("the capture buffer rejects mismatched receipts and evicts old prompts within its memory bounds", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.send();
    const retained = await h.service.getManualReplay(chatId, branchId);
    if (!retained || "intent" in retained) throw new Error("Expected a retained request");
    const { candidate, foreground, authority } = retained;
    const tooSmall = new OpenRouterManualCaptures(10, 4);
    tooSmall.keep(chatId, candidate, foreground, authority);
    expect(tooSmall.get(chatId)).toBeUndefined();
    const buffer = new OpenRouterManualCaptures(1);
    buffer.keep(chatId, candidate, { ...foreground, provider: "Google" }, authority);
    expect(buffer.get(chatId)).toBeUndefined();
    buffer.keep(chatId, candidate, foreground, authority);
    expect(buffer.get(chatId)).toBeDefined();
    buffer.keep("another-chat", candidate, { ...foreground, chatId: "another-chat" }, authority);
    expect(buffer.get(chatId)).toBeUndefined();
    expect(buffer.get("another-chat")).toBeDefined();
  } finally { h.service.dispose(); }
});

// Moved from the capture path (it replayed retained foreground bytes; result had no cachedTokens; body equaled the old messages): now drives the runtime-injected path the app runs.
test.each([false, true])("manual sends once on Carbon Flex even with auto off or unable to afford a replay (auto %s)", async (warmingEnabled) => {
  const h = await setup(routes[0], { warmingEnabled, warmingLimitMinutes: "1", warmingCaps: { usd: "0.0001", attempts: 1 } }, true);
  try {
    // The echo reports 5000 input tokens against this short prompt: the manual lane no longer bounds
    // input by a local byte estimate (owner ruling 2026-12-18), so the classification is a hit, not unknown.
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    if (warmingEnabled) h.lease();
    await h.send();
    await h.clock.jump(61_000);
    const intent = await h.manualIntent();
    const requests = await Promise.all([h.service.startManualReplay(chatId, intent), h.service.startManualReplay(chatId, intent)]);
    expect(requests.filter(Boolean)).toHaveLength(1);
    expect(await requests.find(Boolean)?.done).toEqual(hit);
    expect(await h.service.startManualReplay(chatId, intent)).toBeUndefined();
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ model: routes[0].model, provider: { only: [routes[0].tag], allow_fallbacks: false }, service_tier: "flex", stream: false, max_tokens: 1 });
    expect(h.warms[0]?.bytes).toContain("Question");
    expect(h.warms[0]?.bytes).not.toContain("Selected answer");
    expect(h.rows()).toEqual([expect.objectContaining({ cost: "0.0009", cacheEventAt: null })]);
    expect(await (await h.quota()).json()).toMatchObject({ lastReply: { costUsd: "0.01" }, byPurpose: { warm: { requestCount: 1, knownCostUsd: "0.0009" } } });
  } finally { h.service.dispose(); }
});

// The runtime ManualActionResult; built as a const because the service's done type also names the capture-path result.
const hit = { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 } as const;

// A1.1/A1.4/A1.5 regression rows: a frozen, stale or absent key snapshot no longer gates a manual click
// (owner ruling 2026-12-18); two consecutive clicks each dispatch exactly one warm and settle into the ledger.
test.each([
  { kind: "frozen", observedAt: new Date(origin).toISOString() },
  { kind: "stale", observedAt: new Date(origin - 3_600_000).toISOString() },
  { kind: "absent", observedAt: undefined },
] as const)("two consecutive clicks each dispatch exactly once when the key snapshot is $kind", async ({ kind, observedAt }) => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    if (kind === "absent") expect(await h.stores.quota.getSnapshot(h.profile.id)).toBeNull();
    else await h.seedKeyLimit("0.0005", observedAt!);
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    for (let click = 1; click <= 2; click++) {
      h.onWarm(() => h.reply(`warm-${click}`));
      const action = await h.service.startManualReplay(chatId, await h.manualIntent());
      expect(await action?.done).toMatchObject(hit);
    }
    expect(h.warms).toHaveLength(2);
    expect(h.rows()).toHaveLength(2);
    expect(h.rows().map((row) => row.cost)).toEqual(["0.0009", "0.0009"]);
  } finally { h.service.dispose(); }
});

// A1.2/A1.10 manual halves: a sibling chat's parked manual flight and a quota poll rewriting the snapshot
// mid-flight no longer stop another chat's click, whatever the key limit says.
test("a parked sibling flight and a refreshed key limit do not stop another chat's manual click", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    // The seeded limit lies far below the old byte-based quote of either swipe; both chats share the profile.
    await h.seedKeyLimit("0.001");
    await h.seedChat("chat-b", "branch-b", `Question B ${"w".repeat(100_000)}`);
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: `Question A ${"w".repeat(100_000)}` });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const first = await h.service.startManualReplay(chatId, await h.manualIntent());
    await posted.promise;
    expect(h.warms).toHaveLength(1);
    // The quota poll lands mid-flight and rewrites the snapshot (A1.10): the click still dispatches.
    await h.seedKeyLimit("0.0015");
    h.onWarm(() => h.reply("warm-b"));
    const second = await h.service.startManualReplay("chat-b", await h.intentFor("chat-b", "branch-b"));
    expect(await second?.done).toMatchObject(hit);
    expect(h.warms).toHaveLength(2);
    expect(h.rowsFor("chat-b")).toHaveLength(1);
    parked.resolve(h.reply("warm-a"));
    expect(await first?.done).toMatchObject(hit);
  } finally { h.service.dispose(); }
});

// A4.5 manual half: a catalogue without prices no longer denies admission — OpenRouter's own answer, not a
// local price read, decides the request.
test("a catalogue without prices still dispatches exactly one manual warm", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    h.setCataloguePricing({});
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    h.onWarm(() => h.reply("warm-1"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// A4.1–A4.4/A4.10 regression rows: content whose old byte-inflated quote straddled the seeded key limit
// dispatches anyway, and every warm body keeps the pinned provider and the one-token wire invariants.
// The Cyrillic and emoji are built from code points so the repository stays Cyrillic-free.
test.each([
  { name: "cyrillic", user: String.fromCharCode(0x0410).repeat(400) },
  { name: "emoji", user: String.fromCodePoint(0x1f600).repeat(150) },
  { name: "escaped-json", user: JSON.stringify({ quest: "Find the \"north\" gate", note: "line1\nline2\r\nline3" }) },
] as const)("a $name swipe with a key limit between the old quotes dispatches exactly once", async ({ user }) => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    await h.seedKeyLimit("0.005");
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: user });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    h.onWarm(() => h.reply("warm-1"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ model: routes[0].model, provider: { only: [routes[0].tag], allow_fallbacks: false },
      service_tier: "flex", max_tokens: 1, stream: false });
  } finally { h.service.dispose(); }
});

test("a long context with a key limit between the old quotes dispatches exactly once", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    await h.seedKeyLimit("0.005");
    // 40 alternating ASCII turns — the old byte estimate over-quoted this context by ~100x (A4.4).
    for (let turn = 0; turn < 20; turn++) {
      await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: `plain ascii turn ${turn} `.repeat(10) });
      await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: `plain ascii answer ${turn} `.repeat(10) });
    }
    h.onWarm(() => h.reply("warm-1"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ provider: { only: [routes[0].tag], allow_fallbacks: false }, max_tokens: 1, stream: false });
  } finally { h.service.dispose(); }
});

// A4.9: a 402 answer goes out once, is never retried, settles unknown at zero cost, and the seat frees for
// a rotated action id.
test("a 402 refusal is not retried, settles unknown with zero cost and frees the action for the next click", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    h.onWarm(() => new Response(null, { status: 402, headers: { "Retry-After": "1" } }));
    const first = await h.manualIntent();
    const action = await h.service.startManualReplay(chatId, first);
    const refusal = { outcome: "unknown", costUsd: "0", cachedTokens: null } as const;
    expect(await action?.done).toEqual(refusal);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ max_tokens: 1, stream: false });
    await h.clock.jump(600_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", cost: "0", cacheReadTokens: null })]);
    const next = await h.manualIntent();
    expect(next.actionId).not.toBe(first.actionId);
    h.onWarm(() => h.reply("warm-2"));
    const second = await h.service.startManualReplay(chatId, next);
    expect(await second?.done).toMatchObject(hit);
    expect(h.warms).toHaveLength(2);
  } finally { h.service.dispose(); }
});

// C4.5/C4.8: one click costs one keyless catalogue lookup (no Authorization header) plus one billed
// completion on a cold mirror; inside the runtime's window the local snapshot serves the pin with no
// lookup at all; past the window the lookup returns.
test("a click uses the local catalogue inside the window and one keyless lookup outside it", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    h.onWarm(() => h.reply("warm-1"));
    const first = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await first?.done).toMatchObject(hit);
    expect(h.lookups).toEqual([{ at: 0, authorization: null }]);
    expect(h.warms).toHaveLength(1);
    const secondIntent = await h.manualIntent();
    h.onWarm(() => h.reply("warm-2"));
    const second = await h.service.startManualReplay(chatId, secondIntent);
    expect(await second?.done).toMatchObject(hit);
    // Inside the window the second click costs exactly one request in total: the completion, no lookup.
    expect(h.warms).toHaveLength(2);
    expect(h.lookups).toHaveLength(1);
    await h.clock.jump(OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS + 1);
    const thirdIntent = await h.manualIntent();
    h.onWarm(() => h.reply("warm-3"));
    const third = await h.service.startManualReplay(chatId, thirdIntent);
    expect(await third?.done).toMatchObject(hit);
    expect(h.warms).toHaveLength(3);
    expect(h.lookups).toHaveLength(2);
  } finally { h.service.dispose(); }
});

// C4.8: a failed catalogue lookup on a cold mirror verifies nothing — no paid request leaves.
test("a failed catalogue lookup on a cold mirror settles the manual action not sent", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    h.failLookups(true);
    h.onWarm(() => { throw new Error("no warm may be sent"); });
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    const notSent = { outcome: "not-sent", costUsd: null, cachedTokens: null } as const;
    expect(await action?.done).toEqual(notSent);
    expect(h.warms).toHaveLength(0);
    expect(h.lookups).toHaveLength(1);
    expect(h.rows()).toHaveLength(0);
  } finally { h.service.dispose(); }
});

test.each([0, 4500])("manual result %s stops or defers an already scheduled observational replay", async (cached) => {
  const h = await setup(routes[0], { warmingCaps: { usd: null, attempts: 2 } }, true);
  const notifications = new AbortController();
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question ".repeat(1000) });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    h.lease(); await h.send(); await h.visibleThrough(0, 260_000);
    h.onWarm(() => h.reply("manual", cached));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject({ outcome: cached > 0 ? "hit" : "miss", costUsd: "0.0009", cachedTokens: cached });
    await h.visibleThrough(260_000, 529_999);
    expect(h.warms).toHaveLength(1);
    h.onWarm(() => h.reply("automatic"));
    const free = Promise.withResolvers<void>();
    h.events.on("chat.notification", (event) => {
      if (event.kind === "openrouter.quota.updated" && event.purpose === "warm" && h.rows().length === 2
        && h.rows()[1]?.cost !== null && !h.service.manualReplayBusy(chatId)) free.resolve();
    }, { signal: notifications.signal });
    await h.clock.jump(530_000);
    if (cached > 0) await free.promise;
    await h.visibleThrough(530_000, 799_999);
    expect(h.warms.map(({ at }) => at)).toEqual(cached > 0 ? [260_000, 530_000] : [260_000]);
  } finally { notifications.abort(); h.service.dispose(); }
});

test("OFF does not abort an accepted manual shot, but foreground cancels it and preserves a late observed charge", async () => {
  const h = await setup(routes[0], {}, true);
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    h.lease(); await h.send();
    const pending = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    if (!action) throw new Error("The manual action was not accepted");
    await posted.promise;
    await h.edit({ warmingEnabled: false });
    h.service.revoke(h.profile.id, routes[0].model);
    expect(h.warms[0]?.signal?.aborted).toBe(false);
    const next = h.foreground(() => undefined);
    expect(h.warms[0]?.signal?.aborted).toBe(true);
    expect(await action.done).toMatchObject({ outcome: "unknown", costUsd: null, cachedTokens: null });
    pending.resolve(h.reply("late-manual"));
    await next;
    expect(h.rows()).toEqual([expect.objectContaining({ cost: "0.0009", cacheEventAt: null })]);
  } finally { h.service.dispose(); }
});

// Moved from the capture path (it needed a foreground send to mint a capture): the runtime path offers the action cold from live chat state, and a 503 settles with cachedTokens null in the result.
test("manual capacity refusal is not retried and does not masquerade as a verified miss", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Current question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    h.onWarm(() => new Response(null, { status: 503, headers: { "Retry-After": "1" } }));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    const refusal = { outcome: "unknown", costUsd: "0", cachedTokens: null } as const;
    expect(await action?.done).toEqual(refusal);
    await h.clock.jump(600_000);
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// Moved from the capture path (it needed a foreground send to mint a capture): the runtime path offers the action cold, and its deadline result carries cachedTokens null.
test("the manual wall deadline settles a stuck flex action without retry", async () => {
  const h = await setup(routes[0], { warmingEnabled: false }, true);
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Current question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    const posted = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    if (!action) throw new Error("The manual action was not accepted");
    await posted.promise;
    await h.clock.jump(600_000);
    expect(h.warms[0]?.signal?.aborted).toBe(true);
    const deadline = { outcome: "unknown", costUsd: null, cachedTokens: null } as const;
    expect(await action.done).toEqual(deadline);
    pending.reject(new Error("fixture abort"));
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// Moved from the capture path (it asserted the settled projection and the retained body): the runtime path projects ready + lastResult with a rotating action id and assembles the current swipe, so the 202/409 HTTP contract is pinned against what the app runs.
test.each(["off", "expired", "active"] as const)("Carbon Flex Quota action is scoped, prompt, and metered separately with auto %s", async (mode) => {
  const h = await setup(routes[0], { warmingEnabled: mode !== "off", ...(mode === "expired" ? { warmingLimitMinutes: "1" } : {}) }, true);
  const notifications = new AbortController();
  try {
    // The long user message keeps the fresh input above the receipt's 5000-token echo so the classification is a miss, not unknown.
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question ".repeat(1000) });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    const read = async () => chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    // The runtime shape offers the action from live chat state alone — readiness exists without a previous generation.
    expect((await read()).manualWarm).toMatchObject({ status: "ready" });
    if (mode !== "off") h.lease();
    await h.send();
    const before = mode === "expired" ? 61_000 : 0;
    if (before) await h.visibleThrough(0, before);
    const ready = (await read()).manualWarm;
    if (ready?.status !== "ready") throw new Error("No manual readiness");
    expect(Object.keys(ready.intent).sort()).toEqual(["actionId", "branchId", "model", "profileId", "requestId", "route"]);
    const pending = Promise.withResolvers<Response>();
    h.onWarm(() => pending.promise);
    const response = await h.postManual(ready.intent);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ actionId: ready.intent.actionId });
    expect((await read()).manualWarm).toEqual({ status: "pending", intent: ready.intent });
    const result = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
    h.events.on("chat.notification", (event) => {
      if (event.kind !== "openrouter.quota.updated" || event.purpose !== "warm") return;
      void read().then((quota) => {
        if (quota.manualWarm?.status === "ready" && quota.manualWarm.lastResult && quota.manualWarm.intent.actionId !== ready.intent.actionId) result.resolve(quota);
      }, result.reject);
    }, { signal: notifications.signal });
    pending.resolve(h.reply("manual-miss", 0));
    const quota = await result.promise;
    if (quota.manualWarm?.status !== "ready") throw new Error("Expected the settled action to project as ready");
    expect(quota.manualWarm.lastResult).toEqual({ outcome: "miss", costUsd: "0.0009", cachedTokens: 0 });
    expect(quota.manualWarm.intent.actionId).not.toBe(ready.intent.actionId);
    expect(quota).toMatchObject({ lastReply: { costUsd: "0.01" }, byPurpose: { warm: { requestCount: 1, knownCostUsd: "0.0009" } } });
    expect(quota.cacheEstimate).toBeUndefined();
    expect(h.warms[0]?.body).toMatchObject({ model: routes[0].model, provider: { only: [routes[0].tag], allow_fallbacks: false },
      service_tier: "flex", max_tokens: 1, stream: false });
    expect(h.warms[0]?.bytes).toContain("Question");
    expect(h.warms[0]?.bytes).not.toContain("Selected answer");
    expect((await h.current())?.openRouterModelPreferences?.[routes[0].model]?.warmingEnabled).toBe(mode !== "off");
    await h.visibleThrough(before, 600_000);
    expect(h.warms).toHaveLength(1);
    expect(await read()).toEqual(quota);
  } finally { notifications.abort(); h.service.dispose(); }
});

test("the captured seven-minute delay starts again at settlement, not dispatch; a new tighter count applies", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 420 });
  try {
    h.lease(); await h.send();
    await h.edit({ warmingIntervalSeconds: 60 });
    await h.visibleThrough(0, 419_999);
    const pending = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    const first = h.clock.jump(420_000);
    await posted.promise;
    await h.visibleThrough(420_000, 450_000);
    expect(h.warms[0]?.signal?.aborted).toBe(false);
    pending.resolve(h.reply("hit"));
    await first;
    await h.edit({ warmingCaps: { usd: null, attempts: 2 } });
    h.onWarm(() => h.reply("second-hit"));
    await h.visibleThrough(450_000, 869_999);
    expect(h.warms).toHaveLength(1);
    await h.clock.jump(870_000);
    expect(h.warms.map(({ at }) => at)).toEqual([420_000, 870_000]);
    await h.edit({ warmingCaps: { usd: null, attempts: null } });
    await h.visibleThrough(870_000, 1_300_000);
    expect(h.warms).toHaveLength(2);
  } finally { h.service.dispose(); }
});

test.each(["expired", "off", "hidden", "edited", "tighter-duration", "cleared-cap"] as const)("does not dispatch a replay after %s", async (state) => {
  const h = await setup(routes[0], state === "expired" ? { warmingLimitMinutes: "4" }
    : state === "cleared-cap" ? { warmingCaps: { usd: "0.001", attempts: null } } : {});
  try {
    h.lease(); await h.send();
    await h.visibleThrough(0, 200_000);
    if (state === "off") { await h.edit({ warmingEnabled: false }); h.service.revoke(h.profile.id, routes[0].model); }
    if (state === "hidden") h.lease("tab", false);
    if (state === "edited") h.service.invalidateChat(chatId);
    if (state === "tighter-duration") await h.edit({ warmingLimitMinutes: "4" });
    if (state === "cleared-cap") await h.edit({ warmingCaps: { usd: null, attempts: null } });
    await h.visibleThrough(200_000, 300_000);
    expect(h.warms).toHaveLength(0);
  } finally { h.service.dispose(); }
});

test("foreground aborts a stuck Flex warm, waits only five seconds and keeps its known late charge", async () => {
  const h = await setup();
  try {
    h.lease(); await h.send(); await h.visibleThrough(0, 269_999);
    const pending = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    const attempt = h.clock.jump(270_000);
    await posted.promise;
    let entered = false;
    const next = h.foreground(() => { entered = true; });
    expect(h.warms[0]?.signal?.aborted).toBe(true);
    await h.clock.jump(274_999);
    expect(entered).toBe(false);
    await h.clock.jump(275_000);
    await next;
    expect(entered).toBe(true);
    pending.resolve(h.reply("late")); await attempt;
    await h.visibleThrough(275_000, 600_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toEqual([expect.objectContaining({ generationId: "late", cost: "0.0009", cacheEventAt: null })]);
  } finally { h.service.dispose(); }
});

test.each(["capacity", "over-output", "over-price", "unknown"] as const)("stops without retry after %s", async (result) => {
  const h = await setup();
  try {
    h.lease(); await h.send(); await h.visibleThrough(0, 269_999);
    const response = () => {
      switch (result) {
        case "capacity": return new Response(null, { status: 503, headers: { "Retry-After": "1" } });
        case "over-output": return h.reply("large", 4500, "0.0009", 17);
        case "over-price": return h.reply("expensive", 4500, "0.05");
        case "unknown": return h.reply("unclear", 4500, "unknown");
      }
    };
    h.onWarm(response);
    await h.clock.jump(270_000);
    await h.visibleThrough(270_000, 600_000);
    const costs = { capacity: "0", "over-output": "0.0009", "over-price": "0.05", unknown: null };
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toEqual([expect.objectContaining({ cost: costs[result], cacheEventAt: null })]);
  } finally { h.service.dispose(); }
});

test("aborts a Flex transport at the wall-time ceiling without scheduling a retry", async () => {
  const h = await setup();
  try {
    h.lease(); await h.send(); await h.visibleThrough(0, 269_999);
    const pending = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    const attempt = h.clock.jump(270_000);
    await posted.promise;
    await h.visibleThrough(270_000, 869_999);
    expect(h.warms[0]?.signal?.aborted).toBe(false);
    await h.clock.jump(870_000);
    expect(h.warms[0]?.signal?.aborted).toBe(true);
    pending.reject(new Error("fixture abort")); await attempt;
    await h.visibleThrough(870_000, 1_300_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toEqual([expect.objectContaining({ cost: null, cacheEventAt: null })]);
  } finally { h.service.dispose(); }
});
