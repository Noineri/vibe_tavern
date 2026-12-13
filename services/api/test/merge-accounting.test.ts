/**
 * RV-11 — the merge's ONE accounting, end to end (DATA_BACKUP_RESTORE_PLAN
 * wave 9 item 11): what the engine's result counted, what the staging's log
 * line said, what the marker carried to the restart, and what the recorded
 * outcome answers to the status route are THE SAME NUMBERS, and each number
 * is true to the rows of the merged copy.
 *
 * ONE fixture pair per conflict policy, each pinned through the whole chain:
 * - the engine run directly, every count verified against SQL over ITS
 *   merged copy (applied per policy branch, entity/row/JSON skips, the
 *   dependent accounting at zero);
 * - the real stager over the same pair: the log line's numbers equal the
 *   result's, the marker carries the same accounting, and the staging
 *   answer echoes it;
 * - the real start-up hook over the staged marker: the applied outcome's
 *   record carries the same accounting — the status route reads exactly
 *   this record.
 *
 * The overwritten-root case (the supervisor's live check S-5 of 2026-12-13,
 * the review's area-D evidence): under «take from backup» the overwritten
 * root row's insert is refused by its own identity ON PURPOSE — the row
 * arrived by its update — so no skipped row is reported where nothing was
 * lost (`skipped rows (none)` on the log line, `{}` on the record).
 *
 * The drift record: a write that overtakes the merge's copy re-runs the
 * merge (RV-6) and the carried record names WHY the result may differ from
 * the confirmed preview (`previewDrift` — stable reason codes), through the
 * marker onto the applied outcome — never a silent stale-preview apply.
 *
 * The gate: a marker whose accounting does not parse is corrupt, never
 * removed (the sibling policy of every other merge field) — since RV-3b the
 * refused marker is set aside by a rename when the disk proves no swap
 * began; markers written before the field existed pass untouched (every
 * pre-RV-11 fixture in the pending-restore suites pins that side).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	agentReviewRounds,
	agentThreadContextEvents,
	characters as charactersTable,
	characterVersions,
	chatBranches,
	chats as chatsTable,
	createStoreContainer,
	experienceCopilotMessages,
	experienceCopilotThreads,
	messages as messagesTable,
	type StoreContainer,
} from "@vibe-tavern/db";
import { SNAPSHOT_ARCHIVE_NAME, createVtBackup } from "../src/domain/backup/backup-service.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "../src/domain/backup/upload-staging.js";
import { pendingRestoreMarkerPath, writeMarker } from "../src/domain/backup/restore-service.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { readLiveDbStamp, type LiveDbStamp } from "../src/domain/backup/live-db-stamp.js";
import { stageMergeRestore } from "../src/domain/backup/merge-restore-staging.js";
import { applyMergePolicies, type MergeApplyResult, type MergeConflictPolicy } from "../src/domain/backup/backup-merge-apply.js";
import type { MergeAccounting } from "../src/domain/backup/merge-accounting.js";
import { applyPendingRestore, pendingRestoreResultPath, type PendingRestoreOutcome, type PendingRestoreResult } from "../src/server/pending-restore.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";

const VT_VERSION = "1.5.2-test";
const SLOW_TEST_TIMEOUT_MS = 30_000;
const NOW = "2026-12-13T00:00:00.000Z";

/** Shared-id pair: diverged on both sides — a conflict under every policy. */
const CHAR = "char-acc-shared";
const VER = "ver-acc-shared";
const CHAT = "chat-acc-shared";
const BRANCH = "branch-acc-main";
/** Backup-only entities: new under every policy. */
const CHAR_NEW = "char-acc-new";
const CHAT_NEW = "chat-acc-new";
const BRANCH_NEW = "branch-acc-new";
const MSG_NEW = "msg-acc-new";
/** The skip scenario: a copilot thread bound to a backup-only branch of the
 *  shared chat (plus its message, its context event, and the review round
 *  bound to the thread). Under keep-current the shared chat never arrives,
 *  so the branch never exists in the merged copy and the thread family —
 *  with its dependent round — must skip, counted. */
