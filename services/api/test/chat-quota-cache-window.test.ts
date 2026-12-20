import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  chatBranches,
  characters,
  chats,
  createStoreContainer,
  OpenRouterCacheObservationStore,
  OpenRouterRequestStore,
  type AppDb,
} from "@vibe-tavern/db";
import { chatOpenRouterQuotaRecordSchema, type ChatOpenRouterQuotaRecord } from "@vibe-tavern/api-contracts";
import { createChatQuotaRoutes } from "../src/domain/chat/chat-events-feature.js";
import { OpenRouterCacheObservationCollector } from "../src/domain/chat/openrouter-cache-observation-collector.js";
import { OpenRouterCacheObservationLearner } from "../src/domain/chat/openrouter-cache-observation-learner.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { fingerprintOpenRouterRequest, type OpenRouterPrefixFingerprint } from "../src/domain/chat/openrouter-prefix-fingerprint.js";
import { testFetch } from "./test-fetch-seam.js";

// The implicit-cache report's step-5 verification and confirmation lists, run through the real
// seams — the collector, the pair decision, the learner, the store, the estimator and the quota
// read model — over real template-backed stores. The report Diagnosis's three owner examples are
// rebuilt the way step 2 rebuilt them (growing history, tail-changed swipe, exact replay) and end
// in a window or in "collecting" as their evidence warrants. The fake transport counts every
// call: the read model must add none — the fixtures dispatch through the metering ledger, never
// through HTTP.

const MODEL = "google/gemini-4-neon";
const ROUTE = "google-ai-studio/flex";
const REPORTED_PROVIDER = "Google";
const TIER = "default";
const CHAT = "window-chat";
const BRANCH = "window-branch";
/** Example 1's dispatch gap: 5 min 12 s after the previous completion. */
const EXAMPLE_1_GAP_MS = 312_000;
/** Example 2's dispatch gap: 26 min. */
const EXAMPLE_2_GAP_MS = 1_560_000;
/** Example 3's dispatch gap: 56 s. */
const EXAMPLE_3_GAP_MS = 56_000;

const originalFetch = globalThis.fetch;
let transportCalls = 0;
beforeEach(() => {
  transportCalls = 0;
  globalThis.fetch = testFetch(() => {
    transportCalls += 1;
    throw new Error("Reading the learned cache window must not invoke fetch");
  });
});
afterAll(() => { globalThis.fetch = originalFetch; });

function seedChat(db: AppDb): void {
  const stamp = new Date().toISOString();
  db.insert(characters).values({ id: `character-${CHAT}`, name: "Window", createdAt: stamp, updatedAt: stamp }).run();
  db.insert(chats).values({ id: CHAT, characterId: `character-${CHAT}`, activeBranchId: BRANCH, title: "Window", createdAt: stamp, updatedAt: stamp }).run();
  db.insert(chatBranches).values({ id: BRANCH, chatId: CHAT, label: "Branch", createdAt: stamp }).run();
}

type Stores = Awaited<ReturnType<typeof createStoreContainer>>;

interface Fixture {
  stores: Stores;
  profile: Awaited<ReturnType<Stores["providers"]["create"]>>;
  cache: OpenRouterCacheObservationStore;
  collector: OpenRouterCacheObservationCollector;
  meter: OpenRouterMetering;
  app: Hono;
  fingerprintKey: string;
}

/** One observation chain over real stores: learner → collector → metering, plus the quota
 *  routes with the observation store wired — the whole seam the row's field reads. A reopened
 *  database (the restart) re-opens with `seed: false` and the same profile id. */
