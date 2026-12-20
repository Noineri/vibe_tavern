import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chatBranches,
  characters,
  chats,
  createDb,
  createStoreContainer,
  OpenRouterCacheObservationStore,
  OpenRouterRequestStore,
  type AppDb,
  type OpenRouterCachePairObservationInsert,
} from "@vibe-tavern/db";
import { OpenRouterCacheObservationCollector } from "../src/domain/chat/openrouter-cache-observation-collector.js";
import type { OpenRouterCacheObservation } from "../src/domain/chat/openrouter-cache-observation.js";
import { OpenRouterCacheObservationLearner, OPENROUTER_CACHE_POOL_MAX_ROWS, openRouterElapsedTimeBand, openRouterPoolKey, type OpenRouterCacheLearnerStore } from "../src/domain/chat/openrouter-cache-observation-learner.js";
import { OpenRouterMetering } from "../src/domain/chat/openrouter-metering.js";
import { decideOpenRouterPair } from "../src/domain/chat/openrouter-pair-eligibility.js";
import { fingerprintOpenRouterRequest, OPENROUTER_FINGERPRINT_FORMAT_VERSION } from "../src/domain/chat/openrouter-prefix-fingerprint.js";

// The observation learner of the implicit-cache report's step 3: the collector hands it each
// eligible pair, it writes the pair row (idempotent by pair id), keeps the pool's cap and
// horizon, persists the branch's latest observation, and owns the fingerprint secret. The
// restart path, the no-text rule and the failed-write isolation are pinned here, on real
// databases built through createDb / createStoreContainer — never a raw handle.

const MODEL = "anthropic/test";
const PROFILE = "profile";
const REV = "rev-1";
const PROVIDER = "Anthropic";
const TIER = "default";
/** Planted prompt text: no stored row may ever carry it. */
const SECRET_PROMPT = "PROMPT-TEXT-THAT-MUST-NOT-BE-PERSISTED";
const FIXED_NOW = Date.parse("2026-03-01T00:00:00.000Z");
/** The pool every default fixture pair lands in (model|provider|tier|kind|contextBand|prefixBand). */
const POOL_KEY = openRouterPoolKey({ model: MODEL, provider: PROVIDER, serviceTier: TIER, kind: "growing-history", contextBand: "16k-32k", prefixBand: "4k-16k" });

/** A fingerprint over a prompt whose first message shares ~5 KB across the members of a pair —
 * past the 4,000-byte prefix floor, and carrying the planted marker text that must never persist.
 * `turns` is the history length: a larger later member is a growing history, an equal one an
 * exact replay. */
function sharedFingerprint(key: string, turns: number) {
  const messages: unknown[] = [];
  for (let index = 0; index < turns; index++) {
    messages.push(index === 0
      ? { role: "user", content: `${SECRET_PROMPT}${"x".repeat(5000)}` }
      : { role: "user", content: `a later turn ${index}` });
  }
  return fingerprintOpenRouterRequest(key, { messages });
}

let seq = 0;

function observation(overrides: Partial<OpenRouterCacheObservation> = {}): OpenRouterCacheObservation {
  seq += 1;
  return {
    requestId: `obs-${seq}`,
    sequence: seq,
    chatId: "chat",
    branchId: "branch",
    purpose: "chat",
    model: MODEL,
    providerProfileId: PROFILE,
    keyRevision: REV,
    routeTag: null,
    sentAt: FIXED_NOW + seq * 60_000,
    fingerprint: sharedFingerprint("learner-key", 1),
    ...overrides,
  };
}

/** A settled, cache-reporting observation — the shape an eligible pair's previous member has. */
function settledHit(overrides: Partial<OpenRouterCacheObservation> = {}): OpenRouterCacheObservation {
  return observation({
    completedAt: FIXED_NOW,
    receipt: { ok: true, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER, pinMismatch: false },
    ...overrides,
  });
}

/** The default later member of an eligible fixture pair: same identity, a reported hit, and a
 * one-turn-longer history — a growing history in the default pool. */
function laterHit(overrides: Partial<OpenRouterCacheObservation> = {}): OpenRouterCacheObservation {
  return observation({
    completedAt: FIXED_NOW + 30_000,
    fingerprint: sharedFingerprint("learner-key", 2),
    receipt: { ok: true, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER },
    ...overrides,
  });
}

/** Decide the pair and hand back an eligible pair — failing loudly with the refusal reason when
 * the fixture is not comparable, so a broken fixture never reads as a green rule. */
function eligiblePair(previous: OpenRouterCacheObservation, next: OpenRouterCacheObservation) {
  const verdict = decideOpenRouterPair(previous, next);
  if (!verdict.eligible) throw new Error(`Fixture pair must be eligible (refused: ${verdict.reason})`);
  return { previous, next, verdict };
}

function seedChat(db: AppDb, chatId = "chat", branchId = "branch"): void {
  const stamp = new Date(FIXED_NOW).toISOString();
  db.insert(characters).values({ id: `character-${chatId}`, name: "Learner", createdAt: stamp, updatedAt: stamp }).run();
  db.insert(chats).values({ id: chatId, characterId: `character-${chatId}`, activeBranchId: branchId, title: "Learner", createdAt: stamp, updatedAt: stamp }).run();
  db.insert(chatBranches).values({ id: branchId, chatId, label: "Branch", createdAt: stamp }).run();
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "vt-cache-learner-"));
  const stores = await createStoreContainer(":memory:", root);
  seedChat(stores.db);
  const learner = new OpenRouterCacheObservationLearner(stores.openRouterCache, { now: () => FIXED_NOW });
  return { root, stores, learner };
}

