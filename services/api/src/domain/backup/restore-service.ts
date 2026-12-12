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
 * retention (recovery-staging.ts since SU-12/A1). `listRestorableArchives`
 * is the recovery screen's list of what can be staged this way
 * (recovery-staging.ts). What keeps the user's data safe without the
 * restore point is the swap's own rule — it never deletes anything (every
 * current item is renamed aside first); see the pending-restore module
 * header for what its rollback loses without the archive.
 *
 * RV-4 (plan item 4, the owner's decisions of 2026-12-12): on the HEALTHY
 * running server the Data section's archive-list restore is staged the way
 * an uploaded replace is — validate in full, a fresh VERIFIED restore point
 * of the current state, retention, the marker last — through
 * `stageHealthyArchiveRestore` (recovery-staging.ts, beside the emergency
 * variant). The owner's rule bounds it: a restore point that cannot be
 * written or verified NEVER stops the restore — the marker then takes the
 * recovery variant's own form above, because that form means exactly this.
 * Both listed stagings name their source archive in the marker
 * (`sourceArchive`), and while a marker is live its named material — the
 * restore point AND the source archive — is spared by the retentions and
 * refused by the Data section's delete.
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
 * survives outside `backups/staging/`, and no marker is written. A raw
 * volume failure on any staging path leaves as RV-5b's NAMED `Storage`
 * DomainError (the ONE classifier, storage-errors.ts) — a full disk says
 * so, never a 500 and never the archive's fault.
 */

import { copyFile, link, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "@vibe-tavern/db";
import { storageErrorOrOriginal, type StatFreeBytes } from "./storage-errors.js";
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

// Retention and the backup-name patterns moved VERBATIM to
// restore-point-retention.ts (SU-12/A1: the failed-marker-write cleanup, the
// journal fallback and the list's vanished-file skip pushed this file over
// its 800-line cap) — re-exported so every importer keeps its path.
export { RESTORE_POINT_KEEP_COUNT, isReplacedDirName, isRestorePointName } from "./restore-point-retention.js";
import { RESTORE_POINT_KEEP_COUNT, isRestorePointName, retainRestorePoints } from "./restore-point-retention.js";
// The RECOVERY staging and the recovery screen's list moved VERBATIM to
// recovery-staging.ts (SU-12/A1: the same additions pushed this file over its
// 800-line cap; the recovery concern is one cohesive part) — re-exported so
// the recovery route and the tests keep their path. The single-flight
// staging flag stays HERE, shared by both stagers through the exported
// runStagingExclusive. RV-4 made that file the home of EVERYTHING that acts
// on an archive already in backups/: the healthy listed staging
// (stageHealthyArchiveRestore) and the ONE archive-name rule both stagings
// and the marker gate share (isRestorableArchiveName) live there beside it.
export {
	deleteRestorableArchive,
	isRestorableArchiveName,
	listRestorableArchives,
	stageHealthyArchiveRestore,
	stageRecoveryRestore,
	type DeleteRestorableArchiveInput,
	type RestorableArchive,
	type RestorableArchiveKind,
	type StageHealthyArchiveRestoreInput,
	type StageRecoveryRestoreInput,
	type StagedHealthyArchiveRestore,
	type StagedRecoveryRestore,
} from "./recovery-staging.js";
// The marker's file name and path derivation moved to
// pending-restore-marker-live.ts (RV-3: the liveness reader is a LEAF — the
// sweep and retention consume it, and this file imports both, so the
// derivation cannot stay here without a cycle) — re-exported so every
// importer keeps its path.
export { PENDING_RESTORE_MARKER_NAME, pendingRestoreMarkerPath } from "./pending-restore-marker-live.js";
import { PENDING_RESTORE_MARKER_NAME, pendingRestoreMarkerPath } from "./pending-restore-marker-live.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * How the staged set is applied at the next start. `replace` is BR-6's;
 * `merge` is BR-8's and widened this union additively (the seam both the
 * marker and the startup hook read).
 */
export type ReplaceRestoreMode = "replace" | "merge";

/**
 * The ONE conflict choice a merge marker carries for all its conflicts —
 * the engine's own policy type (backup-merge-apply.ts), aliased here so the
 * marker's shape owner and the gate share one source.
 */
export type MarkerMergeConflictPolicy = "keep-current" | "take-backup" | "keep-both";

/**
 * One media operation of a merge marker, derived by the merge staging from
 * the engine's media plan and applied by the startup hook:
 * - `entity-folder` — a whole entity media FOLDER (a character's folder keyed
 *   by its identity file, a persona's folder keyed by id): the hook moves the
 *   live folder at `toName` aside and the staged folder `fromName` into its
 *   place;
 * - `asset-file` — one flat legacy asset file (`assets/{id}.{ext}`): the
 *   same move-aside-then-in primitive, file granularity.
 * `folder` is a STORAGE_FOLDERS name; `fromName`/`toName` are single
 * directory-or-file segments (never paths) — the gate validates each.
 */
export interface PendingMergeMediaOp {
	readonly kind: "entity-folder" | "asset-file";
	readonly folder: "characters" | "personas" | "assets";
	/** The staged folder/file name inside the extraction's scope root. */
	readonly fromName: string;
	/** The live folder/file name under the data dir (fresh when re-id'd). */
	readonly toName: string;
}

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
	 *  rollback source when the swap fails. `null` ONLY together with
	 *  `origin: "recovery"`: that restore is staged exactly because the
	 *  current state could not be archived (the emergency recovery staging
	 *  always; a healthy listed restore since RV-4, when its restore-point
	 *  write failed). */
	readonly restorePoint: string | null;
	/** `recovery` — staged from an archive already in `backups/` while the
	 *  current state could not be archived: the emergency recovery staging
	 *  (SU-11/B, where the refused start is exactly the state that could not
	 *  be archived) and, since RV-4, a healthy listed restore whose
	 *  restore-point write failed (the owner's rule of 2026-12-12 — the
	 *  restore goes on without one and says so). Absent on every marker that
	 *  names a restore point. */
	readonly origin?: "recovery";
	/** The archive file NAME directly in `<dataDir>/backups/` this staging
	 *  was staged FROM (RV-4) — both listed stagings (the healthy one and
	 *  the recovery one) record it. Absent on an uploaded restore's marker
	 *  and on every marker written before this field existed. While the
	 *  marker is live the archive is protected material: retention spares it
	 *  and the Data section's delete refuses it (the user can re-stage it
	 *  when the swap fails). */
	readonly sourceArchive?: string;
	/** Merge only (BR-8): the ONE conflict choice this merge applies to every
	 *  conflict. Required on a merge marker (a merge without it is corrupt);
	 *  its presence on a replace marker is corrupt too. */
	readonly conflictPolicy?: MarkerMergeConflictPolicy;
	/** Merge only (BR-8): the media operations the hook applies after the
	 *  merged database swaps in — the merged DB alone is the marker's staged
	 *  DB item, and these ops carry the media of the inserted, overwritten
	 *  and re-id'd entities. A merge NEVER triggers the extras walk (it
	 *  touches only its own items); this list IS its items beyond the DB. */
	readonly mediaOps?: readonly PendingMergeMediaOp[];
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
	/** The swap journal — present once the swap has begun. ONE entry per
	 *  item path, carrying the item's CURRENT state: the intent (`pending`)
	 *  written before the item's first rename, the completed moves as they
	 *  land (`moved-aside`, `swapped`, `media-swapped`), and the undo as the
	 *  rollback completes it (`rolled-back`). The next start reconciles these
	 *  states against the files that are actually there before it moves or
	 *  removes anything, so a stale entry can never report success. */
	readonly journal?: readonly PendingRestoreJournalEntry[];
	/** Recorded by the hook's FINAL marker save once the swap loop AND the
	 *  extras walk have completed (SU-12/A1): a marker that outlives its own
	 *  completed swap (the removal is best-effort) makes the NEXT start move
	 *  nothing — no swap loop, no extras walk — straight to the result write
	 *  and the cleanup. Absent on every marker written before this field
	 *  existed: a marker without it resumes exactly as before. */
	readonly swapCompleted?: boolean;
	/** Recorded by the hook right after a CLEAN rollback finished (SU-12/A1
	 *  R5): a marker that outlives its own rollback (the removal is
	 *  best-effort) makes the NEXT start move NOTHING — the old install is
	 *  live — and the rolled-back result is written again from the marker's
	 *  facts. Absent on every marker written before this field existed.
	 *  A marker claiming BOTH records is a contradiction no hook writes. */
	readonly swapRolledBack?: boolean;
}

