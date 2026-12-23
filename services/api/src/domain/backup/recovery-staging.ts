/**
 * The RECOVERY staging and the recovery screen's list (SU-11/B) — moved
 * VERBATIM from restore-service.ts (SU-12/A1: the failed-marker-write
 * cleanup, the journal fallback and the list's vanished-file skip pushed that
 * file over its 800-line arch-gate cap; the recovery concern is one cohesive
 * part; RV-6 moved the list itself one file further, to
 * restorable-archive-list.ts, when the healthy staging's freshness pass
 * pushed THIS file over the same cap — re-exported here, so every path
 * keeps). The single-flight staging flag stays SHARED: both stagers run
 * through `runUnderRestoreHold`, imported from restore-service.ts where the
 * one module-level flag lives — one staging at a time, whichever stager runs.
 * The public names keep their path: restore-service.ts re-exports them, so
 * the recovery route and the tests are untouched.
 *
 * RV-4 (DATA_BACKUP_RESTORE_PLAN wave 9): everything that acts on an archive
 * already in `backups/` lives here, and both listed stagings share ONE
 * implementation of each step — the archive-name rule
 * (`isRestorableArchiveName`, consumed by the marker gate too), the
 * materialize-and-validate middle (the link-or-copy into the validator's
 * layout, the full validation, the staging-dir cleanup on a refusal), the
 * journal fallback, and the marker write. `stageRecoveryRestore` stays the
 * EMERGENCY staging (no restore point by definition: the refused start is
 * exactly the state that could not be archived);
 * `stageHealthyArchiveRestore` is the healthy server's listed staging —
 * validate in full, a fresh VERIFIED restore point of the current state
 * through the ONE writer, retention, the marker last — where the owner's
 * rule of 2026-12-12 applies: a restore point that cannot be made never
 * stops the restore, and the marker then takes the recovery variant's own
 * form (`origin: "recovery"`, `restorePoint: null`). Both stagings name
 * their source archive in the marker, and the Data section's delete refuses
 * an archive a live pending-restore marker still names.
 */

import { copyFile, link, mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
	validateStagedBackup,
	type ReadRunningMigrationJournal,
	type RunningMigrationJournal,
	type ValidatedBackup,
} from "./backup-validator.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "./upload-staging.js";
import { backupTimestamp, type AutoBackupLog } from "./auto-backup-service.js";
import type { BackupManifestKind } from "./backup-manifest.js";
import { planPortraitReplace } from "./portrait-restore-plan.js";
import { storageErrorOrOriginal, type StatFreeBytes } from "./storage-errors.js";
import { DomainError, conflict, unprocessable, validation } from "../../shared/errors.js";
import {
	dataDirRelativePath,
	removeFailedMarkerLeftovers,
	pendingRestoreMarkerPath,
	runUnderRestoreHold,
	writeMarker,
	writeRestorePoint,
	type PendingRestoreMarker,
} from "./restore-service.js";
import { ensureRestorePointCopyFresh } from "./restore-point-writer.js";
import { RESTORE_POINT_KEEP_COUNT, retainRestorePoints } from "./restore-point-retention.js";
import { beginRestoreProgress, beginStagingPhase, endRestoreProgress, reportStagingShare, reportStagingStep, RESTORE_PROGRESS_STEPS } from "./restore-progress.js";
import { readLiveDbStamp, type ReadLiveDbStamp } from "./live-db-stamp.js";
import { readLiveRestoreMarker } from "./pending-restore-marker-live.js";

// The recovery screen's list (the types + listRestorableArchives) moved
// VERBATIM to restorable-archive-list.ts (RV-6: the healthy staging's
// freshness pass pushed this file over its 800-line arch-gate cap; the
// read-only list is one cohesive part) — re-exported so the routes, the
// adapters and the tests keep their path.
export {
	listRestorableArchives,
	type RestorableArchive,
	type RestorableArchiveKind,
} from "./restorable-archive-list.js";

// ─── The recovery staging (SU-11/B) ──────────────────────────────────────────