describe("openRouterElapsedTimeBand", () => {
  test("fixed named edges, open-ended above the last", () => {
    expect(openRouterElapsedTimeBand(0)).toBe("under-1m");
    expect(openRouterElapsedTimeBand(59_999)).toBe("under-1m");
    expect(openRouterElapsedTimeBand(60_000)).toBe("1-3m");
    expect(openRouterElapsedTimeBand(3 * 60_000)).toBe("3-5m");
    expect(openRouterElapsedTimeBand(5 * 60_000)).toBe("5-10m");
    expect(openRouterElapsedTimeBand(10 * 60_000)).toBe("10-15m");
    expect(openRouterElapsedTimeBand(15 * 60_000)).toBe("15-30m");
    expect(openRouterElapsedTimeBand(30 * 60_000)).toBe("30-60m");
    expect(openRouterElapsedTimeBand(60 * 60_000)).toBe("1-3h");
    expect(openRouterElapsedTimeBand(180 * 60_000)).toBe("over-3h");
    expect(openRouterElapsedTimeBand(6 * 3_600_000)).toBe("over-3h");
  });
});

describe("openRouterPoolKey", () => {
  test("one model on one reported route and tier, one kind, one of each band — built in one function", () => {
    const key = POOL_KEY;
    expect(key).toBe(`${MODEL}|${PROVIDER}|${TIER}|growing-history|16k-32k|4k-16k`);
    expect(key).not.toBe(openRouterPoolKey({ model: "other", provider: PROVIDER, serviceTier: TIER, kind: "growing-history", contextBand: "16k-32k", prefixBand: "4k-16k" }));
    expect(key).not.toBe(openRouterPoolKey({ model: MODEL, provider: PROVIDER, serviceTier: "priority", kind: "growing-history", contextBand: "16k-32k", prefixBand: "4k-16k" }));
    expect(key).not.toBe(openRouterPoolKey({ model: MODEL, provider: PROVIDER, serviceTier: TIER, kind: "manual-warm", contextBand: "16k-32k", prefixBand: "4k-16k" }));
    expect(key).not.toBe(openRouterPoolKey({ model: MODEL, provider: PROVIDER, serviceTier: TIER, kind: "growing-history", contextBand: "8k-16k", prefixBand: "4k-16k" }));
    expect(key).not.toBe(openRouterPoolKey({ model: MODEL, provider: PROVIDER, serviceTier: TIER, kind: "growing-history", contextBand: "16k-32k", prefixBand: "16k-64k" }));
  });
});

