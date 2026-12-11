import { describe, test, expect, beforeEach } from "bun:test";
import { createDb } from "../src/db-connection.js";
import { sql } from "drizzle-orm";
import * as schema from "../src/db-schema.js";
import { PromptTraceStore, type SaveTraceData } from "../src/stores/prompt-trace-store.js";
import { hashTraceChunk } from "../src/trace-chunking.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

/**
 * BR-9 (DATA_BACKUP_RESTORE_PLAN wave 6) — the store-level RETENTION listing
 * and cleanup accounting. The existing `listTraceIds` is chat-scoped (it
 * serves FK-cascade capture) and cannot express the retention scopes, so the
 * store gains: `listAllTraceIds` (every trace), `listTraceIdsBefore(cutoff)`
 * (strictly older than an ISO instant), `deleteTracesByIds` (the retention
 * delete — traces are leaf rows; chunk reclamation stays the caller's
 * explicit next step via reclaimChunksForTraces), and `estimateCleanupBytes`
 * (the freed-space preview's compressed-byte accounting).
 */

// ─── Fixtures ────────────────────────────────────────────────────────────────

let now = "2025-05-04T12:00:00.000Z";
const testClock: StoreClock = { now: (): string => now };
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

describe("PromptTraceStore — retention listing, delete, cleanup estimate", () => {
  let db: Awaited<ReturnType<typeof createDb>>;
  let store: PromptTraceStore;

  beforeEach(async () => {
    now = "2025-05-04T12:00:00.000Z";
    idCounters = new Map();
    db = await createDb(":memory:");
    store = new PromptTraceStore(db, { clock: testClock, idGenerator: testIdGen });

    db.insert(schema.characters).values({
      id: "char_1", name: "TestChar", description: "",
      alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]",
      status: "active", createdAt: now, updatedAt: now,
    }).run();
    for (const [chatId, branchId] of [["chat_1", "brnch_1"], ["chat_2", "brnch_3"]] as const) {
      db.insert(schema.chats).values({
        id: chatId, characterId: "char_1", personaId: null,
        activeBranchId: branchId, promptPresetId: null,
        title: "T", createdAt: now, updatedAt: now,
      }).run();
      db.insert(schema.chatBranches).values({
        id: branchId, chatId, parentBranchId: null,
        label: "root", createdAt: now,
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
        createdAt: now, updatedAt: now,
      }).run();
    }
  });

  const traceCount = (): number =>
    (db.select({ n: sql<number>`count(*)` }).from(schema.promptTraces).get() as { n: number }).n;

  const chunkBytesSum = (): number =>
    (db.$client.query("SELECT COALESCE(SUM(byte_size), 0) AS b FROM prompt_trace_chunks").get() as { b: number }).b;

  test("listAllTraceIds returns every trace id across chats and branches", async () => {
    const t1 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", bigText("a"), bigText("b")));
    const t2 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", bigText("c"), bigText("d")));
    const t3 = await store.saveTrace(makeTraceData("chat_2", "brnch_3", "msg_3", bigText("e"), bigText("f")));

    const ids = await store.listAllTraceIds();
    expect(ids.sort()).toEqual([t1.id, t2.id, t3.id].sort());
  });

  test("listAllTraceIds is empty on a clean install", async () => {
    expect(await store.listAllTraceIds()).toEqual([]);
  });

  test("listTraceIdsBefore returns strictly-older traces by ISO cutoff", async () => {
    now = "2025-01-01T00:00:00.000Z";
    const oldTrace = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", bigText("old"), bigText("old-reply")));
    now = "2025-06-01T00:00:00.000Z";
    const newTrace = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", bigText("new"), bigText("new-reply")));

    // Strictly before: the cutoff equal to a trace's own createdAt excludes it.
    expect(await store.listTraceIdsBefore("2025-06-01T00:00:00.000Z")).toEqual([oldTrace.id]);
    expect(await store.listTraceIdsBefore("2025-01-01T00:00:00.000Z")).toEqual([]);
    expect((await store.listTraceIdsBefore("2026-01-01T00:00:00.000Z")).sort()).toEqual(
      [oldTrace.id, newTrace.id].sort(),
    );
  });

  test("deleteTracesByIds removes exactly the given rows; chunks stay until reclamation", async () => {
    const shared = bigText("shared-history");
    const t1 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", shared, bigText("reply-one")));
    const t2 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", shared, bigText("reply-two")));

    await store.deleteTracesByIds([t2.id]);

    expect(traceCount()).toBe(1);
    expect(await store.getTrace(t1.id)).not.toBeNull();
    expect(await store.getTrace(t2.id)).toBeNull();
    // The delete is ONLY the trace rows — reclaimChunksForTraces is the
    // caller's explicit next step (the run route's documented order).
    const refsLeft = (db.$client.query("SELECT count(*) AS n FROM prompt_trace_chunk_refs WHERE trace_id = ?").get(t2.id) as { n: number }).n;
    expect(refsLeft).toBeGreaterThan(0);
  });

  test("deleteTracesByIds with an empty list is a no-op", async () => {
    const t1 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", bigText("a"), bigText("b")));
    await store.deleteTracesByIds([]);
    expect(traceCount()).toBe(1);
    expect(await store.getTrace(t1.id)).not.toBeNull();
  });

  test("estimateCleanupBytes counts only chunks the dying trace solely owns", async () => {
    const shared = bigText("shared-history");
    const replyOne = bigText("reply-one");
    const replyTwo = bigText("reply-two");
    await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", shared, replyOne));
    const t2 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", shared, replyTwo));

    const est = await store.estimateCleanupBytes([t2.id]);

    // t2's refs: the shared chunk + its unique reply chunk. Precise pin.
    expect(est.traceRefBytes).toBe(2 * t2.id.length + 2 * hashTraceChunk(shared).length);
    // Only the unique reply's chunk is reclaimable; the shared chunk has a
    // surviving owner (t1) and stays.
    const expectedChunkBytes = (
      db.$client.query("SELECT byte_size FROM prompt_trace_chunks WHERE id = ?").get(hashTraceChunk(replyTwo)) as { byte_size: number }
    ).byte_size;
    expect(est.reclaimableChunkBytes).toBe(expectedChunkBytes);
    expect(est.traceRowBytes).toBeGreaterThan(0);
    expect(est.chunkReclaimDeferred).toBe(false);
  });

  test("estimateCleanupBytes is zero for an empty id list", async () => {
    await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", bigText("a"), bigText("b")));
    const est = await store.estimateCleanupBytes([]);
    expect(est.traceRowBytes).toBe(0);
    expect(est.traceRefBytes).toBe(0);
    expect(est.reclaimableChunkBytes).toBe(0);
  });

  test("estimateCleanupBytes flags deferred chunk reclamation while trace-storage v2 is repairing refs", async () => {
    const shared = bigText("shared-history");
    await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", shared, bigText("reply-one")));
    const t2 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", shared, bigText("reply-two")));

    // The running marker the boot conversion writes mid-pass.
    db.$client.query("INSERT INTO app_data_migrations(name, applied_at) VALUES ('trace-storage-v2-running', 'fixture')").run();

    const est = await store.estimateCleanupBytes([t2.id]);
    expect(est.chunkReclaimDeferred).toBe(true);
    // The chunk bytes are still measured — the domain layer decides what the
    // preview may claim as freed NOW (nothing, while deferred).
    expect(est.reclaimableChunkBytes).toBeGreaterThan(0);
    expect(est.traceRowBytes).toBeGreaterThan(0);
  });

  test("the estimate matches the chunk bytes the scoped reclaim actually frees", async () => {
    const shared = bigText("shared-history");
    const replyOne = bigText("reply-one");
    const replyTwo = bigText("reply-two");
    await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_1", shared, replyOne));
    const t2 = await store.saveTrace(makeTraceData("chat_1", "brnch_1", "msg_2", shared, replyTwo));

    const est = await store.estimateCleanupBytes([t2.id]);
    const before = chunkBytesSum();
    await store.deleteTracesByIds([t2.id]);
    await store.reclaimChunksForTraces([t2.id]);
    const after = chunkBytesSum();

    // Dry-run == actual freed, at the compressed-chunk-byte level the plan
    // names: exactly t2's solely-owned chunks died, nothing else.
    expect(before - after).toBe(est.reclaimableChunkBytes);
  });

  test("id sets beyond SQLite's variable limit survive delete and estimate", async () => {
    // 501 traces over one message — well past the 500-batch size and any
    // default SQLITE_MAX_VARIABLE_NUMBER (999 pre-3.32 builds included).
    const rows = Array.from({ length: 501 }, (_, i) => ({
      id: `trace_bulk_${String(i).padStart(4, "0")}`,
      chatId: "chat_1",
      branchId: "brnch_1",
      messageId: "msg_1",
      model: "test-model",
      presetName: "Default",
      assembledLayersJson: Buffer.from("[]"),
      tokenAccountingJson: "{}",
      finalPayloadJson: Buffer.from("{}"),
      activatedLoreEntriesJson: "[]",
      retrievedMemoriesJson: "[]",
      scriptInjectionsJson: "[]",
      latencyMs: 1,
      createdAt: now,
    }));
    db.insert(schema.promptTraces).values(rows).run();
    expect(traceCount()).toBe(501);

    const est = await store.estimateCleanupBytes(rows.map((row) => row.id));
    expect(est.traceRowBytes).toBeGreaterThan(0);
    expect(est.reclaimableChunkBytes).toBe(0); // no chunks were seeded

    await store.deleteTracesByIds(rows.map((row) => row.id));
    expect(traceCount()).toBe(0);
  });
});
