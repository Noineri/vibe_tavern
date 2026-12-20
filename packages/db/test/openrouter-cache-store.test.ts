import { describe, expect, test } from "bun:test";
import { createDb } from "../src/db-connection.js";
import { chatBranches, characters, chats } from "../src/db-schema.js";
import { OpenRouterCacheObservationStore, type OpenRouterCachePairObservationInsert, type OpenRouterCacheLatestObservationInsert } from "../src/stores/openrouter-cache-store.js";

// The implicit-cache report's step-3 store: pair observations are idempotent by pair id, pools
// never mix, the pool bounds (cap + horizon) trim on write, the fingerprint secret is persisted
// once, and the branch-keyed latest observation cascades away with its chat. Everything runs on
// a real template-backed DB (createDb), never a raw handle.

const BASE = Date.parse("2026-01-01T00:00:00.000Z");
let seq = 0;

async function setup() {
  const db = await createDb(":memory:");
  const store = new OpenRouterCacheObservationStore(db);
  return { db, store };
}

/** The chat fixture the latest-observation rows' FKs hang off (chatBranches cascades from chats). */
async function seedChat(db: Awaited<ReturnType<typeof createDb>>, chatId = "chat", branchId = "branch"): Promise<void> {
  const stamp = new Date(BASE).toISOString();
  db.insert(characters).values({ id: `character-${chatId}`, name: "Cache", createdAt: stamp, updatedAt: stamp }).run();
  db.insert(chats).values({ id: chatId, characterId: `character-${chatId}`, activeBranchId: branchId, title: "Cache", createdAt: stamp, updatedAt: stamp }).run();
  db.insert(chatBranches).values({ id: branchId, chatId, label: "Branch", createdAt: stamp }).run();
}

function pairRow(overrides: Partial<OpenRouterCachePairObservationInsert> = {}): OpenRouterCachePairObservationInsert {
  seq += 1;
  return {
    requestId: `req-${seq}`,
    poolKey: "model|Anthropic|default|growing-history|16k-32k|4k-16k",
    elapsedBand: "under-1m",
    gapMs: 30_000,
    hit: true,
    cachedTokens: 4_000,
    inputTokens: 16_000,
    observedAt: BASE + seq * 1_000,
    ...overrides,
  };
}

function latestRow(overrides: Partial<OpenRouterCacheLatestObservationInsert> = {}): OpenRouterCacheLatestObservationInsert {
  seq += 1;
  return {
    branchId: "branch",
    chatId: "chat",
    requestId: `req-${seq}`,
    purpose: "chat",
    warmKind: null,
    model: "anthropic/test",
    providerProfileId: "profile",
    keyRevision: "rev-1",
    routeTag: null,
    sentAt: BASE + seq * 1_000,
    completedAt: BASE + seq * 1_000 + 500,
    ok: true,
    inputTokens: 16_000,
    cacheReadTokens: 4_000,
    provider: "Anthropic",
    serviceTier: "default",
    pinMismatch: false,
    fingerprintJson: { version: 2, head: ["a".repeat(32)], messages: 2, headBytes: 4_096, headMessageBytes: [4_096, 12], settings: "b".repeat(64) },
    ...overrides,
  };
}

