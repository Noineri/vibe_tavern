/**
 * Replace-restore staging — the restore point and the pending marker
 * (DATA_BACKUP_RESTORE_PLAN BR-6, wave 4; the unit lands as four commits,
 * this is the staging commit).
 *
 * A replace restore (the user's «replace everything» choice, BR-10's i18n
 * copy) never touches live data while the server runs. This module
 * runs during a request and only ever writes inside the data dir's
 * already-excluded `backups/` tree; the live database is opened READ-ONLY at
 * most (inside the shared snapshot core). The swap itself belongs to the
 * NEXT start — a pending-restore hook that runs before any DB connection
 * opens, landing in the startup wiring (a later commit of this unit).
 *
 * The order, per the wave text:
 *   1. validate — the incoming staged upload is validated IN FULL by BR-5's
 *      validator before anything is written: a refused archive must never
 *      cost the user a restore point, and a failed validation writes nothing
 *      at all. The validator's staging-layout guard is also what refuses an
 *      untrusted upload id before any path is built from it (the id travels
 *      from the wire).
 *   2. the restore point — the CURRENT state, COMPLETE: the DB with secrets
 *      INCLUDED and traces INCLUDED plus every included data-dir file. It
 *      exists to lose nothing. Built by the landed create pipeline
 *      (`createVtBackup` with both checkboxes forced on — snapshot, no
 *      scrubbing, data-dir walk, shared pack pump), consumed by the landed
 *      writer (`writeArchiveToFile`) — never a forked writer.
 *   3. verified readable — the restore point is only a backup once BR-5's
 *      validator can read it back: every checksum, `PRAGMA integrity_check`,
 *      the schema comparison. The archive is written exactly where that
 *      validator accepts archives — inside BR-4's staging tree (its layout
 *      guard only ever extracts where the start-up sweep reaches) — verified
 *      IN PLACE, and only then renamed to its final
 *      `pre-restore-<timestamp>.vtbackup` name directly in `backups/`.
 *      Write-verify-rename: no copy of the archive is ever made, and a crash
 *      before the rename leaves only a staging directory the sweep removes.
 *   4. retention — only after the complete, verified write (the BR-3b
 *      order): the newest `RESTORE_POINT_KEEP_COUNT` restore points remain,
 *      oldest first; the only files this module ever deletes are files
 *      DIRECTLY in `backups/` whose WHOLE name matches the restore-point
 *      pattern — never a subdirectory, never a `.tmp-` file, never the
 *      automatic `auto-*.vtbackup` archives, never the updater's
 *      `pre-update-*.db`, never anything outside `backups/`.
 *   5. the marker, written LAST — a marker without a verified restore point
 *      would send the next start into a swap it could not roll back. Written
 *      under a `.tmp-` name and renamed into place, so a crash mid-write can
 *      never leave a plausible marker. The startup hook (the swap commit)
 *      reads it before any DB connection opens; with no marker the hook is a
 *      no-op.
 *
 * A marker that already exists is overwritten: the last staging intent wins.
 * The superseded intent's staged extraction dies in BR-4's start-up sweep,
 * and both intents' restore points are complete restore points of the same
 * live state, so nothing is lost — retention's job, not the marker's.
 *
 * The recovery variant (SU-11/B, owner decision 2026-12-07): when a start is
 * refused because the storage update cannot complete, the app's upload API
 * is not running — the only restore sources are the archives already in
 * `backups/`, and step 2's restore-point archive cannot be made BY
 * DEFINITION (the refused start is exactly the state that could not be
 * archived). `stageRecoveryRestore` stages such an archive: it is
 * hard-linked into the validator's staging layout (the original is never
 * moved, renamed or written; a filesystem without hard links gets a copy),
 * validated IN FULL by the same validator, and the marker is written with
 * `origin: "recovery"` and `restorePoint: null` — no restore point, no
 * retention. `listRestorableArchives` is the recovery screen's list of what
 * can be staged this way. What keeps the user's data safe without the
 * restore point is the swap's own rule — it never deletes anything (every
 * current item is renamed aside first); see the pending-restore module
 * header for what its rollback loses without the archive.
 *
 * One staging at a time, whichever stager runs: a second concurrent call (a
 * double-click on the replace action, or a second recovery staging) is a
 * named Conflict refusal, never two stagings writing markers past each
 * other (the `runAutomaticBackup` single-flight idiom, in its request-path
 * form: the refusal reaches the client).
 *
 * Failure contract: the validator's refusals propagate as their named
 * `DomainError`s (the route maps them); any staging-phase failure removes
 * the module's own verify directory and propagates — nothing half-written
 * survives outside `backups/staging/`, and no marker is written.
 */

