import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore, characters, chats, chatBranches } from "@vibe-tavern/db";
import { chatOpenRouterQuotaRecordSchema, type ChatOpenRouterManualWarmIntent } from "@vibe-tavern/api-contracts";
import { brandId, CHAT_MODE, OPENROUTER_KEY_LIMIT_STATE, PROVIDER_QUOTA_KIND, EventBus, isRecord, type AgentRunOwner, type ChatId, type OpenRouterModelPreference } from "@vibe-tavern/domain";
import { AgentRunRegistry } from "../src/domain/agent/agent-run-registry.js";
import { createChatQuotaRoutes } from "../src/domain/chat/chat-events-feature.js";
import { LiveChatOrchestrator } from "../src/domain/chat/live-chat-orchestrator.js";
import { createOpenRouterCacheWarmService } from "../src/domain/chat/openrouter-cache-warm-factory.js";
import { OpenRouterCacheWarmService } from "../src/domain/chat/openrouter-cache-warm-service.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { branchHistoryStamp } from "../src/domain/chat/openrouter-manual-actions.js";
import { readOpenRouterSharedKeyBudget } from "../src/domain/chat/openrouter-key-budget.js";
import { snapshotOpenRouterWarmAuthority } from "../src/domain/chat/openrouter-warm-authority.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OPENROUTER_ENDPOINTS_REFRESH, OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { parseOpenRouterEndpoints } from "../src/domain/providers/openrouter-endpoints-parser.js";
import type { OpenRouterPreparedWarmCandidate } from "../src/infrastructure/ai/provider-execution-types.js";
import { FLEX_BUDGET_MS } from "../src/infrastructure/ai/openrouter-flex-retry.js";
import { createProviderProfileService } from "../src/domain/providers/provider-profile-service.js";
import { ProviderOrchestrator } from "../src/domain/providers/provider-orchestrator.js";
import { prepareOpenRouterRpFetch } from "../src/infrastructure/ai/openrouter-rp-routing.js";
import { reusableWarmText } from "../src/infrastructure/ai/openrouter-warm-request.js";
import { testFetch } from "./test-fetch-seam.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { DomainError, httpStatusForDomainError } from "../src/shared/errors.js";
import { OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS } from "../src/server/server-runtime.js";

guardModelDiscovery("openrouter.ai");

const previous = getOpenRouterEndpointsMirror();
const previousFetch = globalThis.fetch;
beforeEach(() => {
  setOpenRouterEndpointsMirror(previous);
  globalThis.fetch = previousFetch;
});
afterAll(() => {
  setOpenRouterEndpointsMirror(previous);
  globalThis.fetch = previousFetch;
});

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

/** A catalogue row served by the fixture transport. An extra row that shares provider and tier with the
 * pinned endpoint makes a tag-less echo ambiguous (research B4.2/B4.10). */
interface CatalogueRow {
  tag: string;
  provider_name: string;
  service_tier: string | null;
  supports_implicit_caching: boolean;
  supported_parameters: string[];
  pricing: Record<string, string>;
}

/** Tunable provider echo for the manual-lane regression rows (research B4): every field a real reply may
 * omit can be omitted here, so each shape lands on the runtime path exactly as the provider sent it. */
interface EchoShape {
  id?: string;
  omitId?: boolean;
  provider?: string | null; // null → the field is omitted from the JSON
  tier?: string | null; // null → service_tier omitted
  input?: number;
  cached?: number | null; // null → the cached_tokens key omitted
  cost?: string | null; // null → usage.cost omitted
  output?: number;
  noUsage?: boolean;
  choices?: unknown[];
  finish?: string;
  role?: string;
  toolCalls?: boolean;
}

function echo(shape: EchoShape = {}): Response {
  const usage: Record<string, unknown> = { prompt_tokens: shape.input ?? 5000, completion_tokens: shape.output ?? 5,
    completion_tokens_details: { reasoning_tokens: shape.output ?? 5 } };
  if (!shape.noUsage) {
    const cached = shape.cached === undefined ? 4500 : shape.cached;
    usage.prompt_tokens_details = cached === null ? {} : { cached_tokens: cached };
    if (shape.cost !== null) usage.cost = shape.cost ?? "0.0009";
  }
  const message: Record<string, unknown> = { role: shape.role ?? "assistant", content: "Reply" };
  if (shape.toolCalls) message.tool_calls = [{ id: "call-1", type: "function", function: { name: "f", arguments: "{}" } }];
  const choice: Record<string, unknown> = { finish_reason: shape.finish ?? "length", message };
  const payload: Record<string, unknown> = { choices: shape.choices ?? [choice], usage };
  if (!shape.omitId) payload.id = shape.id ?? "warm-echo";
  if (shape.provider !== null) payload.provider = shape.provider ?? routes[0].provider;
  if (shape.tier !== null) payload.service_tier = shape.tier ?? routes[0].tier;
  return Response.json(payload);
}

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

/** One macrotask of separation: drains every pending microtask — the store reads and the episode
 * continuation's resolveCurrent chain — so an episode's alarm stands before the injected clock
 * moves on. A foreground completion's continuation only settles a few awaits after `send`. */
const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Extra fixture scope: a second profile bound to the SAME apiKey string (one key, one budget),
 * and a second chat whose foreground can run while the first chat's flight is parked (A1.8). */
interface SetupExtra {
  secondProfile?: boolean;
  secondChat?: boolean;
}

async function setup(route: typeof routes[number] | typeof neon = routes[0], options: Partial<OpenRouterModelPreference> = {}, extra: SetupExtra = {}) {
  const { model, tag, provider, tier } = route;
  const root = await mkdtemp(join(tmpdir(), "vt-replay-service-"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const timestamp = new Date(origin).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: chatId, characterId: "character", activeBranchId: branchId, title: "Replay", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: branchId, chatId, label: "Branch", createdAt: timestamp }).run();
  const create = { routeTag: tag, warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null }, ...options };
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: api, apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: create } });
  await stores.providers.saveCachedModels(profile.id, [{ modelSlug: model, modelName: "Fixture", capabilities: { vision: true } }]);
  const keyRevision = profile.keyRevision;
  if (!keyRevision) throw new Error("Missing fixture credential revision");
  // The active profile is a fixture seam (A1.8): the same key string under another profile id must
  // reach the same pooled budget, so the click's scope can flip between the two profiles.
  let activeProfileId = profile.id;
  let profileB: Awaited<ReturnType<typeof stores.providers.create>> | undefined;
  let keyRevisionB: string | undefined;
  if (extra.secondProfile) {
    profileB = await stores.providers.create({ name: "Cache B", providerPreset: "openrouter", endpoint: api, apiKey: "fixture", defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: create } });
    await stores.providers.saveCachedModels(profileB.id, [{ modelSlug: model, modelName: "Fixture", capabilities: { vision: false } }]);
    keyRevisionB = profileB.keyRevision;
    if (!keyRevisionB) throw new Error("Missing fixture credential revision for the second profile");
  }
  if (extra.secondChat) {
    stores.db.insert(chats).values({ id: "chat-b", characterId: "character", activeBranchId: "branch-b", title: "chat-b", createdAt: timestamp, updatedAt: timestamp }).run();
    stores.db.insert(chatBranches).values({ id: "branch-b", chatId: "chat-b", label: "Branch B", createdAt: timestamp }).run();
    await stores.messages.addMessage({ chatId: "chat-b", branchId: "branch-b", role: "user", authorType: "user", content: "Question B" });
    await stores.messages.addMessage({ chatId: "chat-b", branchId: "branch-b", role: "assistant", authorType: "character", content: "Selected answer B" });
  }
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
  // Fix step 6 (owner ruling 2026-12-20): a Gemini 4 series starts only from the reply's reported
  // hit, so the default foreground receipt reports one (cached_tokens 4500); the tests that pin the
  // miss override onForeground with a zero-cached reply.
  let onForeground = (): Response => reply(`foreground-${++foregroundCount}`, 4500, "0.01");
  let completionsPosts = 0;
  // Every keyless catalogue lookup through the transport, with its clock offset and Authorization header.
  const lookups: { at: number; authorization: string | null }[] = [];
  let lookupFailure = false;
  let cataloguePricing: Record<string, string> | undefined;
  // Extra catalogue rows served beside the pinned one. Set before the first lookup that must see them:
  // inside the catalogue validity window later clicks read the local mirror snapshot, not the transport.
  let extraCatalogue: CatalogueRow[] | undefined;
  // Parks the next /endpoints lookup before it answers, so a click can be held before any dispatch.
  let lookupGate: Promise<void> | undefined;
  let lookupArrived: (() => void) | undefined;
  const holdLookups = () => {
    const arrived = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    lookupArrived = arrived.resolve;
    lookupGate = gate.promise;
    return { waited: arrived.promise, open: () => { lookupGate = undefined; gate.resolve(); } };
  };
  const transport = testFetch(async (url, init) => {
    if (String(url).endsWith("/endpoints")) {
      lookups.push({ at: clock.now() - origin, authorization: new Headers(init?.headers).get("authorization") });
      if (lookupGate) { const proceed = lookupArrived!; lookupArrived = undefined; proceed(); await lookupGate; }
      if (lookupFailure) return new Response(null, { status: 503 });
      return Response.json({ data: { id: model, endpoints: [{ tag, provider_name: provider,
        service_tier: tier === "default" ? null : tier, supports_implicit_caching: false, supported_parameters: ["max_tokens", "reasoning"],
        pricing: cataloguePricing ?? { prompt: route.prompt, completion: route.completion, internal_reasoning: route.completion, input_cache_read: route.read, input_cache_write: route.write } },
        ...(extraCatalogue ?? [])] } });
    }
    expect(url).toBe(`${api}/chat/completions`);
    expect(init?.method).toBe("POST");
    completionsPosts++;
    const bytes = String(init?.body);
    const body = JSON.parse(bytes);
    if (body.max_tokens !== 1) return onForeground();
    warms.push({ body, bytes, signal: init?.signal, at: clock.now() - origin });
    return onWarm();
  });
  // Runtime-injected shape (what the app runs): every construction drives the manual lane through OpenRouterManualActions.
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  // Parks the next resolveFetch call — the manual preparation's first transport resolution, ahead of
  // its catalogue step — so a click can be held before any dispatch; the automatic lanes reach this
  // seam only after their due alarm, so a one-shot gate lands on the intended caller.
  let fetchGate: Promise<void> | undefined;
  let fetchArrived: (() => void) | undefined;
  const holdFetch = () => {
    const arrived = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    fetchArrived = arrived.resolve;
    fetchGate = gate.promise;
    return { waited: arrived.promise, open: () => { fetchGate = undefined; gate.resolve(); } };
  };
  const service = createOpenRouterCacheWarmService(meter, mirror, stores, () => stores.providers.getById(activeProfileId), { clock,
    resolveFetch: async () => {
      if (fetchGate) { const proceed = fetchArrived!; fetchArrived = undefined; proceed(); await fetchGate; }
      return transport;
    },
    chatRuntime: runtime.chatRuntime, manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS, assetLoader: (id) => id === "asset-1" ? Promise.resolve(FIXTURE_PNG) : Promise.resolve(null) });
  service.bindForegroundRuns(registry);
  const leaseOn = (scope: { chatId: string; branchId: string }, id = "tab", visible = true) => service.setVisible(scope.chatId, scope.branchId, id, visible);
  const lease = (id = "tab", visible = true) => leaseOn({ chatId, branchId }, id, visible);
  const runForeground = (scope: { chatId: string; branchId: string }, run: () => void | Promise<void>) => registry.start(`chat:${scope.chatId}`, { kind: "chat", chatId: scope.chatId, mode: "rp" }, async function* () {
    await service.waitForWarm(scope.chatId);
    await service.prepareForegroundAuthority(scope.chatId, scope.branchId);
    await run();
  }, { kind: "rp", title: "Fixture" }).done;
  const foreground = (run: () => void | Promise<void>) => runForeground({ chatId, branchId }, run);
  /** A foreground generation in an explicit scope under an explicit profile credential: the replay
   * capture binds providerProfileId/keyRevision from here, so chat B's episode carries profile B. */
  const sendOn = async (scope: { chatId: string; branchId: string }, profileId: string, revision: string, finishAt = 0, body: unknown = { model, messages, reasoning, max_tokens: 80 }) => runForeground(scope, async () => {
    const current = await stores.providers.getById(profileId);
    if (!current) throw new Error("Missing profile");
    const prepared = await prepareOpenRouterRpFetch({ profile: current, model, rpRouting: true,
      prompt: { layers: [], tokenAccounting: {}, activatedLoreEntries: ["lore"], scriptInjections: [], retrievedMemories: [], finalPayload: {} },
      openRouterDispatch: (attempt) => meter.dispatch({ ...attempt, chatId: scope.chatId, branchId: scope.branchId, providerProfileId: profileId, keyRevision: revision, model, purpose: "chat" }),
    }, transport);
    await (await prepared.fetch!(`${api}/chat/completions`, { method: "POST", body: JSON.stringify(body) })).text();
    if (finishAt) await clock.jump(finishAt);
  });
  const send = async (finishAt = 0, body: unknown = { model, messages, reasoning, max_tokens: 80 }) => sendOn({ chatId, branchId }, activeProfileId, keyRevision, finishAt, body);
  const visibleThroughOn = async (scope: { chatId: string; branchId: string }, from: number, to: number) => {
    for (let at = from + 20_000; at < to; at += 20_000) { await clock.jump(at); leaseOn(scope); }
    await clock.jump(to);
    leaseOn(scope);
  };
  const visibleThrough = async (from: number, to: number) => visibleThroughOn({ chatId, branchId }, from, to);
  const intentFor = async (id: string, branch: string) => {
    const action = await service.getManualReplay(id, branch);
    // ORR-108: the answer can now be a named absence; this fixture's chat always offers the action.
    if (!action || !("intent" in action)) throw new Error(`Missing local manual replay offer for ${id}`);
    return action.intent;
  };
  const manualIntent = async () => intentFor(chatId, branchId);
  const app = createChatQuotaRoutes({ chats: stores.chats, providers: stores.providers,
    openRouterRequests: new OpenRouterRequestStore(stores.db), warm: service });
  // The production kind→status mapping; the narrowing is the one app-factory.ts carries because
  // Hono's contentful status union has no member for the mapped 499.
  app.onError((error, c) => error instanceof DomainError
    ? c.json({ error: error.message }, httpStatusForDomainError(error) as 400 | 401 | 404 | 409 | 422 | 500 | 502 | 503 | 507)
    : c.json({ error: error.message }, 500));
  /** Event-driven wait: resolves when the predicate first holds, checked on every warm quota event and once at registration. */
  const waitFor = (read: () => Promise<boolean>): Promise<void> => {
    const done = Promise.withResolvers<void>();
    const ac = new AbortController();
    const check = () => { void read().then((ok) => { if (ok) done.resolve(); }, (error: unknown) => done.reject(error)); };
    events.on("chat.notification", (event) => {
      if (event.kind === "openrouter.quota.updated" && event.purpose === "warm") check();
    }, { signal: ac.signal });
    check();
    return done.promise.finally(() => ac.abort());
  };
  const seedKeyLimitFor = async (profileId: string, revision: string, remainingUsd: string, observedAt = new Date(clock.now()).toISOString()) => {
    await stores.quota.upsertSnapshot(profileId, {
      snapshot: {
        kind: PROVIDER_QUOTA_KIND.windowed,
        providerProfileId: profileId,
        capabilityId: "openrouter",
        capabilityVersion: 2,
        observedAt,
        windows: [],
        openRouterKey: { spendLimit: { state: OPENROUTER_KEY_LIMIT_STATE.limited, remainingUsd, limitUsd: "1", reset: null } },
      },
      transitionState: { capabilityId: "openrouter", capabilityVersion: 2, keyRevision: revision, thresholdPercent: 20, lowQuotaEnabled: false, observedAt, windows: {} },
      lastError: null,
    });
  };
  return { clock, lease, leaseOn, send, sendOn, runForeground, service, edit, profile, profileB, keyRevisionB, setActive: (id: string) => { activeProfileId = id; },
    warms, visibleThrough, visibleThroughOn, foreground, reply, manualIntent, intentFor, events, stores, runtime,
    lookups, failLookups: (value: boolean) => { lookupFailure = value; }, holdLookups, holdFetch, waitFor, completionsPosts: () => completionsPosts,
    onForeground: (fn: typeof onForeground) => { onForeground = fn; },
    quotaFor: (branch: string) => app.request(`/api/chats/${chatId}/quota?branchId=${branch}`),
    quotaForChat: (id: string, branch: string) => app.request(`/api/chats/${id}/quota?branchId=${branch}`),
    postStop: (body: unknown) => app.request(`/api/chats/${chatId}/warming-once/stop`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    }),
    seedBranch: async (branch: string) => {
      stores.db.insert(chatBranches).values({ id: branch, chatId, label: branch, createdAt: timestamp }).run();
      await stores.messages.addMessage({ chatId, branchId: branch, role: "user", authorType: "user", content: "Second question" });
      await stores.messages.addMessage({ chatId, branchId: branch, role: "assistant", authorType: "character", content: "Second answer" });
    },
    setExtraCatalogue: (rows: CatalogueRow[] | undefined) => { extraCatalogue = rows; },
    setCataloguePricing: (pricing: Record<string, string> | undefined) => { cataloguePricing = pricing; },
    seedSwipe: async (userContent = "Question") => {
      await stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: userContent });
      await stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    },
    seedKeyLimitFor,
    seedKeyLimit: (remainingUsd: string, observedAt?: string) => seedKeyLimitFor(profile.id, keyRevision, remainingUsd, observedAt),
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
  const h = await setup(neon, { warmingEnabled: false });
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
  const h = await setup(routes[0], { warmingEnabled: false });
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

