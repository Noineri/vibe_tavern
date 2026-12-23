/**
 * BR-13c — the live merge apply (`domain/backup/live-merge-restore.ts`): a
 * confirmed merge lands in the working installation while the server runs —
 * the rows in the engine's ONE transaction, the media and file operations
 * right after (the hook's own appliers, no marker), the outcome recorded
 * before the answer. No marker, no exit, no staged hold.
 *
 * The fixture is the merge suites' discipline (carried over from the staged
 * file this replaces): a BACKUP SOURCE install built once (whose archive is
 * produced by the LANDED creator and staged in the real upload layout) and
 * a FRESH TARGET install per test — the merge mutates its target, so every
 * test merges into its own untouched install and asserts from zero. The
 * target's store client stays OPEN through the apply — the engine opens its
 * own connection beside it (BR-13a's live destination); the poisoned-rollback
 * test closes it and settles the file for the R16 byte comparison.
 *
 * Pinned here:
 * - the rows land in the working database and the operations land after
 *   them, each counted; the theme and skill ride their own ops; the outcome
 *   is on disk in the status route's exact shape, the hold is idle and the
 *   progress record is inactive (never the staged snapshot) afterwards;
 * - the restore point is written and verified BEFORE the merge writes (the
 *   packing moment reads an unmerged working database);
 * - the `applying` window: the hold reads `preparing` during the validation,
 *   `applying` from the transition to the release — also when the run throws
 *   — and `idle` after;
 * - an operation that overwrites live content moves the original aside WHOLE
 *   into the merge's OWN aside folder `backups/replaced-by-merge-<stamp>/`,
 *   the outcome's `movedAsideDir` names it, and no folder with the startup
 *   swap's `replaced-<stamp>` name is ever created (the owner's decision of
 *   2026-12-23: the list tells the merge's files from a prior install by the
 *   name alone);
 * - a failing file operation is on the outcome by name, with the database
 *   already merged, and never absorbs into a clean answer;
 * - a failed ENGINE run leaves the working file and its rows exactly as they
 *   were (R16: a settled byte comparison), releases the hold, records
 *   nothing as applied;
 * - the SECOND busy answer refuses a run that started during the validation
 *   with the named Conflict, and merges nothing;
 * - a volume without room refuses named, before the archive extracts (RV-5b);
 * - a progress snapshot of a live merge carries the live merge's steps in
 *   order, and no step entry carries the old `repeated` flag any more.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "../src/domain/backup/upload-staging.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/restore-service.js";
import { __resetRestoreHoldForTests, getRestoreHold } from "../src/domain/backup/restore-hold.js";
import { __resetRestoreProgressForTests, readRestoreProgressSnapshot, type RestoreProgressSnapshot, type RestoreProgressStep } from "../src/domain/backup/restore-progress.js";
import { applyLiveMergeRestore } from "../src/domain/backup/live-merge-restore.js";
import { isReplacedDirName } from "../src/domain/backup/restore-point-retention.js";
import { __resetLibraryChangedForTests, onLibraryChanged } from "../src/domain/library-changed.js";
import { pendingRestoreResultPath, readPendingRestoreResult, type PendingRestoreResult } from "../src/server/restore-result.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";
import type { StatFreeBytes } from "../src/domain/backup/storage-errors.js";
import { DomainError, isDomainError } from "../src/shared/errors.js";

const VT_VERSION = "1.5.2-test";
const SLOW_TEST_TIMEOUT_MS = 30_000;
const AVATAR_A = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x01]);
const AVATAR_B = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x02]);

// ── The BACKUP SOURCE install — built once, archived per run. The shared-id
// character diverged, a character the target has never seen, the shared-id
// chat diverged by title (a conflict under every policy) whose backup-only
// branch carries the copilot thread family (the merge engine's pinned skip
// scenario), and a theme + skill whose file ops ride every archive.
let dataDirSource = "";
let dbPathSource = "";

const SHARED_CHAR_ID = "char-shared-merge";
const NEW_CHAR_NAME = "Nova Merge";
const CHAT_STAGE = "chat-stage-shared";
const BRANCH_STAGE = "branch-stage-main";
const BRANCH_STAGE_B = "branch-stage-b";
const THREAD_STAGE = "thread-stage-1";
const NOW_STAGE = "2026-12-11T00:00:00.000Z";

// ── A fresh TARGET install per test — the merge's untouched recipient.
interface TargetInstall {
	readonly root: string;
	readonly dataDir: string;
	readonly dbPath: string;
	stores: StoreContainer;
	readonly keptCharId: string;
	readonly keptDirName: string;
	/** The journal facts captured at fixture build — the same canned reader
	 *  the closed-client fixtures use. */
	readonly readJournal: () => Promise<RunningMigrationJournal>;
}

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

