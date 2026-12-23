import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore, characters, chats, chatBranches } from "@vibe-tavern/db";
import { COAUTHOR_TRANSPORT, type AgentRunOwner, type OpenRouterKeySpendLimit } from "@vibe-tavern/domain";
import { AgentRunRegistry } from "../src/domain/agent/agent-run-registry.js";
import { ChatAdapter } from "../src/api/adapters/chat-adapter.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { createChatQuotaRoutes } from "../src/domain/chat/chat-events-feature.js";
import { branchHistoryStamp } from "../src/domain/chat/openrouter-manual-actions.js";
import { createOpenRouterCacheWarmService } from "../src/domain/chat/openrouter-cache-warm-factory.js";
import { OpenRouterCacheWarmService } from "../src/domain/chat/openrouter-cache-warm-service.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { snapshotOpenRouterWarmAuthority } from "../src/domain/chat/openrouter-warm-authority.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OPENROUTER_ENDPOINTS_REFRESH, OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import { prepareOpenRouterRpFetch } from "../src/infrastructure/ai/openrouter-rp-routing.js";
import { observeOpenRouterResponse } from "../src/infrastructure/ai/openrouter-observation.js";
import type { OpenRouterForegroundCandidate, OpenRouterPreparedWarmCandidate } from "../src/infrastructure/ai/provider-execution-types.js";
import { OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS } from "../src/server/server-runtime.js";
import { testFetch } from "./test-fetch-seam.js";

const originalMirror = getOpenRouterEndpointsMirror();
beforeEach(() => setOpenRouterEndpointsMirror(originalMirror));
afterAll(() => setOpenRouterEndpointsMirror(originalMirror));

