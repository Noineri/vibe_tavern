/**
 * RV-9 file-conflict tests (DATA_BACKUP_RESTORE_PLAN wave 9 item 9): user
 * themes and file-backed skills take part in a merge's preview and plan like
 * every other content — counted new, identical or in conflict, and decided
 * by the same ONE choice the user made.
 *
 * ONE sequential fixture, real files in temporary data roots: the CURRENT
 * install and the BACKUP source, each carrying themes and skill folders on
 * disk, plus a third fileless install for the zero answer. The stages pin:
 * - the preview's answer: the file roots' keys on `mergeAnalysis`, every
 *   kind under every classification, the same skill id under two different
 *   roots as two different items, and a backup without themes or skills
 *   answering zeros (validateStagedBackup → the analysis);
 * - the plan: each policy on a conflict — keep-current plans nothing,
 *   take-backup plans the backup's file over the current name, keep-both
 *   plans the backup's copy under a fresh, collision-free id, with a taken
 *   `-2` name resolving to `-3` and every item planned exactly once;
 * - the references: an arriving row that names a kept-both skill follows the
 *   fresh id; the current install's rows are untouched;
 * - the missing files: an arriving row that names a file the backup does not
 *   carry is counted and named (and one the current side carries is not) —
 *   never a refusal (the owner's rule of 2026-12-12);
 * - the zero answer on the plan side: a merge whose backup carries no theme
 *   and no skill plans nothing.
 *
 * The engine's facts are PROBED (`scanMergeFileContent`) off the two real
 * trees — the same split production uses (the stager probes, the engine
 * decides); the backup store's client is closed before the engine runs
 * (the ATTACH discipline).
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	characters,
	chatBranches,
	chats,
	coauthorModules,
	copilotProfiles,
	createStoreContainer,
	messages,
	messageVariants,
	type StoreContainer,
} from "@vibe-tavern/db";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { validateStagedBackup, type RunningMigrationJournal, type ValidatedBackup } from "../src/domain/backup/backup-validator.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "../src/domain/backup/upload-staging.js";
import { analyseStagedBackupForMerge, type MergeAnalysis } from "../src/domain/backup/backup-merge-analysis.js";
import { applyMergePolicies, type MergeApplyResult, type MergeConflictPolicy } from "../src/domain/backup/backup-merge-apply.js";
import { scanMergeFileContent } from "../src/domain/backup/merge-file-inventory.js";
import { COAUTHOR_SKILLS_ROOT, COPILOT_SKILLS_ROOT, MERGE_FILE_ROOTS, SCRIPT_SKILLS_ROOT, SIDECHAT_SKILLS_ROOT, THEME_FILE_ROOT } from "../src/domain/backup/merge-file-plan.js";
import { ROOT_ENTITIES } from "../src/domain/backup/backup-inventory.js";

const NOW = "2026-12-12T00:00:00.000Z";
/**
 * The sibling analysis file's discipline: explicit generous headroom, measured
 * well past bun's 5s per-test default while the suite runs beside it — the
 * analysis's own work plus, on the validator boundary, the temp copy's
 * removal (a closed bun:sqlite handle releases at GC time). No assertion
 * depends on a wait; every wait is a resolved state.
 */
const SLOW_TEST_TIMEOUT_MS = 30_000;

let rootCurrent = "";
let dataDirCurrent = "";
let dbPathCurrent = "";
let storesCurrent: StoreContainer;
let rootBackup = "";
let dataDirBackup = "";
let dbPathBackup = "";
let storesBackup: StoreContainer;
let rootFileless = "";
let dataDirFileless = "";
let dbPathFileless = "";
let storesFileless: StoreContainer;

/** Write a file, creating its folder. */
async function put(baseDir: string, relativePath: string, content: string): Promise<void> {
	const absolute = join(baseDir, ...relativePath.split("/"));
	await mkdir(dirname(absolute), { recursive: true });
	await Bun.write(absolute, content);
}

const SKILL_MANIFEST = (name: string): string => `---\nname: ${name}\ndescription: staged for the merge fixture\n---\n\nbody of ${name}\n`;

