/**
 * BR-6/B_swap tests — the pending-restore start-up hook (`applyPendingRestore`)
 * over roots the test itself creates (mkdtemp `vt-pending-restore-` roots; no
 * manual rm — the store-cleanup preload and the test:file wrapper's private
 * TEMP root own teardown).
 *
 * This is the stage that replaces user data, so every case runs against an
 * install the test built: two installs per scenario (a source whose backup
 * becomes the staged set, a target that swaps), FILE-backed template DBs,
 * and the REAL staging pipeline upstream (createVtBackup → the staged upload
 * layout → stageReplaceRestore) — the marker the hook consumes is the one
 * stage A writes, never a hand-fabricated shape except where a test
 * deliberately corrupts it.
 *
 * The fixture stores are closed (their own DB clients) before every hook
 * call: the
 * hook runs at boot before any connection exists, and on Windows an open
 * handle would block the very renames under test.
 *
 * The cases pin the wave text: success moves every staged item into place
 * byte-identical and every local file not in the archive aside (never
 * deleted) while excluded paths stay untouched; a mid-swap failure on a
 * later item rolls everything back and records the reason; a simulated crash
 * between items (and the two narrower crash windows the atomic journal
 * cannot cover) recovers to one whole state on the next call; a db-only
 * archive swaps the DB alone; no marker writes nothing; the round trip of
 * the row — backup → stage → swap into a second install → identical rows
 * and files — is the success case itself.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { unzipSync, zipSync } from "fflate";
import { createStoreContainer, characters, chats, chatBranches, messages, providerProfiles, type StoreContainer } from "@vibe-tavern/db";
import { extractArchive } from "../src/server/archive-extract.js";
import { SNAPSHOT_ARCHIVE_NAME, createVtBackup, scrubSnapshotCopy } from "../src/domain/backup/backup-service.js";
import { BACKUP_FORMAT_VERSION } from "../src/domain/backup/backup-manifest.js";
import { vacuumIntoWithRetry } from "../src/domain/update/update-db-snapshot.js";
import { runAutomaticBackup, writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { pendingRestoreMarkerPath, stageRecoveryRestore, stageReplaceRestore, writeMarker, type PendingRestoreMarker } from "../src/domain/backup/restore-service.js";
import { readLiveRestoreMarker } from "../src/domain/backup/pending-restore-marker-live.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { applyPendingRestore, buildCompletedMarker, pendingRestoreResultPath, type PendingRestoreOutcome, type PendingRestoreResult } from "../src/server/pending-restore.js";
import { findSwapBeganEvidence } from "../src/server/pending-restore-damaged-marker.js";
import { swapPendingRestoreBeforeStore } from "../src/server/startup-maintenance.js";
import { StartupRefusedError, type StartupProgressEvent } from "../src/server/startup-failure.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";

const VT_VERSION = "1.5.2-test";
/**
 * SU-12/A2 (Item 10): the slow cases — a real two-install swap runs whole
 * seconds — get an explicit generous timeout; SU-12/A3 (Item 3) extends it
 * to EVERY test of this file: under an eight-process load even the fast
 * cases crossed bun's 5s per-test default (the R5 sibling resume measured
 * 5065 ms). A loaded runner must not turn any of them red. No assertion
 * changes: the constant rides on every case.
 */
const SLOW_TEST_TIMEOUT_MS = 30_000;
const FIXED_NOW = new Date("2026-12-04T12:00:00.000Z");
const FIXED_STAMP = FIXED_NOW.toISOString().replace(/[:.]/g, "-");
/** A LATER clock for the re-run pins: a rewritten record would carry this stamp; a preserved record keeps the original run's. */
const LATER_NOW = new Date("2026-12-04T12:30:00.000Z");
const API_KEYS = { A: "sk-vt-pending-restore-KEY-A", B: "sk-vt-pending-restore-KEY-B" };