const MODEL = "anthropic/claude-sonnet-5";
const ROUTE = "anthropic";
const CHAT = "chat";
const BRANCH = "branch";
const ENDPOINT = "https://openrouter.ai/api/v1";
const TIER = "default";
const BASE = Date.parse("2040-01-01T00:00:00Z");
const PREFIX = '[{"role":"system","content":"first line\\nsecond line"},{"content":"history","role":"assistant"}]';
const CATALOG = { data: { id: MODEL, endpoints: [{ tag: ROUTE, provider_name: "Anthropic", service_tier: null, supports_implicit_caching: false,
  pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375", request: "0.00001" } }] } };
const CACHE = { cachePolicy: "claude", cacheRequestTtl: "5m", cachePrefixIdentity: "digest", cacheRouteTag: ROUTE } as const;

class Clock {
  private time = BASE;
  private readonly jobs = new Map<number, { at: number; run: () => void | Promise<void> }>();
  private nextJob = 0;
  now = () => this.time;
  schedule(at: number, run: () => void | Promise<void>): () => void {
    const id = this.nextJob++;
    this.jobs.set(id, { at, run });
    return () => { this.jobs.delete(id); };
  }
  jump(elapsed: number): Promise<void[]> {
    this.time = BASE + elapsed;
    const callbacks: Promise<void>[] = [];
    for (const [id, job] of [...this.jobs]) {
      if (job.at <= this.time && this.jobs.delete(id)) callbacks.push(Promise.resolve(job.run()));
    }
    return Promise.all(callbacks);
  }
}

function reply(id: string, { cost = "0.008", read = 30_000, write = 0, provider = "Anthropic", tier = TIER } = {}) {
  return Response.json({ id, provider, service_tier: tier, choices: [{ finish_reason: "length", message: { role: "assistant", content: "." } }],
    usage: { prompt_tokens: 30_002, completion_tokens: 1, prompt_tokens_details: { cached_tokens: read, cache_write_tokens: write }, cost } });
}

async function setup({ prove = true, limitUsd = "0.125", limitMinutes = "30", limitAttempts = 3, echo = "Anthropic", production = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), "vt-openrouter-warm-"));
  const stores = await createStoreContainer(":memory:", root);
  // Before the fixture's foreground captures prompt authority: with the defaults in place the only
  // thing that can move the hash afterwards is the mutation a test itself makes.
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const timestamp = new Date(BASE).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: CHAT, characterId: "character", activeBranchId: BRANCH, title: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: BRANCH, chatId: CHAT, label: "Branch", createdAt: timestamp }).run();
  const profile = await stores.providers.create({ name: "Warm", providerPreset: "openrouter", endpoint: ENDPOINT, apiKey: "fixture", defaultModel: MODEL, proxyMode: "direct",
    openRouterModelPreferences: { [MODEL]: { routeTag: ROUTE, cache: { enabled: true, ttl: "5m" }, warmingEnabled: true, warmingLimitUsd: limitUsd, warmingLimitMinutes: limitMinutes, warmingLimitAttempts: limitAttempts } } });
  if (!profile.keyRevision) throw new Error("Missing fixture credential revision");
  const attempt = { chatId: CHAT, branchId: BRANCH, providerProfileId: profile.id, keyRevision: profile.keyRevision, model: MODEL, freeAttempt: false };
  const requests = new OpenRouterRequestStore(stores.db);
  const meter = new OpenRouterMetering(requests);
  const clock = new Clock();
  const registry = new AgentRunRegistry<AgentRunOwner>({ nowMs: clock.now });
  const agentRegistry = new AgentRunRegistry<AgentRunOwner>({ nowMs: clock.now });
  const candidate: OpenRouterPreparedWarmCandidate = {
    prefixIdentity: "digest", prefixBytes: PREFIX, messagesBytes: `${PREFIX.slice(0, -1)},{"role":"user","content":"original"}]`, boundary: 1, routeTag: ROUTE, serviceTier: TIER, limitUsd, limitMinutes, limitAttempts,
    settings: { model: MODEL, cache_control: { type: "ephemeral" }, temperature: 0.25, provider: { only: [ROUTE], allow_fallbacks: false }, service_tier: TIER },
  };
  const sends: Array<{ body: string; signal?: AbortSignal | null }> = [];
  const refreshes: number[] = [];
  let keySpendLimit: OpenRouterKeySpendLimit | null = null;
  let keyReadingAtMs: number | null = null;
  let handle = (n: number, _signal?: AbortSignal | null): Response | Promise<Response> => reply(`warm-${n}`);
  let refreshParked: { started: () => void; done: Promise<void> } | undefined;
  const makeService = () => {
    const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
    const service = production ? createOpenRouterCacheWarmService(meter, new OpenRouterEndpointsMirror(root, () => new Date(clock.now())), stores,
      async () => profile, { clock, manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS, chatRuntime: runtime.chatRuntime,
      resolveFetch: async () => testFetch((url, init) => {
        if (String(url).endsWith("/endpoints")) { refreshes.push(clock.now()); return Response.json(CATALOG); }
        expect(url).toBe(`${ENDPOINT}/chat/completions`);
        sends.push({ body: String(init?.body), signal: init?.signal });
        return handle(sends.length, init?.signal);
      }) }) : new OpenRouterCacheWarmService({
      // The application's window.
      manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS,
      meter, clock, resolveCurrent: async () => ({ profile }),
      // The direct construction mirrors the factory: the key budget is a dependency of its own,
      // resolved where the sliding lane admits an attempt; it carries the limit that lane reads,
      // with no settled key rows and no reading time (all rows count), until a test seeds a
      // reading with quotaReading — the budget then carries the real unreflected-rows query.
      resolveKeyBudget: async () => keySpendLimit === null ? null : { poolId: "fixture", revisionPools: new Map([[profile.keyRevision ?? "", "fixture"]]),
        spendLimit: keySpendLimit, observedAtMs: keyReadingAtMs,
        settledRows: keyReadingAtMs === null ? [] : meter.warmCharges([profile.keyRevision ?? ""], keyReadingAtMs) },
      authority: (chatId: string) => snapshotOpenRouterWarmAuthority(stores, chatId),
      manual: { chatRuntime: runtime.chatRuntime, lastMessage: (id) => stores.messages.getLastMessage(id),
        selectedVariant: (id) => stores.messages.getSelectedVariant(id),
        historyStamp: async (id) => branchHistoryStamp(await stores.messages.getMessages(id)),
        // The fixture's scope never lacks the profile, so the naming view (ORR-108) answers the
        // same profile the narrowed automatic-lane view does.
        resolveCurrent: async () => ({ profile }),
        notify: () => meter.notifyManualWarmState(CHAT, BRANCH, profile.id) },
      refresh: async () => {
        refreshes.push(clock.now());
        if (refreshParked) {
          refreshParked.started();
          await refreshParked.done;
        }
        return { [OPENROUTER_ENDPOINTS_REFRESH]: true, loading: false, error: null,
          snapshot: { lastSuccessAt: new Date(clock.now()).toISOString(), catalog: parseOpenRouterEndpoints(CATALOG) } };
      },
      resolveFetch: async () => testFetch((url, init) => {
        expect(url).toBe(`${ENDPOINT}/chat/completions`);
        expect(init?.redirect).toBe("error");
        sends.push({ body: String(init?.body), signal: init?.signal });
        return handle(sends.length, init?.signal);
      }),
      ...(prove ? { prove: () => ({ billingAuthScheme: "openrouter", priceBasis: "openrouter-usd-billing-token", hasReasoning: false,
        reusablePrefixTokensLowerBound: 30_000, inputTokensUpperBound: 30_040, maxPriceSupported: true }) } : {}),
    });
    service.bindForegroundRuns(registry);
    return service;
  };
  const service = makeService();
  const foregroundOn = (scope: { chatId: string; branchId: string }, run: () => void | Promise<void>) => registry.start(`chat:${scope.chatId}`, { kind: "chat", chatId: scope.chatId, mode: "rp" }, async function* () {
    const join = service.waitForWarm(scope.chatId);
    if (join) await join;
    await service.prepareForegroundAuthority(scope.chatId, scope.branchId);
    await run();
  }, { kind: "rp", title: "Fixture" }).done;
  const foreground = (run: () => void | Promise<void>) => foregroundOn({ chatId: CHAT, branchId: BRANCH }, run);
  await foreground(async () => {
    const settle = meter.dispatch({ ...attempt, sentAt: clock.now(), purpose: "chat", warmCandidate: candidate });
    if (!production) return settle({ ...CACHE, sentAt: clock.now(), cacheEventAt: clock.now(), generationId: "foreground", provider: echo,
      serviceTier: TIER, cost: "0.13", inputTokens: 30_020, cacheReadTokens: 0, cacheWriteTokens: 30_000, isByok: false });
    const response = Response.json({ id: "foreground", provider: echo, service_tier: TIER,
      usage: { prompt_tokens: 30_020, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 30_000 }, cost: "0.13", is_byok: false } });
    await observeOpenRouterResponse(response, [], clock.now(), { providerName: "Anthropic", tier: TIER, providerTierUnambiguous: true }, { settle }, CACHE).json();
  });
  const leaseOn = (scope: { chatId: string; branchId: string }, id = "phone") => service.setVisible(scope.chatId, scope.branchId, id, true);
  const lease = (id = "phone", branch = BRANCH) => leaseOn({ chatId: CHAT, branchId: branch }, id);
  const reachFirst = async () => { await clock.jump(275_000); lease(); return clock.jump(280_000); };
  const keepVisible = async (last: number, target: number) => {
    for (let t = last + 25_000; t < target; t += 25_000) { await clock.jump(t); lease(); }
    await clock.jump(target);
  };
  const quota = async () => {
    const app = createChatQuotaRoutes({ chats: stores.chats, providers: stores.providers, openRouterRequests: requests });
    return (await app.request(`/api/chats/${CHAT}/quota`)).json();
  };
  // The readiness read: the same Quota route with the warm service mounted, so the manual action's
  // scope() runs — the path the supervisor's acceptance findings 1 and 2 measure.
  const readinessQuota = async () => {
    const app = createChatQuotaRoutes({ chats: stores.chats, providers: stores.providers, openRouterRequests: requests,
      warm: service, resolveActive: async () => profile });
    return app.request(`/api/chats/${CHAT}/quota`);
  };
  // A foreground generation in an explicit scope: the candidate capture binds providerProfileId/
  // keyRevision from the attempt, so chat B's episode carries the same credential as chat A's.
  const newForegroundOn = (scope: { chatId: string; branchId: string }, suffix: string) => foregroundOn(scope, () => meter.dispatch({ ...attempt, chatId: scope.chatId, branchId: scope.branchId, sentAt: clock.now(), purpose: "chat", warmCandidate: candidate })({
    ...CACHE, sentAt: clock.now(), cacheEventAt: clock.now(), generationId: `foreground-${suffix}`, provider: echo, serviceTier: TIER,
    cost: "0.13", inputTokens: 30_020, cacheReadTokens: 0, cacheWriteTokens: 30_000,
  }));
  return { root, stores, profile, meter, service, foreground, foregroundOn, lease, leaseOn, clock, registry, agentRegistry, reachFirst, keepVisible, quota, readinessQuota, refreshes, sends, makeService,
    newForeground: () => newForegroundOn({ chatId: CHAT, branchId: BRANCH }, `${clock.now()}`),
    newForegroundOn,
    extendedForeground: (isByok: boolean | null = false, provider = "Anthropic") => foreground(async () => {
      const messages = JSON.parse(candidate.messagesBytes);
      messages.push({ role: "assistant", content: "reply" }, { role: "user", content: "next" });
      const next = { ...candidate, messagesBytes: JSON.stringify(messages) };
      const settle = meter.dispatch({ ...attempt, sentAt: clock.now(), purpose: "chat", warmCandidate: next });
      if (!production) return settle({ ...CACHE, sentAt: clock.now(), cacheEventAt: clock.now(), generationId: `extended-${clock.now()}`, provider, serviceTier: TIER,
        cost: "0.13", inputTokens: 30_020, cacheReadTokens: 30_000, cacheWriteTokens: 20, ...(isByok === null ? {} : { isByok }) });
      const response = Response.json({ id: `extended-${clock.now()}`, provider, service_tier: TIER,
        usage: { prompt_tokens: 30_020, prompt_tokens_details: { cached_tokens: 30_000, cache_write_tokens: 20 }, cost: "0.13",
          ...(isByok === null ? {} : { is_byok: isByok }) } });
      await observeOpenRouterResponse(response, [], clock.now(), { providerName: "Anthropic", tier: TIER, providerTierUnambiguous: true }, { settle }, CACHE).json();
    }),
    warmRows: () => requests.listByChat(CHAT).filter((row) => row.purpose === "warm"),
    transport: (fn: typeof handle) => { handle = fn; },
    quotaLimit: (limit: OpenRouterKeySpendLimit) => { keySpendLimit = limit; },
    quotaReading: (observedAtMs: number | null) => { keyReadingAtMs = observedAtMs; },
    parkRefresh: (done: Promise<void>) => {
      const started = Promise.withResolvers<void>();
      refreshParked = { started: started.resolve, done };
      return started.promise;
    },
  };
}

