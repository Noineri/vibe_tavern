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
import { describe, it, expect } from "bun:test";
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { zipSync } from "fflate";
import { createStoreContainer, characters, chats, chatBranches, messages, type StoreContainer } from "@vibe-tavern/db";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot, stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { validateStagedBackup, walkFiles, type RunningMigrationJournal, type ValidatedBackup } from "../src/domain/backup/backup-validator.js";
import {
	listRestorableArchives,
	pendingRestoreMarkerPath,
	stageRecoveryRestore,
	stageReplaceRestore,
	RESTORE_POINT_KEEP_COUNT,
	type PendingRestoreMarker,
	type StageRecoveryRestoreInput,
	type StageReplaceRestoreInput,
	type StagedRecoveryRestore,
	type StagedReplaceRestore,
} from "../src/domain/backup/restore-service.js";
import { DomainError } from "../src/shared/errors.js";

const VT_VERSION = "1.5.2-test";
const API_KEY = "sk-vt-restore-stage-KEY-do-not-lose";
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
 *  test inject its own clock or journal reader for a failure-side pin. */
async function runStage(
	fixture: RestoreStageFixture,
	uploadId: string,
	overrides: Partial<Pick<StageReplaceRestoreInput, "now" | "readRunningMigrationJournal">> = {},
): Promise<StagedReplaceRestore> {
	return stageReplaceRestore({
		uploadId,
		dataDir: fixture.dataDir,
		dbPath: fixture.dbPath,
		mode: "replace",
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: overrides.readRunningMigrationJournal ?? fixture.readRunningMigrationJournal,
		now: overrides.now,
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
 *  overrides let a test inject its own clock, journal reader or link seam. */
async function runRecoveryStage(
	fixture: RestoreStageFixture,
	archiveName: string,
	overrides: Partial<Pick<StageRecoveryRestoreInput, "now" | "readRunningMigrationJournal" | "link">> = {},
): Promise<StagedRecoveryRestore> {
	return stageRecoveryRestore({
		archiveName,
		dataDir: fixture.dataDir,
		readRunningMigrationJournal: overrides.readRunningMigrationJournal ?? fixture.readRunningMigrationJournal,
		now: overrides.now,
		link: overrides.link,
		log: () => {},
	});
}

/** The number of entries in backups/staging/ — 0 when the tree does not
 *  exist yet (the fixture creates backups/ but not staging/). */
async function stagingChildCount(fixture: RestoreStageFixture): Promise<number> {
	if (!(await exists(fixture.stagingRoot))) return 0;
	return (await readdir(fixture.stagingRoot)).length;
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
		// the staged extraction under backups/staging/.
		const marker = await readMarker(fixture);
		expect(marker.origin).toBe("recovery");
		expect(marker.restorePoint).toBeNull();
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

	it("an unreadable CURRENT database refuses with running_journal_unreadable — never schema_newer", async () => {
		const fixture = await makeFixture();
		await putBackupArchive(fixture, ARCHIVE_NAME);
		const readers = [
			// The read itself throws.
			async (): Promise<RunningMigrationJournal> => {
				throw new Error("the database file is damaged");
			},
			// No readable migration journal while the comparison needs one.
			async (): Promise<RunningMigrationJournal> => ({ lastCreatedAt: null, appliedMigrationCount: 0 }),
		];
		for (const readRunningMigrationJournal of readers) {
			let refusal: unknown = null;
			try {
				await runRecoveryStage(fixture, ARCHIVE_NAME, { readRunningMigrationJournal });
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
	});
});

describe("listRestorableArchives — the recovery screen's list (SU-11/B)", () => {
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
});
