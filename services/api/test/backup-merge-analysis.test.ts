/**
 * BR-7 merge-analysis tests (DATA_BACKUP_RESTORE_PLAN wave 5): a validated,
 * staged backup is analysed against the CURRENT install and nothing changes.
 *
 * The analysis boundary, end to end over real fixtures:
 * - the staged snapshot is brought to the current shape on a TEMP COPY inside
 *   the staging tree (the extracted DB file itself is never opened) —
 *   `createDb` migrations plus the two storage passes with the staged data
 *   root as their `dataDir`, so a backup older than the storage change is
 *   analysed with the text the user saw, not with empty content columns;
 * - the comparison runs against the current database opened read-only;
 * - per ROOT_ENTITIES root: new (only in the backup) / identical (both
 *   sides, no differing row) / conflict (both sides, at least one differing
 *   row — a row present on only one side is a differing row);
 * - `created_at` / `updated_at` are bookkeeping, never content; secret
 *   columns leave the comparison when the backup does not include secrets;
 * - singletons, install-local tables and the traces family are never
 *   analysed (the current install wins there);
 * - the temp copy, its sidecars and its createDb handle never linger.
 *
 * The green-path archives are built by the LANDED producer (`createVtBackup`),
 * so every analysed archive shape is a real producer's shape. The
 * pre-storage-change fixture replays the plan's exact scenario: a snapshot
 * whose `character_versions.content_json` / `chat_summaries.content` are
 * empty (with the storage markers stripped) plus the OLD text files staged —
 * the reconcile pass on the copy must fill the columns from the staged files
 * BEFORE the comparison (a character whose file text equals the live row
 * analyses as identical; one whose file text differs is a conflict).
 *
 * Tests run sequentially against ONE live fixture; every test captures its
 * own fresh backup FIRST, so an earlier test's mutations ride inside the
 * later tests' backups and each test's expectations stay absolute.
 *
 * The guard block pins the analysis's schema assumption — every owned table
 * of every content root reaches its root over CASCADE FK edges — over the
 * freshly migrated schema (green) and with synthetic severed chains (red),
 * so a schema change without a cascade edge turns this red like the BR-2
 * inventory guard does.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readdir, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	createStoreContainer,
	createFileStore,
	ContentStore,
	CharacterFolder,
	toVtfContent,
	characterVersions,
	chats,
	chatBranches,
	messages,
	chatSummaries,
	promptTraces,
	type Character,
	type StoreContainer,
} from "@vibe-tavern/db";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { validateStagedBackup, type RunningMigrationJournal, type ValidatedBackup } from "../src/domain/backup/backup-validator.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "../src/domain/backup/upload-staging.js";
import { ROOT_ENTITIES } from "../src/domain/backup/backup-inventory.js";
import {
	analyseStagedBackupForMerge,
	findMergeAnalysisChainViolations,
	removeTempCopyPaths,
	TEMP_COPY_REMOVAL_DELAYS_MS,
	type MergeAnalysis,
	type MergeSchemaFacts,
} from "../src/domain/backup/backup-merge-analysis.js";
import { MERGE_FILE_ROOTS } from "../src/domain/backup/merge-file-plan.js";
import { extractArchive } from "../src/server/archive-extract.js";

const VT_VERSION = "1.5.2-test";
/**
 * SU-12/A2 (Item 10) discipline, applied to this file: the analysis's whole
 * run — the backup creation, staging and validation, the temp copy's
 * createDb upgrade plus the two storage passes, the comparison itself —
 * needs explicit generous headroom, measured well past bun's 5s per-test
 * default while the suite runs beside it. A loaded runner must not turn any
 * of these tests red. No assertion changes: the constant rides on every
 * case. (The closed-handle release wait that used to sit on top of this —
 * bun:sqlite letting go of the temp copy only at GC time, a 15–31 s
 * removeTempCopyPaths lottery per case, red past 30 s under load — is gone
 * from these cases since the forced-GC removal seams below; the headroom
 * now covers the analysis's own work.)
 */
const SLOW_TEST_TIMEOUT_MS = 30_000;

let dataRoot = "";
let dataDir = "";
let dbPath = "";
let stores: StoreContainer;
let stagingRoot = "";
let folderWriter: CharacterFolder;
let readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;

