import { describe, test, expect, beforeEach, spyOn } from "bun:test";
import { createDb } from "../src/db-connection.js";
import { sql } from "drizzle-orm";
import * as schema from "../src/db-schema.js";
import { PromptTraceStore, type SaveTraceData } from "../src/stores/prompt-trace-store.js";
import { hashTraceChunk } from "../src/trace-chunking.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

/**
 * LONG_CHAT_PERFORMANCE_REPORT step 8 — scoped chunk reclamation.
 *
 * `reclaimChunksForTraces(traceIds)` replaces the per-request GLOBAL
 * anti-join sweep (which froze the event loop on multi-GB DBs): given the
 * ids of the traces that just died (captured BEFORE the delete — the rows
 * are removed by FK cascades inside it), it deletes exactly those traces'
 * refs and reclaims a candidate chunk only when no surviving ref points at
 * it. The global `sweepOrphanedChunks` survives as boot-time maintenance.
 */

// ─── Fixtures ────────────────────────────────────────────────────────────────

const FIXED_NOW = "2025-05-04T12:00:00.000Z";

const testClock: StoreClock = { now: () => FIXED_NOW };
let idCounters: Map<string, number>;
const testIdGen: StoreIdGenerator = {
  next(prefix: string): string {
    const n = (idCounters.get(prefix) ?? 0) + 1;
    idCounters.set(prefix, n);
    return `${prefix}_test_${String(n).padStart(4, "0")}`;
  },
};

/** A string long enough to be chunked (TRACE_CHUNK_THRESHOLD = 256). */
const bigText = (seed: string, chars = 600): string => `${seed}-${"x".repeat(chars)}`;

/** One traced send in `branchId`: shared system+history strings, unique reply. */
function makeTraceData(chatId: string, branchId: string, messageId: string, shared: string, reply: string): SaveTraceData {
  return {
    chatId,
    branchId,
    messageId,
    model: "test-model",
    presetName: "Default",
    assembledLayers: [
      { sourceType: "system", text: shared },
      { sourceType: "history", text: shared },
    ],
    tokenAccounting: { total: 42 },
    finalPayload: { messages: [{ role: "user", content: shared }] },
    activatedLoreEntries: [],
    activatedLoreDetail: [],
    retrievedMemories: [],
    scriptInjections: [],
    latencyMs: 100,
    prefill: null,
    compactionSummary: null,
    sentConfig: null,
    providerResponse: {
      mode: "nonstream",
      steps: [{ response: { id: "resp-1", modelId: "test-model", headers: {}, body: { text: reply } }, finishReason: "stop" }],
    },
  };
}

// ─── Tests ─────────────────────────────────────────────────────────────────

