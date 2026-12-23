// A3 pins — local manual-warm IDs are intentionally short-lived (research A3, archived probe
// vibe_tavern_plan/reference/openrouter-warm-research/A3/, brought into the live suite for the
// warm-batch step-11 unit). Pins the single-use claim invariants through the HTTP quota routes:
// two-client races, stale replays after settlement, idle eviction (24-entry cap), restart over the
// same database, lost acknowledgements and rejected claims. Setup follows the freshManual shape of
// openrouter-cache-replay-service.test.ts (runtime-injected service, which is what the app runs —
// server-runtime.ts passes chatRuntime). The swipe text is long ("Question " × 1000) so the
// classified outcome is `hit`, as in that fixture.
// Unpaid invariant: `h.warms` counts deliberate dispatches only — every row also pins its spend.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, OpenRouterRequestStore, characters, chats, chatBranches } from "@vibe-tavern/db";
import { chatOpenRouterQuotaRecordSchema, type ChatOpenRouterManualWarmIntent, type ChatOpenRouterManualWarmState } from "@vibe-tavern/api-contracts";
import { EventBus, isRecord } from "@vibe-tavern/domain";
import { createChatQuotaRoutes } from "../src/domain/chat/chat-events-feature.js";
import { createOpenRouterCacheWarmService } from "../src/domain/chat/openrouter-cache-warm-factory.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { getOpenRouterEndpointsMirror, setOpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-lookup.js";
import { OpenRouterEndpointsMirror } from "../src/domain/providers/openrouter-endpoints-mirror.js";
import { FLEX_BUDGET_MS } from "../src/infrastructure/ai/openrouter-flex-retry.js";
import { testFetch } from "./test-fetch-seam.js";
import { SessionRuntime } from "../src/runtime/session/session-runtime.js";
import { guardModelDiscovery } from "./model-discovery-guard.js";
import { OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS } from "../src/server/server-runtime.js";
import { DomainError, domainErrorToJson, httpStatusForDomainError } from "../src/shared/errors.js";

guardModelDiscovery("openrouter.ai");

const previous = getOpenRouterEndpointsMirror();
beforeEach(() => setOpenRouterEndpointsMirror(previous));
afterAll(() => setOpenRouterEndpointsMirror(previous));

const api = "https://openrouter.ai/api/v1";
const model = "google/gemini-4-neon";
const tag = "google-ai-studio/flex";
const provider = "Google AI Studio";
const tier = "flex";
const origin = Date.parse("2040-01-01T00:00:00Z");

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