// Fix step 6 (owner ruling 2026-12-20): a reported hit starts the Gemini 4 series — the automatic
// read leaves at the replay delay, and its own hit schedules the next one. The foreground receipt is
// the fixture's default hit; the wire stays the pinned route's one-token replay, byte-equal to the
// prepared body. (Replaces the gemini rows of the old "runs and settles one replay without inventing
// expiry" pin, whose first read ran without a prior hit.)
test.each([routes[0], routes[1]])("a reported hit starts the Gemini 4 series on $tag at the replay delay and its own hit schedules the next", async (route) => {
  const h = await setup(route);
  try {
    h.lease(); h.lease("second");
    await h.send(10_000);
    await drain();
    h.lease();
    await h.visibleThrough(10_000, 279_999);
    expect(h.warms).toHaveLength(0);
    await h.clock.jump(280_000);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toEqual({ model: route.model, provider: { only: [route.tag], allow_fallbacks: false }, service_tier: route.tier, stream: false, max_tokens: 1, messages, reasoning });
    expect(h.warms[0]?.bytes.endsWith(`,"messages":${JSON.stringify(messages)}}`)).toBe(true);
    expect(h.rows()).toEqual([expect.objectContaining({ branchId, generationId: "warm-1", cost: "0.0009", cacheReadTokens: 4500, cacheEventAt: null })]);
    await h.visibleThrough(280_000, 549_999);
    expect(h.warms).toHaveLength(1);
    await h.clock.jump(550_000);
    expect(h.warms.map(({ at }) => at)).toEqual([280_000, 550_000]);
  } finally { h.service.dispose(); }
});

// The non-Gemini replay route keeps its old boundary (the hit rule scopes to Gemini 4): a first
// replay does not require a prior hit, and no expiry is invented from the settled receipt. The
// foreground receipt is pinned to the miss the fixture used to default to.
test("runs and settles one replay on the OpenAI route without a prior hit, without inventing expiry", async () => {
  const route = routes[2];
  const h = await setup(route);
  try {
    h.onForeground(() => h.reply("foreground-miss", 0, "0.01"));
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

// Fix step 6 (owner ruling 2026-12-20), rewritten from the pre-change characterization ("today a
// Gemini 4 reply that misses is still followed by one automatic read at the replay delay"): a reply
// that misses starts no series and no request leaves, and a later generation whose receipt reports a
// hit starts the series at the replay delay.
test.each([routes[0], routes[1]])("a Gemini 4 reply that misses starts no series on $tag; a later generation's hit starts one", async (route) => {
  const h = await setup(route);
  try {
    h.onForeground(() => h.reply("foreground-miss", 0, "0.01"));
    h.lease(); h.lease("second");
    await h.send(10_000);
    await drain();
    h.lease();
    h.onWarm(() => { throw new Error("no warm may leave without a reported hit"); });
    await h.visibleThrough(10_000, 600_000);
    expect(h.warms).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
    h.onForeground(() => h.reply("foreground-hit", 4500, "0.01"));
    h.lease();
    await h.send(620_000);
    await drain();
    h.lease();
    h.onWarm(() => h.reply("after-hit"));
    await h.visibleThrough(620_000, 889_999);
    expect(h.warms).toHaveLength(0);
    await h.clock.jump(890_000);
    expect(h.warms.map(({ at }) => at)).toEqual([890_000]);
    expect(h.rows()[0]).toMatchObject({ generationId: "after-hit", cost: "0.0009", cacheReadTokens: 4500 });
  } finally { h.service.dispose(); }
});

// A receipt without a cached-token count is not a hit (fix step 6): usage that omits cached_tokens
// settles the foreground row with no count, and the series starts nothing.
test("a Gemini 4 receipt without a cached-token count is not a hit and starts no series", async () => {
  const h = await setup(routes[0]);
  try {
    h.onForeground(() => Response.json({ id: "fg-no-count", provider: routes[0].provider, service_tier: routes[0].tier,
      choices: [{ finish_reason: "length", message: { role: "assistant", content: "Reply" } }],
      usage: { prompt_tokens: 5000, completion_tokens: 5, completion_tokens_details: { reasoning_tokens: 5 }, cost: "0.01" } }));
    h.lease(); h.lease("second");
    await h.send(10_000);
    await drain();
    h.lease();
    h.onWarm(() => { throw new Error("no warm may leave without a reported hit"); });
    await h.visibleThrough(10_000, 600_000);
    expect(h.warms).toHaveLength(0);
    const foregroundRow = new OpenRouterRequestStore(h.stores.db).listByChat(chatId).find((row) => row.purpose === "chat");
    expect(foregroundRow).toMatchObject({ generationId: "fg-no-count", cost: "0.01", cacheReadTokens: null });
  } finally { h.service.dispose(); }
});

// A new generation still ends the running series at its start (fix step 6 keeps the rule, Gemini 4
// as on any route): the old episode's pending alarm never fires, and the replacing generation's own
// miss starts nothing.
test("a new generation still ends a running Gemini 4 series at its start", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    await h.send(10_000); // the hit receipt arms the series, due at 70_000
    await drain();
    h.lease();
    h.onWarm(() => { throw new Error("the old series' alarm must not fire past the new generation's start"); });
    h.onForeground(() => h.reply("foreground-miss-2", 0, "0.01"));
    await h.send(40_000); // starts while series 1 runs: it ends here; its own receipt misses
    await drain();
    h.lease();
    await h.visibleThrough(40_000, 600_000);
    expect(h.warms).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
  } finally { h.service.dispose(); }
});

// Moved from the capture path (it replayed retained foreground bytes; result had no cachedTokens; body equaled the old messages): now drives the runtime-injected path the app runs.
test.each([false, true])("manual sends once on Carbon Flex even with auto off or unable to afford a replay (auto %s)", async (warmingEnabled) => {
  const h = await setup(routes[0], { warmingEnabled, warmingLimitMinutes: "1", warmingCaps: { usd: "0.0001", attempts: 1 } });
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

// The runtime ManualActionResult as a const literal; as const keeps each expectation's shape exact against the result union.
const hit = { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 } as const;

// A1.1/A1.4/A1.5 regression rows: a frozen, stale or absent key snapshot no longer gates a manual click
// (owner ruling 2026-12-18); two consecutive clicks each dispatch exactly one warm and settle into the ledger.
test.each([
  { kind: "frozen", observedAt: new Date(origin).toISOString() },
  { kind: "stale", observedAt: new Date(origin - 3_600_000).toISOString() },
  { kind: "absent", observedAt: undefined },
] as const)("two consecutive clicks each dispatch exactly once when the key snapshot is $kind", async ({ kind, observedAt }) => {
  const h = await setup(routes[0], { warmingEnabled: false });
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
  const h = await setup(routes[0], { warmingEnabled: false });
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
  const h = await setup(routes[0], { warmingEnabled: false });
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
  const h = await setup(routes[0], { warmingEnabled: false });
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
  const h = await setup(routes[0], { warmingEnabled: false });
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

// A4.9: a 402 answer goes out once, is never retried, and is the provider's error with the provider's
// message and an unknown cost — never an invented zero; the seat frees for a rotated action id.
test("a 402 refusal is the provider's insufficient-funds error, is not retried, and frees the action for the next click", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    h.onWarm(() => Response.json({ error: { message: "Insufficient credits: add more at https://openrouter.ai/credits" } }, { status: 402, headers: { "Retry-After": "1" } }));
    const first = await h.manualIntent();
    const action = await h.service.startManualReplay(chatId, first);
    const refusal = { outcome: "provider-error", costUsd: null, cachedTokens: null,
      providerError: { status: 402, message: "Insufficient credits: add more at https://openrouter.ai/credits" } } as const;
    expect(await action?.done).toEqual(refusal);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ max_tokens: 1, stream: false });
    await h.clock.jump(600_000); // past any Retry-After — no resubmission
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", cost: null, cacheReadTokens: null })]);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    expect(quota.byPurpose.warm).toMatchObject({ requestCount: 1, knownCount: 0, unknownCount: 1, knownCostUsd: "0" });
    if (quota.manualWarm?.status !== "ready" || !quota.manualWarm.lastResult) throw new Error("Expected the refused action to project ready with its result");
    expect(quota.manualWarm.lastResult).toEqual(refusal); // the provider's error reaches the Quota route
    const next = await h.manualIntent();
    expect(next.actionId).not.toBe(first.actionId);
    h.onWarm(() => h.reply("warm-2"));
    const second = await h.service.startManualReplay(chatId, next);
    expect(await second?.done).toMatchObject(hit);
    expect(h.warms).toHaveLength(2);
  } finally { h.service.dispose(); }
});

// B4.1/B4.3 regression rows: an echo that cannot confirm the pinned route — no tier, no provider, another
// provider, another tier — settles unknown, and the reported cached count and cost stay on the result and
// in the ledger; the warm row never sets the foreground-only pinMismatch flag.
test("an unverifiable route echo settles unknown and keeps the reported cached count and cost", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const settle = async () => (await h.service.startManualReplay(chatId, await h.manualIntent()))?.done;
    // as-const locals: a fresh literal trips the excess-property check against the result union.
    const kept = { outcome: "unknown", costUsd: "0.0009", cachedTokens: 4500 } as const;
    h.onWarm(() => echo({ id: "no-tier", tier: null })); // wire pin is flex; the reply carries no tier at all
    expect(await settle()).toEqual(kept);
    h.onWarm(() => echo({ id: "no-provider", provider: null })); // provider omitted as well
    expect(await settle()).toEqual(kept);
    h.onWarm(() => echo({ id: "other-provider", provider: "Google" })); // a real provider name, but not the pinned endpoint's provider_name
    expect(await settle()).toEqual(kept);
    h.onWarm(() => echo({ id: "other-tier", tier: "default" })); // pin is flex; the echoed default tier contradicts it
    expect(await settle()).toEqual(kept);
    expect(h.warms).toHaveLength(4); // every dispatch went out exactly once; only the classification degraded
    expect(h.rows()).toHaveLength(4);
    for (const row of h.rows()) {
      expect(row.pinMismatch).toBeNull(); // the pin-mismatch flag is foreground-expectation-only
      expect(row.cost).toBe("0.0009");
      expect(row.cacheReadTokens).toBe(4500);
    }
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    expect(quota.byPurpose.warm).toMatchObject({ requestCount: 4, knownCount: 4, unknownCount: 0, knownCostUsd: "0.0036" });
  } finally { h.service.dispose(); }
});

// B4.2/B4.10 regression rows: a second catalogue endpoint with the same provider and tier makes the
// tag-less echo ambiguous → unknown, while the known cost survives the unconfirmed route identity in the
// ledger and the quota sums, and no cache lifetime is invented from it.
test("an ambiguous tag-less echo settles unknown and the known cost survives in ledger and quota sums", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    h.setExtraCatalogue([{ tag: "google-ai-studio/alt/flex", provider_name: routes[0].provider, service_tier: "flex",
      supports_implicit_caching: false, supported_parameters: ["max_tokens"], pricing: {} }]);
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    const unconfirmed = { outcome: "unknown", costUsd: "0.0009", cachedTokens: 4500 } as const;
    expect(await action?.done).toEqual(unconfirmed);
    expect(h.warms).toHaveLength(1); // one dispatch went out; only the classification degraded
    expect(h.rows()).toEqual([expect.objectContaining({ cost: "0.0009", cacheReadTokens: 4500, cacheEventAt: null, cachePolicy: null })]);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    expect(quota.byPurpose.warm).toMatchObject({ requestCount: 1, knownCount: 1, unknownCount: 0, knownCostUsd: "0.0009" });
    expect(quota.cacheEstimate).toBeUndefined();
  } finally { h.service.dispose(); }
});

// B4.4 regression row: zero cached tokens is a miss; usage that reports no cached count — or no usage
// statistics at all — is unknown; a miss is never invented without a reported zero count.
test("zero cached tokens is a miss; absent usage or an absent cached count is unknown", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const settle = async () => (await h.service.startManualReplay(chatId, await h.manualIntent()))?.done;
    const miss = { outcome: "miss", costUsd: "0.0009", cachedTokens: 0 } as const;
    const noStatistics = { outcome: "unknown", costUsd: null, cachedTokens: null } as const;
    const costWithoutCount = { outcome: "unknown", costUsd: "0.0009", cachedTokens: null } as const;
    h.onWarm(() => echo({ id: "zero-cached", cached: 0 }));
    expect(await settle()).toEqual(miss);
    h.onWarm(() => echo({ id: "no-usage", noUsage: true })); // no usage statistics → no cost either
    expect(await settle()).toEqual(noStatistics);
    h.onWarm(() => echo({ id: "no-cached-key", cached: null })); // usage.cost present, cached_tokens key absent
    expect(await settle()).toEqual(costWithoutCount);
    expect(h.rows()).toHaveLength(3);
    expect(h.rows()[1]).toMatchObject({ cost: null, cacheReadTokens: null });
    expect(h.rows()[2]).toMatchObject({ cost: "0.0009", cacheReadTokens: null });
  } finally { h.service.dispose(); }
});

// B4.5/B4.6 regression rows: cached tokens above the reported input and every incomplete completion shape
// of the probe settle unknown; the reported charge is kept in the ledger in full and none counts as a hit.
test("impossible token counts and incomplete completion JSON settle unknown with the reported cost kept", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const settle = async () => (await h.service.startManualReplay(chatId, await h.manualIntent()))?.done;
    const impossible = { outcome: "unknown", costUsd: "0.0009", cachedTokens: 5000 } as const;
    const kept = { outcome: "unknown", costUsd: "0.0009", cachedTokens: 4500 } as const;
    h.onWarm(() => echo({ id: "over-input", input: 100, cached: 5000 }));
    expect(await settle()).toEqual(impossible);
    expect(h.rows()[0]).toMatchObject({ inputTokens: 100, cacheReadTokens: 5000, cost: "0.0009", cacheEventAt: null });
    h.onWarm(() => echo({ id: "empty-choices", choices: [] }));
    expect(await settle()).toEqual(kept);
    h.onWarm(() => echo({ id: "wrong-role", finish: "stop", role: "user" }));
    expect(await settle()).toEqual(kept);
    h.onWarm(() => echo({ id: "tool-calls", toolCalls: true }));
    expect(await settle()).toEqual(kept);
    h.onWarm(() => echo({ omitId: true })); // no generation id → the answer proved no result
    expect(await settle()).toEqual(kept);
    expect(h.warms).toHaveLength(5);
    expect(h.rows()).toHaveLength(5);
    for (const row of h.rows()) expect(row.cost).toBe("0.0009");
  } finally { h.service.dispose(); }
});

// B4.7 regression row: a 429 answer with Retry-After is the provider's error with its message — exactly
// one request, never retried after the clock moves on; Retry-After is not read anywhere.
test("a 429 refusal with Retry-After is a provider error, sent once and never retried", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    h.onWarm(() => Response.json({ error: { message: "Rate limit exceeded for this model" } }, { status: 429, headers: { "Retry-After": "1" } }));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    const refusal = { outcome: "provider-error", costUsd: null, cachedTokens: null,
      providerError: { status: 429, message: "Rate limit exceeded for this model" } } as const;
    expect(await action?.done).toEqual(refusal);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ max_tokens: 1, stream: false });
    await h.clock.jump(1_200_000);
    expect(h.warms).toHaveLength(1); // no automatic resubmission
    expect(h.rows()).toEqual([expect.objectContaining({ cost: null, cacheReadTokens: null, generationId: null })]);
  } finally { h.service.dispose(); }
});

// B4.10/B4.11 regression rows: all five outcomes are distinguishable end to end, each read back through
// the Quota route; the unknown leg's known cost survives the unconfirmed route identity in the ledger.
test("all five outcomes settle distinctly and each reads back through the Quota route", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const read = async () => chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    const lastResult = async () => {
      const quota = await read();
      if (quota.manualWarm?.status !== "ready" || !quota.manualWarm.lastResult) throw new Error("Expected a ready manual action with lastResult");
      return quota.manualWarm.lastResult;
    };
    const settle = async () => {
      const done = await (await h.service.startManualReplay(chatId, await h.manualIntent()))?.done;
      if (!done) throw new Error("The manual action was not accepted");
      return done;
    };
    // not-sent first, on a cold mirror: a failed catalogue lookup sends nothing and records nothing.
    const notSentResult = { outcome: "not-sent", costUsd: null, cachedTokens: null } as const;
    const missResult = { outcome: "miss", costUsd: "0.0009", cachedTokens: 0 } as const;
    const unknownKept = { outcome: "unknown", costUsd: "0.0009", cachedTokens: 4500 } as const;
    const refusedResult = { outcome: "provider-error", costUsd: null, cachedTokens: null,
      providerError: { status: 429, message: "Rate limit exceeded for this model" } } as const;
    h.failLookups(true);
    const notSent = await settle();
    expect(notSent).toEqual(notSentResult);
    expect(await lastResult()).toEqual(notSentResult);
    h.failLookups(false);
    h.onWarm(() => echo({ id: "distinct-hit" }));
    const hitResult = await settle();
    expect(hitResult).toEqual(hit);
    expect(await lastResult()).toEqual(hit);
    h.onWarm(() => echo({ id: "distinct-miss", cached: 0 }));
    const miss = await settle();
    expect(miss).toEqual(missResult);
    expect(await lastResult()).toEqual(missResult);
    // unknown: a second same-provider endpoint past the catalogue window makes the tag-less echo
    // ambiguous — the route identity is unconfirmed, the reported cost is kept (B4.10).
    h.setExtraCatalogue([{ tag: "google-ai-studio/alt/flex", provider_name: routes[0].provider, service_tier: "flex",
      supports_implicit_caching: false, supported_parameters: ["max_tokens"], pricing: {} }]);
    await h.clock.jump(OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS + 1);
    h.onWarm(() => echo({ id: "distinct-unknown" }));
    const unknownOutcome = await settle();
    expect(unknownOutcome).toEqual(unknownKept);
    expect(await lastResult()).toEqual(unknownKept);
    h.onWarm(() => Response.json({ error: { message: "Rate limit exceeded for this model" } }, { status: 429 }));
    const refused = await settle();
    expect(refused).toEqual(refusedResult);
    expect(await lastResult()).toEqual(refusedResult);
    const distinct = new Set([hitResult, miss, unknownOutcome, refused, notSent].map((entry) => JSON.stringify(entry)));
    expect(distinct.size).toBe(5);
    expect(h.warms).toHaveLength(4); // not-sent never opened the transport
    expect(h.rows().map((row) => row.cost)).toEqual(["0.0009", "0.0009", "0.0009", null]);
  } finally { h.service.dispose(); }
});

