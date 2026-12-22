/**
 * RV-10_file_swap tests — the start-up hook's merge FILE-ONLY content
 * operations (user themes, the file-backed skill libraries) land WITH the
 * merged database: all of them or none, the prior files kept recoverable,
 * and an interrupted swap converging on the next start (DATA_BACKUP_RESTORE_
 * PLAN wave 9, item 10, over RV-9's file plan).
 *
 * BR-13c: no flow writes a fresh merge marker any more (the live merge
 * applies in place), so the hook's merge-marker mechanics are pinned on
 * HAND-BUILT markers — the shape an older build's staging wrote, exactly
 * what the hook must keep applying. The staged files are placed by hand in
 * a real extraction layout, the staged database is the source install's own
 * file (settled first — R16: a copied WAL store file must not miss rows),
 * and the restore point where the fallback needs one is a REAL archive of
 * the target built by the landed creator.
 *
 * The scenarios, each on real files in temp data roots through the REAL
 * hook (applyPendingRestore — the marker is hand-written, except where a
 * test deliberately corrupts or rewinds it):
 *   - the applied merge lands the chosen files with the swapped database,
 *     preserving every unrelated file, under every policy (insert;
 *     keep-both's collision-resolved fresh ids; take-backup's overwrite
 *     with the prior file recoverable in the replaced folder);
 *   - a failure at a later file move rolls the DATABASE back with the files
 *     (all of them or none) — and a failure at the aside move leaves the
 *     current file intact;
 *   - a kill at the first move, in the middle and after the last move is
 *     reconciled and converged by the next start (the durable journal);
 *   - the gate refuses a malformed or crafted file op (never removes the
 *     marker) and merge fields on a replace marker.
 *
 * (The STAGING-side derivation pins moved to live-merge-restore.test.ts with
 * BR-13c — the live apply derives and lands the same ops without a marker.)
 *
 * Fixture discipline is the merge suites': two installs per case (a source
 * whose database becomes the staged set, a target that swaps), FILE-backed
 * template DBs forced into DELETE mode with the clients CLOSED at fixture
 * build (the journal facts captured then — no open handle anywhere near the
 * hook's renames), injected `rename` seam for the named failures, injected
 * log (the console untouched), mkdtemp `vt-merge-file-swap-` roots (the
 * preloads sweep them).
 */