type WarmState = ChatOpenRouterManualWarmState | undefined;
type Harness = Awaited<ReturnType<typeof setup>>;

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "vt-warm-a3-pins-"));
  const stores = await createStoreContainer(":memory:", root);
  await Promise.all([stores.personas.ensureDefault(), stores.presets.ensureDefault(), stores.uiSettings.ensureDefaults()]);
  const timestamp = new Date(origin).toISOString();
  stores.db.insert(characters).values({ id: "character", name: "Cache", createdAt: timestamp, updatedAt: timestamp }).run();
  const profile = await stores.providers.create({ name: "Cache", providerPreset: "openrouter", endpoint: api, apiKey: "fixture",
    defaultModel: model, proxyMode: "direct", openRouterModelPreferences: { [model]: { routeTag: tag, warmingEnabled: true,
      warmingLimitMinutes: "30", warmingCaps: { usd: null, attempts: null } } } });
  await stores.providers.saveCachedModels(profile.id, [{ modelSlug: model, modelName: "Fixture", capabilities: { vision: false } }]);
  const keyRevision = profile.keyRevision;
  if (!keyRevision) throw new Error("Missing fixture credential revision");
  const clock = new ReplayClock();
  const mirror = new OpenRouterEndpointsMirror(root, () => new Date(clock.now()));
  setOpenRouterEndpointsMirror(mirror);
  const events = new EventBus();
  const runtime = new SessionRuntime(stores, { getActiveProviderProfile: async () => null });

  const warms: { body: unknown; signal?: AbortSignal | null }[] = [];
  function reply(id: string, cached = 4500, cost = "0.0009", output = 5) {
    return Response.json({ id, provider, service_tier: tier, choices: [{ finish_reason: "length", message: { role: "assistant", content: "Reply" } }],
      usage: { prompt_tokens: 5000, completion_tokens: output, completion_tokens_details: { reasoning_tokens: output }, prompt_tokens_details: { cached_tokens: cached }, cost } });
  }
  let onWarm = (): Response | Promise<Response> => reply(`warm-${warms.length}`);
  let foregroundCount = 0;
  const transport = testFetch((url, init) => {
    if (String(url).endsWith("/endpoints")) return Response.json({ data: { id: model, endpoints: [{ tag, provider_name: provider,
      service_tier: tier, supports_implicit_caching: false, supported_parameters: ["max_tokens", "reasoning"],
      pricing: { prompt: "0.000002", completion: "0.00001", internal_reasoning: "0.00001", input_cache_read: "0.0000001", input_cache_write: "0.0000001875" } }] } });
    expect(url).toBe(`${api}/chat/completions`);
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body));
    if (body.max_tokens !== 1) return reply(`foreground-${++foregroundCount}`, 0, "0.01");
    warms.push({ body, signal: init?.signal });
    return onWarm();
  });

  let meter = new OpenRouterMetering(new OpenRouterRequestStore(stores.db), events);
  // ORR-108: the tests below flip the active profile to reach the `no-profile` absence.
  let activeProfileId: string | null = profile.id;
  const resolveActive = async () => (activeProfileId ? stores.providers.getById(activeProfileId) : null);
  let service = createOpenRouterCacheWarmService(meter, mirror, stores, resolveActive,
    { clock, resolveFetch: async () => transport, chatRuntime: runtime.chatRuntime, manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS });
  const mountRoutes = () => {
    const next = createChatQuotaRoutes({ chats: stores.chats, providers: stores.providers,
      openRouterRequests: new OpenRouterRequestStore(stores.db), warm: service });
    next.onError((error, c) => {
      if (error instanceof DomainError) {
        // Mirror the production mapper (app-factory.ts uses the same helpers).
        return c.json(domainErrorToJson(error), httpStatusForDomainError(error) as 400 | 401 | 404 | 409 | 422 | 500 | 502 | 503 | 507);
      }
      return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
    });
    return next;
  };
  let app = mountRoutes();

  const harness = {
    clock, events, stores, profile, warms,
    readiness: async (chatId: string, branchId?: string): Promise<WarmState> => {
      const url = branchId === undefined ? `/api/chats/${chatId}/quota` : `/api/chats/${chatId}/quota?branchId=${branchId}`;
      const quota = chatOpenRouterQuotaRecordSchema.parse(await (await app.request(url)).json());
      return quota.manualWarm;
    },
    post: (chatId: string, intent: ChatOpenRouterManualWarmIntent) => app.request(`/api/chats/${chatId}/warming-once`,
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(intent) }),
    addChat: async (id: string, mode?: string) => {
      const branchId = `branch-${id}`;
      stores.db.insert(chats).values({ id, characterId: "character", activeBranchId: branchId, title: id, createdAt: timestamp, updatedAt: timestamp,
        ...(mode ? { mode } : {}) }).run();
      stores.db.insert(chatBranches).values({ id: branchId, chatId: id, label: "Branch", createdAt: timestamp }).run();
      await stores.messages.addMessage({ chatId: id, branchId, role: "user", authorType: "user", content: "Question ".repeat(1000) });
      const target = await stores.messages.addMessage({ chatId: id, branchId, role: "assistant", authorType: "character", content: "Selected answer" });
      return { chatId: id, branchId, targetId: target.id };
    },
    /** A user turn whose attachment the fixture's model cannot take natively (vision: false) and
     *  that carries no stored description — the vision gate's named refusal for ORR-108. */
    addAttachmentTurn: async (id: string, attachment: Record<string, unknown>) => {
      const branchId = `branch-${id}`;
      return stores.messages.addMessage({ chatId: id, branchId, role: "user", authorType: "user", content: "Look at this",
        attachmentsJson: JSON.stringify([attachment]) });
    },
    rowsOf: (chatId: string) => meter.cacheReceipts(chatId),
    restart: () => {
      service.dispose();
      meter = new OpenRouterMetering(new OpenRouterRequestStore(stores.db), events);
      service = createOpenRouterCacheWarmService(meter, mirror, stores, resolveActive,
        { clock, resolveFetch: async () => transport, chatRuntime: runtime.chatRuntime, manualCatalogueValidMs: OPENROUTER_MANUAL_WARM_CATALOGUE_VALIDITY_MS });
      app = mountRoutes();
    },
    setActiveProfile: (id: string | null) => { activeProfileId = id; },
    waitForWarm: (chatId: string) => service.waitForWarm(chatId),
    reply,
    onWarm: (fn: typeof onWarm) => { onWarm = fn; },
    dispose: () => service.dispose(),
  };
  return harness;
}