test("coalesces devices, preserves the prepared prefix on wire, and settles a sliding Quota fact once", async () => {
  const h = await setup();
  const parked = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  h.transport(() => { sent.resolve(); return parked.promise; });
  await h.clock.jump(275_000);
  h.lease(); h.lease("desktop");
  expect(h.sends).toHaveLength(0);
  expect(h.refreshes).toHaveLength(0);
  const run = h.clock.jump(280_000);
  await sent.promise;
  h.lease(); h.lease("desktop");
  expect(h.warmRows()).toHaveLength(1);
  expect(h.warmRows()[0]?.cost).toBeNull();
  expect(h.refreshes).toHaveLength(1);
  expect(h.sends).toHaveLength(1);
  expect(h.sends[0]?.body).toContain(`"messages":${PREFIX.slice(0, -1)},{"role":"user","content":"original"}]`);
  expect(JSON.parse(h.sends[0]!.body)).toMatchObject({ model: MODEL, max_tokens: 1, stream: false, temperature: 0.25, cache_control: { type: "ephemeral" },
    provider: { only: [ROUTE], allow_fallbacks: false, max_price: { prompt: "3", completion: "15", request: "0.00001" } }, service_tier: TIER });
  parked.resolve(reply("warm-1"));
  await run;
  expect(h.warmRows()[0]).toMatchObject({ generationId: "warm-1", cost: "0.008", cachePrefixIdentity: "digest", provider: "Anthropic", endpointTag: null });
  expect(await h.quota()).toMatchObject({ lastReply: { generationId: "foreground" }, byPurpose: { warm: { requestCount: 1, knownCostUsd: "0.008" } },
    cacheEstimate: { warmUntil: new Date(BASE + 580_000).toISOString(), provenance: { sentAt: new Date(BASE).toISOString() } } });
});