describe("OpenRouterCacheObservationLearner — recording through the collector", () => {
  test("the collector feeds each eligible pair: it lands in its pool and band, counts derive from the row", async () => {
    const { learner, stores } = await setup();
    const collector = new OpenRouterCacheObservationCollector("feed-key");
    collector.onEligiblePair((pair) => learner.recordPair(pair));
    const meter = new OpenRouterMetering(new OpenRouterRequestStore(stores.db), undefined, collector);
    // A hit dispatch, then a comparable one a moment later — a growing history on the same
    // prefix. sentAt trails the real settle clock, so the pair's gap lands in under-1m.
    const first = meter.begin({ sentAt: Date.now() - 2_000, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint("feed-key", 1) });
    first.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const second = meter.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint("feed-key", 2) });
    second.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });

    const rows = stores.openRouterCache.listPoolObservations(POOL_KEY);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requestId: second.requestId, elapsedBand: "under-1m", hit: true, cachedTokens: 8_000, inputTokens: 16_000 });
    expect(learner.counts(POOL_KEY)).toEqual([{ band: "under-1m", hits: 1, eligible: 1, cachedTokens: 8_000, inputTokens: 16_000 }]);
    // The branch's latest observation is persisted beside the pair row.
    expect(stores.openRouterCache.getLatestObservation("branch")?.requestId).toBe(second.requestId);
  });

  test("hits, eligible totals and token reuse stay distinct by elapsed-time band", async () => {
    const { learner, stores } = await setup();
    // Band under-1m: a hit with 8k reused of 16k.
    learner.recordPair(eligiblePair(settledHit({ requestId: "a1", sentAt: FIXED_NOW - 1_000 }), laterHit({ requestId: "a2", sentAt: FIXED_NOW })));
    // Band 1-3h: a reported miss (0 cached is what an eligible pair counts) with 17k input.
    learner.recordPair(eligiblePair(
      settledHit({ requestId: "b1", sentAt: FIXED_NOW + 1_000 }),
      laterHit({ requestId: "b2", sentAt: FIXED_NOW + 90 * 60_000, receipt: { ok: true, inputTokens: 17_000, cacheReadTokens: 0, provider: PROVIDER, serviceTier: TIER } }),
    ));

    expect(learner.counts(POOL_KEY)).toEqual([
      { band: "under-1m", hits: 1, eligible: 1, cachedTokens: 8_000, inputTokens: 16_000 },
      { band: "1-3h", hits: 0, eligible: 1, cachedTokens: 0, inputTokens: 17_000 },
    ]);
    expect(stores.openRouterCache.listPoolObservations(POOL_KEY)).toHaveLength(2);
  });

  test("two pools never mix", async () => {
    const { learner, stores } = await setup();
    const keyB = openRouterPoolKey({ model: "other/model", provider: PROVIDER, serviceTier: TIER, kind: "growing-history", contextBand: "16k-32k", prefixBand: "4k-16k" });
    learner.recordPair(eligiblePair(settledHit({ requestId: "pa1" }), laterHit({ requestId: "pa2" })));
    learner.recordPair(eligiblePair(
      settledHit({ requestId: "pb1", model: "other/model" }),
      laterHit({ requestId: "pb2", model: "other/model" }),
    ));
    expect(stores.openRouterCache.listPoolObservations(POOL_KEY)).toHaveLength(1);
    expect(stores.openRouterCache.listPoolObservations(keyB)).toHaveLength(1);
    expect(learner.counts(POOL_KEY)).toHaveLength(1);
    expect(learner.counts(keyB)).toHaveLength(1);
  });

  test("an eligible pair with no reported tier on either side pools under the empty tier", async () => {
    const { learner, stores } = await setup();
    // Rule 4 refuses only a MISMATCHED tier; an absent one on both sides stays eligible and
    // pools under the empty string — the corrected pool-key comment's claim, pinned: the
    // row's pool key carries an empty tier part, and nothing mixes into the tiered pool.
    const tierlessReceipt = { ok: true, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, pinMismatch: false };
    const tierlessKey = openRouterPoolKey({ model: MODEL, provider: PROVIDER, serviceTier: "", kind: "growing-history", contextBand: "16k-32k", prefixBand: "4k-16k" });
    learner.recordPair(eligiblePair(
      settledHit({ requestId: "tl-1", receipt: tierlessReceipt }),
      laterHit({ requestId: "tl-2", receipt: tierlessReceipt }),
    ));
    const rows = stores.openRouterCache.listPoolObservations(tierlessKey);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.poolKey).toBe(`${MODEL}|${PROVIDER}||growing-history|16k-32k|4k-16k`);
    expect(learner.counts(POOL_KEY)).toHaveLength(0);
  });

  test("recording the same pair twice counts once — in one run", async () => {
    const { learner, stores } = await setup();
    const pair = eligiblePair(settledHit({ requestId: "same-1" }), laterHit({ requestId: "same-2" }));
    learner.recordPair(pair);
    const before = learner.counts(POOL_KEY);
    expect(() => learner.recordPair(pair)).not.toThrow();
    expect(learner.counts(POOL_KEY)).toEqual(before);
    expect(stores.openRouterCache.listPoolObservations(POOL_KEY)).toHaveLength(1);
  });

  test("the per-pool cap holds when the pool is written", async () => {
    const { learner, stores } = await setup();
    // Fill the pool past its cap with direct rows, oldest first.
    for (let index = 0; index < OPENROUTER_CACHE_POOL_MAX_ROWS + 5; index++) {
      const row: OpenRouterCachePairObservationInsert = {
        requestId: `fill-${index}`, poolKey: POOL_KEY, elapsedBand: "1-3h", gapMs: 2 * 60_000,
        hit: index % 2 === 0, cachedTokens: 1_000, inputTokens: 16_000, observedAt: FIXED_NOW - (OPENROUTER_CACHE_POOL_MAX_ROWS + 5 - index) * 1_000,
      };
      stores.openRouterCache.recordPairObservation(row);
    }
    // One more recorded pair — the write trims the pool back to the cap, newest kept.
    learner.recordPair(eligiblePair(settledHit({ requestId: "cap-1", sentAt: FIXED_NOW }), laterHit({ requestId: "cap-2", sentAt: FIXED_NOW + 120_000 })));
    const rows = stores.openRouterCache.listPoolObservations(POOL_KEY);
    expect(rows).toHaveLength(OPENROUTER_CACHE_POOL_MAX_ROWS);
    expect(rows.some((row) => row.requestId === "cap-2")).toBe(true);
    // The oldest fills went first.
    expect(rows.some((row) => row.requestId === "fill-0")).toBe(false);
    expect(rows.some((row) => row.requestId === `fill-${OPENROUTER_CACHE_POOL_MAX_ROWS + 4}`)).toBe(true);
  });

  test("a stream of fast pairs cannot wash the slower bands recorded earlier out of the pool", async () => {
    // The acceptance's pruning finding: the cap used to drop the pool's OLDEST rows, so a
    // flood of fast pairs erased the rare slow pairs a window needs. Every write now keeps
    // a per-band share (OPENROUTER_CACHE_POOL_MIN_ROWS_PER_BAND — the estimator's own
    // minimum band sample), and this band sits under it, so all twelve rows stay.
    const { learner, stores } = await setup();
    const slowRows = 12;
    for (let index = 0; index < slowRows; index++) {
      const row: OpenRouterCachePairObservationInsert = {
        requestId: `slow-${index}`, poolKey: POOL_KEY, elapsedBand: "1-3h", gapMs: 90 * 60_000,
        hit: true, cachedTokens: 1_000, inputTokens: 16_000, observedAt: FIXED_NOW - (slowRows - index) * 60_000,
      };
      stores.openRouterCache.recordPairObservation(row);
    }
    const flood = OPENROUTER_CACHE_POOL_MAX_ROWS + 30;
    for (let index = 0; index < flood; index++) {
      const row: OpenRouterCachePairObservationInsert = {
        requestId: `fast-${index}`, poolKey: POOL_KEY, elapsedBand: "under-1m", gapMs: 1_000,
        hit: index % 2 === 0, cachedTokens: 1_000, inputTokens: 16_000, observedAt: FIXED_NOW + index * 1_000,
      };
      stores.openRouterCache.recordPairObservation(row);
    }
    // The next recorded pair trims: the cap still holds, and the slow band survives whole.
    learner.recordPair(eligiblePair(
      settledHit({ requestId: "trigger-1", sentAt: FIXED_NOW + flood * 1_000 }),
      laterHit({ requestId: "trigger-2", sentAt: FIXED_NOW + flood * 1_000 + 30_000 }),
    ));
    const rows = stores.openRouterCache.listPoolObservations(POOL_KEY);
    expect(rows).toHaveLength(OPENROUTER_CACHE_POOL_MAX_ROWS);
    const slow = rows.filter((row) => row.elapsedBand === "1-3h");
    expect(slow.map((row) => row.requestId)).toEqual(
      Array.from({ length: slowRows }, (_, index) => `slow-${index}`),
    );
    // The trimmed rows were the flood's oldest, never the slow band's.
    expect(rows.some((row) => row.requestId === `fast-${flood - 1}`)).toBe(true);
    expect(rows.some((row) => row.requestId === "fast-0")).toBe(false);
  });

  test("a row older than the horizon drops on the next write", async () => {
    const { learner, stores } = await setup();
    stores.openRouterCache.recordPairObservation({
      requestId: "stale", poolKey: POOL_KEY, elapsedBand: "over-3h", gapMs: 4 * 3_600_000, hit: true, cachedTokens: 500, inputTokens: 16_000,
      observedAt: FIXED_NOW - (14 + 1) * 86_400_000,
    });
    learner.recordPair(eligiblePair(settledHit({ requestId: "fresh-1", sentAt: FIXED_NOW }), laterHit({ requestId: "fresh-2", sentAt: FIXED_NOW + 60_000 })));
    const rows = stores.openRouterCache.listPoolObservations(POOL_KEY);
    expect(rows.map((row) => row.requestId)).toEqual(["fresh-2"]);
  });

  test("the branch's latest observation is the newest settled one, not the last to settle", async () => {
    const { learner, stores } = await setup();
    learner.recordPair(eligiblePair(settledHit({ requestId: "new-1", sentAt: FIXED_NOW + 60_000 }), laterHit({ requestId: "new-2", sentAt: FIXED_NOW + 120_000 })));
    // An older request settling late must not roll the branch's latest back.
    learner.recordPair(eligiblePair(
      settledHit({ requestId: "old-1", sentAt: FIXED_NOW - 3_600_000, completedAt: FIXED_NOW - 120_000 }),
      laterHit({ requestId: "old-2", sentAt: FIXED_NOW - 60_000 }),
    ));
    expect(stores.openRouterCache.getLatestObservation("branch")?.requestId).toBe("new-2");
  });

  test("a warm observation persists its lane, and the latest observation restores as a collector record", async () => {
    const { learner, stores } = await setup();
    const previous = settledHit({ requestId: "warm-1" });
    const next = observation({
      requestId: "warm-2", purpose: "warm", warmKind: "manual", sentAt: FIXED_NOW, completedAt: FIXED_NOW,
      receipt: { ok: true, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER },
    });
    const verdict = decideOpenRouterPair(previous, next);
    if (!verdict.eligible || verdict.kind !== "manual-warm") throw new Error(`Fixture must be an eligible manual warm (got: ${verdict.eligible ? verdict.kind : verdict.reason})`);
    learner.recordPair({ previous, next, verdict });
    const stored = stores.openRouterCache.getLatestObservation("branch");
    expect(stored).toMatchObject({ purpose: "warm", warmKind: "manual", requestId: "warm-2" });
    const restored = learner.restoredObservations();
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ requestId: "warm-2", chatId: "chat", branchId: "branch", purpose: "warm", warmKind: "manual", model: MODEL, providerProfileId: PROFILE, keyRevision: REV, sentAt: next.sentAt, completedAt: next.completedAt });
    // The restored receipt and fingerprint are the observation's own facts.
    expect(restored[0]?.receipt).toEqual(next.receipt);
    expect(restored[0]?.fingerprint).toEqual(next.fingerprint);
    expect(JSON.stringify(restored)).not.toContain(SECRET_PROMPT);
  });
});