let charAId = "";
let charBId = "";
/** The seeded entities the assertions and later mutations need, by character id. */
const seeded = new Map<string, { character: Character; chatId: string; branchId: string; messageId: string; summaryId: string }>();

/** One seeded character with its chat, branch, first message, active version
 *  row and summary row — the store's own projection builds the matching
 *  folder and version document, so row and file text agree by construction. */
async function seedCharacterWithChat(name: string, description: string, firstMessage: string, summaryText: string): Promise<string> {
	const created = await stores.characters.create({ name, description, firstMessage });
	const now = new Date().toISOString();
	const chatId = `chat-${created.id}`;
	const branchId = `branch-${created.id}`;
	const messageId = `msg-${created.id}`;
	const summaryId = `sum-${created.id}`;
	stores.db.insert(chats).values({
		id: chatId,
		characterId: created.id,
		personaId: null,
		activeBranchId: branchId,
		promptPresetId: null,
		title: `chat of ${name}`,
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chatBranches).values({
		id: branchId,
		chatId,
		parentBranchId: null,
		label: branchId,
		createdAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: messageId,
		chatId,
		branchId,
		role: "user",
		authorType: "user",
		position: 0,
		content: firstMessage,
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(characterVersions).values({
		id: `ver-${created.id}`,
		characterId: created.id,
		title: "seeded version",
		isActive: true,
		contentJson: JSON.stringify(toVtfContent(created)),
		createdAt: now,
	}).run();
	stores.db.insert(chatSummaries).values({
		id: summaryId,
		chatId,
		branchId,
		content: summaryText,
		createdAt: now,
		updatedAt: now,
	}).run();
	await folderWriter.writeVtfFolder(created.id, toVtfContent(created), created.id);
	await mkdir(join(dataDir, "summaries"), { recursive: true });
	await Bun.write(join(dataDir, "summaries", `${summaryId}.md`), summaryText);
	seeded.set(created.id, { character: created, chatId, branchId, messageId, summaryId });
	return created.id;
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-merge-analysis-"));
	dataDir = join(dataRoot, "data");
	dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	stores = await createStoreContainer(dbPath, dataDir);
	stagingRoot = backupStagingRoot(dataDir);
	folderWriter = new CharacterFolder(new ContentStore({ fileStore: createFileStore(dataDir) }));

	// Two characters whose rows, folders, version documents and summaries agree
	// (the production post-change state), one provider key, one proxy password.
	charAId = await seedCharacterWithChat("Align A", "live description A", "hello from A", "live summary text A");
	charBId = await seedCharacterWithChat("Align B", "live description B", "hello from B", "live summary text B");
	await stores.providers.create({
		name: "Merge Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: "sk-vt-merge-seed-KEY",
	});
	await stores.proxies.create({
		name: "Merge Seed Proxy",
		url: "https://proxy.example.com:8080",
		username: "seeduser",
		password: "proxy-pass-SECRET",
	});

	// The live fixture becomes a production-like post-change install: the
	// second open takes the real path (pre-existing file), runs the storage
	// reconcile and the retired-file move against this data dir, and fills the
	// content columns from the folders written above.
	await createStoreContainer(dbPath, dataDir, { storageReconcile: { dataDir } });

	readRunningMigrationJournal = async (): Promise<RunningMigrationJournal> => {
		const rows = stores.db.$client
			.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid")
			.all() as { created_at: number }[];
		const last = rows.at(-1);
		return {
			lastCreatedAt: last === undefined ? null : Number(last.created_at),
			appliedMigrationCount: rows.length,
		};
	};
});

// ─── Shared helpers ──────────────────────────────────────────────────────────

async function createBackupBytes(secretsIncluded: boolean, tracesIncluded: boolean): Promise<Uint8Array> {
	const created = await createVtBackup({
		dataDir,
		dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded,
		tracesIncluded,
	});
	return new Uint8Array(await new Response(created.archive).arrayBuffer());
}

interface StagedPaths {
	readonly uploadDir: string;
	readonly archivePath: string;
	readonly extractedDir: string;
}

/** Stage archive bytes in the exact production staging layout. */
async function stageArchive(bytes: Uint8Array): Promise<StagedPaths> {
	const uploadDir = join(stagingRoot, randomUUID());
	await mkdir(uploadDir, { recursive: true });
	const archivePath = join(uploadDir, STAGED_ARCHIVE_NAME);
	await writeFile(archivePath, bytes);
	return { uploadDir, archivePath, extractedDir: join(uploadDir, "extracted") };
}

async function validate(archivePath: string): Promise<ValidatedBackup> {
	return await validateStagedBackup({
		archivePath,
		stagingRoot,
		dataDir,
		readRunningMigrationJournal,
	});
}

/** Stage, validate, then analyse against THIS install's database. */
async function analyseArchive(bytes: Uint8Array, secretsIncluded: boolean): Promise<{ validated: ValidatedBackup; analysis: MergeAnalysis; staged: StagedPaths }> {
	const staged = await stageArchive(bytes);
	const validated = await validate(staged.archivePath);
	// The analyser answers { analysis, copyPath } since BR-8 (the merge
	// staging consumes the kept upgraded copy); the pinned boundary here is
	// the analysis itself.
	const { analysis } = await analyseStagedBackupForMerge({
		extractionDir: validated.extractionDir,
		dbFile: validated.dbFile,
		rootPrefix: validated.rootPrefix,
		currentDbPath: dbPath,
		currentDataDir: dataDir,
		secretsIncluded,
		...analysisTestRemovalSeams(),
	});
	return { validated, analysis, staged };
}

/**
 * The analysis cases' removal seams. bun:sqlite releases a closed file
 * handle at GC time, not at close() — the analyser closes every handle of
 * the temp copy in its finally, but the file stays locked until the GC
 * happens to run, so the production-default removal pays the real backoff
 * lottery per case: measured solo, the schedule's 0+1+2+4+8 s waits put a
 * case at ~15.2 s whenever the GC runs late, and a case that loses the race
 * past the whole 31 s budget times out at 30 s AND leaves its copy in the
 * staging root (which then cascade-fails the FIX-V1 order test's
 * leftovers assertion). None of the analysis cases asserts the removal —
 * the FIX-V1 order test below owns that boundary, real removal included,
 * with the same technique: a forced synchronous GC makes the closed handle
 * release on the first rm attempt, so the SAME assertions run without the
 * lottery. The capped delay only ever pays if a rm still fails (the real
 * schedule's shape, bounded).
 */
function analysisTestRemovalSeams(): { rm: (path: string) => Promise<void>; delay: (ms: number) => Promise<void> } {
	return {
		rm: async (path) => {
			Bun.gc(true);
			await rm(path, { force: true });
		},
		delay: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 250))),
	};
}