beforeAll(async () => {
	// The CURRENT install: themes and skills on both sides of the comparison,
	// one module row referencing the shared skill (kept; untouched by merge).
	rootCurrent = await mkdtemp(join(tmpdir(), "vt-merge-files-cur-"));
	dataDirCurrent = join(rootCurrent, "data");
	dbPathCurrent = join(dataDirCurrent, "vibe-tavern.db");
	await mkdir(dataDirCurrent, { recursive: true });
	storesCurrent = await createStoreContainer(dbPathCurrent, dataDirCurrent);
	await put(dataDirCurrent, "themes/kept.css", "kept theme bytes\n");
	await put(dataDirCurrent, "themes/diverged.css", "current theme bytes\n");
	await put(dataDirCurrent, "themes/current-only.css", "current only theme\n");
	await put(dataDirCurrent, `${COAUTHOR_SKILLS_ROOT}/shared-skill/SKILL.md`, SKILL_MANIFEST("shared-skill"));
	await put(dataDirCurrent, `${COAUTHOR_SKILLS_ROOT}/shared-skill/ref.md`, "shared reference\n");
	await put(dataDirCurrent, `${COAUTHOR_SKILLS_ROOT}/diverged-skill/SKILL.md`, SKILL_MANIFEST("current diverged"));
	await put(dataDirCurrent, `${COAUTHOR_SKILLS_ROOT}/diverged-skill-2/SKILL.md`, SKILL_MANIFEST("occupies the -2 name"));
	await put(dataDirCurrent, `${COAUTHOR_SKILLS_ROOT}/current-only-skill/SKILL.md`, SKILL_MANIFEST("current only"));
	await put(dataDirCurrent, `${COAUTHOR_SKILLS_ROOT}/twin-skill/SKILL.md`, "coauthor twin current\n");
	await put(dataDirCurrent, `${COPILOT_SKILLS_ROOT}/twin-skill/SKILL.md`, "copilot twin same\n");
	storesCurrent.db.insert(coauthorModules).values({ id: "mod-current", name: "Current Module", basePrompt: "current prompt", skillIdsJson: '["shared-skill"]', createdAt: NOW, updatedAt: NOW }).run();

	// The BACKUP source: the same ids where they should compare, new ones
	// where they should arrive. diverged-skill carries an extra file so the
	// conflict is also a file-set difference, not only a byte difference.
	rootBackup = await mkdtemp(join(tmpdir(), "vt-merge-files-bak-"));
	dataDirBackup = join(rootBackup, "data");
	dbPathBackup = join(dataDirBackup, "vibe-tavern.db");
	await mkdir(dataDirBackup, { recursive: true });
	storesBackup = await createStoreContainer(dbPathBackup, dataDirBackup);
	await put(dataDirBackup, "themes/kept.css", "kept theme bytes\n");
	await put(dataDirBackup, "themes/diverged.css", "backup theme bytes\n");
	await put(dataDirBackup, "themes/new.css", "backup only theme\n");
	await put(dataDirBackup, `${COAUTHOR_SKILLS_ROOT}/shared-skill/SKILL.md`, SKILL_MANIFEST("shared-skill"));
	await put(dataDirBackup, `${COAUTHOR_SKILLS_ROOT}/shared-skill/ref.md`, "shared reference\n");
	await put(dataDirBackup, `${COAUTHOR_SKILLS_ROOT}/diverged-skill/SKILL.md`, SKILL_MANIFEST("backup diverged"));
	await put(dataDirBackup, `${COAUTHOR_SKILLS_ROOT}/diverged-skill/extra.md`, "backup only file\n");
	await put(dataDirBackup, `${COAUTHOR_SKILLS_ROOT}/new-skill/SKILL.md`, SKILL_MANIFEST("new skill"));
	await put(dataDirBackup, `${COAUTHOR_SKILLS_ROOT}/twin-skill/SKILL.md`, "coauthor twin backup\n");
	await put(dataDirBackup, `${COPILOT_SKILLS_ROOT}/twin-skill/SKILL.md`, "copilot twin same\n");
	await put(dataDirBackup, `${SCRIPT_SKILLS_ROOT}/script-skill/SKILL.md`, SKILL_MANIFEST("script skill"));
	await put(dataDirBackup, `${SIDECHAT_SKILLS_ROOT}/sidechat-skill/SKILL.md`, SKILL_MANIFEST("sidechat skill"));
	// The referencing rows: a backup-only module naming a kept-both skill, a
	// resolvable current-only skill and a ghost; a legacy copilot profile
	// naming the copilot root's identical twin; a variant naming the
	// kept-both skill and a second naming the ghost.
	storesBackup.db.insert(coauthorModules).values({
		id: "mod-arriving",
		name: "Arriving Module",
		basePrompt: "backup prompt",
		skillIdsJson: JSON.stringify(["shared-skill", "diverged-skill", "current-only-skill", "ghost-skill"]),
		createdAt: NOW,
		updatedAt: NOW,
	}).run();
	storesBackup.db.insert(copilotProfiles).values({ id: "cop-arriving", name: "Arriving Profile", basePrompt: "backup prompt", agentKind: "experience", skillIdsJson: '["twin-skill"]', createdAt: NOW, updatedAt: NOW }).run();
	storesBackup.db.insert(characters).values({ id: "char-fc", name: "File Fixture", description: "backup character", createdAt: NOW, updatedAt: NOW }).run();
	storesBackup.db.insert(chats).values({ id: "chat-fc", characterId: "char-fc", personaId: null, activeBranchId: "branch-fc", promptPresetId: null, title: "file fixture chat", createdAt: NOW, updatedAt: NOW }).run();
	storesBackup.db.insert(chatBranches).values({ id: "branch-fc", chatId: "chat-fc", parentBranchId: null, label: "branch-fc", createdAt: NOW }).run();
	storesBackup.db.insert(messages).values({ id: "msg-fc", chatId: "chat-fc", branchId: "branch-fc", role: "user", authorType: "user", position: 0, content: "file fixture body", state: "active", createdAt: NOW, updatedAt: NOW }).run();
	storesBackup.db.insert(messageVariants).values({ id: "var-fc", messageId: "msg-fc", variantIndex: 0, content: "variant body", coauthorSkillId: "diverged-skill", createdAt: NOW }).run();
	storesBackup.db.insert(messageVariants).values({ id: "var-fc-ghost", messageId: "msg-fc", variantIndex: 1, content: "ghost variant body", coauthorSkillId: "ghost-skill", createdAt: NOW }).run();

	// The fileless install: a backup with no theme and no skill (and no row
	// referencing one) — the zero answer.
	rootFileless = await mkdtemp(join(tmpdir(), "vt-merge-files-none-"));
	dataDirFileless = join(rootFileless, "data");
	dbPathFileless = join(dataDirFileless, "vibe-tavern.db");
	await mkdir(dataDirFileless, { recursive: true });
	storesFileless = await createStoreContainer(dbPathFileless, dataDirFileless);

	// The engine ATTACHes the backup files — the fixture clients must close
	// first, so the WAL is checkpointed into the files.
	storesBackup.db.$client.close();
	storesFileless.db.$client.close();
}, 60_000);