async function setup(options: { dbPath?: string; dataDir?: string; seed?: boolean; restore?: boolean; profileId?: string } = {}): Promise<Fixture> {
  const root = options.dataDir ?? (await mkdtemp(join(tmpdir(), "vt-cache-window-")));
  const stores = await createStoreContainer(options.dbPath ?? ":memory:", root);
  if (options.seed !== false) seedChat(stores.db);
  const profile = options.profileId ? await stores.providers.getById(options.profileId) : await stores.providers.create({
    name: "Gemini Window", providerPreset: "openrouter", endpoint: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-window", defaultModel: MODEL, openRouterModelPreferences: { [MODEL]: { routeTag: ROUTE } },
  });
  if (!profile?.keyRevision) throw new Error("The fixture must have a stored key revision");
  const requests = new OpenRouterRequestStore(stores.db);
  const learner = new OpenRouterCacheObservationLearner(stores.openRouterCache);
  const fingerprintKey = learner.ensureFingerprintKey();
  const collector = new OpenRouterCacheObservationCollector(fingerprintKey);
  // The restart's sequence: persisted latest observations load before any dispatch, so the
  // first request of the new process pairs with the last one of the old (report step 3).
  if (options.restore) for (const observation of learner.restoredObservations()) collector.restore(observation);
  collector.onEligiblePair((pair) => learner.recordPair(pair));
  // The second seam server-runtime runs: the branch's latest observation persists at EVERY
  // settle, so the row carries the branch's actual last request, not only eligible pairs'.
  collector.onObservationSettled((observation) => learner.recordSettled(observation));
  const meter = new OpenRouterMetering(requests, undefined, collector);
  const app = new Hono().route("/", createChatQuotaRoutes({
    chats: stores.chats, openRouterRequests: requests, providers: stores.providers, cacheObservations: stores.openRouterCache,
  }));
  return { stores, profile, cache: stores.openRouterCache, collector, meter, app, fingerprintKey };
}

interface TurnSpec {
  sentAt: number;
  fingerprint: OpenRouterPrefixFingerprint;
  /** The receipt half; left out for a request that never settles (a missing receipt). */
  receipt?: { ok: boolean; inputTokens?: number; cacheReadTokens?: number };
  purpose?: "chat" | "warm";
  warmKind?: "manual" | "automatic";
}

function send(fixture: Fixture, spec: TurnSpec): { requestId: string; settle: ReturnType<OpenRouterMetering["begin"]>["settle"] } {
  const { requestId, settle } = fixture.meter.begin({
    sentAt: spec.sentAt, freeAttempt: false, providerProfileId: fixture.profile.id, keyRevision: fixture.profile.keyRevision!,
    chatId: CHAT, branchId: BRANCH, purpose: spec.purpose ?? "chat", model: MODEL, routeTag: ROUTE,
    warmKind: spec.warmKind, fingerprint: spec.fingerprint,
  });
  if (spec.receipt) {
    settle({
      sentAt: spec.sentAt,
      ...(spec.receipt.inputTokens !== undefined ? { inputTokens: spec.receipt.inputTokens } : {}),
      ...(spec.receipt.cacheReadTokens !== undefined ? { cacheReadTokens: spec.receipt.cacheReadTokens } : {}),
      provider: REPORTED_PROVIDER, serviceTier: TIER,
    }, { ok: spec.receipt.ok });
  }
  return { requestId, settle };
}

/** The exact completion the collector stamped — the time origin every fixture gap is computed
 * from, so a test's gap lands where the test says it does. */
function completedAtOf(fixture: Fixture, requestId: string): number {
  const record = fixture.collector.observations(CHAT, BRANCH).find((observation) => observation.requestId === requestId);
  if (record?.completedAt === undefined) throw new Error(`The fixture request ${requestId} must have settled`);
  return record.completedAt;
}

/** One fingerprint of the report's examples: a ~5 KB stable first message past the 4,000-byte
 *  prefix floor plus `turns`-1 small turns; `tail` changes the last message (a swipe);
 *  `settings` changes the prefix-shaping inputs (a changed early injection). */
function promptFingerprint(fixture: Fixture, turns: number, tail?: string, settings?: Record<string, unknown>): OpenRouterPrefixFingerprint {
  const messages: unknown[] = [];
  for (let index = 0; index < turns; index++) {
    messages.push(index === 0
      ? { role: "system", content: `stable prefix ${"x".repeat(5000)}` }
      : { role: "user", content: index === turns - 1 && tail !== undefined ? tail : `turn ${index}` });
  }
  return fingerprintOpenRouterRequest(fixture.fingerprintKey, settings ? { messages, ...settings } : { messages });
}