/** Fires when the action settles: a readiness re-read shows `ready` with a rotated action id. */
function settledReady(h: Harness, chatId: string, previousActionId: string) {
  const box = Promise.withResolvers<ChatOpenRouterManualWarmState>();
  const controller = new AbortController();
  h.events.on("chat.notification", (event) => {
    if (event.kind !== "openrouter.quota.updated" || event.purpose !== "warm") return;
    void h.readiness(chatId).then((state) => {
      if (state?.status === "ready" && state.intent.actionId !== previousActionId) box.resolve(state);
    }, box.reject);
  }, { signal: controller.signal });
  return { done: box.promise, stop: () => controller.abort() };
}

/** Claims, dispatches through a parked transport, settles the provider and waits for the rotated readiness. */
async function driveOneAction(h: Harness, chatId: string, warmId: string) {
  const ready = await h.readiness(chatId);
  if (ready?.status !== "ready") throw new Error("Expected a ready manual action");
  const settled = settledReady(h, chatId, ready.intent.actionId);
  const parked = Promise.withResolvers<Response>();
  const posted = Promise.withResolvers<void>();
  h.onWarm(() => { posted.resolve(); return parked.promise; });
  const response = await h.post(chatId, ready.intent);
  if (response.status !== 202) throw new Error(`Expected 202, got ${response.status}`);
  await posted.promise;
  parked.resolve(h.reply(warmId));
  const next = await settled.done;
  settled.stop();
  if (next?.status !== "ready") throw new Error("Expected readiness after settlement");
  return { first: ready.intent, next };
}

/** Starts one accepted claim against a parked transport and returns the settle handle. */
async function claimParked(h: Harness, chatId: string) {
  const ready = await h.readiness(chatId);
  if (ready?.status !== "ready") throw new Error("Expected a ready manual action");
  const parked = Promise.withResolvers<Response>();
  const posted = Promise.withResolvers<void>();
  h.onWarm(() => { posted.resolve(); return parked.promise; });
  const response = await h.post(chatId, ready.intent);
  if (response.status !== 202) throw new Error(`Expected 202, got ${response.status}`);
  await posted.promise;
  return { intent: ready.intent, parked };
}

test("A3.1 two tabs race one chat: shared offer, one claim wins, the loser is refused without a second spend", async () => {
  const h = await setup();
  try {
    const { chatId, branchId } = await h.addChat("chat");
    // Each tab opens the Quota sheet: two sequential reads of the same entry.
    const tabA = await h.readiness(chatId);
    const tabB = await h.readiness(chatId, branchId);
    expect(tabA?.status).toBe("ready");
    expect(tabB).toEqual(tabA);
    if (tabA?.status !== "ready" || tabB?.status !== "ready") throw new Error("Expected both tabs to see a ready action");
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    // Tab A clicks first: accepted.
    const first = await h.post(chatId, tabA.intent);
    expect(first.status).toBe(202);
    expect(await first.json()).toEqual({ actionId: tabA.intent.actionId, deadlineMs: FLEX_BUDGET_MS });
    await posted.promise;
    // Tab B re-reads while the flight is parked: the server projects `pending`, not a second offer.
    const mid = await h.readiness(chatId);
    expect(mid).toEqual({ status: "pending", intent: tabA.intent });
    // Tab B clicks the same intent it is showing: refused, single-use token already consumed.
    const second = await h.post(chatId, tabB.intent);
    expect(second.status).toBe(409);
    expect(h.warms).toHaveLength(1);
    // Settle the provider; both tabs then converge on the same rotated projection.
    parked.resolve(h.reply("tab-race"));
    await h.waitForWarm(chatId);
    const afterA = await h.readiness(chatId);
    const afterB = await h.readiness(chatId, branchId);
    expect(afterA).toEqual(afterB);
    expect(afterA).toMatchObject({ status: "ready", lastResult: { outcome: "hit", costUsd: "0.0009", cachedTokens: 4500 } });
    if (afterA?.status !== "ready") throw new Error("Expected readiness after settlement");
    expect(afterA.intent.actionId).not.toBe(tabA.intent.actionId);
    expect(h.warms).toHaveLength(1);
    expect(h.rowsOf(chatId)).toHaveLength(1);
  } finally { h.dispose(); }
});