import { copyFile, link, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { createVtBackup } from "./backup-service.js";
import {
	validateStagedBackup,
	type ReadRunningMigrationJournal,
	type RunningMigrationJournal,
	type ValidatedBackup,
} from "./backup-validator.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot, stagedUploadArchivePath } from "./upload-staging.js";
import { backupTimestamp, isAutoBackupName, writeArchiveToFile, type AutoBackupLog } from "./auto-backup-service.js";
import type { BackupManifestKind } from "./backup-manifest.js";
import { DomainError, conflict, internal, unprocessable, validation } from "../../shared/errors.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * How many restore points retention keeps. The plan's own agent proposal
 * (2026-09-30, shown to the owner without objection) — awaiting user
 * verification, like the automatic-backup defaults.
 */
export const RESTORE_POINT_KEEP_COUNT = 3;

/** The pending marker's file name, directly in `<dataDir>/backups/`. */
export const PENDING_RESTORE_MARKER_NAME = "pending-restore.json";

/**
 * The stamp of `backupTimestamp` (auto-backup-service.ts — ISO UTC with `:`
 * and `.` folded to `-`, so names sort chronologically), spelled ONCE here as
 * the pattern both of this unit's whole-name patterns are built from — never
 * a second spelling of the stamp.
 */
const BACKUP_TIMESTAMP_STAMP_PATTERN = "(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2})-(\\d{2})-(\\d{2})-(\\d{3})Z";

/**
 * The whole-name pattern of THIS unit's own restore-point files — the only
 * names retention may ever delete.
 */
const RESTORE_POINT_NAME_PATTERN = new RegExp(`^pre-restore-${BACKUP_TIMESTAMP_STAMP_PATTERN}\\.vtbackup$`);

/**
 * The whole-name pattern of THIS unit's own replaced folders — the names the
 * startup swap itself writes (`replaced-` plus the stamp). Exported as
 * {@link isReplacedDirName} for the marker gate, which must accept nothing
 * else (BR-6b/B).
 */
const REPLACED_DIR_NAME_PATTERN = new RegExp(`^replaced-${BACKUP_TIMESTAMP_STAMP_PATTERN}$`);

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * How the staged set is applied at the next start. `replace` is this unit;
 * merge is BR-8's and widens this union additively (the seam both the
 * marker and the startup hook read).
 */
export type ReplaceRestoreMode = "replace";

