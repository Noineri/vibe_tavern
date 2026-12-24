/**
 * RV-5a (DATA_BACKUP_RESTORE_PLAN wave 9 item 5, first half): a LEGACY
 * data-dir zip that carries the SQLite database TOGETHER WITH its
 * write-ahead log must fold the log's committed frames into the database on
 * an isolated copy BEFORE exclusion and validation — the preview, the merge
 * analysis and the replace swap all read the one extracted file, so one
 * reconciliation fixes all three — and a log that cannot fold in NEVER
 * refuses the restore (owner, 2026-12-12: the user is never blocked from
 * trying to repair an install): the database is restored as it stands and
 * the dropped-entries report says what happened to the log.
 *
 * Every fixture is REAL files: the databases are template-backed stores
 * (`createStoreContainer`) held OPEN while their db and `-wal` bytes are
 * copied, so the committed transactions live only in the log — exactly like
 * a zip of a running install. An UNCOMMITTED transaction in the same log
 * must not count (its rows stay invisible), a log the database already
 * contains (a passive checkpoint backfilled the frames, the file kept them)
 * is dropped with the ordinary report, and a log that cannot be reconciled
 * with the database beside it (page sizes differ — the one detectable
 * mismatched pair) is dropped with a report that the last changes may be
 * missing, never a refusal.
 *
 * The case a pair CANNOT be caught: a foreign log with the SAME page size
 * folds silently and `PRAGMA integrity_check` answers ok (probed) — SQLite
 * itself cannot tell it from this database's own log, and neither can this
 * module; that limit is documented where the reconciliation lives.
 *
 * OF-1 (owner decision 2026-12-13): the log's own read is BOUNDED and never
 * refuses — a log that cannot be opened, one whose read fails mid-way, and
 * one larger than the read's budget all keep the archive's own database and
 * answer the may-be-missing report; the validation resolves normally (the
 * route never sees a 500). The budget is a seam so a real-sized fixture
 * exercises the bound; the production constant is pinned on its own.
 *
 * forks: 2 — of services/api/test/backup-validator.test.ts (stageArchive,
 * the staged-layout helper and the validate-over-roots idiom); the first
 * fork is services/api/test/backup-validate-api.test.ts.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readFile, readdir, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { zipSync } from "fflate";
import { createStoreContainer, characters, chats, chatBranches, messages, type StoreContainer } from "@vibe-tavern/db";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "../src/domain/backup/upload-staging.js";
import { DATA_DIR_EXCLUSIONS } from "../src/domain/backup/backup-inventory.js";
import {
	validateStagedBackup,
	type RunningMigrationJournal,
	type ValidatedBackup,
} from "../src/domain/backup/backup-validator.js";
import {
	FOLDED_WAL_SIDECAR_REASON,
	LEGACY_WAL_READ_BUDGET_BYTES,
	LOST_WAL_SIDECAR_REASON,
	readLegacyWalBytes,
	scanLegacyWal,
	type ReadLegacyWalBytes,
} from "../src/domain/backup/legacy-wal-reconcile.js";

let dataRoot = "";
let stagingRoot = "";
let dataDir = "";
/** The source install's db and sidecar bytes, copied WHILE its connection
 *  holds the committed transactions (they live only in the log). */
let committedDbBytes = new Uint8Array(0);
let committedWalBytes = new Uint8Array(0);
/** A presence-realistic stand-in for the volatile `-shm` sidecar (the real
 *  file is memory-mapped and locked while the connection holds it). */
const shmStandIn = new Uint8Array(32768);
/** Bytes of a log that carries a committed transaction PLUS an uncommitted
 *  tail (the tail's frames spilled into the log — pinned by the scan). */
let uncommittedTailDbBytes = new Uint8Array(0);
let uncommittedTailWalBytes = new Uint8Array(0);
/** Bytes of a pair whose log the database already contains (a passive
 *  checkpoint backfilled the frames; the file kept them). */