describe("OpenRouterCacheObservationLearner — the fingerprint secret", () => {
  test("created on first use, stable across learners over the same store", async () => {
    const { learner, stores } = await setup();
    const first = learner.ensureFingerprintKey();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(learner.ensureFingerprintKey()).toBe(first);
    const restarted = new OpenRouterCacheObservationLearner(stores.openRouterCache);
    expect(restarted.ensureFingerprintKey()).toBe(first);
  });
});

describe("OpenRouterCacheObservationLearner — nothing prompt-shaped persists", () => {
  test("a stored pair row and a stored latest observation hold no prompt text", async () => {
    const { learner, stores } = await setup();
    learner.recordPair(eligiblePair(settledHit({ requestId: "text-1" }), laterHit({ requestId: "text-2" })));
    const dump = JSON.stringify({
      pairs: stores.openRouterCache.listPoolObservations(POOL_KEY),
      latest: stores.openRouterCache.listLatestObservations(),
    });
    expect(dump).not.toContain(SECRET_PROMPT);
    expect(dump).not.toContain("a later turn");
    // The latest observation's fingerprint is its format version, truncated hashes and byte
    // counts only.
    const latest = stores.openRouterCache.getLatestObservation("branch");
    expect(latest?.fingerprintJson.version).toBe(OPENROUTER_FINGERPRINT_FORMAT_VERSION);
    expect(latest?.fingerprintJson.head.every((hash) => /^[0-9a-f]{32}$/.test(hash))).toBe(true);
  });
});