test("A3.2 desktop and mobile hosts race one chat: concurrent reads share the intent and one claim wins", async () => {
  const h = await setup();
  try {
    const { chatId, branchId } = await h.addChat("chat");
    // Desktop popover and mobile sheet read in parallel; the mobile client passes ?branchId=,
    // the desktop read omits it — both must resolve to the same single offer.
    const [hostA, hostB] = await Promise.all([h.readiness(chatId), h.readiness(chatId, branchId)]);
    expect(hostA?.status).toBe("ready");
    expect(hostB).toEqual(hostA);
    if (hostA?.status !== "ready" || hostB?.status !== "ready") throw new Error("Expected both hosts to see a ready action");
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const accepted = await h.post(chatId, hostA.intent);
    expect(accepted.status).toBe(202);
    await posted.promise;
    const rejected = await h.post(chatId, hostB.intent);
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: { kind: "Conflict", message: "One-shot warming is unavailable for this request." } });
    expect(h.warms).toHaveLength(1);
    parked.resolve(h.reply("host-race"));
    await h.waitForWarm(chatId);
    expect(h.rowsOf(chatId)).toHaveLength(1);
    const settled = await h.readiness(chatId);
    expect(settled).toMatchObject({ status: "ready", lastResult: { outcome: "hit" } });
  } finally { h.dispose(); }
});

test("A3.3 a stale POST replayed after settlement is refused and the next fresh click still spends", async () => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    const { first, next } = await driveOneAction(h, chatId, "first-warm");
    expect(h.warms).toHaveLength(1);
    // The stale POST from before settlement comes back (retry-later UI, proxy replay).
    const replay = await h.post(chatId, first);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { kind: "Conflict" } });
    expect(h.warms).toHaveLength(1);
    expect(h.rowsOf(chatId)).toHaveLength(1);
    // The rotated offer still works: the refusal did not corrupt the entry.
    if (next.status !== "ready") throw new Error("Expected next readiness");
    const { parked, posted } = await (async () => {
      const parked = Promise.withResolvers<Response>();
      const posted = Promise.withResolvers<void>();
      h.onWarm(() => { posted.resolve(); return parked.promise; });
      return { parked, posted };
    })();
    const response = await h.post(chatId, next.intent);
    expect(response.status).toBe(202);
    await posted.promise;
    parked.resolve(h.reply("second"));
    await h.waitForWarm(chatId);
    expect(h.warms).toHaveLength(2);
    expect(h.rowsOf(chatId)).toHaveLength(2);
  } finally { h.dispose(); }
});

test("A3.4 an idle evicted entry (24-entry cap) refuses the stale click; a local reread re-arms a fresh intent", async () => {
  const h = await setup();
  try {
    for (let i = 0; i < 25; i++) await h.addChat(`chat-${i}`);
    const stale = await h.readiness("chat-0");
    if (stale?.status !== "ready") throw new Error("Expected a ready action for chat-0");
    // Fill the map: entries for chat-0..chat-23 (24), then chat-24 evicts the oldest idle entry, chat-0.
    for (let i = 1; i <= 24; i++) {
      const state = await h.readiness(`chat-${i}`);
      expect(state?.status).toBe("ready");
    }
    // The user returns to chat-0 and clicks the still-displayed intent.
    const stalePost = await h.post("chat-0", stale.intent);
    expect(stalePost.status).toBe(409);
    expect(h.warms).toHaveLength(0);
    expect(h.rowsOf("chat-0")).toHaveLength(0);
    // Reopening the Quota sheet re-derives a fresh intent from the same selected message.
    const fresh = await h.readiness("chat-0");
    expect(fresh).toMatchObject({ status: "ready" });
    if (fresh?.status !== "ready") throw new Error("Expected a re-armed action");
    expect(fresh.intent.actionId).not.toBe(stale.intent.actionId);
    expect(fresh.intent.requestId).toBe(stale.intent.requestId);
    // The fresh click spends exactly once.
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const response = await h.post("chat-0", fresh.intent);
    expect(response.status).toBe(202);
    await posted.promise;
    parked.resolve(h.reply("after-eviction"));
    await h.waitForWarm("chat-0");
    expect(h.warms).toHaveLength(1);
    expect(h.rowsOf("chat-0")).toHaveLength(1);
  } finally { h.dispose(); }
});