export interface StageRecoveryRestoreInput {
	/** The archive's file NAME, directly in `<dataDir>/backups/` — it comes
	 *  from the wire. */
	readonly archiveName: string;
	/** The install's data directory. */
	readonly dataDir: string;
	/** The running install's journal reader (the validator's seam, as in
	 *  BR-5) — before the store exists it reads the database FILE. */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** The application's OWN migration journal (SU-12/A1, the owner's
	 *  decision of 2026-12-08): when the current database cannot give its
	 *  journal — a damaged file is exactly what recovery mode is for — the
	 *  copy is compared with this instead of refusing. Supplied by the
	 *  recovery wiring beside `readRunningMigrationJournal`. */
	readonly readApplicationMigrationJournal: ReadRunningMigrationJournal;
	/** RV-5b: the free-space probe seam the validation asks the volume
	 *  through. Defaults to the ONE real probe; a test answers "not
	 *  enough". */
	readonly statFree?: StatFreeBytes;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** Injected logger — the caller's wiring owns the console. */
	readonly log: AutoBackupLog;
	/** The hard-link seam — the staging puts the archive into the validator's
	 *  layout with a hard link (same volume: no time, no disk space) and
	 *  copies when that fails. Injectable for tests; defaults to node's
	 *  `link`. */
	readonly link?: (existingPath: string, newPath: string) => Promise<void>;
	/** The removal seam for the failed-marker-write cleanup — injectable so a
	 *  test can force a removal failure deterministically (no race, no real
	 *  holder); defaults to node's `rm`. */
	readonly rm?: typeof rm;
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
	// OF-13: the preparation's progress record — the recovery staging's own
	// operation kind, so a page watching the recovery screen sees the same
	// step facts. The declared list is what THIS staging runs: the
	// validation's three steps (no merge analysis — materializeAndValidate
	// supplies no currentDbPath), then the marker alone (no restore point and
	// no retention — they cannot be made, the recovery contract). A begin
	// refused leaves the running record alone.
	const tracked = beginRestoreProgress({
		operation: "recovery",
		mode: "replace",
		steps: [RESTORE_PROGRESS_STEPS.extract, RESTORE_PROGRESS_STEPS.checks, RESTORE_PROGRESS_STEPS.database, RESTORE_PROGRESS_STEPS.marker],
	});
	try {
		return await runUnderRestoreHold(() => stageRecoveryChecked(input));
	} finally {
		if (tracked) endRestoreProgress();
	}
}

/**
 * The archive-name rule (step 1): a plain file name directly in
 * `<dataDir>/backups/` — non-empty, no separators, no NUL, never `.`/`..`,
 * never a `.tmp-` temp file (a temp file is never a restore source), always
 * ending in `.vtbackup`. THE ONE spelling of the rule, shared by both listed
 * stagings' step-1 refusals and the marker gate's `sourceArchive` validation
 * (RV-4) — never restated.
 */
export function isRestorableArchiveName(archiveName: string): boolean {
	return (
		archiveName.length > 0 &&
		!archiveName.includes("/") &&
		!archiveName.includes("\\") &&
		!archiveName.includes("\0") &&
		archiveName !== "." &&
		archiveName !== ".." &&
		!archiveName.startsWith(".tmp-") &&
		archiveName.endsWith(".vtbackup")
	);
}

/** The named validation refusal form of the ONE name rule. */
function assertRestorableArchiveName(archiveName: string): void {
	if (!isRestorableArchiveName(archiveName)) {
		throw validation("The archive must be a .vtbackup file directly in the backups folder.", {
			reason: "invalid_archive_name",
		});
	}
}

/**
 * The path of an archive named on the wire, directly in
 * `<dataDir>/backups/` — the ONE derivation both consumers of a wire archive
 * name share (the stagings' step 3 and the delete).
 */
function restorableArchivePath(dataDir: string, archiveName: string): string {
	return join(resolve(dataDir), "backups", archiveName);
}

/** The named NotFound both wire-name consumers answer for a name that is not
 *  a regular archive file directly in `backups/` (an unknown name, or a
 *  directory named `x.vtbackup`). */
function restorableArchiveNotFound(): DomainError {
	return new DomainError({
		kind: "NotFound",
		resource: "Backup archive",
		message: "No archive with this name exists in the backups folder.",
		details: { reason: "archive_not_found" },
	});
}