let stalePairDbBytes = new Uint8Array(0);
let stalePairWalBytes = new Uint8Array(0);
let currentDbPath = "";
let readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const encode = (value: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(value);

/**
 * Normalize a freshly opened fixture store: fold whatever the template write
 * and the WAL conversion left in the log back into the main file and shrink
 * the log to zero. WITHOUT this the fixture's db/wal split depends on where
 * SQLite's conversion and checkpoint timing put the pages (observed: green
 * isolated, checkpointed main file under the loaded full-suite gate) — after
 * it, the schema sits in the main file deterministically and only the calls
 * made AFTER this checkpoint live in the log.
 */
async function checkpointTruncate(client: StoreContainer["db"]["$client"]): Promise<void> {
	const row = client.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as Record<string, unknown>;
	expect(Number(row["busy"])).toBe(0);
}

const WAL_EXCLUSION_REASON = DATA_DIR_EXCLUSIONS.find((entry) => entry.entry === "vibe-tavern.db-wal")?.reason;
const SHM_EXCLUSION_REASON = DATA_DIR_EXCLUSIONS.find((entry) => entry.entry === "vibe-tavern.db-shm")?.reason;

interface StagedPaths {
	readonly uploadDir: string;
	readonly archivePath: string;
	readonly extractedDir: string;
}

/** Stage archive bytes in the exact production layout BR-4's staging module
 *  produces: `<stagingRoot>/<uploadId>/archive.vtbackup`. fork #2 of
 *  services/api/test/backup-validator.test.ts's stageArchive. */
async function stageArchive(uploadId: string, bytes: Uint8Array): Promise<StagedPaths> {
	const uploadDir = join(stagingRoot, uploadId);
	await mkdir(uploadDir, { recursive: true });
	const archivePath = join(uploadDir, STAGED_ARCHIVE_NAME);
	await writeFile(archivePath, bytes);
	return { uploadDir, archivePath, extractedDir: join(uploadDir, "extracted") };
}

function validate(archivePath: string, currentDbPathOverride?: string, seams?: { logReadBudgetBytes?: number; readLog?: ReadLegacyWalBytes }): Promise<ValidatedBackup> {
	return validateStagedBackup({
		archivePath,
		stagingRoot,
		dataDir,
		readRunningMigrationJournal,
		...(currentDbPathOverride !== undefined ? { currentDbPath: currentDbPathOverride } : {}),
		...(seams?.logReadBudgetBytes !== undefined ? { logReadBudgetBytes: seams.logReadBudgetBytes } : {}),
		...(seams?.readLog !== undefined ? { readLog: seams.readLog } : {}),
	});
}

/** Seed one character; `chatIds` each get a branch and two messages. */
async function seedInstall(db: StoreContainer["db"], charId: string, chatIds: readonly string[]): Promise<void> {
	const now = new Date().toISOString();
	db.insert(characters).values({
		id: charId,
		name: `LegacyWalChar-${charId}`,
		description: "",
		alternateGreetingsJson: "[]",
		extensionsJson: "{}",
		tagsJson: "[]",
		status: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	for (const [index, chatId] of chatIds.entries()) {
		db.insert(chats).values({
			id: chatId,
			characterId: charId,
			personaId: null,
			activeBranchId: `branch-${chatId}`,
			promptPresetId: null,
			title: `legacy wal chat ${index}`,
			createdAt: now,
			updatedAt: now,
		}).run();
		db.insert(chatBranches).values({
			id: `branch-${chatId}`,
			chatId,
			parentBranchId: null,
			label: `branch-${chatId}`,
			createdAt: now,
		}).run();
		for (const [position, role] of [0, 1].entries()) {
			db.insert(messages).values({
				id: `msg-${chatId}-${position}`,
				chatId,
				branchId: `branch-${chatId}`,
				role: role === 0 ? "user" : "assistant",
				authorType: role === 0 ? "user" : "character",
				position,
				content: `legacy wal message ${position} of ${chatId}`,
				state: "active",
				createdAt: now,
				updatedAt: now,
			}).run();
		}
	}
}

/** Copy the db file and its `-wal` sidecar WHILE the owning connection stays
 *  open — the only way the log outlives the copy. The `-shm` sidecar is NOT
 *  copied: it is memory-mapped and locked on Windows while the connection
 *  holds it, and it is volatile shared memory anyway — the fixture zips a
 *  presence-realistic zero-filled stand-in (the validator treats it as the
 *  excluded sidecar whatever its bytes are; the reconciliation never reads
 *  or copies it). */
async function copyPairBytes(dbPath: string): Promise<{ db: Uint8Array<ArrayBuffer>; wal: Uint8Array<ArrayBuffer> }> {
	const db = new Uint8Array(await readFile(dbPath));
	const wal = new Uint8Array(await readFile(`${dbPath}-wal`));
	expect(wal.byteLength).toBeGreaterThan(0);
	return { db, wal };
}

/** Open a READ-ONLY copy of a validated (or fixture) db file and read the
 *  row counts — never the extracted file in place (the validator's own
 *  rule: opening next to the extracted set would materialize sidecars). */
async function readCounts(dbFile: string): Promise<{ characters: number; chats: number; messages: number }> {
	const copyPath = join(dataRoot, "assert-copies", `${randomUUID()}.db`);
	await mkdir(join(dataRoot, "assert-copies"), { recursive: true });
	await writeFile(copyPath, new Uint8Array(await readFile(dbFile)));
	const db = new Database(copyPath, { readonly: true });
	try {
		const count = (table: string): number => {
			const row = db.query(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number };
			return Number(row.c);
		};
		return { characters: count("characters"), chats: count("chats"), messages: count("messages") };
	} finally {
		db.close();
	}
}

/** The legacy zip body: the data folder of a running install — db, sidecars,
 *  and two content files so the extracted set is non-trivial. */
function legacyZip(entries: { db: Uint8Array<ArrayBuffer>; wal: Uint8Array<ArrayBuffer> | null; shm: Uint8Array<ArrayBuffer> | null }): Record<string, Uint8Array<ArrayBuffer>> {
	const zip: Record<string, Uint8Array<ArrayBuffer>> = {
		"data/vibe-tavern.db": entries.db,
		"data/characters/mira.json": encode(JSON.stringify({ name: "Mira" })),
		"data/assets/avatar.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
	};
	if (entries.wal !== null) zip["data/vibe-tavern.db-wal"] = entries.wal;
	if (entries.shm !== null) zip["data/vibe-tavern.db-shm"] = entries.shm;
	return zip;
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-legacy-wal-"));

	// (1) The review's fixture source: a real install whose committed
	// transactions sit ONLY in the log — two chats the preview must report.
	const sourceDir = join(dataRoot, "source-data");
	await mkdir(sourceDir, { recursive: true });
	const source = await createStoreContainer(join(sourceDir, "vibe-tavern.db"), sourceDir);
	await checkpointTruncate(source.db.$client);
	await seedInstall(source.db, "char-legacy-1", ["chat-legacy-a", "chat-legacy-b"]);
	const committedPair = await copyPairBytes(join(sourceDir, "vibe-tavern.db"));
	committedDbBytes = committedPair.db;
	committedWalBytes = committedPair.wal;
	// The committed content is in the log, not the main file: the raw db bytes
	// alone carry ZERO chat rows — the stale content a plain drop would
	// restore. (The explicit checkpoint above normalized the store first, so
	// the schema sits in the main file deterministically and only the seeded
	// rows live in the log — whatever checkpoint timing SQLite chose.)
	{
		const probePath = join(dataRoot, "assert-copies", `raw-source-${randomUUID()}.db`);
		await mkdir(join(dataRoot, "assert-copies"), { recursive: true });
		await writeFile(probePath, committedDbBytes);
		const raw = new Database(probePath, { readonly: true });
		try {
			const row = raw.query("SELECT COUNT(*) AS c FROM chats").get() as { c: number };
			expect(Number(row.c)).toBe(0);
		} finally {
			raw.close();
		}
	}

	// (2) The uncommitted-tail source: one committed chat, then a HELD
	// transaction whose pages spill into the log (a tiny page cache forces
	// the spill) and must NOT count.
	const tailDir = join(dataRoot, "tail-data");
	await mkdir(tailDir, { recursive: true });
	const tail = await createStoreContainer(join(tailDir, "vibe-tavern.db"), tailDir);
	await checkpointTruncate(tail.db.$client);
	await seedInstall(tail.db, "char-legacy-tail", ["chat-tail-committed"]);
	{
		const raw = tail.db.$client;
		raw.exec("PRAGMA cache_size = 2");
		raw.exec("BEGIN");
		const now = new Date().toISOString();
		raw.run(
			"INSERT INTO chats (id, character_id, persona_id, active_branch_id, prompt_preset_id, title, created_at, updated_at) VALUES (?, ?, NULL, ?, NULL, ?, ?, ?)",
			["chat-tail-ghost", "char-legacy-tail", "branch-chat-tail-ghost", "uncommitted ghost chat", now, now],
		);
		raw.run(
			"INSERT INTO chat_branches (id, chat_id, parent_branch_id, label, created_at) VALUES (?, ?, NULL, ?, ?)",
			["branch-chat-tail-ghost", "chat-tail-ghost", "branch-chat-tail-ghost", now],
		);
		raw.run(
			"INSERT INTO messages (id, chat_id, branch_id, role, author_type, position, content, state, created_at, updated_at) VALUES (?, ?, ?, 'user', 'user', 0, ?, 'active', ?, ?)",
			["msg-tail-ghost", "chat-tail-ghost", "branch-chat-tail-ghost", "ghost".repeat(4096), now, now],
		);
		const tailPair = await copyPairBytes(join(tailDir, "vibe-tavern.db"));
		uncommittedTailDbBytes = tailPair.db;
		uncommittedTailWalBytes = tailPair.wal;
		// The held transaction's frames DID spill: the valid chain carries more
		// frames than commit frames — the scan the reconciliation reads says so.
		const scan = scanLegacyWal(uncommittedTailWalBytes);
		expect(scan.validHeader).toBe(true);
		expect(scan.committedFrames).toBeGreaterThanOrEqual(1);
		expect(scan.frames).toBeGreaterThan(scan.committedFrames);
		raw.exec("ROLLBACK");
		raw.exec("PRAGMA cache_size = -2000");
	}

	// (3) The stale source: the log's frames were already backfilled into the
	// database (a passive checkpoint) but the log file kept them — the pair a
	// zip of a just-checkpointed install carries.
	const staleDir = join(dataRoot, "stale-data");
	await mkdir(staleDir, { recursive: true });
	const stale = await createStoreContainer(join(staleDir, "vibe-tavern.db"), staleDir);
	await checkpointTruncate(stale.db.$client);
	await seedInstall(stale.db, "char-legacy-stale", ["chat-stale-1"]);
	{
		const raw = stale.db.$client;
		const passive = raw.query("PRAGMA wal_checkpoint(PASSIVE)").get() as Record<string, unknown>;
		expect(Number(passive["checkpointed"])).toBeGreaterThan(0);
		const stalePair = await copyPairBytes(join(staleDir, "vibe-tavern.db"));
		stalePairDbBytes = stalePair.db;
		stalePairWalBytes = stalePair.wal;
	}

	// (4) The CURRENT install for the merge analysis: an empty content set.
	const currentDir = join(dataRoot, "current-data");
	await mkdir(currentDir, { recursive: true });
	currentDbPath = join(currentDir, "vibe-tavern.db");
	const current = await createStoreContainer(currentDbPath, currentDir);
	readRunningMigrationJournal = async (): Promise<RunningMigrationJournal> => {
		const rows = current.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
		const last = rows.at(-1);
		return { lastCreatedAt: last === undefined ? null : Number(last.created_at), appliedMigrationCount: rows.length };
	};

	dataDir = join(dataRoot, "restore-install");
	await mkdir(dataDir, { recursive: true });
	stagingRoot = backupStagingRoot(dataDir);
});

describe("a legacy zip whose log holds a committed transaction (the review's fixture)", () => {
	it("folds the log so the preview reports BOTH chats, and reports the sidecar as folded", async () => {
		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: committedDbBytes, wal: committedWalBytes, shm: shmStandIn }))));

		const result = await validate(staged.archivePath);

		// The one outcome the review demanded: the log's committed changes are
		// IN the data every later step reads.
		expect(result.rootPrefix).toBe("data");
		expect(result.manifest).toBeNull();
		expect(result.preview.entityCounts.chats).toBe(2);
		expect(result.preview.entityCounts.characters).toBe(1);
		expect(result.preview.entityCounts.messages).toBeUndefined(); // messages ride the chats root, never a root of their own

		// The extracted file itself carries the folded content — the file the
		// merge analysis copies and the replace swap moves into place.
		const counts = await readCounts(result.dbFile);
		expect(counts.chats).toBe(2);
		expect(counts.messages).toBe(4);
		expect(counts.characters).toBe(1);

		// The report rides droppedEntries like a dropped entry, with a reason
		// that says the log was folded into the database.
		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("vibe-tavern.db-wal")).toBe(FOLDED_WAL_SIDECAR_REASON);
		expect(dropped.get("vibe-tavern.db-shm")).toBe(SHM_EXCLUSION_REASON);

		// The extraction holds only surviving content: no sidecar files, and
		// the upload dir holds only the archive and extracted/ (the fold's
		// isolated copy left with its own sidecars).
		expect(await exists(join(staged.extractedDir, "data", "vibe-tavern.db-wal"))).toBe(false);
		expect(await exists(join(staged.extractedDir, "data", "vibe-tavern.db-shm"))).toBe(false);
		expect((await readdir(staged.uploadDir)).sort()).toEqual([STAGED_ARCHIVE_NAME, "extracted"]);
	});

	it("the merge analysis sees the same folded data (preview and analysis agree)", async () => {
		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: committedDbBytes, wal: committedWalBytes, shm: null }))));

		const result = await validate(staged.archivePath, currentDbPath);

		expect(result.preview.entityCounts.chats).toBe(2);
		expect(result.preview.mergeAnalysis).toBeDefined();
		// BR-12c: the chats entry always carries the kind fields (zeros here —
		// both chats are new); the analysis sees the same folded data.
		expect(result.preview.mergeAnalysis?.chats).toEqual({ new: 2, identical: 0, conflict: 0, added: 0, branchConflicts: 0, chatWideConflicts: 0 });
		expect(result.preview.mergeAnalysis?.characters).toEqual({ new: 1, identical: 0, conflict: 0 });
	});
});