describe("OpenRouterCacheObservationLearner — the latest observation at every settle", () => {
  /** The wiring server-runtime runs: the learner on BOTH of the collector's seams — the pair
   *  listener and the settle listener. Every test below drives real dispatches through the
   *  metering so the seam order (settle persist, then the pair's write) is exercised as it
   *  runs in production. */
  function wire(learner: OpenRouterCacheObservationLearner, collector: OpenRouterCacheObservationCollector): void {
    collector.onEligiblePair((pair) => learner.recordPair(pair));
    collector.onObservationSettled((observation) => learner.recordSettled(observation));
  }

  test("a failed request persists as the latest observation, carrying the branch's pool key forward", async () => {
    const { learner, stores } = await setup();
    const collector = new OpenRouterCacheObservationCollector("settle-key");
    wire(learner, collector);
    const meter = new OpenRouterMetering(new OpenRouterRequestStore(stores.db), undefined, collector);
    // The first hit is a cold start — no pair can exist yet — and still persists at its settle.
    const first = meter.begin({ sentAt: Date.now() - 4_000, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint("settle-key", 1) });
    first.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: first.requestId, lastPairPoolKey: null });
    // The second hit heads the branch's first eligible pair — the row gains its pool key.
    const second = meter.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint("settle-key", 2) });
    second.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: second.requestId, lastPairPoolKey: POOL_KEY });
    // The failed request's own pair refuses (a failed receipt reports no usage to compare), but
    // the settle persists it: the row is the branch's ACTUAL latest request, never the older hit.
    const failed = meter.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint("settle-key", 3) });
    failed.settle({ sentAt: Date.now() }, { ok: false });
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({
      requestId: failed.requestId, ok: false, cacheReadTokens: null, lastPairPoolKey: POOL_KEY,
    });
    // The failed settle added no pool row: the counts hold the one comparable pair alone.
    expect(stores.openRouterCache.listPoolObservations(POOL_KEY)).toHaveLength(1);
  });

  test("a failed request between two hits still refuses the pair after a restart", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-cache-settle-restart-"));
    const dbPath = join(root, "vibe-tavern.db");

    // ── before the restart: hit, hit (one pair), then a failed request ──
    const db1 = await createDb(dbPath);
    seedChat(db1);
    const store1 = new OpenRouterCacheObservationStore(db1);
    const learner1 = new OpenRouterCacheObservationLearner(store1, { now: () => FIXED_NOW });
    const secret = learner1.ensureFingerprintKey();
    const collector1 = new OpenRouterCacheObservationCollector(secret);
    wire(learner1, collector1);
    const meter1 = new OpenRouterMetering(new OpenRouterRequestStore(db1), undefined, collector1);
    const first = meter1.begin({ sentAt: Date.now() - 4_000, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 1) });
    first.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const second = meter1.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 2) });
    second.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const failed = meter1.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 3) });
    failed.settle({ sentAt: Date.now() }, { ok: false });
    expect(learner1.counts(POOL_KEY)).toEqual([{ band: "under-1m", hits: 1, eligible: 1, cachedTokens: 8_000, inputTokens: 16_000 }]);
    // The row is the FAILED request — the branch's actual last observation — not the older hit.
    expect(store1.getLatestObservation("branch")?.requestId).toBe(failed.requestId);

    // ── after the restart: the failed request is what the next request pairs against ──
    const db2 = await createDb(dbPath);
    const store2 = new OpenRouterCacheObservationStore(db2);
    const learner2 = new OpenRouterCacheObservationLearner(store2, { now: () => FIXED_NOW });
    expect(learner2.ensureFingerprintKey()).toBe(secret);
    const collector2 = new OpenRouterCacheObservationCollector(learner2.ensureFingerprintKey());
    for (const restored of learner2.restoredObservations()) collector2.restore(restored);
    wire(learner2, collector2);
    const meter2 = new OpenRouterMetering(new OpenRouterRequestStore(db2), undefined, collector2);
    const fourth = meter2.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 4) });
    fourth.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    // The restored previous member is the failed request: the pair refuses (previous-missed),
    // exactly as it would have in memory — the failed request is never skipped across the
    // restart, and nothing pools across it.
    expect(store2.getPairObservation(fourth.requestId)).toBeNull();
    expect(store2.listPoolObservations(POOL_KEY)).toHaveLength(1);
    // The row moved to the fourth request and carried the branch's pool key across the restart.
    expect(store2.getLatestObservation("branch")).toMatchObject({ requestId: fourth.requestId, lastPairPoolKey: POOL_KEY });
  });

  test("the first request after a restart pairs with a cold-start hit that never headed a pair", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-cache-cold-restart-"));
    const dbPath = join(root, "vibe-tavern.db");

    // ── before the restart: one hit, a cold start — no pair, yet the row persists ──
    const db1 = await createDb(dbPath);
    seedChat(db1);
    const store1 = new OpenRouterCacheObservationStore(db1);
    const learner1 = new OpenRouterCacheObservationLearner(store1, { now: () => FIXED_NOW });
    const secret = learner1.ensureFingerprintKey();
    const collector1 = new OpenRouterCacheObservationCollector(secret);
    wire(learner1, collector1);
    const meter1 = new OpenRouterMetering(new OpenRouterRequestStore(db1), undefined, collector1);
    const first = meter1.begin({ sentAt: Date.now() - 2_000, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 1) });
    first.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    expect(store1.listPoolObservations(POOL_KEY)).toHaveLength(0);
    expect(store1.getLatestObservation("branch")?.requestId).toBe(first.requestId);
    const firstCompletedAt = collector1.observations("chat", "branch").find((obs) => obs.requestId === first.requestId)?.completedAt;
    if (firstCompletedAt === undefined) throw new Error("The fixture's cold-start observation must have settled");

    // ── after the restart: the next request pairs with that persisted cold-start hit ──
    const db2 = await createDb(dbPath);
    const store2 = new OpenRouterCacheObservationStore(db2);
    const learner2 = new OpenRouterCacheObservationLearner(store2, { now: () => FIXED_NOW });
    expect(learner2.ensureFingerprintKey()).toBe(secret);
    const collector2 = new OpenRouterCacheObservationCollector(learner2.ensureFingerprintKey());
    for (const restored of learner2.restoredObservations()) collector2.restore(restored);
    wire(learner2, collector2);
    const meter2 = new OpenRouterMetering(new OpenRouterRequestStore(db2), undefined, collector2);
    const sentAtAfter = Date.now();
    const second = meter2.begin({ sentAt: sentAtAfter, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 2) });
    second.settle({ sentAt: sentAtAfter, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    // The pair spans the restart off the cold-start hit: the gap runs from the PERSISTED
    // completion, proving the previous member is the restored observation, not a cold start.
    const spanning = store2.getPairObservation(second.requestId);
    expect(spanning).toMatchObject({ gapMs: sentAtAfter - firstCompletedAt, hit: true });
    expect(learner2.counts(POOL_KEY)).toEqual([{ band: "under-1m", hits: 1, eligible: 1, cachedTokens: 8_000, inputTokens: 16_000 }]);
    expect(store2.getLatestObservation("branch")).toMatchObject({ requestId: second.requestId, lastPairPoolKey: POOL_KEY });
  });

  test("a latest observation persisted at a plain settle holds no prompt text", async () => {
    const { learner, stores } = await setup();
    const collector = new OpenRouterCacheObservationCollector("text-key");
    wire(learner, collector);
    const meter = new OpenRouterMetering(new OpenRouterRequestStore(stores.db), undefined, collector);
    // A hit, then a miss whose reported zero is what an eligible pair counts — both persist
    // through the settle seam; neither may carry the planted marker into any row.
    const first = meter.begin({ sentAt: Date.now() - 2_000, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint("text-key", 1) });
    first.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const second = meter.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint("text-key", 2) });
    second.settle({ sentAt: Date.now(), inputTokens: 16_860, cacheReadTokens: 0, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const dump = JSON.stringify({
      latest: stores.openRouterCache.listLatestObservations(),
      pairs: stores.openRouterCache.listPoolObservations(POOL_KEY),
    });
    expect(dump).not.toContain(SECRET_PROMPT);
    expect(dump).not.toContain("a later turn");
    const latest = stores.openRouterCache.getLatestObservation("branch");
    expect(latest?.fingerprintJson.version).toBe(OPENROUTER_FINGERPRINT_FORMAT_VERSION);
    expect(latest?.fingerprintJson.head.every((hash) => /^[0-9a-f]{32}$/.test(hash))).toBe(true);
  });
});

