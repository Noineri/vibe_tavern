/**
 * BR-8 merge-staging + merge-hook tests (DATA_BACKUP_RESTORE_PLAN wave 5).
 *
 * ONE sequential fixture, two real installs: the TARGET (whose live database
 * and media folders must survive) and the BACKUP source (whose archive is
 * produced by the LANDED creator and staged in the real upload layout).
 *
 * The stages pin the wave text end to end:
 * - staging — the marker carries `mode: "merge"`, the conflict choice, the
 *   media ops (a re-id'd character's folder lands under a collision-resolved
 *   NEW name whose identity file names the NEW id — never the old one), the
 *   staged list is exactly the merged database, and the restore point
 *   exists; the extraction's own snapshot IS the merged database;
 * - a mid-swap failure (the rename seam refuses a media move) rolls the
 *   whole swap back — database rows and folders restored, marker gone,
 *   `rolled-back` recorded — and the staged upload survives the rollback;
 * - the applied merge swaps the merged DB in and moves ONLY its own items:
 *   the extras walk does NOT run (a local file the merge never brought stays
 *   exactly where it is), the kept character's folder is untouched, the
 *   re-id'd character's media lives under the new folder with the new
 *   identity, the registry resolves both ids;
 * - after an applied merge the marker is gone: the next start is an
 *   ordinary one (no marker) — the completed-marker re-run path is the
 *   SU-12/A1 pin in pending-restore.test.ts;
 * - a malformed merge marker is refused by the gate (`corrupt_marker`) and
 *   set aside by a rename, never removed (RV-3b: no swap material stands
 *   on the disk).
 *
 * The fixture stores are closed before every hook call (the hook runs at
 * boot before any connection exists; an open handle would block the renames
 * on Windows) and reopened for the re-staging that follows a rollback.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFile, mkdir, mkdtemp, readdir, rm, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
	CHARACTER_IDENTITY_FILE,
	agentReviewRounds,
	agentThreadContextEvents,
	chatBranches,
	chats as chatsTable,
	characters as charactersTable,
	CharacterFolder,
	ContentStore,
	createFileStore,
	createStoreContainer,
	experienceCopilotMessages,
	experienceCopilotThreads,
	renameWithRetry,
	toVtfContent,
	type StoreContainer,
} from "@vibe-tavern/db";
import { createVtBackup, SNAPSHOT_ARCHIVE_NAME } from "../src/domain/backup/backup-service.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "../src/domain/backup/upload-staging.js";
import { pendingRestoreMarkerPath, writeMarker } from "../src/domain/backup/restore-service.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { __resetRestoreProgressForTests, readRestoreProgressSnapshot, type RestoreProgressSnapshot, type RestoreProgressStep } from "../src/domain/backup/restore-progress.js";
import { readLiveDbStamp, type LiveDbStamp } from "../src/domain/backup/live-db-stamp.js";
import { stageMergeRestore } from "../src/domain/backup/merge-restore-staging.js";
import { applyPendingRestore, pendingRestoreResultPath, type PendingRestoreOutcome, type PendingRestoreResult } from "../src/server/pending-restore.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";
import type { StatFreeBytes } from "../src/domain/backup/storage-errors.js";
import { DomainError, isDomainError } from "../src/shared/errors.js";

const VT_VERSION = "1.5.2-test";
const SLOW_TEST_TIMEOUT_MS = 30_000;
const AVATAR_A = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]);
const AVATAR_B = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x02]);

let rootTarget = "";
let dataDirTarget = "";
let dbPathTarget = "";
let storesTarget: StoreContainer;
let folderWriter: CharacterFolder;
let rootSource = "";
let dataDirSource = "";
let dbPathSource = "";
let storesSource: StoreContainer;

/** The target install's kept character — the merge never touches its folder. */
let keptCharId = "";
let keptDirName = "";
/** The shared-id character: diverged on both sides → keep-both re-ids it. */
const SHARED_CHAR_ID = "char-shared-merge";
const NEW_CHAR_NAME = "Nova Merge";
let sourceUploadId = "";
/** The shared-id chat: diverged on both sides (title) → a conflict under
 *  every policy, so keep-current keeps the target's version and never lets
 *  its backup-only branch arrive. The backup's copilot thread is bound to
 *  that branch — the pinned skip scenario of the merge engine, end to end. */
const CHAT_STAGE = "chat-stage-shared";
const BRANCH_STAGE = "branch-stage-main";
const BRANCH_STAGE_B = "branch-stage-b";
const THREAD_STAGE = "thread-stage-1";
const NOW_STAGE = "2026-12-11T00:00:00.000Z";

const readJournal = async (): Promise<RunningMigrationJournal> => {
	const rows = storesTarget.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
	return { lastCreatedAt: Number(rows.at(-1)?.created_at ?? 0), appliedMigrationCount: rows.length };
};

/**
 * Seed one character row directly (a FIXED id — the shared-id pair must
 * carry the same id on both installs, and the store generates its own ids),
 * then materialize its media folder: the avatar bytes and the identity file
 * the registry stamps — the production post-change shape. Returns the
 * folder name (the id itself, the pre-HRF legacy layout).
 */
async function seedCharacterWithMedia(
	stores: StoreContainer,
	id: string,
	name: string,
	description: string,
	avatar: Uint8Array,
): Promise<string> {
	const now = new Date().toISOString();
	stores.db
		.insert(charactersTable)
		.values({ id, name, description, createdAt: now, updatedAt: now })
		.run();
	const dirName = id;
	await stores.content.writeBinary("characters", dirName, "avatar.png", avatar);
	await stores.content.fileStore.writeText(
		stores.content.fileStore.resolvePath("characters", `${dirName}/${CHARACTER_IDENTITY_FILE}`),
		`${id}\n`,
	);
	await stores.characterDirectory.ensureIdentityMarker(dirName);
	return dirName;
}

/** Narrow a hook outcome to its recorded form (the tests read mode/reason/
 *  appliedCount, which only a recorded outcome carries); throws on the
 *  no-marker shape instead of widening the union. */