/**
 * One item's state in a running swap's journal. The entry is the item's
 * DURABLE INTENT as much as its record: `pending` is written to the marker
 * BEFORE the item's first rename, so a kill inside the item's first move
 * still leaves a marker that names the move and its copies — the resumed
 * run reconciles the intent against the files that are actually there
 * instead of trusting whichever entry happens to be last.
 */
export interface PendingRestoreJournalEntry {
	/** Data-dir-relative path with forward slashes. The database travels
	 *  under its snapshot name; a moved-aside DB sidecar is journaled under
	 *  the snapshot name plus the sidecar suffix. */
	readonly path: string;
	/** `pending` — the swap's INTENT for this item, written before its first
	 *  rename (no completed move is known yet; a merge media intent carries
	 *  `from`); `moved-aside` — the old content is aside, nothing in place
	 *  (a local extra's whole move, or a swap item's aside phase);
	 *  `swapped` — the staged content is in place, the old content aside;
	 *  `rolled-back` — the item's undo COMPLETED: the old content is back in
	 *  place (recorded by the rollback as it goes, so an interrupted rollback
	 *  is visible per item at the next start); `media-swapped` — a merge's
	 *  media op applied: the staged folder/file `from` (extraction-relative)
	 *  is in place at `path`, the old content aside. */
	readonly kind: "pending" | "moved-aside" | "swapped" | "rolled-back" | "media-swapped";
	/** Where the staged copy came from when it differs from `path` — a
	 *  re-id'd merge folder lands under a new name. Carried by
	 *  `media-swapped` and by a media op's `pending` intent (the undo's
	 *  rename-back needs it even before the op completes). */
	readonly from?: string;
	/** The staged content's fingerprint at the moment the item moved into
	 *  place (RV-2's completion verification): the byte size and the SHA-256
	 *  digest — of the file itself, or of a folder's sorted file manifest.
	 *  Carried by `swapped`/`media-swapped` entries the hook wrote; the
	 *  completion compares these numbers against the target's actual bytes,
	 *  so a resumed run verifies against the ORIGINAL staged copy even
	 *  though the extraction copy was consumed. Absent on entries written
	 *  before the field existed (those verify by presence). */
	readonly size?: number;
	readonly sha256?: string;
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
	/** The restore mode the user chose (`replace` stages here; `merge`
	 *  stages through merge-restore-staging.ts, which reuses the restore
	 *  point writer below). */
	readonly mode: ReplaceRestoreMode;
	/** The running VT version for the restore point's manifest (updater seam). */
	readonly vtVersion: string;
	/** The running install's journal reader (the adapter's seam, as in BR-5). */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** RV-5b: the free-space probe seam the validation and the restore
	 *  point's verify pass ask the volume through. Defaults to the ONE real
	 *  probe; a test answers "not enough". */
	readonly statFree?: StatFreeBytes;
	/** RV-5b test seam at the restore-point write's real boundary: defaults
	 *  to the ONE archive writer; a test throws the system's no-space error
	 *  here to pin the classification through the real staging. */
	readonly writeArchive?: (archive: ReadableStream<Uint8Array>, destination: string) => Promise<void>;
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

// pendingRestoreMarkerPath moved to pending-restore-marker-live.ts (imported
// and re-exported above with the marker's file name).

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
export async function runStagingExclusive<T>(staging: () => Promise<T>): Promise<T> {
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
		statFree: input.statFree,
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
		statFree: input.statFree,
		writeArchive: input.writeArchive,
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
	try {
		await writeMarker(dataDir, backupsDir, marker);
	} catch (error) {
		// SU-12/A1: the marker write sits outside every other cleanup, so its
		// failure removes what this call created — the validated extraction
		// (the swap will never consume it) and the `.tmp-` leftover — and
		// rethrows the ORIGINAL error (a volume failure leaves as RV-5b's
		// NAMED storage refusal, never a raw 500). On success nothing
		// changes: the extraction stays, the swap needs it.
		await removeFailedMarkerLeftovers(validated.extractionDir, backupsDir, input.log);
		throw storageErrorOrOriginal(error, pendingRestoreMarkerPath(dataDir));
	}

	input.log(
		`[backup] replace-restore staged: incoming upload ${input.uploadId}, restore point ${restorePointName} (retention removed ${removedByRetention.length})`,
	);
	return { restartRequired: true, mode: input.mode, restorePointName, nonce, removedByRetention };
}

// ─── The restore point ───────────────────────────────────────────────────────

/** The restore point writer's inputs — exported for the merge staging
 *  (merge-restore-staging.ts), which stages the SAME complete restore point
 *  (it is the rollback) before its marker. `statFree` and `writeArchive`
 *  are RV-5b's seams (the probe the verify pass asks through; the write
 *  boundary a test throws the system's no-space error at). */
export interface RestorePointDeps {
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
	readonly createdAt: Date;
	readonly vtVersion: string;
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	readonly statFree?: StatFreeBytes;
	readonly writeArchive?: (archive: ReadableStream<Uint8Array>, destination: string) => Promise<void>;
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
/**
 * Write the COMPLETE restore point of the current state (see the header):
 * snapshot → no scrubbing → data-dir walk → pack pump, through the landed
 * create pipeline; verified readable by BR-5's validator in the staging
 * tree; renamed to `pre-restore-<timestamp>.vtbackup` only when verified.
 * Exported for the merge staging (BR-8) — ONE restore-point writer.
 */
export async function writeRestorePoint(deps: RestorePointDeps): Promise<string> {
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
		await (deps.writeArchive ?? writeArchiveToFile)(created.archive, verifyArchivePath);
		await validateStagedBackup({
			archivePath: verifyArchivePath,
			stagingRoot: deps.stagingRoot,
			dataDir: deps.dataDir,
			readRunningMigrationJournal: deps.readRunningMigrationJournal,
			statFree: deps.statFree,
		});
		// The validator leaves the extraction on success — it was only the
		// read-back proof. Remove it, then the archive earns its real name.
		await rm(join(verifyDir, "extracted"), { recursive: true, force: true });
		await rename(verifyArchivePath, finalPath);
		return restorePointName;
	} catch (error) {
		// RV-5b: a raw volume failure anywhere on this path (the snapshot
		// copy, the pump sink, the rename) leaves as the NAMED storage
		// refusal — never an unnamed 500. The RV-4 skip consumes it exactly
		// like every other restore-point failure; a replace staging answers
		// it named. Everything that is not a volume failure stays itself.
		throw storageErrorOrOriginal(error, verifyArchivePath);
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

// ─── The marker ──────────────────────────────────────────────────────────────

/**
 * The failed-marker-write cleanup both stagers share (SU-12/A1): a marker
 * write that fails — on a full disk, the very situation recovery mode is for
 * — must not leave the validated extraction behind (nothing would ever sweep
 * or consume it) nor this call's own `.tmp-` marker leftover beside it. The
 * caller rethrows the ORIGINAL error.
 *
 * A removal that FAILS is logged with its path and error, never swallowed in
 * silence. `remove` is injectable so a test can force the failure
 * deterministically (the `link` seam's precedent on this same input); the
 * default is node's `rm`. The start-up staging sweep is the safety net ONLY
 * once the app starts normally — in recovery mode nothing sweeps these
 * paths, which is exactly why the cleanup and its log line exist.
 */
export async function removeFailedMarkerLeftovers(
	extractionRoot: string,
	backupsDir: string,
	log: AutoBackupLog,
	remove: typeof rm = rm,
): Promise<void> {
	try {
		await remove(extractionRoot, { recursive: true, force: true });
	} catch (error) {
		log(`[backup] the failed marker write's cleanup could not remove ${extractionRoot}`, error);
	}
	try {
		await remove(join(backupsDir, `.tmp-${PENDING_RESTORE_MARKER_NAME}`), { recursive: true, force: true });
	} catch (error) {
		log(`[backup] the failed marker write's cleanup could not remove the .tmp- marker leftover in ${backupsDir}`, error);
	}
}

/**
 * The extraction directory as a data-dir-relative forward-slash path — the
 * form the marker stores (a marker holding absolute paths would break if
 * the data dir ever moves). The validator's layout guard has already forced
 * the extraction inside the data dir; the guard below keeps that assumption
 * explicit instead of silently producing a `../` path.
 */
export function dataDirRelativePath(dataDir: string, absolutePath: string): string {
	const relativePath = relative(dataDir, absolutePath).split(sep).join("/");
	if (relativePath.length === 0 || relativePath.startsWith("..")) {
		throw internal("The staged extraction directory is not inside the data directory.");
	}
	return relativePath;
}

/**
 * Write the pending marker through the ONE atomic write (`writeFileAtomic`:
 * the `.tmp-` name, then the bounded-retry rename) — a crash mid-write can
 * never leave a plausible marker, and the retry absorbs the measured
 * Windows linger (SU-12/A3): the hook saves this marker many times within a
 * few milliseconds (each item's intent and each completed move and undo is
 * its own save, RV-2), each save REPLACING the marker the previous save
 * just wrote, whose own handle may still be open.
 *
 * Exported for the startup hook (BR-6/B), which rewrites the marker as the
 * swap progresses (the journal entries) through the same atomic write —
 * never a second marker writer.
 */
export async function writeMarker(dataDir: string, backupsDir: string, marker: PendingRestoreMarker): Promise<void> {
	const tempMarkerPath = join(backupsDir, `.tmp-${PENDING_RESTORE_MARKER_NAME}`);
	await writeFileAtomic(tempMarkerPath, pendingRestoreMarkerPath(dataDir), `${JSON.stringify(marker, null, 2)}\n`);
}