const BRANCH_B = "branch-acc-extra";
const THREAD = "thread-acc-1";
const COPMSG = "copmsg-acc-1";
const CTX = "ctx-acc-1";
/** The deliberately unparseable document: carried exactly as it came,
 *  counted per `<table>.<column>` (BR-8b's no-silent-skip rule). */
const BROKEN_JSON = '{"enabled":';

interface Install {
	readonly root: string;
	readonly dataDir: string;
	readonly dbPath: string;
	stores: StoreContainer;
}

/** `sqlite.close()` does not synchronously release the OS handle on Windows
 *  (the pending-restore tests' measured discipline) — a hook run shortly
 *  after a close races an arbitrary GC clock. A synchronous full GC is the
 *  deterministic release. */
function releaseClosedDbHandles(): void {
	Bun.gc(true);
}

async function makeInstall(prefix: string): Promise<Install> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const dataDir = join(root, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	const stores = await createStoreContainer(dbPath, dataDir);
	return { root, dataDir, dbPath, stores };
}

/** Seed the accounting fixture: the shared pair (diverged), the backup-only
 *  character and chat (the chat carries the broken JSON document), and the
 *  thread family bound to a backup-only branch of the shared chat. */
async function seedAccountingPair(target: Install, source: Install): Promise<void> {
	const t = target.stores.db;
	t.insert(charactersTable)
		.values({ id: CHAR, name: "Shared Hero", description: "target description", createdAt: NOW, updatedAt: NOW })
		.run();
	t.insert(characterVersions)
		.values({ id: VER, characterId: CHAR, title: "target version", isActive: true, createdAt: NOW })
		.run();
	t.insert(chatsTable)
		.values({ id: CHAT, characterId: CHAR, personaId: null, activeBranchId: BRANCH, promptPresetId: null, title: "target chat title", createdAt: NOW, updatedAt: NOW })
		.run();
	t.insert(chatBranches)
		.values({ id: BRANCH, chatId: CHAT, parentBranchId: null, label: BRANCH, createdAt: NOW })
		.run();

	const s = source.stores.db;
	s.insert(charactersTable)
		.values({ id: CHAR, name: "Shared Hero", description: "backup description", createdAt: NOW, updatedAt: NOW })
		.run();
	s.insert(characterVersions)
		.values({ id: VER, characterId: CHAR, title: "backup version", isActive: true, createdAt: NOW })
		.run();
	s.insert(charactersTable)
		.values({ id: CHAR_NEW, name: "Backup Only", description: "backup-only description", createdAt: NOW, updatedAt: NOW })
		.run();
	s.insert(chatsTable)
		.values({ id: CHAT, characterId: CHAR, personaId: null, activeBranchId: BRANCH, promptPresetId: null, title: "backup chat title", createdAt: NOW, updatedAt: NOW })
		.run();
	s.insert(chatBranches)
		.values({ id: BRANCH, chatId: CHAT, parentBranchId: null, label: BRANCH, createdAt: NOW })
		.run();
	s.insert(chatsTable)
		.values({ id: CHAT_NEW, characterId: CHAR_NEW, personaId: null, activeBranchId: BRANCH_NEW, promptPresetId: null, title: "backup-only chat", createdAt: NOW, updatedAt: NOW })
		.run();
	s.insert(chatBranches)
		.values({ id: BRANCH_NEW, chatId: CHAT_NEW, parentBranchId: null, label: BRANCH_NEW, createdAt: NOW })
		.run();
	s.insert(messagesTable)
		.values({ id: MSG_NEW, chatId: CHAT_NEW, branchId: BRANCH_NEW, role: "user", authorType: "user", position: 0, content: "backup-only body", state: "active", createdAt: NOW, updatedAt: NOW })
		.run();
	s.insert(chatBranches)
		.values({ id: BRANCH_B, chatId: CHAT, parentBranchId: null, label: BRANCH_B, createdAt: NOW })
		.run();
	s.insert(experienceCopilotThreads)
		.values({ id: THREAD, chatId: CHAT, branchId: BRANCH_B, agentKind: "experience", title: "Accounting Thread", createdAt: NOW, updatedAt: NOW })
		.run();
	s.insert(experienceCopilotMessages)
		.values({ id: COPMSG, threadId: THREAD, role: "user", content: "thread body", createdAt: NOW })
		.run();
	s.insert(agentThreadContextEvents)
		.values({ id: CTX, threadId: THREAD, kind: "rp-sync", createdAt: NOW })
		.run();
	s.insert(agentReviewRounds)
		.values({ threadId: THREAD, envelopeJson: "{}", updatedAt: NOW })
		.run();
	// The broken document rides the arriving backup-only chat, written raw so
	// the test pins the exact stored bytes (the JSON tests' discipline).
	source.stores.db.$client.query("UPDATE chats SET auto_summary_config_json = ? WHERE id = ?").run(BROKEN_JSON, CHAT_NEW);

	// The engine ATTACHes the backup file — the fixture's client must close
	// first, so the WAL is checkpointed into the file (the merge tests'
	// discipline). The archive creator reads the same closed file.
	source.stores.db.$client.close();
	releaseClosedDbHandles();
}