// The classification no longer waits on a known cost (owner ruling 2026-12-18): a reported cached count
// without any reported cost still classifies, and the null cost reaches the result and the ledger — the
// spend summary counts the request as one of unknown cost, never as zero.
test("a reported cached count without a reported cost still classifies as a hit", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    h.onWarm(() => echo({ id: "costless", cost: null }));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    const costlessHit = { outcome: "hit", costUsd: null, cachedTokens: 4500 } as const;
    expect(await action?.done).toEqual(costlessHit);
    expect(h.rows()).toEqual([expect.objectContaining({ cost: null, cacheReadTokens: 4500 })]);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    expect(quota.byPurpose.warm).toMatchObject({ requestCount: 1, knownCount: 0, unknownCount: 1, knownCostUsd: "0" });
  } finally { h.service.dispose(); }
});

// A4.7's runtime-lane half (the research could only demonstrate it on the capture lane): a reasoning
// burst far above the one-token wire classifies by its reported cached count — no local output estimate
// rejects the provider's statistics (owner ruling 2026-12-18) — and the ledger carries the charge
// exactly as the provider reports it. An answer without usage statistics still proves no result.
test("a reasoning burst classifies by its reported cached count and the ledger keeps the charge in full", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    h.onWarm(() => echo({ id: "reasoning-burst", output: 40 })); // 40 completion tokens far above the old 16-token floor
    const burst = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await burst?.done).toEqual(hit);
    h.onWarm(() => echo({ id: "reasoning-in-limit", output: 5 })); // the in-limit control verifies as well
    const control = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await control?.done).toEqual(hit);
    h.onWarm(() => echo({ id: "no-usage", noUsage: true })); // no usage block → no reported counts → the answer proves no result
    const bare = await h.service.startManualReplay(chatId, await h.manualIntent());
    const noStatistics = { outcome: "unknown", costUsd: null, cachedTokens: null } as const;
    expect(await bare?.done).toEqual(noStatistics);
    expect(h.rows().map((row) => row.cost)).toEqual(["0.0009", "0.0009", null]);
  } finally { h.service.dispose(); }
});

// A 2xx answer whose JSON carries an `error`, and a failure body that is not JSON, are both the
// provider's error — the message is what the shared provider-error body reader returns from the body.
test("a 2xx error envelope and a non-JSON failure body are provider errors with the reader's message", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    h.onWarm(() => Response.json({ error: { code: 503, message: "The upstream provider is temporarily unavailable" } }));
    const first = await h.service.startManualReplay(chatId, await h.manualIntent());
    const envelope = { outcome: "provider-error", costUsd: null, cachedTokens: null,
      providerError: { status: 200, message: "The upstream provider is temporarily unavailable" } } as const;
    expect(await first?.done).toEqual(envelope);
    h.onWarm(() => new Response("upstream connect error or timeout", { status: 502, headers: { "content-type": "text/plain" } }));
    const second = await h.service.startManualReplay(chatId, await h.manualIntent());
    const rawBody = { outcome: "provider-error", costUsd: null, cachedTokens: null,
      providerError: { status: 502, message: "upstream connect error or timeout" } } as const;
    expect(await second?.done).toEqual(rawBody);
    expect(h.warms).toHaveLength(2);
    expect(h.rows().map((row) => row.cost)).toEqual([null, null]);
  } finally { h.service.dispose(); }
});

// C4.5/C4.8: one click costs one keyless catalogue lookup (no Authorization header) plus one billed
// completion on a cold mirror; inside the runtime's window the local snapshot serves the pin with no
// lookup at all; past the window the lookup returns.
test("a click uses the local catalogue inside the window and one keyless lookup outside it", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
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
  const h = await setup(routes[0], { warmingEnabled: false });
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

// C2.2 rewritten (research row C2.2; owner ruling 2026-12-18: "with a matching current prompt, a
// successful manual warm defers the next automatic one; when the saved automatic prompt goes stale,
// the series it belongs to stops"; the report's step 7 adds the replacement): the manual warm
// regenerates the CURRENT swipe, whose prepared body differs from the prompt the replay series
// saved — a hit on that different prompt stops the claimed series, and on an implicit-only Gemini
// route starts a new series for the prompt the click warmed, in the stopped one's place.
test("C2.2 a manual hit on a changed prefix stops the claimed series and starts its own series", async () => {
  const h = await setup(routes[0], { warmingCaps: { usd: null, attempts: 2 } });
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question ".repeat(1000) });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    h.lease(); await h.send(); await h.visibleThrough(0, 260_000);
    h.onWarm(() => h.reply("manual", 4500));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject({ outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 });
    await drain(); // the replacement series' limits continuation stands before the clock moves on
    // The premise: the manual warm sent the current swipe, not the prompt the series saved.
    const manualBody = h.warms[0]?.body;
    if (!isRecord(manualBody)) throw new Error("Expected the manual warm body");
    expect(manualBody.messages).not.toEqual(messages);
    // The stale saved prompt stopped the claimed series; the hit's new series carries the manual
    // prompt — its first read leaves one interval after the hit and its body is the click's body.
    h.onWarm(() => h.reply("after-manual-hit"));
    await h.visibleThrough(260_000, 529_999);
    expect(h.warms).toHaveLength(1);
    await h.clock.jump(530_000);
    expect(h.warms.map(({ at }) => at)).toEqual([260_000, 530_000]);
    expect(h.warms[1]?.bytes).toBe(h.warms[0]?.bytes);
    // The old prompt never returned: nothing was ever dispatched on the captured prefix.
    const restarted = h.warms[1]?.body;
    if (!isRecord(restarted)) throw new Error("Expected the restarted warm body");
    expect(restarted.messages).not.toEqual(messages);
  } finally { h.service.dispose(); }
});

// C2.4 pinned on the runtime path (research row C2.4; owner ruling 2026-12-18): a manual miss stops
// the claimed series — no further attempt, no new series — and the manual row stays unstamped.
// ─── Fix step 7: a manual hit starts the Gemini 4 series ─────────────────────
//
// The report's step 7 (the supervisor's recorded reading): a cache established by hand must not
// expire while the user writes the next reply — on an implicit-only Gemini route a manual hit
// starts a series for the prompt the click warmed. The click itself is never repeated; every later
// read goes through attemptReplay with the carried authority hash and history stamp, the limits,
// the lease and the stop rule.

// Rewritten from the pre-change characterization ("today a manual hit with no series running
// starts nothing"): the hit starts the series — the click is never followed by a second request,
// the first read leaves one replay delay after the hit, and that read is a hit.
test("a manual hit with no series running starts the Gemini 4 series one interval after the hit", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-hit"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    await drain(); // the mint's limits continuation stands before the injected clock moves on
    expect(h.warms).toHaveLength(1);
    h.onWarm(() => h.reply("automatic"));
    await h.visibleThrough(0, 59_999);
    expect(h.warms).toHaveLength(1); // the click itself is never followed by a second request
    await h.clock.jump(60_000);
    expect(h.warms.map(({ at }) => at)).toEqual([0, 60_000]);
    expect(h.rows().map((row) => row.generationId)).toEqual(["manual-hit", "automatic"]);
    expect(h.rows()[1]).toMatchObject({ purpose: "warm", cost: "0.0009", cacheReadTokens: 4500, cacheEventAt: null });
  } finally { h.service.dispose(); }
});

// The staleness checks ride the carried authority hash and history stamp (the report's step 7):
// a history change between the hit and the first read ends the new series with no request.
test("a history change between the manual hit and the first read ends the new series with no request", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-hit"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    await drain(); // the mint's limits continuation stands before the injected clock moves on
    const earlier = (await h.stores.messages.getMessages(branchId))[0];
    if (!earlier) throw new Error("Expected an earlier message to edit");
    await h.stores.messages.editMessage(earlier.id, "Edited after the hit");
    h.onWarm(() => { throw new Error("no automatic warm may leave on a stale history stamp"); });
    await h.visibleThrough(0, 300_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
    await h.clock.jump(400_000); // no next attempt either: the series itself is stopped
    h.lease();
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// The same for a change of the prompt inputs the authority covers (the report's step 7): the
// carried hash goes stale and the new series ends before anything is sent.
test("a prompt-input change between the manual hit and the first read ends the new series with no request", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-hit"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    await drain(); // the mint's limits continuation stands before the injected clock moves on
    const persona = (await h.stores.personas.listAll()).find((item) => item.defaultForNewChats);
    if (!persona) throw new Error("Expected the default persona");
    await h.stores.personas.update(persona.id, { description: "Changed persona after the hit" });
    h.onWarm(() => { throw new Error("no automatic warm may leave on a stale authority hash"); });
    await h.visibleThrough(0, 300_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
    await h.clock.jump(400_000); // no next attempt either: the series itself is stopped
    h.lease();
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// The mint requires a live lease (the report's step 7: created only while a lease is live and the
// limits resolve): without one the click still dispatches but starts no series.
test("with no live lease a manual hit starts no series", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.onWarm(() => h.reply("manual-hit-no-lease"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    h.onWarm(() => { throw new Error("no series may start without a live lease"); });
    await h.visibleThrough(0, 300_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// Warming off does not resolve the limits the mint reads as for any episode: the hit starts no
// series even with a live lease.
test("with warming limits that do not resolve a manual hit starts no series", async () => {
  const h = await setup(routes[0], { warmingEnabled: false, warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-hit-no-limits"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    await drain(); // the mint's own stop (no limits) stands before the injected clock moves on
    h.onWarm(() => { throw new Error("no series may start with warming off"); });
    await h.visibleThrough(0, 300_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// The new series honors the automatic limits (the report's step 7): the request cap counts the
// series' own reads — the click is the anchor, not an attempt.
test("the manual-hit series honors its request cap", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60, warmingCaps: { usd: null, attempts: 2 } });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-hit"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    await drain(); // the mint's limits continuation stands before the injected clock moves on
    h.onWarm(() => h.reply(`capped-${h.warms.length}`));
    await h.visibleThrough(0, 130_000);
    expect(h.warms.map(({ at }) => at)).toEqual([0, 60_000, 120_000]);
    await h.visibleThrough(130_000, 400_000);
    expect(h.warms).toHaveLength(3);
  } finally { h.service.dispose(); }
});

// The spend limit refuses a read that fits alone but not with what the series already spent.
test("the manual-hit series honors its spend limit", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60, warmingCaps: { usd: "0.015", attempts: null } });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-hit"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    await drain(); // the mint's limits continuation stands before the injected clock moves on
    h.onWarm(() => h.reply(`spend-${h.warms.length}`, 4500, "0.006"));
    await h.visibleThrough(0, 70_000); // the 0.0111 reservation fits the 0.015 cap alone
    expect(h.warms.map(({ at }) => at)).toEqual([0, 60_000]);
    await h.visibleThrough(70_000, 400_000); // 0.006 spent + 0.0111 reservation > 0.015
    expect(h.warms).toHaveLength(2);
  } finally { h.service.dispose(); }
});

// The time limit counts from the hit (the report's step 7): a two-minute window from the click
// admits the one-interval read and nothing at or past the window's end.
test("the manual-hit series honors its time limit counted from the hit", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60, warmingLimitMinutes: "2" });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-hit"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    await drain(); // the mint's limits continuation stands before the injected clock moves on
    h.onWarm(() => h.reply("in-window"));
    await h.visibleThrough(0, 70_000); // the read at 60s sits inside the window ending at 120s
    expect(h.warms.map(({ at }) => at)).toEqual([0, 60_000]);
    h.onWarm(() => { throw new Error("no read may run at or past the window's end"); });
    await h.visibleThrough(70_000, 400_000); // due at 120s == the window end: the series stops
    expect(h.warms).toHaveLength(2);
  } finally { h.service.dispose(); }
});

// The warm batch's rule stands (the report's step 7): only a hit starts a series — a manual miss
// with no series running starts nothing.
test("a manual miss with no series running starts nothing", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-miss", 0));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject({ outcome: "miss", costUsd: "0.0009", cachedTokens: 0 });
    h.onWarm(() => { throw new Error("no series may start from a manual miss"); });
    await h.visibleThrough(0, 300_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// The hit rule scopes to Gemini 4 (fix step 6's rule, kept): on the OpenAI replay route a manual
// hit with no series running still changes nothing.
test("a manual hit with no series running changes nothing on the OpenAI replay route", async () => {
  const h = await setup(routes[2], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    h.onWarm(() => h.reply("manual-hit-openai"));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject(hit);
    h.onWarm(() => { throw new Error("no series may start on a non-Gemini replay route"); });
    await h.visibleThrough(0, 300_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
  } finally { h.service.dispose(); }
});

test("C2.4 a manual miss stops an already scheduled observational replay", async () => {
  const h = await setup(routes[0], { warmingCaps: { usd: null, attempts: 2 } });
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question ".repeat(1000) });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    h.lease(); await h.send(); await h.visibleThrough(0, 260_000);
    h.onWarm(() => h.reply("manual", 0));
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await action?.done).toMatchObject({ outcome: "miss", costUsd: "0.0009", cachedTokens: 0 });
    h.onWarm(() => h.reply("automatic"));
    await h.visibleThrough(260_000, 800_000);
    expect(h.warms).toHaveLength(1);
    expect(h.warms.map(({ at }) => at)).toEqual([260_000]);
    expect(h.rows()[0]).toMatchObject({ generationId: "manual", cacheEventAt: null });
  } finally { h.service.dispose(); }
});

test("OFF does not abort an accepted manual shot, but foreground cancels it and preserves a late observed charge", async () => {
  const h = await setup(routes[0], {});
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

// Moved from the capture path (it needed a foreground send to mint a capture): the runtime path offers the action cold from live chat state, and a refusal is the provider's error with an unknown cost.
test("a manual capacity refusal is the provider's error with an unknown cost and is never retried", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe("Current question");
    h.onWarm(() => Response.json({ error: { message: "Provider capacity exceeded, retry later" } }, { status: 503, headers: { "Retry-After": "1" } }));
    const first = await h.manualIntent();
    const action = await h.service.startManualReplay(chatId, first);
    const refusal = { outcome: "provider-error", costUsd: null, cachedTokens: null,
      providerError: { status: 503, message: "Provider capacity exceeded, retry later" } } as const;
    expect(await action?.done).toEqual(refusal);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ max_tokens: 1, stream: false });
    await h.clock.jump(600_000); // past any Retry-After — no resubmission
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", cost: null, cacheReadTokens: null, generationId: null })]);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    expect(quota.byPurpose.warm).toMatchObject({ requestCount: 1, knownCount: 0, unknownCount: 1, knownCostUsd: "0" });
    const next = await h.manualIntent();
    expect(next.actionId).not.toBe(first.actionId);
    h.onWarm(() => h.reply("warm-after-refusal"));
    const second = await h.service.startManualReplay(chatId, next);
    expect(await second?.done).toMatchObject(hit);
    expect(h.warms).toHaveLength(2);
  } finally { h.service.dispose(); }
});