function sha(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function utf8(value: string): Uint8Array {
	return new TextEncoder().encode(value);
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const isFile = (path: string): Promise<boolean> =>
	stat(path).then((s) => s.isFile(), () => false);

/** The standard included file set every fixture install carries — same
 *  paths, per-tag content, so a swap's byte identity is observable. */
function fixtureFiles(tag: "A" | "B"): ReadonlyMap<string, Uint8Array> {
	return new Map([
		["characters/mira.json", utf8(JSON.stringify({ name: `Mira-${tag}` }))],
		["characters/deep/note.json", utf8(JSON.stringify({ note: `deep-${tag}` }))],
		["assets/avatar.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, tag.charCodeAt(0)])],
	]);
}

/** The sorted incoming set a staged archive of the standard fixture carries. */
const INCOMING_ITEMS = ["assets/avatar.png", "characters/deep/note.json", "characters/mira.json", SNAPSHOT_ARCHIVE_NAME];

interface InstallFixture {
	readonly dataRoot: string;
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
	readonly stores: StoreContainer;
	readonly readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;
	readonly files: ReadonlyMap<string, Uint8Array>;
	/** Excluded entries the swap must never touch, path → bytes. */
	readonly excludedFiles: ReadonlyMap<string, Uint8Array>;
	/** Included files ONLY this install has (moved aside as extras when the
	 *  incoming archive lacks them). */
	readonly extraFiles: ReadonlyMap<string, Uint8Array>;
}

async function makeInstall(
	tag: "A" | "B",
	extraFiles: ReadonlyMap<string, Uint8Array> = new Map(),
	options: { dbName?: string } = {},
): Promise<InstallFixture> {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-pending-restore-"));
	const dataDir = join(dataRoot, "data");
	const dbPath = join(dataDir, options.dbName ?? "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	// The realistic install carries a backups folder (the auto-backup and
	// staging flows create it); the no-marker case's "writes nothing" pin is
	// stronger against a populated one.
	await mkdir(join(dataDir, "backups"), { recursive: true });
	const stores = await createStoreContainer(dbPath, dataDir);
	// Rollback-journal mode for the fixture DBs: the template clone re-executes
	// WAL, and a WAL database's -wal/-shm names can linger for a long,
	// load-dependent window after close on Windows (delete-pending), which
	// made the hook's renames race an OS clock. The swap is file-level and
	// journal-agnostic — the hook runs before any connection exists, the
	// incoming snapshot is journal-DELETE, and the snapshots everywhere in
	// this repo are DELETE-mode for exactly this single-file reason — so the
	// fixture runs DELETE too and NO WAL sidecar can exist at hook time. The
	// hook's sidecar-travel logic stays covered by its own branches (no
	// sidecars → nothing to move).
	stores.db.$client.exec("PRAGMA journal_mode = DELETE");

	await stores.providers.create({
		name: `Provider-${tag}`,
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: API_KEYS[tag],
	});
	const now = new Date().toISOString();
	stores.db.insert(characters).values({
		id: `char-${tag}`.toLowerCase(),
		name: `Character-${tag}`,
		description: "",
		alternateGreetingsJson: "[]",
		extensionsJson: "{}",
		tagsJson: "[]",
		status: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chats).values({
		id: `chat-${tag}`.toLowerCase(),
		characterId: `char-${tag}`.toLowerCase(),
		personaId: null,
		activeBranchId: `branch-${tag}`.toLowerCase(),
		promptPresetId: null,
		title: `chat of ${tag}`,
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chatBranches).values({
		id: `branch-${tag}`.toLowerCase(),
		chatId: `chat-${tag}`.toLowerCase(),
		parentBranchId: null,
		label: `branch-${tag}`.toLowerCase(),
		createdAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: `msg-${tag}`.toLowerCase(),
		chatId: `chat-${tag}`.toLowerCase(),
		branchId: `branch-${tag}`.toLowerCase(),
		role: "assistant",
		authorType: "character",
		position: 0,
		content: `greeting from ${tag}`,
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();

	const files = fixtureFiles(tag);
	for (const [relativePath, bytes] of [...files, ...extraFiles]) {
		const absolutePath = join(dataDir, ...relativePath.split("/"));
		await mkdir(join(absolutePath, ".."), { recursive: true });
		await writeFile(absolutePath, bytes);
	}
	const excludedFiles: ReadonlyMap<string, Uint8Array> = new Map([
		["local-provider-auth/vault.json", utf8(`vault of ${tag}`)],
		["mobile-access.json", utf8(`{"token":"${tag}"}`)],
		["logs/send-debug.log", utf8(`log of ${tag}`)],
	]);
	for (const [relativePath, bytes] of excludedFiles) {
		const absolutePath = join(dataDir, ...relativePath.split("/"));
		await mkdir(join(absolutePath, ".."), { recursive: true });
		await writeFile(absolutePath, bytes);
	}

	// The journal facts the validator's seam needs, captured once after
	// seeding — and the store client CLOSED at fixture build: nothing in this
	// suite needs an open connection afterward, and closing here means NO
	// handle on the live DB file exists anywhere near the hook's renames (bun
	// releases a closed SQLite handle's file asynchronously and
	// load-dependently — a close immediately before the hook raced that
	// window, the full-suite failure this replaces). The running journal never
	// changes afterward in this suite.
	const journalRows = stores.db.$client
		.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid")
		.all() as { created_at: number }[];
	const journalLast = journalRows.at(-1);
	const journalFacts: RunningMigrationJournal = {
		lastCreatedAt: journalLast === undefined ? null : Number(journalLast.created_at),
		appliedMigrationCount: journalRows.length,
	};
	stores.db.$client.close();

	// The journal reader seam hands back the facts captured above (the store
	// client is already closed).
	const readRunningMigrationJournal = async (): Promise<RunningMigrationJournal> => journalFacts;

	return {
		dataRoot,
		dataDir,
		dbPath,
		backupsDir: join(dataDir, "backups"),
		stagingRoot: join(dataDir, "backups", "staging"),
		stores,
		readRunningMigrationJournal,
		files,
		excludedFiles,
		extraFiles,
	};
}

/** Row truth through a fresh handle — after the swap the fixture's own store
 *  handle is long closed (the boot contract: the hook runs before any
 *  connection exists). A plain open, not readonly: the moved-aside DB is a
 *  WAL-mode main file whose sidecars are gone, and a readonly open of a WAL
 *  database without its SHM fails (the validator's inspection-copy lesson);
 *  the backup tests' countRows precedent opens the same way. */
function readRows(dbFilePath: string): { apiKey: string | null; characterName: string | null; messageContent: string | null } {
	const db = new Database(dbFilePath);
	try {
		const key = db.query("SELECT api_key FROM provider_profiles LIMIT 1").get() as { api_key: string } | undefined;
		const character = db.query("SELECT name FROM characters LIMIT 1").get() as { name: string } | undefined;
		const message = db.query("SELECT content FROM messages LIMIT 1").get() as { content: string } | undefined;
		return {
			apiKey: key?.api_key ?? null,
			characterName: character?.name ?? null,
			messageContent: message?.content ?? null,
		};
	} finally {
		db.close();
	}
}

/** Stage one install's state into another install's staging tree through the
 *  REAL upstream pipeline (BR-3 create → BR-4 layout → stage A staging) and
 *  return the marker the hook will consume. The marker is a ROUTE-staged
 *  one, so its restore point is always a string — only a recovery marker's
 *  is null (SU-11/B). */
async function stageInstallInto(
	source: InstallFixture,
	target: InstallFixture,
): Promise<PendingRestoreMarker & { readonly restorePoint: string }> {
	const uploadId = randomUUID();
	await mkdir(join(target.stagingRoot, uploadId), { recursive: true });
	const created = await createVtBackup({
		dataDir: source.dataDir,
		dbPath: source.dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: true,
		tracesIncluded: true,
	});
	await writeArchiveToFile(created.archive, stagedUploadArchivePath(target.dataDir, uploadId));
	await stageReplaceRestore({
		uploadId,
		dataDir: target.dataDir,
		dbPath: target.dbPath,
		mode: "replace",
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: target.readRunningMigrationJournal,
		log: () => {},
	});
	return JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as PendingRestoreMarker & {
		readonly restorePoint: string;
	};
}

/** Stage one install's state as a RECOVERY restore into another install: the
 *  archive is placed directly in the target's backups/ (in recovery mode the
 *  upload API is not running — archives already in backups/ are all there
 *  is) and staged through `stageRecoveryRestore` — origin recovery,
 *  restorePoint null. Returns the marker the hook will consume. */
async function stageRecoveryInto(source: InstallFixture, target: InstallFixture, archiveName: string): Promise<PendingRestoreMarker> {
	const created = await createVtBackup({
		dataDir: source.dataDir,
		dbPath: source.dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: true,
		tracesIncluded: true,
	});
	await writeArchiveToFile(created.archive, join(target.backupsDir, archiveName));
	await stageRecoveryRestore({
		archiveName,
		dataDir: target.dataDir,
		readRunningMigrationJournal: target.readRunningMigrationJournal,
		// The fallback is never consulted here (the primary answers), so the
		// fixture's own journal facts stand in for it.
		readApplicationMigrationJournal: target.readRunningMigrationJournal,
		log: () => {},
	});
	return JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as PendingRestoreMarker;
}

function runHook(
	install: InstallFixture,
	overrides: {
		now?: () => Date;
		rename?: (from: string, to: string) => Promise<void>;
		writeMarker?: typeof writeMarker;
		log?: (message: string, error?: unknown) => void;
	} = {},
): Promise<PendingRestoreOutcome> {
	return applyPendingRestore({ dataDir: install.dataDir, dbPath: install.dbPath, log: overrides.log ?? (() => {}), ...overrides });
}

/** Assert-and-narrow an outcome so follow-up assertions read the written
 *  fields type-safely (the diagnostics/auto-backup union-payload idiom —
 *  the result's `status` is itself a union, so a plain discriminant check
 *  does not narrow the member's fields). */
function expectStatus<T extends PendingRestoreResult["status"]>(
	outcome: PendingRestoreOutcome,
	status: T,
): PendingRestoreResult & { status: T } {
	if (outcome.status === "no-marker") throw new Error(`expected outcome "${status}", got "no-marker"`);
	expect(outcome.status).toBe(status);
	if (outcome.status !== status) throw new Error(`expected outcome "${status}", got "${outcome.status}"`);
	return outcome as PendingRestoreResult & { status: T };
}

/**
 * Release every CLOSED-Database file handle before the hook renames the live
 * DB. Measured on the pinned Bun (Windows): `sqlite.close()` does NOT
 * synchronously release the database file's OS handle — it lingers until the
 * closed Database object is garbage-collected, so a hook run shortly after a
 * close races an arbitrary GC clock (EBUSY on `vibe-tavern.db` itself, the
 * full-suite failure this replaces — per-file runs passed on a small heap
 * where GC happened to run first). A synchronous full GC is the
 * deterministic release: no OS-clock race remains.
 */
function releaseClosedDbHandles(): void {
	Bun.gc(true);
}

/**
 * Terminal-state guard for the hook's renames: the fixture DBs run in
 * rollback-journal mode (see makeFixture), so NO WAL sidecars exist at hook
 * time and this returns immediately — it exists as the guard that would
 * surface any fixture regression back into OS-timing territory instead of
 * letting a locked rename fail confusingly mid-hook.
 */
async function waitForSidecarsGone(dbPath: string): Promise<void> {
	const sidecars = [`${dbPath}-wal`, `${dbPath}-shm`];
	for (let turn = 0; turn < 400; turn++) {
		const present = await Promise.all(sidecars.map((path) => stat(path).then(() => true, () => false)));
		if (!present.some(Boolean)) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error(`WAL sidecars never released after the fixture stores closed: ${sidecars.join(", ")}`);
}

async function readResult(install: InstallFixture): Promise<PendingRestoreResult> {
	return JSON.parse(await readFile(pendingRestoreResultPath(install.dataDir), "utf-8")) as PendingRestoreResult;
}

/** The set-aside marker file's name for this install — the damaged-marker
 *  rule creates exactly one (RV-3b). */
async function setAsideMarkerName(install: InstallFixture): Promise<string> {
	const names = (await readdir(install.backupsDir)).filter((name) => name.startsWith("pending-restore.json.set-aside-")).sort();
	expect(names).toHaveLength(1);
	return names[0];
}

/** A replaced folder with the moved-aside database inside it — the shape
 *  every real swap's folder carries from its first move (the disk-truth
 *  scan's swap-material input). */
async function makeReplacedFolder(install: InstallFixture, stamp: string): Promise<string> {
	const name = `replaced-${stamp}`;
	await mkdir(join(install.backupsDir, name), { recursive: true });
	await writeFile(join(install.backupsDir, name, SNAPSHOT_ARCHIVE_NAME), utf8("the old install's database bytes"));
	return name;
}

/** A minimal recorded APPLIED outcome naming `movedAsideDir` — exactly the
 *  shape `readPendingRestoreResult` parses (the field-by-field read takes
 *  the present fields and nulls the absent ones). */
async function writeAppliedResult(install: InstallFixture, movedAsideDir: string): Promise<void> {
	const result: PendingRestoreResult = {
		resultVersion: 1,
		status: "applied",
		mode: "replace",
		nonce: "prior-restore-nonce",
		restorePoint: "pre-restore-2026-12-01T00-00-00-000Z.vtbackup",
		reason: null,
		detail: null,
		movedAsideDir,
		appliedCount: 4,
		finishedAt: "2026-12-01T06:00:00.000Z",
	};
	await writeFile(pendingRestoreResultPath(install.dataDir), `${JSON.stringify(result, null, 2)}\n`, "utf-8");
}

/** The boot's own gate (swapPendingRestoreBeforeStore) over the REAL hook and
 *  the REAL liveness reader: it resolves when the install is resolved (the
 *  boot proceeds to the store open) and rejects with the typed refusal when
 *  the disk still holds a live marker — the recovery screen. Console
 *  captured and restored (the wiring test's idiom, R9). */
async function runBootWrapper(install: InstallFixture): Promise<{ readonly error: unknown; readonly events: StartupProgressEvent[] }> {
	const events: StartupProgressEvent[] = [];
	const originalLog = console.log;
	const originalError = console.error;
	console.log = () => {};
	console.error = () => {};
	try {
		const error = await swapPendingRestoreBeforeStore({
			dataDir: install.dataDir,
			dbPath: install.dbPath,
			applyPendingRestore: (input) => applyPendingRestore(input),
			readLiveRestoreMarker,
			reportProgress: (event) => events.push(event),
		}).then(
			() => null,
			(caught: unknown) => caught,
		);
		return { error, events };
	} finally {
		console.log = originalLog;
		console.error = originalError;
	}
}

/** Byte-hash a fixture's files at their data-dir locations (explicit paths —
 *  no walker; the fixture owns the list). */
async function fileHashes(install: InstallFixture, paths: Iterable<string>): Promise<Map<string, string>> {
	const hashes = new Map<string, string>();
	for (const relativePath of paths) {
		const bytes = new Uint8Array(await readFile(join(install.dataDir, ...relativePath.split("/"))));
		hashes.set(relativePath, sha(bytes));
	}
	return hashes;
}

/** Assert every file of `expected` exists at `install` with those bytes. */
async function assertFilesAt(install: InstallFixture, expected: ReadonlyMap<string, Uint8Array>): Promise<void> {
	for (const [relativePath, bytes] of expected) {
		const actual = new Uint8Array(await readFile(join(install.dataDir, ...relativePath.split("/"))));
		expect(Buffer.from(actual).equals(Buffer.from(bytes))).toBe(true);
	}
}


// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin, so every test starts
// from idle and the file ends clean.
beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("applyPendingRestore — the start-up swap (BR-6/B)", () => {
	it("round-trip success: backup → stage → swap into a second install — identical rows and files, extras aside, excluded untouched", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		const marker = await stageInstallInto(source, target);
		expect(marker.kind).toBe("full");

		// The staged set is the incoming truth — hash it before the hook.
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const incomingHashes = await fileHashes({ ...target, dataDir: extractionDir } as InstallFixture, INCOMING_ITEMS);
		const excludedBefore = await fileHashes(target, [...target.excludedFiles.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "applied");

		// Every incoming item is byte-identical to the staged set.
		const afterHashes = await fileHashes(target, INCOMING_ITEMS);
		expect([...afterHashes.entries()].sort()).toEqual([...incomingHashes.entries()].sort());
		// The rows are the source install's rows.
		const rows = readRows(target.dbPath);
		expect(rows.apiKey).toBe(API_KEYS.A);
		expect(rows.characterName).toBe("Character-A");
		expect(rows.messageContent).toBe("greeting from A");

		// The local files not in the archive were moved ASIDE — never deleted —
		// and the old install sits complete in the replaced folder.
		const asideDirName = outcome.movedAsideDir;
		if (asideDirName === null) throw new Error("applied outcome carries no replaced folder");
		const asideDir = join(target.backupsDir, asideDirName);
		expect(await isFile(join(asideDir, "characters", "b-only.json"))).toBe(true);
		expect(await exists(join(target.dataDir, "characters", "b-only.json"))).toBe(false);
		const oldRows = readRows(join(asideDir, SNAPSHOT_ARCHIVE_NAME));
		expect(oldRows.apiKey).toBe(API_KEYS.B);
		for (const [relativePath, bytes] of target.files) {
			const asideBytes = new Uint8Array(await readFile(join(asideDir, ...relativePath.split("/"))));
			expect(Buffer.from(asideBytes).equals(Buffer.from(bytes))).toBe(true);
		}

		// Excluded paths were never touched; the restore point stayed.
		expect(await fileHashes(target, [...target.excludedFiles.keys()])).toEqual(excludedBefore);
		expect(await isFile(join(target.backupsDir, marker.restorePoint))).toBe(true);

		// Success cleanup: marker gone, staged extraction gone, result says ok.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(await exists(extractionDir)).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("applied");
		expect(result.mode).toBe("replace");
		expect(result.nonce).toBe(marker.nonce);
		expect(result.restorePoint).toBe(marker.restorePoint);
		expect(result.reason).toBeNull();
		expect(result.movedAsideDir).toBe(outcome.movedAsideDir);
		expect(result.appliedCount).toBe(INCOMING_ITEMS.length);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a failure mid-swap on a later item rolls everything back and records the reason", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		const marker = await stageInstallInto(source, target);
		const restorePointPath = join(target.backupsDir, marker.restorePoint);
		const restorePointBefore = sha(new Uint8Array(await readFile(restorePointPath)));
		const filesBefore = await fileHashes(target, [...target.files.keys(), ...target.extraFiles.keys()]);
		const excludedBefore = await fileHashes(target, [...target.excludedFiles.keys()]);
		const asideDirName = `replaced-${FIXED_STAMP}`;
		const asideOfSecondItem = join(target.backupsDir, asideDirName, "characters", "deep", "note.json");

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					if (to === asideOfSecondItem) throw new Error("injected rename failure on a later item");
					// A REAL rename for every other destination: the byte moves
					// under this test are the hook's actual renames, so the
					// rollback's renames are exercised against real moved bytes.
					await rename(from, to);
				},
			}),
			"rolled-back",
		);
		// The outcome's `reason` is the stable code; the injected message is
		// the detail the status route surfaces.
		expect(outcome.reason).toBe("swap_failed");
		expect(outcome.detail).toContain("injected rename failure");

		// The old install is whole again: every included file back with its own
		// bytes (the extras the walk never reached included), rows are B's.
		expect(await fileHashes(target, [...target.files.keys(), ...target.extraFiles.keys()])).toEqual(filesBefore);
		expect(await fileHashes(target, [...target.excludedFiles.keys()])).toEqual(excludedBefore);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.B);
		// The restore point is intact — the rollback source the contract names.
		expect(sha(new Uint8Array(await readFile(restorePointPath)))).toBe(restorePointBefore);
		// Nothing of the failed attempt lingers: marker, staged extraction and
		// the emptied replaced folder are gone; the result records the failure.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(await exists(join(target.dataDir, ...marker.extractionDir.split("/")))).toBe(false);
		expect(await exists(join(target.backupsDir, asideDirName))).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
		expect(result.detail).toContain("injected rename failure");
		expect(result.restorePoint).toBe(marker.restorePoint);
	}, SLOW_TEST_TIMEOUT_MS);

	it("refuses a marker whose staged entry climbs out of the data dir (BR-6b/B)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const canaryPath = join(target.dataRoot, "outside.json");
		await writeFile(canaryPath, '{"canary":"outside-install"}', "utf-8");
		// A crafted marker: the persisted staged set names a traversal entry.
		// The gate must refuse it before the first move. Swap material stands
		// unexplained on the disk (RV-3b): the marker stays — the refusal
		// boundary below is the begun-swap one.
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: [SNAPSHOT_ARCHIVE_NAME, "../outside.json"],
		});
		await makeReplacedFolder(target, FIXED_STAMP);
		const replacedBefore = (await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-")).sort();

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("unsafe_marker_path");
		expect(outcome.detail).toContain("../outside.json");
		// Refused BEFORE any move: the canary outside the data dir is untouched,
		// the staged extraction still waits, and the marker stays — a marker
		// beside unexplained swap material is never set aside (RV-3b). The
		// refusal itself creates nothing: no replaced folder appeared (the
		// recorded result file is its only write).
		expect(await readFile(canaryPath, "utf-8")).toBe('{"canary":"outside-install"}');
		expect(await exists(join(target.dataDir, ...marker.extractionDir.split("/")))).toBe(true);
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-")).sort()).toEqual(replacedBefore);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("refuses a marker whose journal path climbs out of the data dir (BR-6b/B)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const canaryPath = join(target.dataRoot, "outside-journal-canary.json");
		await writeFile(canaryPath, '{"canary":"journal-probe"}', "utf-8");
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			journal: [{ path: "../outside.json", kind: "swapped" }],
		});
		// Swap material stands unexplained on the disk (RV-3b): the refusal
		// below is the begun-swap boundary — the marker is never set aside.
		await makeReplacedFolder(target, FIXED_STAMP);
		const replacedBefore = (await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-")).sort();

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("unsafe_marker_path");
		expect(outcome.detail).toContain("../outside.json");
		// The refusal itself creates nothing: no replaced folder appeared.
		expect(await readFile(canaryPath, "utf-8")).toBe('{"canary":"journal-probe"}');
		expect(await exists(join(target.dataDir, ...marker.extractionDir.split("/")))).toBe(true);
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-")).sort()).toEqual(replacedBefore);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("refuses a marker whose replacedDir climbs out of backups/ (BR-6b/B)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const canaryPath = join(target.dataRoot, "outside-dir-canary.json");
		await writeFile(canaryPath, '{"canary":"replaced-dir-probe"}', "utf-8");
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			replacedDir: "replaced-../../outside-escape",
		});
		// Swap material stands unexplained on the disk (RV-3b): the refusal
		// below is the begun-swap boundary — the marker is never set aside.
		await makeReplacedFolder(target, FIXED_STAMP);
		const replacedBefore = (await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-")).sort();

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("unsafe_marker_path");
		expect(outcome.detail).toContain("replaced-../../outside-escape");
		// The escape directory was never created — neither outside backups/ nor
		// the traversal-shell folder inside it — and the canary outside the
		// data dir is untouched; the refusal itself creates nothing (no
		// replaced folder appeared).
		expect(await exists(join(target.dataDir, "outside-escape"))).toBe(false);
		expect(await readFile(canaryPath, "utf-8")).toBe('{"canary":"replaced-dir-probe"}');
		expect(await exists(join(target.dataDir, ...marker.extractionDir.split("/")))).toBe(true);
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-")).sort()).toEqual(replacedBefore);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	// RV-4: the marker's `sourceArchive` is a file name the delete's
	// protection joins into a backups/ path, so a crafted one refuses before
	// any move, under the same unsafe_marker_path policy, exactly as a
	// crafted restorePoint or replacedDir does.
	it("refuses a marker whose sourceArchive is not a plain backups/ archive name (RV-4)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const canaryPath = join(target.dataRoot, "outside-source-canary.json");
		await writeFile(canaryPath, '{"canary":"source-archive-probe"}', "utf-8");
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			sourceArchive: "../../escape.vtbackup",
		});
		// Swap material stands unexplained on the disk (RV-3b): the refusal
		// below is the begun-swap boundary — the marker is never set aside.
		await makeReplacedFolder(target, FIXED_STAMP);
		const replacedBefore = (await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-")).sort();

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("unsafe_marker_path");
		expect(outcome.detail).toContain("../../escape.vtbackup");
		// Refused BEFORE any move: the canary untouched, the staged extraction
		// still waits, the marker stays beside the unexplained material, and
		// the refusal itself creates nothing (no replaced folder appeared).
		expect(await readFile(canaryPath, "utf-8")).toBe('{"canary":"source-archive-probe"}');
		expect(await exists(join(target.dataDir, ...marker.extractionDir.split("/")))).toBe(true);
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-")).sort()).toEqual(replacedBefore);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a failed rename-BACK recovers the item from the restore point and rolls back clean (BR-6b/B)", async () => {
		const source = await makeInstall("A", new Map([["summaries/late.json", utf8('{"late":"source"}')]]));
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const filesBefore = await fileHashes(target, [...target.files.keys()]);
		// Between staging and the boot swap the app legitimately rewrote this
		// file — its current bytes, its moved-aside copy and the restore
		// point's copy are now three different byte sets, so the recovery
		// SOURCE is observable in what lands back at the target.
		const mutated = utf8(JSON.stringify({ name: "Mutated-between-staging-and-boot" }));
		const miraTargetAbs = join(target.dataDir, "characters", "mira.json");
		const miraStagedAbs = join(target.dataDir, ...marker.extractionDir.split("/"), "characters", "mira.json");
		const lateTargetAbs = join(target.dataDir, "summaries", "late.json");
		await writeFile(miraTargetAbs, mutated);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					// Fail mira's rename-BACK (target → extraction) only; mira's
					// forward moves keep their real renames.
					if (from === miraTargetAbs && to === miraStagedAbs) throw new Error("injected rename-back failure");
					// Fail a LATER item's forward into-place rename — the trigger
					// that sends the swap into rollback with mira already swapped.
					if (to === lateTargetAbs) throw new Error("injected forward failure on a later item");
					// A REAL rename for every other move (the existing idiom).
					await rename(from, to);
				},
			}),
			"rolled-back",
		);
		expect(outcome.reason).toBe("swap_failed");
		expect(outcome.detail).toContain("injected forward failure");

		// Mira came back from the RESTORE POINT: its original bytes — not the
		// bytes mutated between staging and boot, not the staged source bytes.
		const miraNow = new Uint8Array(await readFile(miraTargetAbs));
		const miraOriginal = target.files.get("characters/mira.json") as Uint8Array;
		expect(Buffer.from(miraNow).equals(Buffer.from(miraOriginal))).toBe(true);
		expect(Buffer.from(miraNow).equals(Buffer.from(mutated))).toBe(false);
		// The whole install is whole again: every pre-existing file with its
		// own bytes, B's rows, and the fresh item's target absent (its old
		// state is its absence).
		expect(await fileHashes(target, [...target.files.keys()])).toEqual(filesBefore);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.B);
		expect(await exists(lateTargetAbs)).toBe(false);
		// Nothing of the attempt lingers: marker, staged extraction, replaced
		// folder — and no `.tmp-restore-item-*` recovery root.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(await exists(join(target.dataDir, ...marker.extractionDir.split("/")))).toBe(false);
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-") || name.startsWith(".tmp-"))).toEqual([]);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a failed rename-BACK whose recovery also fails keeps the marker (recovery_incomplete) — the next call resumes forward (BR-6b/B)", async () => {
		const source = await makeInstall("A", new Map([["summaries/late.json", utf8('{"late":"source"}')]]));
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const miraTargetAbs = join(target.dataDir, "characters", "mira.json");
		const miraStagedAbs = join(target.dataDir, ...marker.extractionDir.split("/"), "characters", "mira.json");
		const lateTargetAbs = join(target.dataDir, "summaries", "late.json");
		const stagedMiraBytes = new Uint8Array(await readFile(miraStagedAbs));

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					// Fail BOTH of mira's rollback moves: the rename-back AND the
					// restore-point recovery (the recovery renames out of the
					// hook's own `.tmp-restore-item-*` extraction root).
					if (from === miraTargetAbs && to === miraStagedAbs) throw new Error("injected rename-back failure");
					if (from.includes(".tmp-restore-item-") && to === miraTargetAbs) throw new Error("injected recovery failure");
					if (to === lateTargetAbs) throw new Error("injected forward failure on a later item");
					await rename(from, to);
				},
			}),
			"failed",
		);
		expect(outcome.reason).toBe("recovery_incomplete");
		// The detail names the recovery failure (the rename-back error is
		// subsumed — the module records the fallback's failure per item).
		expect(outcome.detail).toContain("injected recovery failure");
		expect(outcome.detail).toContain("characters/mira.json");

		// Mira is still swapped IN PLACE — the staged source bytes — and the
		// marker STAYS with the journal's per-item truth (RV-2): every undone
		// item named `rolled-back`, every untouched one `rolled-back` from its
		// synthetic undo, ONLY the failed-recovery item still `swapped`
		// (carrying its staged content's fingerprint). The old reduction to
		// only-swapped entries is what let a next start read a rolled-back
		// item as "already in place" once its staged copy was gone — the
		// journal now names every item's state instead.
		const markerAfter = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as PendingRestoreMarker;
		const stagedMiraSha = new Bun.CryptoHasher("sha256").update(stagedMiraBytes).digest("hex");
		expect(markerAfter.journal).toEqual([
			{ path: "assets/avatar.png", kind: "rolled-back" },
			{ path: "characters/deep/note.json", kind: "rolled-back" },
			{ path: "characters/mira.json", kind: "swapped", size: stagedMiraBytes.byteLength, sha256: stagedMiraSha },
			{ path: "summaries/late.json", kind: "rolled-back" },
			{ path: SNAPSHOT_ARCHIVE_NAME, kind: "rolled-back" },
		]);
		expect(Buffer.from(new Uint8Array(await readFile(miraTargetAbs))).equals(Buffer.from(stagedMiraBytes))).toBe(true);
		// The recovery sources the next call needs: the replaced folder and the
		// restore point stay.
		const asideDirAfter = markerAfter.replacedDir;
		if (asideDirAfter === undefined) throw new Error("kept marker carries no replaced folder");
		expect(await exists(join(target.backupsDir, asideDirAfter))).toBe(true);
		expect(await isFile(join(target.backupsDir, marker.restorePoint))).toBe(true);
		const result = await readResult(target);
		expect(result.status).toBe("failed");
		expect(result.reason).toBe("recovery_incomplete");

		// What the next call does: the ordinary idempotent path resumes
		// FORWARD to one whole state — the new one.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		expect(Buffer.from(new Uint8Array(await readFile(miraTargetAbs))).equals(Buffer.from(stagedMiraBytes))).toBe(true);
		expect(await exists(lateTargetAbs)).toBe(true);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a simulated crash between items — the hook called again brings the install to one whole state", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		// The staged set is the incoming truth — captured before the crash
		// state consumes parts of it.
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const incomingHashes = await fileHashes({ ...target, dataDir: extractionDir } as InstallFixture, INCOMING_ITEMS);
		// The crash state after item 1 of the sorted set completed: its old
		// bytes aside, its new bytes in place, the journal recording it.
		const asideDirName = `replaced-${FIXED_STAMP}`;
		const asideDir = join(target.backupsDir, asideDirName);
		await mkdir(join(asideDir, "assets"), { recursive: true });
		await rename(join(target.dataDir, "assets", "avatar.png"), join(asideDir, "assets", "avatar.png"));
		await rename(
			join(target.dataDir, ...marker.extractionDir.split("/"), "assets", "avatar.png"),
			join(target.dataDir, "assets", "avatar.png"),
		);
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: [...INCOMING_ITEMS],
			replacedDir: asideDirName,
			journal: [{ path: "assets/avatar.png", kind: "swapped" }],
		});

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = await runHook(target, { now: () => FIXED_NOW });
		expect(outcome.status).toBe("applied");

		// One whole state — the NEW one: every incoming item in place.
		expect([...(await fileHashes(target, INCOMING_ITEMS)).entries()].sort()).toEqual([...incomingHashes.entries()].sort());
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a crash mid-item (moved aside, not yet in place) resumes without a second move-aside", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const asideDirName = `replaced-${FIXED_STAMP}`;
		const asideDir = join(target.backupsDir, asideDirName);
		await mkdir(join(asideDir, "assets"), { recursive: true });
		await rename(join(target.dataDir, "assets", "avatar.png"), join(asideDir, "assets", "avatar.png"));
		await writeMarker(target.dataDir, target.backupsDir, { ...marker, staged: [...INCOMING_ITEMS], replacedDir: asideDirName, journal: [] });
		// The staged bytes are the incoming truth — captured before the hook
		// (success removes the extraction).
		const stagedBytes = new Uint8Array(
			await readFile(join(target.dataDir, ...marker.extractionDir.split("/"), "assets", "avatar.png")),
		);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = await runHook(target, { now: () => FIXED_NOW });
		expect(outcome.status).toBe("applied");

		// The staged bytes are in place and B's original bytes sit aside.
		const inPlace = new Uint8Array(await readFile(join(target.dataDir, "assets", "avatar.png")));
		expect(Buffer.from(inPlace).equals(Buffer.from(stagedBytes))).toBe(true);
		const asideBytes = new Uint8Array(await readFile(join(asideDir, "assets", "avatar.png")));
		expect(Buffer.from(asideBytes).equals(Buffer.from(target.files.get("assets/avatar.png") as Uint8Array))).toBe(true);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a crash between the in-place rename and the journal write resumes from file existence, not the journal", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const asideDirName = `replaced-${FIXED_STAMP}`;
		const asideDir = join(target.backupsDir, asideDirName);
		await mkdir(join(asideDir, "assets"), { recursive: true });
		await rename(join(target.dataDir, "assets", "avatar.png"), join(asideDir, "assets", "avatar.png"));
		await rename(
			join(target.dataDir, ...marker.extractionDir.split("/"), "assets", "avatar.png"),
			join(target.dataDir, "assets", "avatar.png"),
		);
		// The journal never recorded the item — the crash window the atomic
		// marker write cannot close. Existence checks must finish the job.
		await writeMarker(target.dataDir, target.backupsDir, { ...marker, staged: [...INCOMING_ITEMS], replacedDir: asideDirName, journal: [] });

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = await runHook(target, { now: () => FIXED_NOW });
		expect(outcome.status).toBe("applied");
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	/** Stage a LEGACY db-only archive — the shape the automatic backup wrote
	 *  before OF-4 (the retired writer's one-entry list under the old kind) —
	 *  through the real create pieces, into the target's staged upload
	 *  layout, and return the marker. Hand-built with fflate because
	 *  `runAutomaticBackup` now writes the db-and-files kind through the
	 *  Bun.Archive writer (the retired `BackupArchivePump` is gone): the OLD
	 *  archives' restore contract must keep working unchanged. */
	async function stageLegacyDbOnlyInto(source: InstallFixture, target: InstallFixture): Promise<PendingRestoreMarker> {
		const uploadId = randomUUID();
		const uploadDir = join(target.stagingRoot, uploadId);
		await mkdir(uploadDir, { recursive: true });
		const tempSnapshotPath = join(uploadDir, `.tmp-legacy-snapshot-${randomUUID()}.db`);
		await vacuumIntoWithRetry(source.dbPath, tempSnapshotPath);
		try {
			const migration = await scrubSnapshotCopy(tempSnapshotPath, true, false);
			const snapshotBytes = new Uint8Array(await readFile(tempSnapshotPath));
			const manifest = {
				formatVersion: BACKUP_FORMAT_VERSION,
				kind: "db-only",
				vtVersion: VT_VERSION,
				lastMigrationCreatedAt: migration.lastMigrationCreatedAt,
				appliedMigrationCount: migration.appliedMigrationCount,
				createdAt: FIXED_NOW.toISOString(),
				sourcePlatform: process.platform,
				secretsIncluded: true,
				tracesIncluded: false,
				entries: [{ path: SNAPSHOT_ARCHIVE_NAME, size: snapshotBytes.byteLength, sha256: sha(snapshotBytes) }],
				skippedEntries: [],
			};
			const bytes = zipSync({ [SNAPSHOT_ARCHIVE_NAME]: snapshotBytes, "manifest.json": utf8(`${JSON.stringify(manifest, null, 2)}\n`) });
			await writeFile(stagedUploadArchivePath(target.dataDir, uploadId), bytes);
		} finally {
			// The retired pump's exit paths removed the temp snapshot; this is
			// the belt for a failure anywhere above.
			await rm(tempSnapshotPath, { force: true });
		}
		await stageReplaceRestore({
			uploadId,
			dataDir: target.dataDir,
			dbPath: target.dbPath,
			mode: "replace",
			vtVersion: VT_VERSION,
			readRunningMigrationJournal: target.readRunningMigrationJournal,
			log: () => {},
		});
		return JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as PendingRestoreMarker;
	}

	it("a db-only archive swaps the DB alone and leaves every data file as it is (the pre-OF-4 automatic copies)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		// A file INSIDE the file roots: a db-only restore must leave even these
		// exactly as they are — the kind carries no files at all.
		const localTheme = "/* target local theme */\n";
		await mkdir(join(target.dataDir, "themes"), { recursive: true });
		await writeFile(join(target.dataDir, "themes", "b-local.css"), localTheme, "utf-8");

		const marker = await stageLegacyDbOnlyInto(source, target);
		expect(marker.kind).toBe("db-only");
		const filesBefore = await fileHashes(target, [...target.files.keys(), ...target.extraFiles.keys(), "themes/b-local.css"]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = await runHook(target);
		expect(outcome.status).toBe("applied");

		// The DB is the auto backup's (keys included, traces excluded).
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		// Every data file — extras included, the root file too — untouched:
		// db-only replaces the DB alone.
		expect(await fileHashes(target, [...target.files.keys(), ...target.extraFiles.keys(), "themes/b-local.css"])).toEqual(filesBefore);
		expect(await isFile(join(target.dataDir, "characters", "b-only.json"))).toBe(true);
		expect(await readResult(target).then((r) => r.status)).toBe("applied");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a db-and-files automatic archive restores the file roots and moves only their own extras aside (OF-4)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		// The source's file content — the copy's payload.
		const themeBytes = "/* source auto theme */\n";
		await mkdir(join(source.dataDir, "themes"), { recursive: true });
		await writeFile(join(source.dataDir, "themes", "auto-theme.css"), themeBytes, "utf-8");
		// The target's own files inside the roots: a conflicting theme (same
		// id, different bytes) and a local-only theme the copy does not carry.
		const conflictTheme = "/* target auto theme */\n";
		const localTheme = "/* target local theme */\n";
		await mkdir(join(target.dataDir, "themes"), { recursive: true });
		await writeFile(join(target.dataDir, "themes", "auto-theme.css"), conflictTheme, "utf-8");
		await writeFile(join(target.dataDir, "themes", "b-local.css"), localTheme, "utf-8");

		// Recreate the historical kind using the same real snapshot and theme bytes.
		const auto = await runAutomaticBackup({
			dataDir: source.dataDir,
			dbPath: source.dbPath,
			enabled: true,
			keepCount: 5,
			vtVersion: VT_VERSION,
			log: () => {},
		});
		expect(auto.status).toBe("written");
		if (auto.status !== "written") throw new Error("unreachable");
		const uploadId = randomUUID();
		await mkdir(join(target.stagingRoot, uploadId), { recursive: true });
		const legacyContents = unzipSync(await readFile(auto.archivePath));
		const legacyManifest = JSON.parse(new TextDecoder().decode(legacyContents["manifest.json"])) as Record<string, unknown>;
		legacyContents["manifest.json"] = new TextEncoder().encode(JSON.stringify({ ...legacyManifest, kind: "db-and-files" }));
		await writeFile(stagedUploadArchivePath(target.dataDir, uploadId), zipSync(legacyContents));
		await stageReplaceRestore({
			uploadId,
			dataDir: target.dataDir,
			dbPath: target.dbPath,
			mode: "replace",
			vtVersion: VT_VERSION,
			readRunningMigrationJournal: target.readRunningMigrationJournal,
			log: () => {},
		});
		const marker = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as PendingRestoreMarker;
		expect(marker.kind).toBe("db-and-files");

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const applied = expectStatus(await runHook(target), "applied");

		// The copy's theme landed byte-identical.
		await assertFilesAt(target, new Map([["themes/auto-theme.css", utf8(themeBytes)]]));
		// The target's prior conflicting bytes are recoverable in the replaced
		// folder, and the local-only theme moved aside — never deleted.
		const asideRoot = join(target.backupsDir, applied.movedAsideDir ?? "");
		expect(await readFile(join(asideRoot, "themes", "auto-theme.css"), "utf-8")).toBe(conflictTheme);
		expect(await readFile(join(asideRoot, "themes", "b-local.css"), "utf-8")).toBe(localTheme);
		// The database swapped with the files (the automatic copy's keys ride
		// the snapshot).
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		// Media outside the roots never moved: the target's own data files stay.
		expect(await isFile(join(target.dataDir, "characters", "b-only.json"))).toBe(true);
		expect(await readResult(target).then((r) => r.status)).toBe("applied");
	}, SLOW_TEST_TIMEOUT_MS);

	it("with no marker the hook is a no-op that writes nothing", async () => {
		const install = await makeInstall("A");
		const backupsBefore = (await readdir(install.backupsDir)).sort();
		const filesBefore = await fileHashes(install, [...install.files.keys()]);

		const outcome = await runHook(install);
		expect(outcome.status).toBe("no-marker");
		expect(await exists(pendingRestoreResultPath(install.dataDir))).toBe(false);
		expect((await readdir(install.backupsDir)).sort()).toEqual(backupsBefore);
		expect(await fileHashes(install, [...install.files.keys()])).toEqual(filesBefore);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a corrupt marker beside swap material is refused, recorded, and KEPT — it may name a half-finished swap (RV-3b)", async () => {
		const install = await makeInstall("A");
		await writeFile(pendingRestoreMarkerPath(install.dataDir), "{ this is not json", "utf-8");
		// The disk shows swap material (a replaced folder no recorded outcome
		// names): the corrupt marker may be the journal of the half-finished
		// swap that left it — never abandoned, never set aside (RV-3b).
		await makeReplacedFolder(install, FIXED_STAMP);
		const filesBefore = await fileHashes(install, [...install.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		const outcome = await runHook(install);
		expect(outcome.status).toBe("failed");
		if (outcome.status !== "failed") throw new Error("unreachable");
		expect(outcome.reason).toBe("corrupt_marker");
		const result = await readResult(install);
		expect(result.status).toBe("failed");
		expect(result.reason).toBe("corrupt_marker");
		// The marker stays: the next start refuses again (loudly) instead of
		// silently orphaning a possibly half-replaced install — the disk's
		// liveness answer is live, so the boot's own gate refuses (the
		// recovery screen).
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(true);
		expect(await readLiveRestoreMarker(install.dataDir)).not.toBeNull();
		const { error } = await runBootWrapper(install);
		expect(error).toBeInstanceOf(StartupRefusedError);
		expect(await fileHashes(install, [...install.files.keys()])).toEqual(filesBefore);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a marker from a newer Vibe Tavern is set aside on an intact install — the file survives the rename, the start is ordinary (RV-3b)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		await writeFile(
			pendingRestoreMarkerPath(target.dataDir),
			JSON.stringify({ ...marker, markerVersion: 2 }),
			"utf-8",
		);

		const outcome = await runHook(target);
		expect(outcome.status).toBe("failed");
		if (outcome.status !== "failed") throw new Error("unreachable");
		expect(outcome.reason).toBe("unsupported_marker_version");
		// This build never destroys a marker it does not understand — the
		// damaged file is set aside by a rename, byte-preserved for inspection
		// (RV-3b: no swap had begun — no replaced folder stands unexplained —
		// so the boot starts ordinarily instead of holding the install).
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const setAsideName = await setAsideMarkerName(target);
		expect(await readFile(join(target.backupsDir, setAsideName), "utf-8")).toContain('"markerVersion":2');
		const result = await readResult(target);
		expect(result.reason).toBe("unsupported_marker_version");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a legacy data-dir zip swaps through the marker's root prefix and pins the full kind", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		// Build the legacy zip from a real backup run's bytes (the DB must pass
		// the validator's integrity check): extract A's archive, re-zip a
		// subset under one top-level folder, no manifest.
		const uploadId = randomUUID();
		await mkdir(join(target.stagingRoot, uploadId), { recursive: true });
		const archivePath = join(source.dataRoot, "legacy-source.vtbackup");
		const created = await createVtBackup({
			dataDir: source.dataDir,
			dbPath: source.dbPath,
			vtVersion: VT_VERSION,
			secretsIncluded: true,
			tracesIncluded: true,
		});
		await writeArchiveToFile(created.archive, archivePath);
		const extractRoot = join(source.dataRoot, "legacy-extract");
		await extractArchive(archivePath, extractRoot);
		const legacyBytes = new Uint8Array(await readFile(join(extractRoot, SNAPSHOT_ARCHIVE_NAME)));
		const legacy = zipSync({
			"data/vibe-tavern.db": legacyBytes,
			"data/characters/legacy-file.json": utf8('{"legacy":true}'),
		});
		await writeFile(stagedUploadArchivePath(target.dataDir, uploadId), legacy);
		await stageReplaceRestore({
			uploadId,
			dataDir: target.dataDir,
			dbPath: target.dbPath,
			mode: "replace",
			vtVersion: VT_VERSION,
			readRunningMigrationJournal: target.readRunningMigrationJournal,
			log: () => {},
		});
		const marker = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as PendingRestoreMarker;
		// No manifest → the full replace-everything semantics, root prefix set.
		expect(marker.kind).toBe("full");
		expect(marker.rootPrefix).toBe("data");

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "applied");

		// The zip's file arrived through the prefix strip; the DB is A's.
		expect(await isFile(join(target.dataDir, "characters", "legacy-file.json"))).toBe(true);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		// B's files were not in the legacy zip — moved aside, never deleted.
		expect(await exists(join(target.dataDir, "characters", "mira.json"))).toBe(false);
		const asideDirName = outcome.movedAsideDir;
		if (asideDirName === null) throw new Error("applied outcome carries no replaced folder");
		const asideDir = join(target.backupsDir, asideDirName);
		expect(await isFile(join(asideDir, "characters", "mira.json"))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a live DB under a non-default name inside the data dir is never an extra (VIBE_TAVERN_DB_PATH)", async () => {
		const source = await makeInstall("A");
		// The documented override (resolveDbPath honours VIBE_TAVERN_DB_PATH)
		// can point INSIDE the data dir under a non-default name — the
		// inventory's DB exclusions name only the default, so the hook must
		// exclude its OWN dbPath (plus sidecars) from the extras walk.
		const target = await makeInstall("B", new Map(), { dbName: "vt-custom.db" });
		await stageInstallInto(source, target);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "applied");

		// The restored DB sits at the CUSTOM live path with the source's rows.
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		const asideDirName = outcome.movedAsideDir;
		if (asideDirName === null) throw new Error("applied outcome carries no replaced folder");
		const asideDir = join(target.backupsDir, asideDirName);
		// The old DB moved aside under the canonical snapshot name; the freshly
		// swapped database was never treated as an extra, and neither were its
		// sidecar-shaped neighbours.
		expect(await isFile(join(asideDir, SNAPSHOT_ARCHIVE_NAME))).toBe(true);
		expect(await exists(join(asideDir, "vt-custom.db"))).toBe(false);
		expect(await exists(join(asideDir, "vt-custom.db-wal"))).toBe(false);
		expect(await exists(join(asideDir, "vt-custom.db-shm"))).toBe(false);
		expect(await isFile(join(target.dataDir, "vt-custom.db"))).toBe(true);
		expect(await readResult(target).then((r) => r.status)).toBe("applied");
	}, SLOW_TEST_TIMEOUT_MS);

	it("a crash window on a FRESH item (no local file, no aside copy) resumes to one whole state", async () => {
		const source = await makeInstall("A", new Map([["summaries/fresh-note.json", utf8('{"fresh":true}')]]));
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		const stagedItems = [...INCOMING_ITEMS, "summaries/fresh-note.json"].sort();
		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const incomingHashes = await fileHashes({ ...target, dataDir: extractionDir } as InstallFixture, INCOMING_ITEMS);
		// The crash state for a fresh item: its staged copy was renamed into
		// place — the ONLY renames a fresh item gets, there is no aside copy —
		// and the journal write was lost. The marker still carries the
		// persisted staged set and the replaced folder name.
		const asideDirName = `replaced-${FIXED_STAMP}`;
		const asideDir = join(target.backupsDir, asideDirName);
		await mkdir(join(asideDir, "summaries"), { recursive: true });
		// The real into-place rename creates the target's parent first.
		await mkdir(join(target.dataDir, "summaries"), { recursive: true });
		await rename(join(extractionDir, "summaries", "fresh-note.json"), join(target.dataDir, "summaries", "fresh-note.json"));
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: stagedItems,
			replacedDir: asideDirName,
			journal: [],
		});

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");

		// One whole state — the NEW one: the fresh file in place with the
		// staged bytes (never misread as a damaged staged set, never rolled
		// back), every other incoming item swapped, the fresh file never in
		// the replaced folder.
		expect([...(await fileHashes(target, INCOMING_ITEMS)).entries()].sort()).toEqual([...incomingHashes.entries()].sort());
		expect(await readFile(join(target.dataDir, "summaries", "fresh-note.json"), "utf-8")).toBe('{"fresh":true}');
		expect(await exists(join(asideDir, "summaries", "fresh-note.json"))).toBe(false);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	// SU-12/A3 (Item 2): the hook's rename seam defaults to the db package's
	// renameWithRetry — the swap's moves are the most data-critical renames
	// in the application, and a held destination fails their first attempt
	// with EPERM. NO injected rename here: the DEFAULT is under test. The
	// held file is characters/mira.json in the aside-copy-present resume
	// state (the crash window where mira's aside-move landed and the journal
	// write was lost, while the live file is still in place too): swapItem
	// then SKIPS the aside-move (the aside copy is there) and its into-place
	// move REPLACES the held live path directly. This state is required —
	// measured 2026-12-09 (bun 1.4.4, Windows): a read handle does not block
	// renaming a file as the SOURCE (the ordinary aside-move succeeds, and
	// the moved-away path is then free, so the ordinary-state hold cannot
	// fail any move) — the held path must STAY a rename destination. The
	// hold releases 45 ms after the hook is called: the bare rename failed
	// at once (rolled-back / swap_failed — this pin's red), the retry's
	// first two attempts (0 and 30 ms) land inside the hold, the third
	// (90 ms) lands after the release — the pin never depends on being fast.
	it("a live item file held open when the hook replaces it waits out the hold and still applies (SU-12/A3)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		// The resume state: mira's old bytes ALREADY aside, the live file
		// still in place — both copies present.
		const asideDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);
		const miraAsideAbs = join(asideDir, "characters", "mira.json");
		const miraLiveAbs = join(target.dataDir, "characters", "mira.json");
		const oldMiraBytes = new Uint8Array(await readFile(miraLiveAbs));
		const stagedMiraBytes = new Uint8Array(
			await readFile(join(target.dataDir, ...marker.extractionDir.split("/"), "characters", "mira.json")),
		);
		await mkdir(join(miraAsideAbs, ".."), { recursive: true });
		await writeFile(miraAsideAbs, oldMiraBytes);
		await writeMarker(target.dataDir, target.backupsDir, {
			...marker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [],
		});

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const handle = openSync(miraLiveAbs, "r");
		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			closeSync(handle);
		};
		let outcome: PendingRestoreOutcome;
		try {
			setTimeout(release, 45);
			outcome = await runHook(target, { now: () => FIXED_NOW });
		} finally {
			release();
		}
		const applied = expectStatus(outcome, "applied");

		// The item's NEW bytes are in place, its OLD bytes aside, and the
		// swap finished: the marker is gone.
		const inPlace = new Uint8Array(await readFile(miraLiveAbs));
		expect(Buffer.from(inPlace).equals(Buffer.from(stagedMiraBytes))).toBe(true);
		expect(applied.movedAsideDir).toBe(`replaced-${FIXED_STAMP}`);
		const asideBytes = new Uint8Array(await readFile(miraAsideAbs));
		expect(Buffer.from(asideBytes).equals(Buffer.from(oldMiraBytes))).toBe(true);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("applyPendingRestore — the recovery variant (SU-11/B)", () => {
	const RECOVERY_ARCHIVE = "auto-2026-12-01T00-00-00-000Z.vtbackup";

	it("a recovery-staged marker applies at the next start: restorePoint null, items in place, the old install aside", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		const marker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		expect(marker.origin).toBe("recovery");
		expect(marker.restorePoint).toBeNull();
		// RV-4: the marker names the archive the staging was staged from —
		// the gate passes it (the ONE archive-name rule) and the swap below
		// applies exactly as before with the field present.
		expect(marker.sourceArchive).toBe(RECOVERY_ARCHIVE);

		const extractionDir = join(target.dataDir, ...marker.extractionDir.split("/"));
		const incomingHashes = await fileHashes({ ...target, dataDir: extractionDir } as InstallFixture, INCOMING_ITEMS);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "applied");

		// The result carries NO restore point — a recovery restore has none.
		expect(outcome.restorePoint).toBeNull();
		// The rows and files are the source install's.
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		expect([...(await fileHashes(target, INCOMING_ITEMS)).entries()].sort()).toEqual([...incomingHashes.entries()].sort());
		// The old install sits complete in the replaced folder; the staged
		// archive the recovery started from is untouched in backups/.
		const asideDirName = outcome.movedAsideDir;
		if (asideDirName === null) throw new Error("applied outcome carries no replaced folder");
		expect(await isFile(join(target.backupsDir, asideDirName, "characters", "b-only.json"))).toBe(true);
		expect(readRows(join(target.backupsDir, asideDirName, SNAPSHOT_ARCHIVE_NAME)).apiKey).toBe(API_KEYS.B);
		expect(await isFile(join(target.backupsDir, RECOVERY_ARCHIVE))).toBe(true);
		// Success cleanup: the marker is gone.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		// The recorded result repeats the recovery shape.
		const result = await readResult(target);
		expect(result.status).toBe("applied");
		expect(result.restorePoint).toBeNull();
		expect(result.nonce).toBe(marker.nonce);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a marker this build cannot trust refuses as corrupt_marker and is set aside, never removed (RV-3b)", async () => {
		// (a) restorePoint null WITHOUT the recovery origin: no swap contract
		// this build knows writes that shape — a corrupt marker, never
		// removed, never acted on.
		const sourceA = await makeInstall("A");
		const targetA = await makeInstall("B");
		const markerA = await stageRecoveryInto(sourceA, targetA, RECOVERY_ARCHIVE);
		// RV-6: the first staging's completion holds the process `staged` —
		// the reset stands in for the exit before this test's second staging.
		__resetRestoreHoldForTests();
		const stripped: Record<string, unknown> = { ...markerA };
		delete stripped["origin"];
		stripped["restorePoint"] = null;
		await writeFile(pendingRestoreMarkerPath(targetA.dataDir), `${JSON.stringify(stripped, null, 2)}\n`, "utf-8");
		const filesBeforeA = await fileHashes(targetA, [...targetA.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(targetA.dbPath);
		const outcomeA = expectStatus(await runHook(targetA), "failed");
		expect(outcomeA.reason).toBe("corrupt_marker");
		// RV-3b: no swap had begun (the files are in place, no replaced
		// folder) — the corrupt marker is set aside by a rename, never
		// deleted; the boot starts ordinarily.
		expect(await exists(pendingRestoreMarkerPath(targetA.dataDir))).toBe(false);
		await setAsideMarkerName(targetA);
		// Nothing moved: the files are in place, no replaced folder exists,
		// the staged extraction still waits.
		expect(await fileHashes(targetA, [...targetA.files.keys()])).toEqual(filesBeforeA);
		expect((await readdir(targetA.backupsDir)).filter((name) => name.startsWith("replaced-"))).toEqual([]);
		expect(await exists(join(targetA.dataDir, ...markerA.extractionDir.split("/")))).toBe(true);

		// (b) an origin that is neither absent nor "recovery" — corrupt even
		// with a legal string restore point on an otherwise staged marker.
		const sourceB = await makeInstall("A");
		const targetB = await makeInstall("B");
		const markerB = await stageInstallInto(sourceB, targetB);
		const crafted: Record<string, unknown> = { ...markerB, origin: "migrating" };
		await writeFile(pendingRestoreMarkerPath(targetB.dataDir), `${JSON.stringify(crafted, null, 2)}\n`, "utf-8");
		const filesBeforeB = await fileHashes(targetB, [...targetB.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(targetB.dbPath);
		const outcomeB = expectStatus(await runHook(targetB), "failed");
		expect(outcomeB.reason).toBe("corrupt_marker");
		// RV-3b: the same set-aside — the install is whole, the marker's
		// content survives the rename.
		expect(await exists(pendingRestoreMarkerPath(targetB.dataDir))).toBe(false);
		await setAsideMarkerName(targetB);
		expect(await fileHashes(targetB, [...targetB.files.keys()])).toEqual(filesBeforeB);
		expect(await exists(join(targetB.dataDir, ...markerB.extractionDir.split("/")))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a recovery swap's rename-back failure has NO fallback: failed / recovery_incomplete, marker kept, no .tmp-restore-item-*, next run resumes", async () => {
		const source = await makeInstall("A", new Map([["summaries/late.json", utf8('{"late":"source"}')]]));
		const target = await makeInstall("B");
		const marker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const miraTargetAbs = join(target.dataDir, "characters", "mira.json");
		const miraStagedAbs = join(target.dataDir, ...marker.extractionDir.split("/"), "characters", "mira.json");
		const lateTargetAbs = join(target.dataDir, "summaries", "late.json");
		const stagedMiraBytes = new Uint8Array(await readFile(miraStagedAbs));

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(
			await runHook(target, {
				now: () => FIXED_NOW,
				rename: async (from, to) => {
					// Fail mira's rename-BACK (target → extraction) only; fail a
					// later item's forward into-place rename (the trigger that
					// sends the swap into rollback with mira already swapped).
					if (from === miraTargetAbs && to === miraStagedAbs) throw new Error("injected rename-back failure");
					if (to === lateTargetAbs) throw new Error("injected forward failure on a later item");
					// A REAL rename for every other move (the existing idiom).
					await rename(from, to);
				},
			}),
			"failed",
		);
		expect(outcome.reason).toBe("recovery_incomplete");
		expect(outcome.detail).toContain("injected forward failure");
		// The fallback's failure is the recorded recovery failure: a recovery
		// restore has no restore point to fall back to.
		expect(outcome.detail).toContain("no restore point to fall back to");
		expect(outcome.detail).toContain("characters/mira.json");

		// No `.tmp-restore-item-*` folder was ever created — the recovery
		// fallback refuses before any extraction root is made.
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith(".tmp-restore-item-"))).toEqual([]);

		// The marker STAYS — the origin survives the rewrite, and the journal
		// carries the per-item truth (RV-2): only the failed-recovery item is
		// still `swapped` (with its staged content's fingerprint); every
		// other item names its undone or untouched state, so the next start's
		// reconcile reads states, not guesses.
		const markerAfter = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as PendingRestoreMarker;
		const stagedMiraSha = new Bun.CryptoHasher("sha256").update(stagedMiraBytes).digest("hex");
		expect(markerAfter.origin).toBe("recovery");
		expect(markerAfter.restorePoint).toBeNull();
		expect(markerAfter.journal).toEqual([
			{ path: "assets/avatar.png", kind: "rolled-back" },
			{ path: "characters/deep/note.json", kind: "rolled-back" },
			{ path: "characters/mira.json", kind: "swapped", size: stagedMiraBytes.byteLength, sha256: stagedMiraSha },
			{ path: "summaries/late.json", kind: "rolled-back" },
			{ path: SNAPSHOT_ARCHIVE_NAME, kind: "rolled-back" },
		]);

		// The next start resumes FORWARD to the restored install.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		expect(Buffer.from(new Uint8Array(await readFile(miraTargetAbs))).equals(Buffer.from(stagedMiraBytes))).toBe(true);
		expect(await exists(lateTargetAbs)).toBe(true);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a recovery marker whose staged database is missing refuses staged_db_missing, as for any marker", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		await rm(join(target.dataDir, ...marker.extractionDir.split("/"), SNAPSHOT_ARCHIVE_NAME), { force: true });

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("staged_db_missing");
		// A FRESH marker that cannot drive a swap is removed (nothing moved),
		// and the install still runs on its own database.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.B);
	}, SLOW_TEST_TIMEOUT_MS);
});

// SU-12/A1: a marker whose swap COMPLETED records that completion — the
// marker's removal stays best-effort (a full disk can keep it alive), and a
// marker that outlives its own swap must move NOTHING at the next start: no
// swap loop, no extras walk (the walk would sweep every file created since
// the restore into the replaced folder), straight to the result write and
// the cleanup. The completion is one OPTIONAL field: absent on every marker
// written before it existed (a crash before the completion save means no app
// has run between the two hook runs, and resuming it is still right), a
// boolean when present, and any other type is a corrupt marker — the same
// as an unknown origin.
describe("applyPendingRestore — the completed swap's marker (SU-12/A1)", () => {
	const RECOVERY_ARCHIVE = "auto-2026-12-01T00-00-00-000Z.vtbackup";

	it("a marker whose swap completed moves nothing at the next start: a file created after the restore stays at its live path", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);

		// First run: the swap applies (the marker's removal happens to
		// succeed here) — the old install lands in the replaced folder.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const first = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		const replacedDirName = first.movedAsideDir;
		if (replacedDirName === null) throw new Error("applied outcome carries no replaced folder");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);

		// The simulated survival: the marker outlived its own swap (its
		// removal failed on, say, a full disk). The marker is exactly what
		// the hook's FINAL save writes after the extras walk — every item
		// journaled, the extras aside, and the completion recorded.
		const completedMarker = {
			...stagedMarker,
			staged: [...INCOMING_ITEMS],
			replacedDir: replacedDirName,
			journal: [
				...INCOMING_ITEMS.map((item) => ({ path: item, kind: "swapped" as const })),
				{ path: "characters/b-only.json", kind: "moved-aside" as const },
			],
			swapCompleted: true,
		};
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(completedMarker, null, 2)}\n`, "utf-8");

		// The app has run since the restore: one NEW file exists in the data
		// directory. A re-run that walks extras would sweep it into the
		// replaced folder — the defect this unit closes.
		const createdAfter = join(target.dataDir, "user-files", "created-after-restore.json");
		await mkdir(join(createdAfter, ".."), { recursive: true });
		await writeFile(createdAfter, utf8('{"created":"after the restore"}'));

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const second = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");

		// The new file is STILL at its live path — nothing moved — and never
		// landed in the replaced folder.
		expect(await isFile(createdAfter)).toBe(true);
		expect(await exists(join(target.backupsDir, replacedDirName, "user-files", "created-after-restore.json"))).toBe(false);
		// The re-run goes straight to the cleanup: the marker is gone, the
		// staged extraction is gone, the result says applied.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect(await exists(join(target.dataDir, ...stagedMarker.extractionDir.split("/")))).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("applied");
		expect(second.appliedCount).toBe(INCOMING_ITEMS.length);
		// The install still runs on the restored data.
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a marker saved before the extras walk finished (a simulated crash mid-walk) carries no completion field and still resumes to applied", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([
			["characters/b-only.json", utf8('{"only":"B"}')],
			["summaries/late.json", utf8('{"late":"B"}')],
		]));
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);

		// First run applies cleanly (both extras moved aside, marker removed);
		// then the mid-walk crash state is reconstructed by hand: the crash
		// window the atomic journal cannot close is a PROCESS death between a
		// saveMarker and the next move — the state below is exactly what such
		// a death after the FIRST extra's journal save leaves behind (the
		// first extra aside, the second still live, no completion recorded).
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const first = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		const replacedDirName = first.movedAsideDir;
		if (replacedDirName === null) throw new Error("applied outcome carries no replaced folder");

		// Put the second extra back at its live path — the walk had not
		// reached it when the crash happened.
		const lateLive = join(target.dataDir, "summaries", "late.json");
		const lateAside = join(target.backupsDir, replacedDirName, "summaries", "late.json");
		await mkdir(join(lateLive, ".."), { recursive: true });
		await rename(lateAside, lateLive);

		const midWalkMarker = {
			...stagedMarker,
			staged: [...INCOMING_ITEMS],
			replacedDir: replacedDirName,
			journal: [
				...INCOMING_ITEMS.map((item) => ({ path: item, kind: "swapped" as const })),
				{ path: "characters/b-only.json", kind: "moved-aside" as const },
			],
		};
		expect("swapCompleted" in midWalkMarker).toBe(false);
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(midWalkMarker, null, 2)}\n`, "utf-8");

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const resumed = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		// The resume completed the walk: the second extra moved aside, the
		// first stayed aside, the install runs on the restored data, the
		// marker is gone.
		expect(await isFile(join(target.backupsDir, resumed.movedAsideDir ?? "", "summaries", "late.json"))).toBe(true);
		expect(await exists(lateLive)).toBe(false);
		expect(await isFile(join(target.backupsDir, resumed.movedAsideDir ?? "", "characters", "b-only.json"))).toBe(true);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	// FIX-V1 (finding 6, live defect): the applied line said "pending replace
	// restore applied" for a MERGE too — the mode the marker names is the
	// truth. After: the line interpolates the marker's own mode.
	it("the applied line names the mode that was applied — a merge completion is not logged as a replace", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const first = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		const replacedDirName = first.movedAsideDir;
		if (replacedDirName === null) throw new Error("applied outcome carries no replaced folder");

		// A MERGE restore's completion record (the gate requires the merge
		// marker's conflict choice): the re-run moves nothing, only records —
		// and its log line must name merge.
		const mergeCompleted = {
			...stagedMarker,
			mode: "merge",
			conflictPolicy: "keep-current",
			staged: [...INCOMING_ITEMS],
			replacedDir: replacedDirName,
			journal: [...INCOMING_ITEMS.map((item) => ({ path: item, kind: "swapped" as const }))],
			swapCompleted: true,
		};
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(mergeCompleted, null, 2)}\n`, "utf-8");
		const mergeLines: string[] = [];
		await runHook(target, { now: () => FIXED_NOW, log: (message) => mergeLines.push(message) });
		expect(mergeLines.some((line) => line.includes("pending merge restore applied"))).toBe(true);
		expect(mergeLines.some((line) => line.includes("pending replace restore applied"))).toBe(false);

		// A replace completion keeps the replace's own line.
		const replaceCompleted = { ...mergeCompleted, mode: "replace", conflictPolicy: undefined };
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(replaceCompleted, null, 2)}\n`, "utf-8");
		const replaceLines: string[] = [];
		await runHook(target, { now: () => FIXED_NOW, log: (message) => replaceLines.push(message) });
		expect(replaceLines.some((line) => line.includes("pending replace restore applied"))).toBe(true);
	}, SLOW_TEST_TIMEOUT_MS);

	// SU-12/A1, the WRITE half: the hook's own final save must carry the
	// completion — every other pin hand-builds the marker, so a hook that
	// stopped writing the field would pass them all. The pure builder the
	// final save uses is pinned here directly.
	it("the hook's completion save really carries swapCompleted: true (the write half)", () => {
		const stagedMarker: PendingRestoreMarker = {
			markerVersion: 1,
			mode: "replace",
			uploadId: "upload-x",
			extractionDir: "backups/staging/upload-x/extracted",
			rootPrefix: "",
			restorePoint: null,
			origin: "recovery",
			nonce: "nonce-x",
			stagedAt: "2026-12-04T12:00:00.000Z",
		};
		const journal = [
			...INCOMING_ITEMS.map((item) => ({ path: item, kind: "swapped" as const })),
			{ path: "characters/b-only.json", kind: "moved-aside" as const },
		];

		const completed = buildCompletedMarker(stagedMarker, INCOMING_ITEMS, "replaced-x", journal);

		expect(completed.swapCompleted).toBe(true);
		expect(completed.staged).toEqual([...INCOMING_ITEMS]);
		expect(completed.replacedDir).toBe("replaced-x");
		expect(completed.journal).toEqual(journal);
		// The origin and the recovery shape survive the save's rebuild.
		expect(completed.origin).toBe("recovery");
		expect(completed.restorePoint).toBeNull();
		// The input marker is not mutated — the completion lands only in the
		// saved copy.
		expect("swapCompleted" in stagedMarker).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	// SU-12/A1, the named call from the unit: a completion save that FAILS
	// rolls the finished swap back — the write half's failure must not leave
	// a marker the next start would resume with an extras walk over the
	// files created since the restore. The seam fails EXACTLY that save (its
	// marker is the only one carrying swapCompleted; the progress saves
	// delegate to the real writer).
	it("a completion save that fails rolls the finished swap back: old bytes in place, extras live, rolled-back / swap_failed, marker gone", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([
			["characters/b-only.json", utf8('{"only":"B"}')],
			["summaries/late.json", utf8('{"late":"B"}')],
		]));
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const miraBefore = new Uint8Array(await readFile(join(target.dataDir, "characters", "mira.json")));
		const deepBefore = new Uint8Array(await readFile(join(target.dataDir, "characters", "deep", "note.json")));

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target, {
			now: () => FIXED_NOW,
			writeMarker: async (dataDir, backupsDir, savedMarker) => {
				if (savedMarker.swapCompleted === true) throw new Error("injected completion-save failure");
				await writeMarker(dataDir, backupsDir, savedMarker);
			},
		}), "rolled-back");
		expect(outcome.reason).toBe("swap_failed");

		// Every swapped item is back at its OLD bytes (B's install, byte for
		// byte) and the DB rows are B's again.
		expect(Buffer.from(new Uint8Array(await readFile(join(target.dataDir, "characters", "mira.json")))).equals(Buffer.from(miraBefore))).toBe(true);
		expect(Buffer.from(new Uint8Array(await readFile(join(target.dataDir, "characters", "deep", "note.json")))).equals(Buffer.from(deepBefore))).toBe(true);
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.B);
		// The extras are back at their live paths.
		expect(await isFile(join(target.dataDir, "characters", "b-only.json"))).toBe(true);
		expect(await isFile(join(target.dataDir, "summaries", "late.json"))).toBe(true);
		// A CLEAN rollback: the marker is gone, no replaced folder lingers.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-"))).toEqual([]);
		// The staged marker the staging wrote is untouched by this scenario.
		expect(stagedMarker.origin).toBe("recovery");
	}, SLOW_TEST_TIMEOUT_MS);

	// SU-12/A1 R5 (the owner's decision of 2026-12-08): a marker that
	// outlives a CLEAN ROLLBACK moves nothing and never records "applied".
	// The chain runs on the hook's OWN marker, not a hand-built one: the swap
	// fails mid-way, the hook rolls back cleanly, the write seam captures the
	// last marker content the hook saved, and THAT is written back to the
	// marker path — the simulated survival of the best-effort removal.
	it("a marker that outlives a clean rollback moves nothing and never records applied (R5)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const miraTargetAbs = join(target.dataDir, "characters", "mira.json");
		const miraBefore = new Uint8Array(await readFile(miraTargetAbs));

		// Run 1: the swap fails mid-way — mira's ASIDE move (the item's FIRST
		// move, before anything of mira has moved) throws after two items
		// completed and journaled → a clean rollback that can restore every
		// journaled item. (A failure INSIDE an item's un-journaled window —
		// aside moved, journal not written — is the crash-safety contract's
		// resume-forward path, not a clean rollback.)
		const miraAsideAbs = join(target.backupsDir, `replaced-${FIXED_STAMP}`, "characters", "mira.json");
		const savedMarkers: PendingRestoreMarker[] = [];
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const first = expectStatus(await runHook(target, {
			now: () => FIXED_NOW,
			rename: async (from, to) => {
				if (to === miraAsideAbs) throw new Error("injected mid-swap failure");
				await rename(from, to);
			},
			writeMarker: async (dataDir, backupsDir, savedMarker) => {
				savedMarkers.push(savedMarker);
				await writeMarker(dataDir, backupsDir, savedMarker);
			},
		}), "rolled-back");
		expect(first.reason).toBe("swap_failed");

		// The WRITE half: the hook's saves END with one that carries the
		// rollback record — that save is what a failed marker removal would
		// leave behind.
		const last = savedMarkers.at(-1);
		expect(last?.swapRolledBack).toBe(true);
		expect(last?.swapCompleted).toBeUndefined();

		// The simulated survival.
		await writeMarker(target.dataDir, target.backupsDir, last as PendingRestoreMarker);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(true);

		// The app ran since the rollback: one NEW file in the data directory.
		const createdAfter = join(target.dataDir, "user-files", "created-after-rollback.json");
		await mkdir(join(createdAfter, ".."), { recursive: true });
		await writeFile(createdAfter, utf8('{"created":"after the rollback"}'));

		// Run 2 on the survived marker: nothing moves, the rolled-back result
		// is written again from the marker's facts.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const second = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "rolled-back");
		expect(second.reason).toBe("swap_failed");

		// The new file is STILL at its live path and never in a replaced folder.
		expect(await isFile(createdAfter)).toBe(true);
		expect(await exists(join(target.backupsDir, `replaced-${FIXED_STAMP}`, "user-files", "created-after-rollback.json"))).toBe(false);
		// The live data is the OLD install: B's rows, B's bytes, extras live.
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.B);
		expect(Buffer.from(new Uint8Array(await readFile(miraTargetAbs))).equals(Buffer.from(miraBefore))).toBe(true);
		expect(await isFile(join(target.dataDir, "characters", "b-only.json"))).toBe(true);
		// The marker is gone; the result file says rolled-back.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
		// The scenario ran on the hook's own marker, not a hand-built one.
		expect(stagedMarker.origin).toBe("recovery");
	}, SLOW_TEST_TIMEOUT_MS);

	// The rollback record's own save is best-effort BY CONTRACT: it fails →
	// the hook logs it and goes on with today's tail (the result write and
	// the best-effort removals) — never a throw, never a second rollback.
	// The result file existing after the failed save is the ORDER proof: the
	// record save runs before the result write.
	it("a rollback-record save that fails is logged and the tail still completes — the save comes before the result write (R5)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const miraAsideAbs = join(target.backupsDir, `replaced-${FIXED_STAMP}`, "characters", "mira.json");
		const logLines: Array<{ message: string; error: unknown }> = [];

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target, {
			now: () => FIXED_NOW,
			rename: async (from, to) => {
				if (to === miraAsideAbs) throw new Error("injected mid-swap failure");
				await rename(from, to);
			},
			writeMarker: async (dataDir, backupsDir, savedMarker) => {
				if (savedMarker.swapRolledBack === true) throw new Error("injected rollback-record failure");
				await writeMarker(dataDir, backupsDir, savedMarker);
			},
			log: (message, error) => logLines.push({ message, error }),
		}), "rolled-back");
		expect(outcome.reason).toBe("swap_failed");

		// The failed save is LOGGED with its error.
		const logged = logLines.find((line) => line.message.includes("rollback record"));
		expect(logged).toBeDefined();
		expect((logged?.error as Error).message).toBe("injected rollback-record failure");
		// The tail ran on: the result file is written (rolled-back) and the
		// marker's best-effort removal still happened.
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a marker claiming BOTH records is a corrupt marker: refused and kept, nothing moves (R5)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const crafted: Record<string, unknown> = {
			...stagedMarker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: INCOMING_ITEMS.map((item) => ({ path: item, kind: "swapped" as const })),
			swapCompleted: true,
			swapRolledBack: true,
		};
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(crafted, null, 2)}\n`, "utf-8");
		const filesBefore = await fileHashes(target, [...target.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("corrupt_marker");
		// Set aside (RV-3b: the disk shows no swap material — the file's word
		// is corrupt, the disk is the truth): a marker no hook could have
		// written is examined, never acted on, never deleted.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		await setAsideMarkerName(target);
		expect(await fileHashes(target, [...target.files.keys()])).toEqual(filesBefore);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a non-boolean rollback record is a corrupt marker: refused and set aside, nothing moves (R5)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const crafted: Record<string, unknown> = { ...stagedMarker, swapRolledBack: "yes" };
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(crafted, null, 2)}\n`, "utf-8");
		const filesBefore = await fileHashes(target, [...target.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("corrupt_marker");
		// Set aside (RV-3b) — the record-shaped damage never holds a whole
		// install out of its own start.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		await setAsideMarkerName(target);
		expect(await fileHashes(target, [...target.files.keys()])).toEqual(filesBefore);
	}, SLOW_TEST_TIMEOUT_MS);

	// The preserved sibling: a marker interrupted MID-SWAP and never rolled
	// back by the hook (a process death between items — no record of any
	// kind) still resumes to one whole state, exactly as before R5.
	it("a marker interrupted mid-swap with no record still resumes to one whole state (R5 sibling)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);

		// The mid-swap state, constructed by hand (the crash window between a
		// rename and its journal save): item 1 is fully swapped (old bytes
		// aside, staged copy in place), the journal carries exactly that, and
		// NEITHER record exists.
		const replacedDir = join(target.backupsDir, `replaced-${FIXED_STAMP}`);
		await mkdir(join(replacedDir, "assets"), { recursive: true });
		const extractionDir = join(target.dataDir, ...stagedMarker.extractionDir.split("/"));
		await rename(join(target.dataDir, "assets", "avatar.png"), join(replacedDir, "assets", "avatar.png"));
		await rename(join(extractionDir, "assets", "avatar.png"), join(target.dataDir, "assets", "avatar.png"));
		const midSwapMarker = {
			...stagedMarker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: [{ path: "assets/avatar.png", kind: "swapped" as const }],
		};
		expect("swapCompleted" in midSwapMarker).toBe(false);
		expect("swapRolledBack" in midSwapMarker).toBe(false);
		await writeMarker(target.dataDir, target.backupsDir, midSwapMarker);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const resumed = expectStatus(await runHook(target, { now: () => FIXED_NOW }), "applied");
		// The resume completed the swap: A's install, avatar included.
		const avatarBytes = new Uint8Array(await readFile(join(target.dataDir, "assets", "avatar.png")));
		expect(avatarBytes[avatarBytes.length - 1]).toBe("A".charCodeAt(0));
		expect(readRows(target.dbPath).apiKey).toBe(API_KEYS.A);
		// The extras moved aside; the marker is gone.
		expect(await isFile(join(target.backupsDir, resumed.movedAsideDir ?? "", "characters", "b-only.json"))).toBe(true);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	// SU-12/A1 R-B: a re-run tail over a result file that ALREADY says this
	// outcome for this nonce leaves the record EXACTLY as it is — the
	// original failure's detail and finishedAt are what the normal app reads
	// as "the last restore's outcome"; a start that moved nothing must not
	// move the record — and answers that recorded result. (Red before the
	// behavior: the tail rewrote the record unconditionally.)
	it("a rollback re-run over a recorded result of the same nonce keeps its detail and finishedAt byte for byte (R-B)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const miraAsideAbs = join(target.backupsDir, `replaced-${FIXED_STAMP}`, "characters", "mira.json");

		// Run 1: a failed swap, a clean rollback — the result file records
		// the ORIGINAL failure (its injected detail, FIXED_NOW's stamp).
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(await runHook(target, {
			now: () => FIXED_NOW,
			rename: async (from, to) => {
				if (to === miraAsideAbs) throw new Error("injected mid-swap failure");
				await rename(from, to);
			},
		}), "rolled-back");
		const resultPath = pendingRestoreResultPath(target.dataDir);
		const bytesAfterRun1 = new Uint8Array(await readFile(resultPath));
		const recorded = await readResult(target);
		expect(recorded.detail).toBe("injected mid-swap failure");

		// The marker survives (the recorded rollback written back).
		await writeMarker(target.dataDir, target.backupsDir, {
			...stagedMarker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: INCOMING_ITEMS.map((item) => ({ path: item, kind: "swapped" as const })),
			swapRolledBack: true,
		});

		// Run 2 on a LATER clock: nothing moves and the record does not move.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const second = expectStatus(await runHook(target, { now: () => LATER_NOW }), "rolled-back");
		const bytesAfterRun2 = new Uint8Array(await readFile(resultPath));
		expect(Buffer.from(bytesAfterRun2).equals(Buffer.from(bytesAfterRun1))).toBe(true);
		// The hook answers the recorded result — original detail, original time.
		expect(second.detail).toBe("injected mid-swap failure");
		expect(second.finishedAt).toBe(FIXED_NOW.toISOString());
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a rollback re-run with NO result file writes it fresh (R-B)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const miraAsideAbs = join(target.backupsDir, `replaced-${FIXED_STAMP}`, "characters", "mira.json");

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(await runHook(target, {
			now: () => FIXED_NOW,
			rename: async (from, to) => {
				if (to === miraAsideAbs) throw new Error("injected mid-swap failure");
				await rename(from, to);
			},
		}), "rolled-back");
		const resultPath = pendingRestoreResultPath(target.dataDir);
		await rm(resultPath, { force: true });

		// The marker survives; its first result write "failed" (the file is gone).
		await writeMarker(target.dataDir, target.backupsDir, {
			...stagedMarker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: INCOMING_ITEMS.map((item) => ({ path: item, kind: "swapped" as const })),
			swapRolledBack: true,
		});

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const second = expectStatus(await runHook(target, { now: () => LATER_NOW }), "rolled-back");
		expect(second.reason).toBe("swap_failed");
		expect(second.detail).toBeNull();
		expect(second.finishedAt).toBe(LATER_NOW.toISOString());
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.reason).toBe("swap_failed");
		expect(result.detail).toBeNull();
	}, SLOW_TEST_TIMEOUT_MS);

	it("a recorded result of the same nonce but ANOTHER status is rewritten (R-B)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const miraAsideAbs = join(target.backupsDir, `replaced-${FIXED_STAMP}`, "characters", "mira.json");

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(await runHook(target, {
			now: () => FIXED_NOW,
			rename: async (from, to) => {
				if (to === miraAsideAbs) throw new Error("injected mid-swap failure");
				await rename(from, to);
			},
		}), "rolled-back");
		const resultPath = pendingRestoreResultPath(target.dataDir);
		// A foreign record: the same nonce, but it claims the swap applied.
		const recorded = await readResult(target);
		const foreign: PendingRestoreResult = { ...recorded, status: "applied", detail: null };
		await writeFile(resultPath, `${JSON.stringify(foreign, null, 2)}\n`, "utf-8");

		await writeMarker(target.dataDir, target.backupsDir, {
			...stagedMarker,
			staged: [...INCOMING_ITEMS],
			replacedDir: `replaced-${FIXED_STAMP}`,
			journal: INCOMING_ITEMS.map((item) => ({ path: item, kind: "swapped" as const })),
			swapRolledBack: true,
		});

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const second = expectStatus(await runHook(target, { now: () => LATER_NOW }), "rolled-back");
		// Rewritten fresh: the lie is gone, the record is the re-run's truth.
		const result = await readResult(target);
		expect(result.status).toBe("rolled-back");
		expect(result.finishedAt).toBe(LATER_NOW.toISOString());
		expect(second.finishedAt).toBe(LATER_NOW.toISOString());
	}, SLOW_TEST_TIMEOUT_MS);

	it("an applied re-run over a recorded applied result of the same nonce keeps its finishedAt (R-B)", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B", new Map([["characters/b-only.json", utf8('{"only":"B"}')]]));
		const stagedMarker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const savedMarkers: PendingRestoreMarker[] = [];

		// Run 1: the swap applies — the result records it at FIXED_NOW.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		expectStatus(await runHook(target, {
			now: () => FIXED_NOW,
			writeMarker: async (dataDir, backupsDir, savedMarker) => {
				savedMarkers.push(savedMarker);
				await writeMarker(dataDir, backupsDir, savedMarker);
			},
		}), "applied");
		const resultPath = pendingRestoreResultPath(target.dataDir);
		const bytesAfterRun1 = new Uint8Array(await readFile(resultPath));
		const last = savedMarkers.at(-1);
		expect(last?.swapCompleted).toBe(true);

		// The completed marker survives.
		await writeMarker(target.dataDir, target.backupsDir, last as PendingRestoreMarker);

		// Run 2 on a LATER clock: the file keeps its finishedAt.
		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const second = expectStatus(await runHook(target, { now: () => LATER_NOW }), "applied");
		expect(second.finishedAt).toBe(FIXED_NOW.toISOString());
		const bytesAfterRun2 = new Uint8Array(await readFile(resultPath));
		expect(Buffer.from(bytesAfterRun2).equals(Buffer.from(bytesAfterRun1))).toBe(true);
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a non-boolean completion field is a corrupt marker: refused and set aside, nothing moves", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const crafted: Record<string, unknown> = { ...marker, swapCompleted: "yes" };
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(crafted, null, 2)}\n`, "utf-8");
		const filesBefore = await fileHashes(target, [...target.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("corrupt_marker");
		// Set aside (RV-3b: no swap material stands on the disk) — a marker
		// this build does not understand never deletes, never blocks a whole
		// install.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		await setAsideMarkerName(target);
		// Nothing moved.
		expect(await fileHashes(target, [...target.files.keys()])).toEqual(filesBefore);
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-"))).toEqual([]);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("the changed-after-copy record (RV-6)", () => {
	const RECOVERY_ARCHIVE = "auto-2026-12-01T00-00-00-000Z.vtbackup";

	it("a non-boolean libraryChangedAfterCopy is a corrupt marker: refused and set aside, nothing moves", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageRecoveryInto(source, target, RECOVERY_ARCHIVE);
		const crafted: Record<string, unknown> = { ...marker, libraryChangedAfterCopy: "yes" };
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(crafted, null, 2)}
`, "utf-8");
		const filesBefore = await fileHashes(target, [...target.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "failed");
		expect(outcome.reason).toBe("corrupt_marker");
		// Set aside (RV-3b) — the record-shaped damage never deletes the file
		// and never blocks a whole install.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
		await setAsideMarkerName(target);
		// Nothing moved.
		expect(await fileHashes(target, [...target.files.keys()])).toEqual(filesBefore);
		expect((await readdir(target.backupsDir)).filter((name) => name.startsWith("replaced-"))).toEqual([]);
	}, SLOW_TEST_TIMEOUT_MS);

	it("a staged marker carrying the fact records it on the applied outcome beside the prior-install folder", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		const marker = await stageInstallInto(source, target);
		// The staging recorded the fact (its final snapshot was overtaken);
		// the marker on disk is rewritten exactly as the staging would have
		// written it.
		const crafted: Record<string, unknown> = { ...marker, libraryChangedAfterCopy: true };
		await writeFile(pendingRestoreMarkerPath(target.dataDir), `${JSON.stringify(crafted, null, 2)}
`, "utf-8");

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "applied");
		// The fact rides BESIDE the prior-install folder the record already
		// names — the write the copy may be missing survives exactly there.
		expect(outcome.libraryChangedAfterCopy).toBe(true);
		expect(outcome.movedAsideDir).not.toBeNull();
		expect(outcome.restorePoint).toBe(marker.restorePoint);
	}, SLOW_TEST_TIMEOUT_MS);

	it("an ordinary staging's applied outcome carries no fact", async () => {
		const source = await makeInstall("A");
		const target = await makeInstall("B");
		await stageInstallInto(source, target);

		releaseClosedDbHandles();
		await waitForSidecarsGone(target.dbPath);
		const outcome = expectStatus(await runHook(target), "applied");
		// Present exactly when true — absent on every clean copy (the field
		// policy of every optional-true record).
		expect(outcome.libraryChangedAfterCopy).toBeUndefined();
	}, SLOW_TEST_TIMEOUT_MS);
});