describe("OpenRouterCacheObservationLearner — the carried pool key across a route change", () => {
  /** The fixture's later member's sentAt is the recency key the row carries, so every settle
   *  below stamps itself strictly AFTER the row it must replace (recordLatest drops an older
   *  observation instead of writing it). */
  function after(stored: OpenRouterCacheObservation): { sentAt: number; completedAt: number } {
    return { sentAt: stored.sentAt + 60_000, completedAt: stored.sentAt + 30_000 };
  }

  test("a model switch leaves the row without a pool key until a pair lands on the new model", async () => {
    const { learner, stores } = await setup();
    // A pair lands on the default model; the row names its pool.
    const pairMember = laterHit({ requestId: "sw-2" });
    learner.recordPair(eligiblePair(settledHit({ requestId: "sw-1" }), pairMember));
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: "sw-2", lastPairPoolKey: POOL_KEY });
    // The next settle runs on another model — it proves another route, so the old route's
    // pool key must not stand beside the new model's name (the quota read model would show
    // the old route's learned window as the new route's).
    const switched = observation({ requestId: "sw-3", model: "other/model", ...after(pairMember) });
    learner.recordSettled(switched);
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: "sw-3", model: "other/model", lastPairPoolKey: null });
    // Until a pair lands ON the new model: another plain settle keeps the key absent...
    learner.recordSettled(observation({ requestId: "sw-4", model: "other/model", ...after(switched) }));
    expect(stores.openRouterCache.getLatestObservation("branch")?.lastPairPoolKey).toBeNull();
    // ...and the new model's first eligible pair names its own pool.
    const otherPoolKey = openRouterPoolKey({ model: "other/model", provider: PROVIDER, serviceTier: TIER, kind: "growing-history", contextBand: "16k-32k", prefixBand: "4k-16k" });
    learner.recordPair(eligiblePair(
      settledHit({ requestId: "sw-5", model: "other/model", sentAt: switched.sentAt + 120_000 }),
      laterHit({ requestId: "sw-6", model: "other/model", sentAt: switched.sentAt + 180_000 }),
    ));
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: "sw-6", lastPairPoolKey: otherPoolKey });
  });

  test("a changed route tag leaves the row without a pool key the same way", async () => {
    const { learner, stores } = await setup();
    const pairMember = laterHit({ requestId: "rt-2" });
    learner.recordPair(eligiblePair(settledHit({ requestId: "rt-1" }), pairMember));
    expect(stores.openRouterCache.getLatestObservation("branch")?.lastPairPoolKey).toBe(POOL_KEY);
    // The same model on another route tag proves another route: the key drops until a pair
    // lands on that route.
    learner.recordSettled(observation({ requestId: "rt-3", routeTag: "google-2", ...after(pairMember) }));
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: "rt-3", routeTag: "google-2", lastPairPoolKey: null });
  });

  test("a failed request between two hits keeps the pool key", async () => {
    const { learner, stores } = await setup();
    const pairMember = laterHit({ requestId: "fk-2" });
    learner.recordPair(eligiblePair(settledHit({ requestId: "fk-1" }), pairMember));
    // A failed request reports neither provider nor tier and keeps the model and route —
    // it proves no other route, so the branch's pool rides through it (the metering-level
    // pin above drives this same shape through the collector's settle seam).
    learner.recordSettled(observation({ requestId: "fk-3", ...after(pairMember), receipt: { ok: false } }));
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: "fk-3", ok: false, lastPairPoolKey: POOL_KEY });
  });

  test("a reported tier that differs drops the pool key; an absent tier on the request keeps it", async () => {
    const { learner, stores } = await setup();
    const pairMember = laterHit({ requestId: "tr-2" });
    learner.recordPair(eligiblePair(settledHit({ requestId: "tr-1" }), pairMember));
    // A DIFFERENT reported tier proves another route of the same model: the key drops.
    const otherTier = observation({
      requestId: "tr-3", ...after(pairMember),
      receipt: { ok: true, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: "priority" },
    });
    learner.recordSettled(otherTier);
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: "tr-3", lastPairPoolKey: null });
    // Back on the stored route via a new pair, then a settle that reports NO tier: absence
    // breaks nothing — the carry is broken only by a reported, differing value.
    learner.recordPair(eligiblePair(
      settledHit({ requestId: "tr-4", sentAt: otherTier.sentAt + 60_000 }),
      laterHit({ requestId: "tr-5", sentAt: otherTier.sentAt + 120_000 }),
    ));
    expect(stores.openRouterCache.getLatestObservation("branch")?.lastPairPoolKey).toBe(POOL_KEY);
    learner.recordSettled(observation({
      requestId: "tr-6", sentAt: otherTier.sentAt + 180_000, completedAt: otherTier.sentAt + 150_000,
      receipt: { ok: true, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER },
    }));
    expect(stores.openRouterCache.getLatestObservation("branch")).toMatchObject({ requestId: "tr-6", lastPairPoolKey: POOL_KEY });
  });
});