/**
 * The journal comparison's fallback wrapper (SU-12/A1, the owner's decision
 * of 2026-12-08), used by BOTH listed stagings: the validator consults the
 * running journal only when the archive carries a schema version to compare,
 * so being called at all means the comparison is needed. The current
 * database's two failure modes — the read throws, or it answers
 * `lastCreatedAt: null` (no readable migration journal) — no longer refuse
 * outright: the comparison falls back to the APPLICATION's own migrations
 * (on the healthy server the adapter rides this fallback along exactly as
 * the recovery wiring supplies it). Only a fallback that fails too keeps the
 * named `running_journal_unreadable` refusal, as it is today.
 */
function fallbackJournalReader(
	read: ReadRunningMigrationJournal,
	readApplicationMigrationJournal: ReadRunningMigrationJournal,
	log: AutoBackupLog,
): ReadRunningMigrationJournal {
	return async (): Promise<RunningMigrationJournal> => {
		let journal: RunningMigrationJournal;
		try {
			journal = await read();
		} catch (error) {
			return await readFallbackJournal(
				unprocessable("The current database's migration journal could not be read for the schema comparison.", {
					reason: "running_journal_unreadable",
					detail: error instanceof Error ? error.message : String(error),
				}),
				readApplicationMigrationJournal,
				log,
			);
		}
		if (journal.lastCreatedAt === null) {
			return await readFallbackJournal(
				unprocessable("The current database's migration journal could not be read for the schema comparison.", {
					reason: "running_journal_unreadable",
				}),
				readApplicationMigrationJournal,
				log,
			);
		}
		return journal;
	};
}

/**
 * The comparison's fallback (SU-12/A1): answer the application's own
 * migrations, or — when the fallback itself fails — rethrow the
 * current-database refusal exactly as it stood (the detail names the current
 * database's failure; the fallback's own error adds nothing the user could
 * act on). One log line names that the fallback was used.
 */
async function readFallbackJournal(
	currentDbRefusal: DomainError,
	readApplicationMigrationJournal: ReadRunningMigrationJournal,
	log: AutoBackupLog,
): Promise<RunningMigrationJournal> {
	try {
		const journal = await readApplicationMigrationJournal();
		log("[backup] the current database's migration journal was unreadable — the copy is compared with the application's own migrations");
		return journal;
	} catch (fallbackError) {
		// The fallback's own error is the developer's ONLY trace of why the
		// user was refused (the screen tells her to write to the developer) —
		// it is logged here before the refusal answers. The refusal itself
		// stays `running_journal_unreadable` with the CURRENT database's
		// failure as its detail, exactly as before.
		log(
			`[backup] the application's own migration journal could not be read either: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}`,
			fallbackError,
		);
		throw currentDbRefusal;
	}
}

/** What the shared materialize-and-validate middle hands its caller: the
 *  staging directory THIS call created (the upload dir — the marker write's
 *  failed-cleanup scope) and the fully validated archive. */
interface MaterializedValidatedArchive {
	readonly uploadId: string;
	readonly stagingDir: string;
	readonly validated: ValidatedBackup;
}

/**
 * The shared middle of both listed stagings (steps 3–6 of the recovery
 * original — ONE implementation each, never a fork): the file must exist and
 * be a regular file (ONE path derivation and ONE existence gate, shared with
 * the Data section's delete below — the refusal happens before the staging
 * directory is created), then the archive is made reachable for the
 * validator — it accepts an archive only at
 * `<stagingRoot>/<uploadId>/archive.vtbackup` (its layout guard), so this
 * call creates that directory (a fresh UUID upload id) and puts the archive
 * there as a HARD LINK to the original (same volume: no time, no disk space
 * — disk space is often the very reason a start was refused; a filesystem
 * without hard links gets a copy). The ORIGINAL archive is never moved,
 * renamed or written. The archive is validated IN FULL, before anything else
 * is written: a refused archive never costs a restore point. The journal
 * comparison rides the fallback wrapper ({@link fallbackJournalReader}). A
 * refusal below removes the staging directory this call created and
 * rethrows — no marker exists, and on the healthy path no restore point was
 * written either.
 */
