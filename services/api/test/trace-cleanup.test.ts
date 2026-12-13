import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import type { StorageTraceCleanupScope } from "@vibe-tavern/api-contracts";
import {
	previewTraceCleanup,
	runTraceCleanup,
	type TraceCleanupPreview,
	type TraceCleanupResult,
	type TraceCleanupRunRequest,
} from "../src/domain/storage/trace-cleanup.js";
import { DomainError, isDomainError } from "../src/shared/errors.js";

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
 * RV-14 (closing review, area E): the run's confirmation is bound to the
 * PREVIEWED set through the preview's `previewToken` — a trace saved between
 * the preview and the confirmation makes the run refuse (nothing deleted)
 * until the preview is refreshed and reconfirmed; an out-of-range day count
 * is a validation refusal, never a silent `Invalid Date`; a chunk shared
 * with a surviving trace is neither claimed nor reclaimed; and a failed
 * VACUUM is reported as exactly that — a committed deletion with a failed
 * compaction — never as though nothing changed.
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

/** The run request for a scope: preview first (the confirmation binds to the
 *  previewed set through the token), then answer the run request. */
async function runRequestFor(scope: StorageTraceCleanupScope): Promise<TraceCleanupRunRequest> {
	const preview = await previewTraceCleanup(deps(), scope);
	return { scope, previewToken: preview.previewToken };
}

/** Unwrap a DomainError or fail the test naming what actually threw. */
function expectDomainError(error: unknown): DomainError {
	if (!isDomainError(error)) throw new Error(`expected a DomainError, got: ${String(error)}`);
	return error;
}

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

	test("the preview carries a token that changes when the traced set changes", async () => {
		await stores.traces.saveTrace(traceData("chat_a", "a"));
		const first = await previewTraceCleanup(deps(), { scope: "all" });
		expect(typeof first.previewToken).toBe("string");
		expect(first.previewToken.length).toBeGreaterThan(0);

		await stores.traces.saveTrace(traceData("chat_a", "b"));
		const second = await previewTraceCleanup(deps(), { scope: "all" });
		expect(second.previewToken).not.toBe(first.previewToken);

		// The same state previews the same token — the confirmation's stable handle.
		const again = await previewTraceCleanup(deps(), { scope: "all" });
		expect(again.previewToken).toBe(second.previewToken);
	});
});

describe("trace cleanup — the confirmed set (RV-14)", () => {
	test("a trace saved after the preview makes the run refuse with nothing deleted", async () => {
		// The review's reproduction: one trace at preview, another saved before
		// confirmation — the run used to recompute the set and delete both.
		const previewed = await stores.traces.saveTrace(traceData("chat_a", "previewed"));
		const preview = await previewTraceCleanup(deps(), { scope: "all" });
		const latecomer = await stores.traces.saveTrace(traceData("chat_a", "latecomer"));

		const refusal = expectDomainError(
			await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: preview.previewToken }).then(
				() => null,
				(error: unknown) => error,
			),
		);
		expect(refusal.kind).toBe("Conflict");
		expect(refusal.details?.["reason"]).toBe("preview_stale");
		// Nothing died: exactly the two seeded traces are still there, and the
		// run reported no deletion.
		expect(await stores.traces.getTrace(previewed.id)).not.toBeNull();
		expect(await stores.traces.getTrace(latecomer.id)).not.toBeNull();
	});

	test("an older-than scope refuses the same way when a new old trace arrived after the preview", async () => {
		const previewed = await stores.traces.saveTrace(traceData("chat_a", "previewed-old"));
		stampCreatedAt(previewed.id, "2025-04-01T00:00:00.000Z");
		const preview = await previewTraceCleanup(deps(), { scope: "olderThan", olderThanDays: 30 });
		const latecomer = await stores.traces.saveTrace(traceData("chat_a", "latecomer-old"));
		stampCreatedAt(latecomer.id, "2025-04-02T00:00:00.000Z"); // inside the same scope

		const refusal = expectDomainError(
			await runTraceCleanup(deps(), {
				scope: { scope: "olderThan", olderThanDays: 30 },
				previewToken: preview.previewToken,
			}).then(
				() => null,
				(error: unknown) => error,
			),
		);
		expect(refusal.kind).toBe("Conflict");
		expect(refusal.details?.["reason"]).toBe("preview_stale");
		expect(await stores.traces.getTrace(previewed.id)).not.toBeNull();
		expect(await stores.traces.getTrace(latecomer.id)).not.toBeNull();
	});

	test("a refreshed preview re-binds the run: the reconfirmed set is what dies", async () => {
		// The review's scenario continued: after the refusal the user sees a
		// REFRESHED preview (both traces, fresh numbers) and confirms again —
		// that confirmation deletes exactly the confirmed set, and nothing else
		// arrived in between.
		await stores.traces.saveTrace(traceData("chat_a", "previewed"));
		const stale = await previewTraceCleanup(deps(), { scope: "all" });
		await stores.traces.saveTrace(traceData("chat_a", "latecomer"));
		const staleRun = expectDomainError(
			await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: stale.previewToken }).then(
				() => null,
				(error: unknown) => error,
			),
		);
		expect(staleRun.kind).toBe("Conflict");
		const refreshed = await previewTraceCleanup(deps(), { scope: "all" });
		expect(refreshed.traceCount).toBe(2);

		const result = await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: refreshed.previewToken });

		expect(result.deletedTraceCount).toBe(2);
		expect(await stores.traces.listAllTraceIds()).toEqual([]);
	});

	test("an unmatched token on a shrinking set refuses too — the binding is exact, not monotonic", async () => {
		await stores.traces.saveTrace(traceData("chat_a", "a"));
		await stores.traces.saveTrace(traceData("chat_a", "b"));
		const preview = await previewTraceCleanup(deps(), { scope: "all" });
		// A trace died by other means (a chat deletion cascade) between the
		// preview and the confirmation — the set shrank, the token no longer
		// matches, and the run must refuse rather than delete a blind set.
		await stores.traces.deleteTracesByIds([(await stores.traces.listAllTraceIds())[0]!]);

		const refusal = expectDomainError(
			await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: preview.previewToken }).then(
				() => null,
				(error: unknown) => error,
			),
		);
		expect(refusal.kind).toBe("Conflict");
	});
});