// ─── Shared helpers ──────────────────────────────────────────────────────────

const readJournal = async (): Promise<RunningMigrationJournal> => {
	const rows = storesCurrent.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
	return { lastCreatedAt: Number(rows.at(-1)?.created_at ?? 0), appliedMigrationCount: rows.length };
};

/** Produce the backup install's archive (the landed producer) and stage it in
 *  the production upload layout of the CURRENT install. */
async function stageBackupArchive(fromDataDir: string, fromDbPath: string): Promise<string> {
	const uploadDir = join(backupStagingRoot(dataDirCurrent), randomUUID());
	await mkdir(uploadDir, { recursive: true });
	const created = await createVtBackup({ dataDir: fromDataDir, dbPath: fromDbPath, vtVersion: "1.5.2-test", secretsIncluded: false, tracesIncluded: false });
	const archivePath = join(uploadDir, STAGED_ARCHIVE_NAME);
	await Bun.write(archivePath, new Uint8Array(await new Response(created.archive).arrayBuffer()));
	return archivePath;
}

/** Validate an archive against the CURRENT install — the preview's boundary. */
async function validatePreview(archivePath: string): Promise<ValidatedBackup> {
	return await validateStagedBackup({
		archivePath,
		stagingRoot: backupStagingRoot(dataDirCurrent),
		dataDir: dataDirCurrent,
		readRunningMigrationJournal: readJournal,
		currentDbPath: dbPathCurrent,
	});
}

/** Analyse a staged, validated backup — the analysis boundary the preview
 *  rides. The removal seams force the closed handle's release (the analysis
 *  tests' technique); no assertion here owns the removal. */