// Moved from the capture path (it needed a foreground send to mint a capture): the runtime path offers the action cold, and its deadline result carries cachedTokens null.
test("the manual wall deadline settles a stuck flex action without retry", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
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
  const h = await setup(routes[0], { warmingEnabled: mode !== "off", ...(mode === "expired" ? { warmingLimitMinutes: "1" } : {}) });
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
    // The 202 carries the server's own manual deadline, and the client arms its backstop cancel
    // from the wire (the supervisor's acceptance reading, 2026-12-18 batch report; the owner ruled
    // a hung request cancelled from the client side, 2026-12-18), so the body is the action id
    // plus FLEX_BUDGET_MS.
    expect(await response.json()).toEqual({ actionId: ready.intent.actionId, deadlineMs: FLEX_BUDGET_MS });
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

// ─── A2 on the runtime path: a hung manual warm owns nothing past its abort ──

const deadlineResult = { outcome: "unknown", costUsd: null, cachedTokens: null } as const;

// A2.1/A2.6/A2.7 (research rows): a transport that ignores abort ends at the 600 s deadline — the
// action settles unknown, the quota reads ready and not busy, a second click is accepted and
// dispatches while the first transport is still parked, and the parked reply settles exactly once
// under the first request and its branch without touching the second click's result. The clock moves
// on by hours afterwards and nothing is resubmitted (A2.8).
test("A2.1/A2.6/A2.7 the deadline frees a parked manual warm at once; the late reply settles once and touches no other result", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const first = await h.manualIntent();
    expect((await h.postManual(first)).status).toBe(202);
    await posted.promise;
    expect(h.warms[0]?.signal?.aborted).toBe(false);
    expect(chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json()).manualWarm).toEqual({ status: "pending", intent: first });
    await h.clock.jump(600_000);
    expect(h.warms[0]?.signal?.aborted).toBe(true);
    // The ledger row exists from dispatch; the action freed at the deadline, transport still parked.
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", chatId, branchId, cost: null, freeAttempt: false })]);
    const freed = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (freed.manualWarm?.status !== "ready" || !freed.manualWarm.lastResult) throw new Error("Expected the action to be ready with its deadline result");
    expect(freed.manualWarm.lastResult).toEqual(deadlineResult);
    expect(freed.manualWarm.intent.actionId).not.toBe(first.actionId);
    // A second click is accepted and dispatches while the first transport is still parked.
    const secondPosted = Promise.withResolvers<void>();
    h.onWarm(() => { secondPosted.resolve(); return h.reply("warm-second"); });
    const second = await h.manualIntent();
    expect((await h.postManual(second)).status).toBe(202);
    await secondPosted.promise;
    expect(h.warms).toHaveLength(2);
    const secondSettled = h.waitFor(async () => h.rows().length === 2 && h.rows()[1]?.cost !== null);
    await secondSettled;
    let quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (quota.manualWarm?.status !== "ready" || !quota.manualWarm.lastResult) throw new Error("Expected the second click's result");
    const secondResult = quota.manualWarm.lastResult;
    expect(secondResult).toEqual({ outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 });
    // The parked first transport answers late: exactly one charge under the original request and branch.
    const lateSettled = h.waitFor(async () => h.rows()[0]?.cost !== null);
    parked.resolve(h.reply("late-first"));
    await lateSettled;
    expect(h.warms).toHaveLength(2); // the clock may move on: nothing resubmitted (A2.8)
    expect(h.rows()).toEqual([
      expect.objectContaining({ purpose: "warm", chatId, branchId, generationId: "late-first", cost: "0.0009", cacheReadTokens: 4500 }),
      expect.objectContaining({ purpose: "warm", chatId, branchId, generationId: "warm-second", cost: "0.0009" }),
    ]);
    await h.clock.jump(1_800_000);
    expect(h.warms).toHaveLength(2);
    quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (quota.manualWarm?.status !== "ready" || !quota.manualWarm.lastResult) throw new Error("Expected the second click's result to stand");
    expect(quota.manualWarm.lastResult).toEqual(secondResult); // the late reply touched no other result
    expect(quota.byPurpose.warm).toMatchObject({ requestCount: 2, knownCostUsd: "0.0018" });
  } finally { h.service.dispose(); }
});

// A2.3 (research row): foreground work takes priority — it ends the parked manual warm and enters
// without the old five-second join, and once the foreground finishes the quota is not busy while the
// transport stays parked. The late charge settles once in the ledger.
test("A2.3 foreground ends a parked manual warm at once and the quota frees when the foreground finishes", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const first = await h.manualIntent();
    const action = await h.service.startManualReplay(chatId, first);
    if (!action) throw new Error("The manual action was not accepted");
    await posted.promise;
    let entered = false;
    const next = h.foreground(() => { entered = true; }); // no clock jump: the released flight holds nothing
    expect(h.warms[0]?.signal?.aborted).toBe(true);
    expect(await action.done).toEqual(deadlineResult);
    await next;
    expect(entered).toBe(true);
    expect(h.service.manualReplayBusy(chatId)).toBe(false);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (quota.manualWarm?.status !== "ready") throw new Error("Expected a fresh ready offer after the foreground");
    expect(quota.manualWarm.lastResult).toBeUndefined(); // the cancelled entry keeps no receipt line
    expect(h.warms).toHaveLength(1);
    const lateSettled = h.waitFor(async () => h.rows()[0]?.cost !== null);
    parked.resolve(h.reply("late-foreground"));
    await lateSettled;
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", chatId, branchId, generationId: "late-foreground", cost: "0.0009" })]);
    await h.clock.jump(1_800_000); // A2.8: nothing resubmitted
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// A2.4 (research row): a branch switch ends the old branch's parked warm; the new branch's quota is
// ready at once, and the late charge lands under the original branch's row, never on the new branch's
// result.
test("A2.4 a branch switch ends the old branch's parked warm; the new branch frees at once and the late charge stays on the original branch", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const branch2 = "branch-2";
    await h.seedBranch(branch2);
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const first = await h.manualIntent();
    const action = await h.service.startManualReplay(chatId, first);
    if (!action) throw new Error("The manual action was not accepted");
    await posted.promise;
    await h.stores.chats.activateBranch(chatId, branch2);
    h.service.invalidateChat(chatId); // the chat adapter wraps activateBranch in invalidateWarm
    expect(h.warms[0]?.signal?.aborted).toBe(true);
    expect(await action.done).toEqual(deadlineResult);
    expect(h.service.manualReplayBusy(chatId)).toBe(false);
    const fresh = chatOpenRouterQuotaRecordSchema.parse(await (await h.quotaFor(branch2)).json());
    if (fresh.manualWarm?.status !== "ready") throw new Error("Expected the new branch's action to be ready at once");
    expect(fresh.manualWarm.lastResult).toBeUndefined();
    expect(h.warms).toHaveLength(1);
    const lateSettled = h.waitFor(async () => h.rows()[0]?.cost !== null);
    parked.resolve(h.reply("late-branch"));
    await lateSettled;
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", chatId, branchId, generationId: "late-branch", cost: "0.0009",
      cacheReadTokens: 4500, providerProfileId: h.profile.id, freeAttempt: false })]);
    await h.clock.jump(1_800_000); // A2.8: nothing resubmitted
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
    const after = chatOpenRouterQuotaRecordSchema.parse(await (await h.quotaFor(branch2)).json());
    if (after.manualWarm?.status !== "ready") throw new Error("Expected the new branch's action to stay ready");
    expect(after.manualWarm.lastResult).toBeUndefined(); // the late charge is never the new branch's result
  } finally { h.service.dispose(); }
});

// The user's cancel before dispatch (owner ruling 2026-12-18): the request ends not sent, nothing
// leaves, no ledger row, the button is free at once.
test("the cancel route before dispatch answers not sent: nothing leaves, no ledger row, the button is free", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const first = await h.manualIntent();
    await h.clock.jump(OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS + 1); // force a real lookup the gate can park
    const gate = h.holdLookups();
    expect((await h.postManual(first)).status).toBe(202);
    await gate.waited; // the click is parked at its catalogue lookup, before any dispatch
    const stopped = await (await h.postStop(first)).json();
    expect(stopped).toEqual({ actionId: first.actionId, outcome: "not-sent" });
    gate.open();
    await h.clock.jump(600_000);
    expect(h.warms).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (quota.manualWarm?.status !== "ready") throw new Error("Expected the button to be free");
    expect(quota.manualWarm.lastResult).toEqual({ outcome: "not-sent", costUsd: null, cachedTokens: null });
    expect(quota.manualWarm.intent.actionId).not.toBe(first.actionId);
    await h.clock.jump(1_800_000); // A2.8: nothing resubmitted
    expect(h.warms).toHaveLength(0);
  } finally { h.service.dispose(); }
});

// The user's cancel after dispatch (owner ruling 2026-12-18): the outcome is cancelled, the button is
// free at once, and the late charge is in the ledger exactly once and nowhere else.
test("the cancel route after dispatch answers cancelled, frees the button at once, and the late charge stays in the ledger alone", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const first = await h.manualIntent();
    expect((await h.postManual(first)).status).toBe(202);
    await posted.promise;
    expect(h.warms[0]?.signal?.aborted).toBe(false);
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", chatId, branchId, cost: null, freeAttempt: false })]);
    const stopped = await (await h.postStop(first)).json();
    expect(stopped).toEqual({ actionId: first.actionId, outcome: "cancelled" });
    expect(h.warms[0]?.signal?.aborted).toBe(true);
    const freed = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (freed.manualWarm?.status !== "ready" || !freed.manualWarm.lastResult) throw new Error("Expected the button to be free after the cancel");
    expect(freed.manualWarm.lastResult).toEqual({ outcome: "cancelled", costUsd: null, cachedTokens: null });
    expect(freed.manualWarm.intent.actionId).not.toBe(first.actionId);
    expect(h.warms).toHaveLength(1); // the transport is still parked
    const lateSettled = h.waitFor(async () => h.rows()[0]?.cost !== null);
    parked.resolve(h.reply("late-cancelled"));
    await lateSettled;
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", chatId, branchId, generationId: "late-cancelled", cost: "0.0009",
      cacheReadTokens: 4500 })]);
    await h.clock.jump(1_800_000); // A2.8: nothing resubmitted
    expect(h.warms).toHaveLength(1);
    const after = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (after.manualWarm?.status !== "ready" || !after.manualWarm.lastResult) throw new Error("Expected the cancel result to stand");
    expect(after.manualWarm.lastResult).toEqual({ outcome: "cancelled", costUsd: null, cachedTokens: null }); // never shown as another result
    expect(after.byPurpose.warm).toMatchObject({ requestCount: 1, knownCostUsd: "0.0009" });
  } finally { h.service.dispose(); }
});

// A cancel that matches nothing — no pending action, another action id, another branch — answers 409
// and leaves the running action untouched; a malformed body is a validation error (HTTP 400, the
// production kind→status mapping this harness mirrors).
test("a cancel that matches nothing answers 409 and leaves the running action untouched; a malformed body is a validation error", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const stray = { actionId: crypto.randomUUID(), requestId: "absent", branchId, profileId: h.profile.id, model: routes[0].model, route: routes[0].tag };
    expect((await h.postStop(stray)).status).toBe(409); // no pending action at all
    expect((await h.postStop({ ...stray, actionId: "not-a-uuid" })).status).toBe(400);
    expect((await h.postStop({ ...stray, extra: "not allowed" })).status).toBe(400);
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const first = await h.manualIntent();
    expect((await h.postManual(first)).status).toBe(202);
    await posted.promise;
    expect((await h.postStop({ ...first, actionId: crypto.randomUUID() })).status).toBe(409); // another action id
    expect((await h.postStop({ ...first, branchId: "another-branch" })).status).toBe(409); // another branch
    expect(h.warms[0]?.signal?.aborted).toBe(false); // the running action is untouched
    expect(chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json()).manualWarm).toEqual({ status: "pending", intent: first });
    const stopped = await (await h.postStop(first)).json();
    expect(stopped).toEqual({ actionId: first.actionId, outcome: "cancelled" }); // the matching cancel still works
  } finally { h.service.dispose(); }
});

// ─── B1 on the runtime path: which prompts a manual warm can reproduce ──────
//
// The manual warm sends what an ordinary generation sends from the chat (owner
// ruling 2026-12-18; ORR-107, 2026-12-23: attachments included). A compatible
// text prefill rides as the trailing assistant message; an attachment anywhere on
// the branch rides as the part the generation's body carries; whatever cannot be
// reproduced correctly is still refused unsent, with nothing stripped, no extra generation.

type Harness = Awaited<ReturnType<typeof setup>>;
/** 1x1 PNG bytes the B1.8 warm loads through the factory's asset loader; re-encoded (jpeg) deterministically. */
const FIXTURE_PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

/** Top-level key diff of two wire bodies (sorted, stable) — the B2 parity reader. */
function diffKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key])).sort();
}

/** A crafted intent for a chat whose action is withheld: well-formed enough for the
 *  route's schema, matching no entry — every withheld case must answer 409 for it. */
function ghostIntentFor(h: Harness): ChatOpenRouterManualWarmIntent {
  return { actionId: crypto.randomUUID(), requestId: "msg-ghost", branchId, profileId: h.profile.id, model: routes[0].model, route: routes[0].tag };
}

/** An ordinary non-streaming regeneration from the same state, through the real
 *  orchestrator and the real executor (the B2 parity harness). The executor
 *  resolves a direct-proxy transport to the ambient fetch, so the ambient fetch
 *  is the seam; the file-level beforeEach/afterAll restore it either way. */
async function ordinarySwipeBody(h: Harness, messageId: string): Promise<Record<string, unknown>> {
  const runtime = h.runtime;
  if (!runtime) throw new Error("The parity harness needs the runtime-injected fixture");
  const profiles = createProviderProfileService(h.stores.providers, h.stores.proxies);
  const orchestrator = new LiveChatOrchestrator(runtime.chatRuntime, runtime.chatApp, new ProviderOrchestrator(profiles),
    new EventBus(), (chatId) => runtime.resolveChatModeStrategy(brandId<ChatId>(chatId)));
  const profile = await h.stores.providers.getById(h.profile.id);
  if (!profile) throw new Error("Missing fixture profile");
  const swipes: Record<string, unknown>[] = [];
  globalThis.fetch = testFetch(async (url, init) => {
    if (String(url).endsWith("/endpoints")) {
      return Response.json({ data: { id: routes[0].model, endpoints: [{ tag: routes[0].tag, provider_name: routes[0].provider,
        service_tier: routes[0].tier, supports_implicit_caching: false,
        supported_parameters: ["max_tokens", "reasoning"],
        pricing: { prompt: routes[0].prompt, completion: routes[0].completion, internal_reasoning: routes[0].completion,
          input_cache_read: routes[0].read, input_cache_write: routes[0].write } }] } });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    swipes.push(body);
    return Response.json({ id: `swipe-${swipes.length}`, provider: routes[0].provider, service_tier: routes[0].tier,
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "Fresh reply" } }],
      usage: { prompt_tokens: 100, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 }, cost: "0.0002" } });
  });
  try {
    await orchestrator.regenerateMessage({ chatId: brandId<ChatId>(chatId), profile, model: routes[0].model, messageId });
  } finally {
    globalThis.fetch = previousFetch;
  }
  const body = swipes[0];
  if (!body) throw new Error("No regeneration request was captured");
  return body;
}

// B1.6 rewritten (research row B1.6; owner ruling 2026-12-18): with the preset's
// assistantPrefix set the action is ready, one click dispatches exactly one warm,
// its body ends with the trailing assistant message and is byte-identical to the
// swipe's, and the two bodies differ at top level only by max_tokens and stream.
// Nothing is removed from the request to make the warm possible.
test("B1.6 a text prefill rides the warm as the trailing assistant message, byte-identical to the swipe", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    const preset = await h.stores.presets.ensureDefault();
    await h.stores.presets.update(preset.id, { assistantPrefix: " Prefilled continuation" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Current question" });
    const target = await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    const offered = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (offered.manualWarm?.status !== "ready") throw new Error("Expected the prefill swipe to offer the action");
    expect(h.warms).toHaveLength(0);
    const posted = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    expect((await h.postManual(offered.manualWarm.intent)).status).toBe(202);
    await posted.promise;
    expect(h.warms).toHaveLength(1);
    const warm = h.warms[0]?.body;
    if (!isRecord(warm) || !Array.isArray(warm.messages) || warm.messages.length === 0) throw new Error("Expected the captured warm body");
    expect(warm.messages[warm.messages.length - 1]).toEqual({ role: "assistant", content: " Prefilled continuation" });
    expect(h.warms[0]!.bytes).toContain(" Prefilled continuation");
    expect(reusableWarmText(warm, true)).toBe(true);
    expect(h.rows()).toEqual([expect.objectContaining({ purpose: "warm", chatId, branchId, cost: null, freeAttempt: false })]);
    const swipe = await ordinarySwipeBody(h, target.id);
    expect(JSON.stringify(warm.messages)).toBe(JSON.stringify(swipe.messages));
    expect(diffKeys(warm, swipe)).toEqual(["max_tokens", "stream"]);
    expect(warm.max_tokens).toBe(1);
    expect(warm.stream).toBe(false);
    pending.resolve(h.reply("warm-prefill"));
    await h.waitFor(async () => h.rows()[0]?.cost !== null);
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// B1.8 rewritten (research row B1.8; ORR-107, owner ruling 2026-12-23: the warm is the
// request the generation sends, attachments included): an attachment anywhere on the
// branch — a message row or a selected variant of one — no longer withholds the action;
// the readiness read offers it, one click dispatches one warm, its body carrying the image part.
test("B1.8 an attachment on the branch offers the action and the warm carries the image part", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    const attachment = JSON.stringify([{ id: "att-1", assetId: "asset-1", type: "image", name: "pic.png", mimeType: "image/png", sizeBytes: FIXTURE_PNG.length }]);
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "What is this?", attachmentsJson: attachment });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    const offered = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (offered.manualWarm?.status !== "ready") throw new Error("Expected the attachment branch to offer the action");
    const posted = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    expect((await h.postManual(offered.manualWarm.intent)).status).toBe(202);
    await posted.promise;
    expect(h.warms).toHaveLength(1);
    const warm = h.warms[0]?.body;
    if (!isRecord(warm) || !Array.isArray(warm.messages)) throw new Error("Expected the captured warm body");
    // The row's image rides as the adapter's own serialized part — the same text + image_url
    // content the generation's body carries (the jpeg data URL).
    expect(warm.messages[warm.messages.length - 1]).toEqual({ role: "user", content: [
      { type: "text", text: "What is this?" },
      { type: "image_url", image_url: { url: expect.stringMatching(/^data:image\/jpeg;base64,/) } }] });
    pending.resolve(h.reply("warm-attachment"));
    await h.waitFor(async () => h.rows().length === 1 && h.rows()[0]?.cost !== null);
    expect(h.warms).toHaveLength(1);
    // The old pin's variant half, to the new truth: an attachment on a message's SELECTED
    // variant rides the same way — offered on the next read, carried on the click.
    const user = await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "And this?" });
    const selected = await h.stores.messages.getSelectedVariant(user.id);
    if (!selected) throw new Error("Missing the selected variant");
    await h.stores.messages.updateVariantAttachments(selected.id, attachment);
    const next = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (next.manualWarm?.status !== "ready") throw new Error("Expected the variant attachment to offer the action");
    h.onWarm(() => h.reply("warm-variant"));
    expect((await h.postManual(next.manualWarm.intent)).status).toBe(202);
    await h.waitFor(async () => h.rows().length === 2 && h.rows()[1]?.cost !== null);
    expect(h.warms).toHaveLength(2);
    expect(h.warms[1]!.bytes).toContain("And this?");
  } finally { h.service.dispose(); }
});