/** The analysis covers the ONE entity list, and a backup entity is always in
 *  exactly one bucket: new + identical + conflict equals the preview's count
 *  of that root's rows (both are backup-side counts). Since RV-9 the list
 *  also names the file-only content roots (themes and the skill roots —
 *  this fixture carries no such files, so they answer zeros). */
function expectAnalysisCoversEntityList(analysis: MergeAnalysis, validated: ValidatedBackup): void {
	expect(Object.keys(analysis).sort()).toEqual(
		[...ROOT_ENTITIES.map((rule) => rule.root), ...MERGE_FILE_ROOTS.map((root) => root.path)].sort(),
	);
	for (const root of MERGE_FILE_ROOTS) {
		expect(analysis[root.path]).toEqual({ new: 0, identical: 0, conflict: 0 });
	}
	for (const rule of ROOT_ENTITIES) {
		const counts = analysis[rule.root];
		// The root name rides in both strings so a failure names its root.
		expect(`${rule.root}: ${counts.new + counts.identical + counts.conflict}`).toBe(
			`${rule.root}: ${validated.preview.entityCounts[rule.root]}`,
		);
	}
}

// ─── The analysis cases ──────────────────────────────────────────────────────

describe("merge analysis over a same-install backup", () => {
	it("counts everything as identical with zero conflicts", async () => {
		const bytes = await createBackupBytes(false, false);
		const { validated, analysis } = await analyseArchive(bytes, false);

		expectAnalysisCoversEntityList(analysis, validated);
		expect(analysis.characters).toEqual({ new: 0, identical: 2, conflict: 0 });
		// BR-12c: the chats entry always carries the kind fields (all zero
		// here — nothing differs).
		expect(analysis.chats).toEqual({ new: 0, identical: 2, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 });
		expect(analysis.provider_profiles).toEqual({ new: 0, identical: 1, conflict: 0 });
		expect(analysis.proxy_profiles).toEqual({ new: 0, identical: 1, conflict: 0 });
		// Never-analysed roots stay at zero even on a green same-install run.
		expect(analysis.prompt_traces).toEqual({ new: 0, identical: 0, conflict: 0 });
		expect(analysis.assets).toEqual({ new: 0, identical: 0, conflict: 0 });
	}, SLOW_TEST_TIMEOUT_MS);

	it("splits a divergent edit (conflict) from an untouched character (identical); current-only entities are not counted", async () => {
		const bytes = await createBackupBytes(false, false);
		await stores.characters.create({ name: "Late Addition", description: "added after the backup" });
		stores.db.$client
			.query("UPDATE characters SET description = ? WHERE id = ?")
			.run("edited after the backup", charAId);

		const { validated, analysis } = await analyseArchive(bytes, false);

		// The three buckets partition the BACKUP's entities: A (edited on the
		// current install) is a conflict, B is identical, and the character
		// created after the backup exists only in the CURRENT install — the
		// merge decides nothing about it, so no bucket counts it.
		expectAnalysisCoversEntityList(analysis, validated);
		expect(analysis.characters).toEqual({ new: 0, identical: 1, conflict: 1 });
		expect(analysis.chats).toEqual({ new: 0, identical: 2, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 });
		expect(analysis.provider_profiles).toEqual({ new: 0, identical: 1, conflict: 0 });
	}, SLOW_TEST_TIMEOUT_MS);

	it("a row present on only one side brings nothing the chat lacks (the chat is not a conflict)", async () => {
		const bytes = await createBackupBytes(false, false);
		const chat = seeded.get(charAId)!;
		stores.db.insert(messages).values({
			id: `msg-late-${randomUUID()}`,
			chatId: chat.chatId,
			branchId: chat.branchId,
			role: "assistant",
			authorType: "character",
			position: 1,
			content: "sent after the backup",
			state: "active",
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		}).run();

		const { validated, analysis } = await analyseArchive(bytes, false);

		// The late message exists only in the current install: its chat is a
		// NO-OP since BR-12c (the rows differ, the backup brings nothing the
		// chat lacks), so both chats count identical and no policy is asked;
		// every character (whose rows ride inside this backup) is identical —
		// counted against this backup's own entity count so the test stays
		// self-contained.
		expect(analysis.chats).toEqual({ new: 0, identical: 2, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 });
		expect(analysis.characters).toEqual({
			new: 0,
			identical: validated.preview.entityCounts.characters,
			conflict: 0,
		});
	}, SLOW_TEST_TIMEOUT_MS);

	it("a timestamp-only difference is not a conflict (bookkeeping is not content)", async () => {
		const bytes = await createBackupBytes(false, false);
		stores.db.$client
			.query("UPDATE characters SET updated_at = ? WHERE id = ?")
			.run("2030-01-01T00:00:00.000Z", charAId);

		const { validated, analysis } = await analyseArchive(bytes, false);

		// Every character stays identical — counted against this backup's own
		// entity count so the test stays self-contained.
		expect(analysis.characters).toEqual({
			new: 0,
			identical: validated.preview.entityCounts.characters,
			conflict: 0,
		});
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("disjoint installs", () => {
	it("counts every foreign entity as new with zero conflicts", async () => {
		// A second install over its own root: one character, no chats.
		const otherRoot = join(dataRoot, "other-install");
		const otherDataDir = join(otherRoot, "data");
		const otherDbPath = join(otherDataDir, "vibe-tavern.db");
		await mkdir(otherDataDir, { recursive: true });
		const otherStores = await createStoreContainer(otherDbPath, otherDataDir);
		await otherStores.characters.create({ name: "Foreign Character", description: "never seen here" });
		const created = await createVtBackup({
			dataDir: otherDataDir,
			dbPath: otherDbPath,
			vtVersion: VT_VERSION,
			secretsIncluded: false,
			tracesIncluded: false,
		});
		const bytes = new Uint8Array(await new Response(created.archive).arrayBuffer());

		const staged = await stageArchive(bytes);
		const validated = await validate(staged.archivePath);
		const { analysis } = await analyseStagedBackupForMerge({
			extractionDir: validated.extractionDir,
			dbFile: validated.dbFile,
			rootPrefix: validated.rootPrefix,
			currentDbPath: dbPath,
			currentDataDir: dataDir,
			secretsIncluded: false,
			...analysisTestRemovalSeams(),
		});

		expectAnalysisCoversEntityList(analysis, validated);
		expect(analysis.characters).toEqual({ new: 1, identical: 0, conflict: 0 });
		expect(analysis.chats).toEqual({ new: 0, identical: 0, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 });
		expect(analysis.provider_profiles).toEqual({ new: 0, identical: 0, conflict: 0 });
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("a backup older than the storage change", () => {
	it("is analysed with the text the user saw — staged files fill the copy's empty content columns", async () => {
		// The plan's scenario: a pre-storage-change install's text lived in the
		// files, so a bare migration would leave the copy's content columns
		// empty and flag everything as a conflict. The fixture replays it: the
		// snapshot's `character_versions.content_json` and `chat_summaries.content`
		// are nulled and the storage markers stripped, and the OLD text files are
		// staged — one character's files matching what the user saw (the live
		// row's own text), one carrying the OLD divergent text.
		const baseBytes = await createBackupBytes(false, false);
		const baseZip = join(dataRoot, "artifacts", "prechange-base.zip");
		const baseDir = join(dataRoot, "artifacts", "prechange-base");
		await mkdir(join(dataRoot, "artifacts"), { recursive: true });
		await writeFile(baseZip, baseBytes);
		await extractArchive(baseZip, baseDir);
		const baseDbBytes = new Uint8Array(await readFile(join(baseDir, "vibe-tavern.db")));

		const scratch = join(dataRoot, "prechange");
		await mkdir(join(scratch, "summaries"), { recursive: true });
		await Bun.write(join(scratch, "vibe-tavern.db"), baseDbBytes);
		const editDb = new Database(join(scratch, "vibe-tavern.db"));
		try {
			editDb.run("UPDATE character_versions SET content_json = NULL");
			editDb.run("UPDATE chat_summaries SET content = NULL");
			editDb.run("DELETE FROM app_data_migrations");
			editDb.run("DELETE FROM storage_reconcile_progress");
		} finally {
			editDb.close();
		}

		const align = seeded.get(charAId)!;
		const diverge = seeded.get(charBId)!;
		// The folders stage the CURRENT live rows' text (whatever earlier tests
		// changed): the matching folder equals what the user saw today; the
		// diverging one carries the old install's text.
		const alignCurrent = await stores.characters.getById(charAId);
		const divergeCurrent = await stores.characters.getById(charBId);
		if (alignCurrent === null || divergeCurrent === null) throw new Error("seeded characters missing from the live store");
		// The active version document tracks the character content (a real
		// store edit keeps them in step; the raw-SQL edits above did not) —
		// synced here so the matching character analyses identical down to its
		// version row.
		stores.db.$client
			.query("UPDATE character_versions SET content_json = ? WHERE character_id = ?")
			.run(JSON.stringify(toVtfContent(alignCurrent)), charAId);
		stores.db.$client
			.query("UPDATE character_versions SET content_json = ? WHERE character_id = ?")
			.run(JSON.stringify(toVtfContent(divergeCurrent)), charBId);
		const scratchFolders = new CharacterFolder(new ContentStore({ fileStore: createFileStore(scratch) }));
		// Matching: the folder text equals the row text the user saw.
		await scratchFolders.writeVtfFolder(charAId, toVtfContent(alignCurrent), charAId);
		// Diverging: the folder carries the OLD install's text.
		await scratchFolders.writeVtfFolder(
			charBId,
			{ ...toVtfContent(divergeCurrent), description: "the old install's divergent text" },
			charBId,
		);
		await Bun.write(join(scratch, "summaries", `${align.summaryId}.md`), "live summary text A");
		await Bun.write(join(scratch, "summaries", `${diverge.summaryId}.md`), "the old install's summary text");

		const created = await createVtBackup({
			dataDir: scratch,
			dbPath: join(scratch, "vibe-tavern.db"),
			vtVersion: VT_VERSION,
			secretsIncluded: false,
			tracesIncluded: false,
		});
		const bytes = new Uint8Array(await new Response(created.archive).arrayBuffer());

		const { validated, analysis } = await analyseArchive(bytes, false);

		// Exactly ONE character conflict (the divergent one) proves the
		// reconcile fed the comparison: with EMPTY content columns the A-side
		// version documents would differ from the live rows too (every
		// character a conflict) — and chats would flag both summaries. The
		// identical counts run against this backup's own entity counts so the
		// test stays self-contained (the fixture's other characters, whatever
		// earlier tests added, carry rows identical on both sides).
		expect(analysis.characters.conflict).toBe(1);
		expect(analysis.characters.new).toBe(0);
		expect(analysis.characters.identical).toBe(validated.preview.entityCounts.characters - 1);
		// The chat whose reconciled summary differs from the live row is a
		// BRANCH conflict (an equal history whose other owned rows differ —
		// BR-12c's branch scope); the untouched chat counts identical.
		expect(analysis.chats).toEqual({ new: 0, identical: 1, conflict: 1, added: 0, branchConflicts: 1, chatWideConflicts: 0 });
		expect(analysis.provider_profiles).toEqual({ new: 0, identical: 1, conflict: 0 });
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("secret columns", () => {
	it("a keys-off backup's missing secrets are not conflicts; the flag gates the exclusion", async () => {
		// The snapshot's key columns are nulled by the producer's scrub; with
		// secretsIncluded=false the comparison ignores them (identical), with
		// true they are content like any column (conflict) — the control proves
		// the flag actually gates something.
		const bytes = await createBackupBytes(false, false);
		const { analysis } = await analyseArchive(bytes, false);
		expect(analysis.provider_profiles).toEqual({ new: 0, identical: 1, conflict: 0 });
		expect(analysis.proxy_profiles).toEqual({ new: 0, identical: 1, conflict: 0 });

		const { analysis: withSecrets } = await analyseArchive(bytes, true);
		expect(withSecrets.provider_profiles).toEqual({ new: 0, identical: 0, conflict: 1 });
		expect(withSecrets.proxy_profiles).toEqual({ new: 0, identical: 0, conflict: 1 });
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("never-analysed tables", () => {
	it("traces added after the backup are not conflicts and do not touch chats", async () => {
		const bytes = await createBackupBytes(false, false);
		const chat = seeded.get(charAId)!;
		stores.db.insert(promptTraces).values({
			id: `trace-${randomUUID()}`,
			chatId: chat.chatId,
			branchId: chat.branchId,
			messageId: chat.messageId,
			model: "test-model",
			presetName: "test preset",
			assembledLayersJson: Buffer.from("{}"),
			tokenAccountingJson: "{}",
			latencyMs: 1,
			createdAt: new Date().toISOString(),
		}).run();

		const { analysis } = await analyseArchive(bytes, false);

		expect(analysis.prompt_traces).toEqual({ new: 0, identical: 0, conflict: 0 });
		expect(analysis.chats).toEqual({ new: 0, identical: 2, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 });
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("the temp copy never lingers", () => {
	it("leaves the upload dir with only the staged archive and extracted/", async () => {
		const bytes = await createBackupBytes(false, false);
		const { staged } = await analyseArchive(bytes, false);
		expect((await readdir(staged.uploadDir)).sort()).toEqual([STAGED_ARCHIVE_NAME, "extracted"]);
	}, SLOW_TEST_TIMEOUT_MS);
});

// ─── The schema guard ────────────────────────────────────────────────────────

/** Read-only merge facts from a migrated DB: columns, PK, single-column
 *  UNIQUE columns and CASCADE-aware FKs. */
async function readMergeFacts(path: string): Promise<MergeSchemaFacts[]> {
	const sqlite = new Database(path, { readonly: true });
	try {
		const tables = (sqlite
			.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
			.all()) as { name: string }[];
		return tables.map((t) => {
			const info = sqlite.query(`PRAGMA table_info('${t.name}')`).all() as { name: string; pk: number }[];
			const foreignKeys = sqlite.query(`PRAGMA foreign_key_list('${t.name}')`).all() as {
				from: string;
				table: string;
				to: string | null;
				on_delete: string;
			}[];
			const indexes = sqlite.query(`PRAGMA index_list('${t.name}')`).all() as {
				name: string;
				unique: number;
				origin: string;
				partial: number;
			}[];
			const uniqueColumns = indexes
				.filter((idx) => idx.unique === 1 && idx.partial === 0 && idx.origin !== "pk")
				.map((idx) => sqlite.query(`PRAGMA index_info('${idx.name}')`).all() as { name: string | null }[])
				.filter((columns) => columns.length === 1 && columns[0] !== null && columns[0]!.name !== null)
				.map((columns) => columns[0]!.name as string)
				.sort();
			return {
				table: t.name,
				columns: info.map((c) => c.name),
				primaryKeys: info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name),
				uniqueColumns,
				foreignKeys: foreignKeys.map((fk) => ({
					column: fk.from,
					targetTable: fk.table,
					to: typeof fk.to === "string" && fk.to !== "" ? fk.to : undefined,
					onDelete: fk.on_delete,
				})),
			};
		});
	} finally {
		sqlite.close();
	}
}

describe("merge-analysis chain guard", () => {
	it("every owned table of every content root reaches its root over cascade FKs", async () => {
		const facts = await readMergeFacts(dbPath);
		expect(facts.length).toBeGreaterThanOrEqual(90);
		const violations = findMergeAnalysisChainViolations(facts);
		expect(violations.map((v) => `${v.rule}: ${v.detail}`).join("\n")).toBe("");
		expect(violations).toHaveLength(0);
	}, SLOW_TEST_TIMEOUT_MS);

	it("names an owned table whose every cascade chain is severed", async () => {
		const facts = await readMergeFacts(dbPath);
		const target = facts.find((f) => f.table === "chat_agent_settings");
		if (!target) throw new Error("chat_agent_settings missing from schema facts");
		const severed: MergeSchemaFacts = {
			...target,
			foreignKeys: target.foreignKeys.map((fk) => ({ ...fk, onDelete: "NO ACTION" })),
		};
		const violations = findMergeAnalysisChainViolations(facts.map((f) => (f.table === target.table ? severed : f)));
		expect(violations.some((v) => v.detail.includes("chat_agent_settings"))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("keeps green while at least one cascade chain survives (multi-chain tables)", async () => {
		// messages reaches chats over chat_id AND over branch_id → chat_branches;
		// severing only the direct edge must not fire — the analysis attributes
		// rows through every surviving chain.
		const facts = await readMergeFacts(dbPath);
		const target = facts.find((f) => f.table === "messages");
		if (!target) throw new Error("messages missing from schema facts");
		const severed: MergeSchemaFacts = {
			...target,
			foreignKeys: target.foreignKeys.map((fk) =>
				fk.targetTable === "chats" ? { ...fk, onDelete: "NO ACTION" } : fk,
			),
		};
		expect(findMergeAnalysisChainViolations(facts.map((f) => (f.table === target.table ? severed : f)))).toHaveLength(0);
	}, SLOW_TEST_TIMEOUT_MS);
});

// ─── FIX-V1: the temp copy's removal — the closed-handle budget ──────────────
//
// The live defect: on this Windows machine the FIRST validation logged "the
// temp copy could not be removed and is left for the staging sweep" — the old
// 3.5 s window (0/0.5/1/2 s) lost the race against bun:sqlite's ASYNCHRONOUS
// handle release, and a database-sized copy (~700 MB) lingered per validation
// until the next start. After: every handle of the copy is closed before the
// removal (the analysis's own finally), the copy's SIDECARS are attempted
// before the copy itself, and the removal backs off over tens of seconds —
// still non-fatal when it finally fails (the sweep owns the leftover).

describe("removeTempCopyPaths — the removal's backoff budget (FIX-V1)", () => {
	it("removes a held copy once the handle releases: retries with a backoff, no warning on success", async () => {
		let failuresLeft = 2;
		const removed: string[] = [];
		const delays: number[] = [];
		const warns: string[] = [];
		await removeTempCopyPaths(["/staging/.tmp-merge-analysis-x.db"], {
			rm: async (path) => {
				if (failuresLeft > 0) {
					failuresLeft -= 1;
					throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
				}
				removed.push(path);
			},
			delay: async (ms) => { delays.push(ms); },
			warn: (message) => { warns.push(message); },
		});
		expect(removed).toEqual(["/staging/.tmp-merge-analysis-x.db"]);
		// Only the LOCKED attempts pay the wait — 1 s then 2 s; a clean close
		// removes on the first try (no delay at all).
		expect(delays).toEqual([1000, 2000]);
		expect(warns).toEqual([]);
	});

	it("a removal that survives the whole budget is a warning naming the path, never a failure", async () => {
		const delays: number[] = [];
		const warns: string[] = [];
		await expect(
			removeTempCopyPaths(["/staging/.tmp-merge-analysis-y.db"], {
				rm: async () => {
					throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
				},
				delay: async (ms) => { delays.push(ms); },
				warn: (message) => { warns.push(message); },
			}),
		).resolves.toBeUndefined();
		// The schedule spans TENS OF SECONDS (0 + 1 + 2 + 4 + 8 + 16 = 31 s) —
		// the constant is pinned directly so shrinking it back under the
		// measured async-release window cannot pass silently.
		expect(TEMP_COPY_REMOVAL_DELAYS_MS).toEqual([0, 1000, 2000, 4000, 8000, 16000]);
		expect(delays).toEqual([1000, 2000, 4000, 8000, 16000]);
		expect(delays.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(30_000);
		expect(warns).toHaveLength(1);
		expect(warns[0]).toContain("/staging/.tmp-merge-analysis-y.db");
		expect(warns[0]).toContain("staging sweep");
	});
});

describe("analyseStagedBackupForMerge — the temp copy's removal order (FIX-V1)", () => {
	it("attempts the copy's sidecars before the copy itself and leaves nothing in the staging tree", async () => {
		const bytes = await createBackupBytes(false, false);
		const staged = await stageArchive(bytes);
		const validated = await validate(staged.archivePath);
		const removalOrder: string[] = [];
		await analyseStagedBackupForMerge({
			extractionDir: validated.extractionDir,
			dbFile: validated.dbFile,
			rootPrefix: validated.rootPrefix,
			currentDbPath: dbPath,
			currentDataDir: dataDir,
			secretsIncluded: false,
			rm: async (path) => {
				removalOrder.push(path);
				// The closed sqlite handle's release: the pending-restore
				// fixture's synchronous full GC first, and the backoff's REAL
				// waits, capped — the schedule's shape (ascending waits, only
				// the locked attempts pay) with bounded wall time. The unit
				// tests above pin the exact schedule; this pin's job is the
				// ORDER and the real removal, and a no-op delay loses that
				// race against the OS's asynchronous unlock under load
				// (measured: six no-op attempts inside ~200 ms all fail while
				// the kernel still holds the lock).
				Bun.gc(true);
				await rm(path, { force: true });
			},
			delay: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 250))),
		});
		// The copy is gone from the staging root — a real removal, not a
		// recorder's fiction.
		const leftovers = (await readdir(stagingRoot)).filter((name) => name.startsWith(".tmp-merge-analysis-"));
		expect(leftovers).toEqual([]);
		// The sidecars were attempted BEFORE the copy itself: every sidecar
		// path precedes the main copy's path in the recorded order.
		const mainIndex = removalOrder.findIndex((path) => !path.endsWith("-wal") && !path.endsWith("-shm"));
		expect(mainIndex).toBeGreaterThan(0);
		expect(removalOrder.slice(0, mainIndex).every((path) => path.endsWith("-wal") || path.endsWith("-shm"))).toBe(true);
		expect(removalOrder[mainIndex]).toContain(".tmp-merge-analysis-");
	}, SLOW_TEST_TIMEOUT_MS);
});