/** The engine run itself, over the pair's files — the same inputs the stager
 *  hands the engine (no secrets, no traces: the created archive's flags),
 *  so the counts are deterministic twins of the staging's merge. */
async function runEngineDirect(target: Install, source: Install, policy: MergeConflictPolicy): Promise<{ result: MergeApplyResult; merged: Database; destination: string }> {
	const destination = join(target.root, `.tmp-acc-merged-${crypto.randomUUID()}.db`);
	const result = await applyMergePolicies({
		currentDbPath: target.dbPath,
		backupDbCopyPath: source.dbPath,
		destinationPath: destination,
		conflictPolicy: policy,
		secretsIncluded: false,
		tracesIncluded: false,
		assetFileFacts: {},
		fileItemFacts: {},
		fileItemCurrentIds: {},
	});
	const merged = new Database(destination, { readonly: true });
	return { result, merged, destination };
}

/** One SQL scalar over the merged copy. */
const scalar = (merged: Database, sql: string, ...params: [] | [string] | [string, string]): unknown => {
	const row = merged.query(sql).get(...params) as Record<string, unknown> | null;
	if (row === null) return undefined;
	return row[Object.keys(row)[0] ?? ""];
};

const fkViolations = (merged: Database): unknown[] => merged.query("PRAGMA foreign_key_check").all();

/** The log line's rendering of a count record — the test-side mirror of the
 *  `none` / `table=count` format the stager prints (pinning the format is
 *  part of the pin: the log is the operator's visible story). */
const fmtCounts = (counts: Readonly<Record<string, number>>): string => {
	const entries = Object.entries(counts).filter(([, count]) => count > 0);
	return entries.length === 0 ? "none" : entries.map(([table, count]) => `${table}=${count}`).join(", ");
};

/** The log line's counts segment, as the RESULT's numbers must render. */
const expectedCountsLine = (result: MergeApplyResult): string =>
	[
		`inserted ${result.applied.inserted}`,
		`overwritten ${result.applied.overwritten}`,
		`kept both ${result.applied.keptBoth}`,
		`skipped entities (${fmtCounts(result.skippedEntities)})`,
		`skipped rows (${fmtCounts(result.skippedRows)})`,
		`skipped json documents (${fmtCounts(result.skippedJsonDocuments)})`,
		`promoted dependents (${fmtCounts(result.promotedDependents)})`,
		`restored traces (${fmtCounts(result.restoredTraceRows)})`,
		`lost dependent rows (${fmtCounts(result.lostDependentRows)})`,
		`file items 0 (inserted 0, overwritten 0, kept both 0)`,
		`missing file refs 0`,
	].join(", ");

/** The carried accounting matches the engine's result, field by field —
 *  the chain's core pin (marker, answer and record against the result). */