// B1.7 pinned (research row B1.7): a stored RP tool history warms deliberately —
// the assembly drops the tool structure before the guard in BOTH lanes — and the
// warm body carries no tool role and no tool marker, byte-identical to the next swipe.
test("B1.7 a tool history warms once with no tool role or marker, identically to the next swipe", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "assistant", content: "",
      toolCallsJson: JSON.stringify([{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { q: "TOOL_INPUT_MARKER" } }]) });
    await h.stores.messages.addMessage({ chatId, branchId, role: "tool", authorType: "assistant", toolCallId: "call-1",
      content: JSON.stringify({ toolName: "lookup", output: "TOOL_OUTPUT_MARKER" }) });
    const target = await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Final answer" });
    const offered = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (offered.manualWarm?.status !== "ready") throw new Error("Expected the tool history to offer the action");
    h.onWarm(() => h.reply("warm-tool-history"));
    expect((await h.postManual(offered.manualWarm.intent)).status).toBe(202);
    await h.waitFor(async () => h.rows().length === 1 && h.rows()[0]?.cost !== null);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]!.bytes).not.toContain("TOOL_INPUT_MARKER");
    expect(h.warms[0]!.bytes).not.toContain("TOOL_OUTPUT_MARKER");
    expect(h.warms[0]!.bytes).not.toContain('"tool"');
    const warm = h.warms[0]?.body;
    if (!isRecord(warm)) throw new Error("Expected the captured warm body");
    const swipe = await ordinarySwipeBody(h, target.id);
    expect(JSON.stringify(warm.messages)).toBe(JSON.stringify(swipe.messages));
    expect(reusableWarmText(warm, true)).toBe(true);
  } finally { h.service.dispose(); }
});

// B1.10 rewritten (research row B1.10; ORR-107, owner ruling 2026-12-23: the warm is
// the request the generation sends): the wire allowlist refuses any unknown request
// field, message field or content-part shape outright — an unknown shape leaves the
// warm unsent after the click, with nothing stripped and nothing partially understood.
test("B1.10 the allowlist refuses unknown request fields and unknown part shapes outright", () => {
  const base = { model: routes[0].model, messages: [{ role: "user", content: "hi" }], max_tokens: 1 };
  expect(reusableWarmText(base, true)).toBe(true);
  expect(reusableWarmText({ ...base, logit_bias: { "x": 1 } }, true)).toBe(false);
  expect(reusableWarmText({ ...base, new_future_field: {} }, true)).toBe(false);
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: "hi", new_future_field: {} }] }, true)).toBe(false);
  expect(reusableWarmText({ ...base, messages: [{ role: "assistant", content: "hi", reasoning: "thought" }] }, true)).toBe(false);
  expect(reusableWarmText({ ...base, messages: [{ role: "tool", content: [{ type: "tool-result" }] }] }, true)).toBe(false);
  expect(reusableWarmText({ ...base, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }, true)).toBe(true);
  expect(reusableWarmText({ ...base, reasoning: { effort: "low" } }, true)).toBe(true);
  expect(reusableWarmText({ ...base, reasoning: { effort: "low" } }, false)).toBe(false);
});

// B1.11 pinned (research row B1.11) plus the chat record's own mode: a profile in
// completion mode and a chat whose record is not the roleplay one each carry a NAMED absence
// since ORR-108 (owner ruling 2026-12-23: a refusal always names its cause and what to do next) —
// the answers are one read the scope already makes, caught before any click, and nothing leaves.
// Rewritten from "each offer no action" (manualWarm undefined, getManualReplay undefined): the
// boundary is unchanged, the answer now names why.
test("B1.11 a completion-mode profile and a non-roleplay chat each name their absence; nothing leaves", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    expect(chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json()).manualWarm?.status).toBe("ready");
    const stale = await h.manualIntent();
    await h.stores.providers.update(h.profile.id, { generationMode: "completion" });
    expect(chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json()).manualWarm).toEqual({ status: "unavailable", reason: "unsupported-profile" });
    expect((await h.postManual(stale)).status).toBe(409);
    // The chat record's own kind: a non-roleplay chat names that instead.
    const coChatId = "chat-co";
    const coBranchId = "branch-co";
    const timestamp = new Date(origin).toISOString();
    h.stores.db.insert(chats).values({ id: coChatId, characterId: "character", activeBranchId: coBranchId, title: coChatId, mode: CHAT_MODE.coauthor, createdAt: timestamp, updatedAt: timestamp }).run();
    h.stores.db.insert(chatBranches).values({ id: coBranchId, chatId: coChatId, label: "Branch", createdAt: timestamp }).run();
    await h.stores.messages.addMessage({ chatId: coChatId, branchId: coBranchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId: coChatId, branchId: coBranchId, role: "assistant", authorType: "character", content: "Answer" });
    const coQuota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quotaForChat(coChatId, coBranchId)).json());
    expect(coQuota.manualWarm).toEqual({ status: "unavailable", reason: "non-rp-chat" });
    expect(await h.service.getManualReplay(coChatId, coBranchId)).toEqual({ unavailable: "non-rp-chat" });
    expect(h.warms).toHaveLength(0);
    expect(h.completionsPosts()).toBe(0);
    expect(h.rows()).toHaveLength(0);
  } finally { h.service.dispose(); }
});

// B1.12 rewritten into the map it describes (research row B1.12; owner ruling
// 2026-12-23 on the follow-up: the warm is available wherever an ordinary generation can be
// sent from the chat, so a branch that carries no reply behind the action warms the ordinary
// reply's prompt): named before the click — completion mode answers its absence since ORR-108
// (rewritten from a bare silence: the boundary — caught before the click, nothing leaves — is
// unchanged); a deliberate warm, refused nowhere — empty branch, pending user turn, deleted
// tail, greeting-only, plain tail, reasoning tail, tool history, text prefill, attachment on
// the branch (ORR-107: the image part rides); only after the click — a hypothetical future
// unknown SDK field (unit-proven by the B1.10 pin above). Nothing is ever stripped to make a
// warm possible.
const withheldCases: { name: string; arrange: (h: Harness) => Promise<void> }[] = [
  {
    name: "completion mode",
    arrange: async (h) => {
      await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
      await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
      await h.stores.providers.update(h.profile.id, { generationMode: "completion" });
    },
  },
];

test.each(withheldCases)("B1.12 named before the click: $name", async ({ arrange }) => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await arrange(h);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    expect(quota.manualWarm).toEqual({ status: "unavailable", reason: "unsupported-profile" });
    expect(await h.service.getManualReplay(chatId, branchId)).toEqual({ unavailable: "unsupported-profile" });
    expect((await h.postManual(ghostIntentFor(h))).status).toBe(409);
    expect(h.warms).toHaveLength(0);
    expect(h.completionsPosts()).toBe(0);
    expect(h.rows()).toHaveLength(0);
  } finally { h.service.dispose(); }
});

const deliberateCases: { name: string; arrange: (h: Harness) => Promise<void> }[] = [
  { name: "empty branch", arrange: async () => undefined },
  { name: "pending user turn", arrange: async (h) => {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "New question" });
  } },
  {
    name: "deleted tail",
    arrange: async (h) => {
      const user = await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
      const tail = await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
      await h.stores.messages.deleteMessage(tail.id);
      await h.stores.messages.deleteMessage(user.id);
    },
  },
  { name: "greeting only", arrange: async (h) => {
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "assistant", content: "Hello!", variants: ["Hello!"] });
  } },
  { name: "plain tail", arrange: async (h) => {
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
  } },
  {
    name: "reasoning tail",
    arrange: async (h) => {
      await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
      await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer", reasoning: "SECRET_REASONING_MARKER" });
    },
  },
  {
    name: "tool history",
    arrange: async (h) => {
      await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
      await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "assistant", content: "",
        toolCallsJson: JSON.stringify([{ type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: { q: "TOOL_INPUT_MARKER" } }]) });
      await h.stores.messages.addMessage({ chatId, branchId, role: "tool", authorType: "assistant", toolCallId: "call-1",
        content: JSON.stringify({ toolName: "lookup", output: "TOOL_OUTPUT_MARKER" }) });
      await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Final answer" });
    },
  },
  {
    name: "text prefill",
    arrange: async (h) => {
      const preset = await h.stores.presets.ensureDefault();
      await h.stores.presets.update(preset.id, { assistantPrefix: " Prefilled continuation" });
      await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
      await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    },
  },
  {
    name: "attachment on the branch",
    arrange: async (h) => {
      await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "What is this?",
        attachmentsJson: JSON.stringify([{ id: "att-1", assetId: "asset-1", type: "image", name: "pic.png", mimeType: "image/png", sizeBytes: FIXTURE_PNG.length }]) });
      await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Answer" });
    },
  },
];

test.each(deliberateCases)("B1.12 a deliberate warm: $name", async ({ name, arrange }) => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await arrange(h);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (quota.manualWarm?.status !== "ready") throw new Error(`Expected ${name} to offer the action`);
    h.onWarm(() => h.reply("warm-map"));
    expect((await h.postManual(quota.manualWarm.intent)).status).toBe(202);
    await h.waitFor(async () => h.rows().length === 1 && h.rows()[0]?.cost !== null);
    expect(h.warms).toHaveLength(1);
    const warm = h.warms[0]?.body;
    if (!isRecord(warm)) throw new Error("Expected the captured warm body");
    expect(reusableWarmText(warm, true)).toBe(true);
    expect(h.warms[0]!.bytes).not.toContain("SECRET_REASONING_MARKER");
    expect(h.warms[0]!.bytes).not.toContain("TOOL_INPUT_MARKER");
    expect(h.warms[0]!.bytes).not.toContain("TOOL_OUTPUT_MARKER");
    if (name === "greeting only") expect(h.warms[0]!.bytes).not.toContain("Hello!");
    // The states with no reply behind the action: the empty branch, the deleted tail and the
    // greeting-only swipe send the assembled prompt plus the "." user message; a message
    // awaiting its answer rides the reply's prompt with that message in it.
    if (name === "empty branch" || name === "deleted tail" || name === "greeting only") expect(h.warms[0]!.bytes).toContain('"."');
    if (name === "pending user turn") expect(h.warms[0]!.bytes).toContain("New question");
    if (name === "text prefill") expect(h.warms[0]!.bytes).toContain(" Prefilled continuation");
  } finally { h.service.dispose(); }
});

// ─── B3 on the runtime path: what the action's freshness follows ────────────
//
// The authority hash covers only the prompt inputs the chat's own assembly reads
// (owner ruling 2026-12-18): an unrelated preset or persona edit leaves the action
// as it was, while a summary, a script or the chat's own preset rotating it is the
// other half of the same ruling. A stale intent is answered 409 with nothing sent,
// and a change landing during a parked preparation sends nothing stale.

// B3.14 rewritten (research row B3.14; owner ruling 2026-12-18): an unrelated
// preset — neither the chat's own nor the default fallback — and an unrelated
// persona — not the selected one — added and then edited leave the SAME action
// ready with the same action id, and that action still starts and dispatches.
test("B3.14 an unrelated preset or persona edit leaves the same action ready and starting", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const first = await h.manualIntent();
    const unrelatedPreset = await h.stores.presets.create({ name: "Unrelated preset" });
    await h.stores.presets.update(unrelatedPreset.id, { systemPrompt: "Unrelated preset prompt" });
    expect((await h.manualIntent()).actionId).toBe(first.actionId);
    const unrelatedPersona = await h.stores.personas.create({ name: "Unrelated persona" });
    await h.stores.personas.update(unrelatedPersona.id, { description: "Unrelated persona prompt" });
    const third = await h.manualIntent();
    expect(third.actionId).toBe(first.actionId);
    // The untouched action still starts and dispatches exactly one warm.
    h.onWarm(() => h.reply("warm-b314"));
    expect((await h.postManual(third)).status).toBe(202);
    await h.waitFor(async () => h.rows().length === 1 && h.rows()[0]?.cost !== null);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()[0]).toMatchObject({ purpose: "warm", chatId, branchId, cost: "0.0009", cacheReadTokens: 4500 });
  } finally { h.service.dispose(); }
});

// B2.7/B3.6/B2.8 rewritten (research rows; owner ruling 2026-12-18): the inputs the
// assembly reads but the old hash missed — a branch summary created, an enabled
// prompt script created, the chat's own preset edited — each rotate the action, and
// the stale intent is answered 409 with zero completion requests and no ledger row.
test.each(["summary", "script", "chat preset"] as const)("B3.6 a $name change rotates the action and the stale intent is answered 409 with nothing sent", async (kind) => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    if (kind === "chat preset") {
      const own = await h.stores.presets.create({ name: "Chat preset" });
      await h.stores.chats.setPromptPreset(chatId, own.id);
    }
    await h.seedSwipe();
    const first = await h.manualIntent();
    if (kind === "summary") await h.stores.chatSummaries.create({ chatId, branchId, content: "Summary of earlier turns", summarizedFrom: 0, summarizedTo: 0, includeInContext: true, excludeSummarized: true });
    if (kind === "script") await h.stores.scripts.create({ name: "late", scriptKind: "prompt", scopeType: "global", enabled: true,
      code: "context.chat.injectMessage('late script injection');" });
    if (kind === "chat preset") {
      const presetId = await h.stores.chats.getById(chatId).then((chat) => chat?.promptPresetId);
      if (!presetId) throw new Error("Missing chat preset");
      await h.stores.presets.update(presetId, { systemPrompt: "Edited chat preset" });
    }
    expect((await h.postManual(first)).status).toBe(409);
    const fresh = await h.manualIntent();
    expect(fresh.actionId).not.toBe(first.actionId);
    expect(h.warms).toHaveLength(0);
    expect(h.completionsPosts()).toBe(0);
    expect(h.rows()).toHaveLength(0);
  } finally { h.service.dispose(); }
});

// B2/B3 (owner ruling 2026-12-18, "a change during a preparation sends no stale
// request"): a change that lands while the preparation is parked at its
// catalogue lookup — a summary created, a script created, an earlier message edited
// — ends the request not sent: the post-lookup revalidation reads the moved binding,
// so zero completion requests leave and the action reports not sent with a rotated id.
test.each(["summary", "script", "earlier message"] as const)("B3.1 a $name change while the preparation is parked ends the request not sent", async (kind) => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    await h.seedSwipe();
    const first = await h.manualIntent();
    await h.clock.jump(OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS + 1); // force a real lookup the gate can park
    const gate = h.holdLookups();
    expect((await h.postManual(first)).status).toBe(202);
    await gate.waited; // parked at the catalogue lookup, before any dispatch
    if (kind === "summary") await h.stores.chatSummaries.create({ chatId, branchId, content: "Summary of earlier turns", summarizedFrom: 0, summarizedTo: 0, includeInContext: true, excludeSummarized: true });
    if (kind === "script") await h.stores.scripts.create({ name: "late", scriptKind: "prompt", scopeType: "global", enabled: true,
      code: "context.chat.injectMessage('late script injection');" });
    if (kind === "earlier message") {
      const history = await h.stores.messages.getMessages(branchId);
      const earlier = history.find((message) => message.id !== first.requestId);
      if (!earlier) throw new Error("Expected an earlier message to edit");
      await h.stores.messages.editMessage(earlier.id, "Edited while parked");
    }
    gate.open();
    // The click must end and re-offer a fresh action. After a moved binding every
    // quota read re-mints the entry, and the re-minted offer carries no lastResult —
    // so the settled not-sent value itself is pinned at the unit level
    // (openrouter-manual-actions.test.ts); here the runtime path pins what the
    // acceptance cares about: the click ended, nothing left, the offer rotated.
    await h.waitFor(async () => {
      const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
      return quota.manualWarm?.status === "ready" && quota.manualWarm.intent.actionId !== first.actionId
        && (quota.manualWarm.lastResult === undefined || quota.manualWarm.lastResult.outcome === "not-sent");
    });
    expect(h.warms).toHaveLength(0);
    expect(h.completionsPosts()).toBe(0);
    expect(h.rows()).toHaveLength(0);
    await h.clock.jump(1_800_000); // nothing resubmitted afterwards
    expect(h.warms).toHaveLength(0);
  } finally { h.service.dispose(); }
});