test("authority fingerprint changes when effective character, preset, or lorebook changes", async () => {
  const h = await setup();
  // The fixture's ensured default preset is the effective one; an edit to it is what must move the fingerprint.
  const ensured = (await h.stores.presets.listAll()).find((entry) => entry.isDefault);
  if (!ensured) throw new Error("Missing fixture default preset");
  const preset = ensured;
  await h.stores.presets.update(preset.id, { systemPrompt: "before" });
  const lorebook = await h.stores.lorebooks.createLorebook({ name: "Lore", scopeType: "global", enabled: true });
  let previous = await snapshotOpenRouterWarmAuthority(h.stores, CHAT);
  expect(previous).toBeTruthy();
  await h.stores.characters.update("character", { name: "Changed" });
  let next = await snapshotOpenRouterWarmAuthority(h.stores, CHAT);
  expect(next).not.toBe(previous);
  previous = next;
  await h.stores.presets.update(preset.id, { systemPrompt: "after" });
  next = await snapshotOpenRouterWarmAuthority(h.stores, CHAT);
  expect(next).not.toBe(previous);
  previous = next;
  await h.stores.lorebooks.updateLorebook(lorebook.id, { name: "Changed lore" });
  next = await snapshotOpenRouterWarmAuthority(h.stores, CHAT);
  expect(next).not.toBe(previous);
});

test.each(["character", "preset", "lorebook"] as const)("effective %s edits stop warming before refresh", async (kind) => {
  const h = await setup({ prove: false, limitUsd: "1" });
  // The fixture's ensured default preset is the effective one; an edit to it is what must move the fingerprint.
  const ensured = (await h.stores.presets.listAll()).find((entry) => entry.isDefault);
  if (!ensured) throw new Error("Missing fixture default preset");
  const preset = ensured;
  await h.stores.presets.update(preset.id, { systemPrompt: "before" });
  const lorebook = await h.stores.lorebooks.createLorebook({ name: "Lore", scopeType: "global", enabled: true });
  h.lease();
  expect(typeof h.service.prepareForegroundAuthority).toBe("function");
  await h.clock.jump(1_000);
  await h.extendedForeground();
  expect(h.meter.cacheReceipts(CHAT).some((row) => row.generationId === `extended-${BASE + 1_000}`)).toBe(true);
  if (kind === "character") await h.stores.characters.update("character", { name: "Changed" });
  if (kind === "preset") await h.stores.presets.update(preset.id, { systemPrompt: "after" });
  if (kind === "lorebook") await h.stores.lorebooks.updateLorebook(lorebook.id, { name: "Changed lore" });
  await h.keepVisible(1_000, 276_000);
  h.lease();
  await h.clock.jump(281_000);
  expect(h.refreshes).toHaveLength(0);
  expect(h.sends).toHaveLength(0);
});

test("production constructor dispatches only a proven candidate through the synthetic transport", async () => {
  const h = await setup({ production: true, prove: false, limitUsd: "1" });
  h.lease();
  await h.clock.jump(1_000);
  await h.extendedForeground();
  await h.keepVisible(1_000, 276_000);
  h.lease();
  await h.clock.jump(281_000);
  expect(h.refreshes).toHaveLength(1);
  expect(h.sends).toHaveLength(1);
  expect(h.warmRows()).toHaveLength(1);
});

// The supervisor's acceptance (2026-12-18 batch report): the shared key budget is resolved only
// where the automatic lanes admit an attempt — the manual lane has no money gate — so a Quota
// readiness read, which runs the manual action's scope() on every poll, lists no provider profiles
// with their key material and reads no warm ledger.
test("a Quota readiness read lists no profiles and reads no warm ledger", async () => {
  const h = await setup({ production: true });
  // The manual action's scope read ran: its lastMessage read is counted below.
  const lastMessageReads: string[] = [];
  const realLastMessage = h.stores.messages.getLastMessage.bind(h.stores.messages);
  h.stores.messages.getLastMessage = async (branchId) => { lastMessageReads.push(branchId); return realLastMessage(branchId); };
  const listAllReads: string[] = [];
  const realListAll = h.stores.providers.listAll.bind(h.stores.providers);
  h.stores.providers.listAll = async () => { listAllReads.push("listAll"); return realListAll(); };
  const ledgerReads: string[][] = [];
  const realWarmCharges = h.meter.warmCharges.bind(h.meter);
  h.meter.warmCharges = (keyRevisions, unreflectedSinceMs) => { ledgerReads.push([...keyRevisions]); return realWarmCharges(keyRevisions, unreflectedSinceMs); };
  const response = await h.readinessQuota();
  expect(response.status).toBe(200);
  expect(lastMessageReads.length).toBeGreaterThanOrEqual(1); // the readiness read ran the scope
  expect(listAllReads).toEqual([]); // no profile listing with key material
  expect(ledgerReads).toEqual([]); // no warm ledger read
});

