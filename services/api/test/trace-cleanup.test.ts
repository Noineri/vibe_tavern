import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import {
  previewTraceCleanup,
  runTraceCleanup,
  type TraceCleanupPreview,
  type TraceCleanupResult,
} from "../src/domain/storage/trace-cleanup.js";

/**
 * BR-9 (DATA_BACKUP_RESTORE_PLAN wave 6) — the trace cleanup domain layer.
 *
 * Pinned here: the retention scopes (all / older-than-N-days) address ONLY
 * prompt traces — a run leaves every chat, branch, and message row exactly
 * as it was; the real run follows the documented order (capture ids →
 * delete rows → reclaimChunksForTraces → the explicit user-requested
 * VACUUM); the dry-run preview equals the run's reported bytes (measured on
 * the same captured id set, before any deletion); and while trace-storage
 * v2 is repairing legacy refs the preview claims NO immediate chunk
 * recovery — those bytes are reported as deferred to the conversion pass,
 * and the run really does leave the chunks for it.
 *
 * File-backed DB: the VACUUM's real effect is pinned as a file-size drop.
 */

// ─── Fixtures ───────────────────────────────────────────────────────────────

/** A string long enough to be chunked (TRACE_CHUNK_THRESHOLD = 256). */
const bigText = (seed: string, chars = 600): string => `${seed}-${"x".repeat(chars)}`;

let stores: StoreContainer;
let dataRoot: string;

/** Stamp a saved trace's createdAt — the container's store runs the system
 *  clock, and the retention scopes read created_at, so the fixtures pin the
 *  timestamps they need directly. */
function stampCreatedAt(traceId: string, createdAt: string): void {
  stores.db.$client.query("UPDATE prompt_traces SET created_at = ? WHERE id = ?").run(createdAt, traceId);
}

async function seedChat(id: string): Promise<void> {
  stores.db.$client.exec(
    `INSERT INTO characters (id, name, created_at, updated_at) VALUES ('${id}_char', 'Char', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
     INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('${id}', '${id}_char', '${id}_branch', 'T', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
     INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES ('${id}_branch', '${id}', 'root', '2025-01-01T00:00:00.000Z');
     INSERT INTO messages (id, chat_id, branch_id, role, author_type, position, content, state, created_at, updated_at)
       VALUES ('${id}_msg', '${id}', '${id}_branch', 'user', 'user', 0, 'seed', 'active', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');`,
  );
}

/** One traced send; unique seed → unique chunks, all attributable. */
function traceData(chatId: string, seed: string) {
  return {
    chatId,
    branchId: `${chatId}_branch`,
    messageId: `${chatId}_msg`,
    model: "test-model",
    presetName: "Default",
    assembledLayers: [{ sourceType: "system", text: bigText(`${seed}-layers`) }],
    tokenAccounting: { total: 42 },
    finalPayload: { messages: [{ role: "user", content: bigText(`${seed}-final`) }] },
    activatedLoreEntries: [],
    activatedLoreDetail: [],
    retrievedMemories: [],
    scriptInjections: [],
    latencyMs: 100,
    prefill: null,
    compactionSummary: null,
    sentConfig: null,
    providerResponse: {
      mode: "nonstream" as const,
      steps: [
        { response: { id: "resp-1", modelId: "test-model", headers: {}, body: { text: bigText(`${seed}-reply`) } }, finishReason: "stop" as const },
      ],
    },
  };
}

/** The chat-family row counts — the "chats untouched" pin reads these. */
function chatState(): { chats: number; branches: number; messages: number } {
  const one = (table: string): number =>
    (stores.db.$client.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { chats: one("chats"), branches: one("chat_branches"), messages: one("messages") };
}

const deps = () => ({ stores, now: () => new Date("2025-07-01T00:00:00.000Z") });

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "vt-trace-cleanup-"));
  stores = await createStoreContainer(join(dataRoot, "vibe-tavern.db"), dataRoot);
  await seedChat("chat_a");
});

// ─── Tests ─────────────────────────────────────────────────────────────────

describe("trace cleanup — previews", () => {
  test("older-than preview counts and prices only the traces older than the cutoff", async () => {
    const oldA = await stores.traces.saveTrace(traceData("chat_a", "old-a"));
    stampCreatedAt(oldA.id, "2025-04-01T00:00:00.000Z"); // 91 days before the deps' now
    const fresh = await stores.traces.saveTrace(traceData("chat_a", "fresh"));
    stampCreatedAt(fresh.id, "2025-06-25T00:00:00.000Z"); // 6 days before the deps' now

    const preview: TraceCleanupPreview = await previewTraceCleanup(deps(), { scope: "olderThan", olderThanDays: 30 });

    expect(preview.scope).toBe("olderThan");
    if (preview.scope !== "olderThan") throw new Error("unreachable");
    expect(preview.olderThanDays).toBe(30);
    expect(preview.traceCount).toBe(1);
    const estimate = await stores.traces.estimateCleanupBytes([oldA.id]);
    expect(preview.estimatedFreeableBytes).toBe(
      estimate.traceRowBytes + estimate.traceRefBytes + estimate.reclaimableChunkBytes,
    );
    expect(preview.deferredChunkBytes).toBe(0);
    expect(fresh).toBeDefined();
  });

  test("all preview covers every trace of every chat", async () => {
    await stores.traces.saveTrace(traceData("chat_a", "a"));
    await seedChat("chat_b");
    await stores.traces.saveTrace(traceData("chat_b", "b"));

    const preview = await previewTraceCleanup(deps(), { scope: "all" });

    expect(preview.scope).toBe("all");
    expect(preview.traceCount).toBe(2);
    expect(preview.estimatedFreeableBytes).toBeGreaterThan(0);
    expect(preview.deferredChunkBytes).toBe(0);
  });

  test("empty install previews zeros", async () => {
    const preview = await previewTraceCleanup(deps(), { scope: "all" });
    expect(preview.traceCount).toBe(0);
    expect(preview.estimatedFreeableBytes).toBe(0);
    expect(preview.deferredChunkBytes).toBe(0);
  });
});