// B2.4 freshness parity: two clicks with a lore change between them send two
// different bodies, and each body equals the swipe's body of its own moment.
test("B2.4 two clicks around a lore change send two different bodies, each equal to the swipe of its moment", async () => {
  const h = await setup(routes[0], { warmingEnabled: false });
  try {
    const chat = await h.stores.chats.getById(chatId);
    if (!chat) throw new Error("Missing fixture chat");
    const book = await h.stores.lorebooks.createLorebook({ name: "Parity lore", scopeType: "entity" });
    await h.stores.lorebooks.addLink(book.id, "character", chat.characterId);
    await h.stores.lorebooks.createEntry(book.id, { title: "Lore", content: "first lore content", keys: ["Question"] });
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Question" });
    const target = await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
    // Click 1 under the first lore, then the swipe of that same moment.
    const firstIntent = await h.manualIntent();
    const firstPosted = Promise.withResolvers<void>();
    const firstPending = Promise.withResolvers<Response>();
    h.onWarm(() => { firstPosted.resolve(); return firstPending.promise; });
    expect((await h.postManual(firstIntent)).status).toBe(202);
    await firstPosted.promise;
    const firstBytes = h.warms[0]?.bytes;
    expect(firstBytes).toContain("first lore content");
    firstPending.resolve(h.reply("warm-lore-1"));
    await h.waitFor(async () => h.rows().length === 1 && h.rows()[0]?.cost !== null);
    const swipeOne = await ordinarySwipeBody(h, target.id);
    expect(JSON.parse(firstBytes!)).toMatchObject({ messages: swipeOne.messages });
    // The lore change rotates the action; click 2 carries the changed body.
    const entries = await h.stores.lorebooks.listAllActiveForChat(chat.characterId, null, chatId);
    const entry = entries.flatMap((set) => set.entries)[0];
    if (!entry) throw new Error("Missing fixture lore entry");
    await h.stores.lorebooks.updateEntry(entry.id, { content: "CHANGED lore content" });
    expect((await h.manualIntent()).actionId).not.toBe(firstIntent.actionId);
    h.onWarm(() => h.reply("warm-lore-2"));
    expect((await h.postManual(await h.manualIntent())).status).toBe(202);
    await h.waitFor(async () => h.rows().length === 2 && h.rows()[1]?.cost !== null);
    expect(h.warms).toHaveLength(2);
    const secondBytes = h.warms[1]?.bytes;
    expect(secondBytes).toContain("CHANGED lore content");
    expect(secondBytes).not.toBe(firstBytes);
    // The second body equals the swipe of the changed moment.
    const swipeTwo = await ordinarySwipeBody(h, target.id);
    expect(JSON.parse(secondBytes!)).toMatchObject({ messages: swipeTwo.messages });
    expect(JSON.stringify(swipeTwo.messages)).not.toBe(JSON.stringify(swipeOne.messages));
  } finally { h.service.dispose(); }
});

// B2.4–B2.7 pinned (research rows, accepted by the owner as they are; owner ruling
// 2026-12-18): after a dispatched warm a change — a lore edit, a clock move, a
// random macro, a new summary — brings no warning, no notification and no second
// request through a long clock move. The next click re-prepares fresh; nothing does
// it for the user and nothing corrects or re-offers the spent warm.
test.each(["lore edit", "clock move", "random macro", "new summary"] as const)("B2.4-B2.7 after a dispatched warm a $name change brings no notification and no second request", async (kind) => {
  const h = await setup(routes[0], { warmingEnabled: false });
  const originalRandom = Math.random;
  try {
    const chat = await h.stores.chats.getById(chatId);
    if (!chat) throw new Error("Missing fixture chat");
    await h.seedSwipe();
    if (kind === "lore edit") {
      const book = await h.stores.lorebooks.createLorebook({ name: "Parity lore", scopeType: "entity" });
      await h.stores.lorebooks.addLink(book.id, "character", chat.characterId);
      await h.stores.lorebooks.createEntry(book.id, { title: "Lore", content: "lore content", keys: ["Question"] });
    }
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const first = await h.manualIntent();
    expect((await h.postManual(first)).status).toBe(202);
    await posted.promise;
    parked.resolve(h.reply("warm-pinned"));
    // The settlement emits two warm-purposed notifications (the receipt write, then
    // the action state): waiting for the rotated lastResult the SECOND one sets
    // guarantees both have fired before the counter below starts.
    await h.waitFor(async () => {
      const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
      return quota.manualWarm?.status === "ready" && !!quota.manualWarm.lastResult
        && quota.manualWarm.intent.actionId !== first.actionId;
    });
    // Everything below runs after the settled warm: no quota notification may fire,
    // no second request may leave, whatever changes and however long the clock moves.
    let warmNotifications = 0;
    const notifications = new AbortController();
    h.events.on("chat.notification", (event) => {
      if (event.kind === "openrouter.quota.updated" && event.purpose === "warm") warmNotifications++;
    }, { signal: notifications.signal });
    try {
      if (kind === "random macro") Math.random = () => 0.9; // the drift a {{random}} macro would produce is accepted
      if (kind === "lore edit") {
        const entries = await h.stores.lorebooks.listAllActiveForChat(chat.characterId, null, chatId);
        const entry = entries.flatMap((set) => set.entries)[0];
        if (!entry) throw new Error("Missing fixture lore entry");
        await h.stores.lorebooks.updateEntry(entry.id, { content: "CHANGED lore content" });
      }
      if (kind === "new summary") await h.stores.chatSummaries.create({ chatId, branchId, content: "Summary of earlier turns", summarizedFrom: 0, summarizedTo: 0, includeInContext: true, excludeSummarized: true });
      await h.clock.jump(1_800_000);
      expect(warmNotifications).toBe(0);
      expect(h.warms).toHaveLength(1);
      expect(h.rows()).toHaveLength(1);
    } finally {
      Math.random = originalRandom;
      notifications.abort();
    }
  } finally {
    Math.random = originalRandom;
    h.service.dispose();
  }
});

// C2.8 pinned on the runtime path (research row C2.8; owner ruling 2026-12-18):
// switching automatic warming off during a parked preparation — and revoking the
// profile's episodes — leaves the accepted manual warm running to its hit.
test("C2.8 automatic warming switched off during a parked preparation leaves the manual warm running", async () => {
  const h = await setup(routes[0], {});
  try {
    await h.seedSwipe();
    const first = await h.manualIntent();
    await h.clock.jump(OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS + 1); // force a real lookup the gate can park
    const gate = h.holdLookups();
    expect((await h.postManual(first)).status).toBe(202);
    await gate.waited; // parked at the catalogue lookup, before any dispatch
    await h.edit({ warmingEnabled: false });
    h.service.revoke(h.profile.id, routes[0].model);
    gate.open();
    await h.waitFor(async () => h.rows().length === 1 && h.rows()[0]?.cost !== null);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.signal?.aborted).toBe(false);
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await h.quota()).json());
    if (quota.manualWarm?.status !== "ready" || !quota.manualWarm.lastResult) throw new Error("Expected the manual warm to settle ready");
    expect(quota.manualWarm.lastResult).toEqual(hit);
    // No automatic warm follows through a long clock move: warming is off.
    await h.clock.jump(600_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()).toHaveLength(1);
  } finally { h.service.dispose(); }
});

// ─── C2 on the runtime path: manual and automatic warming leave each other alone ──
//
// The correction's deferral rule (owner ruling 2026-12-18): with a matching current
// prompt a successful manual warm defers the next automatic one; a saved prompt that
// has gone stale stops its series; no automatic request ever sends an old prompt
// after the context changed. The "same prompt" arrangements click once to learn the
// assembled body, generate the foreground on that very body, and click again — the
// replay capture and the second click then carry equal prepared bodies.

// C2.3 pinned with the prompts equal (research row C2.3): the hit defers the series,
// the episode's own single attempt runs at completion+interval on that same prompt,
// and the series stops at its own cap — the manual neither consumed nor reset it.
test("C2.3 with the same prompt a manual hit defers the series once, which then stops at its own cap", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60, warmingCaps: { usd: null, attempts: 1 } });
  try {
    await h.seedSwipe();
    h.onWarm(() => h.reply("same-prompt-probe"));
    const probe = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await probe?.done).toMatchObject(hit);
    const assembled = h.warms[0]?.body;
    if (!isRecord(assembled)) throw new Error("Expected the assembled manual body");
    h.lease();
    await h.send(10_000, { ...assembled, max_tokens: 80 });
    h.lease();
    h.onWarm(() => h.reply("same-prompt-manual"));
    const posted = Promise.withResolvers<void>();
    const pendingC23 = Promise.withResolvers<Response>();
    h.onWarm(() => { posted.resolve(); return pendingC23.promise; });
    const action = await h.service.startManualReplay(chatId, await h.manualIntent());
    await posted.promise;
    pendingC23.resolve(h.reply("same-prompt-manual"));
    expect(await action?.done).toMatchObject(hit);
    // Both clicks sent the same prepared body — the deferral premise.
    expect(h.warms[1]?.bytes).toBe(h.warms[0]?.bytes);
    h.onWarm(() => h.reply("same-prompt-automatic"));
    await h.visibleThrough(10_000, 90_000);
    // The manual hit deferred the series one full interval past its own completion.
    expect(h.warms.map(({ at }) => at)).toEqual([0, 10_000, 70_000]);
    // The deferred attempt warmed the prompt both clicks sent — not some other prefix.
    const automatic = h.warms[2]?.body;
    if (!isRecord(automatic)) throw new Error("Expected the automatic warm body");
    expect(automatic.messages).toEqual(assembled.messages);
    // The episode stopped at its own single-attempt cap: no reset, no new series.
    await h.visibleThrough(90_000, 250_000);
    expect(h.warms).toHaveLength(3);
    expect(h.rows().map((row) => row.cacheEventAt)).toEqual([null, null, null]);
  } finally { h.service.dispose(); }
});

// The staleness matrix (owner ruling 2026-12-18: "an old prompt is never sent automatically after
// the context changed"): one change at a time between the capture and the due timer — each row
// dispatches nothing and the series is stopped, with no next attempt. The message rows are the
// half the authority hash never covered; the rest arrive through the chat's own prompt inputs.
const staleInputs: { name: string; prepare: (h: Harness) => Promise<void>; change: (h: Harness) => Promise<void> }[] = [
  {
    name: "an earlier message edited",
    prepare: async () => undefined,
    change: async (h) => {
      const earlier = (await h.stores.messages.getMessages(branchId))[0];
      if (!earlier) throw new Error("Expected an earlier message to edit");
      await h.stores.messages.editMessage(earlier.id, "Edited earlier message");
    },
  },
  {
    name: "a variant switched on an earlier message",
    prepare: async () => undefined,
    change: async (h) => {
      const earlier = (await h.stores.messages.getMessages(branchId))[0];
      if (!earlier) throw new Error("Expected an earlier message");
      await h.stores.messages.addVariant(earlier.id, "Variant answer");
      await h.stores.messages.selectVariant(earlier.id, 1);
    },
  },
  {
    name: "a summary created",
    prepare: async () => undefined,
    change: async (h) => {
      await h.stores.chatSummaries.create({ chatId, branchId, content: "Summary of earlier turns", summarizedFrom: 0, summarizedTo: 0, includeInContext: true, excludeSummarized: true });
    },
  },
  {
    name: "a script edited",
    prepare: async (h) => {
      await h.stores.scripts.create({ name: "early", scriptKind: "prompt", scopeType: "global", enabled: true,
        code: "context.chat.injectMessage('early script injection');" });
    },
    change: async (h) => {
      const script = (await h.stores.scripts.listAll()).find((entry) => entry.name === "early");
      if (!script) throw new Error("Expected the fixture script");
      await h.stores.scripts.update(script.id, { code: "context.chat.injectMessage('changed script injection');" });
    },
  },
  {
    name: "a lore entry changed",
    prepare: async (h) => {
      const chat = await h.stores.chats.getById(chatId);
      if (!chat) throw new Error("Missing fixture chat");
      const book = await h.stores.lorebooks.createLorebook({ name: "Matrix lore", scopeType: "entity" });
      await h.stores.lorebooks.addLink(book.id, "character", chat.characterId);
      await h.stores.lorebooks.createEntry(book.id, { title: "Lore", content: "first lore content", keys: ["Question"] });
    },
    change: async (h) => {
      const chat = await h.stores.chats.getById(chatId);
      if (!chat) throw new Error("Missing fixture chat");
      const entries = await h.stores.lorebooks.listAllActiveForChat(chat.characterId, null, chatId);
      const entry = entries.flatMap((set) => set.entries)[0];
      if (!entry) throw new Error("Missing fixture lore entry");
      await h.stores.lorebooks.updateEntry(entry.id, { content: "CHANGED lore content" });
    },
  },
  {
    name: "the persona changed",
    prepare: async () => undefined,
    change: async (h) => {
      const persona = (await h.stores.personas.listAll()).find((item) => item.defaultForNewChats);
      if (!persona) throw new Error("Expected the default persona");
      await h.stores.personas.update(persona.id, { description: "Changed persona" });
    },
  },
];

test.each(staleInputs)("the replay series stops when $name changes before the due timer", async ({ prepare, change }) => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await prepare(h);
    await h.seedSwipe();
    h.lease();
    await h.send(10_000);
    h.lease();
    await change(h);
    h.onWarm(() => { throw new Error("no automatic warm may leave on a stale saved prompt"); });
    await h.visibleThrough(10_000, 300_000);
    expect(h.warms).toHaveLength(0);
    expect(h.rows()).toHaveLength(0);
    await h.clock.jump(400_000); // no next attempt either: the series itself is stopped
    h.lease();
    expect(h.warms).toHaveLength(0);
  } finally { h.service.dispose(); }
});

// The second generation, characterized on the runtime path (owner ruling 2026-12-18: "the possible
// scheduling problem after a second generation is checked in this batch"): the first foreground's
// episode is scheduled and runs; a second foreground completes with the same settings; the clock
// moves past the interval. Recorded outcome: the replacement episode is scheduled by the same rule
// as the first and runs — the research probe's unscheduled-episode observation does not reproduce
// on the runtime path.
test("C2.9 the second foreground's replacement episode is scheduled by the same rule and runs", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    await h.send(10_000);
    await drain(); // the replacement episode's limits and alarm stand before the clock moves on
    h.lease();
    h.onWarm(() => h.reply("first-generation"));
    await h.visibleThrough(10_000, 75_000);
    expect(h.warms.map(({ at }) => at)).toEqual([70_000]);
    h.lease();
    await h.send(80_000);
    await drain();
    h.lease();
    h.onWarm(() => h.reply("second-generation"));
    await h.visibleThrough(80_000, 160_000);
    expect(h.warms.map(({ at }) => at)).toEqual([70_000, 140_000]);
  } finally { h.service.dispose(); }
});

// C2.1 pinned on the runtime path (research row C2.1): a due automatic timer defers while a manual
// action owns the chat — here parked from its dispatch through its settlement, the same ownPending
// the schedule defers on while a preparation runs — then the deferred attempt fires one full
// interval after the manual completion, on the prompt the series saved.
test("C2.1 the due automatic timer defers while a manual action owns the chat, then attempts after its hit", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.onWarm(() => h.reply("defer-probe"));
    const probe = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await probe?.done).toMatchObject(hit);
    const assembled = h.warms[0]?.body;
    if (!isRecord(assembled)) throw new Error("Expected the assembled manual body");
    h.lease();
    await h.send(0, { ...assembled, max_tokens: 80 });
    await drain();
    h.lease();
    const intent = await h.manualIntent();
    const posted = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    const action = await h.service.startManualReplay(chatId, intent);
    if (!action) throw new Error("The manual action was not accepted");
    await posted.promise;
    h.onWarm(() => { throw new Error("no automatic warm may dispatch while the manual action owns the chat"); });
    await h.visibleThrough(0, 50_000); // the lease stays alive; the due alarm sits deferred at the window end
    h.lease();
    await h.clock.jump(60_000); // the due moment: deferred, nothing sent
    h.lease();
    expect(h.warms).toHaveLength(2); // the probe click and the parked manual — no automatic warm
    pending.resolve(h.reply("defer-manual-hit"));
    expect(await action.done).toMatchObject(hit);
    h.onWarm(() => h.reply("defer-automatic"));
    await h.visibleThrough(60_000, 130_000);
    expect(h.warms.map(({ at }) => at)).toEqual([0, 0, 120_000]);
    const automatic = h.warms[2]?.body;
    if (!isRecord(automatic)) throw new Error("Expected the automatic warm body");
    expect(automatic.messages).toEqual(assembled.messages);
  } finally { h.service.dispose(); }
});

// C2.1b pinned on the runtime path (research row C2.1's complement): an in-flight automatic
// attempt refuses a manual start with 409.
test("C2.1b an in-flight automatic attempt refuses a manual start with 409", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    await h.send();
    await drain();
    const intent = await h.manualIntent();
    const posted = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    await h.clock.jump(20_000); h.lease();
    await h.clock.jump(40_000); h.lease();
    const run = h.clock.jump(60_000);
    await posted.promise;
    expect(await h.service.getManualReplay(chatId, branchId)).toBeUndefined();
    expect((await h.postManual(intent)).status).toBe(409);
    pending.resolve(h.reply("auto-hit"));
    await run;
    await h.visibleThrough(60_000, 90_000);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.body).toMatchObject({ messages });
  } finally { h.service.dispose(); }
});

// C2.5 pinned on the runtime path (research row C2.5): an ambiguous manual result stops the
// claimed series — never an automatic re-send after an uncertain answer. The unknown here is the
// answer without usage statistics (the manual lane classifies on the reported counts, so a
// cost-less reply with counts would classify, not stay unknown).
test("C2.5 an unknown manual result stops the claimed automatic series", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    await h.send();
    await drain();
    const intent = await h.manualIntent();
    const posted = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    const action = await h.service.startManualReplay(chatId, intent);
    if (!action) throw new Error("The manual action was not accepted");
    await posted.promise;
    pending.resolve(echo({ id: "manual-unclear", noUsage: true }));
    expect(await action.done).toEqual({ outcome: "unknown", costUsd: null, cachedTokens: null });
    await h.visibleThrough(0, 300_000);
    expect(h.warms).toHaveLength(1);
    expect(h.rows()[0]).toMatchObject({ cost: null, cacheEventAt: null });
  } finally { h.service.dispose(); }
});

