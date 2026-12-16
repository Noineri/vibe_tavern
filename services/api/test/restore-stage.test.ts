/**
 * BR-6/A_stage tests — the replace-restore staging (`stageReplaceRestore`)
 * over roots the test itself creates (mkdtemp `vt-restore-stage-` roots; no
 * manual rm — the template-backed store connection holds the DB file open on
 * Windows, and the test:file wrapper's private TEMP root is swept on exit).
 *
 * The stage runs while the server is up, so every case pins the two-sides
 * contract: the LIVE install is never written (the live DB is opened
 * read-only at most — bytes and rows identical after staging; every
 * pre-existing data-dir file byte-identical), and everything the staging
 * produces lives under the already-excluded `backups/` tree: a COMPLETE
 * restore point (keys and traces included, every included data-dir file
 * packed) that passes BR-5's validator, the pending-restore marker written
 * only after that verification, and retention that keeps the newest three
 * `pre-restore-*.vtbackup` archives and nothing else. The ordering has its
 * failure-side pins too: a refusal INSIDE the restore-point phase (a seeded
 * name collision, a verify-pass journal failure injected through the reader
 * seam) must leave no marker and no verify leftovers — a marker written
 * before the verified restore point would send the next start into a swap
 * it could not roll back.
 *
 * The incoming backup is staged the way BR-4's production flow leaves it (a
 * verified archive at `<stagingRoot>/<uploadId>/archive.vtbackup`), built by
 * the LANDED create service against the same fixture install and written by
 * the LANDED domain writer (`writeArchiveToFile`) — never a test fork of it.
 *
 * Fixture per test: one template-backed FILE DB (a nonexistent path is
 * template-eligible) seeded with a provider API key, a chat scaffold with a
 * v2-chunked trace, included data files, and one entry of every exclusion
 * class; the pristine byte hashes are captured before any staging runs.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { zipSync } from "fflate";
import { createStoreContainer, characters, chats, chatBranches, messages, type StoreContainer } from "@vibe-tavern/db";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { extractArchive } from "../src/server/archive-extract.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot, stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { validateStagedBackup, walkFiles, type RunningMigrationJournal, type ValidatedBackup } from "../src/domain/backup/backup-validator.js";
import {
	deleteRestorableArchive,
	listRestorableArchives,
	pendingRestoreMarkerPath,
	stageHealthyArchiveRestore,
	stageRecoveryRestore,
	stageReplaceRestore,
	writeMarker,
	RESTORE_POINT_KEEP_COUNT,
	type PendingRestoreMarker,
	type StageHealthyArchiveRestoreInput,
	type StageRecoveryRestoreInput,
	type StageReplaceRestoreInput,
	type StagedHealthyArchiveRestore,
	type StagedRecoveryRestore,
	type StagedReplaceRestore,
} from "../src/domain/backup/restore-service.js";
import { DomainError } from "../src/shared/errors.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { __resetRestoreProgressForTests, readRestoreProgressSnapshot, type RestoreProgressSnapshot, type RestoreProgressStep } from "../src/domain/backup/restore-progress.js";
import { readLiveDbStamp, type LiveDbStamp } from "../src/domain/backup/live-db-stamp.js";
import { readJournalFromFile } from "../src/server/migration-journal-file.js";

const VT_VERSION = "1.5.2-test";
const API_KEY = "sk-vt-restore-stage-KEY-do-not-lose";
/**
 * SU-12/A3 (Item 3): the real-filesystem staging cases measure seconds at
 * idle — the link-or-copy case 1545 ms / 1171 ms across two idle runs, the
 * not-a-database case 1365 ms / 674 ms — and under a multi-process load a
 * case of this class crossed bun's 5s per-test default in the restore
 * suites (pending-restore.test.ts, 5065 ms). These two carry the same
 * explicit generous timeout as every pending-restore case. No assertion
 * changes.
 */
const SLOW_TEST_TIMEOUT_MS = 30_000;
/** The injected clock for the failure-side pins — a stamp the tests can
 *  pre-seed a collision for. */
const FIXED_NOW = new Date("2026-12-04T12:00:00.000Z");

/** The whole-name pattern of the restore points this unit owns (the same
 *  shape the service's retention parses). */
const RESTORE_POINT_NAME_PATTERN = /^pre-restore-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.vtbackup$/;

/** SHA-256 of bytes (inlined — the one-liner already has two counted forks;
 *  a third would trigger the unification rule). */