/** The pending-restore marker the startup hook consumes. */
export interface PendingRestoreMarker {
	/** Bumped when the marker's shape changes meaningfully. */
	readonly markerVersion: 1;
	readonly mode: ReplaceRestoreMode;
	/** The staged archive's kind — the db-only contract: the hook swaps the
	 *  DB alone and leaves every data file as it is. Absent on markers written
	 *  before this field existed; such markers predate any release and are
	 *  treated as `full`. */
	readonly kind?: BackupManifestKind;
	/** The staged upload the extraction belongs to (diagnostics; the hook
	 *  works from `extractionDir`). */
	readonly uploadId: string;
	/** The staged extraction directory, data-dir-relative with forward
	 *  slashes — `<dataDir>/backups/staging/<uploadId>/extracted/`. */
	readonly extractionDir: string;
	/** The data-dir root inside the extraction dir: "" for manifest archives,
	 *  the single top-level folder for a legacy data-dir zip. */
	readonly rootPrefix: string;
	/** The restore point's file NAME, directly in `<dataDir>/backups/` — the
	 *  rollback source when the swap fails. `null` ONLY on a recovery marker
	 *  (`origin: "recovery"`): that restore is staged exactly because the
	 *  current state could not be archived. */
	readonly restorePoint: string | null;
	/** `recovery` — staged from an archive already in `backups/` while the
	 *  app could not start (SU-11/B). Absent on every marker the restore
	 *  route writes. */
	readonly origin?: "recovery";
	/** Random value tying this marker to one staging attempt. */
	readonly nonce: string;
	/** When the staging completed (ISO UTC). */
	readonly stagedAt: string;
	/** The moved-aside folder's NAME under `<dataDir>/backups/` — present once
	 *  the swap has begun; the hook persists it before the first move so a
	 *  crash mid-swap resumes into the same folder. */
	readonly replacedDir?: string;
	/** The staged item list, persisted before the first move alongside the
	 *  folder name: once items start moving into place their extraction
	 *  copies are consumed, so the item and extras walks of a resumed run
	 *  must read the ORIGINAL set from here, never the current extraction. */
	readonly staged?: readonly string[];
	/** The swap journal — present once the swap has begun: each item recorded
	 *  as it completes, so the next start resumes or rolls back from here. */
	readonly journal?: readonly PendingRestoreJournalEntry[];
}

/** One completed item of a running swap, as the journal records it. */
export interface PendingRestoreJournalEntry {
	/** Data-dir-relative path with forward slashes. */
	readonly path: string;
	/** `swapped` — the staged content is in place, the old content aside;
	 *  `moved-aside` — a local extra moved aside (nothing moved into its
	 *  place). */
	readonly kind: "swapped" | "moved-aside";
}

export interface StageReplaceRestoreInput {
	/** The staged upload id (from the wire; the validator's layout guard
	 *  refuses anything that is not a direct staging child). */
	readonly uploadId: string;
	/** The install's data directory. */
	readonly dataDir: string;
	/**
	 * The live SQLite database file path, resolved by the caller from the
	 * runtime seam that opened the store (`VIBE_TAVERN_DB_PATH` honoured
	 * there) — never recomputed here.
	 */
	readonly dbPath: string;
	/** The restore mode the user chose. Only `replace` exists so far. */
	readonly mode: ReplaceRestoreMode;
	/** The running VT version for the restore point's manifest (updater seam). */
	readonly vtVersion: string;
	/** The running install's journal reader (the adapter's seam, as in BR-5). */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** Injected logger — the route's wiring owns the console. */
	readonly log: AutoBackupLog;
}

/** What the restore route answers when the staging completed. */
export interface StagedReplaceRestore {
	/** The restart requirement the UI turns into the non-dismissable
	 *  restart notice (BR-10's i18n copy). */
	readonly restartRequired: true;
	readonly mode: ReplaceRestoreMode;
	/** The restore point's file name, directly in `<dataDir>/backups/`. */
	readonly restorePointName: string;
	/** The marker's nonce (ties the answer to one staging attempt). */
	readonly nonce: string;
	/** Restore-point names retention removed, oldest first. */
	readonly removedByRetention: readonly string[];
}

// ─── Paths ───────────────────────────────────────────────────────────────────

/** The pending marker's absolute path for this install. */
export function pendingRestoreMarkerPath(dataDir: string): string {
	return join(dataDir, "backups", PENDING_RESTORE_MARKER_NAME);
}

/** The single-flight marker — see the module doc. Module-scoped on purpose:
 *  the install has exactly one stager caller per process (the restore route,
 *  and in recovery the restart screen's endpoint), and the check-and-set
 *  must run before the first await so a second call in the same tick
 *  deterministically sees it. */
let stagingInFlight = false;

/** One staging at a time, whichever stager the caller used: the
 *  check-and-set runs before the first await (see the flag's doc) and a
 *  second concurrent call is the named Conflict refusal, never two stagings
 *  writing markers past each other. */
async function runStagingExclusive<T>(staging: () => Promise<T>): Promise<T> {
	if (stagingInFlight) {
		throw conflict("A replace-restore staging is already in progress.", { reason: "staging_in_progress" });
	}
	stagingInFlight = true;
	try {
		return await staging();
	} finally {
		stagingInFlight = false;
	}
}