// C2.6 pinned on the runtime path (research row C2.6): a not-sent manual result leaves the
// automatic series at its ORIGINAL schedule — the claim neither stops nor defers it. The not-sent
// here is the user's cancel before any dispatch (the parked fetch seam holds the preparation
// before the catalogue step): the probe's own arrangement — a binding change landing inside a
// preparation parked at its catalogue lookup — cannot be reproduced deterministically here,
// because the local-catalogue window (24h) outlasts every series interval, so the click cannot
// reach a real lookup before the series' due timer without the lease or the alarm intervening.
test("C2.6 a not-sent manual result leaves the automatic series at its original schedule", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    h.lease();
    await h.send();
    await drain();
    const intent = await h.manualIntent();
    const gate = h.holdFetch(); // the preparation parks before its catalogue step, nothing dispatched
    const action = await h.service.startManualReplay(chatId, intent);
    if (!action) throw new Error("The manual action was not accepted");
    await gate.waited;
    const stopped = await (await h.postStop(intent)).json(); // the user's cancel: not sent
    expect(stopped).toEqual({ actionId: intent.actionId, outcome: "not-sent" });
    gate.open();
    expect(await action.done).toEqual({ outcome: "not-sent", costUsd: null, cachedTokens: null });
    expect(h.warms).toHaveLength(0);
    h.onWarm(() => h.reply("automatic"));
    await h.visibleThrough(0, 70_000);
    expect(h.warms.map(({ at }) => at)).toEqual([60_000]);
    expect(h.warms[0]?.body).toMatchObject({ messages });
  } finally { h.service.dispose(); }
});

// C2.10 pinned with the prompts equal (research row C2.10's window half): the window is anchored
// to the foreground completion and never moved by a manual hit — a deferral past the original end
// stops the episode instead of extending it.
test("C2.10 a same-prompt manual hit does not extend the original automatic window", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 80, warmingLimitMinutes: "2" });
  try {
    await h.seedSwipe();
    h.onWarm(() => h.reply("window-probe"));
    const probe = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await probe?.done).toMatchObject(hit);
    const assembled = h.warms[0]?.body;
    if (!isRecord(assembled)) throw new Error("Expected the assembled manual body");
    h.lease();
    await h.send(0, { ...assembled, max_tokens: 80 });
    h.lease();
    const intent = await h.manualIntent();
    const posted = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    h.onWarm(() => { posted.resolve(); return pending.promise; });
    const action = await h.service.startManualReplay(chatId, intent);
    if (!action) throw new Error("The manual action was not accepted");
    await posted.promise;
    await h.visibleThrough(0, 50_000);
    pending.resolve(h.reply("window-manual-hit"));
    expect(await action.done).toMatchObject({ outcome: "hit" });
    // nextAt = 50s + 80s = 130s, beyond the original window end at 120s (capture + 2 minutes).
    h.onWarm(() => { throw new Error("no automatic warm may run past the original window"); });
    await h.visibleThrough(50_000, 200_000);
    expect(h.warms.map(({ at }) => at)).toEqual([0, 0]);
  } finally { h.service.dispose(); }
});

// ─── The explicit-sliding lane (the archived C2 probe's fixture): a Claude episode through the
// direct-deps shape with a prove() stub, so the sliding lane's own pins can run ───

const slideModel = "anthropic/claude-sonnet-5";
const slideRoute = "anthropic";
const slidePrefix = '[{"role":"system","content":"first line\\nsecond line"},{"content":"history","role":"assistant"}]';
const slideCatalog = { data: { id: slideModel, endpoints: [{ tag: slideRoute, provider_name: "Anthropic", service_tier: null,
  supports_implicit_caching: false, supported_parameters: ["max_tokens"],
  pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375", request: "0.00001" } }] } };
const slideCache = { cachePolicy: "claude", cacheRequestTtl: "5m", cachePrefixIdentity: "digest", cacheRouteTag: slideRoute } as const;

interface SlideFixture {
  clock: ReplayClock;
  service: OpenRouterCacheWarmService;
  stores: Awaited<ReturnType<typeof createStoreContainer>>;
  profileId: string;
  lease(): void;
  visibleThrough(from: number, to: number): Promise<void>;
  manualIntent(): Promise<ChatOpenRouterManualWarmIntent>;
  warms: { body: Record<string, unknown>; bytes: string; at: number }[];
  onWarm(fn: (isManual: boolean) => Response | Promise<Response>): void;
  slideReply(id: string): Response;
  manualReply(id: string): Response;
  /** Seeds a windowed OpenRouter key reading for the fixture profile; the default observation time
   * sits before the wall-clock settlement of every later warm row, so the charges count against it. */
  seedKeyLimit(remainingUsd: string, observedAt?: string): Promise<void>;
  /** Completes a foreground turn carrying an explicit prepared sliding candidate, so a fixture can
   * extend the built-in foreground's lineage (a strict message extension re-arms the series). */
  slideForeground(spec: { candidate: OpenRouterPreparedWarmCandidate; generationId: string;
    inputTokens?: number; cacheReadTokens: number; cacheWriteTokens: number; cost?: string }): Promise<void>;
}

async function setupSliding(options: { prove?: boolean } = {}): Promise<SlideFixture> {
  const root = await mkdtemp(join(tmpdir(), "vt-replay-slide-"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const timestamp = new Date(origin).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chats).values({ id: chatId, characterId: "character", activeBranchId: branchId, title: "Slide", createdAt: timestamp, updatedAt: timestamp }).run();
  stores.db.insert(chatBranches).values({ id: branchId, chatId, label: "Branch", createdAt: timestamp }).run();
  const profile = await stores.providers.create({ name: "Slide", providerPreset: "openrouter", endpoint: api, apiKey: "fixture", defaultModel: slideModel, proxyMode: "direct",
    openRouterModelPreferences: { [slideModel]: { routeTag: slideRoute, cache: { enabled: true, ttl: "5m" }, warmingEnabled: true, warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null } } } });
  await stores.providers.saveCachedModels(profile.id, [{ modelSlug: slideModel, modelName: "Fixture", capabilities: { vision: false } }]);
  if (!profile.keyRevision) throw new Error("Missing fixture credential revision");
  const keyRevision = profile.keyRevision;
  await stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Current question" });
  await stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
  const clock = new ReplayClock();
  const events = new EventBus();
  const meter = new OpenRouterMetering(new OpenRouterRequestStore(stores.db), events);
  const registry = new AgentRunRegistry<AgentRunOwner>({ nowMs: clock.now });
  const candidate: OpenRouterPreparedWarmCandidate = {
    prefixIdentity: "digest", prefixBytes: slidePrefix, messagesBytes: `${slidePrefix.slice(0, -1)},{"role":"user","content":"original"}]`, boundary: 1,
    routeTag: slideRoute, serviceTier: "default", limitUsd: null, limitMinutes: "30", limitAttempts: null,
    settings: { model: slideModel, cache_control: { type: "ephemeral" }, temperature: 0.25, provider: { only: [slideRoute], allow_fallbacks: false }, service_tier: "default" },
  };
  const warms: SlideFixture["warms"] = [];
  // Manual POSTs (the regenerated current swipe) get a small echo; sliding attempts (the captured
  // "original" prefix) get the large-cache echo.
  let onWarm = (isManual: boolean): Response | Promise<Response> => isManual ? manualReplyOf(`slide-manual-${warms.length}`) : slideReplyOf(`slide-warm-${warms.length}`);
  const manualReplyOf = (id: string) => Response.json({ id, provider: "Anthropic", service_tier: "default",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: "." } }],
    usage: { prompt_tokens: 300, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 250 }, cost: "0.0005" } });
  const slideReplyOf = (id: string) => Response.json({ id, provider: "Anthropic", service_tier: "default",
    choices: [{ finish_reason: "stop", message: { role: "assistant", content: "." } }],
    usage: { prompt_tokens: 30_002, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 30_000, cache_write_tokens: 0 }, cost: "0.008" } });
  const transport = testFetch((url, init) => {
    expect(url).toBe(`${api}/chat/completions`);
    expect(init?.method).toBe("POST");
    const bytes = String(init?.body);
    const isManual = bytes.includes("Current question");
    warms.push({ body: JSON.parse(bytes) as Record<string, unknown>, bytes, at: clock.now() - origin });
    return onWarm(isManual);
  });
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });
  const service = new OpenRouterCacheWarmService({
    meter, clock,
    // The application's window; this construction has no catalogue deps, so the value is inert here.
    manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS,
    // The real pooled key-budget derivation over the fixture's stores and ledger, resolved where
    // the sliding lane admits an attempt through its own dependency (the supervisor's acceptance
    // moved it off the scope reads), so the allowance reads the same key check the production
    // factory resolves.
    resolveCurrent: async () => ({ profile: (await stores.providers.getById(profile.id))! }),
    resolveKeyBudget: async (budgetProfile) => readOpenRouterSharedKeyBudget({
      listProfiles: async () => [{ id: profile.id, apiKey: "fixture", keyRevision }],
      readKeyReading: async (row) => {
        const stored = await stores.quota.getSnapshot(row.id);
        const snapshot = stored?.snapshot;
        return stored?.transitionState?.keyRevision === row.keyRevision && snapshot?.kind === "windowed" && snapshot.capabilityId === "openrouter" && snapshot.openRouterKey
          ? { observedAtMs: Date.parse(snapshot.observedAt), spendLimit: snapshot.openRouterKey.spendLimit } : null;
      },
      warmCharges: async (keyRevisions, unreflectedSinceMs) => meter.warmCharges(keyRevisions, unreflectedSinceMs),
    }, { apiKey: budgetProfile.apiKey ?? null }),
    authority: (chat) => snapshotOpenRouterWarmAuthority(stores, chat),
    historyStamp: async (branch) => {
      const rows = await stores.messages.getMessages(branch);
      if (!rows.length) return undefined;
      return { allRows: branchHistoryStamp(rows), prefixRows: branchHistoryStamp(rows.slice(0, -1)), prefixRowsCount: rows.length - 1 };
    },
    historyStampThrough: async (branch, rows) => branchHistoryStamp((await stores.messages.getMessages(branch)).slice(0, Math.max(0, rows))),
    refresh: async () => ({ [OPENROUTER_ENDPOINTS_REFRESH]: true, loading: false, error: null,
      snapshot: { lastSuccessAt: new Date(clock.now()).toISOString(), catalog: parseOpenRouterEndpoints(slideCatalog) } }),
    resolveFetch: async () => transport,
    // Omitting the injected proof leaves the sliding lane on its own live lineage proof, so the
    // input-token bound comes from the resolution under test (the owner's source order).
    ...(options.prove === false ? {} : { prove: () => ({ billingAuthScheme: "openrouter" as const, priceBasis: "openrouter-usd-billing-token" as const, hasReasoning: false,
      reusablePrefixTokensLowerBound: 30_000, inputTokensUpperBound: 30_040, maxPriceSupported: true }) }),
    manual: { chatRuntime: runtime.chatRuntime, lastMessage: (id) => stores.messages.getLastMessage(id), selectedVariant: (id) => stores.messages.getSelectedVariant(id),
      historyStamp: async (id) => branchHistoryStamp(await stores.messages.getMessages(id)),
      // The fixture's scope never lacks the profile, so the naming view (ORR-108) answers the
      // same profile the narrowed automatic-lane view does.
      resolveCurrent: async () => ({ profile: (await stores.providers.getById(profile.id))! }),
      notify: () => meter.notifyManualWarmState(chatId, branchId, profile.id) },
  });
  service.bindForegroundRuns(registry);
  const attempt = { chatId, branchId, providerProfileId: profile.id, keyRevision: profile.keyRevision, model: slideModel, freeAttempt: false };
  const foreground = registry.start(`chat:${chatId}`, { kind: "chat", chatId, mode: "rp" }, async function* () {
    await service.waitForWarm(chatId);
    await service.prepareForegroundAuthority(chatId, branchId);
    const settle = meter.dispatch({ ...attempt, sentAt: clock.now(), purpose: "chat", warmCandidate: candidate });
    settle({ ...slideCache, sentAt: clock.now(), cacheEventAt: clock.now(), generationId: "foreground", provider: "Anthropic", serviceTier: "default",
      cost: "0.13", inputTokens: 30_020, cacheReadTokens: 0, cacheWriteTokens: 30_000, isByok: false });
  }, { kind: "rp", title: "Slide fixture" }).done;
  await foreground;
  const seedKeyLimit = async (remainingUsd: string, observedAt = new Date(Date.now() - 60_000).toISOString()) => {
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
      transitionState: { capabilityId: "openrouter", capabilityVersion: 2, keyRevision: profile.keyRevision, thresholdPercent: 20, lowQuotaEnabled: false, observedAt, windows: {} },
      lastError: null,
    });
  };
  const slideForeground = async (spec: { candidate: OpenRouterPreparedWarmCandidate; generationId: string;
    inputTokens?: number; cacheReadTokens: number; cacheWriteTokens: number; cost?: string }) => {
    const run = registry.start(`chat:${chatId}`, { kind: "chat", chatId, mode: "rp" }, async function* () {
      await service.waitForWarm(chatId);
      await service.prepareForegroundAuthority(chatId, branchId);
      const settle = meter.dispatch({ ...attempt, sentAt: clock.now(), purpose: "chat", warmCandidate: spec.candidate });
      settle({ cachePolicy: "claude" as const, cacheRequestTtl: "5m" as const, cachePrefixIdentity: spec.candidate.prefixIdentity, cacheRouteTag: slideRoute,
        sentAt: clock.now(), cacheEventAt: clock.now(), generationId: spec.generationId, provider: "Anthropic", serviceTier: "default",
        cost: spec.cost ?? "0.13", inputTokens: spec.inputTokens, cacheReadTokens: spec.cacheReadTokens, cacheWriteTokens: spec.cacheWriteTokens, isByok: false });
    }, { kind: "rp", title: "Slide fixture" }).done;
    await run;
    await drain();
  };
  return {
    clock, service, stores, profileId: profile.id,
    lease: () => service.setVisible(chatId, branchId, "tab", true),
    visibleThrough: async (from: number, to: number) => {
      for (let at = from + 20_000; at < to; at += 20_000) { await clock.jump(at); service.setVisible(chatId, branchId, "tab", true); }
      await clock.jump(to);
      service.setVisible(chatId, branchId, "tab", true);
    },
    manualIntent: async () => {
      const action = await service.getManualReplay(chatId, branchId);
      // ORR-108: the answer can now be a named absence; this fixture's chat always offers the action.
      if (!action || !("intent" in action)) throw new Error("Missing runtime manual action offer");
      return action.intent;
    },
    warms,
    onWarm: (fn) => { onWarm = fn; },
    slideReply: slideReplyOf,
    manualReply: manualReplyOf,
    seedKeyLimit,
    slideForeground,
  };
}

// C2.7 pinned on the runtime path (research row C2.7): a manual hit neither stops nor defers the
// explicit-sliding automatic series; the sliding attempts run on their own schedule and renew it.
test("C2.7 a manual hit neither stops nor defers the explicit-sliding automatic series", async () => {
  const h = await setupSliding();
  try {
    h.lease();
    const intent = await h.manualIntent();
    const posted = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<Response>();
    h.onWarm((isManual) => {
      if (!isManual) return h.slideReply(`slide-early-${h.warms.length}`);
      posted.resolve();
      return pending.promise;
    });
    const action = await h.service.startManualReplay(chatId, intent);
    if (!action) throw new Error("The manual action was not accepted");
    await posted.promise;
    await h.visibleThrough(0, 50_000);
    expect(h.warms).toHaveLength(1);
    // The manual body is regenerated from the current swipe (the assistant swipe itself is the
    // warm's OUTPUT, so its text does not appear in the body — see the cold replay test's pin).
    expect(h.warms[0]?.bytes).toContain("Current question");
    pending.resolve(h.manualReply("manual-hit"));
    expect(await action.done).toMatchObject({ outcome: "hit", costUsd: "0.0005", cachedTokens: 250 });
    // The sliding series fires on its own schedule (expiry - lead at 280s), untouched by the manual hit.
    h.onWarm(() => h.slideReply("slide-hit-1"));
    await h.visibleThrough(50_000, 280_000);
    expect(h.warms.map(({ at }) => at)).toEqual([0, 280_000]);
    expect(h.warms[1]?.bytes).toContain("original");
    // The sliding hit renews its own window: the next attempt fires 300s later minus lead.
    h.onWarm(() => h.slideReply("slide-hit-2"));
    await h.visibleThrough(280_000, 560_000);
    expect(h.warms.map(({ at }) => at)).toEqual([0, 280_000, 560_000]);
  } finally { h.service.dispose(); }
});

// The sliding half of the staleness matrix (owner ruling 2026-12-18): a sliding candidate covers a
// prefix of the conversation and is stale when an input it covers changed — an edit inside the
// covered window stops the series before anything is dispatched.
test("C2.2 the sliding series stops when an input its prefix covers changes before the attempt", async () => {
  const h = await setupSliding();
  try {
    h.lease();
    await h.visibleThrough(0, 100_000);
    const earlier = (await h.stores.messages.getMessages(branchId))[0];
    if (!earlier) throw new Error("Expected a covered message to edit");
    await h.stores.messages.editMessage(earlier.id, "Edited covered message");
    h.onWarm(() => { throw new Error("no sliding warm may dispatch on a stale covered prefix"); });
    await h.visibleThrough(100_000, 300_000);
    expect(h.warms).toHaveLength(0);
  } finally { h.service.dispose(); }
});

// The sliding window rule (owner ruling 2026-12-18): an append beyond the window does not make a
// prefix stale — the covered rows are untouched, so the sliding series still fires on schedule.
test("C2.2 an append beyond the sliding window does not stop the series", async () => {
  const h = await setupSliding();
  try {
    h.lease();
    await h.visibleThrough(0, 100_000);
    await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "Later question" });
    await h.stores.messages.addMessage({ chatId, branchId, role: "assistant", authorType: "character", content: "Later answer" });
    h.onWarm(() => h.slideReply("slide-after-append"));
    await h.visibleThrough(100_000, 300_000);
    expect(h.warms.map(({ at }) => at)).toEqual([280_000]);
    expect(h.warms[0]?.bytes).toContain("original");
  } finally { h.service.dispose(); }
});