describe("trace cleanup — the real run", () => {
	test("deletes only the older traces, reclaims their chunks, and leaves every chat row intact", async () => {
		const oldTrace = await stores.traces.saveTrace(traceData("chat_a", "old"));
		stampCreatedAt(oldTrace.id, "2025-04-01T00:00:00.000Z");
		const freshTrace = await stores.traces.saveTrace(traceData("chat_a", "fresh"));
		stampCreatedAt(freshTrace.id, "2025-06-25T00:00:00.000Z");
		const before = chatState();

		const result: TraceCleanupResult = await runTraceCleanup(deps(), await runRequestFor({ scope: "olderThan", olderThanDays: 30 }));

		expect(result.scope).toBe("olderThan");
		expect(result.deletedTraceCount).toBe(1);
		expect(result.compaction).toEqual({ status: "vacuumed" });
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

		const result = await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: preview.previewToken });

		expect(result.deletedTraceCount).toBe(preview.traceCount);
		expect(result.estimatedFreeableBytes).toBe(preview.estimatedFreeableBytes);
		expect(result.deferredChunkBytes).toBe(preview.deferredChunkBytes);
		// A clean reclamation answers today's numbers with no failure mark.
		expect(result.chunkReclaimFailed).toBe(false);
	});

	test("a chunk shared with a surviving trace is neither claimed nor reclaimed (RV-14)", async () => {
		// Identical content → content addressing gives both traces the same
		// chunks. The dying one is old, the survivor fresh.
		const dying = await stores.traces.saveTrace(traceData("chat_a", "shared"));
		stampCreatedAt(dying.id, "2025-04-01T00:00:00.000Z");
		const survivor = await stores.traces.saveTrace(traceData("chat_a", "shared"));
		stampCreatedAt(survivor.id, "2025-06-25T00:00:00.000Z");
		const dyingRefs = (stores.db.$client.query("SELECT chunk_id FROM prompt_trace_chunk_refs WHERE trace_id = ?").all(dying.id) as { chunk_id: string }[]).map((row) => row.chunk_id);
		const survivorRefs = (stores.db.$client.query("SELECT chunk_id FROM prompt_trace_chunk_refs WHERE trace_id = ?").all(survivor.id) as { chunk_id: string }[]).map((row) => row.chunk_id);
		expect(dyingRefs.length).toBeGreaterThan(0);
		expect(dyingRefs).toEqual(survivorRefs);

		// The preview must not claim the shared chunk as freeable now: its
		// bytes equal the dying trace's rows+refs alone.
		const preview = await previewTraceCleanup(deps(), { scope: "olderThan", olderThanDays: 30 });
		const estimate = await stores.traces.estimateCleanupBytes([dying.id]);
		expect(estimate.reclaimableChunkBytes).toBe(0);
		expect(preview.estimatedFreeableBytes).toBe(estimate.traceRowBytes + estimate.traceRefBytes);

		const result = await runTraceCleanup(deps(), {
			scope: { scope: "olderThan", olderThanDays: 30 },
			previewToken: preview.previewToken,
		});
		expect(result.deletedTraceCount).toBe(1);
		// The survivor still hydrates WHOLE from the shared chunk.
		const hydrated = await stores.traces.getTrace(survivor.id);
		expect(hydrated).not.toBeNull();
		expect(hydrated!.assembledLayers[0]).toEqual({ sourceType: "system", text: bigText("shared-layers") });
		// The shared chunk rows are all still in the store.
		for (const chunkId of dyingRefs) {
			const row = stores.db.$client.query("SELECT id FROM prompt_trace_chunks WHERE id = ?").get(chunkId);
			expect(row).not.toBeNull();
		}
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

		const result = await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: preview.previewToken });
		expect(result.deletedTraceCount).toBe(1);
		expect(result.deferredChunkBytes).toBe(preview.deferredChunkBytes);
		// The deferred window's answer is UNCHANGED by the honesty rule (OF-2):
		// the reclamation is deliberately left to the conversion pass — that is
		// a deferral, never a failure — so the run keeps the preview's numbers
		// and raises no mark.
		expect(result.estimatedFreeableBytes).toBe(preview.estimatedFreeableBytes);
		expect(result.chunkReclaimFailed).toBe(false);
		// …and the run really left the chunks for the converter: no orphan sweep
		// happened, the refs the converter will repair are still in place.
		const refsLeft = (stores.db.$client.query("SELECT count(*) AS n FROM prompt_trace_chunk_refs").get() as { n: number }).n;
		expect(refsLeft).toBeGreaterThan(0);
	});

	test("an empty scope runs nothing: zero deletions, compaction skipped", async () => {
		const request = await runRequestFor({ scope: "all" });
		const result = await runTraceCleanup(deps(), request);
		expect(result.deletedTraceCount).toBe(0);
		expect(result.compaction).toEqual({ status: "skipped" });
		expect(result.estimatedFreeableBytes).toBe(0);
		expect(result.deferredChunkBytes).toBe(0);
		expect(result.chunkReclaimFailed).toBe(false);
		expect(chatState().messages).toBe(1);
	});

	test("OF-2: a reclamation that fails at the volume carries the bytes actually freed and the failure mark", async () => {
		const dying = await stores.traces.saveTrace(traceData("chat_a", "poisoned"));
		const estimate = await stores.traces.estimateCleanupBytes([dying.id]);
		expect(estimate.reclaimableChunkBytes).toBeGreaterThan(0);
		// A REAL database-level refusal for exactly the chunk reclamation: the
		// trigger aborts the chunk deletes (the dying trace's chunks all sit in
		// one 500-row batch, so the whole chunk phase fails).
		stores.db.$client.exec(
			"CREATE TRIGGER vt_test_poison BEFORE DELETE ON prompt_trace_chunks BEGIN SELECT RAISE(ABORT, 'test: poisoned chunk'); END;",
		);
		const preview = await previewTraceCleanup(deps(), { scope: "all" });

		const result = await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: preview.previewToken });

		// The run RESOLVES — the deletion committed before the reclamation —
		// and the answer reports only what is really gone: the trace rows and
		// the dying refs, none of the chunk bytes, plus the failure mark.
		expect(result.deletedTraceCount).toBe(1);
		expect(result.chunkReclaimFailed).toBe(true);
		expect(result.estimatedFreeableBytes).toBe(estimate.traceRowBytes + estimate.traceRefBytes);
		expect(result.estimatedFreeableBytes).toBeLessThan(preview.estimatedFreeableBytes);
		expect(result.deferredChunkBytes).toBe(0);
		expect(result.compaction).toEqual({ status: "vacuumed" });
		// The chunks really survived the failed reclamation — the boot sweep
		// reclaims them at the next start.
		const chunksLeft = (stores.db.$client.query("SELECT count(*) AS n FROM prompt_trace_chunks").get() as { n: number }).n;
		expect(chunksLeft).toBeGreaterThan(0);
	});

	test("OF-2: a partially failed reclamation is reported as exactly the freed part, with the mark", async () => {
		await stores.traces.saveTrace(traceData("chat_a", "partial"));
		const estimate = await stores.traces.estimateCleanupBytes(await stores.traces.listAllTraceIds());
		const preview = await previewTraceCleanup(deps(), { scope: "all" });
		// The instance-local patch idiom (delete-chunk-reclaim.test.ts): the
		// store boundary answers a partial truth — some chunk bytes freed, the
		// refs gone, a part failed.
		const freedPart = Math.floor(estimate.reclaimableChunkBytes / 2);
		stores.traces.reclaimChunksForTraces = async () => ({ freedChunkBytes: freedPart, refsRemoved: true, failed: true });

		const result = await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: preview.previewToken });

		expect(result.chunkReclaimFailed).toBe(true);
		expect(result.estimatedFreeableBytes).toBe(estimate.traceRowBytes + estimate.traceRefBytes + freedPart);
		expect(result.estimatedFreeableBytes).toBeLessThan(preview.estimatedFreeableBytes);
	});

	test("OF-2: a reclamation that lost the refs phase claims neither the refs nor the chunks", async () => {
		await stores.traces.saveTrace(traceData("chat_a", "refslost"));
		const estimate = await stores.traces.estimateCleanupBytes(await stores.traces.listAllTraceIds());
		const preview = await previewTraceCleanup(deps(), { scope: "all" });
		stores.traces.reclaimChunksForTraces = async () => ({ freedChunkBytes: 0, refsRemoved: false, failed: true });

		const result = await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: preview.previewToken });

		expect(result.chunkReclaimFailed).toBe(true);
		expect(result.estimatedFreeableBytes).toBe(estimate.traceRowBytes);
		expect(result.estimatedFreeableBytes).toBeLessThan(preview.estimatedFreeableBytes);
	});

	test("a failed VACUUM is a committed deletion with a failed compaction, never a silent nothing (RV-14)", async () => {
		await stores.traces.saveTrace(traceData("chat_a", "doomed"));
		const preview = await previewTraceCleanup(deps(), { scope: "all" });

		const result = await runTraceCleanup(
			{ stores, now: deps().now, vacuum: () => { throw new Error("vacuum boom"); } },
			{ scope: { scope: "all" }, previewToken: preview.previewToken },
		);

		// The run RESOLVES — the deletion committed before the blocking
		// compaction, so the answer names both facts instead of failing as
		// though nothing changed.
		expect(result.deletedTraceCount).toBe(1);
		expect(result.compaction).toEqual({ status: "failed", error: "vacuum boom" });
		// The deletion is really committed: the trace is gone.
		expect(await stores.traces.listAllTraceIds()).toEqual([]);
	});

	test("the default compaction is the real VACUUM over the container's connection", async () => {
		// No injected vacuum: the run must still compact — pinned by the
		// file-size drop the dedicated VACUUM test below makes exact; here we
		// pin only that the real seam runs (a resolved run, vacuumed status).
		await stores.traces.saveTrace(traceData("chat_a", "realvac"));
		const preview = await previewTraceCleanup(deps(), { scope: "all" });
		const result = await runTraceCleanup(deps(), { scope: { scope: "all" }, previewToken: preview.previewToken });
		expect(result.compaction).toEqual({ status: "vacuumed" });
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

		const result = await runTraceCleanup(deps(), await runRequestFor({ scope: "all" }));

		expect(result.deletedTraceCount).toBe(seeds.length);
		expect(result.compaction).toEqual({ status: "vacuumed" });
		const sizeAfter = await trioBytes();
		expect(sizeAfter).toBeLessThan(sizeBefore);
		// Nothing but traces died.
		expect(chatState()).toEqual({ chats: 1, branches: 1, messages: 1 });
	});
});

describe("trace cleanup — the date range (RV-14)", () => {
	test("an out-of-range day count is a validation refusal, never an Invalid Date", async () => {
		// The review's reproduction: one billion days overflowed the instant
		// range and surfaced as `Invalid Date` instead of a refusal.
		const billion = 1_000_000_000;
		const previewError = expectDomainError(
			await previewTraceCleanup(deps(), { scope: "olderThan", olderThanDays: billion }).then(
				() => null,
				(error: unknown) => error,
			),
		);
		expect(previewError.kind).toBe("Validation");
		expect(previewError.details?.["reason"]).toBe("older_than_days_out_of_range");

		const runError = expectDomainError(
			await runTraceCleanup(deps(), {
				scope: { scope: "olderThan", olderThanDays: billion },
				previewToken: "whatever",
			}).then(
				() => null,
				(error: unknown) => error,
			),
		);
		expect(runError.kind).toBe("Validation");
		expect(runError.details?.["reason"]).toBe("older_than_days_out_of_range");
		// Nothing was deleted by the refusals.
		expect(await stores.traces.listAllTraceIds()).toEqual([]);
	});
});