// ─── The staging ─────────────────────────────────────────────────────────────

/**
 * Stage one replace restore: validate the incoming upload, write and verify
 * the restore point, apply retention, write the marker last. Returns what
 * the route answers (`restartRequired: true`) — the swap itself happens at
 * the next start, out of this module.
 */
export async function stageReplaceRestore(input: StageReplaceRestoreInput): Promise<StagedReplaceRestore> {
	// The seam BR-8 widens: a mode the hook does not implement must never
	// reach the marker (the type narrows this at compile time; the value
	// arrives from the wire, so the boundary carries its own gate).
	if (input.mode !== "replace") {
		throw validation("This Vibe Tavern build only stages the replace restore mode.", {
			reason: "unsupported_restore_mode",
			mode: input.mode,
		});
	}
	return runStagingExclusive(() => stageChecked(input));
}

async function stageChecked(input: StageReplaceRestoreInput): Promise<StagedReplaceRestore> {
	const now = input.now ?? (() => new Date());
	const createdAt = now();
	const dataDir = resolve(input.dataDir);
	const dbPath = resolve(input.dbPath);
	const backupsDir = join(dataDir, "backups");
	const stagingRoot = backupStagingRoot(dataDir);

	// 1. The incoming archive, validated IN FULL before anything is written.
	const validated = await validateStagedBackup({
		archivePath: stagedUploadArchivePath(dataDir, input.uploadId),
		stagingRoot,
		dataDir,
		readRunningMigrationJournal: input.readRunningMigrationJournal,
	});

	// 2–3. The restore point: complete, verified readable, renamed into place.
	const restorePointName = await writeRestorePoint({
		dataDir,
		dbPath,
		backupsDir,
		stagingRoot,
		createdAt,
		vtVersion: input.vtVersion,
		readRunningMigrationJournal: input.readRunningMigrationJournal,
		now,
	});

	// 4. Retention — only after the complete, verified write.
	const removedByRetention = await retainRestorePoints(backupsDir, RESTORE_POINT_KEEP_COUNT, input.log);

	// 5. The marker, written LAST.
	const nonce = crypto.randomUUID();
	const marker: PendingRestoreMarker = {
		markerVersion: 1,
		mode: input.mode,
		// The db-only contract travels with the marker: the startup hook swaps
		// the DB alone for a db-only archive and moves extras aside only for a
		// full one. A legacy zip has no manifest — it IS the whole data dir, so
		// the full semantics.
		kind: validated.manifest === null ? "full" : validated.manifest.kind,
		uploadId: input.uploadId,
		extractionDir: dataDirRelativePath(dataDir, validated.extractionDir),
		rootPrefix: validated.rootPrefix,
		restorePoint: restorePointName,
		nonce,
		stagedAt: createdAt.toISOString(),
	};
	await writeMarker(dataDir, backupsDir, marker);

	input.log(
		`[backup] replace-restore staged: incoming upload ${input.uploadId}, restore point ${restorePointName} (retention removed ${removedByRetention.length})`,
	);
	return { restartRequired: true, mode: input.mode, restorePointName, nonce, removedByRetention };
}

// ─── The restore point ───────────────────────────────────────────────────────

interface RestorePointDeps {
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
	readonly createdAt: Date;
	readonly vtVersion: string;
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	readonly now: () => Date;
}

/**
 * Write the COMPLETE restore point of the current state: snapshot → no
 * scrubbing (keys and traces included) → data-dir walk → pack pump, through
 * the landed create pipeline; verified readable by BR-5's validator in the
 * staging tree; renamed to `pre-restore-<timestamp>.vtbackup` only when
 * verified. Any failure removes the verify directory and propagates — the
 * pump's own exit paths remove its temp snapshot.
 */