describe("a log whose committed frames sit behind an uncommitted tail", () => {
	it("folds the committed part; the uncommitted tail does not count", async () => {
		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: uncommittedTailDbBytes, wal: uncommittedTailWalBytes, shm: null }))));

		const result = await validate(staged.archivePath);

		expect(result.preview.entityCounts.chats).toBe(1);
		expect(result.preview.entityCounts.characters).toBe(1);
		const counts = await readCounts(result.dbFile);
		expect(counts.chats).toBe(1);
		expect(counts.messages).toBe(2);
		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("vibe-tavern.db-wal")).toBe(FOLDED_WAL_SIDECAR_REASON);
	});
});

describe("a log the database already contains", () => {
	it("drops the stale log with the ordinary report and leaves the extracted db untouched", async () => {
		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: stalePairDbBytes, wal: stalePairWalBytes, shm: null }))));

		const result = await validate(staged.archivePath);

		expect(result.preview.entityCounts.chats).toBe(1);
		expect(result.preview.entityCounts.characters).toBe(1);
		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("vibe-tavern.db-wal")).toBe(WAL_EXCLUSION_REASON);
		// The fold changed nothing: the extracted database stays the archive's
		// own bytes, byte for byte.
		expect(new Uint8Array(await readFile(result.dbFile))).toEqual(stalePairDbBytes);
	});
});