async function readQuota(app: Hono): Promise<ChatOpenRouterQuotaRecord> {
  const response = await app.request(`/api/chats/${CHAT}/quota`);
  expect(response.status).toBe(200);
  return chatOpenRouterQuotaRecordSchema.parse(await response.json());
}

describe("learned cache window — the report Diagnosis's three examples, as step 2 rebuilt them", () => {
  test("example 1: a next turn 5 min 12 s later that misses ends in collecting, anchored to nothing", async () => {
    const fixture = await setup();
    const hit = send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 15), receipt: { ok: true, inputTokens: 16_000, cacheReadTokens: 15_500 } });
    const miss = send(fixture, {
      sentAt: completedAtOf(fixture, hit.requestId) + EXAMPLE_1_GAP_MS,
      fingerprint: promptFingerprint(fixture, 16), receipt: { ok: true, inputTokens: 16_860, cacheReadTokens: 0 },
    });
    // The pair is eligible and counts: one growing-history miss, in its band, gap from the hit's completion.
    const pair = fixture.cache.getPairObservation(miss.requestId);
    expect(pair).toMatchObject({ elapsedBand: "5-10m", hit: false, gapMs: EXAMPLE_1_GAP_MS });
    const quota = await readQuota(fixture.app);
    expect(quota.cacheWindow).toEqual({
      providerProfileId: fixture.profile.id, model: MODEL, routeTag: ROUTE,
      windowMs: 0, hitRatePercent: 0, sampleCount: 1,
      lastHitCompletedAt: null, collecting: true,
    });
    expect(transportCalls).toBe(0);
  });

  test("example 2: a swipe 26 min later whose final block moved stays collecting — the tail is free", async () => {
    const fixture = await setup();
    const hit = send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 19, "swipe A"), receipt: { ok: true, inputTokens: 18_000, cacheReadTokens: 17_000 } });
    const miss = send(fixture, {
      sentAt: completedAtOf(fixture, hit.requestId) + EXAMPLE_2_GAP_MS,
      fingerprint: promptFingerprint(fixture, 19, "swipe B"), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 0 },
    });
    const pair = fixture.cache.getPairObservation(miss.requestId);
    expect(pair).toMatchObject({ elapsedBand: "15-30m", hit: false, gapMs: EXAMPLE_2_GAP_MS });
    const quota = await readQuota(fixture.app);
    expect(quota.cacheWindow).toMatchObject({ sampleCount: 1, lastHitCompletedAt: null, collecting: true, routeTag: ROUTE });
    expect(transportCalls).toBe(0);
  });

  test("example 3: identical swipes 56 s apart that hit — twenty pairs end in a supported window", async () => {
    const fixture = await setup();
    let previousCompletedAt = Date.now();
    let lastRequestId = "";
    for (let index = 0; index <= 20; index++) {
      const sent = send(fixture, {
        sentAt: previousCompletedAt + EXAMPLE_3_GAP_MS,
        fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 },
      });
      previousCompletedAt = completedAtOf(fixture, sent.requestId);
      lastRequestId = sent.requestId;
    }
    const quota = await readQuota(fixture.app);
    expect(quota.cacheWindow).toEqual({
      providerProfileId: fixture.profile.id, model: MODEL, routeTag: ROUTE,
      windowMs: 60_000, hitRatePercent: 100, sampleCount: 20,
      lastHitCompletedAt: new Date(fixture.cache.getLatestObservation(BRANCH)!.completedAt).toISOString(),
      collecting: false,
    });
    // The anchor is the branch's latest hit — the 21st request, which itself completed last.
    expect(fixture.cache.getLatestObservation(BRANCH)!.requestId).toBe(lastRequestId);
    expect(transportCalls).toBe(0);
  });
});

