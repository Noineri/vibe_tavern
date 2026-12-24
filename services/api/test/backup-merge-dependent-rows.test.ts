/**
 * RV-8 merge tests — dependent rows follow their parent (DATA_BACKUP_RESTORE_PLAN
 * wave 9 item 8). A two-message chat fixture with a title conflict, per the
 * closing review's evidence (area D): traces on both sides — one message
 * identical with an identical trace, one message differing with a differing
 * trace — plus an identical chat-owned copilot thread on the chat's branch and
 * a transitive dependent review round owned by that thread ("thread XOR chat
 * owner").
 *
 * The defect being pinned: classification (new/identical/conflict) precedes the
 * «take from backup» family deletion, and an IDENTICAL entity never arrives —
 * so replacing the chat cascade-deletes its identical traces, its chat-owned
 * thread and the thread's review round, and nothing re-inserts them (lost in
 * silence). Under «keep both» the same rows survive but stay attached only to
 * the ORIGINAL chat instead of following the arriving copy. With traces
 * omitted, the CURRENT install's traces of the replaced chat vanish with no
 * arriving rows to restore them.
 *
 * The contract under test: an identical entity hanging (through a foreign key)
 * on an entity arriving by replacement or by fresh identity is promoted to
 * arrive FOR THE APPLY ONLY — same ids after a replacement, fresh ids with
 * mapped references under «keep both» — and takes its skip verdict like any
 * other arrival; with traces omitted the replaced chats' current traces whose
 * owner rows survive are written back; and every removed dependent row that
 * neither arrived again nor was written back is counted per table. The user is
 * never blocked: a merge is a repair attempt — unresolved dependents are
 * counted, never a refusal.
 *
 * Fixture discipline as in backup-merge-apply.test.ts: two isolated template-
 * backed installs with FIXED shared ids; the backup side's client is CLOSED
 * before the engine runs (the WAL discipline); the engine never mutates either
 * fixture (it works on copies), so the tests are order-independent.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vacuumIntoWithRetry } from "../src/domain/update/update-db-snapshot.js";
import {
	characters,
	chats,
	chatBranches,
	messages,
	promptTraces,
	experienceCopilotThreads,
	experienceCopilotMessages,
	agentReviewRounds,
	createStoreContainer,
	type StoreContainer,
} from "@vibe-tavern/db";
import { applyMergePolicies, type MergeApplyResult, type MergeConflictPolicy } from "../src/domain/backup/backup-merge-apply.js";
import { ROOT_ENTITIES } from "../src/domain/backup/backup-inventory.js";
import { BACKUP_SCHEMA, mergeEntityKeyColumns, readSchemaFacts } from "../src/domain/backup/backup-merge-analysis.js";
import { planDependentRows, restoreReplacedTraces } from "../src/domain/backup/merge-apply-dependents.js";

const NOW = "2026-12-11T00:00:00.000Z";

let rootA = "";
let dbPathA = "";
let dbPathB = "";

/** Shared ids: every entity below exists on BOTH sides unless said otherwise. */
const CHAR = "char-rv8";
const CHAT = "chat-rv8";
const BRANCH = "branch-rv8";
/** Identical message, identical trace. */
const M_SAME = "msg-rv8-same";
const T_SAME = "trace-rv8-same";
/** Differing message, differing trace (same id, different content). */
const M_DIFF = "msg-rv8-diff";
const T_DIFF = "trace-rv8-diff";
/** Current-only message and its trace (absent from the backup). */
const M_LOCAL = "msg-rv8-local";
const T_LOCAL = "trace-rv8-local";
/** Identical chat-owned copilot thread on the chat's branch, its message, and
 *  the transitive dependent review round owned by the thread. */
const THREAD = "thread-rv8";
const THREAD_MSG = "copmsg-rv8";
/** The batch-boundary test's current-only bulk family (its OWN install pair,
 *  seeded there — the shared fixture keeps its small exact counts): more rows
 *  than the dependent plan's id-batch size, ids padded so the lexical order
 *  matches the numeric one. */