// The supervisor's acceptance (2026-12-18 batch report): the binding's history stamp reads only the
// three columns it hashes — a Quota readiness read loads no message records with their content.
test("a Quota readiness read loads no message content", async () => {
  const h = await setup({ production: true });
  await h.stores.messages.addMessage({ chatId: CHAT, branchId: BRANCH, role: "user", authorType: "user", content: "branch body a full read would load" });
  const fullReads: string[] = [];
  const realGetMessages = h.stores.messages.getMessages.bind(h.stores.messages);
  h.stores.messages.getMessages = async (branchId) => { fullReads.push(branchId); return realGetMessages(branchId); };
  const stampReads: string[] = [];
  const realStamps = h.stores.messages.getBranchHistoryStamps.bind(h.stores.messages);
  h.stores.messages.getBranchHistoryStamps = async (branchId) => { stampReads.push(branchId); return realStamps(branchId); };
  const response = await h.readinessQuota();
  expect(response.status).toBe(200);
  expect(stampReads.length).toBeGreaterThanOrEqual(1); // the readiness read ran the scope's stamp read
  expect(fullReads).toEqual([]); // and loaded no message records with their content
});

test("unchanged authority admits the proven warm", async () => {
  const h = await setup({ prove: false, limitUsd: "1" });
  h.lease();
  await h.clock.jump(1_000);
  await h.extendedForeground();
  await h.keepVisible(1_000, 276_000);
  h.lease();
  await h.clock.jump(281_000);
  expect(h.refreshes).toHaveLength(1);
  expect(h.sends).toHaveLength(1);
});

test("live receipt lineage admits a proven warm without injected proof", async () => {
  const h = await setup({ prove: false, limitUsd: "1" });
  await h.clock.jump(1_000);
  await h.extendedForeground();
  await h.clock.jump(276_000);
  h.lease();
  await h.clock.jump(281_000);
  expect(h.refreshes).toHaveLength(1);
  expect(h.sends).toHaveLength(1);
});

test.each([true, null] as const)("BYOK or absent billing evidence admits with the remaining proof: %s", async (isByok) => {
  const h = await setup({ production: true, prove: false, limitUsd: "1" });
  h.lease();
  await h.clock.jump(1_000);
  await h.extendedForeground(isByok);
  await h.keepVisible(1_000, 276_000);
  h.lease();
  await h.clock.jump(281_000);
  expect(h.refreshes).toHaveLength(1);
  expect(h.sends).toHaveLength(1);
});

test("route echo mismatch denies before catalogue access", async () => {
  const h = await setup({ production: true, prove: false, limitUsd: "1" });
  h.lease();
  await h.clock.jump(1_000);
  await h.extendedForeground(false, "Another provider");
  await h.keepVisible(1_000, 276_000);
  h.lease();
  await h.clock.jump(281_000);
  expect(h.refreshes).toHaveLength(0);
  expect(h.sends).toHaveLength(0);
});

test("foreground settlement forwards per-dispatch BYOK evidence without persisting it", async () => {
  const h = await setup();
  const seen: Array<{ requestId: string; isByok: boolean | undefined }> = [];
  const detach = h.meter.observeForegroundSettlement((chatId, requestId, receipt) => {
    expect(chatId).toBe(CHAT);
    seen.push({ requestId, isByok: receipt.isByok });
  });
  await h.foreground(() => h.meter.dispatch({ chatId: CHAT, branchId: BRANCH, providerProfileId: h.profile.id,
    keyRevision: h.profile.keyRevision!, sentAt: h.clock.now(), purpose: "chat", freeAttempt: false })({ sentAt: h.clock.now(), isByok: false }));
  expect(seen).toHaveLength(1);
  expect(seen[0]?.isByok).toBe(false);
  detach();
});

test("same-chat sidechat does not pause the warming timer or dispatch", async () => {
  const h = await setup();
  const release = Promise.withResolvers<void>();
  const run = h.agentRegistry.start("sidechat:chat", { kind: "chat", chatId: CHAT, branchId: BRANCH, agentKind: "sidechat-ooc" }, async function* () {
    await release.promise;
  }, { kind: "sidechat-ooc", title: "Sidechat" });
  await h.reachFirst();
  expect(h.sends).toHaveLength(1);
  expect(h.refreshes).toHaveLength(1);
  release.resolve();
  await run.done;
});

test("same-chat sidechat start does not abort an in-flight warm", async () => {
  const h = await setup();
  const parked = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  h.transport(() => { sent.resolve(); return parked.promise; });
  await h.clock.jump(275_000);
  h.lease();
  const warming = h.clock.jump(280_000);
  await sent.promise;
  const release = Promise.withResolvers<void>();
  const run = h.agentRegistry.start("sidechat:chat", { kind: "chat", chatId: CHAT, branchId: BRANCH, agentKind: "sidechat-ooc" }, async function* () {
    await release.promise;
  }, { kind: "sidechat-ooc", title: "Sidechat" });
  expect(h.sends[0]?.signal?.aborted).toBe(false);
  parked.resolve(reply("warm-1"));
  await warming;
  expect(h.warmRows()[0]).toMatchObject({ generationId: "warm-1", cachePrefixIdentity: "digest" });
  release.resolve();
  await run.done;
});