describe("trace cleanup — the real run", () => {
  test("deletes only the older traces, reclaims their chunks, and leaves every chat row intact", async () => {
    const oldTrace = await stores.traces.saveTrace(traceData("chat_a", "old"));
    stampCreatedAt(oldTrace.id, "2025-04-01T00:00:00.000Z");
    const freshTrace = await stores.traces.saveTrace(traceData("chat_a", "fresh"));
    stampCreatedAt(freshTrace.id, "2025-06-25T00:00:00.000Z");
    const before = chatState();

    const result: TraceCleanupResult = await runTraceCleanup(deps(), { scope: "olderThan", olderThanDays: 30 });

    expect(result.scope).toBe("olderThan");
    expect(result.deletedTraceCount).toBe(1);
    expect(result.vacuumed).toBe(true);
    expect(await stores.traces.getTrace(oldTrace.id)).toBeNull();
    // The younger trace survives WHOLE — hydratable, so its chunks are intact.
    const survivor = await stores.traces.getTrace(freshTrace.id);
    expect(survivor).not.toBeNull();
    expect(survivor!.assembledLayers[0]).toEqual({ sourceType: "system", text: bigText("fresh-layers") });
    // Chats untouched: the hard rule of the whole unit.
    expect(chatState()).toEqual(before);
    // The dying trace's chunks are gone from the store.
    const orphanedChunks = (stores.db.$client.query("SELECT count(*) AS n FROM prompt_trace_chunks c WHERE NOT EXISTS (SELECT 1 FROM prompt_trace_chunk_refs r WHERE r.chunk_id = c.id)").get() as { n: number }).n;
    expect(orphanedChunks).toBe(0);
  });

  test("the dry-run preview equals the run's reported bytes on the same state", async () => {
    await stores.traces.saveTrace(traceData("chat_a", "old"));
    const preview = await previewTraceCleanup(deps(), { scope: "all" });

    const result = await runTraceCleanup(deps(), { scope: "all" });

    expect(result.deletedTraceCount).toBe(preview.traceCount);
    expect(result.estimatedFreeableBytes).toBe(preview.estimatedFreeableBytes);
    expect(result.deferredChunkBytes).toBe(preview.deferredChunkBytes);
  });

  test("while trace-storage v2 is repairing refs, no chunk recovery is claimed or performed", async () => {
    await stores.traces.saveTrace(traceData("chat_a", "deferred"));
    stores.db.$client
      .query("INSERT INTO app_data_migrations(name, applied_at) VALUES ('trace-storage-v2-running', 'fixture')")
      .run();

    const preview = await previewTraceCleanup(deps(), { scope: "all" });
    expect(preview.deferredChunkBytes).toBeGreaterThan(0);
    // The estimate excludes the chunk bytes from the immediate claim…
    const estimate = await stores.traces.estimateCleanupBytes(await stores.traces.listAllTraceIds());
    expect(preview.estimatedFreeableBytes).toBe(estimate.traceRowBytes + estimate.traceRefBytes);

    const result = await runTraceCleanup(deps(), { scope: "all" });
    expect(result.deletedTraceCount).toBe(1);
    expect(result.deferredChunkBytes).toBe(preview.deferredChunkBytes);
    // …and the run really left the chunks for the converter: no orphan sweep
    // happened, the refs the converter will repair are still in place.
    const refsLeft = (stores.db.$client.query("SELECT count(*) AS n FROM prompt_trace_chunk_refs").get() as { n: number }).n;
    expect(refsLeft).toBeGreaterThan(0);
  });

  test("an empty scope runs nothing: zero deletions, no VACUUM", async () => {
    const result = await runTraceCleanup(deps(), { scope: "all" });
    expect(result.deletedTraceCount).toBe(0);
    expect(result.vacuumed).toBe(false);
    expect(result.estimatedFreeableBytes).toBe(0);
    expect(result.deferredChunkBytes).toBe(0);
    expect(chatState().messages).toBe(1);
  });

  test("a full cleanup plus VACUUM actually shrinks the database file", async () => {
    // Enough solely-owned compressed chunk bytes that the freed pages are
    // far beyond page-rounding noise.
    const seeds = Array.from({ length: 24 }, (_, i) => `bulk-${i}`);
    for (const seed of seeds) {
      await stores.traces.saveTrace(traceData("chat_a", seed));
    }
    const dbPath = join(dataRoot, "vibe-tavern.db");
    // The trio total: WAL mode parks the seeded writes in the sidecar until
    // the cleanup's checkpoint, so measuring the main file alone would read
    // near-empty before the run.
    const trioBytes = async (): Promise<number> => {
      let total = 0;
      for (const suffix of ["", "-wal", "-shm"]) {
        total += await stat(dbPath + suffix).then((s) => s.size, () => 0);
      }
      return total;
    };
    const sizeBefore = await trioBytes();

    const result = await runTraceCleanup(deps(), { scope: "all" });

    expect(result.deletedTraceCount).toBe(seeds.length);
    expect(result.vacuumed).toBe(true);
    const sizeAfter = await trioBytes();
    expect(sizeAfter).toBeLessThan(sizeBefore);
    // Nothing but traces died.
    expect(chatState()).toEqual({ chats: 1, branches: 1, messages: 1 });
  });
});