describe("OpenRouterCacheObservationLearner — the restart", () => {
  test("counts survive, the secret survives, and a pair spanning the restart is found", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-cache-restart-"));
    const dbPath = join(root, "vibe-tavern.db");

    // ── before the restart ──
    const db1 = await createDb(dbPath);
    seedChat(db1);
    const store1 = new OpenRouterCacheObservationStore(db1);
    const learner1 = new OpenRouterCacheObservationLearner(store1, { now: () => FIXED_NOW });
    const secret = learner1.ensureFingerprintKey();
    const collector1 = new OpenRouterCacheObservationCollector(secret);
    collector1.onEligiblePair((pair) => learner1.recordPair(pair));
    const meter1 = new OpenRouterMetering(new OpenRouterRequestStore(db1), undefined, collector1);
    // A hit dispatch, then a comparable one — one persisted pair.
    const first = meter1.begin({ sentAt: Date.now() - 2_000, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 1) });
    first.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const second = meter1.begin({ sentAt: Date.now(), freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 2) });
    second.settle({ sentAt: Date.now(), inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });
    const completedAtBefore = collector1.observations("chat", "branch").find((obs) => obs.requestId === second.requestId)?.completedAt;
    if (completedAtBefore === undefined) throw new Error("The fixture's second observation must have settled");
    const countsBefore = learner1.counts(POOL_KEY);
    expect(countsBefore).toHaveLength(1);

    // ── after the restart: a new service over the same database ──
    const db2 = await createDb(dbPath);
    const store2 = new OpenRouterCacheObservationStore(db2);
    const learner2 = new OpenRouterCacheObservationLearner(store2, { now: () => FIXED_NOW });
    // The secret is loaded from the store, not generated anew — fingerprints stay comparable.
    expect(learner2.ensureFingerprintKey()).toBe(secret);
    const collector2 = new OpenRouterCacheObservationCollector(learner2.ensureFingerprintKey());
    for (const restored of learner2.restoredObservations()) collector2.restore(restored);
    collector2.onEligiblePair((pair) => learner2.recordPair(pair));
    const meter2 = new OpenRouterMetering(new OpenRouterRequestStore(db2), undefined, collector2);
    // The first request after the restart pairs with the last observation before it.
    const sentAtAfter = Date.now();
    const third = meter2.begin({ sentAt: sentAtAfter, freeAttempt: false, providerProfileId: PROFILE, keyRevision: REV,
      chatId: "chat", branchId: "branch", purpose: "chat", model: MODEL, routeTag: null, fingerprint: sharedFingerprint(secret, 3) });
    third.settle({ sentAt: sentAtAfter, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER }, { ok: true });

    const rows = store2.listPoolObservations(POOL_KEY);
    expect(rows).toHaveLength(2);
    const spanning = rows.find((row) => row.requestId === third.requestId);
    expect(spanning).toBeDefined();
    // The gap runs from the PERSISTED completion — proof the previous member is the restored
    // observation, not a cold start.
    expect(spanning?.gapMs).toBe(sentAtAfter - completedAtBefore);
    // The counts survived the restart and gained the spanning pair.
    const countsAfter = learner2.counts(POOL_KEY);
    expect(countsAfter[0]?.eligible).toBe((countsBefore[0]?.eligible ?? 0) + 1);
    expect(countsAfter[0]?.hits).toBe((countsBefore[0]?.hits ?? 0) + 1);
    // And the persisted latest observation is now the post-restart one.
    expect(store2.getLatestObservation("branch")?.requestId).toBe(third.requestId);
  });

  test("a persisted observation of another fingerprint format version is ignored on restore, not compared", async () => {
    const { learner, stores } = await setup();
    learner.recordPair(eligiblePair(settledHit({ requestId: "fmt-1" }), laterHit({ requestId: "fmt-2" })));
    expect(learner.restoredObservations()).toHaveLength(1);
    const stored = stores.openRouterCache.getLatestObservation("branch");
    if (!stored) throw new Error("The fixture must persist a latest observation");
    // A row whose fingerprint carries a different format version — what a differently shaped
    // fingerprint would persist — restores as nothing: hash width and head bound are part of
    // the format, so a cross-version prefix comparison would read two different shapes.
    stores.openRouterCache.upsertLatestObservation({
      ...stored,
      fingerprintJson: { ...stored.fingerprintJson, version: OPENROUTER_FINGERPRINT_FORMAT_VERSION + 1 },
    });
    expect(learner.restoredObservations()).toHaveLength(0);
    // A versionless row — the shape the pre-versioning commits could have written — reads as
    // undefined and refuses the same gate. Written through the client, because the store's
    // insert type is the current format.
    stores.db.$client.run("UPDATE openrouter_cache_latest_observations SET fingerprint_json = json_remove(fingerprint_json, '$.version') WHERE branch_id = ?", ["branch"]);
    expect(learner.restoredObservations()).toHaveLength(0);
    // Ignoring is a read-side gate: the row itself is left exactly as it is on disk.
    expect(stores.openRouterCache.getLatestObservation("branch")?.requestId).toBe("fmt-2");
  });
});