import { describe, expect, it, beforeEach, afterEach, afterAll } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { CHARACTER_IDENTITY_FILE, chatBranches, chats as chatsTable, characters as charactersTable, createStoreContainer, renameWithRetry, type StoreContainer } from "@vibe-tavern/db";
import { createVtBackup, SNAPSHOT_ARCHIVE_NAME } from "../src/domain/backup/backup-service.js";
import { writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { pendingRestoreMarkerPath, writeMarker, type PendingMergeFileOp, type PendingRestoreMarker } from "../src/domain/backup/restore-service.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { contentDigestOf } from "../src/server/pending-restore-reconcile.js";
import { applyPendingRestore, pendingRestoreResultPath, type PendingRestoreOutcome, type PendingRestoreResult } from "../src/server/pending-restore.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";

const VT_VERSION = "1.5.2-test";
const SLOW_TEST_TIMEOUT_MS = 30_000;
const FIXED_NOW = new Date("2026-12-13T12:00:00.000Z");
/** The replaced folder NAME the gate's own pattern accepts (the sibling
 *  suites' stamp idiom) — the hand-built interrupted states use it. */
const FIXED_STAMP = FIXED_NOW.toISOString().replace(/[:.]/g, "-");

const CHAR_ID = "char-file-swap";
const CHAT_ID = "chat-file-swap";
const BRANCH_ID = "branch-file-swap";
/** The media fixtures' folder names: the overwrite op's live folder, and
 *  the kept character whose local-only file the extras walk must never
 *  sweep (a merge touches only its own items). */
const SHARED_CHAR_DIR = "char-media-shared";
const KEPT_CHAR_DIR = "char-media-kept";

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

interface InstallFixture {
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
	readonly readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;
}

/**
 * One minimal install: the template schema, one character row and one chat
 * row (same ids on both sides; the chat TITLE diverges per tag, so a
 * take-backup merge's database swap is observable row-side and a rollback
 * proves the old database came back whole). The store client is CLOSED at
 * fixture build — the journal facts are captured first — so no handle exists
 * near the staged copies or the hook's renames.
 */
async function makeInstall(tag: "A" | "B"): Promise<InstallFixture> {
	const dataDir = join(await mkdtemp(join(tmpdir(), "vt-merge-file-swap-")), "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	await mkdir(join(dataDir, "backups"), { recursive: true });
	const stores: StoreContainer = await createStoreContainer(dbPath, dataDir);
	stores.db.$client.exec("PRAGMA journal_mode = DELETE");
	const now = new Date().toISOString();
	stores.db.insert(charactersTable).values({ id: CHAR_ID, name: `Character-${tag}`, description: "", createdAt: now, updatedAt: now }).run();
	stores.db
		.insert(chatsTable)
		.values({ id: CHAT_ID, characterId: CHAR_ID, personaId: null, activeBranchId: BRANCH_ID, promptPresetId: null, title: `title of ${tag}`, createdAt: now, updatedAt: now })
		.run();
	stores.db.insert(chatBranches).values({ id: BRANCH_ID, chatId: CHAT_ID, parentBranchId: null, label: BRANCH_ID, createdAt: now }).run();
	const journalRows = stores.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
	const journalFacts: RunningMigrationJournal = {
		lastCreatedAt: Number(journalRows.at(-1)?.created_at ?? 0),
		appliedMigrationCount: journalRows.length,
	};
	stores.db.$client.close();
	return {
		dataDir,
		dbPath,
		backupsDir: join(dataDir, "backups"),
		stagingRoot: join(dataDir, "backups", "staging"),
		readRunningMigrationJournal: async (): Promise<RunningMigrationJournal> => journalFacts,
	};
}

async function writeTheme(dataDir: string, id: string, body: string): Promise<void> {
	await mkdir(join(dataDir, "themes"), { recursive: true });
	await writeFile(join(dataDir, "themes", `${id}.css`), body);
}

async function writeSkill(dataDir: string, root: string, id: string, files: Readonly<Record<string, string>>): Promise<void> {
	for (const [relativePath, body] of Object.entries(files)) {
		const absolutePath = join(dataDir, ...root.split("/"), id, ...relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await writeFile(absolutePath, body);
	}
}

async function readLiveTitle(target: InstallFixture): Promise<string> {
	const db = new Database(target.dbPath, { readonly: true });
	try {
		return (db.query("SELECT title FROM chats WHERE id = ?").get(CHAT_ID) as { title: string }).title;
	} finally {
		db.close();
	}
}

async function readResult(target: InstallFixture): Promise<PendingRestoreResult> {
	return JSON.parse(await readFile(pendingRestoreResultPath(target.dataDir), "utf8")) as PendingRestoreResult;
}

/** The staged file copies a hand-built marker names: one entry per
 *  extraction-relative path and its bytes. */
type StagedFiles = readonly { readonly relativePath: string; readonly body: string }[];

/**
 * Write ONE hand-built merge marker (BR-13c: no flow writes a fresh merge
 * marker any more — this is the shape an older build's staging wrote, which
 * the hook must keep applying) with a real extraction layout: the staged
 * files placed at their extraction-relative paths, the staged database the
 * source install's own file (settled first — R16: a copied WAL store file
 * must not miss rows). `restorePoint`, when given, names a REAL archive the
 * caller built (the rollback fallback's source); without one the marker
 * takes the recovery form (`origin: "recovery"`, `restorePoint: null` — the
 * shape whose swap is unchanged).
 */
async function stageManual(
	target: InstallFixture,
	sourceDbPath: string,
	stagedFiles: StagedFiles,
	fileOps: readonly PendingMergeFileOp[],
	options: { restorePoint?: string; conflictPolicy?: "keep-current" | "take-backup" | "keep-both"; mediaOps?: PendingRestoreMarker["mediaOps"] } = {},
): Promise<PendingRestoreMarker> {
	// The source file is settled before it is copied (R16): a drizzle
	// client's close() is deferred, so the checkpoint into the main file
	// must not be left to the collector.
	const settle = new Database(sourceDbPath);
	settle.run("PRAGMA wal_checkpoint(TRUNCATE)");
	settle.close();
	const uploadId = randomUUID();
	const extractionDir = join(target.dataDir, "backups", "staging", uploadId, "extracted");
	for (const file of stagedFiles) {
		const absolutePath = join(extractionDir, ...file.relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await writeFile(absolutePath, file.body);
	}
	await copyFile(sourceDbPath, join(extractionDir, SNAPSHOT_ARCHIVE_NAME));
	const marker: PendingRestoreMarker = {
		markerVersion: 1,
		mode: "merge",
		kind: "full",
		conflictPolicy: options.conflictPolicy ?? "keep-current",
		uploadId,
		extractionDir: `backups/staging/${uploadId}/extracted`,
		rootPrefix: "",
		restorePoint: options.restorePoint ?? null,
		...(options.restorePoint === undefined ? { origin: "recovery" as const } : {}),
		...(options.mediaOps !== undefined ? { mediaOps: options.mediaOps } : {}),
		fileOps,
		nonce: `fixture-nonce-${uploadId}`,
		stagedAt: FIXED_NOW.toISOString(),
		staged: [SNAPSHOT_ARCHIVE_NAME],
	};
	await writeMarker(target.dataDir, target.backupsDir, marker);
	return marker;
}

/** The closed handles of the fixture DBs must be gone before a hook run
 *  renames the live DB (the sibling suites' synchronous-GC release). */
function releaseClosedDbHandles(): void {
	Bun.gc(true);
}

/**
 * A REAL restore point of the target's current state, built by the landed
 * creator and named by the gate's own pattern — the rollback fallback's
 * source (and the reconcile's old-bytes evidence) for the hand-built
 * markers that carry one.
 */
async function writeRestorePointFixture(target: InstallFixture): Promise<string> {
	const created = await createVtBackup({ dataDir: target.dataDir, dbPath: target.dbPath, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
	const restorePointName = `pre-restore-2026-12-13T12-00-00-000Z.vtbackup`;
	await writeArchiveToFile(created.archive, join(target.backupsDir, restorePointName));
	return restorePointName;
}

function runHook(target: InstallFixture, overrides: { rename?: (from: string, to: string) => Promise<void> } = {}): Promise<PendingRestoreOutcome> {
	releaseClosedDbHandles();
	return applyPendingRestore({ dataDir: target.dataDir, dbPath: target.dbPath, log: () => {}, now: () => FIXED_NOW, ...overrides });
}

/** Narrow a hook outcome to its recorded form (the sibling suites' idiom). */
function expectRecorded(outcome: PendingRestoreOutcome): asserts outcome is PendingRestoreResult {
	if (outcome.status === "no-marker") throw new Error("unexpected no-marker outcome");
}

async function assertFileBytes(path: string, expected: string): Promise<void> {
	const bytes = await readFile(path);
	expect(bytes.toString("utf8")).toBe(expected);
}

const SOURCE_THEME = "/* source fresh theme */\n";
const TARGET_THEME = "/* target local theme */\n";
const SKILL_FILES = {
	"SKILL.md": "---\nname: fresh-skill\ndescription: staged\n---\n\nbody\n",
	"lib/deep.js": "export const deep = 'staged-inner-structure';\n",
};

// The restore hold (RV-6) is process-global: every test starts from idle and
// the file ends clean.
beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("merge file hook — applied", () => {
	it("lands the chosen theme and skill with the swapped database; unrelated files stay", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeTheme(target.dataDir, "local-theme", TARGET_THEME);
		await writeFile(join(target.dataDir, "local-only.txt"), "target local\n");
		await writeTheme(source.dataDir, "fresh-theme", SOURCE_THEME);
		await writeSkill(source.dataDir, "coauthor/skills", "fresh-skill", SKILL_FILES);

		// The staged database (the source's own file) makes the DATABASE swap
		// observable row-side (the live title becomes the source's).
		const marker = await stageManual(
			target,
			source.dbPath,
			[
				{ relativePath: "themes/fresh-theme.css", body: SOURCE_THEME },
				{ relativePath: "coauthor/skills/fresh-skill/SKILL.md", body: SKILL_FILES["SKILL.md"] ?? "" },
				{ relativePath: "coauthor/skills/fresh-skill/lib/deep.js", body: SKILL_FILES["lib/deep.js"] ?? "" },
			],
			[
				{ kind: "theme", root: "themes", fromName: "fresh-theme.css", toName: "fresh-theme.css" },
				{ kind: "skill", root: "coauthor/skills", fromName: "fresh-skill", toName: "fresh-skill" },
			],
		);
		const outcome = await runHook(target);

		expect(outcome.status).toBe("applied");
		expectRecorded(outcome);
		expect(outcome.mode).toBe("merge");
		// The DB item + both file ops.
		expect(outcome.appliedCount).toBe(3);
		// The theme and the NESTED skill structure landed with the swapped DB.
		await assertFileBytes(join(target.dataDir, "themes", "fresh-theme.css"), SOURCE_THEME);
		await assertFileBytes(join(target.dataDir, "coauthor", "skills", "fresh-skill", "SKILL.md"), SKILL_FILES["SKILL.md"] ?? "");
		await assertFileBytes(join(target.dataDir, "coauthor", "skills", "fresh-skill", "lib", "deep.js"), SKILL_FILES["lib/deep.js"] ?? "");
		// The staged database itself swapped in.
		expect(await readLiveTitle(target)).toBe("title of A");
		// Unrelated files: the target's own theme in the same root, its local
		// top-level file — untouched (a merge touches only its own items).
		await assertFileBytes(join(target.dataDir, "themes", "local-theme.css"), TARGET_THEME);
		await assertFileBytes(join(target.dataDir, "local-only.txt"), "target local\n");
		// The marker is gone; the result records the applied merge.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect((await readResult(target)).status).toBe("applied");
		expect(marker.nonce.length).toBeGreaterThan(0);
	}, SLOW_TEST_TIMEOUT_MS);

	it("keep-both's fresh ids land beside the current files: both sides kept", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeTheme(target.dataDir, "shared-item", "/* target shared */\n");
		await writeSkill(target.dataDir, "coauthor/skills", "shared-skill", { "SKILL.md": "target skill body\n", "lib/deep.js": "target deep\n" });

		// The marker an older build's keep-both staging wrote: the re-id'd
		// items' `toName` carries the fresh collision-resolved ids.
		await stageManual(
			target,
			source.dbPath,
			[
				{ relativePath: "themes/shared-item.css", body: "/* backup shared */\n" },
				{ relativePath: "coauthor/skills/shared-skill/SKILL.md", body: "backup skill body\n" },
				{ relativePath: "coauthor/skills/shared-skill/nested/inner.md", body: "backup inner\n" },
			],
			[
				{ kind: "theme", root: "themes", fromName: "shared-item.css", toName: "shared-item-2.css" },
				{ kind: "skill", root: "coauthor/skills", fromName: "shared-skill", toName: "shared-skill-2" },
			],
			{ conflictPolicy: "keep-both" },
		);
		const outcome = await runHook(target);

		expect(outcome.status).toBe("applied");
		// The current side is intact under its own names.
		await assertFileBytes(join(target.dataDir, "themes", "shared-item.css"), "/* target shared */\n");
		await assertFileBytes(join(target.dataDir, "coauthor", "skills", "shared-skill", "SKILL.md"), "target skill body\n");
		// The backup's copies arrived under the fresh collision-resolved ids,
		// the skill with its nested inner structure.
		await assertFileBytes(join(target.dataDir, "themes", "shared-item-2.css"), "/* backup shared */\n");
		await assertFileBytes(join(target.dataDir, "coauthor", "skills", "shared-skill-2", "SKILL.md"), "backup skill body\n");
		await assertFileBytes(join(target.dataDir, "coauthor", "skills", "shared-skill-2", "nested", "inner.md"), "backup inner\n");
	}, SLOW_TEST_TIMEOUT_MS);

	it("take-backup overwrites: the current file moves aside whole and stays recoverable", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeTheme(target.dataDir, "overwritten-theme", TARGET_THEME);
		await writeTheme(source.dataDir, "overwritten-theme", SOURCE_THEME);

		await stageManual(
			target,
			source.dbPath,
			[{ relativePath: "themes/overwritten-theme.css", body: SOURCE_THEME }],
			[{ kind: "theme", root: "themes", fromName: "overwritten-theme.css", toName: "overwritten-theme.css" }],
		);
		const outcome = await runHook(target);

		expect(outcome.status).toBe("applied");
		expectRecorded(outcome);
		// The backup's bytes are live.
		await assertFileBytes(join(target.dataDir, "themes", "overwritten-theme.css"), SOURCE_THEME);
		// The prior file moved aside whole — recoverable in the replaced
		// folder the outcome names.
		const asidePath = join(target.backupsDir, outcome.movedAsideDir ?? "", "themes", "overwritten-theme.css");
		expect(outcome.movedAsideDir).toBeTruthy();
		await assertFileBytes(asidePath, TARGET_THEME);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("merge hook — the media operations on a hand-built marker", () => {
	/** The live media tree an overwrite op targets: a character folder with
	 *  its avatar and identity file (the production post-change shape). */
	async function writeLiveCharacter(dataDir: string, dirName: string, avatar: string): Promise<void> {
		await mkdir(join(dataDir, "characters", dirName), { recursive: true });
		await writeFile(join(dataDir, "characters", dirName, "avatar.png"), avatar);
		await writeFile(join(dataDir, "characters", dirName, CHARACTER_IDENTITY_FILE), `${dirName}\n`);
	}

	it("applies the merged database and its own media items only: the extras walk never runs", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		// The kept character's local-only file no merge ever brings — the
		// extras walk would sweep it aside; a merge touches only its items.
		await writeLiveCharacter(target.dataDir, KEPT_CHAR_DIR, "kept avatar\n");
		await writeFile(join(target.dataDir, "characters", KEPT_CHAR_DIR, "gallery-local.png"), "local only\n");

		await stageManual(
			target,
			source.dbPath,
			[
				{ relativePath: "characters/arriving-one/avatar.png", body: "arriving avatar\n" },
				{ relativePath: "characters/arriving-one/" + CHARACTER_IDENTITY_FILE, body: "arriving-one\n" },
			],
			[],
			{ mediaOps: [{ kind: "entity-folder", folder: "characters", fromName: "arriving-one", toName: "arriving-one" }] },
		);
		const outcome = await runHook(target);

		expect(outcome.status).toBe("applied");
		expectRecorded(outcome);
		expect(outcome.mode).toBe("merge");
		// The DB item + the one media folder.
		expect(outcome.appliedCount).toBe(2);
		// The arriving folder landed whole — its identity file rode the
		// rename, so the registry resolves the id to it.
		expect(await readFile(join(target.dataDir, "characters", "arriving-one", "avatar.png"), "utf8")).toBe("arriving avatar\n");
		expect(await readFile(join(target.dataDir, "characters", "arriving-one", CHARACTER_IDENTITY_FILE), "utf8")).toBe("arriving-one\n");
		// The kept folder is untouched — including its local-only file.
		expect(await readFile(join(target.dataDir, "characters", KEPT_CHAR_DIR, "avatar.png"), "utf8")).toBe("kept avatar\n");
		expect(await readFile(join(target.dataDir, "characters", KEPT_CHAR_DIR, "gallery-local.png"), "utf8")).toBe("local only\n");
		// The marker is gone; the result records the applied merge.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect((await readResult(target)).status).toBe("applied");
	}, SLOW_TEST_TIMEOUT_MS);

	it("an aside-move failure on a media entity-folder op rolls back cleanly — nothing has moved, nothing is undone", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeLiveCharacter(target.dataDir, SHARED_CHAR_DIR, "live avatar\n");

		await stageManual(
			target,
			source.dbPath,
			[{ relativePath: `characters/${SHARED_CHAR_DIR}/avatar.png`, body: "staged avatar\n" }],
			[],
			{ mediaOps: [{ kind: "entity-folder", folder: "characters", fromName: SHARED_CHAR_DIR, toName: SHARED_CHAR_DIR }] },
		);
		const outcome = await runHook(target, {
			rename: async (from, to) => {
				// Fail exactly the ASIDE move (its source is the live tree, its
				// destination the replaced folder) — nothing has moved yet.
				if (from.includes(join("characters", SHARED_CHAR_DIR)) && to.includes("replaced-")) {
					throw new Error("fixture rename failure at the media aside move");
				}
				await renameWithRetry(from, to);
			},
		});

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		// The live folder is intact under its own name with its original bytes.
		expect(await readFile(join(target.dataDir, "characters", SHARED_CHAR_DIR, "avatar.png"), "utf8")).toBe("live avatar\n");
		// Clean rollback: marker gone, result says so.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect((await readResult(target)).status).toBe("rolled-back");
	}, SLOW_TEST_TIMEOUT_MS);

	it("rolls the whole swap back when a media move fails mid-swap", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");

		await stageManual(
			target,
			source.dbPath,
			[
				{ relativePath: "characters/arriving-one/avatar.png", body: "arriving avatar\n" },
				{ relativePath: "characters/arriving-two/avatar.png", body: "second avatar\n" },
			],
			[],
			{ mediaOps: [
				{ kind: "entity-folder", folder: "characters", fromName: "arriving-one", toName: "arriving-one" },
				{ kind: "entity-folder", folder: "characters", fromName: "arriving-two", toName: "arriving-two" },
			] },
		);
		const outcome = await runHook(target, {
			rename: async (from, to) => {
				// Fail exactly the FIRST media folder move (into characters/).
				if (to.includes(join("characters", "arriving-one"))) {
					throw new Error("fixture rename failure");
				}
				await renameWithRetry(from, to);
			},
		});

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		// The live database is the ORIGINAL one again (the staged DB swapped
		// in was the source's own file — the old title is live again).
		expect(await readLiveTitle(target)).toBe("title of B");
		// The landed folder returned to absence; nothing half-applied stands.
		expect(await exists(join(target.dataDir, "characters", "arriving-one"))).toBe(false);
		expect(await exists(join(target.dataDir, "characters", "arriving-two"))).toBe(false);
		// The marker is gone (a clean rollback), the result says so.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.mode).toBe("merge");
	}, SLOW_TEST_TIMEOUT_MS);

	it("restores a live folder its aside already moved when the into-place rename fails", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeLiveCharacter(target.dataDir, SHARED_CHAR_DIR, "live avatar\n");

		await stageManual(
			target,
			source.dbPath,
			[
				{ relativePath: `characters/${SHARED_CHAR_DIR}/avatar.png`, body: "staged avatar\n" },
				{ relativePath: "characters/arriving-one/avatar.png", body: "arriving avatar\n" },
			],
			[],
			{ mediaOps: [
				{ kind: "entity-folder", folder: "characters", fromName: SHARED_CHAR_DIR, toName: SHARED_CHAR_DIR },
				{ kind: "entity-folder", folder: "characters", fromName: "arriving-one", toName: "arriving-one" },
			] },
		);
		const markerProbe = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf8")) as PendingRestoreMarker;
		const extractionRel = markerProbe.extractionDir;
		const outcome = await runHook(target, {
			rename: async (from, to) => {
				// Fail exactly the into-place rename of the OVERWRITE op: its
				// source is inside this extraction, its destination the live
				// characters folder. The aside move of the same op (source:
				// the live tree) and the rollback's own restore (source: the
				// replaced folder) both pass the seam.
				if (to.includes(join("characters", SHARED_CHAR_DIR)) && from.includes(join(...extractionRel.split("/")))) {
					throw new Error("fixture rename failure");
				}
				await renameWithRetry(from, to);
			},
		});

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		// The live folder is BACK under its pre-merge name with its original
		// bytes — the pre-merge state, not a deleted folder behind a
		// "rolled-back" answer.
		expect(await readFile(join(target.dataDir, "characters", SHARED_CHAR_DIR, "avatar.png"), "utf8")).toBe("live avatar\n");
		// The op that had ALREADY completed before the failure (the arriving
		// folder, which had no live content to move aside) rolled back to the
		// pre-merge absence: its folder is gone from the live tree.
		expect(await exists(join(target.dataDir, "characters", "arriving-one"))).toBe(false);
		// The live database is the ORIGINAL one again.
		expect(await readLiveTitle(target)).toBe("title of B");
		// The marker is gone (a clean rollback), the result says so.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect((await readResult(target)).status).toBe("rolled-back");
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("merge file hook — rollback", () => {
	it("a failure at a later file move rolls the database back with the files — all of them or none", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const SECOND_SKILL = { "SKILL.md": "second\n" };
		const SIDE_SKILL = { "SKILL.md": "side\n" };
		await writeSkill(source.dataDir, "coauthor/skills", "second-skill", SECOND_SKILL);
		await writeSkill(source.dataDir, "agent-sidechat/skills", "side-skill", SIDE_SKILL);

		await stageManual(
			target,
			source.dbPath,
			[
				{ relativePath: "themes/fresh-theme.css", body: SOURCE_THEME },
				{ relativePath: "coauthor/skills/fresh-skill/SKILL.md", body: SKILL_FILES["SKILL.md"] ?? "" },
				{ relativePath: "coauthor/skills/fresh-skill/lib/deep.js", body: SKILL_FILES["lib/deep.js"] ?? "" },
				{ relativePath: "coauthor/skills/second-skill/SKILL.md", body: SECOND_SKILL["SKILL.md"] ?? "" },
				{ relativePath: "agent-sidechat/skills/side-skill/SKILL.md", body: SIDE_SKILL["SKILL.md"] ?? "" },
			],
			[
				{ kind: "theme", root: "themes", fromName: "fresh-theme.css", toName: "fresh-theme.css" },
				{ kind: "skill", root: "coauthor/skills", fromName: "fresh-skill", toName: "fresh-skill" },
				{ kind: "skill", root: "coauthor/skills", fromName: "second-skill", toName: "second-skill" },
				{ kind: "skill", root: "agent-sidechat/skills", fromName: "side-skill", toName: "side-skill" },
			],
		);
		// Fail the into-place move of the THIRD op (second-skill): the theme
		// and fresh-skill have already landed by then.
		const outcome = await runHook(target, {
			rename: async (from, to) => {
				if (to.includes(join("coauthor", "skills", "second-skill")) && from.includes("staging")) {
					throw new Error("fixture rename failure at a file op");
				}
				await renameWithRetry(from, to);
			},
		});

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		// Every landed file op is undone: the inserts return to absence.
		expect(await exists(join(target.dataDir, "themes", "fresh-theme.css"))).toBe(false);
		expect(await exists(join(target.dataDir, "coauthor", "skills", "fresh-skill"))).toBe(false);
		expect(await exists(join(target.dataDir, "coauthor", "skills", "second-skill"))).toBe(false);
		expect(await exists(join(target.dataDir, "agent-sidechat", "skills", "side-skill"))).toBe(false);
		// The database rolled back with them — the OLD title is live again.
		expect(await readLiveTitle(target)).toBe("title of B");
		// Clean rollback: marker gone, result says so.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.mode).toBe("merge");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a failure at a file op's aside move leaves the current file exactly as it was", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeTheme(target.dataDir, "overwritten-theme", TARGET_THEME);
		await writeTheme(source.dataDir, "overwritten-theme", SOURCE_THEME);

		await stageManual(
			target,
			source.dbPath,
			[{ relativePath: "themes/overwritten-theme.css", body: SOURCE_THEME }],
			[{ kind: "theme", root: "themes", fromName: "overwritten-theme.css", toName: "overwritten-theme.css" }],
		);
		const outcome = await runHook(target, {
			rename: async (from, to) => {
				// Fail exactly the ASIDE move (its source is the live tree, its
				// destination the replaced folder) of the theme op — nothing has
				// moved yet.
				if (from.includes(join("themes", "overwritten-theme.css")) && to.includes("replaced-")) {
					throw new Error("fixture rename failure at the aside move");
				}
				await renameWithRetry(from, to);
			},
		});

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		await assertFileBytes(join(target.dataDir, "themes", "overwritten-theme.css"), TARGET_THEME);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("an aside-move failure on a whole skill FOLDER rolls back cleanly and never re-applies", async () => {
		// The audit's failed scenario: the undo must recognize an OCCUPIED
		// staged slot for a FOLDER item too (the slot probe was file-only),
		// so "nothing moved yet" stays "nothing to undo" — a rolled-back
		// outcome with the prior install whole, the marker gone, and the
		// merge the user saw fail never applied by a later start.
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeSkill(target.dataDir, "coauthor/skills", "conflict-skill", { "SKILL.md": "target skill\n" });
		await writeTheme(target.dataDir, "overwritten-theme", TARGET_THEME);

		await stageManual(
			target,
			source.dbPath,
			[
				{ relativePath: "coauthor/skills/conflict-skill/SKILL.md", body: "backup skill\n" },
				{ relativePath: "coauthor/skills/conflict-skill/lib/deep.js", body: "backup deep\n" },
				{ relativePath: "themes/overwritten-theme.css", body: SOURCE_THEME },
			],
			[
				{ kind: "skill", root: "coauthor/skills", fromName: "conflict-skill", toName: "conflict-skill" },
				{ kind: "theme", root: "themes", fromName: "overwritten-theme.css", toName: "overwritten-theme.css" },
			],
		);
		const outcome = await runHook(target, {
			rename: async (from, to) => {
				// Fail exactly the ASIDE move of the skill FOLDER op (its source
				// is the live tree, its destination the replaced folder); the
				// theme overwrite before it lands whole.
				if (from.includes(join("coauthor", "skills", "conflict-skill")) && to.includes("replaced-")) {
					throw new Error("fixture rename failure at the skill aside move");
				}
				await renameWithRetry(from, to);
			},
		});

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("swap_failed");
		// The prior install is whole: the target's skill bytes, its theme and
		// its database.
		await assertFileBytes(join(target.dataDir, "coauthor", "skills", "conflict-skill", "SKILL.md"), "target skill\n");
		await assertFileBytes(join(target.dataDir, "themes", "overwritten-theme.css"), TARGET_THEME);
		expect(await readLiveTitle(target)).toBe("title of B");
		// A clean rollback removed the marker: the next start is an ordinary
		// one, and the merge the user saw fail stays unapplied.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const second = await runHook(target);
		expect(second.status).toBe("no-marker");
		await assertFileBytes(join(target.dataDir, "coauthor", "skills", "conflict-skill", "SKILL.md"), "target skill\n");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a skill folder the swap left missing comes back from the restore point — the fallback carries folders", async () => {
		// Hand-build the state whose folder the undo cannot rename back: the
		// op completed and was journaled rolled-back, then the folder (and
		// its staged copy) vanished — the reconcile proves the item
		// unresolvable, and the restore-point fallback is the only source of
		// the original bytes. The fallback must recognize a FOLDER at the
		// item's path, not demand a file. The restore point is a REAL archive
		// of the target's pre-merge state, built by the landed creator.
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeSkill(target.dataDir, "coauthor/skills", "conflict-skill", { "SKILL.md": "target skill\n" });
		const restorePointName = await writeRestorePointFixture(target);

		const marker = await stageManual(
			target,
			source.dbPath,
			[{ relativePath: "coauthor/skills/conflict-skill/SKILL.md", body: "backup skill\n" }],
			[{ kind: "skill", root: "coauthor/skills", fromName: "conflict-skill", toName: "conflict-skill" }],
			{ restorePoint: restorePointName },
		);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const liveSkillAbs = join(target.dataDir, "coauthor", "skills", "conflict-skill");
		await rm(liveSkillAbs, { recursive: true, force: true });
		await rm(join(extractionDir, "coauthor", "skills", "conflict-skill"), { recursive: true, force: true });
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [{ path: "coauthor/skills/conflict-skill", kind: "rolled-back", from: "coauthor/skills/conflict-skill" }],
		});

		const outcome = await runHook(target);

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		// The original bytes (the restore point = the target pre-merge) are
		// back in place, and the rollback is clean.
		await assertFileBytes(join(liveSkillAbs, "SKILL.md"), "target skill\n");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a staged file source missing at resume refuses forward with a clean rolled-back — the reconcile owns this, not the gate", async () => {
		// The gate is fs-free by contract; the staged source's EXISTENCE is
		// proven by the swap's pre-move reconcile — an unresolvable item
		// rolls the swap back before the first move, nothing displaced.
		const source = await makeInstall("A");
		const target = await makeInstall("B");

		const marker = await stageManual(
			target,
			source.dbPath,
			[{ relativePath: "themes/fresh-theme.css", body: SOURCE_THEME }],
			[{ kind: "theme", root: "themes", fromName: "fresh-theme.css", toName: "fresh-theme.css" }],
		);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		await rm(join(extractionDir, "themes", "fresh-theme.css"), { force: true });

		const outcome = await runHook(target);

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("swap_failed");
		expect(outcome.detail).toContain("themes/fresh-theme.css");
		expect(await readLiveTitle(target)).toBe("title of B");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a fresh marker whose staged skill FOLDER is gone with the live skill present refuses forward — never applied over a mixed install", async () => {
		// The audit's probe F (damaged staged set before the first move — no
		// honest flow produces it): the staged copy was deleted, the live
		// skill still stands at the target, and the marker carries no journal.
		// The tie-break must recognize the OLD bytes through a FOLDER probe
		// and refuse forward: the merge must never record applied over the
		// old skill plus a new database.
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeSkill(target.dataDir, "coauthor/skills", "conflict-skill", { "SKILL.md": "target skill body\n" });
		// The restore point is the reconcile's old-bytes evidence for the
		// ambiguous unjournaled state this probe builds (an old release's
		// marker carried one; the recovery form could not decide).
		const restorePointName = await writeRestorePointFixture(target);

		const marker = await stageManual(
			target,
			source.dbPath,
			[{ relativePath: "coauthor/skills/conflict-skill/SKILL.md", body: "backup skill body\n" }],
			[{ kind: "skill", root: "coauthor/skills", fromName: "conflict-skill", toName: "conflict-skill" }],
			{ restorePoint: restorePointName },
		);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		await rm(join(extractionDir, "coauthor", "skills", "conflict-skill"), { recursive: true, force: true });

		const outcome = await runHook(target);

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("swap_failed");
		// The prior install is whole and stays whole: the old skill bytes and
		// the old database, and the merge never applies on a later start.
		await assertFileBytes(join(target.dataDir, "coauthor", "skills", "conflict-skill", "SKILL.md"), "target skill body\n");
		expect(await readLiveTitle(target)).toBe("title of B");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const second = await runHook(target);
		expect(second.status).toBe("no-marker");
	}, SLOW_TEST_TIMEOUT_MS);

	it("the rollback of a damaged fresh marker never evicts the live file from the tree", async () => {
		// The audit's probe F2 (the FILE contrast): the refusal fires, but the
		// undo's rename-back must not move the LIVE target file into the
		// staged slot of a doomed extraction — the clean tail deletes that
		// tree, and the old bytes would survive only inside the restore point.
		// When the reconcile proves the pre-restore bytes stand at the target,
		// it journals the item `rolled-back` (the undo has nothing to do) and
		// the file stays exactly where it is.
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeTheme(target.dataDir, "conflict-theme", TARGET_THEME);
		// The restore point is the reconcile's old-bytes evidence (see the
		// sibling probe above).
		const restorePointName = await writeRestorePointFixture(target);

		const marker = await stageManual(
			target,
			source.dbPath,
			[{ relativePath: "themes/conflict-theme.css", body: SOURCE_THEME }],
			[{ kind: "theme", root: "themes", fromName: "conflict-theme.css", toName: "conflict-theme.css" }],
			{ restorePoint: restorePointName },
		);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		await rm(join(extractionDir, "themes", "conflict-theme.css"), { force: true });

		const outcome = await runHook(target);

		expect(outcome.status).toBe("rolled-back");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("swap_failed");
		// THE pin: the file is still in the tree with its original bytes.
		await assertFileBytes(join(target.dataDir, "themes", "conflict-theme.css"), TARGET_THEME);
		expect(await readLiveTitle(target)).toBe("title of B");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const second = await runHook(target);
		expect(second.status).toBe("no-marker");
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("merge file hook — interrupted swap converges", () => {
	it("a kill at the first move, in the middle and after the last move converges to applied on the next start", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const SECOND_SKILL = { "SKILL.md": "second\n" };

		const marker = await stageManual(
			target,
			source.dbPath,
			[
				{ relativePath: "themes/fresh-theme.css", body: SOURCE_THEME },
				{ relativePath: "coauthor/skills/fresh-skill/SKILL.md", body: SKILL_FILES["SKILL.md"] ?? "" },
				{ relativePath: "coauthor/skills/fresh-skill/lib/deep.js", body: SKILL_FILES["lib/deep.js"] ?? "" },
				{ relativePath: "coauthor/skills/second-skill/SKILL.md", body: SECOND_SKILL["SKILL.md"] ?? "" },
			],
			[
				{ kind: "theme", root: "themes", fromName: "fresh-theme.css", toName: "fresh-theme.css" },
				{ kind: "skill", root: "coauthor/skills", fromName: "fresh-skill", toName: "fresh-skill" },
				{ kind: "skill", root: "coauthor/skills", fromName: "second-skill", toName: "second-skill" },
			],
		);
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const themeStagedAbs = join(extractionDir, "themes", "fresh-theme.css");
		const freshStagedAbs = join(extractionDir, "coauthor", "skills", "fresh-skill");
		const secondStagedAbs = join(extractionDir, "coauthor", "skills", "second-skill");
		const freshLiveAbs = join(target.dataDir, "coauthor", "skills", "fresh-skill");
		const secondLiveAbs = join(target.dataDir, "coauthor", "skills", "second-skill");

		// Hand-build the kill state of a swap interrupted three ways at once:
		// - fresh-theme: the INTENT is journaled, nothing moved yet (the kill
		//   came before the first op's first move);
		// - fresh-skill: fully applied INCLUDING its journal write — the
		//   middle op's completed state (staged copy consumed);
		// - second-skill: moved into place but the journal write was lost (the
		//   LAST op's kill window — intent on the marker, files already there).
		await mkdir(dirname(freshLiveAbs), { recursive: true });
		await rename(freshStagedAbs, freshLiveAbs);
		await mkdir(dirname(secondLiveAbs), { recursive: true });
		await rename(secondStagedAbs, secondLiveAbs);
		const freshDigest = await contentDigestOf(freshLiveAbs);
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [
				{ path: "themes/fresh-theme.css", kind: "pending", from: "themes/fresh-theme.css" },
				{ path: "coauthor/skills/fresh-skill", kind: "media-swapped", from: "coauthor/skills/fresh-skill", size: freshDigest.size, sha256: freshDigest.sha256 },
				{ path: "coauthor/skills/second-skill", kind: "pending", from: "coauthor/skills/second-skill" },
			],
		});

		// The pre-restart truth: the theme not placed, both skills in place,
		// the theme's staged copy still in the extraction.
		expect(await exists(themeStagedAbs)).toBe(true);
		expect(await exists(join(target.dataDir, "themes", "fresh-theme.css"))).toBe(false);
		expect(await exists(freshLiveAbs)).toBe(true);
		expect(await exists(secondLiveAbs)).toBe(true);

		const outcome = await runHook(target);

		// The next start reconciles the three states and converges FORWARD to
		// the restored install: the theme lands from its staged copy, the DB
		// swaps, the completed ops verify against their journaled fingerprints.
		expect(outcome.status).toBe("applied");
		expectRecorded(outcome);
		await assertFileBytes(join(target.dataDir, "themes", "fresh-theme.css"), SOURCE_THEME);
		await assertFileBytes(join(freshLiveAbs, "SKILL.md"), SKILL_FILES["SKILL.md"] ?? "");
		await assertFileBytes(join(secondLiveAbs, "SKILL.md"), "second\n");
		expect((await readResult(target)).status).toBe("applied");
	}, SLOW_TEST_TIMEOUT_MS);

	it("an aside move lost its journal write: the next start converges and the prior file stays recoverable", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await writeTheme(target.dataDir, "overwritten-theme", TARGET_THEME);

		const marker = await stageManual(
			target,
			source.dbPath,
			[{ relativePath: "themes/overwritten-theme.css", body: SOURCE_THEME }],
			[{ kind: "theme", root: "themes", fromName: "overwritten-theme.css", toName: "overwritten-theme.css" }],
		);
		const replacedDirAbs = join(target.backupsDir, `replaced-${FIXED_STAMP}`);
		// The kill window: the op's INTENT is on the marker, its ASIDE move
		// landed (the live file now exists only in the replaced folder), the
		// journal write of the move did not.
		await mkdir(join(replacedDirAbs, "themes"), { recursive: true });
		await rename(join(target.dataDir, "themes", "overwritten-theme.css"), join(replacedDirAbs, "themes", "overwritten-theme.css"));
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [{ path: "themes/overwritten-theme.css", kind: "pending", from: "themes/overwritten-theme.css" }],
		});

		const outcome = await runHook(target);

		expect(outcome.status).toBe("applied");
		// The backup's bytes landed.
		await assertFileBytes(join(target.dataDir, "themes", "overwritten-theme.css"), SOURCE_THEME);
		// The PRIOR file is still recoverable in the replaced folder — the
		// aside copy of the interrupted move was never deleted.
		await assertFileBytes(join(replacedDirAbs, "themes", "overwritten-theme.css"), TARGET_THEME);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("the file-op gate", () => {
	/** Write a full merge marker the gate reads, over a named (not nec.
	 *  existing) extraction — the gate refuses BEFORE anything is read from
	 *  disk. The hostile `fileOps` these cases carry is DELIBERATELY
	 *  malformed data, so the marker goes to disk as raw JSON (the marker is
	 *  read back as data — the gate trusts nothing), never through the typed
	 *  `writeMarker`. */
	async function writeMarkerWithFileOps(dataDir: string, marker: Record<string, unknown>): Promise<void> {
		await Bun.write(pendingRestoreMarkerPath(dataDir), `${JSON.stringify(marker, null, 2)}\n`);
	}

	function mergeMarker(fileOps: readonly Record<string, unknown>[]): Record<string, unknown> {
		return {
			markerVersion: 1,
			mode: "merge",
			kind: "full",
			conflictPolicy: "keep-current",
			uploadId: "fixture",
			extractionDir: "backups/staging/fixture/extracted",
			rootPrefix: "",
			restorePoint: null,
			origin: "recovery",
			nonce: "fixture-nonce",
			stagedAt: "2026-12-13T00:00:00.000Z",
			staged: [SNAPSHOT_ARCHIVE_NAME],
			fileOps,
		};
	}

	/** The RV-3b set-aside pin: the refused marker was RENAMED aside (never
	 *  deleted) — exactly one set-aside file stands directly in backups/,
	 *  carrying the refused marker's bytes. */
	async function expectSetAsideMarker(dataDir: string): Promise<void> {
		const names = (await readdir(join(dataDir, "backups"))).filter((name) => name.startsWith("pending-restore.json.set-aside-"));
		expect(names).toHaveLength(1);
		const asideBytes = await readFile(join(dataDir, "backups", names[0]), "utf-8");
		expect(asideBytes).toContain("fixture-nonce");
	}

	it("refuses a crafted file-op root and sets the marker aside (RV-3b: no swap material stands on the disk)", async () => {
		const target = await makeInstall("B");
		await writeMarkerWithFileOps(target.dataDir, mergeMarker([{ kind: "theme", root: "../../etc", fromName: "x.css", toName: "x.css" }]));
		const outcome = await runHook(target);
		expect(outcome.status).toBe("failed");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("corrupt_marker");
		// A marker this build does not understand is never removed — the
		// damaged file is set aside by a rename, byte-preserved for
		// inspection; the whole install starts ordinarily.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		await expectSetAsideMarker(target.dataDir);
	}, SLOW_TEST_TIMEOUT_MS);

	it("refuses a merge marker without its conflict choice and sets the marker aside (RV-3b)", async () => {
		// A shape no stager of this build writes (and the live apply writes no
		// marker at all): mode merge without the ONE choice the gate requires.
		const target = await makeInstall("B");
		const base = mergeMarker([]);
		await writeMarkerWithFileOps(target.dataDir, { ...base, fileOps: undefined, conflictPolicy: undefined });
		const outcome = await runHook(target);
		expect(outcome.status).toBe("failed");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("corrupt_marker");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		await expectSetAsideMarker(target.dataDir);
	}, SLOW_TEST_TIMEOUT_MS);

	it("refuses a file op naming a non-file root (a media folder) and sets the marker aside (RV-3b)", async () => {
		const target = await makeInstall("B");
		await writeMarkerWithFileOps(target.dataDir, mergeMarker([{ kind: "skill", root: "characters", fromName: "mira", toName: "mira" }]));
		const outcome = await runHook(target);
		expect(outcome.status).toBe("failed");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("corrupt_marker");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		await expectSetAsideMarker(target.dataDir);
	}, SLOW_TEST_TIMEOUT_MS);

	it("refuses fileOps on a replace marker (merge fields on a replace) and sets the marker aside (RV-3b)", async () => {
		const target = await makeInstall("B");
		const base = mergeMarker([{ kind: "theme", root: "themes", fromName: "x.css", toName: "x.css" }]);
		await writeMarkerWithFileOps(target.dataDir, { ...base, mode: "replace", conflictPolicy: undefined });
		const outcome = await runHook(target);
		expect(outcome.status).toBe("failed");
		expectRecorded(outcome);
		expect(outcome.reason).toBe("corrupt_marker");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		await expectSetAsideMarker(target.dataDir);
	}, SLOW_TEST_TIMEOUT_MS);
});