async function writeRestorePoint(deps: RestorePointDeps): Promise<string> {
	const stamp = backupTimestamp(deps.createdAt);
	const restorePointName = `pre-restore-${stamp}.vtbackup`;
	const finalPath = join(deps.backupsDir, restorePointName);
	if (await stat(finalPath).then(
		() => true,
		() => false,
	)) {
		// An existing file is never overwritten (the stamps are unique per
		// millisecond, so a collision means two stagings raced the same tick —
		// the single-flight lock above makes that unreachable in production).
		throw new Error(`a restore point named ${restorePointName} already exists`);
	}
	// The verify directory is a server-generated UUID staging dir, so the
	// archive sits exactly where BR-5's validator accepts archives (its layout
	// guard only ever extracts inside BR-4's sweep reach).
	const verifyDir = join(deps.stagingRoot, crypto.randomUUID());
	await mkdir(verifyDir, { recursive: true });
	const verifyArchivePath = join(verifyDir, STAGED_ARCHIVE_NAME);
	try {
		const created = await createVtBackup({
			dataDir: deps.dataDir,
			dbPath: deps.dbPath,
			// COMPLETE: the restore point exists to lose nothing.
			secretsIncluded: true,
			tracesIncluded: true,
			vtVersion: deps.vtVersion,
			now: deps.now,
		});
		await writeArchiveToFile(created.archive, verifyArchivePath);
		await validateStagedBackup({
			archivePath: verifyArchivePath,
			stagingRoot: deps.stagingRoot,
			dataDir: deps.dataDir,
			readRunningMigrationJournal: deps.readRunningMigrationJournal,
		});
		// The validator leaves the extraction on success — it was only the
		// read-back proof. Remove it, then the archive earns its real name.
		await rm(join(verifyDir, "extracted"), { recursive: true, force: true });
		await rename(verifyArchivePath, finalPath);
		return restorePointName;
	} finally {
		// Success or failure: nothing of the verify run may linger (best-effort
		// — a failed removal here must not mask the original outcome; BR-4's
		// start-up sweep is the safety net).
		try {
			await rm(verifyDir, { recursive: true, force: true });
		} catch {
			// The start-up sweep removes the directory later.
		}
	}
}

// ─── Retention ───────────────────────────────────────────────────────────────

/** True when this whole name is one of THIS unit's restore-point files —
 *  exported for the startup hook's marker gate, which reuses the one
 *  pattern instead of restating it. */
export function isRestorePointName(name: string): boolean {
	return RESTORE_POINT_NAME_PATTERN.test(name);
}

/** True when this whole name is one of THIS unit's replaced folders — the
 *  name the startup swap itself writes (`replaced-` plus the stamp of
 *  `backupTimestamp`, the ONE spelling above). Exported for the marker
 *  gate: a marker naming any other folder shape is a crafted marker (BR-6b/B). */
export function isReplacedDirName(name: string): boolean {
	return REPLACED_DIR_NAME_PATTERN.test(name);
}

/** Parse THIS unit's own name pattern; null for anything else. */
function parseRestorePointTimestamp(name: string): number | null {
	const match = RESTORE_POINT_NAME_PATTERN.exec(name);
	if (match === null) return null;
	const [, year, month, day, hour, minute, second, ms] = match;
	return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number(ms));
}

/**
 * Delete restore points, oldest first, until keepCount remain.
 *
 * fork #1 of services/api/src/domain/backup/auto-backup-service.ts
 * (retainAutomaticBackups) — the same whole-name-pattern deletion contract,
 * this unit's own pattern and log prefix. Only files DIRECTLY in backups/
 * whose WHOLE name matches the restore-point pattern are ever considered —
 * never a subdirectory, never a `.tmp-` file, never the automatic
 * `auto-*.vtbackup` archives, never the updater's `pre-update-*.db`, never
 * anything outside backups/. A per-file delete failure is logged and the
 * walk continues — retention is best-effort after a complete, verified
 * write.
 */