describe("PromptTraceStore — scoped chunk reclamation (step 8)", () => {
  let db: Awaited<ReturnType<typeof createDb>>;
  let store: PromptTraceStore;

  const chunkExists = (content: string): boolean =>
    (db.select({ n: sql<number>`count(*)` }).from(schema.promptTraceChunks)
      .where(sql`id = ${hashTraceChunk(content)}`).get() as { n: number }).n === 1;
  const chunkExistsById = (id: string): boolean =>
    (db.select({ n: sql<number>`count(*)` }).from(schema.promptTraceChunks)
      .where(sql`id = ${id}`).get() as { n: number }).n === 1;
  const refsOf = (traceId: string): string[] =>
    (db.select({ chunkId: schema.promptTraceChunkRefs.chunkId }).from(schema.promptTraceChunkRefs)
      .where(sql`trace_id = ${traceId}`).all()).map((r) => r.chunkId);
  const chunkBytesSum = (): number =>
    (db.$client.query("SELECT COALESCE(SUM(byte_size), 0) AS b FROM prompt_trace_chunks").get() as { b: number }).b;

  beforeEach(async () => {
    idCounters = new Map();
    db = await createDb(":memory:");
    store = new PromptTraceStore(db, { clock: testClock, idGenerator: testIdGen });

    db.insert(schema.characters).values({
      id: "char_1", name: "TestChar", description: "",
      alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]",
      status: "active", createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }).run();
    for (const [chatId, branchId] of [["chat_1", "brnch_1"], ["chat_2", "brnch_3"]] as const) {
      db.insert(schema.chats).values({
        id: chatId, characterId: "char_1", personaId: null,
        activeBranchId: branchId, promptPresetId: null,
        title: "T", createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
      }).run();
      db.insert(schema.chatBranches).values({
        id: branchId, chatId, parentBranchId: null,
        label: "root", createdAt: FIXED_NOW,
      }).run();
    }
    for (const [msgId, chatId, branchId, position] of [
      ["msg_1", "chat_1", "brnch_1", 0],
      ["msg_2", "chat_1", "brnch_1", 1],
      ["msg_3", "chat_2", "brnch_3", 0],
    ] as const) {
      db.insert(schema.messages).values({
        id: msgId, chatId, branchId, role: "user",
        authorType: "user", position, content: "seed", state: "active",
        createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
      }).run();
    }
  });

  test("a chunk shared with a surviving trace survives; a true orphan dies; the dead traces' refs are gone", async () => {
    const shared = bigText("shared-history");
    const replyOne = bigText("reply-one");
    const replyTwo = bigText("reply-two");
    const t1 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", shared, replyOne));
    const t2 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", shared, replyTwo));

    // The message delete FK-cascades t2's row away — the raw delete mirrors it
    // (same simulation style as the sweep tests in prompt-trace-chunks.test.ts).
    db.run(sql`DELETE FROM prompt_traces WHERE id = ${t2.id}`);
    await store.reclaimChunksForTraces([t2.id]);

    // Shared content stays (t1 still references it), t2's unique reply dies.
    expect(chunkExists(shared)).toBe(true);
    expect(chunkExists(replyOne)).toBe(true);
    expect(chunkExists(replyTwo)).toBe(false);
    // Exactly the dead trace's refs are gone; the survivor's stay.
    expect(refsOf(t2.id)).toEqual([]);
    expect(refsOf(t1.id).sort()).toEqual([hashTraceChunk(shared), hashTraceChunk(replyOne)].sort());
  });

  test("the scoped reclaim leaves OTHER chats' orphans untouched (the boot sweep's job)", async () => {
    const shared = bigText("shared-history");
    const t1 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", shared, bigText("reply-one")));
    const otherHistory = bigText("other-chat-history");
    const otherReply = bigText("other-chat-reply");
    const t3 = await store.saveTrace(makeTraceData("chat_2", "brnch_3", "msg_3", otherHistory, otherReply));

    // chat_2's trace dies WITHOUT a scoped reclaim (a rolled-back request, a
    // crash mid-delete): its chunks are now true orphans — but reclaiming
    // chat_1's dying trace must not touch them.
    db.run(sql`DELETE FROM prompt_traces WHERE id = ${t3.id}`);
    const t2 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", shared, bigText("reply-two")));
    db.run(sql`DELETE FROM prompt_traces WHERE id = ${t2.id}`);
    await store.reclaimChunksForTraces([t2.id]);

    expect(chunkExists(otherHistory)).toBe(true);
    expect(chunkExists(otherReply)).toBe(true);
    expect(refsOf(t3.id).length).toBeGreaterThan(0);

    // The boot-time global sweep is what reclaims cross-chat orphans.
    await store.sweepOrphanedChunks();
    expect(chunkExists(otherHistory)).toBe(false);
    expect(chunkExists(otherReply)).toBe(false);
    expect(refsOf(t3.id)).toEqual([]);
  });

  test("empty input is a no-op", async () => {
    const t1 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", bigText("a"), bigText("b")));
    const before = (db.select({ n: sql<number>`count(*)` }).from(schema.promptTraceChunks).get() as { n: number }).n;
    const refsBefore = (db.select({ n: sql<number>`count(*)` }).from(schema.promptTraceChunkRefs).get() as { n: number }).n;
    await store.reclaimChunksForTraces([]);
    const after = (db.select({ n: sql<number>`count(*)` }).from(schema.promptTraceChunks).get() as { n: number }).n;
    const refsAfter = (db.select({ n: sql<number>`count(*)` }).from(schema.promptTraceChunkRefs).get() as { n: number }).n;
    expect(after).toBe(before);
    expect(refsAfter).toBe(refsBefore);
    expect(refsOf(t1.id).length).toBeGreaterThan(0);
  });

  test("OF-2: the outcome carries the chunk bytes actually freed — the estimate's reclaimable bytes on a clean run", async () => {
    const shared = bigText("shared-history");
    const replyOne = bigText("reply-one");
    const replyTwo = bigText("reply-two");
    await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", shared, replyOne));
    const t2 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", shared, replyTwo));

    const est = await store.estimateCleanupBytes([t2.id]);
    expect(est.reclaimableChunkBytes).toBeGreaterThan(0);
    const bytesBefore = chunkBytesSum();
    db.run(sql`DELETE FROM prompt_traces WHERE id = ${t2.id}`);
    const outcome = await store.reclaimChunksForTraces([t2.id]);

    // The honest answer: exactly the solely-owned chunk bytes died, the refs
    // went with them, nothing failed — the cleanup's run answer is built
    // from this outcome, never from the preview's plan.
    expect(outcome).toEqual({ freedChunkBytes: est.reclaimableChunkBytes, refsRemoved: true, failed: false });
    expect(bytesBefore - chunkBytesSum()).toBe(est.reclaimableChunkBytes);
  });

  test("OF-2: a part of the chunks failing frees only the rest — the mark is set, the failed batch stays", async () => {
    // 600 solely-owned candidates = two 500-row batches. The candidates
    // iterate in the refs scan's PK order (chunk_id sorted), so the poisoned
    // chunk — sorted last — lands in the SECOND batch and the first batch's
    // bytes are genuinely freed before it. Raw inserts (no FK from refs to
    // traces — the db-schema comment) keep the fixture cheap and the byte
    // sizes exact.
    const dying = "trace_die";
    const poisonId = "zzz_poison_chunk";
    const sizes = new Map<string, number>();
    for (let i = 0; i < 599; i++) {
      const id = `aaa_chunk_${String(i).padStart(4, "0")}`;
      const size = 100 + i;
      sizes.set(id, size);
      db.insert(schema.promptTraceChunks).values({ id, byteSize: size, content: "x".repeat(size) }).run();
      db.insert(schema.promptTraceChunkRefs).values({ traceId: dying, chunkId: id }).run();
    }
    sizes.set(poisonId, 699);
    db.insert(schema.promptTraceChunks).values({ id: poisonId, byteSize: 699, content: "x".repeat(699) }).run();
    db.insert(schema.promptTraceChunkRefs).values({ traceId: dying, chunkId: poisonId }).run();
    // A REAL database-level refusal for exactly one chunk. The failing
    // statement is its batch's whole DELETE, so the failed batch's good
    // chunks roll back with it — that is the honest granularity: the answer
    // carries only the batches that really died, and the failed batch's
    // chunks stay (refs already gone — true orphans) for the boot sweep.
    db.$client.exec(`CREATE TRIGGER vt_test_poison BEFORE DELETE ON prompt_trace_chunks
      WHEN OLD.id = '${poisonId}' BEGIN SELECT RAISE(ABORT, 'test: poisoned chunk'); END;`);
    const sortedIds = [...sizes.keys()].sort();
    const firstBatch = sortedIds.slice(0, 500);
    const failedBatch = sortedIds.slice(500);
    const expectedFreed = firstBatch.reduce((sum, id) => sum + sizes.get(id)!, 0);
    expect(failedBatch).toContain(poisonId);

    const outcome = await store.reclaimChunksForTraces([dying]);

    expect(outcome.failed).toBe(true);
    expect(outcome.freedChunkBytes).toBe(expectedFreed);
    expect(outcome.refsRemoved).toBe(true);
    // Exactly the failed batch's chunks survived; the freed batch's are gone.
    expect((db.$client.query("SELECT count(*) AS n FROM prompt_trace_chunks").get() as { n: number }).n).toBe(failedBatch.length);
    for (const id of failedBatch) expect(chunkExistsById(id)).toBe(true);
    // The dead trace's refs are gone — the boot sweep reclaims the failed
    // batch's leftover chunks at the next start.
    expect(refsOf(dying)).toEqual([]);
  });

  test("best-effort: an internal failure is logged and never breaks the user-visible delete", async () => {
    const t1 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", bigText("a"), bigText("b")));
    // Break the refs table so the reclaim's SQL fails mid-flight.
    db.run(sql`DROP TABLE prompt_trace_chunk_refs`);
    const warnCalls: unknown[][] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnCalls.push(args);
    });
    try {
      // Same never-throws contract as the global sweep (the delete response is
      // already committed; reclamation must not turn it into a 500). The
      // resolved outcome (OF-2) is the failure shape with nothing freed: the
      // caller claims neither the refs nor the chunks.
      const outcome = await store.reclaimChunksForTraces([t1.id]);
      expect(outcome).toEqual({ freedChunkBytes: 0, refsRemoved: false, failed: true });
    } finally {
      warnSpy.mockRestore();
    }
    expect(warnCalls).toHaveLength(1);
    const diagnostic = warnCalls[0]!.map(String).join(" ");
    expect(diagnostic).toContain("prompt-trace chunk reclamation skipped:");
    expect(diagnostic).toContain("no such table: prompt_trace_chunk_refs");
  });
});