/** Settle a WAL store file so a byte comparison reads a settled file (R16):
 *  a drizzle client's close() is deferred by its cached statements — the
 *  checkpoint into the main file must not be left to the collector. */
async function settleDb(dbPath: string): Promise<void> {
	const settle = new Database(dbPath);
	settle.run("PRAGMA wal_checkpoint(TRUNCATE)");
	settle.close();
}

async function makeTarget(prefix: string): Promise<TargetInstall> {
	const root = await mkdtemp(join(tmpdir(), prefix));
	const dataDir = join(root, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	const stores = await createStoreContainer(dbPath, dataDir);
	const folderWriter = new CharacterFolder(new ContentStore({ fileStore: createFileStore(dataDir) }));
	const kept = await stores.characters.create({ name: "Kept One", description: "kept description", firstMessage: "hi" });
	await folderWriter.writeVtfFolder(kept.id, toVtfContent(kept), kept.id);
	const keptDirName = (await stores.characterDirectory.resolve(kept.id)) ?? "";
	await stores.content.writeBinary("characters", keptDirName, "avatar.png", AVATAR_A);
	await stores.content.writeBinary("characters", keptDirName, "gallery/local-only.png", AVATAR_A);
	await seedCharacterWithMedia(stores, SHARED_CHAR_ID, "Shared Hero", "target description", AVATAR_A);
	stores.db
		.insert(chatsTable)
		.values({ id: CHAT_STAGE, characterId: SHARED_CHAR_ID, personaId: null, activeBranchId: BRANCH_STAGE, promptPresetId: null, title: "target chat title", createdAt: NOW_STAGE, updatedAt: NOW_STAGE })
		.run();
	stores.db
		.insert(chatBranches)
		.values({ id: BRANCH_STAGE, chatId: CHAT_STAGE, parentBranchId: null, label: BRANCH_STAGE, createdAt: NOW_STAGE })
		.run();
	const journalRows = stores.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
	const journalFacts: RunningMigrationJournal = { lastCreatedAt: Number(journalRows.at(-1)?.created_at ?? 0), appliedMigrationCount: journalRows.length };
	return {
		root,
		dataDir,
		dbPath,
		stores,
		keptCharId: kept.id,
		keptDirName,
		readJournal: async (): Promise<RunningMigrationJournal> => journalFacts,
	};
}

interface RunOptions {
	readonly logMessages?: string[];
	readonly statFree?: StatFreeBytes;
	readonly writeArchive?: (archive: ReadableStream<Uint8Array>, destination: string) => Promise<void>;
	readonly isBusy?: () => boolean;
	readonly moveOps?: (from: string, to: string) => Promise<void>;
}

/** Produce the source archive once and run one LIVE merge of it into the
 *  given TARGET install under the given conflict choice. The answer and the
 *  outcome are both returned (the outcome read through the shape owner's
 *  parse — the status route's exact read). */
async function runLiveMerge(target: TargetInstall, conflictPolicy: "keep-current" | "take-backup" | "keep-both", options: RunOptions = {}): Promise<{ answer: Awaited<ReturnType<typeof applyLiveMergeRestore>>; outcome: PendingRestoreResult | null; uploadId: string }> {
	const uploadId = randomUUID();
	const uploadDir = join(backupStagingRoot(target.dataDir), uploadId);
	await mkdir(uploadDir, { recursive: true });
	const created = await createVtBackup({ dataDir: dataDirSource, dbPath: dbPathSource, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
	await writeFile(join(uploadDir, STAGED_ARCHIVE_NAME), new Uint8Array(await new Response(created.archive).arrayBuffer()));
	const answer = await applyLiveMergeRestore({
		uploadId,
		dataDir: target.dataDir,
		dbPath: target.dbPath,
		conflictPolicy,
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: target.readJournal,
		resolveCharacterDirectory: (characterId) => target.stores.characterDirectory.resolve(characterId),
		listCharacterDirectories: async () => target.stores.content.listSubdirs("characters"),
		isBusy: options.isBusy,
		statFree: options.statFree,
		writeArchive: options.writeArchive,
		moveOps: options.moveOps,
		log: (message, error) => {
			if (options.logMessages !== undefined) options.logMessages.push(message);
			if (error !== undefined) console.error(message, error);
			else console.log(message);
		},
	});
	const outcome = await readPendingRestoreResult(target.dataDir);
	return { answer, outcome, uploadId };
}

beforeAll(async () => {
	const rootSource = await mkdtemp(join(tmpdir(), "vt-live-merge-source-"));
	dataDirSource = join(rootSource, "data");
	dbPathSource = join(dataDirSource, "vibe-tavern.db");
	await mkdir(dataDirSource, { recursive: true });
	const storesSource = await createStoreContainer(dbPathSource, dataDirSource);
	await seedCharacterWithMedia(storesSource, SHARED_CHAR_ID, "Shared Hero", "backup description", AVATAR_B);
	await seedCharacterWithMedia(storesSource, "char-nova-merge", NEW_CHAR_NAME, "backup-only description", AVATAR_B);
	storesSource.db
		.insert(chatsTable)
		.values({ id: CHAT_STAGE, characterId: SHARED_CHAR_ID, personaId: null, activeBranchId: BRANCH_STAGE, promptPresetId: null, title: "backup chat title", createdAt: NOW_STAGE, updatedAt: NOW_STAGE })
		.run();
	storesSource.db
		.insert(chatBranches)
		.values({ id: BRANCH_STAGE, chatId: CHAT_STAGE, parentBranchId: null, label: BRANCH_STAGE, createdAt: NOW_STAGE })
		.run();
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
	// The file-only content every archive carries: a theme file and a skill
	// folder (RV-9's file plan; RV-10's ops).
	await mkdir(join(dataDirSource, "themes"), { recursive: true });
	await writeFile(join(dataDirSource, "themes", "live-theme.css"), "/* live theme */\n");
	await mkdir(join(dataDirSource, "coauthor", "skills", "live-skill"), { recursive: true });
	await writeFile(join(dataDirSource, "coauthor", "skills", "live-skill", "SKILL.md"), "---\nname: live-skill\ndescription: live\n---\n\nbody\n");
}, 60_000);

// The restore hold is process-global: the live merge releases it in its own
// finally, and the reset is the shared-suite belt around every test. The
// library-changed subscription list is process-global the same way (BR-13d):
// the signal tests subscribe, so every test starts and ends with an empty
// list — a listener left behind would fire into this file's other merges.
beforeEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
	__resetLibraryChangedForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
	__resetLibraryChangedForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
	__resetLibraryChangedForTests();
});

describe("the live merge apply (BR-13c)", () => {
	it("applies the merge to the working installation: the rows land, the operations land after them, each counted, the outcome recorded", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		const { answer, outcome, uploadId } = await runLiveMerge(target, "keep-both");

		// The answer: no restart, ever — the merge variant's own literal.
		expect(answer.restartRequired).toBe(false);
		expect(answer.mode).toBe("merge");
		expect(answer.conflictPolicy).toBe("keep-both");
		// The restore point exists where a replace can use it.
		expect(await stat(join(target.dataDir, "backups", answer.restorePointName)).then(() => true, () => false)).toBe(true);
		// No marker, no staged set: the next start is an ordinary one.
		expect(await stat(pendingRestoreMarkerPath(target.dataDir)).then(() => true, () => false)).toBe(false);

		// The rows ARE in the working database: the arriving shared hero under
		// a fresh id, the backup-only character arrived, the kept pair intact.
		const raw = new Database(target.dbPath, { readonly: true });
		let arrivingId = "";
		let novaId = "";
		try {
			arrivingId = (raw.query("SELECT id FROM characters WHERE name = 'Shared Hero' AND id != ?").get(SHARED_CHAR_ID) as { id: string }).id;
			expect((raw.query("SELECT description FROM characters WHERE id = ?").get(arrivingId) as { description: string }).description).toBe("backup description");
			novaId = (raw.query("SELECT id FROM characters WHERE name = ?").get(NEW_CHAR_NAME) as { id: string }).id;
			expect((raw.query("SELECT description FROM characters WHERE id = ?").get(SHARED_CHAR_ID) as { description: string }).description).toBe("target description");
		} finally {
			raw.close();
		}

		// The media operations landed AFTER the rows: the re-id'd character's
		// folder under a NEW name with the NEW id's identity and the backup's
		// avatar bytes; the kept folder untouched, local-only file included.
		const sharedDir = await target.stores.characterDirectory.resolve(arrivingId);
		expect(sharedDir).toBeTruthy();
		expect(sharedDir).not.toBe(target.keptDirName);
		const identity = (await readFile(join(target.dataDir, "characters", sharedDir ?? "", CHARACTER_IDENTITY_FILE), "utf8")).trim();
		expect(identity).toBe(arrivingId);
		const avatar = await readFile(join(target.dataDir, "characters", sharedDir ?? "", "avatar.png"));
		expect(Buffer.from(avatar).equals(Buffer.from(AVATAR_B))).toBe(true);
		expect(await target.stores.characterDirectory.resolve(SHARED_CHAR_ID)).toBe(SHARED_CHAR_ID);
		expect(await stat(join(target.dataDir, "characters", target.keptDirName, "gallery", "local-only.png")).then(() => true, () => false)).toBe(true);
		const novaDir = await target.stores.characterDirectory.resolve(novaId);
		expect(novaDir).toBeTruthy();

		// The file-only content landed: the theme file and the skill folder.
		expect(await readFile(join(target.dataDir, "themes", "live-theme.css"), "utf8")).toBe("/* live theme */\n");
		expect(await readFile(join(target.dataDir, "coauthor", "skills", "live-skill", "SKILL.md"), "utf8")).toContain("name: live-skill");

		// The counts: the derivation's ops (2 media folders + 2 file items),
		// each landed — the answer echoes them, the outcome counts them with
		// the database's one transaction.
		expect(answer.mediaOpCount).toBe(2);
		expect(answer.fileOpCount).toBe(2);
		expect(outcome).not.toBeNull();
		expect(outcome?.status).toBe("applied");
		expect(outcome?.mode).toBe("merge");
		expect(outcome?.appliedCount).toBe(5);
		expect(outcome?.restorePoint).toBe(answer.restorePointName);
		expect(outcome?.mergeAccounting).toEqual(answer.mergeAccounting);
		expect(outcome?.failedFiles).toBeUndefined();
		expect(outcome?.movedAsideDir).toBeNull();

		// The hold is released and the progress record is gone — the snapshot
		// is INACTIVE, never the staged one (no exit follows a live merge).
		expect(getRestoreHold()).toBe("idle");
		expect(readRestoreProgressSnapshot().active).toBe(false);
		expect(readRestoreProgressSnapshot().staged).toBe(false);
		// The staged extraction is consumed: this upload's extracted tree is
		// gone (the upload dir itself stays BR-4's — the start-up sweep's).
		expect(await stat(join(backupStagingRoot(target.dataDir), uploadId, "extracted")).then(() => true, () => false)).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("an operation that overwrites live content lands the original under backups/replaced-by-merge-<stamp>/ — the outcome names it, and no swapped-named folder is created", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		// «Take from backup»: the shared character is a CONFLICT and arrives as
		// an overwrite — its live folder moves aside whole before the staged
		// folder takes its name (the live merge's own aside move).
		const { answer, outcome } = await runLiveMerge(target, "take-backup");

		expect(outcome?.status).toBe("applied");
		// The outcome's moved-aside folder carries the merge's OWN name kind —
		// `replaced-by-merge-` plus the stamp — never the startup swap's
		// `replaced-<stamp>` (the owner's decision of 2026-12-23: the Data
		// section's list tells the files a merge overwrote from a prior
		// install by the name alone).
		const movedAsideDir = outcome?.movedAsideDir;
		if (movedAsideDir === null || movedAsideDir === undefined) throw new Error("the overwriting merge recorded no moved-aside folder");
		expect(movedAsideDir).toMatch(/^replaced-by-merge-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
		// The backups folder holds NO folder with the swap's own name — the
		// merge's leftover must never stand under it.
		const backupsNames = await readdir(join(target.dataDir, "backups"));
		expect(backupsNames.filter((name) => isReplacedDirName(name))).toEqual([]);
		// The original live content sits whole in the merge's aside folder:
		// the shared character's identity file (the TARGET's id) and the
		// target's own avatar bytes.
		const asideIdentity = (await readFile(join(target.dataDir, "backups", movedAsideDir, "characters", SHARED_CHAR_ID, CHARACTER_IDENTITY_FILE), "utf8")).trim();
		expect(asideIdentity).toBe(SHARED_CHAR_ID);
		const asideAvatar = await readFile(join(target.dataDir, "backups", movedAsideDir, "characters", SHARED_CHAR_ID, "avatar.png"));
		expect(Buffer.from(asideAvatar).equals(Buffer.from(AVATAR_A))).toBe(true);
		// The live tree carries the staged folder under the SAME name (the
		// registry's mapping for the id keeps pointing there) with the
		// backup's bytes — the overwrite landed.
		expect(await target.stores.characterDirectory.resolve(SHARED_CHAR_ID)).toBe(SHARED_CHAR_ID);
		const liveAvatar = await readFile(join(target.dataDir, "characters", SHARED_CHAR_ID, "avatar.png"));
		expect(Buffer.from(liveAvatar).equals(Buffer.from(AVATAR_B))).toBe(true);
		// The overwrite's aside folder is the ONLY moved-aside folder: every
		// other operation landed fresh.
		expect(answer.mediaOpCount).toBe(2);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a landed merge leaves the hold idle and never staged — the gate completes the run as applied", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		const { outcome } = await runLiveMerge(target, "keep-both");
		// The merge LANDED (the outcome is on disk as applied)...
		expect(outcome?.status).toBe("applied");
		// ...and the hold read right after applyLiveMergeRestore resolves is
		// `idle` — never `staged`: the staging gate completed the run as
		// `applied`, so the hold stayed `applying` for the merge's own release
		// and passed through no staged state on the way.
		expect(getRestoreHold()).toBe("idle");
		// After the progress record ends (the finally's own order: the hold,
		// then the record) the hold is still `idle` — no lift timer armed
		// behind the release for a state that is not the merge's.
		expect(readRestoreProgressSnapshot().active).toBe(false);
		expect(getRestoreHold()).toBe("idle");
	}, SLOW_TEST_TIMEOUT_MS);

	it("keep-current: the thread bound to a backup-only branch skips, and the log line counts it", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		const logs: string[] = [];
		const { answer, outcome } = await runLiveMerge(target, "keep-current", { logMessages: logs });
		expect(answer.conflictPolicy).toBe("keep-current");
		// Only the backup-only character's media moves: the conflicted shared
		// character never arrives under keep-current.
		expect(answer.mediaOpCount).toBe(1);
		// The working database kept the TARGET chat and carries none of the
		// skipped rows: not the backup-only branch, not the thread family,
		// not the round.
		const raw = new Database(target.dbPath, { readonly: true });
		try {
			expect((raw.query("SELECT title FROM chats WHERE id = ?").get(CHAT_STAGE) as { title: string }).title).toBe("target chat title");
			expect((raw.query("SELECT COUNT(*) AS n FROM chat_branches WHERE id = ?").get(BRANCH_STAGE_B) as { n: number }).n).toBe(0);
			expect((raw.query("SELECT COUNT(*) AS n FROM experience_copilot_threads WHERE id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(0);
			expect((raw.query("SELECT COUNT(*) AS n FROM experience_copilot_messages WHERE thread_id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(0);
			expect((raw.query("SELECT COUNT(*) AS n FROM agent_thread_context_events WHERE thread_id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(0);
			expect((raw.query("SELECT COUNT(*) AS n FROM agent_review_rounds WHERE thread_id = ?").get(THREAD_STAGE) as { n: number }).n).toBe(0);
		} finally {
			raw.close();
		}
		// No silent skip: the applied log line carries the per-table counts
		// (the thread's family skips WITH it — one entity per root).
		const logLine = logs.find((m) => m.includes("merge-restore applied"));
		expect(logLine?.includes("skipped entities (experience_copilot_threads=1, agent_review_rounds=1)")).toBe(true);
		expect(logLine?.includes("skipped rows (none)")).toBe(true);
		expect(outcome?.status).toBe("applied");
	}, SLOW_TEST_TIMEOUT_MS);

	it("the restore point is written and verified BEFORE the merge writes, and the applying window opens before the restore point", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		// The packing seam observes the run from the restore-point write's real
		// boundary: at that moment the working database holds no arriving rows
		// (the engine has not written) and the hold is already `applying`.
		// The observations ride a holder object: a closure-assigned `let` is
		// control-flow-narrowed to its initializer at the read, and the
		// assertion would compare against the never-assigned `null` type.
		const observed: { rowsAtPacking: number | null; holdAtPacking: string | null } = { rowsAtPacking: null, holdAtPacking: null };
		const observingWriteArchive = async (archive: ReadableStream<Uint8Array>, destination: string): Promise<void> => {
			const raw = new Database(target.dbPath, { readonly: true });
			try {
				observed.rowsAtPacking = (raw.query("SELECT COUNT(*) AS n FROM characters WHERE name = ?").get(NEW_CHAR_NAME) as { n: number }).n;
			} finally {
				raw.close();
			}
			observed.holdAtPacking = getRestoreHold();
			await writeArchiveToFile(archive, destination);
		};

		await runLiveMerge(target, "keep-both", { writeArchive: observingWriteArchive });

		expect(observed.rowsAtPacking).toBe(0);
		expect(observed.holdAtPacking).toBe("applying");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a failing file operation is on the outcome by name, with the database already merged", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		let moves = 0;
		const failingMove = async (from: string, to: string): Promise<void> => {
			moves += 1;
			if (moves === 1 && to.includes(join("characters")) && from.includes("staging")) {
				throw new Error("fixture rename failure at the first media move");
			}
			await renameWithRetry(from, to);
		};

		const { answer, outcome } = await runLiveMerge(target, "keep-both", { moveOps: failingMove });

		// The rows landed (the engine's transaction is one) — the failure is a
		// FILE failure, never a database unwinding.
		const raw = new Database(target.dbPath, { readonly: true });
		try {
			expect((raw.query("SELECT COUNT(*) AS n FROM characters WHERE name = ?").get(NEW_CHAR_NAME) as { n: number }).n).toBe(1);
		} finally {
			raw.close();
		}
		// The outcome stays `applied` and names the failed operation — never a
		// clean answer over a failed operation. The OTHER operations landed.
		expect(outcome?.status).toBe("applied");
		expect(outcome?.failedFiles).toHaveLength(1);
		expect(outcome?.failedFiles?.[0]?.reason).toBe("fixture rename failure at the first media move");
		expect(outcome?.failedFiles?.[0]?.name).toMatch(/^characters\//);
		expect(answer.mediaOpCount + answer.fileOpCount).toBe(4);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a failed engine run leaves the working file and its rows as they were, releases the hold, and records nothing as applied", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		// The poison: the shared chat's config row on the SOURCE names a chat
		// that exists in NEITHER install — a genuinely broken backup that
		// passes validation (integrity checks do not read foreign keys). Under
		// «take from backup» the shared chat is REPLACED and its config row
		// arrives carrying the dangling reference — the engine's COMMIT fails
		// on it (the rollback test's poison shape, BR-13a's own).
		const rawSource = new Database(dbPathSource);
		rawSource.exec("PRAGMA foreign_keys = OFF");
		rawSource
			.query("INSERT INTO experience_chat_configs (id, chat_id, context_source_chat_id, created_at, updated_at) VALUES ('cfg-live-poison', ?, 'chat-live-nowhere', ?, ?)")
			.run(CHAT_STAGE, NOW_STAGE, NOW_STAGE);
		rawSource.close();

		// Close the target's client and settle the file: the R16 byte
		// comparison reads a SETTLED file (close first — the client's deferred
		// close checkpoints the WAL — then the synchronous GC release, then
		// the checkpoint through a raw connection). The run's resolve seams
		// are never consulted: a failed engine never reaches the derivation.
		target.stores.db.$client.close();
		Bun.gc(true);
		await settleDb(target.dbPath);
		const beforeBytes = new Uint8Array(await readFile(target.dbPath));
		let caught: unknown = null;
		try {
			await runLiveMerge(target, "take-backup");
		} catch (error) {
			caught = error;
		}
		expect(isDomainError(caught)).toBe(true);
		const error = caught as DomainError;
		expect(error.kind).toBe("Unprocessable");
		expect(error.details?.reason).toBe("merge_apply_failed");
		// The working file is byte-identical to its settled state, and its
		// rows are unchanged: nothing of the merge landed.
		await settleDb(target.dbPath);
		const afterBytes = new Uint8Array(await readFile(target.dbPath));
		expect(Buffer.from(afterBytes).equals(Buffer.from(beforeBytes))).toBe(true);
		// Nothing was recorded as applied — no outcome file, no marker — and
		// the hold is released (also when the run throws).
		expect(await stat(pendingRestoreResultPath(target.dataDir)).then(() => true, () => false)).toBe(false);
		expect(await stat(pendingRestoreMarkerPath(target.dataDir)).then(() => true, () => false)).toBe(false);
		expect(getRestoreHold()).toBe("idle");
		// The restore point written BEFORE the engine run stays — a verified
		// copy of the pre-merge state, where a replace can use it.
		expect((await readdir(join(target.dataDir, "backups"))).some((name) => name.startsWith("pre-restore-"))).toBe(true);
		// The poison leaves the source install: the later tests archive it
		// fresh and must see a clean backup.
		const rawCleanup = new Database(dbPathSource);
		rawCleanup.query("DELETE FROM experience_chat_configs WHERE id = ?").run("cfg-live-poison");
		rawCleanup.close();
		target.stores = await createStoreContainer(target.dbPath, target.dataDir);
	}, SLOW_TEST_TIMEOUT_MS);

	it("the second busy answer refuses a run that started during the validation — the named Conflict, nothing merged", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		// The busy seam flips AFTER the validation's first room ask (a run that
		// started while the validation worked) and records the hold at the
		// read: the refusal must fire under `applying`, before the restore
		// point, before the write.
		let probes = 0;
		// The holder object defeats the closure-narrowing a plain `let` would
		// suffer (the read would be narrowed to the initializer's `null`).
		const observed: { holdAtBusyRead: string | null } = { holdAtBusyRead: null };
		const lateBusy = (): boolean => {
			observed.holdAtBusyRead = getRestoreHold();
			return probes >= 1;
		};
		const statFree: StatFreeBytes = async () => {
			probes += 1;
			return Number.MAX_SAFE_INTEGER;
		};

		let caught: unknown = null;
		try {
			await runLiveMerge(target, "keep-both", { isBusy: lateBusy, statFree });
		} catch (error) {
			caught = error;
		}
		expect(isDomainError(caught)).toBe(true);
		const error = caught as DomainError;
		expect(error.kind).toBe("Conflict");
		expect(error.details?.reason).toBe("merge_while_busy");
		// The refusal fired under `applying` (the 503 window had opened) — and
		// the hold is released afterwards.
		expect(observed.holdAtBusyRead).toBe("applying");
		expect(getRestoreHold()).toBe("idle");
		// Nothing merged, nothing written: no restore point, no outcome, no
		// marker, the validation's probes ran (the run reached the gate).
		expect(probes).toBeGreaterThanOrEqual(1);
		expect((await readdir(join(target.dataDir, "backups"))).some((name) => name.startsWith("pre-restore-"))).toBe(false);
		expect(await stat(pendingRestoreResultPath(target.dataDir)).then(() => true, () => false)).toBe(false);
		expect(await stat(pendingRestoreMarkerPath(target.dataDir)).then(() => true, () => false)).toBe(false);
		const raw = new Database(target.dbPath, { readonly: true });
		try {
			expect((raw.query("SELECT COUNT(*) AS n FROM characters WHERE name = ?").get(NEW_CHAR_NAME) as { n: number }).n).toBe(0);
		} finally {
			raw.close();
		}
	}, SLOW_TEST_TIMEOUT_MS);

	it("a volume without room refuses the merge before the archive extracts (RV-5b)", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		let caught: unknown = null;
		try {
			await runLiveMerge(target, "keep-current", { statFree: async () => 0 });
		} catch (error) {
			caught = error;
		}
		expect(isDomainError(caught)).toBe(true);
		const error = caught as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.requiredBytes).toBeGreaterThan(0);
		// The refusal fired before the archive's first entry was written: no
		// restore point, no outcome, no marker; the hold is released.
		expect((await readdir(join(target.dataDir, "backups"))).some((name) => name.startsWith("pre-restore-"))).toBe(false);
		expect(await stat(pendingRestoreResultPath(target.dataDir)).then(() => true, () => false)).toBe(false);
		expect(await stat(pendingRestoreMarkerPath(target.dataDir)).then(() => true, () => false)).toBe(false);
		expect(getRestoreHold()).toBe("idle");
	}, SLOW_TEST_TIMEOUT_MS);
});

// ── OF-13: the live merge's progress record ──────────────────────────────────
//
// The live apply reports the validation's four steps, then the restore
// point, its retention, the merge itself and the arranging of the files.
// The room asks (the volume probe the validation and the restore-point
// read-back ask through) sit at the step boundaries, so a statFree that
// records the snapshot at every ask yields the deterministic trail — no
// parking, no sleeps.

/** A statFree seam that records the progress snapshot at every room ask
 *  (and always answers "plenty"), for the trail assertions below. */
function stepTrail(): { statFree: StatFreeBytes; trail: RestoreProgressSnapshot[] } {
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

/** The list a live merge declares: the validation's four (WITH the merge
 *  analysis), then the restore point, its retention, the merge, the
 *  arranging of the files. */
const LIVE_MERGE_DECLARED_STEPS: RestoreProgressStep[] = [
	"extract",
	"checks",
	"database",
	"merge-analysis",
	"restore-point",
	"retention",
	"merge",
	"media-ops",
];

describe("the live merge's progress record (OF-13)", () => {
	it("declares the live merge's eight steps, reports the validation's four and the restore point — and ends inactive, never staged", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		const { statFree, trail } = stepTrail();
		await runLiveMerge(target, "keep-both", { statFree });

		// The asks sit at: the incoming validation's extraction, its DB
		// inspection copy, its merge-analysis copy, and the restore-point
		// read-back's own two (its reports are NOT heard — the phase is
		// already staging). The merged-copy ask left with the staged copy.
		expect(trail.map(runningStepOf)).toEqual([
			"extract",
			"database",
			"merge-analysis",
			"restore-point",
			"restore-point",
		]);
		// The list is the server's: the live merge's own eight steps, in its
		// declared order, no other step on it — and NO entry carries the old
		// `repeated` flag any more (BR-13c removed it end to end).
		expect(trail[0]!.steps).toEqual(LIVE_MERGE_DECLARED_STEPS.map((step, index) => ({
			step,
			state: index === 0 ? "running" : "waiting",
			share: null,
		})));
		expect(trail[0]).toMatchObject({ active: true, staged: false, operation: "upload", mode: "merge", phase: "validating" });
		expect(typeof trail[0]?.elapsedMs).toBe("number");
		// The restore-point ask — the staging phase's first step; the four
		// validation steps are done, the restore point runs, three steps wait.
		expect(trail[3]).toMatchObject({ active: true, staged: false, operation: "upload", mode: "merge", phase: "staging" });
		expect(runningStepOf(trail[3]!)).toBe("restore-point");
		expect(trail[3]!.steps.filter((entry) => entry.state === "done").map((entry) => entry.step)).toEqual(["extract", "checks", "database", "merge-analysis"]);
		// The apply settled: the record is cleared and the hold is idle — the
		// snapshot is inactive, never the staged one (no exit follows).
		expect(readRestoreProgressSnapshot()).toEqual({
			active: false,
			staged: false,
			operation: null,
			mode: null,
			phase: null,
			elapsedMs: null,
			steps: [],
		});
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("the live merge's library-changed signal (BR-13d)", () => {
	it("a landed merge notifies exactly once, while the hold still refuses every write", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		// The listener observes from inside the signal: the source, the hold's
		// state at the moment the holders drop (still `applying` — the release
		// must wait for them), and the call count (exactly once).
		const observed: { calls: string[]; holds: string[] } = { calls: [], holds: [] };
		const off = onLibraryChanged("chatOrder", (source) => {
			observed.calls.push(source);
			observed.holds.push(getRestoreHold());
		});
		try {
			await runLiveMerge(target, "keep-both");
		} finally {
			off();
		}
		expect(observed.calls).toEqual(["merge"]);
		expect(observed.holds).toEqual(["applying"]);
		// After the notify the release happened: the merge's finally owns it.
		expect(getRestoreHold()).toBe("idle");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a refused merge — the busy answer — does not notify", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		let calls = 0;
		const off = onLibraryChanged("chatOrder", () => {
			calls += 1;
		});
		let caught: unknown = null;
		try {
			await runLiveMerge(target, "keep-both", { isBusy: () => true });
		} catch (error) {
			caught = error;
		} finally {
			off();
		}
		expect(isDomainError(caught)).toBe(true);
		expect(calls).toBe(0);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a failed merge — a run that dies before the writes complete — does not notify", async () => {
		const target = await makeTarget("vt-live-merge-target-");
		let calls = 0;
		const off = onLibraryChanged("chatOrder", () => {
			calls += 1;
		});
		const failingWriteArchive = async (): Promise<void> => {
			throw new Error("fixture archive failure before any write");
		};
		let caught: unknown = null;
		try {
			await runLiveMerge(target, "keep-both", { writeArchive: failingWriteArchive });
		} catch (error) {
			caught = error;
		} finally {
			off();
		}
		expect(caught).toBeInstanceOf(Error);
		expect(calls).toBe(0);
		// The failure released the hold — the finally is the only exit.
		expect(getRestoreHold()).toBe("idle");
	}, SLOW_TEST_TIMEOUT_MS);
});