describe("a pair that cannot be reconciled — the log belongs to another database", () => {
	it("restores the database as it stands and says the last changes may be missing", async () => {
		// The one DETECTABLE mismatched pair: the log's page size differs from
		// the database's. A same-page-size foreign log folds silently (probed;
		// even integrity_check answers ok) — that limit is SQLite's own.
		const foreignWalDir = join(dataRoot, "foreign-wal-factory");
		await mkdir(foreignWalDir, { recursive: true });
		const foreignDbPath = join(foreignWalDir, "factory.db");
		let foreignWal = new Uint8Array(0);
		const factory = new Database(foreignDbPath);
		try {
			factory.exec("PRAGMA page_size = 1024");
			factory.exec("PRAGMA journal_mode = WAL");
			factory.exec("CREATE TABLE factory_probe (x TEXT)");
			factory.exec("INSERT INTO factory_probe VALUES ('committed on another page size')");
			// The log's bytes are read while the connection holds it: a close of
			// this last connection may checkpoint and DELETE the log (this tiny
			// factory's close does exactly that). Uint8Array.from copies into a
			// fresh ArrayBuffer (readFile's Buffer view is ArrayBufferLike).
			foreignWal = Uint8Array.from(await readFile(`${foreignDbPath}-wal`));
		} finally {
			factory.close();
		}
		const scan = scanLegacyWal(foreignWal);
		expect(scan.validHeader).toBe(true);
		expect(scan.pageSize).toBe(1024);
		expect(scan.committedFrames).toBeGreaterThanOrEqual(1);

		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: committedDbBytes, wal: foreignWal, shm: null }))));

		const result = await validate(staged.archivePath);

		// Never a refusal — the database stands as it stands (its own content:
		// the schema with no rows, all seeded rows lived in ITS OWN log).
		expect(result.preview.entityCounts.chats).toBe(0);
		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("vibe-tavern.db-wal")).toBe(LOST_WAL_SIDECAR_REASON);
		// The extracted database stays the archive's own bytes — the foreign
		// log's pages never landed.
		expect(new Uint8Array(await readFile(result.dbFile))).toEqual(committedDbBytes);
	});
});