async function analyse(validated: ValidatedBackup, secretsIncluded: boolean): Promise<MergeAnalysis> {
	const { analysis } = await analyseStagedBackupForMerge({
		extractionDir: validated.extractionDir,
		dbFile: validated.dbFile,
		rootPrefix: validated.rootPrefix,
		currentDbPath: dbPathCurrent,
		currentDataDir: dataDirCurrent,
		secretsIncluded,
		rm: async (path) => {
			Bun.gc(true);
			await rm(path, { force: true });
		},
		delay: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 250))),
	});
	return analysis;
}

/** Run the engine under one policy, with the facts PROBED off the two real
 *  trees, and open the merged copy for assertions. */
async function runEngine(policy: MergeConflictPolicy, backupDbPath: string = dbPathBackup): Promise<{ result: MergeApplyResult; merged: Database }> {
	const scan = await scanMergeFileContent(dataDirBackup, dataDirCurrent);
	const destination = join(rootCurrent, `.tmp-merged-files-${policy}-${crypto.randomUUID()}.db`);
	const result = await applyMergePolicies({
		currentDbPath: dbPathCurrent,
		backupDbCopyPath: backupDbPath,
		destinationPath: destination,
		conflictPolicy: policy,
		secretsIncluded: false,
		tracesIncluded: false,
		assetFileFacts: {},
		fileItemFacts: scan.facts,
		fileItemCurrentIds: scan.currentIds,
	});
	const merged = new Database(destination, { readonly: true });
	return { result, merged };
}

const scalar = (merged: Database, sql: string, ...params: [] | [string]): unknown => {
	const row = merged.query(sql).get(...params) as Record<string, unknown> | null;
	if (row === null) return undefined;
	return row[Object.keys(row)[0] ?? ""];
};

const fkViolations = (merged: Database): unknown[] => merged.query("PRAGMA foreign_key_check").all();

// ─── The preview's answer ────────────────────────────────────────────────────

describe("RV-9 preview — the file roots on mergeAnalysis", () => {
	it("counts every kind under every classification on the preview's answer", async () => {
		const archivePath = await stageBackupArchive(dataDirBackup, dbPathBackup);
		const validated = await validatePreview(archivePath);
		// The ONE list: the database roots plus the file roots.
		expect(Object.keys(validated.preview.mergeAnalysis ?? {}).sort()).toEqual(
			[...ROOT_ENTITIES.map((rule) => rule.root), ...MERGE_FILE_ROOTS.map((root) => root.path)].sort(),
		);
		// themes: kept identical, diverged conflict, new new.
		expect(validated.preview.mergeAnalysis?.[THEME_FILE_ROOT]).toEqual({ new: 1, identical: 1, conflict: 1 });
		// coauthor skills: shared-skill identical, diverged-skill conflict (an
		// extra backup-only file IS a difference), twin-skill conflict,
		// new-skill new.
		expect(validated.preview.mergeAnalysis?.[COAUTHOR_SKILLS_ROOT]).toEqual({ new: 1, identical: 1, conflict: 2 });
		// The analysis function answers the same counts (the preview copies it).
		const analysis = await analyse(validated, false);
		expect(analysis[THEME_FILE_ROOT]).toEqual({ new: 1, identical: 1, conflict: 1 });
		expect(analysis[COAUTHOR_SKILLS_ROOT]).toEqual({ new: 1, identical: 1, conflict: 2 });
		// The database roots still carry their own counts beside the file keys:
		// the backup's own rows (one arriving module).
		expect(validated.preview.entityCounts["coauthor_modules"]).toBe(1);
	}, SLOW_TEST_TIMEOUT_MS);

	it("the same skill id under two different roots is two different items", async () => {
		const archivePath = await stageBackupArchive(dataDirBackup, dbPathBackup);
		const validated = await validatePreview(archivePath);
		// `twin-skill` exists under both skill roots on both sides — with
		// DIFFERENT facts per root: a conflict in the coauthor root, identical
		// in the copilot root. One id, two independent items.
		expect(validated.preview.mergeAnalysis?.[COAUTHOR_SKILLS_ROOT]?.conflict).toBe(2);
		expect(validated.preview.mergeAnalysis?.[COPILOT_SKILLS_ROOT]).toEqual({ new: 0, identical: 1, conflict: 0 });
		// Every supported skill root answers, backup-only ones included.
		expect(validated.preview.mergeAnalysis?.[SCRIPT_SKILLS_ROOT]).toEqual({ new: 1, identical: 0, conflict: 0 });
		expect(validated.preview.mergeAnalysis?.[SIDECHAT_SKILLS_ROOT]).toEqual({ new: 1, identical: 0, conflict: 0 });
	}, SLOW_TEST_TIMEOUT_MS);

	it("a merge whose backup carries no theme and no skill answers zero for every file root", async () => {
		const archivePath = await stageBackupArchive(dataDirFileless, dbPathFileless);
		const validated = await validatePreview(archivePath);
		for (const root of MERGE_FILE_ROOTS) {
			expect(validated.preview.mergeAnalysis?.[root.path]).toEqual({ new: 0, identical: 0, conflict: 0 });
		}
	}, SLOW_TEST_TIMEOUT_MS);
});