describe("learned cache window — the verification list", () => {
  test("a changed early injection leaves the window's evidence untouched — the anchor follows the branch's actual latest request", async () => {
    const fixture = await setup();
    let previousCompletedAt = Date.now();
    for (let index = 0; index <= 20; index++) {
      const sent = send(fixture, {
        sentAt: previousCompletedAt + EXAMPLE_3_GAP_MS,
        fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 },
      });
      previousCompletedAt = completedAtOf(fixture, sent.requestId);
    }
    const before = (await readQuota(fixture.app)).cacheWindow;
    expect(before).toMatchObject({ collecting: false, sampleCount: 20 });
    // A changed early injection: the prefix-shaping settings move, the messages do not.
    const changed = send(fixture, {
      sentAt: previousCompletedAt + EXAMPLE_3_GAP_MS,
      fingerprint: promptFingerprint(fixture, 19, undefined, { reasoning: { effort: "high" } }),
      receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 },
    });
    expect(fixture.cache.getPairObservation(changed.requestId)).toBeNull();
    // The pooled answer is untouched — the same pool, the same counts — while the anchor moved
    // to the branch's ACTUAL latest request: the changed one, which itself reported a hit.
    const after = await readQuota(fixture.app).then((quota) => quota.cacheWindow);
    expect(after).toMatchObject({ windowMs: 60_000, hitRatePercent: 100, sampleCount: 20, collecting: false });
    expect(after?.lastHitCompletedAt).toBe(new Date(completedAtOf(fixture, changed.requestId)).toISOString());
    expect(transportCalls).toBe(0);
  });

  test("a missing receipt yields no pair and leaves the window untouched", async () => {
    const fixture = await setup();
    // The first request is the branch's cold start and pairs with nothing; the second makes
    // the one pair the window's collecting state rests on.
    send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    const hit = send(fixture, { sentAt: Date.now() + EXAMPLE_3_GAP_MS, fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    const before = (await readQuota(fixture.app)).cacheWindow;
    expect(before).toMatchObject({ collecting: true, sampleCount: 1, lastHitCompletedAt: new Date(completedAtOf(fixture, hit.requestId)).toISOString() });
    // Dispatched, never settled: no verdict, no pair, no anchor change.
    const unsettled = send(fixture, { sentAt: Date.now() + 2 * EXAMPLE_3_GAP_MS, fingerprint: promptFingerprint(fixture, 19) });
    expect(fixture.cache.getPairObservation(unsettled.requestId)).toBeNull();
    expect(await readQuota(fixture.app).then((quota) => quota.cacheWindow)).toEqual(before);
    expect(transportCalls).toBe(0);
  });

  test("a miss after a hit leaves the pool's counts and gives no anchor", async () => {
    const fixture = await setup();
    const cold = send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    const hit = send(fixture, {
      sentAt: completedAtOf(fixture, cold.requestId) + EXAMPLE_3_GAP_MS,
      fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 },
    });
    // The one pair the pool holds; the row is the hit — the anchor is live so far.
    expect(fixture.cache.listPoolObservations(fixture.cache.getLatestObservation(BRANCH)!.lastPairPoolKey!)).toHaveLength(1);
    expect(fixture.cache.getLatestObservation(BRANCH)!.requestId).toBe(hit.requestId);
    // A later miss whose own pair refuses (a changed early injection): nothing counts, and the
    // anchor is NOT the older hit — the branch's actual latest request reported no hit.
    const refusedMiss = send(fixture, {
      sentAt: completedAtOf(fixture, hit.requestId) + EXAMPLE_3_GAP_MS,
      fingerprint: promptFingerprint(fixture, 19, undefined, { reasoning: { effort: "high" } }),
      receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 0 },
    });
    expect(fixture.cache.getPairObservation(refusedMiss.requestId)).toBeNull();
    const quota = await readQuota(fixture.app);
    expect(quota.cacheWindow).toEqual({
      providerProfileId: fixture.profile.id, model: MODEL, routeTag: ROUTE,
      windowMs: 0, hitRatePercent: 0, sampleCount: 1,
      lastHitCompletedAt: null, collecting: true,
    });
    expect(transportCalls).toBe(0);
  });

  test("a branch with observations and no pair yet gives the collecting field with a zero count", async () => {
    const fixture = await setup();
    const only = send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    // Learning has begun — the settle persisted the branch's first observation, a cold start
    // that never headed a pair — but there is nothing to count: no pool key on the row.
    expect(fixture.cache.getLatestObservation(BRANCH)).toMatchObject({ requestId: only.requestId, lastPairPoolKey: null });
    const quota = await readQuota(fixture.app);
    expect(quota.cacheWindow).toEqual({
      providerProfileId: fixture.profile.id, model: MODEL, routeTag: ROUTE,
      windowMs: 0, hitRatePercent: 0, sampleCount: 0,
      lastHitCompletedAt: new Date(completedAtOf(fixture, only.requestId)).toISOString(), collecting: true,
    });
    expect(transportCalls).toBe(0);
  });

  test("a rotated key retires the field; the charges stay", async () => {
    const fixture = await setup();
    send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    send(fixture, { sentAt: Date.now() + EXAMPLE_3_GAP_MS, fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    const before = await readQuota(fixture.app);
    expect(before.cacheWindow).toMatchObject({ collecting: true, sampleCount: 1 });
    await fixture.stores.providers.update(fixture.profile.id, { apiKey: "sk-or-rotated" });
    const after = await readQuota(fixture.app);
    expect(after.cacheWindow).toBeUndefined();
    expect(after.totals).toEqual(before.totals);
    expect(after.lastReply).toEqual(before.lastReply);
    expect(transportCalls).toBe(0);
  });

  test("an intervening warm is the previous member of the next pair: the idle gap counts from the warm's completion, never further back", async () => {
    const fixture = await setup();
    const hit = send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    const warmAt = completedAtOf(fixture, hit.requestId) + 30_000;
    const warm = send(fixture, { sentAt: warmAt, fingerprint: promptFingerprint(fixture, 19), purpose: "warm", warmKind: "manual", receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    const warmCompletedAt = completedAtOf(fixture, warm.requestId);
    const next = send(fixture, {
      sentAt: warmCompletedAt + 59_000, fingerprint: promptFingerprint(fixture, 19),
      receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 },
    });
    // The next chat request's pair: the warm is its previous member, so the gap runs from the
    // warm's completion — 59 s, the under-1m band — and never from the chat hit 89 s back.
    const pair = fixture.cache.getPairObservation(next.requestId);
    expect(pair).toMatchObject({ gapMs: 59_000, elapsedBand: "under-1m", hit: true });
    expect(pair?.poolKey).not.toContain("manual-warm");
    // The warm's own pair pools in its own lane.
    const warmPair = fixture.cache.getPairObservation(warm.requestId);
    expect(warmPair?.poolKey).toContain("|manual-warm|");
    // The read model reads the chat pool only: one observation, still collecting — and the
    // anchor is the branch's latest hit, the request that just completed.
    const quota = await readQuota(fixture.app);
    expect(quota.cacheWindow).toMatchObject({
      sampleCount: 1, collecting: true,
      lastHitCompletedAt: new Date(completedAtOf(fixture, next.requestId)).toISOString(),
    });
    expect(transportCalls).toBe(0);
  });

  test("a duplicate settlement counts once", async () => {
    const fixture = await setup();
    const hit = send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 15), receipt: { ok: true, inputTokens: 16_000, cacheReadTokens: 15_500 } });
    const miss = send(fixture, {
      sentAt: completedAtOf(fixture, hit.requestId) + EXAMPLE_1_GAP_MS,
      fingerprint: promptFingerprint(fixture, 16), receipt: { ok: true, inputTokens: 16_860, cacheReadTokens: 0 },
    });
    // The same receipt settles twice through the metering sink.
    miss.settle({ sentAt: completedAtOf(fixture, hit.requestId) + EXAMPLE_1_GAP_MS, inputTokens: 16_860, cacheReadTokens: 0, provider: REPORTED_PROVIDER, serviceTier: TIER }, { ok: true });
    const pair = fixture.cache.getPairObservation(miss.requestId);
    expect(fixture.cache.listPoolObservations(pair!.poolKey)).toHaveLength(1);
    const quota = await readQuota(fixture.app);
    expect(quota.cacheWindow).toMatchObject({ sampleCount: 1, collecting: true });
    expect(transportCalls).toBe(0);
  });

  test("a restart keeps the counts and the field, and a pair spans it", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-cache-window-restart-"));
    const dbPath = join(root, "vibe-tavern.db");
    const first = await setup({ dbPath, dataDir: root });
    let previousCompletedAt = Date.now();
    for (let index = 0; index <= 20; index++) {
      const sent = send(first, {
        sentAt: previousCompletedAt + EXAMPLE_3_GAP_MS,
        fingerprint: promptFingerprint(first, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 },
      });
      previousCompletedAt = completedAtOf(first, sent.requestId);
    }
    const before = await readQuota(first.app);
    expect(before.cacheWindow).toMatchObject({ windowMs: 60_000, hitRatePercent: 100, sampleCount: 20, collecting: false });

    // A new service over the same database: the read model needs no collector — the counts and
    // the field come from the persisted rows alone.
    const restarted = await setup({ dbPath, seed: false, restore: true, profileId: first.profile.id });
    expect(await readQuota(restarted.app).then((quota) => quota.cacheWindow)).toEqual(before.cacheWindow);

    // The first request after the restart pairs with the restored observation, and the field
    // gains the pair.
    const spanning = send(restarted, {
      sentAt: restarted.cache.getLatestObservation(BRANCH)!.completedAt + EXAMPLE_3_GAP_MS,
      fingerprint: promptFingerprint(restarted, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 },
    });
    expect(restarted.cache.getPairObservation(spanning.requestId)).toMatchObject({ gapMs: EXAMPLE_3_GAP_MS, hit: true });
    const after = await readQuota(restarted.app);
    expect(after.cacheWindow).toMatchObject({ windowMs: 60_000, hitRatePercent: 100, sampleCount: 21, collecting: false });
    expect(after.cacheWindow).not.toEqual(before.cacheWindow);
    expect(transportCalls).toBe(0);
  });
});