describe("a log with nothing to fold", () => {
	it("drops a zero-length log with the ordinary report", async () => {
		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: stalePairDbBytes, wal: new Uint8Array(0), shm: null }))));

		const result = await validate(staged.archivePath);

		expect(result.preview.entityCounts.chats).toBe(1);
		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("vibe-tavern.db-wal")).toBe(WAL_EXCLUSION_REASON);
		expect(new Uint8Array(await readFile(result.dbFile))).toEqual(stalePairDbBytes);
	});
});

// OF-1 (owner decision 2026-12-13): the log's own read is bounded and never
// refuses. Every case below runs the REAL validator over a REAL legacy zip
// whose log holds committed transactions; the injection rides the two test
// seams the fold owns (the read itself, the read's budget). Each case must
// RESOLVE — the awaited call itself proves no 500 ever leaves the route.
describe("a log this process cannot read whole (OF-1)", () => {
	it("a log that cannot be opened takes the may-be-missing report and the validation resolves", async () => {
		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: committedDbBytes, wal: committedWalBytes, shm: null }))));

		const result = await validate(staged.archivePath, undefined, {
			readLog: async () => {
				throw Object.assign(new Error("the log refused the open"), { code: "EACCES" });
			},
		});

		// The archive's own database stands (all committed rows lived in ITS
		// OWN log — the raw file carries the schema with zero rows), the
		// sidecar is reported as may-be-missing, never a refusal.
		expect(result.preview.entityCounts.chats).toBe(0);
		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("vibe-tavern.db-wal")).toBe(LOST_WAL_SIDECAR_REASON);
		expect(new Uint8Array(await readFile(result.dbFile))).toEqual(committedDbBytes);
	});

	it("a read that fails mid-way takes the same warned report and the validation resolves", async () => {
		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: committedDbBytes, wal: committedWalBytes, shm: null }))));

		const result = await validate(staged.archivePath, undefined, {
			// A real partial read first, then the volume fails under it.
			readLog: async (path, byteCount) => {
				await readLegacyWalBytes(path, Math.min(byteCount, 32));
				throw Object.assign(new Error("the read failed mid-stream"), { code: "EIO" });
			},
		});

		expect(result.preview.entityCounts.chats).toBe(0);
		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("vibe-tavern.db-wal")).toBe(LOST_WAL_SIDECAR_REASON);
		expect(new Uint8Array(await readFile(result.dbFile))).toEqual(committedDbBytes);
	});

	it("a log larger than the read's budget is never folded — the read is bounded and the report says may-be-missing", async () => {
		const staged = await stageArchive(randomUUID(), new Uint8Array(zipSync(legacyZip({ db: committedDbBytes, wal: committedWalBytes, shm: null }))));
		const requestedByteCounts: number[] = [];

		const result = await validate(staged.archivePath, undefined, {
			logReadBudgetBytes: 8192,
			// Observe the bound: the real bounded read, wrapped.
			readLog: async (path, byteCount) => {
				requestedByteCounts.push(byteCount);
				return await readLegacyWalBytes(path, byteCount);
			},
		});

		// The fold asked for exactly the budget's worth — never the log's
		// full size (which holds far more than 8192 bytes).
		expect(requestedByteCounts).toEqual([8192]);
		// A partial log can never be proven complete, so a fold of the
		// readable prefix is refused the "folded" lie: the may-be-missing
		// report is the honest answer, and the archive's own database stands.
		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("vibe-tavern.db-wal")).toBe(LOST_WAL_SIDECAR_REASON);
		expect(new Uint8Array(await readFile(result.dbFile))).toEqual(committedDbBytes);
		expect(result.preview.entityCounts.chats).toBe(0);
	});
});

describe("the log read's budget (OF-1)", () => {
	it("the production budget is pinned at 256 MiB — the scale of the archive reader's own bound; a shrink takes real logs' folds away", () => {
		expect(LEGACY_WAL_READ_BUDGET_BYTES).toBe(256 * 1024 * 1024);
	});

	it("the bounded read answers at most the asked byte count, whatever the file holds", async () => {
		const path = join(dataRoot, `bounded-read-${randomUUID()}.bin`);
		await writeFile(path, new Uint8Array(1000).fill(7));
		expect((await readLegacyWalBytes(path, 100)).byteLength).toBe(100);
		// An ask beyond the file's size is clamped to the file.
		expect((await readLegacyWalBytes(path, 4096)).byteLength).toBe(1000);
	});
});