describe("OpenRouterCacheObservationStore — pair observations", () => {
  test("a pair lands in its pool with its band and facts, and rows carry no prompt text", async () => {
    const { store } = await setup();
    const row = pairRow({ poolKey: "model|Anthropic|default|exact-replay|2k-8k|4k-16k", elapsedBand: "1-3m" });
    store.recordPairObservation(row);
    const pool = store.listPoolObservations(row.poolKey);
    expect(pool).toHaveLength(1);
    expect(pool[0]).toEqual({
      requestId: row.requestId,
      poolKey: "model|Anthropic|default|exact-replay|2k-8k|4k-16k",
      elapsedBand: "1-3m",
      gapMs: 30_000,
      hit: true,
      cachedTokens: 4_000,
      inputTokens: 16_000,
      observedAt: row.observedAt,
    });
    // The row's whole content is ids, numbers and band names — the exact shape above, so the
    // serialized rows cannot carry prompt text (asserted with a planted marker in the learner test).
    expect(JSON.stringify(pool)).not.toContain("PROMPT");
  });

  test("two pools never mix", async () => {
    const { store } = await setup();
    const inPoolA = pairRow({ poolKey: "model-a|Anthropic|default|growing-history|16k-32k|4k-16k" });
    const inPoolB = pairRow({ poolKey: "model-b|Anthropic|default|growing-history|16k-32k|4k-16k" });
    store.recordPairObservation(inPoolA);
    store.recordPairObservation(inPoolB);
    expect(store.listPoolObservations(inPoolA.poolKey).map((row) => row.requestId)).toEqual([inPoolA.requestId]);
    expect(store.listPoolObservations(inPoolB.poolKey).map((row) => row.requestId)).toEqual([inPoolB.requestId]);
  });

  test("one pair row comes back by its pair id — the later request's id — and absent otherwise", async () => {
    const { store } = await setup();
    const row = pairRow();
    store.recordPairObservation(row);
    expect(store.getPairObservation(row.requestId)).toEqual(row);
    // A request that never was a comparable pair's later member has no pool row.
    expect(store.getPairObservation(`never-paired-${row.requestId}`)).toBeNull();
  });

  test("recording the same pair twice counts once — the idempotency the replays and backfills ride", async () => {
    const { store } = await setup();
    const row = pairRow();
    store.recordPairObservation(row);
    const replayed = { ...row, cachedTokens: 999_999, hit: false };
    expect(() => store.recordPairObservation(replayed)).not.toThrow();
    const pool = store.listPoolObservations(row.poolKey);
    expect(pool).toHaveLength(1);
    // First write wins: a replay cannot rewrite the recorded facts.
    expect(pool[0]).toMatchObject({ requestId: row.requestId, cachedTokens: 4_000, hit: true });
  });

  test("pruning keeps the pool's newest rows and drops the ones past the horizon", async () => {
    const { store } = await setup();
    const poolKey = "model|Anthropic|default|growing-history|16k-32k|4k-16k";
    const now = BASE + 100_000;
    const horizonMs = 14 * 86_400_000;
    // An old row past the horizon and three fresh ones, inserted in age order.
    const old = pairRow({ poolKey, observedAt: now - horizonMs - 1 });
    const fresh = [0, 1, 2].map((index) => pairRow({ poolKey, observedAt: now - 3_000 + index * 1_000 }));
    for (const row of [old, ...fresh]) store.recordPairObservation(row);
    store.prunePoolObservations(poolKey, { nowMs: now, horizonMs, maxRows: 2 });
    // The horizon took the old row; the cap kept only the two newest fresh rows.
    const kept = store.listPoolObservations(poolKey);
    expect(kept.map((row) => row.requestId)).toEqual(fresh.slice(1).map((row) => row.requestId));
  });

  test("the per-band share keeps a slow band's rows past the cap", async () => {
    const { store } = await setup();
    const poolKey = "model|Anthropic|default|growing-history|16k-32k|4k-16k";
    const now = BASE + 100_000;
    // Eight slow rows recorded earlier (under the share of 10 — the whole band fits it),
    // then a flood of thirty fresh fast rows: 38 rows against a cap of 30.
    const slow = [0, 1, 2, 3, 4, 5, 6, 7].map((index) =>
      pairRow({ poolKey, elapsedBand: "1-3h", observedAt: now - 40_000 + index * 1_000 }),
    );
    const fast = [0, 1, 2].flatMap((chunk) =>
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((index) =>
        pairRow({ poolKey, elapsedBand: "under-1m", observedAt: now - 3_000 + chunk * 1_000 + index }),
      ),
    );
    for (const row of [...slow, ...fast]) store.recordPairObservation(row);
    store.prunePoolObservations(poolKey, { nowMs: now, maxRows: 30, minRowsPerBand: 10 });
    const kept = store.listPoolObservations(poolKey);
    expect(kept).toHaveLength(30);
    // Every slow row survived — a band at or under the share is never trimmed — and the
    // eight dropped rows are the flood's oldest, not the slow band's.
    const slowIds = new Set(slow.map((row) => row.requestId));
    for (const row of kept) {
      if (row.elapsedBand === "1-3h") expect(slowIds.has(row.requestId)).toBe(true);
    }
    expect(kept.filter((row) => row.elapsedBand === "under-1m")).toHaveLength(22);
    expect(kept[kept.length - 1]?.requestId).toBe(fast[fast.length - 1]?.requestId);
  });
});