async function retainRestorePoints(backupsDir: string, keepCount: number, log: AutoBackupLog): Promise<string[]> {
	const dirents = await readdir(backupsDir, { withFileTypes: true });
	const restorePoints: Array<{ name: string; timestamp: number }> = [];
	for (const dirent of dirents) {
		if (!dirent.isFile()) continue;
		const timestamp = parseRestorePointTimestamp(dirent.name);
		if (timestamp !== null) restorePoints.push({ name: dirent.name, timestamp });
	}
	// Timestamps are unique within the pattern (same stamp = same name), so
	// ordering by them is total; the fixed-width stamp also makes the lexical
	// order the chronological one.
	restorePoints.sort((a, b) => a.timestamp - b.timestamp);
	const removed: string[] = [];
	let excess = restorePoints.length - keepCount;
	for (const restorePoint of restorePoints) {
		if (excess <= 0) break;
		excess -= 1;
		try {
			await rm(join(backupsDir, restorePoint.name), { force: true });
			removed.push(restorePoint.name);
		} catch (error) {
			log(`[backup] restore-point retention could not remove ${restorePoint.name}`, error);
		}
	}
	return removed;
}

// ─── The marker ──────────────────────────────────────────────────────────────

/**
 * The extraction directory as a data-dir-relative forward-slash path — the
 * form the marker stores (a marker holding absolute paths would break if
 * the data dir ever moves). The validator's layout guard has already forced
 * the extraction inside the data dir; the guard below keeps that assumption
 * explicit instead of silently producing a `../` path.
 */
function dataDirRelativePath(dataDir: string, absolutePath: string): string {
	const relativePath = relative(dataDir, absolutePath).split(sep).join("/");
	if (relativePath.length === 0 || relativePath.startsWith("..")) {
		throw internal("The staged extraction directory is not inside the data directory.");
	}
	return relativePath;
}

/**
 * Write the pending marker under a `.tmp-` name and rename it into place —
 * a crash mid-write can never leave a plausible marker.
 *
 * Exported for the startup hook (BR-6/B), which rewrites the marker as the
 * swap progresses (the journal entries) through the same atomic write —
 * never a second marker writer.
 */
export async function writeMarker(dataDir: string, backupsDir: string, marker: PendingRestoreMarker): Promise<void> {
	const tempMarkerPath = join(backupsDir, `.tmp-${PENDING_RESTORE_MARKER_NAME}`);
	await Bun.write(tempMarkerPath, `${JSON.stringify(marker, null, 2)}\n`);
	await rename(tempMarkerPath, pendingRestoreMarkerPath(dataDir));
}

// ─── The recovery staging (SU-11/B) ──────────────────────────────────────────

/** One restorable archive's kind on the recovery screen's list. */
export type RestorableArchiveKind = "auto-backup" | "pre-restore" | "other";

export interface RestorableArchive {
	readonly name: string;
	readonly size: number;
	/** The file's modification time, ISO UTC. */
	readonly modifiedAt: string;
	readonly kind: RestorableArchiveKind;
}

export interface StageRecoveryRestoreInput {
	/** The archive's file NAME, directly in `<dataDir>/backups/` — it comes
	 *  from the wire. */
	readonly archiveName: string;
	/** The install's data directory. */
	readonly dataDir: string;
	/** The running install's journal reader (the validator's seam, as in
	 *  BR-5) — before the store exists it reads the database FILE. */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** Injected logger — the caller's wiring owns the console. */
	readonly log: AutoBackupLog;
	/** The hard-link seam — the staging puts the archive into the validator's
	 *  layout with a hard link (same volume: no time, no disk space) and
	 *  copies when that fails. Injectable for tests; defaults to node's
	 *  `link`. */
	readonly link?: (existingPath: string, newPath: string) => Promise<void>;
}

export interface StagedRecoveryRestore {
	readonly archiveName: string;
	/** `full` or `db-only` — the staged archive's kind; a legacy zip without
	 *  a manifest is `full`. */
	readonly kind: BackupManifestKind;
	/** The archive's own `createdAt` from its manifest; null for a legacy
	 *  zip. */
	readonly createdAt: string | null;
	/** The marker's nonce (ties the answer to one staging attempt). */
	readonly nonce: string;
}

/**
 * Stage ONE recovery restore from an archive already in `backups/` while the
 * app cannot start: no restore point is written (it cannot be — see the
 * module header), the archive is hard-linked into the validator's layout,
 * validated IN FULL, and the marker is written LAST. The swap itself happens
 * at the next start, out of this module. Each step refuses before the next
 * one writes; a refusal below removes the staging directory this call
 * created and leaves no marker.
 */