describe("learned cache window — the confirmation list", () => {
  test("an explicit estimate still shows alone when both exist", async () => {
    const fixture = await setup();
    const hit = send(fixture, { sentAt: Date.now(), fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 16_465 } });
    send(fixture, { sentAt: completedAtOf(fixture, hit.requestId) + EXAMPLE_1_GAP_MS, fingerprint: promptFingerprint(fixture, 19), receipt: { ok: true, inputTokens: 18_734, cacheReadTokens: 0 } });
    // The same branch also carries evidence-backed cache facts: a confirmed write anchors the
    // proven estimate.
    const writeAt = Date.now();
    const write = fixture.meter.begin({
      sentAt: writeAt, freeAttempt: false, providerProfileId: fixture.profile.id, keyRevision: fixture.profile.keyRevision!,
      chatId: CHAT, branchId: BRANCH, purpose: "chat", model: MODEL, routeTag: ROUTE, fingerprint: promptFingerprint(fixture, 19, "swipe C"),
    });
    write.settle({
      sentAt: writeAt, inputTokens: 18_734, cacheReadTokens: 0, provider: REPORTED_PROVIDER, serviceTier: TIER,
      cachePolicy: "claude", cacheRequestTtl: "5m", cachePrefixIdentity: "prefix-1", cacheRouteTag: ROUTE, cacheWriteTokens: 100, cacheEventAt: writeAt,
    }, { ok: true });
    const quota = await readQuota(fixture.app);
    expect(quota.cacheEstimate).toMatchObject({ state: "warm", provenance: { providerProfileId: fixture.profile.id, model: MODEL, routeTag: ROUTE, ttl: "5m" } });
    expect(quota.cacheWindow).toBeUndefined();
    expect(transportCalls).toBe(0);
  });

  test("without the observation store the record carries no window at all", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-cache-window-nowire-"));
    const stores = await createStoreContainer(":memory:", root);
    seedChat(stores.db);
    const requests = new OpenRouterRequestStore(stores.db);
    const app = new Hono().route("/", createChatQuotaRoutes({ chats: stores.chats, openRouterRequests: requests, providers: stores.providers }));
    const quota = chatOpenRouterQuotaRecordSchema.parse(await (await app.request(`/api/chats/${CHAT}/quota`)).json());
    expect(quota.cacheWindow).toBeUndefined();
    expect(transportCalls).toBe(0);
  });
});