function expectAccountingMatchesResult(accounting: MergeAccounting | undefined, result: MergeApplyResult, policy: MergeConflictPolicy): void {
	expect(accounting).toBeDefined();
	expect(accounting?.conflictPolicy).toBe(policy);
	expect(accounting?.applied).toEqual(result.applied);
	expect(accounting?.skippedEntities).toEqual(result.skippedEntities);
	expect(accounting?.skippedRows).toEqual(result.skippedRows);
	expect(accounting?.skippedJsonDocuments).toEqual(result.skippedJsonDocuments);
	expect(accounting?.promotedDependents).toEqual(result.promotedDependents);
	expect(accounting?.restoredTraceRows).toEqual(result.restoredTraceRows);
	expect(accounting?.lostDependentRows).toEqual(result.lostDependentRows);
	expect(accounting?.missingFileItems).toEqual(result.missingFileItems);
	expect(accounting?.fileItems).toEqual({ inserted: 0, overwritten: 0, keptBoth: 0, total: 0 });
}

/** The whole chain on ONE fixture pair, under ONE policy: engine counts vs
 *  SQL, log line vs result, marker + answer vs result, recorded outcome vs
 *  marker. Returns the staged facts for policy-specific extras. */
async function runAccountingChain(policy: MergeConflictPolicy, prefix: string): Promise<{
	result: MergeApplyResult;
	target: Install;
	staged: { answer: Awaited<ReturnType<typeof stageMergeRestore>>; marker: Record<string, unknown> };
	logLine: string;
	record: PendingRestoreResult;
}> {
	const target = await makeInstall(`vt-acc-target-${prefix}-`);
	const source = await makeInstall(`vt-acc-source-${prefix}-`);
	await seedAccountingPair(target, source);

	// ── Engine leg: every count equals the rows counted by SQL.
	const { result, merged, destination } = await runEngineDirect(target, source, policy);
	try {
		// Arriving backup-only entities: one character, one chat — inserted
		// under every policy.
		expect(scalar(merged, "SELECT COUNT(*) AS n FROM characters WHERE description = 'backup-only description'")).toBe(1);
		expect(scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE title = 'backup-only chat'")).toBe(1);
		// The broken document arrived byte-for-byte — the count names the
		// exact site, one document.
		expect(scalar(merged, "SELECT auto_summary_config_json FROM chats WHERE title = 'backup-only chat'")).toBe(BROKEN_JSON);
		expect(result.skippedJsonDocuments).toEqual({ "chats.auto_summary_config_json": 1 });
		expect(result.missingFileItems).toEqual([]);
		expect(result.promotedDependents).toEqual({});
		expect(result.restoredTraceRows).toEqual({});
		expect(result.lostDependentRows).toEqual({});
		expect(fkViolations(merged)).toEqual([]);

		if (policy === "keep-current") {
			// The shared pair kept the target's content; the thread family and
			// its round skipped whole, counted per root — each a real absence
			// in the merged copy.
			expect(scalar(merged, "SELECT description FROM characters WHERE id = ?", CHAR)).toBe("target description");
			expect(scalar(merged, "SELECT title FROM chats WHERE id = ?", CHAT)).toBe("target chat title");
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(0);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?", THREAD)).toBe(0);
			expect(result.applied).toEqual({ inserted: 2, overwritten: 0, keptBoth: 0 });
			expect(result.skippedEntities).toEqual({ experience_copilot_threads: 1, agent_review_rounds: 1 });
			expect(result.skippedRows).toEqual({});
		} else if (policy === "take-backup") {
			// The shared pair took the backup's content — the root rows by
			// UPDATE, so their insert refusals are NOT skips (S-5): nothing
			// was lost, no skipped row is reported.
			expect(scalar(merged, "SELECT description FROM characters WHERE id = ?", CHAR)).toBe("backup description");
			expect(scalar(merged, "SELECT title FROM chats WHERE id = ?", CHAT)).toBe("backup chat title");
			// The overwritten count equals the SQL count of root rows now
			// carrying the backup's content at the shared ids.
			const overwrittenBySql =
				((scalar(merged, "SELECT COUNT(*) AS n FROM characters WHERE id = ? AND description = 'backup description'", CHAR) as number) || 0) +
				((scalar(merged, "SELECT COUNT(*) AS n FROM chats WHERE id = ? AND title = 'backup chat title'", CHAT) as number) || 0);
			expect(overwrittenBySql).toBe(2);
			// Four roots arrive (the backup-only pair plus the thread family's
			// two roots), two overwrite.
			expect(result.applied).toEqual({ inserted: 4, overwritten: 2, keptBoth: 0 });
			// The overwritten roots' insert refusals are expected — no skip
			// reported where nothing was lost (the fix's own pin).
			expect(result.skippedRows).toEqual({});
			expect(result.skippedEntities).toEqual({});
			// The thread family and its round arrived (the branch they hang on
			// arrived with the replaced chat).
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(1);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?", THREAD)).toBe(1);
		} else {
			// Keep both: the shared pair coexists — current content under the
			// shared ids, backup content under fresh ids.
			expect(scalar(merged, "SELECT description FROM characters WHERE id = ?", CHAR)).toBe("target description");
			expect(scalar(merged, "SELECT title FROM chats WHERE id = ?", CHAT)).toBe("target chat title");
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM characters WHERE description = 'backup description'")).toBe(1);
			const freshChatId = scalar(merged, "SELECT id FROM chats WHERE title = 'backup chat title' AND id != ?", CHAT) as string;
			expect(freshChatId).toBeTruthy();
			// Four roots arrive (the backup-only pair plus the thread family's
			// two roots), two re-id.
			expect(result.applied).toEqual({ inserted: 4, overwritten: 0, keptBoth: 2 });
			expect(result.skippedEntities).toEqual({});
			expect(result.skippedRows).toEqual({});
			// The arriving thread followed the fresh chat id (its references
			// rewritten through the id map).
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(1);
			expect(scalar(merged, "SELECT chat_id FROM experience_copilot_threads WHERE id = ?", THREAD)).toBe(freshChatId);
			expect(scalar(merged, "SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?", THREAD)).toBe(1);
		}
	} finally {
		merged.close();
		await rm(destination, { force: true });
	}

	// ── Staging leg: the real stager over the same pair. The log line's
	// numbers equal the result's; the marker and the answer carry the same
	// accounting.
	const logs: string[] = [];
	const uploadId = randomUUID();
	const uploadDir = join(backupStagingRoot(target.dataDir), uploadId);
	await mkdir(uploadDir, { recursive: true });
	const created = await createVtBackup({ dataDir: source.dataDir, dbPath: source.dbPath, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
	await writeFile(join(uploadDir, STAGED_ARCHIVE_NAME), new Uint8Array(await new Response(created.archive).arrayBuffer()));
	const readJournal = async (): Promise<RunningMigrationJournal> => {
		const rows = target.stores.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
		return { lastCreatedAt: Number(rows.at(-1)?.created_at ?? 0), appliedMigrationCount: rows.length };
	};
	const stagedAnswer = await stageMergeRestore({
		uploadId,
		dataDir: target.dataDir,
		dbPath: target.dbPath,
		conflictPolicy: policy,
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: readJournal,
		resolveCharacterDirectory: (characterId) => target.stores.characterDirectory.resolve(characterId),
		listCharacterDirectories: async () => target.stores.content.listSubdirs("characters"),
		log: (message) => {
			logs.push(message);
			console.log(message);
		},
	});
	const marker = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf8")) as Record<string, unknown>;
	const logLine = logs.find((m) => m.includes("merge-restore staged")) ?? "";
	// The log line's numbers are the result's numbers — one rendering.
	expect(logLine.includes(`; ${expectedCountsLine(result)}`)).toBe(true);
	// The marker carries the same accounting; the answer echoes it.
	expectAccountingMatchesResult(marker["mergeAccounting"] as MergeAccounting | undefined, result, policy);
	expectAccountingMatchesResult(stagedAnswer.mergeAccounting, result, policy);
	expect(marker["mergeAccounting"]).toEqual(stagedAnswer.mergeAccounting);

	// ── Hook leg: the swap applies, and the applied outcome's record —
	// exactly what the status route answers — carries the same accounting.
	target.stores.db.$client.close();
	releaseClosedDbHandles();
	let outcome: PendingRestoreOutcome;
	try {
		outcome = await applyPendingRestore({
			dataDir: target.dataDir,
			dbPath: target.dbPath,
			log: () => undefined,
		});
	} finally {
		target.stores = await createStoreContainer(target.dbPath, target.dataDir);
	}
	expect(outcome.status).toBe("applied");
	if (outcome.status !== "applied") throw new Error("unexpected outcome");
	expect(outcome.appliedCount).toBe(1); // the merged database alone: no staged media folders on this fixture
	const record = JSON.parse(await readFile(pendingRestoreResultPath(target.dataDir), "utf8")) as PendingRestoreResult;
	expectAccountingMatchesResult(record.mergeAccounting, result, policy);
	expect(record.mergeAccounting).toEqual(marker["mergeAccounting"] as MergeAccounting | undefined);
	return { result, target, staged: { answer: stagedAnswer, marker }, logLine, record };
}

// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace, so every test starts from idle and ends clean.
beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("merge accounting — one chain per policy (RV-11)", () => {
	it("keep-current: engine counts, log line, marker and post-restart record are one accounting", async () => {
		const { result } = await runAccountingChain("keep-current", "kc");
		expect(result.skippedEntities).toEqual({ experience_copilot_threads: 1, agent_review_rounds: 1 });
	}, SLOW_TEST_TIMEOUT_MS);

	it("take-backup: the overwritten root reports no skipped row, and the chain carries one accounting", async () => {
		const { result, logLine } = await runAccountingChain("take-backup", "tb");
		// S-5: the overwritten roots' expected insert refusals are not skips.
		expect(result.skippedRows).toEqual({});
		expect(logLine.includes("skipped rows (none)")).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("keep-both: re-ids, the arriving thread family, and one accounting through the restart", async () => {
		const { result } = await runAccountingChain("keep-both", "kb");
		expect(result.applied).toEqual({ inserted: 4, overwritten: 0, keptBoth: 2 });
	}, SLOW_TEST_TIMEOUT_MS);

	it("every skip count names its why on the log line, JSON skips included", async () => {
		const { logLine } = await runAccountingChain("keep-current", "labels");
		// Each group is named — the why of each count — and the JSON group
		// names the exact `<table>.<column>` site.
		expect(logLine.includes("skipped entities (experience_copilot_threads=1, agent_review_rounds=1)")).toBe(true);
		expect(logLine.includes("skipped rows (none)")).toBe(true);
		expect(logLine.includes("skipped json documents (chats.auto_summary_config_json=1)")).toBe(true);
		expect(logLine.includes("promoted dependents (none)")).toBe(true);
		expect(logLine.includes("restored traces (none)")).toBe(true);
		expect(logLine.includes("lost dependent rows (none)")).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("merge accounting — a changed result is on the record with the reason (RV-11)", () => {
	it("a write overtaking the first copy records library_changed_during_staging through the restart", async () => {
		const target = await makeInstall("vt-acc-drift-a-");
		const source = await makeInstall("vt-acc-drift-a-src-");
		await seedAccountingPair(target, source);
		let reads = 0;
		const seam = async (dbPath: string): Promise<LiveDbStamp> => {
			const stamp = await readLiveDbStamp(dbPath);
			reads += 1;
			if (reads === 1) {
				// A real application write (the generation-finished shape) lands
				// after the baseline reading — the copy the first merge took is
				// overtaken, the retake re-runs the merge from a fresh copy.
				await target.stores.messages.addMessage({
					chatId: CHAT,
					branchId: BRANCH,
					role: "assistant",
					authorType: "character",
					content: "the generation finished during the accounting staging",
				});
			}
			return stamp;
		};
		const uploadId = randomUUID();
		const uploadDir = join(backupStagingRoot(target.dataDir), uploadId);
		await mkdir(uploadDir, { recursive: true });
		const created = await createVtBackup({ dataDir: source.dataDir, dbPath: source.dbPath, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
		await writeFile(join(uploadDir, STAGED_ARCHIVE_NAME), new Uint8Array(await new Response(created.archive).arrayBuffer()));
		const readJournal = async (): Promise<RunningMigrationJournal> => {
			const rows = target.stores.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
			return { lastCreatedAt: Number(rows.at(-1)?.created_at ?? 0), appliedMigrationCount: rows.length };
		};
		await stageMergeRestore({
			uploadId,
			dataDir: target.dataDir,
			dbPath: target.dbPath,
			conflictPolicy: "keep-current",
			vtVersion: VT_VERSION,
			readRunningMigrationJournal: readJournal,
			resolveCharacterDirectory: (characterId) => target.stores.characterDirectory.resolve(characterId),
			listCharacterDirectories: async () => target.stores.content.listSubdirs("characters"),
			readLiveDbStamp: seam,
			log: () => {},
		});
		expect(reads).toBe(3);
		const marker = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf8")) as Record<string, unknown>;
		const accounting = marker["mergeAccounting"] as MergeAccounting | undefined;
		expect(accounting).toBeDefined();
		// The merge re-ran from a fresh copy: the record names WHY the result
		// may differ from the confirmed preview — never a silent apply.
		expect(accounting?.previewDrift).toEqual(["library_changed_during_staging"]);
		expect(marker["libraryChangedAfterCopy"]).toBeUndefined();

		// The applied outcome carries the same drift reasons to the status.
		target.stores.db.$client.close();
		releaseClosedDbHandles();
		let outcome: PendingRestoreOutcome;
		try {
			outcome = await applyPendingRestore({ dataDir: target.dataDir, dbPath: target.dbPath, log: () => undefined });
		} finally {
			target.stores = await createStoreContainer(target.dbPath, target.dataDir);
		}
		expect(outcome.status).toBe("applied");
		const record = JSON.parse(await readFile(pendingRestoreResultPath(target.dataDir), "utf8")) as PendingRestoreResult;
		expect(record.mergeAccounting).toEqual(accounting);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a write landing even after the retake records both drift reasons through the restart", async () => {
		const target = await makeInstall("vt-acc-drift-b-");
		const source = await makeInstall("vt-acc-drift-b-src-");
		await seedAccountingPair(target, source);
		let reads = 0;
		const seam = async (dbPath: string): Promise<LiveDbStamp> => {
			const stamp = await readLiveDbStamp(dbPath);
			reads += 1;
			if (reads === 1 || reads === 2) {
				await target.stores.messages.addMessage({
					chatId: CHAT,
					branchId: BRANCH,
					role: "assistant",
					authorType: "character",
					content: `written after reading ${reads}`,
				});
			}
			return stamp;
		};
		const uploadId = randomUUID();
		const uploadDir = join(backupStagingRoot(target.dataDir), uploadId);
		await mkdir(uploadDir, { recursive: true });
		const created = await createVtBackup({ dataDir: source.dataDir, dbPath: source.dbPath, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
		await writeFile(join(uploadDir, STAGED_ARCHIVE_NAME), new Uint8Array(await new Response(created.archive).arrayBuffer()));
		const readJournal = async (): Promise<RunningMigrationJournal> => {
			const rows = target.stores.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
			return { lastCreatedAt: Number(rows.at(-1)?.created_at ?? 0), appliedMigrationCount: rows.length };
		};
		await stageMergeRestore({
			uploadId,
			dataDir: target.dataDir,
			dbPath: target.dbPath,
			conflictPolicy: "keep-current",
			vtVersion: VT_VERSION,
			readRunningMigrationJournal: readJournal,
			resolveCharacterDirectory: (characterId) => target.stores.characterDirectory.resolve(characterId),
			listCharacterDirectories: async () => target.stores.content.listSubdirs("characters"),
			readLiveDbStamp: seam,
			log: () => {},
		});
		expect(reads).toBe(3);
		const marker = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf8")) as Record<string, unknown>;
		const accounting = marker["mergeAccounting"] as MergeAccounting | undefined;
		expect(accounting?.previewDrift).toEqual(["library_changed_during_staging", "library_changed_after_copy"]);
		expect(marker["libraryChangedAfterCopy"]).toBe(true);

		target.stores.db.$client.close();
		releaseClosedDbHandles();
		let outcome: PendingRestoreOutcome;
		try {
			outcome = await applyPendingRestore({ dataDir: target.dataDir, dbPath: target.dbPath, log: () => undefined });
		} finally {
			target.stores = await createStoreContainer(target.dbPath, target.dataDir);
		}
		expect(outcome.status).toBe("applied");
		const record = JSON.parse(await readFile(pendingRestoreResultPath(target.dataDir), "utf8")) as PendingRestoreResult;
		expect(record.mergeAccounting).toEqual(accounting);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("merge accounting — the gate reads the record as data (RV-11)", () => {
	it("a merge marker whose accounting does not parse is corrupt and set aside, never removed (RV-3b)", async () => {
		// A shape no stager of this build writes — the sibling policy of every
		// other merge field: refuse as corrupt, set the file aside (the disk
		// proves no swap began), never delete it.
		const target = await makeInstall("vt-acc-gate-");
		await mkdir(join(target.dataDir, "backups"), { recursive: true });
		await writeMarker(target.dataDir, join(target.dataDir, "backups"), {
			markerVersion: 1,
			mode: "merge",
			kind: "full",
			conflictPolicy: "keep-current",
			uploadId: "fixture",
			extractionDir: "backups/staging/fixture/extracted",
			rootPrefix: "",
			restorePoint: null,
			origin: "recovery",
			// The junk accounting: a count that is not a non-negative integer.
			mergeAccounting: {
				conflictPolicy: "keep-current",
				applied: { inserted: -3, overwritten: 0, keptBoth: 0 },
				skippedEntities: {},
				skippedRows: {},
				skippedJsonDocuments: {},
				promotedDependents: {},
				restoredTraceRows: {},
				lostDependentRows: {},
				missingFileItems: [],
				fileItems: { inserted: 0, overwritten: 0, keptBoth: 0, total: 0 },
			},
			nonce: "fixture-nonce",
			stagedAt: NOW,
			staged: [SNAPSHOT_ARCHIVE_NAME],
		});
		const outcome = await applyPendingRestore({
			dataDir: target.dataDir,
			dbPath: target.dbPath,
			log: () => undefined,
		});
		expect(outcome.status).toBe("failed");
		if (outcome.status === "no-marker") throw new Error("unexpected no-marker outcome");
		expect(outcome.reason).toBe("corrupt_marker");
		// A marker this build does not understand is never removed — the
		// damaged file is renamed aside (RV-3b: no swap material stands on
		// the disk) and its bytes, nonce included, survive for inspection.
		expect(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf8").then(() => true, () => false)).toBe(false);
		const setAsideNames = (await readdir(join(target.dataDir, "backups"))).filter((name) => name.startsWith("pending-restore.json.set-aside-"));
		expect(setAsideNames).toHaveLength(1);
		const markerAside = await readFile(join(target.dataDir, "backups", setAsideNames[0]), "utf8");
		expect((JSON.parse(markerAside) as Record<string, unknown>)["nonce"]).toBe("fixture-nonce");
	});

	it("a clean staging's accounting leaves no drift on the record", async () => {
		// The chain's clean-path complement, pinned where it belongs: the
		// drift field is ABSENT when the copies were taken clean.
		const { staged, record } = await runAccountingChain("keep-current", "clean");
		expect(staged.marker["libraryChangedAfterCopy"]).toBeUndefined();
		expect((staged.marker["mergeAccounting"] as MergeAccounting | undefined)?.previewDrift).toBeUndefined();
		expect(record.mergeAccounting?.previewDrift).toBeUndefined();
	});
});