// ─── The plan under each policy ──────────────────────────────────────────────

describe("RV-9 plan — the ONE choice on a conflict", () => {
	it("keep-current keeps the current file and plans nothing for a conflict", async () => {
		const { result, merged } = await runEngine("keep-current");
		try {
			// Only the backup-only items arrive; the current file of every
			// conflict stays untouched under its own name.
			expect(result.mediaPlan.fileItems).toEqual([
				{ kind: "theme", root: THEME_FILE_ROOT, backupId: "new", appliedId: "new", action: "insert" },
				{ kind: "skill", root: COAUTHOR_SKILLS_ROOT, backupId: "new-skill", appliedId: "new-skill", action: "insert" },
				{ kind: "skill", root: SCRIPT_SKILLS_ROOT, backupId: "script-skill", appliedId: "script-skill", action: "insert" },
				{ kind: "skill", root: SIDECHAT_SKILLS_ROOT, backupId: "sidechat-skill", appliedId: "sidechat-skill", action: "insert" },
			]);
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("take-backup plans the backup's file over the current name", async () => {
		const { result, merged } = await runEngine("take-backup");
		try {
			// Every conflict overwrites under the SAME id; the new items insert.
			expect(result.mediaPlan.fileItems).toEqual([
				{ kind: "theme", root: THEME_FILE_ROOT, backupId: "diverged", appliedId: "diverged", action: "overwrite" },
				{ kind: "theme", root: THEME_FILE_ROOT, backupId: "new", appliedId: "new", action: "insert" },
				{ kind: "skill", root: COAUTHOR_SKILLS_ROOT, backupId: "diverged-skill", appliedId: "diverged-skill", action: "overwrite" },
				{ kind: "skill", root: COAUTHOR_SKILLS_ROOT, backupId: "new-skill", appliedId: "new-skill", action: "insert" },
				{ kind: "skill", root: COAUTHOR_SKILLS_ROOT, backupId: "twin-skill", appliedId: "twin-skill", action: "overwrite" },
				{ kind: "skill", root: SCRIPT_SKILLS_ROOT, backupId: "script-skill", appliedId: "script-skill", action: "insert" },
				{ kind: "skill", root: SIDECHAT_SKILLS_ROOT, backupId: "sidechat-skill", appliedId: "sidechat-skill", action: "insert" },
			]);
			// No re-id under take-backup: the arriving rows' references keep the
			// shared id (the current file is replaced, not kept).
			expect(scalar(merged, "SELECT coauthor_skill_id FROM message_variants WHERE id = 'var-fc'")).toBe("diverged-skill");
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});

	it("keep-both plans the backup's copy under a fresh, collision-free id — a taken -2 resolves to -3, each item planned once", async () => {
		const { result, merged } = await runEngine("keep-both");
		try {
			// `diverged-skill`'s fresh id skips the TAKEN `diverged-skill-2`
			// (the current install's own item) to `-3`; `twin-skill` takes
			// `twin-skill-2`; the theme takes `diverged-2`. Every conflict is
			// planned exactly once; identical items plan nothing.
			expect(result.mediaPlan.fileItems).toEqual([
				{ kind: "theme", root: THEME_FILE_ROOT, backupId: "diverged", appliedId: "diverged-2", action: "reid" },
				{ kind: "theme", root: THEME_FILE_ROOT, backupId: "new", appliedId: "new", action: "insert" },
				{ kind: "skill", root: COAUTHOR_SKILLS_ROOT, backupId: "diverged-skill", appliedId: "diverged-skill-3", action: "reid" },
				{ kind: "skill", root: COAUTHOR_SKILLS_ROOT, backupId: "new-skill", appliedId: "new-skill", action: "insert" },
				{ kind: "skill", root: COAUTHOR_SKILLS_ROOT, backupId: "twin-skill", appliedId: "twin-skill-2", action: "reid" },
				{ kind: "skill", root: SCRIPT_SKILLS_ROOT, backupId: "script-skill", appliedId: "script-skill", action: "insert" },
				{ kind: "skill", root: SIDECHAT_SKILLS_ROOT, backupId: "sidechat-skill", appliedId: "sidechat-skill", action: "insert" },
			]);
			expect(fkViolations(merged)).toEqual([]);
		} finally {
			merged.close();
		}
	});
});

// ─── The references ──────────────────────────────────────────────────────────

describe("RV-9 references — kept-both skills and the current rows", () => {
	it("an arriving row that names a kept-both skill follows the fresh id; the current install's rows are untouched", async () => {
		const { merged } = await runEngine("keep-both");
		try {
			// The arriving module's array: the identical shared skill keeps its
			// id, the kept-both one follows its fresh id, the current-only one
			// resolves as it is, the ghost stays (it resolves nowhere).
			expect(scalar(merged, "SELECT skill_ids_json FROM coauthor_modules WHERE id = 'mod-arriving'")).toBe(
				JSON.stringify(["shared-skill", "diverged-skill-3", "current-only-skill", "ghost-skill"]),
			);
			// The CURRENT install's module row is untouched.
			expect(scalar(merged, "SELECT skill_ids_json FROM coauthor_modules WHERE id = 'mod-current'")).toBe('["shared-skill"]');
			// The arriving variant's scalar reference follows the fresh id; the
			// ghost-naming variant keeps its value.
			expect(scalar(merged, "SELECT coauthor_skill_id FROM message_variants WHERE id = 'var-fc'")).toBe("diverged-skill-3");
			expect(scalar(merged, "SELECT coauthor_skill_id FROM message_variants WHERE id = 'var-fc-ghost'")).toBe("ghost-skill");
			// The copilot root's twin is identical — no re-id, the arriving
			// profile's legacy array keeps the id.
			expect(scalar(merged, "SELECT skill_ids_json FROM copilot_profiles WHERE id = 'cop-arriving'")).toBe('["twin-skill"]');
		} finally {
			merged.close();
		}
	});
});

// ─── The missing files ───────────────────────────────────────────────────────

describe("RV-9 missing files — counted and named, never a refusal", () => {
	it("an arriving row that names a file the backup does not carry is counted and named; one the current side carries is not", async () => {
		for (const policy of ["keep-current", "take-backup", "keep-both"] as const) {
			const { result, merged } = await runEngine(policy);
			try {
				// The ghost is named once per root+id (the module's array and the
				// variant's scalar both name it — the ITEM is missing, not each
				// naming row), under every policy: the rows arrive under all
				// three. `current-only-skill` is named by the same arriving row
				// but resolves against the CURRENT side's file — not missing.
				expect(result.missingFileItems).toEqual([{ root: COAUTHOR_SKILLS_ROOT, id: "ghost-skill" }]);
				expect(fkViolations(merged)).toEqual([]);
			} finally {
				merged.close();
			}
		}
	});
});

// ─── The zero answer on the plan side ────────────────────────────────────────

describe("RV-9 zero answer — a backup without themes or skills", () => {
	it("plans nothing and answers no missing references", async () => {
		const scan = await scanMergeFileContent(dataDirFileless, dataDirCurrent);
		expect(Object.values(scan.facts).every((rootFacts) => Object.keys(rootFacts).length === 0)).toBe(true);
		const destination = join(rootCurrent, `.tmp-merged-files-none-${crypto.randomUUID()}.db`);
		const result = await applyMergePolicies({
			currentDbPath: dbPathCurrent,
			backupDbCopyPath: dbPathFileless,
			destinationPath: destination,
			conflictPolicy: "keep-both",
			secretsIncluded: false,
			tracesIncluded: false,
			assetFileFacts: {},
			fileItemFacts: scan.facts,
			fileItemCurrentIds: scan.currentIds,
		});
		expect(result.mediaPlan.fileItems).toEqual([]);
		expect(result.missingFileItems).toEqual([]);
	}, SLOW_TEST_TIMEOUT_MS);
});