test("another chat's agent run does not block this chat's warming", async () => {
  const h = await setup();
  const release = Promise.withResolvers<void>();
  const run = h.agentRegistry.start("sidechat:other", { kind: "chat", chatId: "other", branchId: BRANCH, agentKind: "sidechat-ooc" }, async function* () {
    await release.promise;
  }, { kind: "sidechat-ooc", title: "Sidechat" });
  await h.reachFirst();
  expect(h.sends).toHaveLength(1);
  release.resolve();
  await run.done;
});

test("attempt count caps each episode even when spend and time allow more", async () => {
  const h = await setup({ limitAttempts: 2, limitUsd: "1" });
  await h.reachFirst();
  await h.keepVisible(275_000, 560_000);
  await h.keepVisible(550_000, 840_000);
  expect(h.sends).toHaveLength(2);
  await h.newForeground();
  h.lease();
  await h.keepVisible(840_000, 1_115_000);
  h.lease();
  await h.clock.jump(1_120_000);
  expect(h.sends).toHaveLength(3);
});

test("actual charge replaces the reservation; later reads never reset the original episode spend or time", async () => {
  const money = await setup();
  await money.reachFirst();
  await money.keepVisible(275_000, 560_000);
  expect(money.warmRows().map((row) => row.cost)).toEqual(["0.008", "0.008"]);
  await money.keepVisible(550_000, 840_000);
  expect(money.refreshes).toHaveLength(3);
  expect(money.sends).toHaveLength(2);

  const duration = await setup({ limitMinutes: "8" });
  await duration.reachFirst();
  await duration.keepVisible(275_000, 560_000);
  expect(duration.sends).toHaveLength(1);
});

// The supervisor's acceptance (2026-12-18 batch report): a request in flight when a reading of the
// key was taken stays counted once, as its reservation, until it settles. Chat B's attempt on the
// same key fits the reading's remaining credit only while the parked chat-A flight enters the sum
// exactly once — as its reservation; counted as its unsettled row too, the sum turns unknown and
// refuses, and with a tighter remaining a later decision still refuses while the flight is parked.
test("a parked flight counts once against a reading taken after its dispatch", async () => {
  const h = await setup({ limitUsd: "1" });
  const parked = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  let parkNext = true;
  h.transport(() => {
    if (parkNext) { parkNext = false; sent.resolve(); return parked.promise; }
    return reply("warm-shared-key-b");
  });
  await h.clock.jump(275_000);
  h.lease();
  const parkedAttempt = h.clock.jump(280_000); // not awaited: the parked fetch suspends the alarm job inside it
  await sent.promise;
  // The poll that reads the key lands right after the dispatch. Warm rows settle on the real wall
  // clock (the fixture seam the money-limit fixtures document), so the reading is taken on it too:
  // the parked row has no settlement time, and chat B's later charge settles after this reading.
  h.quotaReading(Date.now());
  h.quotaLimit({ state: "limited", remainingUsd: "0.226", limitUsd: "1", reset: null });
  // Chat B warms the same prepared body under the same key, its episode armed with a live lease.
  const chatB = { chatId: "chat-b", branchId: "branch-b" };
  const timestamp = new Date(h.clock.now()).toISOString();
  h.stores.db.insert(chats).values({ id: chatB.chatId, characterId: "character", activeBranchId: chatB.branchId, title: "Chat B", createdAt: timestamp, updatedAt: timestamp }).run();
  h.stores.db.insert(chatBranches).values({ id: chatB.branchId, chatId: chatB.chatId, label: "Branch B", createdAt: timestamp }).run();
  if (!h.profile.keyRevision) throw new Error("Missing fixture credential revision");
  h.leaseOn(chatB);
  await h.newForegroundOn(chatB, "b");
  // Attempt 1 admits: the parked 0.112675 reservation plus chat B's own 0.112675 fit 0.226 — with
  // the parked request's unsettled row counted too, the sum is unknown and nothing dispatches.
  for (let t = 300_000; t < 560_000; t += 20_000) { await h.clock.jump(t); h.leaseOn(chatB); }
  await h.clock.jump(560_000);
  h.leaseOn(chatB);
  expect(h.sends).toHaveLength(2);
  expect(h.warmRows().map((row) => row.cost)).toEqual([null]); // the parked request has not settled
  // A later poll lowers the remaining credit: the second attempt must refuse while the parked
  // flight still counts — with its reservation dropped, the smaller sum would admit a third send.
  h.quotaLimit({ state: "limited", remainingUsd: "0.23", limitUsd: "1", reset: null });
  for (let t = 580_000; t < 840_000; t += 20_000) { await h.clock.jump(t); h.leaseOn(chatB); }
  await h.clock.jump(840_000);
  expect(h.sends).toHaveLength(2);
  // Release the parked transport so the suspended alarm job settles before the test ends.
  parked.resolve(reply("warm-shared-key-a-late"));
  await parkedAttempt;
});

test.each([
  ["miss", () => reply("bad", { read: 0, write: 30_000 }), "0.008"],
  ["mismatched echo", () => reply("bad", { provider: "Another provider" }), "0.008"],
  ["unconfirmed price", () => reply("bad", { cost: "unknown" }), null],
  ["capacity", () => new Response(null, { status: 503 }), "0"],
] as const)("%s stops and retains the observed cost without stamping a refresh", async (_kind, response, cost) => {
  const h = await setup();
  h.transport(response);
  await h.reachFirst();
  const [row] = h.warmRows();
  expect(row).toMatchObject({ cost, cachePrefixIdentity: null });
  await h.keepVisible(275_000, 620_000);
  expect(h.sends).toHaveLength(1);
  expect(h.refreshes).toHaveLength(1);
  expect(await h.quota()).toMatchObject({ cacheEstimate: { warmUntil: new Date(BASE + 300_000).toISOString() } });
});