test("A3.5 after a restart over the same database the old selected-message id is refused and a re-derived intent spends once", async () => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    const before = await h.readiness(chatId);
    if (before?.status !== "ready") throw new Error("Expected a ready action before the restart");
    h.restart();
    // The client kept its pre-restart intent and posts it again.
    const stale = await h.post(chatId, before.intent);
    expect(stale.status).toBe(409);
    expect(h.warms).toHaveLength(0);
    // A fresh Quota read re-derives the action from the same DB state: same selected message id, new token.
    const fresh = await h.readiness(chatId);
    expect(fresh).toMatchObject({ status: "ready" });
    if (fresh?.status !== "ready") throw new Error("Expected readiness after the restart");
    expect(fresh.intent.requestId).toBe(before.intent.requestId);
    expect(fresh.intent.actionId).not.toBe(before.intent.actionId);
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const response = await h.post(chatId, fresh.intent);
    expect(response.status).toBe(202);
    await posted.promise;
    parked.resolve(h.reply("after-restart"));
    await h.waitForWarm(chatId);
    expect(h.warms).toHaveLength(1);
    expect(h.rowsOf(chatId)).toHaveLength(1);
  } finally { h.dispose(); }
});

test.each([
  "wrong action id",
  "stale request id",
  "wrong branch id",
  "malformed action id",
])("A3.6 a stale id never spends: %s", async (variant) => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    const ready = await h.readiness(chatId);
    if (ready?.status !== "ready") throw new Error("Expected a ready action");
    const stale: ChatOpenRouterManualWarmIntent = variant === "wrong action id"
      ? { ...ready.intent, actionId: randomUUID() }
      : variant === "stale request id"
        ? { ...ready.intent, requestId: "deleted-message" }
        : variant === "wrong branch id"
          ? { ...ready.intent, branchId: "other-branch" }
          : { ...ready.intent, actionId: "malformed" };
    const response = await h.post(chatId, stale);
    expect([400, 409]).toContain(response.status);
    expect(h.warms).toHaveLength(0);
    expect(h.rowsOf(chatId)).toHaveLength(0);
    // The valid intent still works: the refusal did not consume or corrupt anything.
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const good = await h.post(chatId, ready.intent);
    expect(good.status).toBe(202);
    await posted.promise;
    parked.resolve(h.reply("still-valid"));
    await h.waitForWarm(chatId);
    expect(h.warms).toHaveLength(1);
  } finally { h.dispose(); }
});

test("A3.7 a local reread restores readiness without a normal reply or an extra spend", async () => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    // Cold readiness with no foreground send, no capture and no spend at all.
    const cold = await h.readiness(chatId);
    expect(cold).toMatchObject({ status: "ready" });
    expect(h.warms).toHaveLength(0);
    expect(h.rowsOf(chatId)).toHaveLength(0);
    // One action settles with a provider refusal (503): the outcome is recorded, not retried. The
    // committed classifier answers a provider refusal as `provider-error` with the provider's own
    // failure answer (the archived probe predates that outcome; the row's boundary is unchanged —
    // readiness restored, free rereads, no normal reply).
    const ready = await h.readiness(chatId);
    if (ready?.status !== "ready") throw new Error("Expected a ready action");
    const settled = settledReady(h, chatId, ready.intent.actionId);
    h.onWarm(() => new Response(null, { status: 503, headers: { "Retry-After": "1" } }));
    expect((await h.post(chatId, ready.intent)).status).toBe(202);
    const afterFailure = await settled.done;
    settled.stop();
    expect(afterFailure).toMatchObject({ status: "ready", lastResult: { outcome: "provider-error", costUsd: null, cachedTokens: null, providerError: { status: 503 } } });
    const warmCount = h.warms.length;
    const rowCount = h.rowsOf(chatId).length;
    expect(warmCount).toBe(1);
    expect(rowCount).toBe(1);
    // Plain quota rereads are free and keep restoring readiness — no normal reply is generated.
    for (let i = 0; i < 3; i++) {
      const reread = await h.readiness(chatId);
      expect(reread).toEqual(afterFailure);
    }
    expect(h.warms.length).toBe(warmCount);
    expect(h.rowsOf(chatId).length).toBe(rowCount);
    // No chat-purpose row exists: nothing generated a normal reply.
    expect(h.rowsOf(chatId).every((row) => row.purpose === "warm")).toBe(true);
  } finally { h.dispose(); }
});