function sha(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function encode(value: string): Uint8Array {
	return new TextEncoder().encode(value);
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

interface RestoreStageFixture {
	readonly dataRoot: string;
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
	readonly stores: StoreContainer;
	readonly readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;
	/** Every pre-existing file the staging must leave byte-identical. */
	readonly liveFilePaths: readonly string[];
	/** SHA-256 of each of `liveFilePaths`, read NOW. */
	liveFileHashes(): Promise<Map<string, string>>;
}

/**
 * One install under test: a template-backed FILE DB (provider key + chat
 * scaffold + v2 trace), included data files, one entry of every exclusion
 * class, and the journal reader seam the validator takes. `dbName` renames
 * the live DB inside the data dir — the documented `VIBE_TAVERN_DB_PATH`
 * seam — for the BR-6b/A pins.
 */
async function makeFixture(options: { dbName?: string } = {}): Promise<RestoreStageFixture> {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-restore-stage-"));
	const dataDir = join(dataRoot, "data");
	const dbPath = join(dataDir, options.dbName ?? "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	const stores = await createStoreContainer(dbPath, dataDir);

	await stores.providers.create({
		name: "Restore Stage Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: API_KEY,
	});

	// Chat scaffold in FK order (the backup-create.test.ts seed shape).
	const now = new Date().toISOString();
	stores.db.insert(characters).values({
		id: "char-restore-stage",
		name: "RestoreStageChar",
		description: "",
		alternateGreetingsJson: "[]",
		extensionsJson: "{}",
		tagsJson: "[]",
		status: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chats).values({
		id: "chat-restore-stage",
		characterId: "char-restore-stage",
		personaId: null,
		activeBranchId: "branch-restore-stage",
		promptPresetId: null,
		title: "restore stage seed chat",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chatBranches).values({
		id: "branch-restore-stage",
		chatId: "chat-restore-stage",
		parentBranchId: null,
		label: "branch-restore-stage",
		createdAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: "msg-restore-stage-1",
		chatId: "chat-restore-stage",
		branchId: "branch-restore-stage",
		role: "assistant",
		authorType: "character",
		position: 0,
		content: "restore stage seed greeting",
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();

	// A v2 trace with real chunk rows (the layer must clear the 256-char
	// chunking threshold, so shorter seeds would stay inline and assert on
	// nothing).
	const chunkSizedLayer = "restore-stage-seed-layer ".repeat(40).trim();
	await stores.traces.saveTrace({
		chatId: "chat-restore-stage",
		branchId: "branch-restore-stage",
		messageId: "msg-restore-stage-1",
		model: "seed-model",
		presetName: "Default",
		assembledLayers: [{ layer: chunkSizedLayer }],
		tokenAccounting: { total: 11 },
		activatedLoreEntries: ["restore-stage-seed-lore"],
		activatedLoreDetail: [],
		retrievedMemories: [],
		scriptInjections: [],
		latencyMs: 100,
		prefill: null,
		compactionSummary: null,
		sentConfig: null,
		providerResponse: null,
	});

	// Included data files, and one entry of every exclusion class — the
	// restore point packs the first group and never the second.
	await mkdir(join(dataDir, "characters"), { recursive: true });
	await writeFile(join(dataDir, "characters", "mira.json"), JSON.stringify({ name: "Mira", note: "restore-stage-seed" }), "utf-8");
	await mkdir(join(dataDir, "assets"), { recursive: true });
	await writeFile(join(dataDir, "assets", "avatar.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
	await mkdir(join(dataDir, "local-provider-auth"), { recursive: true });
	await writeFile(join(dataDir, "local-provider-auth", "vault.json"), "install-local SIWC vault", "utf-8");
	await mkdir(join(dataDir, "logs"), { recursive: true });
	await writeFile(join(dataDir, "logs", "send-debug.log"), "install-local log", "utf-8");
	await writeFile(join(dataDir, "mobile-access.json"), '{"token":"install-local"}', "utf-8");
	await mkdir(join(dataDir, "backups"), { recursive: true });
	await writeFile(join(dataDir, "backups", "pre-existing.txt"), "never re-enters a backup", "utf-8");

	const liveFilePaths: readonly string[] = [
		dbPath,
		`${dbPath}-wal`,
		join(dataDir, "characters", "mira.json"),
		join(dataDir, "assets", "avatar.png"),
		join(dataDir, "local-provider-auth", "vault.json"),
		join(dataDir, "logs", "send-debug.log"),
		join(dataDir, "mobile-access.json"),
		join(dataDir, "backups", "pre-existing.txt"),
	];

	const readRunningMigrationJournal = async (): Promise<RunningMigrationJournal> => {
		const rows = stores.db.$client
			.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid")
			.all() as { created_at: number }[];
		const last = rows.at(-1);
		return {
			lastCreatedAt: last === undefined ? null : Number(last.created_at),
			appliedMigrationCount: rows.length,
		};
	};

	return {
		dataRoot,
		dataDir,
		dbPath,
		backupsDir: join(dataDir, "backups"),
		stagingRoot: backupStagingRoot(dataDir),
		stores,
		readRunningMigrationJournal,
		liveFilePaths,
		liveFileHashes: async (): Promise<Map<string, string>> => {
			const hashes = new Map<string, string>();
			for (const path of liveFilePaths) {
				hashes.set(path, sha(new Uint8Array(await readFile(path))));
			}
			return hashes;
		},
	};
}

/** Stage an incoming backup exactly the way BR-4's completed upload leaves
 *  it: a verified-shaped archive at `<stagingRoot>/<uploadId>/archive.vtbackup`,
 *  built by the landed create service and written by the landed domain writer. */
async function stageIncomingBackup(fixture: RestoreStageFixture): Promise<string> {
	const uploadId = randomUUID();
	await mkdir(join(fixture.stagingRoot, uploadId), { recursive: true });
	const created = await createVtBackup({
		dataDir: fixture.dataDir,
		dbPath: fixture.dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: true,
		tracesIncluded: true,
	});
	await writeArchiveToFile(created.archive, stagedUploadArchivePath(fixture.dataDir, uploadId));
	return uploadId;
}

/** Run the staging under test with the fixture's seams; the overrides let a
 *  test inject its own clock, journal reader, volume probe, extractor or
 *  restore-point writer for a failure-side pin. */
async function runStage(
	fixture: RestoreStageFixture,
	uploadId: string,
	overrides: Partial<Pick<StageReplaceRestoreInput, "now" | "readRunningMigrationJournal" | "statFree" | "writeArchive" | "readLiveDbStamp" | "extract">> = {},
): Promise<StagedReplaceRestore> {
	return stageReplaceRestore({
		uploadId,
		dataDir: fixture.dataDir,
		dbPath: fixture.dbPath,
		mode: "replace",
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: overrides.readRunningMigrationJournal ?? fixture.readRunningMigrationJournal,
		now: overrides.now,
		statFree: overrides.statFree,
		writeArchive: overrides.writeArchive,
		readLiveDbStamp: overrides.readLiveDbStamp,
		extract: overrides.extract,
		log: () => {},
	});
}

/** Verify a finished restore point through BR-5's validator: copy it into the
 *  staging layout the validator's guard requires, validate, read what the
 *  caller needs from the validated result, then always remove the copy. */
async function validateRestorePoint(
	fixture: RestoreStageFixture,
	restorePointName: string,
	read: (validated: ValidatedBackup) => Promise<void>,
): Promise<void> {
	const verifyId = randomUUID();
	const verifyDir = join(fixture.stagingRoot, verifyId);
	await mkdir(verifyDir, { recursive: true });
	const archiveCopy = join(verifyDir, STAGED_ARCHIVE_NAME);
	await copyFile(join(fixture.backupsDir, restorePointName), archiveCopy);
	try {
		const validated = await validateStagedBackup({
			archivePath: archiveCopy,
			stagingRoot: fixture.stagingRoot,
			dataDir: fixture.dataDir,
			readRunningMigrationJournal: fixture.readRunningMigrationJournal,
		});
		await read(validated);
	} finally {
		await rm(verifyDir, { recursive: true, force: true });
	}
}

/** The restore-point FILE names directly in backups/ (never a directory that
 *  merely matches the pattern). */
async function restorePointNames(fixture: RestoreStageFixture): Promise<string[]> {
	const dirents = await readdir(fixture.backupsDir, { withFileTypes: true });
	return dirents
		.filter((dirent) => dirent.isFile() && RESTORE_POINT_NAME_PATTERN.test(dirent.name))
		.map((dirent) => dirent.name)
		.sort();
}

async function readMarker(fixture: RestoreStageFixture): Promise<PendingRestoreMarker> {
	return JSON.parse(await readFile(pendingRestoreMarkerPath(fixture.dataDir), "utf-8")) as PendingRestoreMarker;
}

/** Write one real archive of THIS fixture install directly into backups/ —
 *  an archive the install already has, which is all a recovery restore can
 *  stage (in recovery mode the upload API is not running). */
async function putBackupArchive(fixture: RestoreStageFixture, archiveName: string, options: { now?: () => Date } = {}): Promise<void> {
	const created = await createVtBackup({
		dataDir: fixture.dataDir,
		dbPath: fixture.dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: true,
		tracesIncluded: true,
		now: options.now,
	});
	await writeArchiveToFile(created.archive, join(fixture.backupsDir, archiveName));
}

/** Run the recovery staging under test with the fixture's seams; the
 *  overrides let a test inject its own clock, journal readers, link seam or
 *  log for a failure-side pin. */
async function runRecoveryStage(
	fixture: RestoreStageFixture,
	archiveName: string,
	overrides: Partial<Pick<StageRecoveryRestoreInput, "now" | "readRunningMigrationJournal" | "readApplicationMigrationJournal" | "link" | "rm" | "log" | "statFree">> = {},
): Promise<StagedRecoveryRestore> {
	return stageRecoveryRestore({
		archiveName,
		dataDir: fixture.dataDir,
		readRunningMigrationJournal: overrides.readRunningMigrationJournal ?? fixture.readRunningMigrationJournal,
		readApplicationMigrationJournal: overrides.readApplicationMigrationJournal ?? fixture.readRunningMigrationJournal,
		now: overrides.now,
		link: overrides.link,
		rm: overrides.rm,
		statFree: overrides.statFree,
		log: overrides.log ?? (() => {}),
	});
}

/** The number of entries in backups/staging/ — 0 when the tree does not
 *  exist yet (the fixture creates backups/ but not staging/). */
async function stagingChildCount(fixture: RestoreStageFixture): Promise<number> {
	if (!(await exists(fixture.stagingRoot))) return 0;
	return (await readdir(fixture.stagingRoot)).length;
}

/** Run the HEALTHY listed staging under test with the fixture's seams; the
 *  overrides let a test inject its own clock, journal readers, link/rm
 *  seams, log or DB path for a failure-side pin. The dbPath override IS the
 *  archive-creation seam: the restore point is built FROM that file. */
async function runHealthyStage(
	fixture: RestoreStageFixture,
	archiveName: string,
	overrides: Partial<Pick<StageHealthyArchiveRestoreInput, "now" | "readRunningMigrationJournal" | "readApplicationMigrationJournal" | "link" | "rm" | "log" | "dbPath" | "statFree" | "writeArchive" | "readLiveDbStamp">> = {},
): Promise<StagedHealthyArchiveRestore> {
	return stageHealthyArchiveRestore({
		archiveName,
		dataDir: fixture.dataDir,
		dbPath: overrides.dbPath ?? fixture.dbPath,
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: overrides.readRunningMigrationJournal ?? fixture.readRunningMigrationJournal,
		readApplicationMigrationJournal: overrides.readApplicationMigrationJournal ?? fixture.readRunningMigrationJournal,
		now: overrides.now,
		link: overrides.link,
		rm: overrides.rm,
		statFree: overrides.statFree,
		writeArchive: overrides.writeArchive,
		readLiveDbStamp: overrides.readLiveDbStamp,
		log: overrides.log ?? (() => {}),
	});
}

/** Write the pending marker file directly (raw JSON) — the delete's
 *  protection and retention read the disk's truth, exactly as the sweep
 *  does; the tests lean on that. */
async function writeRawMarker(dataDir: string, fields: Record<string, unknown>): Promise<void> {
	await writeFile(pendingRestoreMarkerPath(dataDir), `${JSON.stringify({ markerVersion: 1, mode: "replace", ...fields })}\n`, "utf-8");
}

/**
 * The RV-6 stamp seam that drives a REAL application write — the store call
 * a finished generation makes (`stores.messages.addMessage`) — after the
 * Nth reading, so the write lands exactly between two readings and the
 * stamps stay the ONE real reader's honest answer (the seam decides WHEN,
 * never WHAT the stamp says). Returns the seam for the staging input and
 * the reads counter to assert on.
 */
function writeAfterReading(
	fixture: RestoreStageFixture,
	content: string,
	afterReads: readonly number[],
): { seam: (dbPath: string) => Promise<LiveDbStamp>; reads: () => number } {
	let reads = 0;
	const seam = async (dbPath: string): Promise<LiveDbStamp> => {
		const stamp = await readLiveDbStamp(dbPath);
		reads += 1;
		if (afterReads.includes(reads)) {
			await fixture.stores.messages.addMessage({
				chatId: "chat-restore-stage",
				branchId: "branch-restore-stage",
				role: "assistant",
				authorType: "character",
				content,
			});
		}
		return stamp;
	};
	return { seam, reads: () => reads };
}

/** Probe whether THIS fixture's filesystem supports hard links (the staged
 *  archive's link-count pin is asserted only when the probe proves it). */
async function probeHardLinks(dir: string): Promise<boolean> {
	const source = join(dir, ".link-probe-src");
	const destination = join(dir, ".link-probe-dst");
	try {
		await writeFile(source, "probe", "utf-8");
		await link(source, destination);
		return (await stat(destination)).nlink === 2;
	} catch {
		return false;
	} finally {
		await rm(source, { force: true });
		await rm(destination, { force: true });
	}
}

// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin, so every test starts
// from idle and every file ends clean — without it a later file in the
// shared api-suite process would find the hold still staged. The progress
// record (OF-13) rides the same lifecycle; the stagers' own finally clears
// it on every settled path, and the reset is the belt the shared suite
// process needs.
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

describe("stageReplaceRestore — the staging contract (BR-6/A)", () => {
	it("stages a complete verified restore point, then writes the pending marker", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const outcome = await runStage(fixture, uploadId);
		expect(outcome.restartRequired).toBe(true);
		expect(outcome.mode).toBe("replace");

		// The restore point: one FILE, directly in backups/, whole-name pattern.
		expect(await restorePointNames(fixture)).toEqual([outcome.restorePointName]);

		// It is COMPLETE (keys and traces included, data files packed, nothing
		// excluded) and it passes BR-5's validator — a restore point that cannot
		// be read is not one.
		await validateRestorePoint(fixture, outcome.restorePointName, async (validated) => {
			expect(validated.manifest).not.toBeNull();
			expect(validated.manifest?.kind).toBe("full");
			expect(validated.manifest?.secretsIncluded).toBe(true);
			expect(validated.manifest?.tracesIncluded).toBe(true);
			// The snapshot carries the API key and the trace rows.
			const dbCopy = join(fixture.dataRoot, ".tmp-restore-point-inspect.db");
			await copyFile(validated.dbFile, dbCopy);
			const snapshot = new Database(dbCopy, { readonly: true });
			try {
				const key = snapshot.query("SELECT api_key FROM provider_profiles").get() as { api_key: string };
				expect(key.api_key).toBe(API_KEY);
				const traces = snapshot.query("SELECT COUNT(*) AS count FROM prompt_traces").get() as { count: number };
				expect(Number(traces.count)).toBe(1);
			} finally {
				snapshot.close();
			}
			// Nothing excluded was ever packed: the only drop is the archive's own
			// manifest — the reserved name is parsed, then removed from the
			// extracted set so it never restores into the data dir (landed BR-5
			// contract).
			expect(validated.droppedEntries.map((entry) => entry.path)).toEqual(["manifest.json"]);
			expect(await exists(join(validated.extractionDir, "characters", "mira.json"))).toBe(true);
			expect(await exists(join(validated.extractionDir, "assets", "avatar.png"))).toBe(true);
			expect(await exists(join(validated.extractionDir, "local-provider-auth"))).toBe(false);
			expect(await exists(join(validated.extractionDir, "mobile-access.json"))).toBe(false);
		});

		// The marker: written only after that verification, naming the staged
		// extraction, the mode, the restore point and a nonce.
		const marker = await readMarker(fixture);
		expect(marker.markerVersion).toBe(1);
		expect(marker.mode).toBe("replace");
		expect(marker.uploadId).toBe(uploadId);
		expect(marker.restorePoint).toBe(outcome.restorePointName);
		expect(marker.nonce).toBe(outcome.nonce);
		expect(marker.nonce.length).toBeGreaterThan(0);
		expect(marker.extractionDir).toBe(`backups/staging/${uploadId}/extracted`);
		expect(marker.rootPrefix).toBe("");
		expect(marker.stagedAt.length).toBeGreaterThan(0);
		// The staged extraction survives for the swap hook (the next commit).
		const extractionStat = await stat(join(fixture.dataDir, ...marker.extractionDir.split("/")));
		expect(extractionStat.isDirectory()).toBe(true);

		// Nothing of the staging lingers outside its two artifacts: the verify
		// copy is gone, staging holds exactly the incoming upload, and no
		// `.tmp-` marker remains.
		expect((await readdir(fixture.stagingRoot)).sort()).toEqual([uploadId]);
		expect((await readdir(fixture.backupsDir)).sort()).not.toContain(".tmp-pending-restore.json");
	});

	it("writes nothing live: live DB rows and every pre-existing file are byte-identical after staging", async () => {
		const fixture = await makeFixture();
		const before = await fixture.liveFileHashes();
		const uploadId = await stageIncomingBackup(fixture);
		await runStage(fixture, uploadId);

		// Row-level truth (a WAL-mode write lands in the sidecar, not the main
		// file's bytes): the seeded key, trace and message still live in the
		// running DB, unchanged.
		const key = fixture.stores.db.$client.query("SELECT api_key FROM provider_profiles").get() as { api_key: string };
		expect(key.api_key).toBe(API_KEY);
		const traces = fixture.stores.db.$client.query("SELECT COUNT(*) AS count FROM prompt_traces").get() as { count: number };
		expect(Number(traces.count)).toBe(1);
		const message = fixture.stores.db.$client.query("SELECT content FROM messages WHERE id = 'msg-restore-stage-1'").get() as { content: string };
		expect(message.content).toBe("restore stage seed greeting");

		// Byte-level truth: every pre-existing file, DB main file and WAL
		// included, is identical after the staging.
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("a failed incoming validation writes nothing at all", async () => {
		const fixture = await makeFixture();
		const before = await fixture.liveFileHashes();
		// A zip that is neither a manifest archive nor a legacy data-dir zip.
		const uploadId = randomUUID();
		await mkdir(join(fixture.stagingRoot, uploadId), { recursive: true });
		await writeFile(
			stagedUploadArchivePath(fixture.dataDir, uploadId),
			zipSync({ "readme.txt": encode("not a vibe tavern backup") }),
		);

		let refusal: unknown = null;
		try {
			await runStage(fixture, uploadId);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		expect((refusal as DomainError).details?.reason).toBe("not_a_backup");

		// Nothing was written: no restore point, no marker — backups/ holds only
		// its seeded file and the staging tree the test itself created; staging
		// holds only the refused upload (the failed extraction is removed by the
		// validator; the archive file is BR-4's).
		const backupsDirents = await readdir(fixture.backupsDir, { withFileTypes: true });
		expect(backupsDirents.map((dirent) => dirent.name).sort()).toEqual(["pre-existing.txt", "staging"]);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect((await readdir(fixture.stagingRoot)).sort()).toEqual([uploadId]);
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	// SU-12/A1: the marker write sits AFTER everything the staging produced,
	// so its failure — on a full disk, the very situation recovery mode is
	// for — must remove what the staging created (the extraction this call
	// validated into place) and this call's own `.tmp-` marker leftover, and
	// rethrow the ORIGINAL error. On success nothing changes: the extraction
	// stays, the swap needs it.
	it("a failed marker write removes the staged extraction and the .tmp- leftover, rethrowing the original error", async () => {
		const fixture = await makeFixture();
		const before = await fixture.liveFileHashes();
		const uploadId = await stageIncomingBackup(fixture);
		// A directory planted at the `.tmp-` marker path makes the atomic
		// marker write fail — the full-disk stand-in the packet names.
		const tmpMarkerPath = join(fixture.backupsDir, ".tmp-pending-restore.json");
		await mkdir(tmpMarkerPath, { recursive: true });

		let error: unknown = null;
		try {
			await runStage(fixture, uploadId);
		} catch (caught) {
			error = caught;
		}
		// The ORIGINAL system error surfaces — not a mapped refusal.
		expect(error).not.toBeNull();
		expect(error).not.toBeInstanceOf(DomainError);
		expect((error as Error).message).toMatch(/EISDIR|illegal operation on a directory/i);

		// The staging directory's extraction — created by this call's
		// validation, left in place for the swap on success — is gone.
		expect(await exists(join(fixture.stagingRoot, uploadId, "extracted"))).toBe(false);
		// No marker exists, and this call's `.tmp-` leftover is gone.
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect(await exists(tmpMarkerPath)).toBe(false);
		// Nothing live was touched by the failure path.
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("a restore-point-phase failure writes no marker: a name collision refuses after validation", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		// The collision is seeded for the stamp the injected clock produces, so
		// the refusal fires INSIDE the restore-point phase — after the incoming
		// validation has succeeded (its extraction is already staged) and before
		// any restore-point byte is written. A reordered or marker-first staging
		// would leave a marker naming a restore point that does not exist.
		const stamp = FIXED_NOW.toISOString().replace(/[:.]/g, "-");
		const collidingName = `pre-restore-${stamp}.vtbackup`;
		await writeFile(join(fixture.backupsDir, collidingName), "seeded collision", "utf-8");
		const before = await fixture.liveFileHashes();

		let refusal: unknown = null;
		try {
			await runStage(fixture, uploadId, { now: () => FIXED_NOW });
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(Error);
		expect((refusal as Error).message).toContain("already exists");

		// The marker does not exist — not under its real name, not as a `.tmp-`
		// leftover: the marker is written only after the restore point is
		// written AND verified.
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect((await readdir(fixture.backupsDir)).sort()).toEqual(["pre-existing.txt", collidingName, "staging"]);
		// No restore point of the run's own: the seeded collision survived, and
		// the aborted phase left nothing in the staging tree but the incoming
		// upload (its verified extraction from the successful first validation).
		expect(await restorePointNames(fixture)).toEqual([collidingName]);
		expect((await readdir(fixture.stagingRoot)).sort()).toEqual([uploadId]);
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("a failed restore-point verification writes no marker and leaves no verify leftovers", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const before = await fixture.liveFileHashes();
		// The journal reader is called exactly twice on the happy path — once
		// for the incoming validation, once for the restore point's verify pass
		// (restore-service.ts reads the running journal at both). A reader that
		// throws on the second call fails ONLY the verification, so this pin
		// observes the verify refusal itself, not an earlier phase.
		let journalCalls = 0;
		const failingVerifyReader = async (): Promise<RunningMigrationJournal> => {
			journalCalls += 1;
			if (journalCalls >= 2) throw new Error("verify journal read failed");
			return fixture.readRunningMigrationJournal();
		};

		let refusal: unknown = null;
		try {
			await runStage(fixture, uploadId, { readRunningMigrationJournal: failingVerifyReader });
		} catch (error) {
			refusal = error;
		}
		// Two calls proves the failure fired at the verify pass — a staging that
		// skipped the verify step would stop at one call and keep the run alive.
		expect(journalCalls).toBe(2);
		expect(refusal).toBeInstanceOf(Error);
		expect((refusal as Error).message).toContain("verify journal read failed");

		// Nothing of the run survives: no restore point, no marker (`.tmp-`
		// leftover included), no verify directory — staging holds only the
		// incoming upload, and the live install is untouched.
		expect(await restorePointNames(fixture)).toEqual([]);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect((await readdir(fixture.backupsDir)).sort()).toEqual(["pre-existing.txt", "staging"]);
		expect((await readdir(fixture.stagingRoot)).sort()).toEqual([uploadId]);
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	// RV-5b (wave 9 item 5, second half): the staging's storage boundary. The
	// numbers are the tests' to inject — the probe seam answers "not enough",
	// the restore-point writer seam throws the system's no-space error at the
	// real boundary, and the REAL staging above the seams is what runs.
	it("a volume without room for the extraction refuses with the named storage error before anything is written (RV-5b)", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const before = await fixture.liveFileHashes();

		let refusal: unknown = null;
		try {
			await runStage(fixture, uploadId, { statFree: async () => 0 });
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		const error = refusal as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.requiredBytes).toBeGreaterThan(0);
		expect(error.details?.freeBytes).toBe(0);
		// Nothing was written: the archive was never extracted, no restore
		// point, no marker — and nothing live was touched.
		expect(await exists(join(fixture.stagingRoot, uploadId, "extracted"))).toBe(false);
		expect(await restorePointNames(fixture)).toEqual([]);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("a no-space failure during the restore-point write propagates as the named storage error — no marker, no leftovers (RV-5b)", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const before = await fixture.liveFileHashes();

		let refusal: unknown = null;
		try {
			await runStage(fixture, uploadId, {
				writeArchive: async (archive) => {
					// The write refuses before a byte is consumed — the stream is
					// cancelled exactly like the real writer's error path (the
					// pump's documented cancel cleanup releases the temp snapshot).
					await archive.cancel();
					throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
				},
			});
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		const error = refusal as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.code).toBe("ENOSPC");
		// The replace staging refuses where every restore-point failure
		// refuses — after validation, before the marker — and leaves nothing
		// of the attempt behind.
		expect(await restorePointNames(fixture)).toEqual([]);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect((await readdir(fixture.stagingRoot)).sort()).toEqual([uploadId]);
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("retention keeps the newest three restore points; every foreign file survives", async () => {
		const fixture = await makeFixture();
		// Three seeded restore points older than the run's own (the wall clock
		// is 2026-12): the oldest must go, the other two stay.
		for (const stamp of ["2026-01-01T00-00-00-000Z", "2026-01-02T00-00-00-000Z", "2026-01-03T00-00-00-000Z"]) {
			await writeFile(join(fixture.backupsDir, `pre-restore-${stamp}.vtbackup`), `junk restore point ${stamp}`, "utf-8");
		}
		// Every foreign class: the automatic backups, the updater's snapshots, a
		// temp file, a DIRECTORY whose whole name matches the pattern, and a
		// file outside backups/.
		await writeFile(join(fixture.backupsDir, "auto-2026-01-01T00-00-00-000Z.vtbackup"), "foreign auto backup", "utf-8");
		await writeFile(join(fixture.backupsDir, "pre-update-1.5.1.db"), "updater snapshot", "utf-8");
		await writeFile(join(fixture.backupsDir, ".tmp-leftover"), "temp leftover", "utf-8");
		await mkdir(join(fixture.backupsDir, "pre-restore-2026-01-04T00-00-00-000Z.vtbackup"), { recursive: true });
		await writeFile(join(fixture.dataRoot, "outside.txt"), "outside backups", "utf-8");

		const uploadId = await stageIncomingBackup(fixture);
		const outcome = await runStage(fixture, uploadId);

		expect(await restorePointNames(fixture)).toEqual([
			"pre-restore-2026-01-02T00-00-00-000Z.vtbackup",
			"pre-restore-2026-01-03T00-00-00-000Z.vtbackup",
			outcome.restorePointName,
		]);
		expect(outcome.removedByRetention).toEqual(["pre-restore-2026-01-01T00-00-00-000Z.vtbackup"]);
		expect(await readFile(join(fixture.backupsDir, "auto-2026-01-01T00-00-00-000Z.vtbackup"), "utf-8")).toBe("foreign auto backup");
		expect(await readFile(join(fixture.backupsDir, "pre-update-1.5.1.db"), "utf-8")).toBe("updater snapshot");
		expect(await readFile(join(fixture.backupsDir, ".tmp-leftover"), "utf-8")).toBe("temp leftover");
		expect((await stat(join(fixture.backupsDir, "pre-restore-2026-01-04T00-00-00-000Z.vtbackup"))).isDirectory()).toBe(true);
		expect(await readFile(join(fixture.dataRoot, "outside.txt"), "utf-8")).toBe("outside backups");
		expect((await readdir(fixture.dataRoot)).sort()).toContain("outside.txt");
		expect(RESTORE_POINT_KEEP_COUNT).toBe(3);
	});

	it("a second staging overwrites the marker — the last intent wins, both restore points remain", async () => {
		const fixture = await makeFixture();
		const firstUploadId = await stageIncomingBackup(fixture);
		const first = await runStage(fixture, firstUploadId);
		// RV-6: the completed staging holds the process `staged` for the exit
		// grace — the reset stands in for the exit, after which the marker on
		// disk is what the next staging supersedes.
		__resetRestoreHoldForTests();
		const secondUploadId = await stageIncomingBackup(fixture);
		const second = await runStage(fixture, secondUploadId);

		const marker = await readMarker(fixture);
		expect(marker.uploadId).toBe(secondUploadId);
		expect(marker.restorePoint).toBe(second.restorePointName);
		expect(marker.nonce).not.toBe(first.nonce);
		// Both staging intents produced complete restore points; retention (3)
		// keeps both.
		const names = await restorePointNames(fixture);
		expect(names).toContain(first.restorePointName);
		expect(names).toContain(second.restorePointName);
		expect(names.length).toBe(2);
	});

	it("the restore point of a renamed-live-DB install carries no custom.db (BR-6b/A)", async () => {
		// The restore point is built through createVtBackup — its walker must
		// exclude the live DB by its RESOLVED path (here custom.db, the
		// documented VIBE_TAVERN_DB_PATH seam inside the data dir), not only the
		// literal default name, or the raw unscrubbed DB rides in every restore
		// point.
		const fixture = await makeFixture({ dbName: "custom.db" });
		const before = await fixture.liveFileHashes();
		const uploadId = await stageIncomingBackup(fixture);
		const outcome = await runStage(fixture, uploadId);
		expect(outcome.restartRequired).toBe(true);

		await validateRestorePoint(fixture, outcome.restorePointName, async (validated) => {
			const extracted = await walkFiles(validated.extractionDir);
			expect(extracted).not.toContain("custom.db");
			expect(extracted).not.toContain("custom.db-wal");
			expect(extracted).not.toContain("custom.db-shm");
			expect(extracted).toContain("characters/mira.json");
			// The exclusion is recorded in the restore point's manifest, never
			// dropped silently.
			const skippedPaths = (validated.manifest?.skippedEntries ?? []).map((entry) => entry.path);
			for (const path of ["custom.db", "custom.db-wal", "custom.db-shm"]) {
				expect(skippedPaths).toContain(path);
			}
		});

		// The live install (custom-named DB included) is untouched by its own
		// restore-point build.
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("a write that overtakes the snapshot retakes the copy once — never refuses (RV-6)", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const messageNote = "the generation finished during the staging";
		// A REAL write after the first reading: the restore point's snapshot
		// misses it, the pre-marker reading sees it, the staging retakes.
		const { seam, reads } = writeAfterReading(fixture, messageNote, [1]);

		const outcome = await runStage(fixture, uploadId, { readLiveDbStamp: seam });

		// Three readings: after the first snapshot, before the marker, after
		// the retake. The retake answered with a NEW restore point — the
		// first attempt's is gone (this staging's own leftover) and exactly
		// one remains.
		expect(reads()).toBe(3);
		expect(await restorePointNames(fixture)).toEqual([outcome.restorePointName]);
		// The retaken copy carries the overtaking write — the whole point.
		const dbCopy = join(fixture.dataRoot, ".tmp-rv6-retake-inspect.db");
		await validateRestorePoint(fixture, outcome.restorePointName, async (validated) => {
			await copyFile(validated.dbFile, dbCopy);
			const snapshot = new Database(dbCopy, { readonly: true });
			try {
				const row = snapshot.query("SELECT content FROM messages WHERE content = ?").get(messageNote);
				expect(row).toBeDefined();
			} finally {
				snapshot.close();
			}
		});
		// The final copy was taken clean — the marker records no fact.
		const marker = await readMarker(fixture);
		expect(marker.libraryChangedAfterCopy).toBeUndefined();
	});

	it("a write landing even after the retake records libraryChangedAfterCopy on the marker (RV-6)", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		// Writes after the first AND the second reading: the retaken copy is
		// overtaken too — the staging goes on and the marker names the fact,
		// never a refusal.
		const { seam, reads } = writeAfterReading(fixture, "written after the retake began", [1, 2]);

		const outcome = await runStage(fixture, uploadId, { readLiveDbStamp: seam });

		expect(reads()).toBe(3);
		expect(await restorePointNames(fixture)).toEqual([outcome.restorePointName]);
		const marker = await readMarker(fixture);
		expect(marker.libraryChangedAfterCopy).toBe(true);
		expect(marker.restorePoint).toBe(outcome.restorePointName);
	});

	it("a write landing during the snapshot — after the copy point — is caught by the baseline read before the copy (RV-6 audit)", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const messageNote = "written while the snapshot copy already existed";
		// The restore-point writer calls the archive-write seam AFTER
		// createVtBackup returned — the snapshot copy exists AS OF ITS START —
		// so a write committed HERE is absent from that copy while sitting
		// inside any stamp reading taken after it. A post-snapshot baseline
		// would be blind to this write (the audit's P3); the pre-copy
		// baseline sees the pre-marker reading move and retakes.
		let restorePointWrites = 0;
		const writeDuringSnapshotWindow = async (archive: ReadableStream<Uint8Array>, destination: string): Promise<void> => {
			restorePointWrites += 1;
			if (restorePointWrites === 1) {
				await fixture.stores.messages.addMessage({
					chatId: "chat-restore-stage",
					branchId: "branch-restore-stage",
					role: "assistant",
					authorType: "character",
					content: messageNote,
				});
			}
			await writeArchiveToFile(archive, destination);
		};

		const outcome = await runStage(fixture, uploadId, { writeArchive: writeDuringSnapshotWindow });

		// The retake answered with a NEW restore point — the copy that missed
		// the write was replaced; exactly one remains. The writer called the
		// seam twice: the first attempt AND the retake.
		expect(restorePointWrites).toBe(2);
		expect(await restorePointNames(fixture)).toEqual([outcome.restorePointName]);
		// The retaken copy carries the write — the whole point.
		const dbCopy = join(fixture.dataRoot, ".tmp-rv6-audit-window-inspect.db");
		await validateRestorePoint(fixture, outcome.restorePointName, async (validated) => {
			await copyFile(validated.dbFile, dbCopy);
			const snapshot = new Database(dbCopy, { readonly: true });
			try {
				const row = snapshot.query("SELECT content FROM messages WHERE content = ?").get(messageNote);
				expect(row).toBeDefined();
			} finally {
				snapshot.close();
			}
		});
		// The final copy was taken clean — the marker records no fact.
		const marker = await readMarker(fixture);
		expect(marker.libraryChangedAfterCopy).toBeUndefined();
	});

	it("a retake whose write fails keeps the first verified restore point — the restore is never refused (RV-6)", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const { seam, reads } = writeAfterReading(fixture, "written while the staging ran", [1]);
		// The retake's archive write fails (the second call of the writer
		// seam) — the owner's rule bounds the retake too: the first, verified
		// copy stands and the staging goes on.
		let writes = 0;
		const failingRetakeWrite = async (archive: ReadableStream<Uint8Array>, destination: string): Promise<void> => {
			writes += 1;
			if (writes === 2) {
				// The file's own convention (the RV-5b no-space pin): an
				// unconsumed stream is cancelled exactly like the real writer's
				// error path — the pump's documented cancel cleanup releases
				// the temp snapshot.
				await archive.cancel();
				throw new Error("SIMULATED_NO_SPACE: the retake's write failed");
			}
			await writeArchiveToFile(archive, destination);
		};

		const outcome = await runStage(fixture, uploadId, { readLiveDbStamp: seam, writeArchive: failingRetakeWrite });

		expect(reads()).toBe(3);
		// The FIRST restore point stands — the answer's and the marker's name.
		expect(writes).toBe(2);
		expect(await restorePointNames(fixture)).toEqual([outcome.restorePointName]);
		const marker = await readMarker(fixture);
		expect(marker.restorePoint).toBe(outcome.restorePointName);
		// And the overtaking write is still named: the copy the marker
		// carries was taken before it, so the fact's baseline is the FIRST
		// snapshot.
		expect(marker.libraryChangedAfterCopy).toBe(true);
	});
});

describe("stageRecoveryRestore — the recovery staging (SU-11/B)", () => {
	const ARCHIVE_NAME = "auto-2026-12-01T00-00-00-000Z.vtbackup";

	it("stages a real archive from backups/ without a restore point: origin recovery, restorePoint null", async () => {
		const fixture = await makeFixture();
		const before = await fixture.liveFileHashes();
		await putBackupArchive(fixture, ARCHIVE_NAME, { now: () => FIXED_NOW });
		const archiveBefore = sha(new Uint8Array(await readFile(join(fixture.backupsDir, ARCHIVE_NAME))));

		const outcome = await runRecoveryStage(fixture, ARCHIVE_NAME);

		// The answer carries the archive's name, kind, created time, nonce.
		expect(outcome.archiveName).toBe(ARCHIVE_NAME);
		expect(outcome.kind).toBe("full");
		expect(outcome.createdAt).toBe(FIXED_NOW.toISOString());
		expect(outcome.nonce.length).toBeGreaterThan(0);

		// The marker: the recovery variant — mode replace, no restore point,
		// the staged extraction under backups/staging/. RV-4: it names the
		// archive it was staged from.
		const marker = await readMarker(fixture);
		expect(marker.origin).toBe("recovery");
		expect(marker.restorePoint).toBeNull();
		expect(marker.sourceArchive).toBe(ARCHIVE_NAME);
		expect(marker.mode).toBe("replace");
		expect(marker.kind).toBe("full");
		expect(marker.nonce).toBe(outcome.nonce);
		expect(marker.markerVersion).toBe(1);
		expect(marker.rootPrefix).toBe("");
		expect(marker.extractionDir).toBe(`backups/staging/${marker.uploadId}/extracted`);
		const extractionStat = await stat(join(fixture.dataDir, ...marker.extractionDir.split("/")));
		expect(extractionStat.isDirectory()).toBe(true);

		// The original archive: still in place, byte-identical — never moved,
		// renamed or written.
		expect(await exists(join(fixture.backupsDir, ARCHIVE_NAME))).toBe(true);
		expect(sha(new Uint8Array(await readFile(join(fixture.backupsDir, ARCHIVE_NAME))))).toBe(archiveBefore);

		// No restore point was written and no retention ran — the recovery
		// restore has no restore point BY DEFINITION.
		expect(await restorePointNames(fixture)).toEqual([]);

		// Nothing live was touched.
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("refuses every bad archive name with invalid_archive_name and writes nothing", async () => {
		const fixture = await makeFixture();
		for (const archiveName of ["../x.vtbackup", "sub/x.vtbackup", "x.zip", ".tmp-auto-x.vtbackup", ".", ""]) {
			let refusal: unknown = null;
			try {
				await runRecoveryStage(fixture, archiveName);
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(DomainError);
			expect((refusal as DomainError).details?.reason).toBe("invalid_archive_name");
		}
		// The name gate refuses before anything is written: no staging child,
		// no marker.
		expect(await stagingChildCount(fixture)).toBe(0);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
	});

	it("a missing archive and a directory named like one refuse with archive_not_found", async () => {
		const fixture = await makeFixture();
		const setups = [
			async (): Promise<void> => {
				// No file at all under the valid name.
			},
			async (): Promise<void> => {
				await mkdir(join(fixture.backupsDir, "x.vtbackup"), { recursive: true });
			},
		];
		for (const setup of setups) {
			await setup();
			let refusal: unknown = null;
			try {
				await runRecoveryStage(fixture, "x.vtbackup");
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(DomainError);
			expect((refusal as DomainError).kind).toBe("NotFound");
			expect((refusal as DomainError).details?.reason).toBe("archive_not_found");
			// The file gate refuses before the staging directory is created.
			expect(await stagingChildCount(fixture)).toBe(0);
			expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		}
	});

	it("a corrupt archive refuses with the validator's refusal; the staging directory is gone, no marker", async () => {
		const fixture = await makeFixture();
		// A zip that is neither a manifest archive nor a legacy data-dir zip.
		await writeFile(join(fixture.backupsDir, "broken.vtbackup"), zipSync({ "readme.txt": encode("not a vibe tavern backup") }));

		let refusal: unknown = null;
		try {
			await runRecoveryStage(fixture, "broken.vtbackup");
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		expect((refusal as DomainError).details?.reason).toBe("not_a_backup");

		// The staging directory the run created is removed — nothing lingers —
		// no marker exists, and the ORIGINAL archive stays exactly as it was.
		expect(await stagingChildCount(fixture)).toBe(0);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect(await exists(join(fixture.backupsDir, "broken.vtbackup"))).toBe(true);
	});

	it("a failed marker write removes the staging directory this call created and rethrows the original error (SU-12/A1)", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		// A directory planted at the `.tmp-` marker path makes the atomic
		// marker write fail — the full-disk stand-in the packet names.
		const tmpMarkerPath = join(fixture.backupsDir, ".tmp-pending-restore.json");
		await mkdir(tmpMarkerPath, { recursive: true });

		let error: unknown = null;
		try {
			await runRecoveryStage(fixture, ARCHIVE_NAME);
		} catch (caught) {
			error = caught;
		}
		// The ORIGINAL system error surfaces — not a mapped refusal.
		expect(error).not.toBeNull();
		expect(error).not.toBeInstanceOf(DomainError);
		expect((error as Error).message).toMatch(/EISDIR|illegal operation on a directory/i);

		// The staging directory THIS call created (the hard link, the
		// extraction) is gone — nothing in recovery mode sweeps it later.
		expect(await stagingChildCount(fixture)).toBe(0);
		// No marker exists, and this call's `.tmp-` leftover is gone.
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect(await exists(tmpMarkerPath)).toBe(false);
		// The original archive stays untouched in backups/.
		expect(await exists(join(fixture.backupsDir, ARCHIVE_NAME))).toBe(true);
	});

	// The cleanup's removals are LOGGED, never swallowed in silence — the
	// start-up sweep is the net only once the app starts normally; in
	// recovery mode nothing sweeps these paths. The rm seam forces the FIRST
	// removal (the staging directory — always the cleanup's first call)
	// deterministically; the ORIGINAL marker-write error is still the one
	// thrown.
	it("a cleanup removal that fails is logged — and the original marker-write error is still the one thrown", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const tmpMarkerPath = join(fixture.backupsDir, ".tmp-pending-restore.json");
		await mkdir(tmpMarkerPath, { recursive: true });
		const lines: Array<{ message: string; error: unknown }> = [];
		let rmCalls = 0;
		let error: unknown = null;
		try {
			await runRecoveryStage(fixture, ARCHIVE_NAME, {
				log: (message, rmError) => lines.push({ message, error: rmError }),
				rm: async (path, options) => {
					rmCalls += 1;
					if (rmCalls === 1) throw new Error("injected removal failure");
					return rm(path, options);
				},
			});
		} catch (caught) {
			error = caught;
		}
		// The ORIGINAL system error surfaces — not the cleanup's failure.
		expect(error).not.toBeNull();
		expect((error as Error).message).toMatch(/EISDIR|illegal operation on a directory/i);
		expect((error as Error).message).not.toContain("injected removal failure");
		// The failed removal is logged with its path and error.
		const logged = lines.find((line) => line.message.includes("could not remove"));
		expect(logged).toBeDefined();
		expect(logged?.message).toContain("staging");
		// The log contract is (message, error) — the removal's error rides as
		// the second argument.
		expect(logged?.error).toBeInstanceOf(Error);
		expect((logged?.error as Error).message).toContain("injected removal failure");
		// The SECOND removal ran: the .tmp- leftover is gone.
		expect(rmCalls).toBe(2);
		expect(await exists(tmpMarkerPath)).toBe(false);
		// The staging directory itself lingers — in recovery mode nothing
		// sweeps it later, which is why the failure is logged.
		expect(await stagingChildCount(fixture)).toBe(1);
	});

	it("an unreadable CURRENT database refuses with running_journal_unreadable — never schema_newer", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		// SU-12/A1 (the owner's decision of 2026-12-08): a restore may be
		// staged over an unreadable current database — the copy is compared
		// with the application's own migrations. The refusal therefore stays
		// only when the FALLBACK fails too; these readers pair each current-db
		// failure mode with a fallback that fails the same way.
		const appReaders = [
			async (): Promise<RunningMigrationJournal> => {
				throw new Error("the application journal is missing");
			},
			async (): Promise<RunningMigrationJournal> => {
				throw new Error("the application journal is not valid JSON");
			},
		];
		const readers = [
			// The read itself throws.
			{ primary: async (): Promise<RunningMigrationJournal> => { throw new Error("the database file is damaged"); } },
			// No readable migration journal while the comparison needs one.
			{ primary: async (): Promise<RunningMigrationJournal> => ({ lastCreatedAt: null, appliedMigrationCount: 0 }) },
		];
		for (const [index, reader] of readers.entries()) {
			const appReader = appReaders[index % appReaders.length];
			let refusal: unknown = null;
			try {
				await runRecoveryStage(fixture, ARCHIVE_NAME, {
					readRunningMigrationJournal: reader.primary,
					readApplicationMigrationJournal: appReader,
				});
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(DomainError);
			expect((refusal as DomainError).details?.reason).toBe("running_journal_unreadable");
			// No marker, no staging leftover.
			expect(await stagingChildCount(fixture)).toBe(0);
			expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		}
	});

	// The fallback's own error is the developer's ONLY trace of why the user
	// was refused (the screen tells her to write to the developer) — it is
	// logged before the refusal answers, and the refusal stays
	// `running_journal_unreadable` with the CURRENT database's failure.
	it("a fallback that fails is logged with its own error — the refusal stays running_journal_unreadable", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const lines: Array<{ message: string; error: unknown }> = [];
		let refusal: unknown = null;
		try {
			await runRecoveryStage(fixture, ARCHIVE_NAME, {
				readRunningMigrationJournal: async () => {
					throw new Error("the database file is damaged");
				},
				readApplicationMigrationJournal: async () => {
					throw new Error("the application journal is missing");
				},
				log: (message, error) => lines.push({ message, error }),
			});
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		expect((refusal as DomainError).details?.reason).toBe("running_journal_unreadable");
		const logged = lines.find((line) => line.message.includes("application's own migration journal"));
		expect(logged).toBeDefined();
		expect(logged?.message).toContain("the application journal is missing");
		expect(logged?.error).toBeInstanceOf(Error);
		// No marker, no staging leftover.
		expect(await stagingChildCount(fixture)).toBe(0);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
	});

	// SU-12/A1 (the owner's decision of 2026-12-08): a restore may be staged
	// over an unreadable current database — the comparison falls back to the
	// application's own migrations; a copy newer than the application still
	// refuses; a readable running journal stays the first choice.
	it("a current database file that is not a database + a valid archive stages: the marker is written over the application's own migrations", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		// The current database FILE that is not a database — a sibling path
		// the fixture owns (the fixture's own live DB file stays handle-open,
		// the real recovery scenario has no open handle at all). The primary
		// reader reads it the way the recovery wiring does, through
		// readJournalFromFile's real open.
		const damagedDbPath = join(fixture.dataRoot, "damaged", "vibe-tavern.db");
		await mkdir(join(damagedDbPath, ".."), { recursive: true });
		await writeFile(damagedDbPath, "this is not a database file", "utf-8");
		const damagedFileReader = readJournalFromFile(damagedDbPath);
		const lines: string[] = [];

		const staged = await runRecoveryStage(fixture, ARCHIVE_NAME, {
			readRunningMigrationJournal: damagedFileReader,
			readApplicationMigrationJournal: fixture.readRunningMigrationJournal,
			log: (message) => lines.push(message),
		});
		expect(staged.kind).toBe("full");
		// The marker is written: the staging completed over the damaged file.
		const marker = await readMarker(fixture);
		expect(marker.origin).toBe("recovery");
		expect(marker.restorePoint).toBeNull();
		// One log line names that the fallback was used.
		expect(lines.some((line) => line.includes("application"))).toBe(true);
		// The original archive stays untouched.
		expect(await exists(join(fixture.backupsDir, ARCHIVE_NAME))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("an archive whose last migration is newer than the migrations folder refuses schema_newer", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		// The fallback is in play (the current database cannot give its
		// journal) and the application's own migrations answer OLDER than the
		// archive's copy (the fixture's journal carries the current stamp) —
		// a copy newer than the application still refuses.
		let refusal: unknown = null;
		try {
			await runRecoveryStage(fixture, ARCHIVE_NAME, {
				readRunningMigrationJournal: async () => {
					throw new Error("the database file is damaged");
				},
				readApplicationMigrationJournal: async () => ({ lastCreatedAt: 1_000, appliedMigrationCount: 2 }),
			});
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		expect((refusal as DomainError).details?.reason).toBe("schema_newer");
		// No marker, no staging leftover.
		expect(await stagingChildCount(fixture)).toBe(0);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
	});

	it("a running journal that IS readable stays the first choice — the fallback is not consulted", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		let appReaderCalls = 0;
		const appReader = async (): Promise<RunningMigrationJournal> => {
			appReaderCalls += 1;
			return { lastCreatedAt: 1_000, appliedMigrationCount: 2 };
		};

		const staged = await runRecoveryStage(fixture, ARCHIVE_NAME, { readApplicationMigrationJournal: appReader });
		expect(staged.kind).toBe("full");
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(true);
		// The readable current journal answered; the fallback never ran.
		expect(appReaderCalls).toBe(0);
	});

	it("a second staging while one is in flight refuses with the named conflict", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		// The first staging parks at its journal read; a second call in the
		// same tick deterministically sees the single-flight flag.
		let release: () => void = () => {};
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const parkedReader = async (): Promise<RunningMigrationJournal> => {
			await parked;
			return fixture.readRunningMigrationJournal();
		};

		const inFlight = runRecoveryStage(fixture, ARCHIVE_NAME, { readRunningMigrationJournal: parkedReader });
		let refusal: unknown = null;
		try {
			await runRecoveryStage(fixture, ARCHIVE_NAME);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		expect((refusal as DomainError).kind).toBe("Conflict");
		expect((refusal as DomainError).details?.reason).toBe("staging_in_progress");

		// The parked staging completes once released — the flag is released
		// with it, and the marker lands.
		release();
		const staged = await inFlight;
		expect(staged.kind).toBe("full");
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(true);
	});

	it("a second COMPLETED staging overwrites the first marker — the last intent wins", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, "auto-2026-12-01T00-00-00-000Z.vtbackup");
		await putBackupArchive(fixture, "auto-2026-12-02T00-00-00-000Z.vtbackup");
		const first = await runRecoveryStage(fixture, "auto-2026-12-01T00-00-00-000Z.vtbackup");
		// RV-6: the first staging's completion holds the process `staged` for
		// the exit grace — the reset stands in for the exit, after which the
		// marker on disk is what the next staging supersedes.
		__resetRestoreHoldForTests();
		const second = await runRecoveryStage(fixture, "auto-2026-12-02T00-00-00-000Z.vtbackup");

		const marker = await readMarker(fixture);
		expect(marker.nonce).toBe(second.nonce);
		expect(marker.nonce).not.toBe(first.nonce);
		expect(marker.origin).toBe("recovery");
		expect(marker.restorePoint).toBeNull();
	});

	it("the link-or-copy step: a failing link copies the bytes; a working link hard-links", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const sourceBytes = new Uint8Array(await readFile(join(fixture.backupsDir, ARCHIVE_NAME)));

		// A failing link (a filesystem without hard links) falls back to a
		// copy: the staging survives, the staged archive carries the source's
		// bytes, the marker is written.
		await runRecoveryStage(fixture, ARCHIVE_NAME, {
			link: async () => {
				throw new Error("this filesystem refuses hard links");
			},
		});
		const copiedMarker = await readMarker(fixture);
		const copiedArchiveAbs = join(fixture.dataDir, ...copiedMarker.extractionDir.split("/").slice(0, -1), STAGED_ARCHIVE_NAME);
		expect(Buffer.from(new Uint8Array(await readFile(copiedArchiveAbs))).equals(Buffer.from(sourceBytes))).toBe(true);

		// RV-6: the copy staging completed — release the hold before the
		// second staging of this test.
		__resetRestoreHoldForTests();
		// The default link path on a filesystem whose hard links the probe
		// proved: the staged file shares the original's content — and its
		// link count shows the hard link (asserted only when proven).
		const linkingFixture = await makeFixture();
		await putBackupArchive(linkingFixture, ARCHIVE_NAME);
		const linkedSourceBytes = new Uint8Array(await readFile(join(linkingFixture.backupsDir, ARCHIVE_NAME)));
		const linkSupported = await probeHardLinks(linkingFixture.backupsDir);
		await runRecoveryStage(linkingFixture, ARCHIVE_NAME);
		const linkedMarker = await readMarker(linkingFixture);
		const linkedArchiveAbs = join(linkingFixture.dataDir, ...linkedMarker.extractionDir.split("/").slice(0, -1), STAGED_ARCHIVE_NAME);
		expect(Buffer.from(new Uint8Array(await readFile(linkedArchiveAbs))).equals(Buffer.from(linkedSourceBytes))).toBe(true);
		if (linkSupported) {
			expect((await stat(linkedArchiveAbs)).nlink).toBe(2);
			expect((await stat(join(linkingFixture.backupsDir, ARCHIVE_NAME))).nlink).toBe(2);
		}
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("stageHealthyArchiveRestore — the healthy listed restore (RV-4)", () => {
	const ARCHIVE_NAME = "auto-2026-12-01T00-00-00-000Z.vtbackup";

	it("stages a listed archive the way an uploaded replace is staged: a COMPLETE verified restore point, then the marker", async () => {
		const fixture = await makeFixture();
		const before = await fixture.liveFileHashes();
		await putBackupArchive(fixture, ARCHIVE_NAME, { now: () => FIXED_NOW });
		const archiveBefore = sha(new Uint8Array(await readFile(join(fixture.backupsDir, ARCHIVE_NAME))));

		const outcome = await runHealthyStage(fixture, ARCHIVE_NAME);

		// The answer names the restore point the staging made.
		expect(outcome.archiveName).toBe(ARCHIVE_NAME);
		expect(outcome.kind).toBe("full");
		expect(outcome.createdAt).toBe(FIXED_NOW.toISOString());
		expect(outcome.nonce.length).toBeGreaterThan(0);
		expect(outcome.restorePointName).toMatch(RESTORE_POINT_NAME_PATTERN);
		expect(outcome.removedByRetention).toEqual([]);
		const restorePointName = outcome.restorePointName;
		if (restorePointName === null) throw new Error("the healthy staging answered without its restore point");

		// The restore point is COMPLETE (keys and traces included) and passes
		// BR-5's validator — the same boundary the replace staging's pin reads.
		await validateRestorePoint(fixture, restorePointName, async (validated) => {
			expect(validated.manifest?.kind).toBe("full");
			expect(validated.manifest?.secretsIncluded).toBe(true);
			expect(validated.manifest?.tracesIncluded).toBe(true);
			const dbCopy = join(fixture.dataRoot, ".tmp-healthy-restore-point-inspect.db");
			await copyFile(validated.dbFile, dbCopy);
			const snapshot = new Database(dbCopy, { readonly: true });
			try {
				const key = snapshot.query("SELECT api_key FROM provider_profiles").get() as { api_key: string };
				expect(key.api_key).toBe(API_KEY);
				const traces = snapshot.query("SELECT COUNT(*) AS count FROM prompt_traces").get() as { count: number };
				expect(Number(traces.count)).toBe(1);
			} finally {
				snapshot.close();
			}
		});

		// The marker: the healthy form — the restore point named, NO origin —
		// and it names the archive it was staged from.
		const marker = await readMarker(fixture);
		expect(marker.mode).toBe("replace");
		expect(marker.kind).toBe("full");
		expect(marker.restorePoint).toBe(outcome.restorePointName);
		expect(marker.origin).toBeUndefined();
		expect(marker.sourceArchive).toBe(ARCHIVE_NAME);
		expect(marker.nonce).toBe(outcome.nonce);
		const extractionStat = await stat(join(fixture.dataDir, ...marker.extractionDir.split("/")));
		expect(extractionStat.isDirectory()).toBe(true);

		// The original archive is never moved, renamed or written.
		expect(await exists(join(fixture.backupsDir, ARCHIVE_NAME))).toBe(true);
		expect(sha(new Uint8Array(await readFile(join(fixture.backupsDir, ARCHIVE_NAME))))).toBe(archiveBefore);
		// Nothing of the run lingers: the verify directory is gone, staging
		// holds exactly the staged upload, no `.tmp-` marker remains.
		expect((await readdir(fixture.stagingRoot)).length).toBe(1);
		expect((await readdir(fixture.backupsDir)).sort()).not.toContain(".tmp-pending-restore.json");
		// Nothing live was touched.
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("retention runs after the verified restore point and keeps the newest three", async () => {
		const fixture = await makeFixture();
		// Three seeded restore points older than the run's own (the wall clock
		// is 2026-12): the oldest must go, the other two stay.
		for (const stamp of ["2026-01-01T00-00-00-000Z", "2026-01-02T00-00-00-000Z", "2026-01-03T00-00-00-000Z"]) {
			await writeFile(join(fixture.backupsDir, `pre-restore-${stamp}.vtbackup`), `junk restore point ${stamp}`, "utf-8");
		}
		await putBackupArchive(fixture, ARCHIVE_NAME);

		const outcome = await runHealthyStage(fixture, ARCHIVE_NAME);
		const restorePointName = outcome.restorePointName;
		if (restorePointName === null) throw new Error("the healthy staging answered without its restore point");

		expect(await restorePointNames(fixture)).toEqual([
			"pre-restore-2026-01-02T00-00-00-000Z.vtbackup",
			"pre-restore-2026-01-03T00-00-00-000Z.vtbackup",
			restorePointName,
		]);
		expect(outcome.removedByRetention).toEqual(["pre-restore-2026-01-01T00-00-00-000Z.vtbackup"]);
	});

	// THE owner's rule of 2026-12-12 (her words: the user is never blocked
	// from launching Vibe Tavern or from trying to repair an install): a
	// restore point that cannot be WRITTEN never stops the restore — it goes
	// on without one and says so. The forced failure is REAL, on the path:
	// the DB path the staging builds the restore point FROM holds bytes that
	// are not a database, so the landed create pipeline itself fails there.
	it("THE owner's rule: a restore point that cannot be created never stops the restore — the marker takes the recovery form", async () => {
		const fixture = await makeFixture();
		const before = await fixture.liveFileHashes();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const brokenDbPath = join(fixture.dataRoot, "broken", "not-a-database.db");
		await mkdir(join(brokenDbPath, ".."), { recursive: true });
		await writeFile(brokenDbPath, "these bytes are not a sqlite database", "utf-8");
		// Excess restore points seeded BEFORE the run: the fail-open run must
		// not cost the user any of them (no retention without a written point).
		for (const stamp of ["2026-01-01T00-00-00-000Z", "2026-01-02T00-00-00-000Z", "2026-01-03T00-00-00-000Z", "2026-01-04T00-00-00-000Z"]) {
			await writeFile(join(fixture.backupsDir, `pre-restore-${stamp}.vtbackup`), `junk ${stamp}`, "utf-8");
		}
		const lines: string[] = [];

		const outcome = await runHealthyStage(fixture, ARCHIVE_NAME, { dbPath: brokenDbPath, log: (message) => lines.push(message) });

		// The restore went ON: the staging completed and SAYS it made no copy.
		expect(outcome.archiveName).toBe(ARCHIVE_NAME);
		expect(outcome.restorePointName).toBeNull();
		expect(outcome.removedByRetention).toEqual([]);
		// The marker takes the recovery variant's own form — origin
		// "recovery", restorePoint null — because that form means exactly
		// this: a current state that could not be archived. The source
		// archive still travels.
		const marker = await readMarker(fixture);
		expect(marker.origin).toBe("recovery");
		expect(marker.restorePoint).toBeNull();
		expect(marker.sourceArchive).toBe(ARCHIVE_NAME);
		// The failure is logged with its cause, never in silence.
		expect(lines.join("\n")).toContain("could not be written");
		// No restore point was written and no retention ran — all four seeded
		// points survive.
		expect(await restorePointNames(fixture)).toHaveLength(4);
		// The verify directory is gone: staging holds exactly the staged
		// upload this call created.
		expect((await readdir(fixture.stagingRoot)).length).toBe(1);
		// Nothing live was touched.
		expect(await fixture.liveFileHashes()).toEqual(before);
	}, SLOW_TEST_TIMEOUT_MS);

	// A second REAL failure on the path: the restore point's final name is
	// occupied, and the writer's never-overwrite rule refuses — the same
	// fail-open outcome, never a refusal of the restore.
	it("a restore point whose final name is occupied fails the same way — the restore goes on without one", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const stamp = FIXED_NOW.toISOString().replace(/[:.]/g, "-");
		const occupied = `pre-restore-${stamp}.vtbackup`;
		await writeFile(join(fixture.backupsDir, occupied), "seeded collision", "utf-8");

		const outcome = await runHealthyStage(fixture, ARCHIVE_NAME, { now: () => FIXED_NOW });

		expect(outcome.restorePointName).toBeNull();
		const marker = await readMarker(fixture);
		expect(marker.origin).toBe("recovery");
		expect(marker.restorePoint).toBeNull();
		expect(marker.sourceArchive).toBe(ARCHIVE_NAME);
		// The occupied file is untouched, and the staging completed.
		expect(await readFile(join(fixture.backupsDir, occupied), "utf-8")).toBe("seeded collision");
		expect((await readdir(fixture.stagingRoot)).length).toBe(1);
	});

	// RV-5b: the failure that surfaces from the restore-point write is the
	// NAMED storage error — and the owner's rule of 2026-12-12 bounds it
	// exactly like every other restore-point failure: the restore goes on
	// without one, the marker takes the recovery form, and the log names the
	// system code.
	it("a no-space failure while the restore point writes is the named storage error — the restore still goes on without one (RV-5b)", async () => {
		const fixture = await makeFixture();
		const before = await fixture.liveFileHashes();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const lines: string[] = [];

		const outcome = await runHealthyStage(fixture, ARCHIVE_NAME, {
			writeArchive: async (archive) => {
				// The write refuses before a byte is consumed — the stream is
				// cancelled exactly like the real writer's error path (the
				// pump's documented cancel cleanup releases the temp snapshot).
				await archive.cancel();
				throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
			},
			log: (message) => lines.push(message),
		});

		expect(outcome.restorePointName).toBeNull();
		const marker = await readMarker(fixture);
		expect(marker.origin).toBe("recovery");
		expect(marker.restorePoint).toBeNull();
		expect(marker.sourceArchive).toBe(ARCHIVE_NAME);
		// The failure is logged with its system code named — never in silence.
		expect(lines.join("\n")).toContain("ENOSPC");
		expect(await restorePointNames(fixture)).toEqual([]);
		// The verify directory is gone: staging holds exactly the staged
		// upload this call created.
		expect((await readdir(fixture.stagingRoot)).length).toBe(1);
		// Nothing live was touched.
		expect(await fixture.liveFileHashes()).toEqual(before);
	}, SLOW_TEST_TIMEOUT_MS);

	// SU-12/A1's contract, at the healthy staging's own marker write: the
	// staging directory THIS call created (the link or copy, the extraction)
	// and the `.tmp-` leftover are removed; the ORIGINAL error is rethrown.
	it("a failed marker write removes the staging directory this call created and rethrows the original error", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const tmpMarkerPath = join(fixture.backupsDir, ".tmp-pending-restore.json");
		await mkdir(tmpMarkerPath, { recursive: true });

		let error: unknown = null;
		try {
			await runHealthyStage(fixture, ARCHIVE_NAME);
		} catch (caught) {
			error = caught;
		}
		expect(error).not.toBeNull();
		expect(error).not.toBeInstanceOf(DomainError);
		expect((error as Error).message).toMatch(/EISDIR|illegal operation on a directory/i);
		expect(await stagingChildCount(fixture)).toBe(0);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect(await exists(tmpMarkerPath)).toBe(false);
		// The original archive stays untouched in backups/.
		expect(await exists(join(fixture.backupsDir, ARCHIVE_NAME))).toBe(true);
	});

	// The order IS the safety, at the healthy staging's own seam: the
	// incoming archive is validated BEFORE the restore point phase — a
	// refused archive never costs the user one.
	it("a refused archive never costs a restore point: the validation refusal answers before the restore-point phase", async () => {
		const fixture = await makeFixture();
		// A zip that is neither a manifest archive nor a legacy data-dir zip.
		await writeFile(join(fixture.backupsDir, "broken.vtbackup"), zipSync({ "readme.txt": encode("not a vibe tavern backup") }));
		for (const stamp of ["2026-01-01T00-00-00-000Z", "2026-01-02T00-00-00-000Z", "2026-01-03T00-00-00-000Z"]) {
			await writeFile(join(fixture.backupsDir, `pre-restore-${stamp}.vtbackup`), `junk ${stamp}`, "utf-8");
		}
		const before = await fixture.liveFileHashes();

		let refusal: unknown = null;
		try {
			await runHealthyStage(fixture, "broken.vtbackup");
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		expect((refusal as DomainError).details?.reason).toBe("not_a_backup");

		// No marker, the staging directory this call created is gone, and
		// every seeded restore point survives.
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);
		expect(await stagingChildCount(fixture)).toBe(0);
		expect(await restorePointNames(fixture)).toHaveLength(3);
		expect(await fixture.liveFileHashes()).toEqual(before);
	});

	it("refuses a hostile name before anything is written, and a missing archive with the named NotFound", async () => {
		const fixture = await makeFixture();
		for (const archiveName of ["../x.vtbackup", "sub/x.vtbackup", "x.zip", ".tmp-auto-x.vtbackup", ".", ""]) {
			let refusal: unknown = null;
			try {
				await runHealthyStage(fixture, archiveName);
			} catch (error) {
				refusal = error;
			}
			expect(refusal).toBeInstanceOf(DomainError);
			expect((refusal as DomainError).details?.reason).toBe("invalid_archive_name");
		}
		// The name gate refuses before anything is written: no staging child,
		// no marker.
		expect(await stagingChildCount(fixture)).toBe(0);
		expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(false);

		let notFound: unknown = null;
		try {
			await runHealthyStage(fixture, "absent-2026-01-01T00-00-00-000Z.vtbackup");
		} catch (error) {
			notFound = error;
		}
		expect(notFound).toBeInstanceOf(DomainError);
		expect((notFound as DomainError).kind).toBe("NotFound");
		expect((notFound as DomainError).details?.reason).toBe("archive_not_found");
		// The file gate refuses before the staging directory is created.
		expect(await stagingChildCount(fixture)).toBe(0);
	});

	it("a write that overtakes the snapshot retakes the restore point once — never refuses (RV-6)", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME, { now: () => FIXED_NOW });
		const messageNote = "the generation finished while the listed restore staged";
		const { seam, reads } = writeAfterReading(fixture, messageNote, [1]);

		const outcome = await runHealthyStage(fixture, ARCHIVE_NAME, { readLiveDbStamp: seam });

		// The retake answered with a NEW restore point; the first attempt's
		// is gone and exactly one remains.
		expect(reads()).toBe(3);
		if (outcome.restorePointName === null) throw new Error("the healthy staging answered without its restore point");
		expect(await restorePointNames(fixture)).toEqual([outcome.restorePointName]);
		const marker = await readMarker(fixture);
		expect(marker.restorePoint).toBe(outcome.restorePointName);
		// The final copy was taken clean — no fact on the marker.
		expect(marker.libraryChangedAfterCopy).toBeUndefined();
		// And the retaken copy carries the overtaking write.
		const dbCopy = join(fixture.dataRoot, ".tmp-rv6-healthy-retake-inspect.db");
		await validateRestorePoint(fixture, outcome.restorePointName, async (validated) => {
			await copyFile(validated.dbFile, dbCopy);
			const snapshot = new Database(dbCopy, { readonly: true });
			try {
				const row = snapshot.query("SELECT content FROM messages WHERE content = ?").get(messageNote);
				expect(row).toBeDefined();
			} finally {
				snapshot.close();
			}
		});
	});

	it("a staging while the hold is staged answers the named conflict restore_already_staged (RV-6)", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const first = await runRecoveryStage(fixture, ARCHIVE_NAME);
		expect(first.kind).toBe("full");

		// The completed staging holds the process `staged` for the exit grace;
		// a staging attempted then is refused with a reason of its own — the
		// pending marker on disk is the first restore's intent, never
		// silently superseded inside the window.
		let refusal: unknown = null;
		try {
			await runRecoveryStage(fixture, ARCHIVE_NAME);
		} catch (error) {
			refusal = error;
		}
		expect(refusal).toBeInstanceOf(DomainError);
		expect((refusal as DomainError).kind).toBe("Conflict");
		expect((refusal as DomainError).details?.reason).toBe("restore_already_staged");

		// The marker on disk is still the FIRST staging's intent.
		const marker = await readMarker(fixture);
		expect(marker.nonce).toBe(first.nonce);
	});
});

describe("listRestorableArchives — the recovery screen's list (SU-11/B)", () => {
	// SU-12/A1: a file that vanishes between the readdir and its stat (a
	// concurrent sweep, a delete behind the list) must not reject the WHOLE
	// list — it is skipped with one log line, and the rest answers.
	it("a file vanished between readdir and stat is skipped with one log line; the rest of the list answers", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, "auto-2026-12-01T00-00-00-000Z.vtbackup");
		await putBackupArchive(fixture, "auto-2026-12-02T00-00-00-000Z.vtbackup");
		const lines: string[] = [];
		const vanishingName = "auto-2026-12-01T00-00-00-000Z.vtbackup";
		const statEntry = async (path: string) => {
			if (path.endsWith(vanishingName)) throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
			return stat(path);
		};

		const archives = await listRestorableArchives(fixture.dataDir, { statEntry, log: (message) => lines.push(message) });

		// The vanished name is gone from the answer; the other archive is in it.
		expect(archives.map((archive) => archive.name)).toEqual(["auto-2026-12-02T00-00-00-000Z.vtbackup"]);
		expect(archives[0]?.kind).toBe("auto-backup");
		// Exactly one log line names what vanished.
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain(vanishingName);
	});

	// A stat error that is NOT a vanish — a refused permission, a held file —
	// is skipped and NAMED with its code and message; the list still answers
	// the rest. Never called vanished.
	it("a stat error that is not ENOENT is skipped and named (EPERM) — never called vanished", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, "auto-2026-12-01T00-00-00-000Z.vtbackup");
		await putBackupArchive(fixture, "auto-2026-12-02T00-00-00-000Z.vtbackup");
		const lines: string[] = [];
		const refusedName = "auto-2026-12-01T00-00-00-000Z.vtbackup";
		const statEntry = async (path: string) => {
			if (path.endsWith(refusedName)) {
				const refused = new Error(`EPERM: operation not permitted, stat '${path}'`);
				(refused as NodeJS.ErrnoException).code = "EPERM";
				throw refused;
			}
			return stat(path);
		};

		const archives = await listRestorableArchives(fixture.dataDir, { statEntry, log: (message) => lines.push(message) });

		// The refused name is skipped; the other archive still answers.
		expect(archives.map((archive) => archive.name)).toEqual(["auto-2026-12-02T00-00-00-000Z.vtbackup"]);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("EPERM");
		expect(lines[0]).toContain(refusedName);
		expect(lines[0]).not.toContain("vanished");
	});

	it("lists .vtbackup files directly in backups/, newest first, classified by name", async () => {
		const fixture = await makeFixture();
		const entries: Array<[string, Date, "auto-backup" | "pre-restore" | "other"]> = [
			["auto-2026-01-01T00-00-00-000Z.vtbackup", new Date("2026-01-01T00:00:00.000Z"), "auto-backup"],
			["pre-restore-2026-01-03T00-00-00-000Z.vtbackup", new Date("2026-01-03T00:00:00.000Z"), "pre-restore"],
			["custom-collection.vtbackup", new Date("2026-01-02T00:00:00.000Z"), "other"],
			["a-tie.vtbackup", new Date("2026-01-04T00:00:00.000Z"), "other"],
			["b-tie.vtbackup", new Date("2026-01-04T00:00:00.000Z"), "other"],
		];
		for (const [name, mtime] of entries) {
			const path = join(fixture.backupsDir, name);
			await writeFile(path, `archive ${name}`, "utf-8");
			await utimes(path, mtime, mtime);
		}
		// What is ignored: a directory named like a backup, a `.tmp-` file,
		// the updater's snapshot, a file with another extension (the fixture's
		// own `pre-existing.txt` rides along as one more ignored entry).
		await mkdir(join(fixture.backupsDir, "folder.vtbackup"), { recursive: true });
		await writeFile(join(fixture.backupsDir, ".tmp-auto-2026-01-05T00-00-00-000Z.vtbackup"), "temp", "utf-8");
		await writeFile(join(fixture.backupsDir, "pre-update-1.5.1.db"), "updater", "utf-8");
		await writeFile(join(fixture.backupsDir, "notes.txt"), "not a backup", "utf-8");

		const listed = await listRestorableArchives(fixture.dataDir);

		// Newest first (the mtime the test set), ties broken by name.
		expect(listed.map((entry) => entry.name)).toEqual([
			"a-tie.vtbackup",
			"b-tie.vtbackup",
			"pre-restore-2026-01-03T00-00-00-000Z.vtbackup",
			"custom-collection.vtbackup",
			"auto-2026-01-01T00-00-00-000Z.vtbackup",
		]);
		const byName = new Map(listed.map((entry) => [entry.name, entry]));
		expect(byName.get("auto-2026-01-01T00-00-00-000Z.vtbackup")?.kind).toBe("auto-backup");
		expect(byName.get("pre-restore-2026-01-03T00-00-00-000Z.vtbackup")?.kind).toBe("pre-restore");
		expect(byName.get("custom-collection.vtbackup")?.kind).toBe("other");
		expect(byName.get("custom-collection.vtbackup")?.size).toBe("archive custom-collection.vtbackup".length);
		expect(byName.get("custom-collection.vtbackup")?.modifiedAt).toBe(new Date("2026-01-02T00:00:00.000Z").toISOString());
	});

	it("an absent backups folder is an empty list", async () => {
		const fixture = await makeFixture();
		expect(await listRestorableArchives(join(fixture.dataRoot, "install-without-backups"))).toEqual([]);
	});

	// FIX-V1 (finding 4, live defect): the list showed the file's modification
	// time, so a copied install showed the COPY time (an automatic backup taken
	// at 02:16 showed 02:36 on the copy). After: the row's date is the stamp
	// encoded in the archive name when it carries one, else the mtime —
	// derived on the server, once, as the row's own field.
	it("a copied archive's date comes from the stamp in its name, not the file's mtime", async () => {
		const fixture = await makeFixture();
		// The mtime is the COPY time; the name carries the moment the archive
		// was taken — one entry per name class.
		const entries: Array<[string, Date]> = [
			["auto-2026-01-01T00-00-00-000Z.vtbackup", new Date("2026-02-01T12:00:00.000Z")],
			["pre-restore-2026-03-04T05-06-07-008Z.vtbackup", new Date("2026-02-01T12:00:00.000Z")],
			["custom-collection.vtbackup", new Date("2026-01-02T00:00:00.000Z")],
		];
		for (const [name, mtime] of entries) {
			const path = join(fixture.backupsDir, name);
			await writeFile(path, `archive ${name}`, "utf-8");
			await utimes(path, mtime, mtime);
		}

		const listed = await listRestorableArchives(fixture.dataDir);
		const byName = new Map(listed.map((entry) => [entry.name, entry]));

		// The stamped names answer their OWN moment, mtime untouched.
		expect(byName.get("auto-2026-01-01T00-00-00-000Z.vtbackup")?.archivedAt).toBe("2026-01-01T00:00:00.000Z");
		expect(byName.get("auto-2026-01-01T00-00-00-000Z.vtbackup")?.modifiedAt).toBe("2026-02-01T12:00:00.000Z");
		expect(byName.get("pre-restore-2026-03-04T05-06-07-008Z.vtbackup")?.archivedAt).toBe("2026-03-04T05:06:07.008Z");
		// A name without a stamp falls back to the modification time.
		expect(byName.get("custom-collection.vtbackup")?.archivedAt).toBe("2026-01-02T00:00:00.000Z");
	});

	// FIX-V2: the list sorts by the field the screens render — `archivedAt`,
	// the taken moment — not by the file's mtime. After a copy of the data
	// folder the two orders disagree (a copy's mtime is the copy time), and
	// sorting by mtime would show the person dates in no order. Equal stamps
	// fall back to the name — the same total, filesystem-independent order as
	// before, on the derived field.
	it("sorts by archivedAt descending, name ascending — not by the mtime the copies changed", async () => {
		const fixture = await makeFixture();
		const entries: Array<[string, Date]> = [
			// The copy case: this archive's stamp is the NEWEST moment but its
			// mtime is the OLDEST (copied first and left alone since).
			["auto-2026-03-01T00-00-00-000Z.vtbackup", new Date("2026-01-01T00:00:00.000Z")],
			// No stamp: archivedAt = mtime, the middle moment.
			["custom-collection.vtbackup", new Date("2026-01-20T00:00:00.000Z")],
			// The reverse case: newest mtime, oldest stamp.
			["auto-2026-01-15T00-00-00-000Z.vtbackup", new Date("2026-02-01T00:00:00.000Z")],
			// An equal stamp, from an mtime that happens to land on the same
			// moment — the tie must fall back to the name.
			["b-echo.vtbackup", new Date("2026-03-01T00:00:00.000Z")],
		];
		for (const [name, mtime] of entries) {
			const path = join(fixture.backupsDir, name);
			await writeFile(path, `archive ${name}`, "utf-8");
			await utimes(path, mtime, mtime);
		}

		const listed = await listRestorableArchives(fixture.dataDir);

		// archivedAt order: 03-01 (stamped) ≥ 03-01 (mtime echo) > 01-20 > 01-15;
		// the 03-01 tie breaks by name ("auto-…" < "b-echo"). The mtime order
		// (02-01, 01-20, 01-01×2) would answer a different list entirely.
		expect(listed.map((entry) => entry.name)).toEqual([
			"auto-2026-03-01T00-00-00-000Z.vtbackup",
			"b-echo.vtbackup",
			"custom-collection.vtbackup",
			"auto-2026-01-15T00-00-00-000Z.vtbackup",
		]);
	});
});

/**
 * SU-12/A3: the marker writer goes through the ONE atomic write
 * (`writeFileAtomic` — Bun.write to the `.tmp-` path, then the bounded-retry
 * rename). The defect it absorbs: on Windows `Bun.write` resolves before its
 * own handle is gone, and the hook saves this marker about seven times within
 * a few milliseconds — each save REPLACES the marker the previous save just
 * wrote, which fails with EPERM for under a millisecond usually (0.2% of
 * replaces under load, the longest 63 ms). An ordinary open read handle on
 * the marker blocks the replacing rename the same way, which is how the pin
 * holds the failure window open deterministically (Windows semantics; on
 * POSIX the hold is inert and the pin pins the bytes alone).
 */
describe("deleteRestorableArchive — the Data section's archive delete (BR-10)", () => {
	it("deletes a listed archive and leaves every sibling untouched", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, "auto-2026-12-01T00-00-00-000Z.vtbackup");
		await putBackupArchive(fixture, "auto-2026-12-02T00-00-00-000Z.vtbackup");
		const before = await readFile(join(fixture.backupsDir, "auto-2026-12-02T00-00-00-000Z.vtbackup"));

		await deleteRestorableArchive({ archiveName: "auto-2026-12-01T00-00-00-000Z.vtbackup", dataDir: fixture.dataDir });

		expect(await exists(join(fixture.backupsDir, "auto-2026-12-01T00-00-00-000Z.vtbackup"))).toBe(false);
		// The sibling archive is byte-identical, and the foreign classes survive.
		expect(await readFile(join(fixture.backupsDir, "auto-2026-12-02T00-00-00-000Z.vtbackup"))).toEqual(before);
		expect(await exists(join(fixture.backupsDir, "pre-existing.txt"))).toBe(true);
	});

	it("refuses a name that is not a plain .vtbackup file name before any path is built", async () => {
		const fixture = await makeFixture();
		for (const hostile of ["../escape.vtbackup", "nested/inner.vtbackup", ".tmp-auto-1.vtbackup", "backup.zip", "."]) {
			let refusal: DomainError | null = null;
			try {
				await deleteRestorableArchive({ archiveName: hostile, dataDir: fixture.dataDir });
			} catch (error) {
				refusal = error as DomainError;
			}
			expect(refusal?.details?.["reason"], hostile).toBe("invalid_archive_name");
		}
		// Nothing appeared under backups/ — the refusal answered before any path.
		const listed = await listRestorableArchives(fixture.dataDir);
		expect(listed).toHaveLength(0);
	});

	it("refuses an unknown name with the named NotFound — a vanished archive is never a silent no-op", async () => {
		const fixture = await makeFixture();
		let refusal: DomainError | null = null;
		try {
			await deleteRestorableArchive({ archiveName: "auto-2026-12-01T00-00-00-000Z.vtbackup", dataDir: fixture.dataDir });
		} catch (error) {
			refusal = error as DomainError;
		}
		expect(refusal?.kind).toBe("NotFound");
		expect(refusal?.details?.["reason"]).toBe("archive_not_found");
	});

	it("refuses a directory named like a backup — a directory is not an archive", async () => {
		const fixture = await makeFixture();
		await mkdir(join(fixture.backupsDir, "folder.vtbackup"), { recursive: true });
		await writeFile(join(fixture.backupsDir, "folder.vtbackup", "inside.bin"), "x", "utf-8");

		let refusal: DomainError | null = null;
		try {
			await deleteRestorableArchive({ archiveName: "folder.vtbackup", dataDir: fixture.dataDir });
		} catch (error) {
			refusal = error as DomainError;
		}
		expect(refusal?.details?.["reason"]).toBe("archive_not_found");
		// The directory and its content survive.
		expect(await exists(join(fixture.backupsDir, "folder.vtbackup", "inside.bin"))).toBe(true);
	});

	// RV-4: what a LIVE pending-restore marker names is never deletable — the
	// marker's restore point (the swap's rollback fallback) and its source
	// archive (the archive this pending restore was staged from, which the
	// user can re-stage when the swap fails) are the pending restore's own
	// material. The refusal is the named Conflict with the stable
	// `protected_by_pending_restore` reason.
	it("refuses an archive a live marker names (its source archive or its restore point) with the named Conflict", async () => {
		const fixture = await makeFixture();
		const sourceName = "auto-2026-12-01T00-00-00-000Z.vtbackup";
		const restorePointName = "pre-restore-2026-12-02T10-00-00-000Z.vtbackup";
		await putBackupArchive(fixture, sourceName);
		await writeFile(join(fixture.backupsDir, restorePointName), "restore point bytes", "utf-8");
		const sibling = "auto-2026-12-05T00-00-00-000Z.vtbackup";
		await putBackupArchive(fixture, sibling);
		await writeRawMarker(fixture.dataDir, {
			extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
			restorePoint: restorePointName,
			sourceArchive: sourceName,
		});

		for (const protectedName of [sourceName, restorePointName]) {
			let refusal: DomainError | null = null;
			try {
				await deleteRestorableArchive({ archiveName: protectedName, dataDir: fixture.dataDir });
			} catch (error) {
				refusal = error as DomainError;
			}
			expect(refusal?.kind, protectedName).toBe("Conflict");
			expect(refusal?.details?.["reason"], protectedName).toBe("protected_by_pending_restore");
			// The protected file survives.
			expect(await exists(join(fixture.backupsDir, protectedName))).toBe(true);
		}

		// An archive the marker does not name deletes as today.
		await deleteRestorableArchive({ archiveName: sibling, dataDir: fixture.dataDir });
		expect(await exists(join(fixture.backupsDir, sibling))).toBe(false);
	});

	// RV-3's rule, at the delete: a live marker the reader cannot parse
	// suspends the protection decision the conservative way — every archive
	// is refused, because the need is unknown, never proven absent.
	it("a live marker the reader cannot parse refuses every delete — the need is unknown, never proven absent", async () => {
		const fixture = await makeFixture();
		const name = "auto-2026-12-01T00-00-00-000Z.vtbackup";
		await putBackupArchive(fixture, name);
		await writeFile(pendingRestoreMarkerPath(fixture.dataDir), "{ this is not json", "utf-8");

		let refusal: DomainError | null = null;
		try {
			await deleteRestorableArchive({ archiveName: name, dataDir: fixture.dataDir });
		} catch (error) {
			refusal = error as DomainError;
		}
		expect(refusal?.kind).toBe("Conflict");
		expect(refusal?.details?.["reason"]).toBe("protected_by_pending_restore");
		expect(await exists(join(fixture.backupsDir, name))).toBe(true);
	});

	it("a resolved marker (a finished-outcome record) protects nothing — the delete proceeds", async () => {
		const fixture = await makeFixture();
		const name = "auto-2026-12-01T00-00-00-000Z.vtbackup";
		await putBackupArchive(fixture, name);
		await writeRawMarker(fixture.dataDir, {
			extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
			restorePoint: "pre-restore-2026-12-02T10-00-00-000Z.vtbackup",
			sourceArchive: name,
			swapCompleted: true,
		});

		await deleteRestorableArchive({ archiveName: name, dataDir: fixture.dataDir });
		expect(await exists(join(fixture.backupsDir, name))).toBe(false);
	});
});

describe("writeMarker — the one atomic marker write (SU-12/A3)", () => {
	it("replaces a marker held open by a read handle shortly after the call — the new marker is on disk", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-restore-stage-"));
		const dataDir = join(root, "data");
		const backupsDir = join(dataDir, "backups");
		await mkdir(backupsDir, { recursive: true });
		const marker: PendingRestoreMarker = {
			markerVersion: 1,
			mode: "replace",
			uploadId: "upload-su12a3",
			extractionDir: "backups/staging/upload-su12a3/extracted",
			rootPrefix: "",
			restorePoint: null,
			origin: "recovery",
			nonce: "nonce-su12a3",
			stagedAt: "2026-12-04T12:00:00.000Z",
		};
		const markerPath = pendingRestoreMarkerPath(dataDir);
		await writeFile(markerPath, "the marker a previous save left", "utf-8");

		const handle = openSync(markerPath, "r");
		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			closeSync(handle);
		};
		try {
			setTimeout(release, 5); // gone before the retry's second attempt (30 ms)
			await writeMarker(dataDir, backupsDir, marker);
			// The NEW bytes are on disk — the save did not silently fail.
			expect(await readFile(markerPath, "utf-8")).toBe(`${JSON.stringify(marker, null, 2)}\n`);
		} finally {
			release();
		}
	});
});

// ── OF-13: the preparation's progress record ─────────────────────────────────
//
// The stagers DECLARE the ordered steps their operation and mode runs and
// report their steps into the restore-progress record; the progress routes
// answer the snapshot to every waiting surface. These tests sample the
// record at the volume probe's room asks — the ONE seam every heavy copy
// asks through, whose calls sit exactly at the step boundaries the
// preparation reports — so the trail is deterministic without parking: each
// entry is the snapshot as the staging crossed that boundary. The record
// always ends clear: the stager's finally runs on every settled path.

/** A statFree seam that records the progress snapshot at every room ask
 *  (and always answers "plenty"), for the trail assertions below. */
function stepTrail(): { statFree: (path: string) => Promise<number>; trail: RestoreProgressSnapshot[] } {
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

/** The list a replace staging declares: the validation's three steps (a
 *  replace validates without the merge analysis), then the restore point,
 *  its retention, the marker. */
const REPLACE_DECLARED_STEPS: RestoreProgressStep[] = ["extract", "checks", "database", "restore-point", "retention", "marker"];

describe("the preparation's progress record (OF-13)", () => {
	it("a replace staging declares its own list and reports the validation's steps, then the restore point — and ends clear", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const { statFree, trail } = stepTrail();

		await runStage(fixture, uploadId, { statFree });

		// The room asks sit at: the incoming validation's extraction, its DB
		// inspection copy, and the restore-point read-back's own two. The
		// checks step (shape, exclusions, checksums) makes no room ask, and
		// the read-back's reports are NOT heard (the phase is already
		// staging), so its asks record the restore-point step.
		expect(trail.map(runningStepOf)).toEqual(["extract", "database", "restore-point", "restore-point"]);
		// The list is the server's: exactly the steps this replace staging
		// runs, in its declared order, no other step on it.
		expect(trail[0]!.steps.map((entry) => entry.step)).toEqual(REPLACE_DECLARED_STEPS);
		// The first ask — the validating phase's facts, the operation and
		// mode named, exactly the first step running, the server-clock time
		// riding.
		expect(trail[0]).toMatchObject({ active: true, staged: false, operation: "upload", mode: "replace", phase: "validating" });
		expect(trail[0]?.steps.map((entry) => entry.state)).toEqual(["running", "waiting", "waiting", "waiting", "waiting", "waiting"]);
		expect(runningRepeatedOf(trail[0]!)).toBe(false);
		expect(typeof trail[0]?.elapsedMs).toBe("number");
		expect(trail[0]!.elapsedMs!).toBeGreaterThanOrEqual(0);
		// The first read-back ask — the staging phase's step (its report
		// happened before the incoming validation's inspection ask recorded
		// "database"). The validation's steps are done, the restore point
		// runs, retention and marker wait.
		expect(trail[2]).toMatchObject({ active: true, staged: false, operation: "upload", mode: "replace", phase: "staging" });
		expect(trail[2]?.steps.map((entry) => entry.state)).toEqual(["done", "done", "done", "running", "waiting", "waiting"]);
		expect(runningRepeatedOf(trail[2]!)).toBe(false);
		// The staging settled: the record is cleared, and the completed
		// staging's hold answers the STAGED snapshot — the preparation is
		// complete, the process is inside its exit grace for the swap. (The
		// afterEach resets the hold; the lift is the hold module's own test.)
		expect(readRestoreProgressSnapshot()).toEqual({
			active: false,
			staged: true,
			operation: null,
			mode: null,
			phase: null,
			elapsedMs: null,
			steps: [],
		});
	});

	it("a retaken copy reports the restore-point step a second time — the repeated fact on the running entry", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const { statFree, trail } = stepTrail();
		// A REAL write after the first stamp reading — the retake follows.
		const { seam } = writeAfterReading(fixture, "written during the progress-trail staging", [1]);

		await runStage(fixture, uploadId, { statFree, readLiveDbStamp: seam });

		// The retake's own write and its read-back's asks record the
		// restore-point step with the repeated fact; the first pass's asks
		// recorded it without.
		const firstPass = trail.filter((snapshot) => runningStepOf(snapshot) === "restore-point" && !runningRepeatedOf(snapshot));
		const retaken = trail.filter((snapshot) => runningStepOf(snapshot) === "restore-point" && runningRepeatedOf(snapshot));
		expect(firstPass.length).toBeGreaterThan(0);
		expect(retaken.length).toBeGreaterThan(0);
		expect(retaken[0]?.operation).toBe("upload");
	});

	it("the extraction's share is the loop's own count on a fixture where it is known", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		// The share samples: the record at the moment each file entry landed,
		// observed by wrapping the validator's own share observer at the real
		// extraction boundary (the seam calls back per entry, then the loop's
		// observer reports into the record).
		const samples: RestoreProgressSnapshot[] = [];
		await runStage(fixture, uploadId, {
			extract: async (archivePath, destDir, onShare) => {
				await extractArchive(archivePath, destDir, (done, total) => {
					onShare?.(done, total);
					samples.push(readRestoreProgressSnapshot());
				});
			},
		});

		// A gigabyte of entries is not needed for the shape: every sample is
		// the validating phase's extract step, its share is the loop's own
		// done/total pair, and the totals are one constant — the archive's
		// file-entry count the loop itself counted.
		expect(samples.length).toBeGreaterThan(0);
		const total = samples[0]?.steps.find((entry) => entry.state === "running")?.share?.total ?? 0;
		expect(total).toBeGreaterThan(0);
		expect(samples.map((sample) => sample.steps.find((entry) => entry.state === "running")?.share?.total)).toEqual(samples.map(() => total));
		expect(samples.map((sample) => sample.steps.find((entry) => entry.state === "running")?.share?.done)).toEqual(
			Array.from({ length: samples.length }, (_, index) => index + 1),
		);
		// Every sample is the validating phase's extract step.
		for (const sample of samples) {
			expect(sample).toMatchObject({ active: true, staged: false, operation: "upload", mode: "replace", phase: "validating" });
			expect(runningStepOf(sample)).toBe("extract");
		}
		// The last sample's done reached the total — the loop counted to its
		// own end.
		expect(samples.at(-1)?.steps.find((entry) => entry.state === "running")?.share).toEqual({ done: total, total });
	});

	it("a throwing share reporter changes neither the staging's outcome nor its files", async () => {
		const fixture = await makeFixture();
		const uploadId = await stageIncomingBackup(fixture);
		const hashesBefore = await fixture.liveFileHashes();
		// The REAL extractor with a THROWING observer — the loop's guard is
		// what this pin exercises: the record stays observational, so a
		// reporter that throws never reaches the stager's outcome.
		let throws = 0;
		const staged = await runStage(fixture, uploadId, {
			extract: (archivePath, destDir) =>
				extractArchive(archivePath, destDir, () => {
					throws += 1;
					throw new Error("the reporter throws");
				}),
		});
		expect(staged.restartRequired).toBe(true);
		expect(throws).toBeGreaterThan(0);
		// The live install is untouched, the marker is on disk naming a
		// verified restore point, and the completed staging answers the
		// staged snapshot — the same outcome a quiet reporter leaves.
		expect(await fixture.liveFileHashes()).toEqual(hashesBefore);
		const marker = await readMarker(fixture);
		expect(marker.mode).toBe("replace");
		expect(marker.restorePoint).toMatch(RESTORE_POINT_NAME_PATTERN);
		expect(marker.libraryChangedAfterCopy).toBeUndefined();
		expect(readRestoreProgressSnapshot()).toMatchObject({ active: false, staged: true });
	});

	it("the healthy listed restore names the archive-list operation over its own steps", async () => {
		const fixture = await makeFixture();
		const archiveName = "auto-2026-12-01T00-00-00-000Z.vtbackup";
		await putBackupArchive(fixture, archiveName);
		const { statFree, trail } = stepTrail();

		await runHealthyStage(fixture, archiveName, { statFree });

		expect(trail.map(runningStepOf)).toEqual(["extract", "database", "restore-point", "restore-point"]);
		// The same list a replace staging declares (the healthy listed
		// staging IS an uploaded replace, from the archives list).
		expect(trail[0]!.steps.map((entry) => entry.step)).toEqual(REPLACE_DECLARED_STEPS);
		expect(trail[0]).toMatchObject({ active: true, operation: "archive-list", mode: "replace", phase: "validating" });
		expect(runningStepOf(trail[0]!)).toBe("extract");
		expect(trail[2]).toMatchObject({ phase: "staging" });
		expect(runningStepOf(trail[2]!)).toBe("restore-point");
		expect(runningRepeatedOf(trail[2]!)).toBe(false);
		expect(readRestoreProgressSnapshot()).toMatchObject({ active: false, staged: true });
	});

	it("the recovery staging names the recovery operation; its list is the marker alone after the validation", async () => {
		const fixture = await makeFixture();
		const archiveName = "auto-2026-12-02T00-00-00-000Z.vtbackup";
		await putBackupArchive(fixture, archiveName);
		const { statFree, trail } = stepTrail();

		await runRecoveryStage(fixture, archiveName, { statFree });

		// No restore point is written (it cannot be — the recovery contract),
		// so the asks are the incoming validation's two, both validating (the
		// second at the database step — the checks step makes no room ask).
		expect(trail.map(runningStepOf)).toEqual(["extract", "database"]);
		// The recovery staging's own list: the validation's three steps, then
		// the marker — no restore point and no retention anywhere on it.
		expect(trail[0]?.steps.map((entry) => entry.step)).toEqual(["extract", "checks", "database", "marker"]);
		expect(trail[0]).toMatchObject({ active: true, operation: "recovery", mode: "replace", phase: "validating" });
		expect(runningStepOf(trail[0]!)).toBe("extract");
		expect(readRestoreProgressSnapshot()).toMatchObject({ active: false, staged: true });
	});
});