async function materializeAndValidateArchive(args: {
	readonly dataDir: string;
	readonly stagingRoot: string;
	readonly archiveName: string;
	/** The journal reader the validator compares the copy's schema with —
	 *  already wrapped with the application-journal fallback. */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** RV-5b: the free-space probe seam, handed to the validator. */
	readonly statFree?: StatFreeBytes;
	readonly link?: (existingPath: string, newPath: string) => Promise<void>;
}): Promise<MaterializedValidatedArchive> {
	// 3. The file — must exist and be a regular file.
	const sourcePath = restorableArchivePath(args.dataDir, args.archiveName);
	const sourceStat = await stat(sourcePath).catch(() => null);
	if (sourceStat === null || !sourceStat.isFile()) {
		throw restorableArchiveNotFound();
	}

	// 4. Reachable for the validator — hard link, or a copy when the
	// filesystem refuses links.
	const uploadId = crypto.randomUUID();
	const stagingDir = join(args.stagingRoot, uploadId);
	await mkdir(stagingDir, { recursive: true });
	try {
		const stagedArchivePath = join(stagingDir, STAGED_ARCHIVE_NAME);
		try {
			await (args.link ?? link)(sourcePath, stagedArchivePath);
		} catch {
			// No hard links here: the copy costs the disk space the link would
			// have saved — the original is still never moved or written.
			await copyFile(sourcePath, stagedArchivePath);
		}

		// 5. Validated IN FULL, before anything is written: checksums,
		// integrity check, the schema comparison — the validator's refusals
		// propagate as their named DomainErrors.
		const validated = await validateStagedBackup({
			archivePath: stagedArchivePath,
			stagingRoot: args.stagingRoot,
			dataDir: args.dataDir,
			readRunningMigrationJournal: args.readRunningMigrationJournal,
			statFree: args.statFree,
		});
		return { uploadId, stagingDir, validated };
	} catch (error) {
		// 6. Nothing lingers on a refusal: the staging directory this call
		// created (the link or copy, the extraction) is removed, and no
		// marker exists. Best-effort — BR-4's start-up sweep is the net.
		await rm(stagingDir, { recursive: true, force: true }).catch(() => {
			// The start-up sweep removes whatever survived.
		});
		throw error;
	}
}