export async function stageRecoveryRestore(input: StageRecoveryRestoreInput): Promise<StagedRecoveryRestore> {
	// Step 1 refuses before step 2: a bad name never even looks at the
	// single-flight flag.
	assertRestorableArchiveName(input.archiveName);
	return runStagingExclusive(() => stageRecoveryChecked(input));
}

/**
 * The archive-name gate (step 1): a plain file name directly in
 * `<dataDir>/backups/` — non-empty, no separators, no NUL, never `.`/`..`,
 * never a `.tmp-` temp file (a temp file is never a restore source), always
 * ending in `.vtbackup`. Anything else is the named validation refusal.
 */
function assertRestorableArchiveName(archiveName: string): void {
	if (
		archiveName.length === 0 ||
		archiveName.includes("/") ||
		archiveName.includes("\\") ||
		archiveName.includes("\0") ||
		archiveName === "." ||
		archiveName === ".." ||
		archiveName.startsWith(".tmp-") ||
		!archiveName.endsWith(".vtbackup")
	) {
		throw validation("The archive must be a .vtbackup file directly in the backups folder.", {
			reason: "invalid_archive_name",
		});
	}
}

async function stageRecoveryChecked(input: StageRecoveryRestoreInput): Promise<StagedRecoveryRestore> {
	const now = input.now ?? (() => new Date());
	const createdAt = now();
	const dataDir = resolve(input.dataDir);
	const backupsDir = join(dataDir, "backups");
	const stagingRoot = backupStagingRoot(dataDir);

	// 3. The file — must exist and be a regular file. This refusal happens
	// before the staging directory is created.
	const sourcePath = join(backupsDir, input.archiveName);
	const sourceStat = await stat(sourcePath).catch(() => null);
	if (sourceStat === null || !sourceStat.isFile()) {
		throw new DomainError({
			kind: "NotFound",
			resource: "Backup archive",
			message: "No archive with this name exists in the backups folder.",
			details: { reason: "archive_not_found" },
		});
	}

	// 4. Reachable for the validator — the validator accepts an archive only
	// at `<stagingRoot>/<uploadId>/archive.vtbackup` (its layout guard), so
	// this call creates that directory (a fresh UUID upload id) and puts the
	// archive there as a HARD LINK to the original (same volume: no time, no
	// disk space — disk space is often the very reason the start was
	// refused). A filesystem without hard links gets a copy. The ORIGINAL
	// archive is never moved, renamed or written.
	const uploadId = crypto.randomUUID();
	const stagingDir = join(stagingRoot, uploadId);
	await mkdir(stagingDir, { recursive: true });
	let validated: ValidatedBackup;
	try {
		const stagedArchivePath = join(stagingDir, STAGED_ARCHIVE_NAME);
		try {
			await (input.link ?? link)(sourcePath, stagedArchivePath);
		} catch {
			// No hard links here: the copy costs the disk space the link would
			// have saved — the original is still never moved or written.
			await copyFile(sourcePath, stagedArchivePath);
		}

		// 5. Validated IN FULL, before anything is written: checksums,
		// integrity check, the schema comparison — the validator's refusals
		// propagate as their named DomainErrors. The CURRENT database is
		// exactly the thing that may be damaged in recovery mode, so its two
		// failure modes are named for what they are (the wrapper below),
		// never "the backup's schema is newer".
		validated = await validateStagedBackup({
			archivePath: stagedArchivePath,
			stagingRoot,
			dataDir,
			readRunningMigrationJournal: recoveryJournalReader(input.readRunningMigrationJournal),
		});
	} catch (error) {
		// 6. Nothing lingers on a refusal: the staging directory this call
		// created (the link or copy, the extraction) is removed, and no
		// marker exists. Best-effort — BR-4's start-up sweep is the net.
		await rm(stagingDir, { recursive: true, force: true }).catch(() => {
			// The start-up sweep removes whatever survived.
		});
		throw error;
	}

	// 7. The marker, written LAST — the recovery variant: the manifest's
	// kind (`full` for a legacy zip), `origin: "recovery"`,
	// `restorePoint: null`. An existing marker is overwritten: the last
	// staging intent wins, exactly as on the route.
	const nonce = crypto.randomUUID();
	const kind = validated.manifest === null ? "full" : validated.manifest.kind;
	const marker: PendingRestoreMarker = {
		markerVersion: 1,
		mode: "replace",
		kind,
		origin: "recovery",
		uploadId,
		extractionDir: dataDirRelativePath(dataDir, validated.extractionDir),
		rootPrefix: validated.rootPrefix,
		restorePoint: null,
		nonce,
		stagedAt: createdAt.toISOString(),
	};
	await writeMarker(dataDir, backupsDir, marker);

	// 8. No retention runs here — no restore point was written, so there is
	// nothing to retain. One log line:
	input.log(
		`[backup] recovery restore staged: ${input.archiveName} (${kind}) — no restore-point archive: the current state could not be archived, the replaced folder will be its only copy`,
	);
	return {
		archiveName: input.archiveName,
		kind,
		createdAt: validated.manifest === null ? null : validated.manifest.createdAt,
		nonce,
	};
}