test("A3.8 a lost acknowledgement after provider dispatch cannot duplicate the spend and the read model converges", async () => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    const { intent, parked } = await claimParked(h, chatId);
    // The 202 was sent but never reached the client (connection dropped); its value is discarded.
    // A retry of the identical intent while the flight is parked: refused.
    const retry = await h.post(chatId, intent);
    expect(retry.status).toBe(409);
    // The provider answers; the server settles and rotates.
    parked.resolve(h.reply("lost-ack"));
    await h.waitForWarm(chatId);
    const settled = settledReady(h, chatId, intent.actionId);
    const converged = await settled.done;
    settled.stop();
    expect(converged).toMatchObject({ status: "ready", lastResult: { outcome: "hit", costUsd: "0.0009" } });
    // Even a late replay of the lost-ack intent cannot double-spend.
    const late = await h.post(chatId, intent);
    expect(late.status).toBe(409);
    expect(h.warms).toHaveLength(1);
    expect(h.rowsOf(chatId)).toHaveLength(1);
  } finally { h.dispose(); }
});

// ORR-106 — the warm needs no reply behind it (owner ruling 2026-12-23: a warm must be possible
// even when no message was ever sent). The request follows the branch at dispatch: the empty
// branch sends the assembled prompt plus one "." user message; a message awaiting its answer and
// a deleted reply take the ordinary reply's prompt; a branch with an assistant reply sends the
// body it sent before this unit — recorded in the characterization run on the pre-unit code.

test("an empty branch offers a null-requestId action, warms the assembled prompt plus the . message, and a later message refuses the stale intent", async () => {
  const h = await setup();
  try {
    const timestamp = new Date(origin).toISOString();
    h.stores.db.insert(chats).values({ id: "chat-empty", characterId: "character", activeBranchId: "branch-empty", title: "chat-empty", createdAt: timestamp, updatedAt: timestamp }).run();
    h.stores.db.insert(chatBranches).values({ id: "branch-empty", chatId: "chat-empty", label: "Branch", createdAt: timestamp }).run();
    const ready = await h.readiness("chat-empty");
    if (ready?.status !== "ready") throw new Error("Expected an empty branch to offer the action");
    expect(ready.intent.requestId).toBeNull();
    const settled = settledReady(h, "chat-empty", ready.intent.actionId);
    h.onWarm(() => h.reply("warm-empty"));
    expect((await h.post("chat-empty", ready.intent)).status).toBe(202);
    await settled.done;
    settled.stop();
    expect(h.warms).toHaveLength(1);
    const body = h.warms[0]?.body;
    if (!isRecord(body) || !Array.isArray(body.messages)) throw new Error("Expected the captured warm body");
    expect(body.max_tokens).toBe(1);
    // The assembled prompt — the system message alone, the branch holds no conversation —
    // followed by the "." user message; no prefill rides by default.
    expect(body.messages).toEqual([
      { role: "system", content: "Write Cache's next reply in a fictional chat between Cache and User.\n\nCharacter: Cache" },
      { role: "user", content: "." },
    ]);
    // A message landing after the offer moves the binding: the stale null-requestId intent is refused as before.
    await h.stores.messages.addMessage({ chatId: "chat-empty", branchId: "branch-empty", role: "user", authorType: "user", content: "Late question" });
    expect((await h.post("chat-empty", ready.intent)).status).toBe(409);
    expect(h.warms).toHaveLength(1);
  } finally { h.dispose(); }
});