function expectRecorded(outcome: PendingRestoreOutcome): asserts outcome is PendingRestoreResult {
	if (outcome.status === "no-marker") throw new Error("unexpected no-marker outcome");
}

/**
 * Release every CLOSED-Database file handle before a hook run renames the
 * live DB. Measured on the pinned Bun (Windows) in pending-restore.test.ts:
 * `sqlite.close()` does NOT synchronously release the OS handle — it lingers
 * until the closed Database object is garbage-collected, so a hook run
 * shortly after a close races an arbitrary GC clock (EBUSY on
 * `vibe-tavern.db` or its sidecars → a spurious hook rollback). A
 * synchronous full GC is the deterministic release.
 */
function releaseClosedDbHandles(): void {
	Bun.gc(true);
}

interface StagedMerge {
	readonly answer: Awaited<ReturnType<typeof stageMergeRestore>>;
	readonly marker: Record<string, unknown>;
	readonly uploadId: string;
}

/** Produce the source archive once and stage one merge of it into the
 *  TARGET install under the given conflict choice. `logMessages`, when
 *  given, captures the staging's log lines for assertions. `statFree`, when
 *  given, is the volume probe seam (RV-5b) — a test answers "not enough". */
async function stage(conflictPolicy: "keep-current" | "take-backup" | "keep-both", logMessages?: string[], statFree?: StatFreeBytes, readLiveDbStamp?: (dbPath: string) => Promise<LiveDbStamp>): Promise<StagedMerge> {
	const uploadId = randomUUID();
	const uploadDir = join(backupStagingRoot(dataDirTarget), uploadId);
	await mkdir(uploadDir, { recursive: true });
	const created = await createVtBackup({ dataDir: dataDirSource, dbPath: dbPathSource, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
	await writeFile(join(uploadDir, STAGED_ARCHIVE_NAME), new Uint8Array(await new Response(created.archive).arrayBuffer()));
	const staged = await stageMergeRestore({
		uploadId,
		dataDir: dataDirTarget,
		dbPath: dbPathTarget,
		conflictPolicy,
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: readJournal,
		resolveCharacterDirectory: (characterId) => storesTarget.characterDirectory.resolve(characterId),
		listCharacterDirectories: async () => storesTarget.content.listSubdirs("characters"),
		statFree,
		readLiveDbStamp,
		log: (message, error) => {
			if (logMessages !== undefined) logMessages.push(message);
			if (error !== undefined) console.error(message, error);
			else console.log(message);
		},
	});
	const rawMarker = await readFile(pendingRestoreMarkerPath(dataDirTarget), "utf8");
	return { answer: staged, marker: JSON.parse(rawMarker) as Record<string, unknown>, uploadId };
}

beforeAll(async () => {
	// The target install: the kept character (with media and a LOCAL-only
	// file no merge ever brings) and the other half of the shared-id pair.
	rootTarget = await mkdtemp(join(tmpdir(), "vt-merge-stage-target-"));
	dataDirTarget = join(rootTarget, "data");
	dbPathTarget = join(dataDirTarget, "vibe-tavern.db");
	await mkdir(dataDirTarget, { recursive: true });
	storesTarget = await createStoreContainer(dbPathTarget, dataDirTarget);
	folderWriter = new CharacterFolder(new ContentStore({ fileStore: createFileStore(dataDirTarget) }));
	const kept = await storesTarget.characters.create({ name: "Kept One", description: "kept description", firstMessage: "hi" });
	keptCharId = kept.id;
	await folderWriter.writeVtfFolder(keptCharId, toVtfContent(kept), keptCharId);
	keptDirName = (await storesTarget.characterDirectory.resolve(keptCharId)) ?? "";
	await storesTarget.content.writeBinary("characters", keptDirName, "avatar.png", AVATAR_A);
	await storesTarget.content.writeBinary("characters", keptDirName, "gallery/local-only.png", AVATAR_A);
	await seedCharacterWithMedia(storesTarget, SHARED_CHAR_ID, "Shared Hero", "target description", AVATAR_A);

	// The backup source install: the shared-id character diverged, plus a
	// character the target has never seen (both with media folders).
	rootSource = await mkdtemp(join(tmpdir(), "vt-merge-stage-source-"));
	dataDirSource = join(rootSource, "data");
	dbPathSource = join(dataDirSource, "vibe-tavern.db");
	await mkdir(dataDirSource, { recursive: true });
	storesSource = await createStoreContainer(dbPathSource, dataDirSource);
	await seedCharacterWithMedia(storesSource, SHARED_CHAR_ID, "Shared Hero", "backup description", AVATAR_B);
	await seedCharacterWithMedia(storesSource, "char-nova-merge", NEW_CHAR_NAME, "backup-only description", AVATAR_B);

	// The shared-id chat on BOTH installs, diverged by title — a conflict
	// under every policy. The backup's copy additionally carries a branch of
	// its own and, bound to it, a copilot thread (with one message and one
	// context event) and the review round bound to that thread: under
	// keep-current the branch never arrives, so the thread and the round
	// must skip (the merge engine's pinned scenario, end to end).
	for (const stores of [storesTarget, storesSource]) {
		stores.db
			.insert(chatsTable)
			.values({ id: CHAT_STAGE, characterId: SHARED_CHAR_ID, personaId: null, activeBranchId: BRANCH_STAGE, promptPresetId: null, title: stores === storesTarget ? "target chat title" : "backup chat title", createdAt: NOW_STAGE, updatedAt: NOW_STAGE })
			.run();
		stores.db
			.insert(chatBranches)
			.values({ id: BRANCH_STAGE, chatId: CHAT_STAGE, parentBranchId: null, label: BRANCH_STAGE, createdAt: NOW_STAGE })
			.run();
	}
	storesSource.db
		.insert(chatBranches)
		.values({ id: BRANCH_STAGE_B, chatId: CHAT_STAGE, parentBranchId: null, label: BRANCH_STAGE_B, createdAt: NOW_STAGE })
		.run();
	storesSource.db
		.insert(experienceCopilotThreads)
		.values({ id: THREAD_STAGE, chatId: CHAT_STAGE, branchId: BRANCH_STAGE_B, agentKind: "experience", title: "Staged Thread", createdAt: NOW_STAGE, updatedAt: NOW_STAGE })
		.run();
	storesSource.db
		.insert(experienceCopilotMessages)
		.values({ id: "copmsg-stage-1", threadId: THREAD_STAGE, role: "user", content: "staged thread body", createdAt: NOW_STAGE })
		.run();
	storesSource.db
		.insert(agentThreadContextEvents)
		.values({ id: "ctx-stage-1", threadId: THREAD_STAGE, kind: "rp-sync", createdAt: NOW_STAGE })
		.run();
	storesSource.db
		.insert(agentReviewRounds)
		.values({ threadId: THREAD_STAGE, envelopeJson: "{}", updatedAt: NOW_STAGE })
		.run();
	// The source's archive bytes are produced per stage() call, so the store
	// must stay open until the last staging; the tests close it explicitly
	// before the hook runs and reopen afterwards.
}, 60_000);

// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin, so every test starts
// from idle and the file ends clean.
beforeEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});