/**
 * The recovery staging's journal reader: the validator consults the running
 * journal only when the archive carries a schema version to compare, so
 * being called at all means the comparison is needed — and then the CURRENT
 * database's two failure modes are named for what they are: the read
 * throws, or it answers `lastCreatedAt: null` (no readable migration
 * journal). A user whose database file is damaged must see THAT, never "the
 * backup's schema is newer".
 */
function recoveryJournalReader(read: ReadRunningMigrationJournal): ReadRunningMigrationJournal {
	return async (): Promise<RunningMigrationJournal> => {
		let journal: RunningMigrationJournal;
		try {
			journal = await read();
		} catch (error) {
			throw unprocessable("The current database's migration journal could not be read for the schema comparison.", {
				reason: "running_journal_unreadable",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
		if (journal.lastCreatedAt === null) {
			throw unprocessable("The current database's migration journal could not be read for the schema comparison.", {
				reason: "running_journal_unreadable",
			});
		}
		return journal;
	};
}

// ─── The recovery screen's list (SU-11/B) ────────────────────────────────────

/**
 * Every `.vtbackup` FILE directly in `<dataDir>/backups/`, newest first —
 * NOT validated here (that streams the whole archive); the chosen one is
 * validated in full when it is staged ({@link stageRecoveryRestore}). An
 * absent backups folder is an empty list. A directory named `x.vtbackup` is
 * not a backup, a `.tmp-` temp file is never a restore source, and nothing
 * but a `.vtbackup` name is listed.
 */
export async function listRestorableArchives(dataDir: string): Promise<RestorableArchive[]> {
	const backupsDir = join(resolve(dataDir), "backups");
	const rootStat = await stat(backupsDir).catch(() => null);
	if (rootStat === null || !rootStat.isDirectory()) return [];
	const dirents = await readdir(backupsDir, { withFileTypes: true });
	const archives: RestorableArchive[] = [];
	for (const dirent of dirents) {
		if (!dirent.isFile()) continue;
		if (!dirent.name.endsWith(".vtbackup")) continue;
		if (dirent.name.startsWith(".tmp-")) continue;
		const entryStat = await stat(join(backupsDir, dirent.name));
		archives.push({
			name: dirent.name,
			size: entryStat.size,
			modifiedAt: entryStat.mtime.toISOString(),
			// The kind is read from the name — through the ONE pattern in each
			// owning module, never a restated regex. Anything else (the storage
			// update's own restore point included) is `other`: which archive is
			// THE restore point of this failure is the recovery status's
			// knowledge (an earlier unit carries the path), not a name rule.
			kind: isAutoBackupName(dirent.name) ? "auto-backup" : isRestorePointName(dirent.name) ? "pre-restore" : "other",
		});
	}
	// Newest first, then by name — a total, filesystem-independent order.
	archives.sort((a, b) => {
		if (a.modifiedAt !== b.modifiedAt) return a.modifiedAt < b.modifiedAt ? 1 : -1;
		return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
	});
	return archives;
}