test("known key exhaustion, missing native proof, and a mismatched foreground echo deny without a paid send", async () => {
  const capped = await setup();
  capped.quotaLimit({ state: "limited", remainingUsd: "0", limitUsd: "1", reset: null });
  await capped.reachFirst();
  const unproven = await setup({ prove: false });
  await unproven.reachFirst();
  const mismatch = await setup({ echo: "Not Anthropic" });
  await mismatch.reachFirst();
  expect(unproven.refreshes).toHaveLength(0);
  expect(capped.refreshes).toHaveLength(1);
  expect(mismatch.refreshes).toHaveLength(1);
  for (const h of [capped, unproven, mismatch]) {
    expect(h.sends).toHaveLength(0);
    expect(h.warmRows()).toEqual([]);
  }
});

test("no lease, wrong branch, missed expiry, and process restart never backfill a warm", async () => {
  const h = await setup();
  await h.clock.jump(275_000);
  h.lease("wrong", "other-branch");
  await h.clock.jump(280_000);
  expect(h.refreshes).toHaveLength(0);
  await h.clock.jump(298_000);
  h.lease();
  await h.clock.jump(299_000);
  expect(h.refreshes).toHaveLength(0);
  h.service.dispose();
  const restarted = h.makeService();
  restarted.setVisible(CHAT, BRANCH, "desktop", true);
  await h.clock.jump(301_000);
  expect(h.sends).toHaveLength(0);
  expect(h.refreshes).toHaveLength(0);
});

test("the server-granted lease expires without another client's refresh keeping it alive", async () => {
  const h = await setup();
  await h.clock.jump(245_000);
  h.lease();
  await h.clock.jump(275_000);
  h.lease("new-device");
  await h.clock.jump(280_000);
  expect(h.refreshes).toEqual([]);
  expect(h.warmRows()).toEqual([]);
});

test("foreground takes the run gate during refresh without waiting for or sending a warm", async () => {
  const h = await setup();
  await h.clock.jump(275_000);
  h.lease();
  const refresh = Promise.withResolvers<void>();
  const refreshing = h.parkRefresh(refresh.promise);
  const run = h.clock.jump(280_000);
  await refreshing;
  expect(h.refreshes).toHaveLength(1);
  let didRun = false;
  await h.foreground(() => { didRun = true; });
  expect(didRun).toBe(true);
  refresh.resolve();
  await run;
  expect(h.sends).toHaveLength(0);
  expect(h.warmRows()).toHaveLength(0);
});

test.each([false, true])("foreground aborts and joins an in-flight warm only until its original time bound (stuck: %s)", async (stuck) => {
  const h = await setup();
  const parked = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  h.transport(() => { sent.resolve(); return parked.promise; });
  await h.clock.jump(275_000);
  h.lease();
  const run = h.clock.jump(280_000);
  await sent.promise;
  let foregroundRan = false;
  const foreground = h.foreground(() => { foregroundRan = true; });
  expect(h.sends[0]?.signal?.aborted).toBe(true);
  expect(foregroundRan).toBe(false);
  if (stuck) {
    await h.clock.jump(285_000);
    await foreground;
    expect(foregroundRan).toBe(true);
    parked.resolve(reply("late-charge"));
  } else {
    parked.reject(new Error("transport stopped"));
  }
  await run;
  await foreground;
  expect(foregroundRan).toBe(true);
  expect(h.warmRows()).toHaveLength(1);
  expect(h.warmRows()[0]).toMatchObject({ cachePrefixIdentity: null, cost: stuck ? "0.008" : null });
  h.lease("desktop");
  await h.clock.jump(560_000);
  expect(h.sends).toHaveLength(1);
});

test.each(["edit", "branch", "clear", "delete", "other"])("chat mutation %s only cancels its own warming candidate", async (mutation) => {
  const h = await setup();
  const runtime = new SessionRuntime(h.stores, { getActiveProviderProfile: () => h.stores.providers.getActive() });
  const adapter = new ChatAdapter(h.stores, runtime, null!, null!, null!, null!, async () => null);
  adapter.bindOpenRouterWarm(h.service);
  const target = mutation === "other"
    ? await h.stores.chats.createChat({ characterId: "character", promptPresetId: null, title: "Other" })
    : await h.stores.chats.getById(CHAT);
  if (!target) throw new Error("Missing fixture chat");
  const message = await h.stores.messages.addMessage({ chatId: target.id, branchId: target.activeBranchId, role: "user", authorType: "user", content: "original" });
  await h.clock.jump(275_000);
  h.lease();
  if (mutation === "edit" || mutation === "other") await adapter.editMessage(target.id, message.id, "edited");
  if (mutation === "branch") await adapter.activateBranch(target.id, target.activeBranchId);
  if (mutation === "clear") await adapter.clearChat(target.id);
  if (mutation === "delete") await adapter.deleteChat(target.id);
  await h.clock.jump(280_000);
  expect(h.sends).toHaveLength(mutation === "other" ? 1 : 0);
  expect(h.refreshes).toHaveLength(mutation === "other" ? 1 : 0);
});