async function stageRecoveryChecked(input: StageRecoveryRestoreInput): Promise<StagedRecoveryRestore> {
	const now = input.now ?? (() => new Date());
	const createdAt = now();
	const dataDir = resolve(input.dataDir);
	const backupsDir = join(dataDir, "backups");
	const stagingRoot = backupStagingRoot(dataDir);

	const { uploadId, stagingDir, validated } = await materializeAndValidateArchive({
		dataDir,
		stagingRoot,
		archiveName: input.archiveName,
		readRunningMigrationJournal: fallbackJournalReader(
			input.readRunningMigrationJournal,
			input.readApplicationMigrationJournal,
			input.log,
		),
		statFree: input.statFree,
		link: input.link,
	});

	// 7. The marker, written LAST — the recovery variant: the manifest's
	// kind (`full` for a legacy zip), `origin: "recovery"`,
	// `restorePoint: null`, and (RV-4) the archive it was staged from. An
	// existing marker is overwritten: the last staging intent wins, exactly
	// as on the route. OF-13: no restore point and no retention run here
	// (they cannot be made — the recovery contract), so the staging phase's
	// first step IS the marker.
	beginStagingPhase(RESTORE_PROGRESS_STEPS.marker);
	const nonce = crypto.randomUUID();
	const kind = validated.manifest === null ? "full" : validated.manifest.kind;
	const marker: PendingRestoreMarker = {
		...await planPortraitReplace(validated, dataDir),
		markerVersion: 1,
		mode: "replace",
		kind,
		origin: "recovery",
		uploadId,
		extractionDir: dataDirRelativePath(dataDir, validated.extractionDir),
		rootPrefix: validated.rootPrefix,
		restorePoint: null,
		sourceArchive: input.archiveName,
		nonce,
		stagedAt: createdAt.toISOString(),
	};
	try {
		await writeMarker(dataDir, backupsDir, marker);
	} catch (error) {
		// SU-12/A1: the marker write sits outside the link/validation cleanup
		// above, so its failure removes the staging directory THIS call
		// created (the link or the copy, the extraction) — nothing in
		// recovery mode ever sweeps it — and rethrows the ORIGINAL error (a
		// volume failure leaves as RV-5b's NAMED storage refusal).
		await removeFailedMarkerLeftovers(stagingDir, backupsDir, input.log, input.rm);
		throw storageErrorOrOriginal(error, pendingRestoreMarkerPath(dataDir));
	}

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

// ─── The healthy listed staging (RV-4) ───────────────────────────────────────

export interface StageHealthyArchiveRestoreInput {
	/** The archive's file NAME, directly in `<dataDir>/backups/` — it comes
	 *  from the wire. */
	readonly archiveName: string;
	/** The install's data directory. */
	readonly dataDir: string;
	/**
	 * The live SQLite database file path, resolved by the caller from the
	 * runtime seam that opened the store (`VIBE_TAVERN_DB_PATH` honoured
	 * there) — never recomputed here.
	 */
	readonly dbPath: string;
	/** The running VT version for the restore point's manifest (updater seam). */
	readonly vtVersion: string;
	/** The running install's journal reader (the adapter's seam, as in BR-5). */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** The application's OWN migration journal — the SU-12/A1 fallback rides
	 *  along on the healthy path exactly as on the recovery one (the adapter
	 *  passes the same two readers both routes wire). */
	readonly readApplicationMigrationJournal: ReadRunningMigrationJournal;
	/** RV-5b: the free-space probe seam the validation and the restore
	 *  point's verify pass ask the volume through. Defaults to the ONE real
	 *  probe; a test answers "not enough". */
	readonly statFree?: StatFreeBytes;
	/** RV-5b test seam at the restore-point write's real boundary: defaults
	 *  to the ONE archive writer; a test throws the system's no-space error
	 *  here to pin the named-refusal skip through the real staging. */
	readonly writeArchive?: (archive: ReadableStream<Uint8Array>, destination: string) => Promise<void>;
	/** RV-6: the live-database stamp reading — after the restore point's
	 *  first snapshot and again before the marker. Defaults to the ONE real
	 *  reader; a test injects its own, the way it injects `now`, and drives
	 *  the application's real writes around it. */
	readonly readLiveDbStamp?: ReadLiveDbStamp;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** Injected logger — the caller's wiring owns the console. */
	readonly log: AutoBackupLog;
	/** The hard-link seam — see {@link StageRecoveryRestoreInput}. */
	readonly link?: (existingPath: string, newPath: string) => Promise<void>;
	/** The removal seam for the failed-marker-write cleanup — see
	 *  {@link StageRecoveryRestoreInput}. */
	readonly rm?: typeof rm;
}

/** What the healthy listed staging answers — the wire maps the subset the
 *  recovery contract declares; `restorePointName` is the fail-open fact. */
export interface StagedHealthyArchiveRestore {
	readonly archiveName: string;
	/** `full` or `db-only` — the staged archive's kind; a legacy zip without
	 *  a manifest is `full`. */
	readonly kind: BackupManifestKind;
	/** The archive's own `createdAt` from its manifest; null for a legacy
	 *  zip. */
	readonly createdAt: string | null;
	/** The marker's nonce (ties the answer to one staging attempt). */
	readonly nonce: string;
	/** The fresh restore point's file NAME directly in `<dataDir>/backups/`,
	 *  or NULL when the current state could not be archived — the owner's
	 *  rule of 2026-12-12: the restore went on without one, the marker takes
	 *  the recovery variant's own form, and the only copy of the prior
	 *  install will be its `replaced-<timestamp>` folder. */
	readonly restorePointName: string | null;
	/** Restore-point names retention removed, oldest first (empty when no
	 *  restore point was written). */
	readonly removedByRetention: readonly string[];
}

/**
 * Stage ONE archive already in `backups/` on the HEALTHY running server
 * (RV-4, plan item 4, the owner's decisions of 2026-12-12): the way an
 * uploaded replace is staged, with the archives list as the source. The
 * order IS the safety —
 *   1. the incoming archive validated IN FULL FIRST (a refused archive
 *      never costs a restore point),
 *   2. a fresh, verified restore point of the current state through the ONE
 *      writer (`writeRestorePoint` — complete, keys and traces included,
 *      verified readable, renamed into place only when verified),
 *   3. its retention through the ONE rule (`retainRestorePoints`),
 *   3b. the copy's freshness pass (RV-6): the live-database stamp read
 *      after the restore point's snapshot against a fresh reading before
 *      the marker; a write that overtook the snapshot makes the staging
 *      take the copy again ONCE — never a refusal (the owner's rule) — and
 *      a write landing even after the retake rides the marker
 *      (`libraryChangedAfterCopy`) into the recorded outcome,
 *   4. the marker LAST — naming the restore point and the archive it was
 *      staged from, with no `origin`.
 *
 * The owner's rule bounds the order: a restore point that cannot be written
 * or does not verify NEVER stops the restore — the staging goes on WITHOUT
 * one, and the marker takes the recovery variant's own form (`origin:
 * "recovery"`, `restorePoint: null`) because that form means exactly this, a
 * current state that could not be archived; the pending-restore gate accepts
 * it and the hook keeps its contract. The failure is logged with its cause,
 * the verify directory is gone (`writeRestorePoint`'s own finally), and the
 * fact travels in this answer (`restorePointName: null`) and, after the
 * swap, in the recorded outcome. The EMERGENCY staging
 * ({@link stageRecoveryRestore}) keeps its own contract unchanged.
 */
export async function stageHealthyArchiveRestore(input: StageHealthyArchiveRestoreInput): Promise<StagedHealthyArchiveRestore> {
	// Step 1 refuses before step 2: a bad name never even looks at the
	// single-flight flag.
	assertRestorableArchiveName(input.archiveName);
	// OF-13: the preparation's progress record — the archive-list restore's
	// own operation kind, so a page opened on another device while the
	// restore is being prepared sees the same step facts. The declared list
	// is what THIS staging runs: the validation's three steps (no merge
	// analysis), then the restore point, its retention, the marker.
	const tracked = beginRestoreProgress({
		operation: "archive-list",
		mode: "replace",
		steps: [
			RESTORE_PROGRESS_STEPS.extract,
			RESTORE_PROGRESS_STEPS.checks,
			RESTORE_PROGRESS_STEPS.database,
			RESTORE_PROGRESS_STEPS.restorePoint,
			RESTORE_PROGRESS_STEPS.retention,
			RESTORE_PROGRESS_STEPS.marker,
		],
	});
	try {
		return await runUnderRestoreHold(() => stageHealthyChecked(input));
	} finally {
		if (tracked) endRestoreProgress();
	}
}

async function stageHealthyChecked(input: StageHealthyArchiveRestoreInput): Promise<StagedHealthyArchiveRestore> {
	const now = input.now ?? (() => new Date());
	const createdAt = now();
	const dataDir = resolve(input.dataDir);
	const dbPath = resolve(input.dbPath);
	const backupsDir = join(dataDir, "backups");
	const stagingRoot = backupStagingRoot(dataDir);
	// ONE fallback-wrapped reader for the whole run: the incoming validation
	// and the restore point's verify pass compare schemas through the same
	// readers, the fallback included.
	const journalReader = fallbackJournalReader(input.readRunningMigrationJournal, input.readApplicationMigrationJournal, input.log);

	// 1. The archive, materialized and validated IN FULL — before anything
	// else is written.
	const { uploadId, stagingDir, validated } = await materializeAndValidateArchive({
		dataDir,
		stagingRoot,
		archiveName: input.archiveName,
		readRunningMigrationJournal: journalReader,
		statFree: input.statFree,
		link: input.link,
	});

	// 2. The fresh restore point of the CURRENT state — the owner's rule:
	// when it cannot be written or verified, the restore goes ON without one
	// and says so. `writeRestorePoint` removes its own verify directory on
	// every exit; nothing of a failed attempt lingers outside `backups/`.
	// A volume failure arrives as RV-5b's NAMED `Storage` DomainError (the
	// writer classifies it) and skips exactly the same way.
	// 2. The baseline stamp — read BEFORE the snapshot begins (RV-6, the
	// audit's finding): the copy reflects the database as of its start, so a
	// write committed during the snapshot would sit inside any reading taken
	// after it; the baseline predates the copy point instead.
	// OF-13: the incoming validation returned — the staging phase begins at
	// the restore-point step (the preparation's longest single write), the
	// packing loop's share riding it (heard only while staging).
	beginStagingPhase(RESTORE_PROGRESS_STEPS.restorePoint);
	const stampBaseline = await (input.readLiveDbStamp ?? readLiveDbStamp)(dbPath);
	let restorePointName: string | null = null;
	try {
		restorePointName = await writeRestorePoint({
			dataDir,
			dbPath,
			backupsDir,
			stagingRoot,
			createdAt,
			vtVersion: input.vtVersion,
			readRunningMigrationJournal: journalReader,
			statFree: input.statFree,
			writeArchive: input.writeArchive,
			now,
			onPackProgress: reportStagingShare,
		});
	} catch (error) {
		input.log(
			`[backup] the restore point of the current state could not be written — the restore goes on without one: ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}

	// 3. Retention — only after a complete, verified write (the recovery
	// staging's rule: without a written point there is nothing to retain).
	// A retention failure is best-effort after that write (the automatic
	// backup's own contract) — it never invalidates the point the marker is
	// about to name.
	let removedByRetention: readonly string[] = [];
	if (restorePointName !== null) {
		try {
			// OF-13: the retention step, reported before its walk.
			reportStagingStep(RESTORE_PROGRESS_STEPS.retention);
			removedByRetention = await retainRestorePoints(backupsDir, RESTORE_POINT_KEEP_COUNT, input.log);
		} catch (error) {
			input.log("[backup] restore-point retention failed", error);
		}
	}

	// 3b. The freshness pass (RV-6) — the copy is taken again, never
	// refused, when a write overtook the copy the baseline predates; a write
	// landing even after the retake rides the marker
	// (`libraryChangedAfterCopy`) and the recorded outcome. Without a
	// written restore point there is no copy to refresh (the write survives
	// in the replaced folder — the swap moves the live install aside, never
	// deletes).
	let libraryChangedAfterCopy = false;
	if (restorePointName !== null) {
		const stampBeforeMarker = await (input.readLiveDbStamp ?? readLiveDbStamp)(dbPath);
		const freshness = await ensureRestorePointCopyFresh({
			dbPath,
			backupsDir,
			writer: {
				dataDir,
				dbPath,
				backupsDir,
				stagingRoot,
				vtVersion: input.vtVersion,
				readRunningMigrationJournal: journalReader,
				statFree: input.statFree,
				writeArchive: input.writeArchive,
				now,
				// OF-13: the retaken copy's packing share rides the same step.
				onPackProgress: reportStagingShare,
			},
			firstRestorePointName: restorePointName,
			stampBaseline,
			stampBeforeMarker,
			readLiveDbStamp: input.readLiveDbStamp ?? readLiveDbStamp,
			log: input.log,
		});
		restorePointName = freshness.restorePointName;
		removedByRetention = [...removedByRetention, ...freshness.removedByRetention];
		libraryChangedAfterCopy = freshness.libraryChangedAfterCopy;
	}

	// 4. The marker, written LAST — the healthy form (restore point named,
	// no origin) when there is one; the recovery variant's own form when
	// there is not, because that form means exactly this. Both listed
	// stagings name their source archive (RV-4). OF-13: the preparation's
	// last reported step.
	reportStagingStep(RESTORE_PROGRESS_STEPS.marker);
	const nonce = crypto.randomUUID();
	const kind = validated.manifest === null ? "full" : validated.manifest.kind;
	const marker: PendingRestoreMarker = {
		...await planPortraitReplace(validated, dataDir, dbPath),
		markerVersion: 1,
		mode: "replace",
		kind,
		uploadId,
		extractionDir: dataDirRelativePath(dataDir, validated.extractionDir),
		rootPrefix: validated.rootPrefix,
		restorePoint: restorePointName,
		...(restorePointName === null ? { origin: "recovery" as const } : {}),
		...(libraryChangedAfterCopy ? { libraryChangedAfterCopy: true as const } : {}),
		sourceArchive: input.archiveName,
		nonce,
		stagedAt: createdAt.toISOString(),
	};
	try {
		await writeMarker(dataDir, backupsDir, marker);
	} catch (error) {
		// The failed-marker-write cleanup both stagers share (SU-12/A1): the
		// staging directory THIS call created (the link or copy, the
		// extraction) and the `.tmp-` leftover are removed; the ORIGINAL
		// error is rethrown (a volume failure leaves as RV-5b's NAMED storage
		// refusal). A written restore point stays — a complete, verified
		// copy of the current state is never thrown away.
		await removeFailedMarkerLeftovers(stagingDir, backupsDir, input.log, input.rm);
		throw storageErrorOrOriginal(error, pendingRestoreMarkerPath(dataDir));
	}

	input.log(
		`[backup] listed restore staged: ${input.archiveName} (${kind}), restore point ${restorePointName ?? "none — the current state could not be archived"} (retention removed ${removedByRetention.length})`,
	);
	return {
		archiveName: input.archiveName,
		kind,
		createdAt: validated.manifest === null ? null : validated.manifest.createdAt,
		nonce,
		restorePointName,
		removedByRetention,
	};
}

// ─── The Data section's archive delete (BR-10) ─────────────────────────────

export interface DeleteRestorableArchiveInput {
	/** The archive's file NAME, directly in `<dataDir>/backups/` — it comes
	 *  from the wire. */
	readonly archiveName: string;
	/** The install's data directory. */
	readonly dataDir: string;
}

/**
 * Delete ONE archive already in `backups/` (the Data section's per-row
 * delete, BR-10): the same name gate as the stagings (the gate refuses
 * before any path is built), the file must EXIST and be a regular file (a
 * directory named `x.vtbackup` is not an archive), then RV-4's protection —
 * an archive a LIVE pending-restore marker still names is refused — then the
 * ONE removal. Nothing else in `backups/` is ever touched: the caller's list
 * is `listRestorableArchives`, and a file that vanished between the list and
 * the delete is the named NotFound, never a silent no-op.
 */
export async function deleteRestorableArchive(input: DeleteRestorableArchiveInput): Promise<void> {
	assertRestorableArchiveName(input.archiveName);
	const archivePath = restorableArchivePath(input.dataDir, input.archiveName);
	const archiveStat = await stat(archivePath).catch(() => null);
	if (archiveStat === null || !archiveStat.isFile()) throw restorableArchiveNotFound();
	await refuseProtectedArchive(input.dataDir, input.archiveName);
	await rm(archivePath);
}

/** The stable Conflict reason of a refused delete, declared here and
 *  documented on the contract slice's delete operation
 *  (`api/contract/backup-api.ts`); the sentence the interface shows for it
 *  is RV-12's. */
const PROTECTED_BY_PENDING_RESTORE = "protected_by_pending_restore";

function protectedArchiveConflict(): DomainError {
	return conflict("A pending restore still needs this archive — let the restore finish or roll back first.", {
		reason: PROTECTED_BY_PENDING_RESTORE,
	});
}

/**
 * RV-4: an archive a LIVE pending-restore marker names is never deletable —
 * the marker's `restorePoint` (the swap's rollback fallback) and its
 * `sourceArchive` (the archive this pending restore was staged from, which
 * the user can re-stage when the swap fails) are the pending restore's own
 * material. The marker is read through the ONE liveness reader
 * ({@link readLiveRestoreMarker} — never a second reading of the file): a
 * resolved marker protects nothing, and a live marker this reader cannot
 * parse refuses EVERY delete — the need is unknown, never proven absent
 * (RV-3's rule).
 */
async function refuseProtectedArchive(dataDir: string, archiveName: string): Promise<void> {
	const live = await readLiveRestoreMarker(dataDir);
	if (live === null) return;
	// A live marker whose record cannot be read (extraction null) spares
	// everything: refuse without consulting any name.
	if (live.extractionDir === null) throw protectedArchiveConflict();
	if (live.restorePoint === archiveName || live.sourceArchive === archiveName) throw protectedArchiveConflict();
}