// ─── RV-3b_marker_launch — the damaged marker's launch rule ──────────────────
//
// A marker the hook cannot act on — a file that exists but cannot be read,
// content that does not parse, a shape or path the gate refuses — used to
// split three ways: a garbled one refused the whole start (the recovery
// screen) on an install where no swap had begun — the supervisor's fault F2
// of 2026-12-13 — while one that could not be read at all was treated as
// ABSENT, a silent start even where a swap may have begun. Since RV-3b the
// DISK decides (pending-restore-damaged-marker.ts): the swap's first disk
// effect is the replaced folder's creation (the hook's mkdir stands before
// the reconcile save and every move), a clean rollback removes that folder,
// and a completed swap names it on the recorded applied result — so "no
// unexplained replaced folder and a live database present" proves no swap
// began, the damaged file is set aside by a rename, the outcome is recorded,
// and the boot proceeds; anything unexplained keeps today's refusal. A live
// merge's aside folder carries a name of its own (`replaced-by-merge-<stamp>`,
// the owner's decision of 2026-12-23) and is never swap evidence — the scan
// reads `replaced-` names only.
describe("the damaged marker's launch rule (RV-3b)", () => {
	it("RV-3b (supervisor's fault F2, found 2026-12-13): a garbled marker on an intact install starts ordinarily — the damaged file is set aside by a rename and the outcome says the restore did not happen", async () => {
		const install = await makeInstall("A");
		const garbled = "{ this is not json";
		await writeFile(pendingRestoreMarkerPath(install.dataDir), garbled, "utf-8");
		const filesBefore = await fileHashes(install, [...install.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		const outcome = expectStatus(await runHook(install), "failed");
		expect(outcome.reason).toBe("corrupt_marker");
		// The damaged file is set aside — never deleted, never left at the
		// path the boot reads; its content survives byte for byte.
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(false);
		const setAsideName = await setAsideMarkerName(install);
		expect(await readFile(join(install.backupsDir, setAsideName), "utf-8")).toBe(garbled);
		// The recorded outcome says the restore did not happen and why — and
		// its technical detail NAMES the set-aside file, so the Data section
		// says where the damaged marker went (RV-3b's contract).
		const result = await readResult(install);
		expect(result.status).toBe("failed");
		expect(result.reason).toBe("corrupt_marker");
		expect(result.detail).toContain(`set aside as ${setAsideName}`);
		// The disk's liveness answer is null — the boot's own gate (the REAL
		// wrapper over the REAL hook and reader) proceeds instead of refusing.
		expect(await readLiveRestoreMarker(install.dataDir)).toBeNull();
		const { error, events } = await runBootWrapper(install);
		expect(error).toBeNull();
		// The NEXT start finds no marker at all: a quiet ordinary boot, no
		// restore event — this start's outcome rides the recorded result file.
		expect(events).toEqual([]);
		// Nothing else moved.
		expect(await fileHashes(install, [...install.files.keys()])).toEqual(filesBefore);
	}, SLOW_TEST_TIMEOUT_MS);

	it("RV-3b: the boot that sets the marker aside reports the recorded outcome and proceeds — the Data section sees the failed record at this very start", async () => {
		const install = await makeInstall("A");
		const garbled = "{ this is not json";
		await writeFile(pendingRestoreMarkerPath(install.dataDir), garbled, "utf-8");

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		// ONE call through the boot's own gate: the hook set-asides inside it,
		// the outcome event goes out, and the boot proceeds to the store open.
		const { error, events } = await runBootWrapper(install);
		expect(error).toBeNull();
		expect(events).toEqual([{ type: "pending-restore", status: "failed", reason: "corrupt_marker" }]);
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(false);
		await setAsideMarkerName(install);
		const result = await readResult(install);
		expect(result.status).toBe("failed");
		expect(result.reason).toBe("corrupt_marker");
	}, SLOW_TEST_TIMEOUT_MS);

	it("RV-3b: a marker file that exists but cannot be read (a directory standing at the marker path) is set aside the same way — never a silent no-marker start", async () => {
		const install = await makeInstall("A");
		await mkdir(pendingRestoreMarkerPath(install.dataDir), { recursive: true });

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		const outcome = await runHook(install);
		expect(outcome.status).toBe("failed");
		if (outcome.status === "no-marker") throw new Error("expected a recorded outcome, got no-marker");
		expect(outcome.reason).toBe("corrupt_marker");
		// The directory is renamed aside whole (a same-volume rename moves a
		// directory too), the path the boot reads is clear again.
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(false);
		const setAsideName = await setAsideMarkerName(install);
		expect(await stat(join(install.backupsDir, setAsideName)).then((entry) => entry.isDirectory())).toBe(true);
		expect(await readLiveRestoreMarker(install.dataDir)).toBeNull();
	}, SLOW_TEST_TIMEOUT_MS);

	it("RV-3b: the recorded applied outcome's own prior install does not hold the install hostage — one replaced folder the result names set-asides the damaged marker", async () => {
		const install = await makeInstall("A");
		await writeFile(pendingRestoreMarkerPath(install.dataDir), "{ this is not json", "utf-8");
		const priorName = await makeReplacedFolder(install, FIXED_STAMP);
		await writeAppliedResult(install, priorName);

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		const outcome = expectStatus(await runHook(install), "failed");
		expect(outcome.reason).toBe("corrupt_marker");
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(false);
		await setAsideMarkerName(install);
		expect(await readLiveRestoreMarker(install.dataDir)).toBeNull();
	}, SLOW_TEST_TIMEOUT_MS);

	it("RV-3b: a second replaced folder the recorded outcome does not name is unexplained swap material — refused and kept", async () => {
		const install = await makeInstall("A");
		await writeFile(pendingRestoreMarkerPath(install.dataDir), "{ this is not json", "utf-8");
		const priorName = await makeReplacedFolder(install, FIXED_STAMP);
		await writeAppliedResult(install, priorName);
		await makeReplacedFolder(install, "2026-12-05T12-00-00-000Z");

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		const outcome = expectStatus(await runHook(install), "failed");
		expect(outcome.reason).toBe("corrupt_marker");
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(true);
		expect(await readLiveRestoreMarker(install.dataDir)).not.toBeNull();
	}, SLOW_TEST_TIMEOUT_MS);

	// The owner's decision of 2026-12-23: a live merge's aside folder carries
	// a name of its own (`replaced-by-merge-<stamp>`), so the disk-truth scan
	// — which reads `replaced-` names only — never meets a merge's leftover
	// under the swap's name. A merge's folder standing alone (no recorded
	// applied restore names it — the merge writes no marker and holds every
	// write off while it runs) is NOT evidence that a swap began: the boot
	// sets the damaged marker aside and proceeds, exactly as on an intact
	// install, and the merge's folder survives untouched.
	it("RV-3b: a merge's aside folder standing alone is no evidence that a swap began — the damaged marker is set aside and the boot proceeds", async () => {
		const install = await makeInstall("A");
		const garbled = "{ this is not json";
		await writeFile(pendingRestoreMarkerPath(install.dataDir), garbled, "utf-8");
		const mergeAsideName = `replaced-by-merge-${FIXED_STAMP}`;
		await mkdir(join(install.backupsDir, mergeAsideName, "characters", "shared"), { recursive: true });
		await writeFile(join(install.backupsDir, mergeAsideName, "characters", "shared", "avatar.png"), "aside-by-merge", "utf-8");
		const filesBefore = await fileHashes(install, [...install.files.keys()]);

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		const outcome = expectStatus(await runHook(install), "failed");
		expect(outcome.reason).toBe("corrupt_marker");
		// The damaged file is set aside — the swap-evidence scan found nothing
		// in the merge's folder to hold the install hostage for.
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(false);
		await setAsideMarkerName(install);
		expect(await readLiveRestoreMarker(install.dataDir)).toBeNull();
		// The merge's aside folder survives the boot whole — never a sweep's
		// or a scan's food.
		expect(await readFile(join(install.backupsDir, mergeAsideName, "characters", "shared", "avatar.png"), "utf-8")).toBe("aside-by-merge");
		// Nothing else moved.
		expect(await fileHashes(install, [...install.files.keys()])).toEqual(filesBefore);
	}, SLOW_TEST_TIMEOUT_MS);

	it("RV-3b: a damaged marker beside a missing live database never starts — refused and kept (the swap may sit mid-move)", async () => {
		const install = await makeInstall("A");
		// The unreadable-at-all class: today this is a silent no-marker start
		// on an install whose database is GONE — the exact hole the finding
		// under RV-3b names. The missing database is doubt by itself.
		await mkdir(pendingRestoreMarkerPath(install.dataDir), { recursive: true });
		// The fixture's closed handle lingers until GC (the
		// releaseClosedDbHandles quirk) — the synchronous full GC is the
		// deterministic release, then the removal goes through.
		releaseClosedDbHandles();
		await rm(install.dbPath, { force: true });
		expect(await exists(install.dbPath)).toBe(false);

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		const outcome = await runHook(install);
		expect(outcome.status).toBe("failed");
		if (outcome.status === "no-marker") throw new Error("expected a recorded outcome, got no-marker");
		expect(outcome.reason).toBe("corrupt_marker");
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(true);
		expect(await readLiveRestoreMarker(install.dataDir)).not.toBeNull();
	}, SLOW_TEST_TIMEOUT_MS);

	it("RV-3b: a backups/ listing that cannot be read is doubt — the scan never turns a read error into 'no swap began'", async () => {
		// The one read error the scan can be driven into deterministically on
		// both CI OSes: `backups` standing as a plain FILE makes readdir fail
		// (ENOTDIR) while the live database is present, so the scan reaches
		// the listing with every other fact in its favour — the exact shape
		// the audit's F1 probe hunted for live (inconclusive there: bun opens
		// directories with FILE_FLAG_BACKUP_SEMANTICS, and an admin process
		// cannot be stripped of directory listing by an ACL).
		const dataRoot = await mkdtemp(join(tmpdir(), "vt-pending-restore-"));
		await writeFile(join(dataRoot, "vibe-tavern.db"), utf8("a database file"), "utf-8");
		await writeFile(join(dataRoot, "backups"), "not a directory", "utf-8");

		const evidence = await findSwapBeganEvidence({ dataDir: dataRoot, dbPath: join(dataRoot, "vibe-tavern.db"), log: () => {} });
		// Doubt, never a verdict: the boot keeps the damaged marker and
		// refuses through the recovery screen, exactly as for every other
		// read error inside the scan.
		expect(evidence).not.toBeNull();
		expect(evidence).toContain("the disk-truth scan failed");
	}, SLOW_TEST_TIMEOUT_MS);

	it("RV-3b: a set-aside rename that fails keeps the refusal of today — the marker stays and the boot refuses", async () => {
		const install = await makeInstall("A");
		await writeFile(pendingRestoreMarkerPath(install.dataDir), "{ this is not json", "utf-8");

		releaseClosedDbHandles();
		await waitForSidecarsGone(install.dbPath);
		const outcome = expectStatus(
			await runHook(install, {
				rename: async () => {
					throw new Error("injected set-aside rename failure");
				},
			}),
			"failed",
		);
		expect(outcome.reason).toBe("corrupt_marker");
		expect(await exists(pendingRestoreMarkerPath(install.dataDir))).toBe(true);
		expect(await readLiveRestoreMarker(install.dataDir)).not.toBeNull();
	}, SLOW_TEST_TIMEOUT_MS);
});