describe("OpenRouterCacheObservationStore — fingerprint secret", () => {
  test("absent before first use, persisted once, first write wins", async () => {
    const { store } = await setup();
    expect(store.getFingerprintKey()).toBeNull();
    store.setFingerprintKey("secret-1");
    expect(store.getFingerprintKey()).toBe("secret-1");
    // A second write is ignored — the persisted key stays comparable.
    store.setFingerprintKey("secret-2");
    expect(store.getFingerprintKey()).toBe("secret-1");
  });
});

describe("OpenRouterCacheLatestObservations — branch-keyed latest observation", () => {
  test("the row holds ids, numbers, band names and fingerprint hashes only — nothing prompt-shaped", async () => {
    const { db, store } = await setup();
    await seedChat(db);
    const row = latestRow({
      requestId: "shape-1",
      lastPairPoolKey: "model|Anthropic|default|growing-history|16k-32k|4k-16k",
    });
    store.upsertLatestObservation(row);
    const stored = store.getLatestObservation("branch");
    // The exact shape: identity ids, receipt numbers, the carried pool key (band names and
    // the model string the pool derives from) and the truncated fingerprint hashes — no text
    // field a prompt could leak into.
    expect(stored).toEqual({
      branchId: "branch",
      chatId: "chat",
      requestId: "shape-1",
      purpose: "chat",
      warmKind: null,
      model: "anthropic/test",
      providerProfileId: "profile",
      keyRevision: "rev-1",
      routeTag: null,
      sentAt: row.sentAt,
      completedAt: row.completedAt,
      ok: true,
      inputTokens: 16_000,
      cacheReadTokens: 4_000,
      provider: "Anthropic",
      serviceTier: "default",
      pinMismatch: false,
      lastPairPoolKey: "model|Anthropic|default|growing-history|16k-32k|4k-16k",
      fingerprintJson: { version: 2, head: ["a".repeat(32)], messages: 2, headBytes: 4_096, headMessageBytes: [4_096, 12], settings: "b".repeat(64) },
    });
    expect(JSON.stringify(stored)).not.toContain("PROMPT");
  });

  test("upserted per branch and listed for the restore set", async () => {
    const { db, store } = await setup();
    await seedChat(db);
    const first = latestRow({ requestId: "obs-1", sentAt: BASE, completedAt: BASE + 500 });
    store.upsertLatestObservation(first);
    // The branch's newer observation replaces the stored one.
    const second = latestRow({ requestId: "obs-2", sentAt: BASE + 1_000, completedAt: BASE + 1_500 });
    store.upsertLatestObservation(second);
    expect(store.getLatestObservation("branch")?.requestId).toBe("obs-2");
    expect(store.listLatestObservations()).toHaveLength(1);
    // Another branch keeps its own row.
    await seedChat(db, "chat-b", "branch-b");
    store.upsertLatestObservation(latestRow({ branchId: "branch-b", chatId: "chat-b", requestId: "obs-3" }));
    expect(store.listLatestObservations()).toHaveLength(2);
    expect(store.getLatestObservation("branch-b")?.requestId).toBe("obs-3");
  });

  test("deleting the chat leaves nothing behind — the branch-keyed row cascades", async () => {
    const { db, store } = await setup();
    await seedChat(db);
    store.upsertLatestObservation(latestRow());
    expect(store.listLatestObservations()).toHaveLength(1);
    db.delete(chats).run();
    expect(store.listLatestObservations()).toHaveLength(0);
  });
});