describe("merge staging", () => {
	it("stages the merged database, the media ops and the restore point", async () => {
		const staged = await stage("keep-both");
		expect(staged.answer.restartRequired).toBe(true);
		expect(staged.answer.mode).toBe("merge");
		expect(staged.answer.conflictPolicy).toBe("keep-both");
		expect(await stat(join(dataDirTarget, "backups", staged.answer.restorePointName)).then(() => true, () => false)).toBe(true);
		// The marker: merge mode, the choice, exactly the merged DB as the
		// staged set, and one folder op per arriving media-bearing entity.
		expect(staged.marker["mode"]).toBe("merge");
		expect(staged.marker["conflictPolicy"]).toBe("keep-both");
		expect(staged.marker["staged"]).toEqual([SNAPSHOT_ARCHIVE_NAME]);
		expect(staged.marker["kind"]).toBe("full");
		const mediaOps = staged.marker["mediaOps"] as { kind: string; folder: string; fromName: string; toName: string }[];
		expect(mediaOps.length).toBe(2);
		expect(mediaOps.every((op) => op.kind === "entity-folder" && op.folder === "characters")).toBe(true);
		// The extraction's own snapshot IS the merged database: the arriving
		// characters are there, under fresh ids for the shared pair.
		const extractionDir = join(backupStagingRoot(dataDirTarget), staged.uploadId, "extracted");
		const merged = new Database(join(extractionDir, SNAPSHOT_ARCHIVE_NAME), { readonly: true });
		let appliedId = "";
		try {
			const arrivingShared = merged.query("SELECT id FROM characters WHERE name = 'Shared Hero' AND id != ?").get(SHARED_CHAR_ID) as { id: string } | null;
			expect(arrivingShared).not.toBeNull();
			appliedId = arrivingShared?.id ?? "";
		} finally {
			merged.close();
		}
		// The re-id'd character's staged folder: collision-resolved against
		// the live tree, identity file rewritten to the NEW id, the backup's
		// avatar bytes inside.
		// The staged folder names are the ids themselves (the legacy layout).
		const sharedOp = mediaOps.find((op) => op.fromName === SHARED_CHAR_ID);
		expect(sharedOp).toBeTruthy();
		expect(mediaOps.find((op) => op.fromName === "char-nova-merge")).toBeTruthy();
		expect(await storesTarget.content.listSubdirs("characters")).not.toContain(sharedOp?.toName);
		const identity = (await readFile(join(extractionDir, "characters", sharedOp?.fromName ?? "", CHARACTER_IDENTITY_FILE), "utf8")).trim();
		expect(identity).toBe(appliedId);
		const avatar = await readFile(join(extractionDir, "characters", sharedOp?.fromName ?? "", "avatar.png"));
		expect(Buffer.from(avatar).equals(Buffer.from(AVATAR_B))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("keep-current: the thread bound to a backup-only branch skips, and the log line counts it", async () => {
		// The merge engine's pinned skip scenario, end to end through the real
		// validator → merge → staging seams: the backup's copilot thread is
		// bound to a branch only the backup's version of the shared chat has;
		// keep-current never lets the chat arrive, so the thread — and the
		// review round bound to it — must skip instead of refusing the whole
		// staging with `merge_apply_failed`.
		const logs: string[] = [];
		const staged = await stage("keep-current", logs);
		expect(staged.answer.mode).toBe("merge");
		expect(staged.answer.conflictPolicy).toBe("keep-current");
		// Only the backup-only character's media moves: the conflicted shared
		// character never arrives under keep-current.
		const mediaOps = staged.marker["mediaOps"] as { fromName: string }[];
		expect(mediaOps.length).toBe(1);
		expect(mediaOps[0]?.fromName).toBe("char-nova-merge");
		// The merged snapshot kept the TARGET chat and carries none of the
		// skipped rows: not the backup-only branch, not the thread family,
		// not the round.
		const merged = new Database(join(backupStagingRoot(dataDirTarget), staged.uploadId, "extracted", SNAPSHOT_ARCHIVE_NAME), { readonly: true });
		try {
			expect((merged.query("SELECT title FROM chats WHERE id = ?").get(CHAT_STAGE) as { title: string }).title).toBe("target chat title");
			expect((merged.query("SELECT COUNT(*) AS n FROM chat_branches WHERE id = ?").get(BRANCH_STAGE_B) as { n: number }).n).toBe(0);
			expect((merged.query("SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(0);
			expect((merged.query("SELECT COUNT(*) AS n FROM experience_copilot_messages WHERE thread_id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(0);
			expect((merged.query("SELECT COUNT(*) AS n FROM agent_thread_context_events WHERE thread_id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(0);
			expect((merged.query("SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(0);
		} finally {
			merged.close();
		}
		// No silent skip: the staging's own log line carries the per-table
		// counts (the thread's family skips WITH it — one entity per root).
		const logLine = logs.find((m) => m.includes("merge-restore staged"));
		expect(logLine?.includes("skipped entities (experience_copilot_threads=1, agent_review_rounds=1)")).toBe(true);
		expect(logLine?.includes("skipped rows (none)")).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("take-backup: the same upload stages the backup's chat family, thread included", async () => {
		// The policy contrast on the SAME fixture: under take-backup the
		// backup's chat family arrives whole — the branch the thread is bound
		// to arrives with it, so nothing skips and the conflicted rows take
		// the backup's content.
		const staged = await stage("take-backup");
		expect(staged.answer.conflictPolicy).toBe("take-backup");
		const mediaOps = staged.marker["mediaOps"] as { fromName: string }[];
		expect(mediaOps.length).toBe(2);
		const merged = new Database(join(backupStagingRoot(dataDirTarget), staged.uploadId, "extracted", SNAPSHOT_ARCHIVE_NAME), { readonly: true });
		try {
			expect((merged.query("SELECT title FROM chats WHERE id = ?").get(CHAT_STAGE) as { title: string }).title).toBe("backup chat title");
			expect((merged.query("SELECT COUNT(*) AS n FROM chat_branches WHERE id = ?").get(BRANCH_STAGE_B) as { n: number }).n).toBe(1);
			expect((merged.query("SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(1);
			expect((merged.query("SELECT COUNT(*) AS n FROM experience_copilot_messages WHERE thread_id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(1);
			expect((merged.query("SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(1);
		} finally {
			merged.close();
		}
	}, SLOW_TEST_TIMEOUT_MS);

	// RV-5b (wave 9 item 5, second half): the merge staging's storage
	// boundary — every heavy step asks the volume for its room before it
	// writes, and a volume without room answers the named storage refusal.
	// The numbers are the tests' to inject; no disk is ever filled.
	it("a volume without room refuses the merge staging before the archive extracts (RV-5b)", async () => {
		await rm(pendingRestoreMarkerPath(dataDirTarget), { force: true });

		let caught: unknown = null;
		try {
			await stage("keep-current", undefined, async () => 0);
		} catch (error) {
			caught = error;
		}
		expect(isDomainError(caught)).toBe(true);
		const error = caught as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.requiredBytes).toBeGreaterThan(0);
		expect(error.details?.freeBytes).toBe(0);
		// The refusal fired before the archive's first entry was written and
		// before the merge ran: no marker exists.
		expect(await stat(pendingRestoreMarkerPath(dataDirTarget)).then(() => true, () => false)).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("the merge asks its copies' volume before the merged copy's first byte — no room there refuses named, before the engine runs (RV-5b)", async () => {
		await rm(pendingRestoreMarkerPath(dataDirTarget), { force: true });
		const uploadId = randomUUID();
		const uploadDir = join(backupStagingRoot(dataDirTarget), uploadId);
		await mkdir(uploadDir, { recursive: true });
		const created = await createVtBackup({ dataDir: dataDirSource, dbPath: dbPathSource, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
		await writeFile(join(uploadDir, STAGED_ARCHIVE_NAME), new Uint8Array(await new Response(created.archive).arrayBuffer()));

		// The volume answers plenty everywhere except at the MERGED COPY's
		// ask — the SECOND probe of the upload dir (the first is the
		// validation's inspection copy; the extraction asks its own
		// `extracted/` path, the analysis copy asks the staging root). The
		// probes arrive RESOLVED (the staging resolves its dirs), so the fake
		// keys on the resolved form too.
		const probesByPath = new Map<string, number>();
		// Exponentiation, never a shift: JS bitwise ops are 32-bit — `1 << 40`
		// overflows into 256 bytes and the extraction ask would refuse first.
		const PLENTY = 2 ** 40;
		const uploadDirResolved = resolve(uploadDir);
		const statFree: StatFreeBytes = async (path) => {
			const key = resolve(path);
			const seen = (probesByPath.get(key) ?? 0) + 1;
			probesByPath.set(key, seen);
			return key === uploadDirResolved && seen >= 2 ? 0 : PLENTY;
		};

		let caught: unknown = null;
		try {
			await stageMergeRestore({
				uploadId,
				dataDir: dataDirTarget,
				dbPath: dbPathTarget,
				conflictPolicy: "keep-current",
				vtVersion: VT_VERSION,
				readRunningMigrationJournal: readJournal,
				resolveCharacterDirectory: (characterId) => storesTarget.characterDirectory.resolve(characterId),
				listCharacterDirectories: async () => storesTarget.content.listSubdirs("characters"),
				statFree,
				log: () => {},
			});
		} catch (error) {
			caught = error;
		}
		expect(isDomainError(caught)).toBe(true);
		const error = caught as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		// The ask DID fire for the merged copy: the upload dir was probed
		// twice, and the refusal is its answer.
		expect(probesByPath.get(uploadDirResolved)).toBe(2);
		// No marker exists, and the upload dir holds only BR-4's archive and
		// the validated extraction — the merged result was never created.
		expect(await stat(pendingRestoreMarkerPath(dataDirTarget)).then(() => true, () => false)).toBe(false);
		expect((await readdir(uploadDir)).sort()).toEqual([STAGED_ARCHIVE_NAME, "extracted"]);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a write that overtakes the merge's copy re-runs the merge from a fresh copy — never refuses (RV-6)", async () => {
		// The stamp seam drives a REAL application write — the store call a
		// finished generation makes — after the FIRST reading, which the merge
		// staging takes BEFORE the engine's copy begins (the baseline
		// predates the copy point, the audit's finding). The write lands in
		// the window the copy can miss.
		let reads = 0;
		const messageNote = "the generation finished during the merge staging";
		const seam = async (dbPath: string): Promise<LiveDbStamp> => {
			const stamp = await readLiveDbStamp(dbPath);
			reads += 1;
			if (reads === 1) {
				await storesTarget.messages.addMessage({
					chatId: CHAT_STAGE,
					branchId: BRANCH_STAGE,
					role: "assistant",
					authorType: "character",
					content: messageNote,
				});
			}
			return stamp;
		};

		const staged = await stage("keep-both", undefined, undefined, seam);

		// Three readings: after the engine's copy (the FIRST snapshot), before
		// the marker, and the fact's last reading after the retakes. The
		// staged DB — the extraction's snapshot IS the merged database —
		// carries the overtaking write: the merge ran again from a fresh copy
		// of the current database.
		expect(reads).toBe(3);
		const extractionDir = staged.marker["extractionDir"] as string;
		const stagedDbPath = join(dataDirTarget, ...extractionDir.split("/"), SNAPSHOT_ARCHIVE_NAME);
		const inspectPath = join(rootTarget, ".tmp-rv6-merged-inspect.db");
		await copyFile(stagedDbPath, inspectPath);
		const db = new Database(inspectPath);
		try {
			const row = db.query("SELECT content FROM messages WHERE content = ?").get(messageNote);
			expect(row).toBeDefined();
		} finally {
			db.close();
		}
		// The retaken restore point is the one the marker names.
		expect(staged.marker["restorePoint"]).toBe(staged.answer.restorePointName);
		// The final copies were taken clean — no fact on the marker.
		expect(staged.marker["libraryChangedAfterCopy"]).toBeUndefined();
	});

	it("a write landing even after the retake records libraryChangedAfterCopy on the merge marker (RV-6)", async () => {
		let reads = 0;
		const seam = async (dbPath: string): Promise<LiveDbStamp> => {
			const stamp = await readLiveDbStamp(dbPath);
			reads += 1;
			if (reads === 1 || reads === 2) {
				await storesTarget.messages.addMessage({
					chatId: CHAT_STAGE,
					branchId: BRANCH_STAGE,
					role: "assistant",
					authorType: "character",
					content: `written after reading ${reads}`,
				});
			}
			return stamp;
		};

		const staged = await stage("keep-both", undefined, undefined, seam);

		// The staging goes on and the marker names the fact — never a refusal.
		expect(reads).toBe(3);
		expect(staged.marker["libraryChangedAfterCopy"]).toBe(true);
	});

	it("the file-only content rides the plan: a theme and a skill in the backup are counted on the staging's log line (RV-9)", async () => {
		// The source install gains a theme and a coauthor skill; the target
		// carries neither, so both classify as new. RV-9: the file-only
		// content is planned beside the database entities (the staging's log
		// line counts it). RV-10: the plan's items are also the marker's file
		// ops — the startup moves of merge-file-swap.test.ts land them.
		await mkdir(join(dataDirSource, "themes"), { recursive: true });
		await Bun.write(join(dataDirSource, "themes", "rv9-theme.css"), "/* rv9 staged theme */\n");
		await mkdir(join(dataDirSource, "coauthor", "skills", "rv9-skill"), { recursive: true });
		await Bun.write(join(dataDirSource, "coauthor", "skills", "rv9-skill", "SKILL.md"), "---\nname: rv9-skill\ndescription: staged\n---\n\nbody\n");
		const logs: string[] = [];
		const staged = await stage("keep-current", logs);
		const logLine = logs.find((m) => m.includes("merge-restore staged"));
		expect(logLine?.includes("file items 2 (inserted 2, overwritten 0, kept both 0)")).toBe(true);
		expect(logLine?.includes("missing file refs 0")).toBe(true);
		// The marker's mediaOps stay the database-media kinds; the file ops
		// ride their own field, one op per planned item.
		const mediaOps = staged.marker["mediaOps"] as { kind: string }[];
		expect(mediaOps.every((op) => op.kind === "entity-folder" || op.kind === "asset-file")).toBe(true);
		expect(staged.marker["fileOps"]).toEqual([
			{ kind: "theme", root: "themes", fromName: "rv9-theme.css", toName: "rv9-theme.css" },
			{ kind: "skill", root: "coauthor/skills", fromName: "rv9-skill", toName: "rv9-skill" },
		]);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("merge hook — rollback", () => {
	it("an aside-move failure on a media entity-folder op rolls back cleanly (the shared folder-safe undo)", async () => {
		// The BR-8 media op class rides the same folder-safe undo the RV-10
		// skill ops pinned: fail the ASIDE move of the overwrite op (its
		// source is the live character FOLDER, its destination the replaced
		// folder) — nothing has moved yet, so nothing may be undone: the
		// outcome is a clean rolled-back restore and the live folder keeps
		// its original bytes.
		const staged = await stage("take-backup");
		sourceUploadId = staged.uploadId;
		storesTarget.db.$client.close();
		storesSource.db.$client.close();
		releaseClosedDbHandles();
		const mediaOps = staged.marker["mediaOps"] as { fromName: string; toName: string }[];
		const overwriteOp = mediaOps.find((op) => op.toName === SHARED_CHAR_ID);
		expect(overwriteOp).toBeTruthy();
		const failingMove = async (from: string, to: string): Promise<void> => {
			if (from.includes(join("characters", SHARED_CHAR_ID)) && to.includes("replaced-")) {
				throw new Error("fixture rename failure at the media aside move");
			}
			await renameWithRetry(from, to);
		};
		let outcome: PendingRestoreOutcome;
		try {
			outcome = await applyPendingRestore({
				dataDir: dataDirTarget,
				dbPath: dbPathTarget,
				log: () => undefined,
				rename: failingMove,
			});
		} finally {
			storesTarget = await createStoreContainer(dbPathTarget, dataDirTarget);
		}
		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		// The live folder is intact under its own name with its original bytes.
		const restoredAvatar = await readFile(join(dataDirTarget, "characters", SHARED_CHAR_ID, "avatar.png"));
		expect(Buffer.from(restoredAvatar).equals(Buffer.from(AVATAR_A))).toBe(true);
		// Clean rollback: marker gone, result says so.
		expect(await stat(pendingRestoreMarkerPath(dataDirTarget)).then(() => true, () => false)).toBe(false);
		const resultFile = JSON.parse(await readFile(pendingRestoreResultPath(dataDirTarget), "utf8")) as Record<string, unknown>;
		expect(resultFile["status"]).toBe("rolled-back");
	}, SLOW_TEST_TIMEOUT_MS);

	it("rolls the whole swap back when a media move fails mid-swap", async () => {
		const staged = await stage("keep-both");
		sourceUploadId = staged.uploadId;
		storesTarget.db.$client.close();
		storesSource.db.$client.close();
		releaseClosedDbHandles();
		const mediaOps = staged.marker["mediaOps"] as { toName: string }[];
		const failingMove = async (from: string, to: string): Promise<void> => {
			// Fail exactly the FIRST media folder move (into data/characters/).
			if (to.includes(join("characters", mediaOps[0]?.toName ?? ""))) {
				throw new Error("fixture rename failure");
			}
			await renameWithRetry(from, to);
		};
		let outcome: PendingRestoreOutcome;
		try {
			outcome = await applyPendingRestore({
				dataDir: dataDirTarget,
				dbPath: dbPathTarget,
				log: () => undefined,
				rename: failingMove,
			});
		} finally {
			storesTarget = await createStoreContainer(dbPathTarget, dataDirTarget);
		}
		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		// The live database is the ORIGINAL one again (the kept description).
		const db = new Database(dbPathTarget, { readonly: true });
		try {
			const row = db.query("SELECT description FROM characters WHERE id = ?").get(SHARED_CHAR_ID) as { description: string } | null;
			expect(row?.description).toBe("target description");
		} finally {
			db.close();
		}
		// The marker is gone (a clean rollback), the result says so.
		expect(await stat(pendingRestoreMarkerPath(dataDirTarget)).then(() => true, () => false)).toBe(false);
		const resultFile = JSON.parse(await readFile(pendingRestoreResultPath(dataDirTarget), "utf8")) as Record<string, unknown>;
		expect(resultFile["status"]).toBe("rolled-back");
		expect(resultFile["mode"]).toBe("merge");
	}, SLOW_TEST_TIMEOUT_MS);

	it("restores a live folder its aside already moved when the into-place rename fails", async () => {
		// The second half of the rollback contract: a media op's ASIDE move
		// has already succeeded when its into-place rename fails — the live
		// folder then exists ONLY in the replaced folder. The aside must have
		// been journaled, so the rollback brings it back and the clean tail's
		// replaced-folder removal deletes an emptied folder, never the user's
		// only copy. take-backup is the policy whose first op OVERWRITES a
		// live folder (toName = the live folder's own name), so its aside
		// really moves content; the unit's other rollback test fails an aside
		// move itself, when nothing has moved yet.
		const staged = await stage("take-backup");
		sourceUploadId = staged.uploadId;
		storesTarget.db.$client.close();
		storesSource.db.$client.close();
		releaseClosedDbHandles();
		const mediaOps = staged.marker["mediaOps"] as { fromName: string; toName: string }[];
		const overwriteOp = mediaOps.find((op) => op.fromName === SHARED_CHAR_ID);
		expect(overwriteOp).toBeTruthy();
		expect(overwriteOp?.toName).toBe(SHARED_CHAR_ID);
		const novaOp = mediaOps.find((op) => op.fromName === "char-nova-merge");
		expect(novaOp).toBeTruthy();
		const extractionRoot = join(backupStagingRoot(dataDirTarget), staged.uploadId, "extracted");
		const failingMove = async (from: string, to: string): Promise<void> => {
			// Fail exactly the into-place rename of the OVERWRITE op: its
			// source is inside this staging's extraction, its destination the
			// live characters folder. The aside move of the same op (source:
			// the live tree) and the rollback's own restore (source: the
			// replaced folder) both pass the seam.
			if (to.includes(join("characters", overwriteOp?.toName ?? "")) && from.includes(extractionRoot)) {
				throw new Error("fixture rename failure");
			}
			await renameWithRetry(from, to);
		};
		let outcome: PendingRestoreOutcome;
		try {
			outcome = await applyPendingRestore({
				dataDir: dataDirTarget,
				dbPath: dbPathTarget,
				log: () => undefined,
				rename: failingMove,
			});
		} finally {
			storesTarget = await createStoreContainer(dbPathTarget, dataDirTarget);
		}
		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		// The live folder is BACK under its pre-merge name with its original
		// bytes — the pre-merge state, not a deleted folder behind a
		// "rolled-back" answer.
		const restoredDir = await storesTarget.characterDirectory.resolve(SHARED_CHAR_ID);
		expect(restoredDir).toBe(SHARED_CHAR_ID);
		const restoredAvatar = await readFile(join(dataDirTarget, "characters", restoredDir ?? "", "avatar.png"));
		expect(Buffer.from(restoredAvatar).equals(Buffer.from(AVATAR_A))).toBe(true);
		// The op that had ALREADY completed before the failure (the arriving
		// folder, which had no live content to move aside) rolled back to the
		// pre-merge absence: its folder is gone from the live tree.
		expect(await stat(join(dataDirTarget, "characters", novaOp?.toName ?? "")).then(() => true, () => false)).toBe(false);
		// The live database is the ORIGINAL one again (the merge's overwrite
		// did not survive the rollback).
		const db = new Database(dbPathTarget, { readonly: true });
		try {
			const row = db.query("SELECT description FROM characters WHERE id = ?").get(SHARED_CHAR_ID) as { description: string } | null;
			expect(row?.description).toBe("target description");
		} finally {
			db.close();
		}
		// The marker is gone (a clean rollback), the result says so.
		expect(await stat(pendingRestoreMarkerPath(dataDirTarget)).then(() => true, () => false)).toBe(false);
		const resultFile = JSON.parse(await readFile(pendingRestoreResultPath(dataDirTarget), "utf8")) as Record<string, unknown>;
		expect(resultFile["status"]).toBe("rolled-back");
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("merge hook — applied", () => {
	it("applies the merged database and its own media items only", async () => {
		// Re-stage after the rollback: the state is pre-merge again and the
		// source store is open again for the archive production.
		storesSource = await createStoreContainer(dbPathSource, dataDirSource);
		const staged = await stage("keep-both");
		storesTarget.db.$client.close();
		storesSource.db.$client.close();
		releaseClosedDbHandles();
		let outcome: PendingRestoreOutcome;
		try {
			outcome = await applyPendingRestore({
				dataDir: dataDirTarget,
				dbPath: dbPathTarget,
				log: () => undefined,
			});
		} finally {
			storesTarget = await createStoreContainer(dbPathTarget, dataDirTarget);
		}
		expect(outcome.status).toBe("applied");
		expectRecorded(outcome);
		expect(outcome.mode).toBe("merge");
		// The DB item + both media folders + the two file ops the RV-9
		// seeding above left on the source install (its theme and skill
		// arrive as inserts under every policy).
		expect(outcome.appliedCount).toBe(5);

		// The merged rows: the kept pair coexists — the current shared hero
		// under its id, the arriving one under a fresh id with the backup's
		// description, and the backup-only character arrived.
		const db = new Database(dbPathTarget, { readonly: true });
		let arrivingId = "";
		let novaId = "";
		try {
			expect((db.query("SELECT description FROM characters WHERE id = ?").get(SHARED_CHAR_ID) as { description: string }).description).toBe("target description");
			arrivingId = (db.query("SELECT id FROM characters WHERE name = 'Shared Hero' AND id != ?").get(SHARED_CHAR_ID) as { id: string }).id;
			expect((db.query("SELECT description FROM characters WHERE id = ?").get(arrivingId) as { description: string }).description).toBe("backup description");
			novaId = (db.query("SELECT id FROM characters WHERE name = ?").get(NEW_CHAR_NAME) as { id: string }).id;
		} finally {
			db.close();
		}

		// The media: the re-id'd character's folder exists under a NEW name,
		// carries the backup's avatar bytes and an identity file naming the
		// NEW id — never the old one — and the registry resolves BOTH ids.
		const sharedDir = await storesTarget.characterDirectory.resolve(arrivingId);
		expect(sharedDir).toBeTruthy();
		expect(sharedDir).not.toBe(keptDirName);
		const sharedAvatar = await readFile(join(dataDirTarget, "characters", sharedDir ?? "", "avatar.png"));
		expect(Buffer.from(sharedAvatar).equals(Buffer.from(AVATAR_B))).toBe(true);
		const identity = (await readFile(join(dataDirTarget, "characters", sharedDir ?? "", CHARACTER_IDENTITY_FILE), "utf8")).trim();
		expect(identity).toBe(arrivingId);
		// The CURRENT shared hero's folder is untouched by the merge (only the
		// arriving copy moved in, under its own new folder).
		expect(await storesTarget.characterDirectory.resolve(SHARED_CHAR_ID)).toBe(SHARED_CHAR_ID);
		// The kept character's folder is untouched — including the local-only
		// file: the extras walk never ran (the merge touches only its items).
		expect(await stat(join(dataDirTarget, "characters", keptDirName, "gallery", "local-only.png")).then(() => true, () => false)).toBe(true);
		const keptAvatar = await readFile(join(dataDirTarget, "characters", keptDirName, "avatar.png"));
		expect(Buffer.from(keptAvatar).equals(Buffer.from(AVATAR_A))).toBe(true);
		// The backup-only character's media arrived under its own folder.
		const novaDir = await storesTarget.characterDirectory.resolve(novaId);
		expect(novaDir).toBeTruthy();
		// The result file records the applied merge.
		const resultFile = JSON.parse(await readFile(pendingRestoreResultPath(dataDirTarget), "utf8")) as Record<string, unknown>;
		expect(resultFile["status"]).toBe("applied");
		expect(resultFile["mode"]).toBe("merge");
	}, SLOW_TEST_TIMEOUT_MS);

	it("after an applied merge the next start is an ordinary one", async () => {
		// The marker was removed best-effort after the applied swap (and its
		// completion record made any surviving marker inert — SU-12/A1, whose
		// survival path pending-restore.test.ts pins): nothing moved.
		const outcome = await applyPendingRestore({
			dataDir: dataDirTarget,
			dbPath: dbPathTarget,
			log: () => undefined,
		});
		expect(outcome.status).toBe("no-marker");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a malformed merge marker is refused by the gate and set aside, never removed (RV-3b)", async () => {
		// Hand-write a merge marker the gate must refuse: mode merge without
		// its conflict choice — a shape no stager of this build writes.
		await writeMarker(dataDirTarget, join(dataDirTarget, "backups"), {
			markerVersion: 1,
			mode: "merge",
			kind: "full",
			uploadId: "fixture",
			extractionDir: "backups/staging/fixture/extracted",
			rootPrefix: "",
			restorePoint: null,
			origin: "recovery",
			nonce: "fixture-nonce",
			stagedAt: "2026-12-11T00:00:00.000Z",
			staged: [SNAPSHOT_ARCHIVE_NAME],
		});
		const outcome = await applyPendingRestore({
			dataDir: dataDirTarget,
			dbPath: dbPathTarget,
			log: () => undefined,
		});
		expect(outcome.status).toBe("failed");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("corrupt_marker");
		// A marker this build does not understand is never removed — the
		// damaged file is renamed aside (RV-3b: no swap material stands on
		// the disk), byte-preserved for inspection.
		expect(await stat(pendingRestoreMarkerPath(dataDirTarget)).then(() => true, () => false)).toBe(false);
		const setAsideNames = (await readdir(join(dataDirTarget, "backups"))).filter((name) => name.startsWith("pending-restore.json.set-aside-"));
		expect(setAsideNames).toHaveLength(1);
		expect(await readFile(join(dataDirTarget, "backups", setAsideNames[0]), "utf-8")).toContain("fixture-nonce");
	}, SLOW_TEST_TIMEOUT_MS);
});

// ── OF-13: the merge staging's progress record ───────────────────────────────
//
// The merge staging reports the seven steps the waiting surfaces draw. The
// room asks (the volume probe the validation, the analysis copy and the
// merged copy ask through) sit exactly at the step boundaries, so a statFree
// that records the snapshot at every ask yields the deterministic trail —
// no parking, no sleeps. The retake scenario drives a REAL application
// write through the stamp seam, so the repeated facts are the retake's own.

/** A statFree seam that records the progress snapshot at every room ask
 *  (and always answers "plenty"), for the trail assertions below. */
function stepTrail(): { statFree: NonNullable<Parameters<typeof stageMergeRestore>[0]["statFree"]>; trail: RestoreProgressSnapshot[] } {
	const trail: RestoreProgressSnapshot[] = [];
	return {
		trail,
		statFree: async () => {
			trail.push(readRestoreProgressSnapshot());
			return Number.MAX_SAFE_INTEGER;
		},
	};
}

/** The running entry's step code of a trail snapshot. */
function runningStepOf(snapshot: RestoreProgressSnapshot): string | null {
	return snapshot.steps.find((entry) => entry.state === "running")?.step ?? null;
}

/** The running entry's repeated fact of a trail snapshot. */
function runningRepeatedOf(snapshot: RestoreProgressSnapshot): boolean {
	return snapshot.steps.find((entry) => entry.state === "running")?.repeated === true;
}

/** The list a merge staging declares: the validation's four (WITH the merge
 *  analysis — its currentDbPath is supplied), then the merge, its staged
 *  file and media ops, the restore point, its retention, the marker. */
const MERGE_DECLARED_STEPS: RestoreProgressStep[] = [
	"extract",
	"checks",
	"database",
	"merge-analysis",
	"merge",
	"merged-file",
	"media-ops",
	"restore-point",
	"retention",
	"marker",
];

describe("the merge staging's progress record (OF-13)", () => {
	it("declares its own ten-step list, reports the validation's four steps, the merge, the restore point — and ends with the staged hold", async () => {
		const { statFree, trail } = stepTrail();
		await stage("keep-both", undefined, statFree);

		// The asks sit at: the incoming validation's extraction, its DB
		// inspection copy, its merge-analysis copy, the merged copy's room
		// ask (the merge step's first moment), and the restore-point
		// read-back's own two (its reports are NOT heard — the phase is
		// already staging).
		expect(trail.map(runningStepOf)).toEqual([
			"extract",
			"database",
			"merge-analysis",
			"merge",
			"restore-point",
			"restore-point",
		]);
		// The list is the server's: the merge staging's own ten steps, in its
		// declared order, no other step on it.
		expect(trail[0]!.steps.map((entry) => entry.step)).toEqual(MERGE_DECLARED_STEPS);
		// The first ask — the validating phase's facts, exactly the first
		// step running, the server-clock time riding.
		expect(trail[0]).toMatchObject({ active: true, staged: false, operation: "upload", mode: "merge", phase: "validating" });
		expect(trail[0]?.steps.map((entry) => entry.state)).toEqual([
			"running",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
		]);
		expect(runningRepeatedOf(trail[0]!)).toBe(false);
		expect(typeof trail[0]?.elapsedMs).toBe("number");
		// The merged copy's ask — the staging phase's first step; the four
		// validation steps are done, the merge runs, six steps wait.
		expect(trail[3]).toMatchObject({ active: true, staged: false, operation: "upload", mode: "merge", phase: "staging" });
		expect(runningStepOf(trail[3]!)).toBe("merge");
		expect(trail[3]?.steps.map((entry) => entry.state)).toEqual([
			"done",
			"done",
			"done",
			"done",
			"running",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
		]);
		// The staging settled: the record is cleared, the completed staging's
		// hold answers the STAGED snapshot (the process is inside its exit
		// grace — the route's pin is the restore-api test's).
		expect(readRestoreProgressSnapshot()).toEqual({
			active: false,
			staged: true,
			operation: null,
			mode: null,
			phase: null,
			elapsedMs: null,
			steps: [],
		});
	}, SLOW_TEST_TIMEOUT_MS);

	it("the retake reports the merge and the restore point a second time — the repeated facts on the running entries", async () => {
		const { statFree, trail } = stepTrail();
		// A REAL write after the FIRST reading (the baseline, which the merge
		// staging takes before the engine's copy begins — the audit's
		// finding): the copy misses the write, the pre-marker reading sees
		// it, the staging retakes the merge and the restore point. The same
		// write the RV-6 test above drives.
		let reads = 0;
		const seam = async (dbPath: string): Promise<LiveDbStamp> => {
			const stamp = await readLiveDbStamp(dbPath);
			reads += 1;
			if (reads === 1) {
				await storesTarget.messages.addMessage({
					chatId: CHAT_STAGE,
					branchId: BRANCH_STAGE,
					role: "assistant",
					authorType: "character",
					content: "the write that overtook the merge copy",
				});
			}
			return stamp;
		};
		await stage("keep-both", undefined, statFree, seam);

		// The retaken build's room ask records the merge step with the
		// repeated fact; the retaken restore point's asks record its
		// repeated fact. The first pass's entries carry none.
		const retakenMerge = trail.filter((snapshot) => runningStepOf(snapshot) === "merge" && runningRepeatedOf(snapshot));
		const retakenRestorePoint = trail.filter((snapshot) => runningStepOf(snapshot) === "restore-point" && runningRepeatedOf(snapshot));
		const firstMerge = trail.filter((snapshot) => runningStepOf(snapshot) === "merge" && !runningRepeatedOf(snapshot));
		expect(firstMerge.length).toBeGreaterThan(0);
		expect(retakenMerge.length).toBeGreaterThan(0);
		expect(retakenRestorePoint.length).toBeGreaterThan(0);
	}, SLOW_TEST_TIMEOUT_MS);
});