describe("OpenRouterCacheObservationLearner — a failed write never fails the request", () => {
  test("a store that throws is logged and skipped; the verdict stays in memory and later listeners still run", async () => {
    const throwingStore: OpenRouterCacheLearnerStore = {
      getFingerprintKey: () => "throw-key",
      setFingerprintKey: () => undefined,
      recordPairObservation: () => { throw new Error("store exploded"); },
      prunePoolObservations: () => { throw new Error("store exploded"); },
      upsertLatestObservation: () => { throw new Error("store exploded"); },
      getLatestObservation: () => null,
      listLatestObservations: () => [],
      listPoolObservations: () => [],
    };
    const learner = new OpenRouterCacheObservationLearner(throwingStore, { now: () => FIXED_NOW });
    const collector = new OpenRouterCacheObservationCollector(learner.ensureFingerprintKey());
    collector.onEligiblePair((pair) => learner.recordPair(pair));
    let reached = 0;
    collector.onEligiblePair(() => { reached += 1; });
    // The settle seam carries the same isolation: the learner persists through it too, and a
    // listener registered after it must still run.
    collector.onObservationSettled((obs) => learner.recordSettled(obs));
    let settleReached = 0;
    collector.onObservationSettled(() => { settleReached += 1; });

    // Both members fingerprinted under the collector's own key — a shared key is what makes
    // their prefix comparable.
    const previous = settledHit({ requestId: "throw-1", fingerprint: sharedFingerprint("throw-key", 1) });
    // An unsettled later member, exactly what metering feeds at begin.
    const pending = observation({ requestId: "throw-2", sentAt: FIXED_NOW, fingerprint: sharedFingerprint("throw-key", 2) });
    // Driven the way metering settles: begin + complete on the collector itself.
    collector.begin(previous);
    collector.begin(pending);
    expect(() => collector.complete(pending.requestId, { ok: true, inputTokens: 16_000, cacheReadTokens: 8_000, provider: PROVIDER, serviceTier: TIER })).not.toThrow();
    // The pair verdict was decided in memory before the write was attempted.
    expect(collector.verdicts("chat", "branch").some((entry) => entry.requestId === pending.requestId)).toBe(true);
    // The throwing listener did not stop the one registered after it — on either seam, and the
    // settle seam ran for the settle itself, before the pair's listener.
    expect(reached).toBe(1);
    expect(settleReached).toBe(1);
  });
});