// ─── Automatic warming keeps its money limits (owner rulings 2026-12-18; research rows A1) ───
// The key check counts, beside the outstanding reservations, the warm charges of the key that
// settled after the key's reading was observed — every chat, every profile on that key — and the
// reservations pool by a hash of the key material (keyRevision is a per-profile random id, so two
// profiles on one key never share a revision). The fixture clock sits in 2040 and no quota poll
// ever lands, so the seeded readings stay frozen; the warm rows settle at the real wall clock,
// which is after the seeded observation times. Replay-lane arithmetic for routes[0] with the
// default 5000-token foreground: reservation (prompt+write)*5000 + completion*16 = 0.0110975.

/** A reading observed one minute before the fixture ran: every later charge settles after it. */
const pastObservation = (): string => new Date(Date.now() - 60_000).toISOString();
/** A reading observed an hour before the fixture ran: stale, but still the freshest one. */
const staleObservation = (): string => new Date(Date.now() - 7_200_000).toISOString();

async function seedReplaySeries(h: Awaited<ReturnType<typeof setup>>, observedAt: () => string): Promise<void> {
  await h.seedSwipe();
  await h.seedKeyLimit("0.02", observedAt());
  h.lease();
  await h.send(10_000);
  await drain();
  h.lease();
}

test("A1.3 a frozen key reading counts the key's settled automatic charges: the attempt that would pass the remaining credit is refused", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await seedReplaySeries(h, pastObservation);
    h.onWarm(() => h.reply(`a1-3-${h.warms.length}`, 4500, "0.006"));
    await h.visibleThrough(10_000, 70_000); // attempt 1: the 0.0111 reservation alone fits 0.02
    await h.visibleThrough(70_000, 130_000); // attempt 2: 0.006 settled + 0.0111 reservation still fits
    expect(h.warms.map(({ at }) => at)).toEqual([70_000, 130_000]);
    await h.visibleThrough(130_000, 190_000); // attempt 3: 0.012 settled + 0.0111 reservation passes the credit
    await h.visibleThrough(190_000, 400_000); // the series is stopped: nothing dispatches beyond it
    expect(h.warms).toHaveLength(2);
    expect(h.rows().map((row) => row.cost)).toEqual(["0.006", "0.006"]);
  } finally { h.service.dispose(); }
});

test("A1.4 a stale key reading counts the key's settled automatic charges the same way", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await seedReplaySeries(h, staleObservation);
    h.onWarm(() => h.reply(`a1-4-${h.warms.length}`, 4500, "0.006"));
    await h.visibleThrough(10_000, 70_000);
    await h.visibleThrough(70_000, 130_000);
    expect(h.warms.map(({ at }) => at)).toEqual([70_000, 130_000]);
    await h.visibleThrough(130_000, 190_000);
    await h.visibleThrough(190_000, 400_000);
    expect(h.warms).toHaveLength(2);
  } finally { h.service.dispose(); }
});

test("A1.9 a fresh reading that already reflects a settled charge does not count it again: the affordable attempt is admitted", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await seedReplaySeries(h, pastObservation);
    h.onWarm(() => h.reply(`a1-9-${h.warms.length}`, 4500, "0.006"));
    await h.visibleThrough(10_000, 70_000);
    expect(h.warms).toHaveLength(1);
    // A poll lands after the 0.006 settled and rewrites the reading: remaining 0.02 - 0.006 = 0.014.
    await h.seedKeyLimit("0.014", new Date(Date.now()).toISOString());
    await h.visibleThrough(70_000, 130_000); // the settled charge is reflected: only the 0.0111 reservation counts
    expect(h.warms.map(({ at }) => at)).toEqual([70_000, 130_000]);
  } finally { h.service.dispose(); }
});

test("A1.6 a settled warm charge of unknown cost refuses the next automatic attempt as unknown spend", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await h.seedSwipe();
    await h.seedKeyLimit("1", pastObservation());
    // A manual warm settles with a cost the provider never priced: the ledger row keeps cost null.
    h.onWarm(() => h.reply("a1-6-unknown", 4500, "unknown"));
    const manual = await h.service.startManualReplay(chatId, await h.manualIntent());
    expect(await manual?.done).toMatchObject({ costUsd: null });
    expect(h.rows()[0]?.cost).toBeNull();
    h.lease();
    await h.send(10_000);
    await drain();
    h.lease();
    h.onWarm(() => h.reply(`a1-6-${h.warms.length}`));
    await h.visibleThrough(10_000, 70_000); // the unknown charge sits in the window: nothing may dispatch
    await h.visibleThrough(70_000, 400_000);
    expect(h.warms).toHaveLength(1); // only the manual click's own warm; no automatic attempt joins it
    expect(h.rows()).toHaveLength(1);
  } finally { h.service.dispose(); }
});

test("A1.8 two profiles on one key share one budget: one profile's reservation and settled charge count against the other", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 }, { secondProfile: true, secondChat: true });
  const chatB = { chatId: "chat-b", branchId: "branch-b" };
  // Both chats' episodes live on one shared clock: every step renews both leases, since an
  // episode whose lease dies mid-drive stops instead of attempting.
  const stepTo = async (from: number, to: number): Promise<void> => {
    for (let at = from; at < to; at += 20_000) { await h.clock.jump(at); h.lease(); h.leaseOn(chatB); }
    await h.clock.jump(to);
    h.lease();
    h.leaseOn(chatB);
  };
  try {
    await h.seedSwipe();
    if (!h.profileB || !h.keyRevisionB) throw new Error("Missing fixture second profile");
    // Only profile B carries a reading; on the shared key it is the freshest reading either way.
    await h.seedKeyLimitFor(h.profileB.id, h.keyRevisionB, "0.02", pastObservation());
    h.lease();
    await h.send(10_000); // chat A's episode under profile A
    await drain();
    h.lease();
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    await h.visibleThrough(10_000, 50_000); // the lease stays alive; the alarm sits at the interval
    h.lease();
    const parkedAttempt = h.clock.jump(70_000); // not awaited: the parked fetch suspends the alarm job inside it
    await posted.promise;
    h.lease(); // the parked flight's episode keeps its lease while chat B drives the clock
    expect(h.warms).toHaveLength(1);
    h.setActive(h.profileB.id);
    h.leaseOn(chatB); // chat B's lease precedes its foreground, so the episode arms with a live lease
    await h.sendOn(chatB, h.profileB.id, h.keyRevisionB, 80_000); // chat B's episode under profile B
    await drain();
    h.leaseOn(chatB);
    h.lease();
    h.onWarm(() => { throw new Error("no warm may dispatch against the other profile's parked reservation"); });
    await stepTo(100_000, 140_000); // B's due moment: A's parked 0.0111 + B's own 0.0111 > 0.02
    expect(h.warms).toHaveLength(1);
    // Chat A settles 0.006 onto the shared key; chat B stays active long enough to arm its fresh
    // episode (due off A's phase), then chat A runs its own attempt 2 under its own profile.
    parked.resolve(h.reply("a1-8-a", 4500, "0.006"));
    await parkedAttempt;
    h.onWarm(() => h.reply(`a1-8-${h.warms.length}`, 4500, "0.006"));
    h.leaseOn(chatB);
    await h.sendOn(chatB, h.profileB.id, h.keyRevisionB, 160_000); // a fresh chat B episode, due at 220s
    await drain();
    h.leaseOn(chatB);
    h.setActive(h.profile.id); // chat A's attempt 2 runs only under its own active profile
    h.lease();
    await stepTo(170_000, 210_000); // A's attempt 2 admits at 200s (0.006 + 0.0111 < 0.02) and settles
    h.setActive(h.profileB.id);
    h.onWarm(() => { throw new Error("no warm may dispatch against the key's settled charges"); });
    h.leaseOn(chatB);
    await stepTo(230_000, 400_000); // B's fresh attempt at 220s refuses on A's settled 0.012
    expect(h.warms).toHaveLength(2);
    expect(h.rowsFor("chat-b")).toHaveLength(0);
    expect(h.rows().map((row) => row.cost)).toEqual(["0.006", "0.006"]);
  } finally { h.service.dispose(); }
});

test("A1.5 with no key reading there is no key check and the user's own cap holds", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60, warmingCaps: { usd: "0.02", attempts: null } });
  try {
    await h.seedSwipe();
    h.lease();
    await h.send(10_000);
    await drain();
    h.lease();
    expect(await h.stores.quota.getSnapshot(h.profile.id)).toBeNull();
    h.onWarm(() => h.reply(`a1-5-${h.warms.length}`, 4500, "0.006"));
    await h.visibleThrough(10_000, 70_000); // no key check: the reservation dispatches
    await h.visibleThrough(70_000, 130_000); // still no key check: 0.006 + 0.0111 fits the user's own cap
    expect(h.warms.map(({ at }) => at)).toEqual([70_000, 130_000]);
    await h.visibleThrough(130_000, 190_000); // the user's cap: 0.012 + 0.0111 > 0.02
    await h.visibleThrough(190_000, 400_000);
    expect(h.warms).toHaveLength(2);
    expect(await h.stores.quota.getSnapshot(h.profile.id)).toBeNull();
  } finally { h.service.dispose(); }
});

test("the attempts cap stops the series with a frozen reading", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60, warmingCaps: { usd: null, attempts: 1 } });
  try {
    await seedReplaySeries(h, pastObservation);
    h.onWarm(() => h.reply(`cap-attempts-${h.warms.length}`, 4500, "0.006"));
    await h.visibleThrough(10_000, 70_000);
    await h.visibleThrough(70_000, 400_000); // the second attempt is refused on the attempts cap
    expect(h.warms).toHaveLength(1);
    expect(h.rows().map((row) => row.cost)).toEqual(["0.006"]);
  } finally { h.service.dispose(); }
});

test("the spend cap refuses a request that fits alone but not with what the episode already spent", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60, warmingCaps: { usd: "0.015", attempts: null } });
  try {
    await seedReplaySeries(h, pastObservation);
    h.onWarm(() => h.reply(`cap-spend-${h.warms.length}`, 4500, "0.006"));
    await h.visibleThrough(10_000, 70_000); // the reservation 0.0111 fits the 0.015 cap alone
    expect(h.warms).toHaveLength(1);
    await h.visibleThrough(70_000, 400_000); // 0.006 spent + 0.0111 reservation > 0.015
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

test("an unknown settled cost stops the episode's own series", async () => {
  const h = await setup(routes[0], { warmingIntervalSeconds: 60 });
  try {
    await seedReplaySeries(h, pastObservation);
    h.onWarm(() => h.reply(`cap-unknown-${h.warms.length}`, 4500, "unknown"));
    await h.visibleThrough(10_000, 70_000); // the attempt dispatches, the cost comes back unpriced
    await h.visibleThrough(70_000, 400_000); // an unknown episode spend is not spendable again
    expect(h.warms).toHaveLength(1);
    expect(h.rows()[0]?.cost).toBeNull();
  } finally { h.service.dispose(); }
});

test("the time window stays anchored to the foreground completion", async () => {
  const h = await setup(routes[0], { warmingLimitMinutes: "2", warmingIntervalSeconds: 60 });
  try {
    await seedReplaySeries(h, pastObservation);
    h.onWarm(() => h.reply(`window-${h.warms.length}`, 4500, "0.006"));
    await h.visibleThrough(10_000, 70_000); // inside the window ending at 10s + 2 minutes
    expect(h.warms).toHaveLength(1);
    await h.visibleThrough(70_000, 400_000); // 130s is the window end: anchored to the 10s completion,
    expect(h.warms).toHaveLength(1); // not to the attempt's own completion at 70s
  } finally { h.service.dispose(); }
});

// ─── The warm input bound takes the owner's source order (research section 5.5) ───
// A missing number is reachable only on the sliding lane (a replay capture's foreground row is
// gated on reported input tokens at capture time), so the three sources run there without the
// injected proof. The built-in fixture foreground is the lineage base; each slideForeground below
// strictly extends its messages, which re-arms the series on live lineage. The fixture numbers are
// one coherent fiction: the prepared bodies tokenize to exactly 25 and 35 role-labelled tokens
// (the server tokenizer is deterministic), the cache facts put most of that under the reusable
// prefix, and the echo reports 60,000 prompt tokens at a cost below the tiny estimate reservation -
// so a reported bound rejects the reply while an estimated one must never reject it, and a
// reported 60,000-token bound is refused as economically pointless where the estimate would
// dispatch again (owner ruling 2026-12-18).

const slideSourceBase = `${slidePrefix.slice(0, -1)},{"role":"user","content":"original"}]`;
const slideSourceTurn = (label: string): string => `{"role":"user","content":"${label} question"},{"role":"assistant","content":"${label} answer"}`;
const slideExtended = (depth: 2 | 3): string => depth === 2 ? `${slideSourceBase.slice(0, -1)},${slideSourceTurn("second")}]`
  : `${slideSourceBase.slice(0, -1)},${slideSourceTurn("second")},${slideSourceTurn("third")}]`;
const slideCandidateOf = (messagesBytes: string, prefixIdentity: string): OpenRouterPreparedWarmCandidate => ({
  prefixIdentity, prefixBytes: messagesBytes, messagesBytes, boundary: 1, routeTag: slideRoute, serviceTier: "default",
  limitUsd: null, limitMinutes: "30", limitAttempts: null,
  settings: { model: slideModel, cache_control: { type: "ephemeral" }, temperature: 0.25, provider: { only: [slideRoute], allow_fallbacks: false }, service_tier: "default" },
});
const slideReplyOf60k = (id: string): Response => Response.json({ id, provider: "Anthropic", service_tier: "default",
  choices: [{ finish_reason: "stop", message: { role: "assistant", content: "." } }],
  usage: { prompt_tokens: 60_000, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 30_000, cache_write_tokens: 0 }, cost: "0.00001" } });

test("the warm input bound takes the foreground's reported statistics first (sliding)", async () => {
  const h = await setupSliding({ prove: false });
  try {
    h.lease();
    await h.clock.jump(20_000);
    h.lease(); // the lease must cover the new episode's life from its own completion onward
    await h.slideForeground({ candidate: slideCandidateOf(slideExtended(2), "digest-2"), generationId: "fg2",
      inputTokens: 25, cacheReadTokens: 22, cacheWriteTokens: 2 });
    h.onWarm(() => slideReplyOf60k(`s1-${h.warms.length}`));
    await h.visibleThrough(20_000, 300_000); // the reported 25 is the bound
    await h.visibleThrough(300_000, 620_000); // the reply's 60,000 exceeds it: unknown, series stops
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.bytes).toContain("second question");
  } finally { h.service.dispose(); }
});

test("the warm input bound takes the previous identical request's reported tokens next (sliding)", async () => {
  const h = await setupSliding({ prove: false });
  try {
    h.lease();
    await h.clock.jump(20_000);
    h.lease(); // the lease must cover the new episode's life from its own completion onward
    // The foreground row reports no input tokens at all.
    await h.slideForeground({ candidate: slideCandidateOf(slideExtended(2), "digest-2"), generationId: "fg2",
      cacheReadTokens: 22, cacheWriteTokens: 2 });
    h.onWarm(() => slideReplyOf60k(`s2-${h.warms.length}`));
    // Attempt 1 runs on the local pre-estimate (an estimated bound never rejects the provider's
    // reply, and the echo's cost sits under its reservation) and its hit renews the window.
    // Attempt 2 takes the identical body's reported 60,000 - a bound that big is refused as
    // economically pointless, where the tiny estimate would have dispatched again.
    await h.visibleThrough(20_000, 300_000);
    expect(h.warms).toHaveLength(1);
    await h.visibleThrough(300_000, 620_000);
    expect(h.warms).toHaveLength(1);
  } finally { h.service.dispose(); }
});

test("the warm input bound falls back to the server tokenizer pre-estimate with the context budget's margin (sliding)", async () => {
  const h = await setupSliding({ prove: false });
  try {
    h.lease();
    await h.seedKeyLimit("0.05");
    await h.clock.jump(20_000);
    h.lease(); // the lease must cover the new episode's life from its own completion onward
    await h.slideForeground({ candidate: slideCandidateOf(slideExtended(2), "digest-2"), generationId: "fg2",
      cacheReadTokens: 22, cacheWriteTokens: 2 });
    h.onWarm(() => slideReplyOf60k(`s3-${h.warms.length}`));
    // No reported number anywhere: the pre-estimate (25 tokens over the prepared messages)
    // admits the attempt, and its estimated bound accepts the provider's reply.
    await h.visibleThrough(20_000, 300_000);
    expect(h.warms).toHaveLength(1);
    // The context budget's own margin (tokenPadding) enters the estimate: the padded bound passes
    // the remaining credit by far, so a fresh body's attempt is refused before any send.
    await h.stores.providers.update(h.profileId, { tokenPadding: 1_000_000 });
    await h.clock.jump(620_000);
    h.lease();
    await h.slideForeground({ candidate: slideCandidateOf(slideExtended(3), "digest-3"), generationId: "fg3",
      cacheReadTokens: 30, cacheWriteTokens: 2 });
    h.onWarm(() => slideReplyOf60k(`s3-${h.warms.length}`));
    await h.visibleThrough(620_000, 920_000);
    expect(h.warms).toHaveLength(1);
    expect(h.warms[0]?.bytes).toContain("second question");
  } finally { h.service.dispose(); }
});