test("a message awaiting its answer warms the reply's prompt with that message in it", async () => {
  const h = await setup();
  try {
    const { chatId, branchId } = await h.addChat("chat");
    const awaiting = await h.stores.messages.addMessage({ chatId, branchId, role: "user", authorType: "user", content: "New question" });
    const ready = await h.readiness(chatId);
    if (ready?.status !== "ready") throw new Error("Expected the awaiting-turn branch to offer the action");
    expect(ready.intent.requestId).toBe(awaiting.id);
    const settled = settledReady(h, chatId, ready.intent.actionId);
    h.onWarm(() => h.reply("warm-awaiting"));
    expect((await h.post(chatId, ready.intent)).status).toBe(202);
    await settled.done;
    settled.stop();
    expect(h.warms).toHaveLength(1);
    const body = h.warms[0]?.body;
    if (!isRecord(body) || !Array.isArray(body.messages)) throw new Error("Expected the captured warm body");
    expect(body.max_tokens).toBe(1);
    // The ordinary reply's prompt: the awaiting user message rides as the last conversation message.
    expect(body.messages[body.messages.length - 1]).toEqual({ role: "user", content: "New question" });
    expect(JSON.stringify(body.messages)).toContain("New question");
  } finally { h.dispose(); }
});

test("a deleted reply warms the reply's prompt with the question that lost its answer", async () => {
  const h = await setup();
  try {
    const { chatId, branchId } = await h.addChat("chat");
    const history = await h.stores.messages.getMessages(branchId);
    const tail = history[history.length - 1];
    if (!tail || tail.role !== "assistant") throw new Error("Expected an assistant tail");
    await h.stores.messages.deleteMessage(tail.id);
    const ready = await h.readiness(chatId);
    if (ready?.status !== "ready") throw new Error("Expected the deleted-reply branch to offer the action");
    const settled = settledReady(h, chatId, ready.intent.actionId);
    h.onWarm(() => h.reply("warm-deleted"));
    expect((await h.post(chatId, ready.intent)).status).toBe(202);
    await settled.done;
    settled.stop();
    expect(h.warms).toHaveLength(1);
    const body = h.warms[0]?.body;
    if (!isRecord(body) || !Array.isArray(body.messages)) throw new Error("Expected the captured warm body");
    expect(body.max_tokens).toBe(1);
    // The question that lost its answer is the branch's last message: the reply's prompt carries it.
    expect(body.messages[body.messages.length - 1]?.role).toBe("user");
    expect(JSON.stringify(body.messages)).toContain("Question Question");
  } finally { h.dispose(); }
});

test("a branch with an assistant reply sends the same body it sent before this unit", async () => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    const ready = await h.readiness(chatId);
    if (ready?.status !== "ready") throw new Error("Expected a ready action");
    const settled = settledReady(h, chatId, ready.intent.actionId);
    h.onWarm(() => h.reply("warm-same-bytes"));
    expect((await h.post(chatId, ready.intent)).status).toBe(202);
    await settled.done;
    settled.stop();
    expect(h.warms).toHaveLength(1);
    // Recorded in the characterization run on the pre-unit code (ORR-106): the swipe prompt,
    // byte for byte — the assistant tail excluded, the wire's max_tokens 1 and stream false.
    expect(h.warms[0]?.body).toEqual({ model, temperature: 1, provider: { only: [tag], allow_fallbacks: false }, service_tier: tier,
      max_tokens: 1, stream: false, messages: [
        { role: "system", content: "Write Cache's next reply in a fictional chat between Cache and User.\n\nCharacter: Cache" },
        { role: "user", content: "Question ".repeat(1000) } ] });
  } finally { h.dispose(); }
});

test("A3.9 a rejected claim answers 409 with a body that says so, and spends nothing", async () => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    const ready = await h.readiness(chatId);
    if (ready?.status !== "ready") throw new Error("Expected a ready action");
    // A claim that cannot be taken: fabricated action id over the real request id.
    const rejected = await h.post(chatId, { ...ready.intent, actionId: randomUUID() });
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toMatchObject({ error: { kind: "Conflict", message: "One-shot warming is unavailable for this request." } });
    expect(h.warms).toHaveLength(0);
    expect(h.rowsOf(chatId)).toHaveLength(0);
    // The honest intent is untouched by the rejection.
    const parked = Promise.withResolvers<Response>();
    const posted = Promise.withResolvers<void>();
    h.onWarm(() => { posted.resolve(); return parked.promise; });
    const accepted = await h.post(chatId, ready.intent);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ actionId: ready.intent.actionId, deadlineMs: FLEX_BUDGET_MS });
    await posted.promise;
    parked.resolve(h.reply("after-rejection"));
    await h.waitForWarm(chatId);
    expect(h.warms).toHaveLength(1);
    expect(h.rowsOf(chatId)).toHaveLength(1);
  } finally { h.dispose(); }
});