const LOCAL_COUNT = 512;
const localMessageId = (n: number): string => `msg-rv8-bulk-${String(n).padStart(4, "0")}`;
const localTraceId = (n: number): string => `trace-rv8-bulk-${String(n).padStart(4, "0")}`;

function seedInstall(db: StoreContainer["db"], side: "A" | "B"): void {
	db.insert(characters)
		.values({ id: CHAR, name: "RV8 Host", description: "same on both sides", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(chats)
		.values({ id: CHAT, characterId: CHAR, personaId: null, activeBranchId: BRANCH, promptPresetId: null, title: side === "A" ? "current title" : "backup title", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(chatBranches)
		.values({ id: BRANCH, chatId: CHAT, parentBranchId: null, label: BRANCH, createdAt: NOW })
		.run();
	db.insert(messages)
		.values({ id: M_SAME, chatId: CHAT, branchId: BRANCH, role: "user", authorType: "user", position: 0, content: "identical body", state: "active", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(messages)
		.values({ id: M_DIFF, chatId: CHAT, branchId: BRANCH, role: "assistant", authorType: "model", position: 1, content: side === "A" ? "current reply" : "backup reply", state: "active", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(promptTraces)
		.values({ id: T_SAME, chatId: CHAT, branchId: BRANCH, messageId: M_SAME, model: "model-same", presetName: "preset", assembledLayersJson: Buffer.from("{}"), tokenAccountingJson: "{}", latencyMs: 5, createdAt: NOW })
		.run();
	db.insert(promptTraces)
		.values({ id: T_DIFF, chatId: CHAT, branchId: BRANCH, messageId: M_DIFF, model: side === "A" ? "model-current" : "model-backup", presetName: "preset", assembledLayersJson: Buffer.from("{}"), tokenAccountingJson: "{}", latencyMs: 5, createdAt: NOW })
		.run();
	// The current-only message and its trace: side A only (absent from the
	// backup — the rows a «take from backup» replacement takes with it that
	// nothing restores).
	if (side === "A") {
		db.insert(messages)
			.values({ id: M_LOCAL, chatId: CHAT, branchId: BRANCH, role: "assistant", authorType: "model", position: 2, content: "current-only reply", state: "active", createdAt: NOW, updatedAt: NOW })
			.run();
		db.insert(promptTraces)
			.values({ id: T_LOCAL, chatId: CHAT, branchId: BRANCH, messageId: M_LOCAL, model: "model-local", presetName: "preset", assembledLayersJson: Buffer.from("{}"), tokenAccountingJson: "{}", latencyMs: 5, createdAt: NOW })
			.run();
	}
	// The identical chat-owned thread: same values both sides, bound to the
	// chat's branch (the branch the «take from backup» replacement deletes).
	db.insert(experienceCopilotThreads)
		.values({ id: THREAD, chatId: CHAT, branchId: BRANCH, agentKind: "experience", title: "RV8 Thread", createdAt: NOW, updatedAt: NOW })
		.run();
	db.insert(experienceCopilotMessages)
		.values({ id: THREAD_MSG, threadId: THREAD, role: "user", content: "thread body", createdAt: NOW })
		.run();
	// The transitive dependent: a review round owned by the thread (the
	// "thread XOR chat owner" check) — identical on both sides.
	db.insert(agentReviewRounds)
		.values({ threadId: THREAD, chatId: null, envelopeJson: '{"round":1}', updatedAt: NOW })
		.run();
}

beforeAll(async () => {
	rootA = await mkdtemp(join(tmpdir(), "vt-merge-dep-a-"));
	const rootB = await mkdtemp(join(tmpdir(), "vt-merge-dep-b-"));
	await mkdir(join(rootA, "data"), { recursive: true });
	await mkdir(join(rootB, "data"), { recursive: true });
	dbPathA = join(rootA, "data", "vibe-tavern.db");
	dbPathB = join(rootB, "data", "vibe-tavern.db");
	const storesA = await createStoreContainer(dbPathA, join(rootA, "data"));
	const storesB = await createStoreContainer(dbPathB, join(rootB, "data"));
	seedInstall(storesA.db, "A");
	seedInstall(storesB.db, "B");
	// The engine ATTACHes the backup file — the fixture's client must close
	// first, so the WAL is checkpointed into the file.
	storesB.db.$client.close();
});

/** Run the engine under one policy over the shared fixture. The file-only
 *  content inputs stay empty — this fixture carries no themes or skills. */
async function runMerge(policy: MergeConflictPolicy, tracesIncluded: boolean, backupDbPath: string = dbPathB): Promise<{ result: MergeApplyResult; merged: Database }> {
	const destination = join(rootA, `.tmp-merged-dep-${policy}-${crypto.randomUUID()}.db`);
	const result = await applyMergePolicies({
		currentDbPath: dbPathA,
		backupDbCopyPath: backupDbPath,
		destinationPath: destination,
		conflictPolicy: policy,
		secretsIncluded: true,
		tracesIncluded,
		assetFileFacts: {},
		fileItemFacts: {},
		fileItemCurrentIds: {},
	});
	const merged = new Database(destination, { readonly: true });
	return { result, merged };
}

/** A scratch COPY of the backup file with the trace family stripped — the
 *  BR-3 checkbox's traces-off snapshot, produced the way the engine sees it. */
async function backupWithoutTraces(): Promise<string> {
	const scratch = join(rootA, `.tmp-backup-dep-notraces-${crypto.randomUUID()}.db`);
	await vacuumIntoWithRetry(dbPathB, scratch);
	const raw = new Database(scratch);
	raw.exec("DELETE FROM prompt_trace_chunk_refs");
	raw.exec("DELETE FROM prompt_traces");
	raw.exec("DELETE FROM prompt_trace_chunks");
	raw.close();
	return scratch;
}

const scalar = (merged: Database, sql: string, ...params: [] | [string] | [string, string]): unknown => {
	const row = merged.query(sql).get(...params) as Record<string, unknown> | null;
	if (row === null) return undefined;
	return row[Object.keys(row)[0] ?? ""];
};

const fkViolations = (merged: Database): unknown[] => merged.query("PRAGMA foreign_key_check").all();

describe("merge engine — dependent rows follow their parent (RV-8)", () => {
	it("take-backup: identical traces, thread and review round are carried along the replaced chat", async () => {
		const { result, merged } = await runMerge("take-backup", true);
		try {
			// The chat was replaced (title took the backup's), its family with it.
			expect(scalar(merged, "SELECT title FROM chats WHERE id = ?", CHAT)).toBe("backup title");
			expect(scalar(merged, "SELECT content FROM messages WHERE id = ?", M_DIFF)).toBe("backup reply");
			// The differing trace arrived (it is a conflict, re-inserted from the
			// backup after the cascade deleted it).
			expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", T_DIFF)).toBe("model-backup");
			// THE DEFECT: the identical trace hangs on the replaced chat's family
			// (branch + message); the cascade deleted it and, being identical, it
			// never arrives. It must be carried along — same id, same content.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE id = ?", T_SAME)).toBe(1);
			expect(scalar(merged, "SELECT chat_id FROM prompt_traces WHERE id = ?", T_SAME)).toBe(CHAT);
			expect(scalar(merged, "SELECT message_id FROM prompt_traces WHERE id = ?", T_SAME)).toBe(M_SAME);
			expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", T_SAME)).toBe("model-same");
			// The identical chat-owned thread hangs on the deleted branch: carried
			// along with its message.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(1);
			expect(scalar(merged, "SELECT branch_id FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(BRANCH);
			expect(scalar(merged, "SELECT content FROM experience_copilot_messages WHERE id = ?", THREAD_MSG)).toBe("thread body");
			// The transitive dependent: the review round owned by the thread.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?", THREAD)).toBe(1);
			// The current-only message and its trace went with the replaced chat
			// and nothing restores them (the backup does not carry them) — they
			// must be COUNTED, never lost in silence.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM messages WHERE id = ?", M_LOCAL)).toBe(0);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE id = ?", T_LOCAL)).toBe(0);
			expect(result.lostDependentRows).toEqual({ prompt_traces: 1 });
			// The carried-along dependents are named per root table.
			expect(result.promotedDependents).toEqual({ prompt_traces: 1, experience_copilot_threads: 1, agent_review_rounds: 1 });
			// Traces included: no write-back ran (the arriving traces are the
			// backup's own).
			expect(result.restoredTraceRows).toEqual({});
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("take-backup with traces omitted: the replaced chat's current traces are written back when their owners survive, counted otherwise", async () => {
		const scratch = await backupWithoutTraces();
		try {
			const { result, merged } = await runMerge("take-backup", false, scratch);
			try {
				// The backup carried no traces: nothing arrived. The current
				// install's traces of the replaced chat were cascade-deleted by
				// the replacement — the ones whose owner rows exist again (the
				// branch and both shared messages were restored under the same
				// ids) must be written back with their CURRENT content.
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE id = ?", T_SAME)).toBe(1);
				expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", T_SAME)).toBe("model-same");
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE id = ?", T_DIFF)).toBe(1);
				expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", T_DIFF)).toBe("model-current");
				expect(result.restoredTraceRows).toEqual({ prompt_traces: 2 });
				// The local message is gone with the replaced chat, so its trace's
				// owner row does not exist in the merged copy: counted, not written.
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE id = ?", T_LOCAL)).toBe(0);
				expect(result.lostDependentRows).toEqual({ prompt_traces: 1 });
				// The thread and its round are content rows (not traces): carried
				// along regardless of the traces checkbox.
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(1);
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?", THREAD)).toBe(1);
				expect(result.promotedDependents).toEqual({ experience_copilot_threads: 1, agent_review_rounds: 1 });
				expect(fkViolations(merged)).toEqual([]);
			} finally {
				merged.close();
			}
		} finally {
			await rm(scratch, { force: true });
		}
	});

	it("take-backup with traces omitted: the removed-dependent capture and count hold across the id-batch boundaries", async () => {
		// Its OWN install pair: the current install carries a bulk current-only
		// family of LOCAL_COUNT messages + traces on the shared chat — past the
		// dependent plan's batch size, so every removal scan runs in several
		// bound-parameter batches and the count must still name every removed
		// row: all LOCAL_COUNT traces whose message the replacement took and
		// nothing restores.
		const rootBulkA = await mkdtemp(join(tmpdir(), "vt-merge-dep-bulk-a-"));
		const rootBulkB = await mkdtemp(join(tmpdir(), "vt-merge-dep-bulk-b-"));
		await mkdir(join(rootBulkA, "data"), { recursive: true });
		await mkdir(join(rootBulkB, "data"), { recursive: true });
		const dbPathBulkA = join(rootBulkA, "data", "vibe-tavern.db");
		const dbPathBulkB = join(rootBulkB, "data", "vibe-tavern.db");
		const storesBulkA = await createStoreContainer(dbPathBulkA, join(rootBulkA, "data"));
		const storesBulkB = await createStoreContainer(dbPathBulkB, join(rootBulkB, "data"));
		seedInstall(storesBulkA.db, "A");
		seedInstall(storesBulkB.db, "B");
		storesBulkA.db
			.insert(messages)
			.values(
				Array.from({ length: LOCAL_COUNT }, (_, n) => ({
					id: localMessageId(n), chatId: CHAT, branchId: BRANCH, role: "assistant" as const, authorType: "model" as const,
					position: 100 + n, content: `bulk reply ${n}`, state: "active" as const, createdAt: NOW, updatedAt: NOW,
				})),
			)
			.run();
		storesBulkA.db
			.insert(promptTraces)
			.values(
				Array.from({ length: LOCAL_COUNT }, (_, n) => ({
					id: localTraceId(n), chatId: CHAT, branchId: BRANCH, messageId: localMessageId(n), model: "model-bulk",
					presetName: "preset", assembledLayersJson: Buffer.from("{}"), tokenAccountingJson: "{}", latencyMs: 5, createdAt: NOW,
				})),
			)
			.run();
		storesBulkB.db.$client.close();
		// The backup side without traces: the traces-omitted keep must write
		// the shared traces back and count the bulk family as lost.
		const scratch = join(rootBulkA, `.tmp-bulk-notraces-${crypto.randomUUID()}.db`);
		await vacuumIntoWithRetry(dbPathBulkB, scratch);
		const raw = new Database(scratch);
		raw.exec("DELETE FROM prompt_trace_chunk_refs");
		raw.exec("DELETE FROM prompt_traces");
		raw.exec("DELETE FROM prompt_trace_chunks");
		raw.close();
		const destination = join(rootBulkA, `.tmp-merged-dep-bulk-${crypto.randomUUID()}.db`);
		try {
			const result = await applyMergePolicies({
				currentDbPath: dbPathBulkA,
				backupDbCopyPath: scratch,
				destinationPath: destination,
				conflictPolicy: "take-backup",
				secretsIncluded: true,
				tracesIncluded: false,
				assetFileFacts: {},
				fileItemFacts: {},
				fileItemCurrentIds: {},
			});
			const merged = new Database(destination, { readonly: true });
			try {
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND id LIKE 'msg-rv8-bulk-%'", CHAT)).toBe(0);
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE id LIKE 'trace-rv8-bulk-%'")).toBe(0);
				// The shared traces' owners survived the replacement: written back.
				expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE id IN (?, ?)", T_SAME, T_DIFF)).toBe(2);
				expect(result.restoredTraceRows).toEqual({ prompt_traces: 2 });
				// The full lost count is exactly the unrestorable rows: the bulk
				// family plus the fixture's own current-only trace, whose message
				// went with the replaced chat as well.
				expect(result.lostDependentRows).toEqual({ prompt_traces: LOCAL_COUNT + 1 });
				expect(fkViolations(merged)).toEqual([]);
			} finally {
				merged.close();
			}
		} finally {
			await rm(scratch, { force: true });
			storesBulkA.db.$client.close();
		}
	});

	it("keep-both: identical dependents follow the arriving copies with fresh ids and mapped references", async () => {
		const { result, merged } = await runMerge("keep-both", true);
		try {
			// The current install is untouched: the original chat keeps everything.
			expect(scalar(merged, "SELECT title FROM chats WHERE id = ?", CHAT)).toBe("current title");
			expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", T_SAME)).toBe("model-same");
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM messages WHERE id = ?", M_LOCAL)).toBe(1);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces WHERE id = ?", T_LOCAL)).toBe(1);
			// The arriving chat copy carries fresh ids for every colliding row.
			const chatNew = scalar(merged, "SELECT id FROM chats WHERE title = 'backup title'") as string;
			expect(chatNew).toBeTruthy();
			expect(chatNew).not.toBe(CHAT);
			const branchNew = scalar(merged, "SELECT id FROM chat_branches WHERE chat_id = ?", chatNew) as string;
			const msgSameNew = scalar(merged, "SELECT id FROM messages WHERE chat_id = ? AND content = 'identical body'", chatNew) as string;
			expect(msgSameNew).not.toBe(M_SAME);
			// THE DEFECT: the identical trace must follow the arriving copy — a
			// fresh trace id whose references were remapped onto the copy.
			const traceSameNew = scalar(merged, "SELECT id FROM prompt_traces WHERE chat_id = ? AND message_id = ?", chatNew, msgSameNew) as string;
			expect(traceSameNew).toBeTruthy();
			expect(traceSameNew).not.toBe(T_SAME);
			expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", traceSameNew)).toBe("model-same");
			expect(scalar(merged, "SELECT branch_id FROM prompt_traces WHERE id = ?", traceSameNew)).toBe(branchNew);
			// The differing trace followed the copy as before (it is a conflict).
			const msgDiffNew = scalar(merged, "SELECT id FROM messages WHERE chat_id = ? AND content = 'backup reply'", chatNew) as string;
			const traceDiffNew = scalar(merged, "SELECT id FROM prompt_traces WHERE chat_id = ? AND message_id = ?", chatNew, msgDiffNew) as string;
			expect(traceDiffNew).toBeTruthy();
			expect(scalar(merged, "SELECT model FROM prompt_traces WHERE id = ?", traceDiffNew)).toBe("model-backup");
			// The identical thread follows the copy too, with its message; the
			// review round follows the thread (transitive), remapped onto it.
			const threadNew = scalar(merged, "SELECT id FROM experience_copilot_threads WHERE chat_id = ?", chatNew) as string;
			expect(threadNew).toBeTruthy();
			expect(threadNew).not.toBe(THREAD);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_messages WHERE thread_id = ?", threadNew)).toBe(1);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?", threadNew)).toBe(1);
			// The original thread and its round stay with the original chat.
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(1);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?", THREAD)).toBe(1);
			// Nothing was removed (keep-both deletes nothing) and nothing needed
			// the traces-omitted write-back.
			expect(result.lostDependentRows).toEqual({});
			expect(result.restoredTraceRows).toEqual({});
			expect(result.promotedDependents).toEqual({ prompt_traces: 1, experience_copilot_threads: 1, agent_review_rounds: 1 });
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("keep-current: nothing arrives, nothing is removed, every dependent stays put", async () => {
		const { result, merged } = await runMerge("keep-current", true);
		try {
			// The current install byte-for-byte: the identical dependents are NOT
			// promoted (nothing arrives under keep-current, so nothing can be
			// lost) and the counts stay empty.
			expect(scalar(merged, "SELECT title FROM chats WHERE id = ?", CHAT)).toBe("current title");
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM prompt_traces")).toBe(3);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(1);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?", THREAD)).toBe(1);
			expect(result.promotedDependents).toEqual({});
			expect(result.lostDependentRows).toEqual({});
			expect(result.restoredTraceRows).toEqual({});
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});
});

// ─── CF-1: the capture stages whole trace rows in a TEMP table ───────────────
// The replaced-traces capture used to hold every removed `prompt_traces` row
// (payloads included) in one process-side array for the merge's whole run;
// it now stages them in a TEMP table on the merge's destination connection
// (the working database in the live apply, a copy in this test) and the
// write-back reads them back in row-id batches. The engine-level tests above
// pin the write-back's BEHAVIOUR; this test pins the staging's SHAPE over a
// raw connection — a temp table named by the plan, one row per removed trace,
// no row array anywhere in the plan object.

describe("merge engine — the removed-rows capture staging (CF-1)", () => {
	it("stages the captured trace rows in a temp table and writes them back from it", async () => {
		const scratch = join(rootA, `.tmp-dep-capture-${crypto.randomUUID()}.db`);
		await vacuumIntoWithRetry(dbPathA, scratch);
		// Since BR-12a the take-backup plan reads the backup side's
		// chat_branches (the keep set is part of predicting the delete) —
		// this raw connection carries the side the engine always ATTACHes:
		// a copy of the same install, whose branches are identical, so
		// nothing is kept and the capture runs exactly as before.
		const backupCopy = join(rootA, `.tmp-dep-capture-backup-${crypto.randomUUID()}.db`);
		await vacuumIntoWithRetry(dbPathA, backupCopy);
		const db = new Database(scratch);
		try {
			db.exec(`ATTACH DATABASE '${backupCopy.replaceAll("'", "''")}' AS ${BACKUP_SCHEMA}`);
			const byTable = new Map(readSchemaFacts(db).map((f) => [f.table, f]));
			const chatsRule = ROOT_ENTITIES.find((r) => r.root === "chats");
			if (chatsRule === undefined) throw new Error("chats root rule missing from the inventory");
			const keyColumns = [...mergeEntityKeyColumns(byTable.get("chats")!)];
			const plan = planDependentRows({
				db,
				byTable,
				policy: "take-backup",
				classifiedRoots: [{
					rule: chatsRule,
					keyColumns,
					classified: [{ classification: "conflict", encodedKey: JSON.stringify([CHAT]) }],
				}],
			});
			// The plan names the temp table and nothing else — the whole rows
			// live in the connection's temp database, never in the process.
			expect(plan.removed.traceCaptureTable).toBe("merge_trace_capture");
			expect(db.query("SELECT name FROM sqlite_temp_master WHERE name = 'merge_trace_capture'").get()).toBeTruthy();
			// All three of the chat's current traces were captured whole, each
			// exactly once (the FK scans match a trace through chat/branch/
			// message and dedupe by row id).
			expect((db.query("SELECT COUNT(*) AS n FROM temp.merge_trace_capture").get() as { n: number }).n).toBe(3);
			expect(plan.removed.rows.get("prompt_traces")?.tuples.length).toBe(3);
			// The merge's write shape: B1 cascade-deletes the traces, then B5
			// writes the captured rows back from the temp table (owner rows here
			// survive under the same ids, so every captured row restores).
			db.exec("DELETE FROM prompt_traces");
			const traceFacts = byTable.get("prompt_traces")!;
			const restored = restoreReplacedTraces(db, plan.removed.traceCaptureTable!, traceFacts, byTable);
			expect(restored).toEqual({ prompt_traces: 3 });
			expect((db.query("SELECT COUNT(*) AS n FROM prompt_traces").get() as { n: number }).n).toBe(3);
			expect((db.query("SELECT model FROM prompt_traces WHERE id = ?").get(T_LOCAL) as { model: string }).model).toBe("model-local");
		} finally {
			try {
				db.exec(`DETACH DATABASE ${BACKUP_SCHEMA}`);
			} catch (detachError) {
				console.warn(`the CF-1 staging test's backup copy could not be detached cleanly (${detachError instanceof Error ? detachError.message : String(detachError)})`);
			}
			db.close();
			await rm(scratch, { force: true });
			await rm(backupCopy, { force: true });
		}
	});
});

// ─── CF-1: the promotion fixpoint stays linear at scale ──────────────────────
// The fixpoint once re-scanned every identical candidate on every pass with
// per-item Array.includes membership — quadratic in the candidate count. The
// work-list rewrite makes the cost linear in the candidates (each checked
// once, re-checked only on trigger growth), and this test pins that at scale:
// the plan's wall time over 3× the candidates must stay within 3× plus noise
// headroom (a reintroduced per-pass full rescan grows the curve faster than
// the headroom at these sizes). Timing, not a sleep — the assertion bounds
// the growth of real work.

describe("merge engine — the promotion fixpoint's scaling (CF-1)", () => {
	const CONFLICT_CHAT = "chat-cf1-scale";
	const TRACES_TOTAL = 6000;
	const SMALL_COUNT = 2000;
	const traceId = (n: number): string => `trace-cf1-${String(n).padStart(5, "0")}`;

	it("times the plan over 2000 and 6000 identical candidates and bounds the growth", async () => {
		const rootCurrent = await mkdtemp(join(tmpdir(), "vt-merge-dep-scale-a-"));
		const rootBackup = await mkdtemp(join(tmpdir(), "vt-merge-dep-scale-b-"));
		await mkdir(join(rootCurrent, "data"), { recursive: true });
		await mkdir(join(rootBackup, "data"), { recursive: true });
		const dbPathCurrent = join(rootCurrent, "data", "vibe-tavern.db");
		const dbPathBackup = join(rootBackup, "data", "vibe-tavern.db");
		const storesCurrent = await createStoreContainer(dbPathCurrent, join(rootCurrent, "data"));
		const storesBackup = await createStoreContainer(dbPathBackup, join(rootBackup, "data"));
		try {
			// The backup side carries the whole shape: the arriving conflict
			// chat's family (its ids seed the trigger sets) and TRACES_TOTAL
			// identical traces hanging on it — every one promotes in the first
			// pass, each promotion extending the triggers.
			storesBackup.db.insert(characters)
				.values({ id: "char-cf1-scale", name: "Scale Host", description: "scale", createdAt: NOW, updatedAt: NOW })
				.run();
			storesBackup.db.insert(chats)
				.values({ id: CONFLICT_CHAT, characterId: "char-cf1-scale", personaId: null, activeBranchId: "branch-cf1-scale", promptPresetId: null, title: "scale chat", createdAt: NOW, updatedAt: NOW })
				.run();
			storesBackup.db.insert(chatBranches)
				.values({ id: "branch-cf1-scale", chatId: CONFLICT_CHAT, parentBranchId: null, label: "branch-cf1-scale", createdAt: NOW })
				.run();
			storesBackup.db.insert(messages)
				.values({ id: "msg-cf1-scale", chatId: CONFLICT_CHAT, branchId: "branch-cf1-scale", role: "user", authorType: "user", position: 0, content: "scale body", state: "active", createdAt: NOW, updatedAt: NOW })
				.run();
			const traceValues = Array.from({ length: TRACES_TOTAL }, (_, n) => ({
				id: traceId(n), chatId: CONFLICT_CHAT, branchId: "branch-cf1-scale", messageId: "msg-cf1-scale",
				model: "model-scale", presetName: "preset", assembledLayersJson: Buffer.from("{}"), tokenAccountingJson: "{}", latencyMs: 1, createdAt: NOW,
			}));
			for (let index = 0; index < traceValues.length; index += 500) {
				storesBackup.db.insert(promptTraces).values(traceValues.slice(index, index + 500)).run();
			}
			storesCurrent.db.$client.close();
			storesBackup.db.$client.close();
			const db = new Database(dbPathCurrent);
			try {
				db.exec(`ATTACH DATABASE '${dbPathBackup.replaceAll("'", "''")}' AS ${BACKUP_SCHEMA}`);
				const byTable = new Map(readSchemaFacts(db).map((f) => [f.table, f]));
				const chatsRule = ROOT_ENTITIES.find((r) => r.root === "chats");
				const tracesRule = ROOT_ENTITIES.find((r) => r.root === "prompt_traces");
				if (chatsRule === undefined || tracesRule === undefined) throw new Error("root rules missing from the inventory");
				const timePlan = (traceCount: number): number => {
					const classified = [];
					for (let n = 0; n < traceCount; n += 1) classified.push({ classification: "identical" as const, encodedKey: JSON.stringify([traceId(n)]) });
					const started = performance.now();
					const plan = planDependentRows({
						db,
						byTable,
						policy: "keep-both",
						classifiedRoots: [
							{ rule: chatsRule, keyColumns: [...mergeEntityKeyColumns(byTable.get("chats")!)], classified: [{ classification: "conflict", encodedKey: JSON.stringify([CONFLICT_CHAT]) }] },
							{ rule: tracesRule, keyColumns: [...mergeEntityKeyColumns(byTable.get("prompt_traces")!)], classified },
						],
					});
					const elapsed = performance.now() - started;
					// Correctness at scale: every identical candidate promoted.
					expect(plan.promotedByRoot.get("prompt_traces")?.length).toBe(traceCount);
					return elapsed;
				};
				// Min of two runs per size — the noise floor of the owner's
				// machine, not one lucky sample, decides the ratio.
				const small = Math.min(timePlan(SMALL_COUNT), timePlan(SMALL_COUNT));
				const large = Math.min(timePlan(TRACES_TOTAL), timePlan(TRACES_TOTAL));
				expect(large / small).toBeLessThan(6);
				db.exec(`DETACH DATABASE ${BACKUP_SCHEMA}`);
			} finally {
				db.close();
			}
		} finally {
			storesCurrent.db.$client.close();
			storesBackup.db.$client.close();
		}
	});
});