test("revoking a profile model aborts an in-flight warm but retains a late charge", async () => {
  const h = await setup();
  const parked = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  h.transport(() => { sent.resolve(); return parked.promise; });
  await h.clock.jump(275_000);
  h.lease(); h.lease("desktop");
  const run = h.clock.jump(280_000);
  await sent.promise;
  const profiles = createProviderProfileService(h.stores.providers, h.stores.proxies, undefined, undefined, (id, model) => h.service.revoke(id, model));
  await profiles.updateProviderProfile(h.profile.id, { openRouterWarmingIntent: { model: MODEL, warmingEnabled: false } });
  expect(h.sends[0]?.signal?.aborted).toBe(true);
  parked.resolve(reply("revoked-charge"));
  await run;
  expect(h.warmRows()[0]).toMatchObject({ cost: "0.008", cachePrefixIdentity: null });
});

test("one hidden device does not abort another's lease, but losing the last lease does", async () => {
  const h = await setup();
  const parked = Promise.withResolvers<Response>();
  const sent = Promise.withResolvers<void>();
  h.transport(() => { sent.resolve(); return parked.promise; });
  await h.clock.jump(275_000);
  h.lease(); h.lease("desktop");
  const run = h.clock.jump(280_000);
  await sent.promise;
  h.service.setVisible(CHAT, BRANCH, "phone", false);
  expect(h.sends[0]?.signal?.aborted).toBe(false);
  h.service.setVisible(CHAT, BRANCH, "desktop", false);
  expect(h.sends[0]?.signal?.aborted).toBe(true);
  parked.resolve(reply("aborted-charge"));
  await run;
  expect(h.warmRows()[0]).toMatchObject({ cost: "0.008", cachePrefixIdentity: null });
});

test("the real prepared wire captures only compatible text, with the original automatic marker untouched", async () => {
  const { root, profile } = await setup();
  setOpenRouterEndpointsMirror(new OpenRouterEndpointsMirror(root));
  const captured: Array<OpenRouterForegroundCandidate | undefined> = [];
  const transport = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) { expect(new Headers(init?.headers).get("authorization")).toBeNull(); return Response.json(CATALOG); }
    const body = JSON.parse(String(init?.body));
    expect(body.cache_control).toEqual({ type: "ephemeral" });
    expect(body.max_tokens).toBe(400);
    return reply("foreground");
  });
  const prompt = { layers: [], tokenAccounting: {}, activatedLoreEntries: [], scriptInjections: [], retrievedMemories: [], finalPayload: {} };
  const { fetch: preparedFetch } = await prepareOpenRouterRpFetch({ profile, model: MODEL, rpRouting: true, transport: COAUTHOR_TRANSPORT.chatCompletions, prompt,
    openRouterDispatch: ({ warmCandidate }) => { captured.push(warmCandidate); return () => undefined; } }, transport);
  const messages = [...JSON.parse(PREFIX), { role: "user", content: "volatile" }];
  const send = async (body: object) => {
    const response = await preparedFetch!(`${ENDPOINT}/chat/completions`, { method: "POST", body: JSON.stringify({ model: MODEL, max_tokens: 400, messages, ...body }) });
    await response.text();
  };
  await send({});
  await send({ reasoning: { effort: "low" } });
  await send({ tools: [{ type: "function" }] });
  await send({ messages: [{ role: "user", content: [{ type: "image_url" }] }, messages.at(-1)] });
  // ORR-107 (owner ruling 2026-12-23: the warm is the request the generation sends): the tool
  // fields joined the request fields the shared warm-request guard accepts, under the
  // serializer's byte-stability proof (openrouter-manual-warm-attachments.test.ts) — the
  // sliding capture now carries a tools field in its settings. The sliding lane's thinking door
  // stays shut (a reasoning field still refuses) and an unknown content-part shape still refuses.
  expect(captured).toEqual([expect.objectContaining({ prefixBytes: PREFIX, messagesBytes: JSON.stringify(messages), boundary: 1, routeTag: ROUTE,
    settings: expect.objectContaining({ cache_control: { type: "ephemeral" } }) }), undefined,
    expect.objectContaining({ settings: expect.objectContaining({ tools: [{ type: "function" }] }) }), undefined]);
  expect(captured[0]?.settings).not.toHaveProperty("messages");
  expect(captured[0]?.settings).not.toHaveProperty("max_tokens");
});

test("a replay capture without a settled generation stays inert even with a visible lease", async () => {
  const h = await setup();
  h.lease();
  const keyRevision = h.profile.keyRevision;
  if (!keyRevision) throw new Error("Missing fixture credential revision");
  await h.foreground(() => h.meter.dispatch({ chatId: CHAT, branchId: BRANCH, providerProfileId: h.profile.id, keyRevision,
    model: MODEL, sentAt: h.clock.now(), purpose: "chat", freeAttempt: false,
    warmCandidate: { replayIdentity: "replay", providerProfileId: h.profile.id, keyRevision, model: MODEL, routeTag: ROUTE, serviceTier: TIER,
      messagesBytes: PREFIX, settings: { model: MODEL } },
  })({ sentAt: h.clock.now(), provider: "Anthropic", serviceTier: TIER, cost: "0.01", inputTokens: 3000 }));
  expect(h.meter.cacheReceipts(CHAT).find((row) => row.cost === "0.01")).toMatchObject({ branchId: BRANCH, cacheEventAt: null, generationId: null });
  await h.keepVisible(0, 300_000);
  expect(h.refreshes).toEqual([]);
  expect(h.sends).toEqual([]);
  expect(h.warmRows()).toEqual([]);
  h.service.dispose();
});