// ORR-108 — the scope read names the absence it sees and the quota record projects it as
// `unavailable`, so the page says why no action is offered. There is no route-level fixture for
// a missing character, and no `no-character` reason any more: deleting a character cascades its
// chat row away (chats.character_id ON DELETE CASCADE), so the route 404s before any scope read
// could see the gap, and the reason left the contract — a null authority is no offer and no name
// (its pin is on the class in openrouter-manual-actions.test.ts). A ready offer, a pending claim
// and the busy answer are unchanged: every A3 test above reads them through the same readiness route.

test("a non-RP chat projects the non-rp-chat absence on its quota record", async () => {
  const h = await setup();
  try {
    await h.addChat("chat", "coauthor");
    expect(await h.readiness("chat")).toEqual({ status: "unavailable", reason: "non-rp-chat" });
  } finally { h.dispose(); }
});

test("a chat without an active provider profile projects the no-profile absence, and restoring the profile restores the offer", async () => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    expect(await h.readiness(chatId)).toMatchObject({ status: "ready" });
    h.setActiveProfile(null);
    expect(await h.readiness(chatId)).toEqual({ status: "unavailable", reason: "no-profile" });
    h.setActiveProfile(h.profile.id);
    expect(await h.readiness(chatId)).toMatchObject({ status: "ready" });
  } finally { h.dispose(); }
});

test("a profile the request cannot be built on projects the unsupported-profile absence", async () => {
  const h = await setup();
  try {
    const { chatId } = await h.addChat("chat");
    expect(await h.readiness(chatId)).toMatchObject({ status: "ready" });
    // A non-official address: the request is no longer the official OpenRouter Chat Completions
    // request the warm builds, whatever else the profile keeps.
    await h.stores.providers.update(h.profile.id, { endpoint: "https://proxy.example/v1" });
    expect(await h.readiness(chatId)).toEqual({ status: "unavailable", reason: "unsupported-profile" });
  } finally { h.dispose(); }
});

/** Claims, settles through the vision gate's named refusal, and answers the rotated readiness. */
async function driveRefusedClick(h: Harness, chatId: string, attachment: Record<string, unknown>) {
  await h.addChat(chatId);
  await h.addAttachmentTurn(chatId, attachment);
  const ready = await h.readiness(chatId);
  if (ready?.status !== "ready") throw new Error("Expected a ready action for the attachment turn");
  const settled = settledReady(h, chatId, ready.intent.actionId);
  expect((await h.post(chatId, ready.intent)).status).toBe(202);
  const after = await settled.done;
  settled.stop();
  return after;
}

test("a click whose image has no stored description settles not-sent with its reason", async () => {
  const h = await setup();
  try {
    const after = await driveRefusedClick(h, "chat",
      { id: "att-1", assetId: "asset-1", type: "image", name: "pic.png", mimeType: "image/png", sizeBytes: 96 });
    // The warm runs no describe step (owner ruling 2026-12-18): the request stays unsent, and the
    // outcome names why (ORR-108). Nothing reached the provider and nothing landed in the ledger.
    expect(after).toMatchObject({ status: "ready",
      lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null, notSentReason: "image-not-described" } });
    expect(h.warms).toHaveLength(0);
    expect(h.rowsOf("chat")).toHaveLength(0);
  } finally { h.dispose(); }
});

test("a click whose voice note has no transcript settles not-sent with its reason", async () => {
  const h = await setup();
  try {
    const after = await driveRefusedClick(h, "chat",
      { id: "att-2", assetId: "asset-2", type: "audio", name: "note.webm", mimeType: "audio/webm", sizeBytes: 96 });
    expect(after).toMatchObject({ status: "ready",
      lastResult: { outcome: "not-sent", costUsd: null, cachedTokens: null, notSentReason: "voice-not-transcribed" } });
    expect(h.warms).toHaveLength(0);
    expect(h.rowsOf("chat")).toHaveLength(0);
  } finally { h.dispose(); }
});
