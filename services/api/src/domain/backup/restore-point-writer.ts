/**
 * The restore-point writer and its freshness pass (RV-6). HOME: the
 * freshness pass pushed restore-service.ts over its 800-line arch-gate cap,
 * and the writer of the ONE complete restore point and the pass that
 * retakes it are one cohesive concern — {@link RestorePointDeps} and
 * {@link writeRestorePoint} moved here VERBATIM from restore-service.ts
 * (only those two moved; the retake/freshness mechanics below are RV-6's
 * NEW code, written here, with no counterpart in the earlier tree). The
 * public names keep their path: restore-service.ts re-exports
 * `writeRestorePoint` and {@link RestorePointDeps}, so the replace stagings,
 * the live merge (BR-13c) and every test keep their import path.
 *
 * {@link writeRestorePoint} writes the COMPLETE restore point of the
 * current state (BR-6/A): snapshot → no scrubbing → data-dir walk → pack
 * pump, through the landed create pipeline; verified readable by BR-5's
 * validator in the staging tree; renamed to
 * `pre-restore-<timestamp>.vtbackup` only when verified. Exported for the
 * replace stagings and the live merge (BR-13c) — ONE restore-point writer.
 *
 * {@link retakeRestorePointOnce} is the retake mechanics and
 * {@link ensureRestorePointCopyFresh} the freshness pass the restore-point
 * stagings run right before their marker (RV-6, the owner's rule of
 * 2026-12-12): a write that overtook the copy taken from the live database
 * is answered by taking the copy again, ONCE — never by refusing the
 * restore.
 */

import { mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { validateStagedBackup, type ReadRunningMigrationJournal } from "./backup-validator.js";
import { createVtBackup } from "./backup-service.js";
import { STAGED_ARCHIVE_NAME } from "./upload-staging.js";
import { backupTimestamp, writeArchiveToFile, type AutoBackupLog } from "./auto-backup-service.js";
import { storageErrorOrOriginal, type StatFreeBytes } from "./storage-errors.js";
import { reportStagingStep, RESTORE_PROGRESS_STEPS } from "./restore-progress.js";
import { liveDbStampEquals, type LiveDbStamp, type ReadLiveDbStamp } from "./live-db-stamp.js";
import { RESTORE_POINT_KEEP_COUNT, retainRestorePoints } from "./restore-point-retention.js";

/** The restore point writer's inputs — exported for the replace stagings
 *  and for the live merge (live-merge-restore.ts, BR-13c), which writes the
 *  SAME complete restore point (it is the rollback) before its engine run.
 *  `statFree` and `writeArchive` are RV-5b's seams (the probe the verify
 *  pass asks through; the write boundary a test throws the system's no-space
 *  error at). `onPackProgress` is OF-13's share wiring — the packing loop's
 *  done/total, reported by the caller into the progress record (heard only
 *  while the phase is staging). */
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
	readonly onPackProgress?: (done: number, total: number) => void;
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
 * Exported for the replace stagings and the live merge (BR-13c) — ONE
 * restore-point writer.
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
		// the hold gate (restore-hold.ts) makes that unreachable in production).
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
			// OF-13: the packing loop's share rides the restore-point step.
			...(deps.onPackProgress !== undefined ? { onPackProgress: deps.onPackProgress } : {}),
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

/** What one retake answers to its caller. */
export interface RetakenRestorePoint {
	/** The restore point the marker carries: the retaken name, or the first
	 *  attempt's when the retake could not be written (the owner's rule keeps
	 *  the first, verified copy). */
	readonly restorePointName: string;
	/** Restore points the retake's own retention pass removed, oldest first
	 *  (empty when nothing was removed). */
	readonly removedByRetention: readonly string[];
	/** False when the retake's own write failed — the first copy stands and
	 *  the failure is logged. The fact's baseline differs for the two cases
	 *  (the snapshot the CARRIED copy was taken at), which is the caller's
	 *  knowledge, not this helper's. */
	readonly retaken: boolean;
}

/**
 * Take the restore-point copy again, ONCE (RV-6): through the ONE
 * restore-point writer with a fresh timestamp (so the retaken name differs
 * from the first attempt's), the first attempt's restore point removed as
 * THIS staging's own leftover, the retake's retention run. A retake whose
 * write fails never stops the restore (the owner's rule of 2026-12-12):
 * the first, verified copy is kept, the failure is logged, and
 * `retaken: false` tells the caller which copy the marker is about to
 * carry. NO stamp reading happens here — the retake decision and the
 * changed-after-copy fact are the caller's (they compare against the
 * caller's own readings).
 */
export async function retakeRestorePointOnce(args: {
	readonly backupsDir: string;
	/** Everything the ONE restore-point writer needs — the retake writes
	 *  with a fresh timestamp (`writer.now()`), never the first attempt's. */
	readonly writer: Omit<RestorePointDeps, "createdAt">;
	readonly firstRestorePointName: string;
	readonly log: AutoBackupLog;
}): Promise<RetakenRestorePoint> {
	// A write overtook the snapshot: take the copy again, never refuse.
	args.log("[backup] the live database changed while the restore was being staged — the restore point is taken again");
	// OF-13: this is the ONE place every retake flows through (the replace
	// stagings' freshness wrapper) — the running mark moves back to the
	// restore-point step here, before the second write (BR-13c: no
	// second-pass flag any more; the mark moving back IS the second pass).
	reportStagingStep(RESTORE_PROGRESS_STEPS.restorePoint);
	let restorePointName = args.firstRestorePointName;
	let removedByRetention: readonly string[] = [];
	try {
		restorePointName = await writeRestorePoint({ ...args.writer, createdAt: args.writer.now() });
	} catch (error) {
		args.log(
			`[backup] the retaken restore point could not be written — the restore goes on with the first one: ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}
	const retaken = restorePointName !== args.firstRestorePointName;
	if (retaken) {
		// The first attempt's restore point is this staging's own leftover:
		// the marker names the retaken one, and a stale second copy would only
		// wait for retention to age it out. Best-effort removal, logged.
		await rm(join(args.backupsDir, args.firstRestorePointName), { force: true }).catch((error: unknown) => {
			args.log(`[backup] the staging could not remove its superseded restore point ${args.firstRestorePointName}`, error);
		});
		try {
			removedByRetention = await retainRestorePoints(args.backupsDir, RESTORE_POINT_KEEP_COUNT, args.log);
		} catch (error) {
			// The same best-effort contract as the first pass's retention.
			args.log("[backup] the retake's restore-point retention failed", error);
		}
	}
	return { restorePointName, removedByRetention, retaken };
}

/** What the freshness pass answers to its staging. */
export interface RestorePointFreshness {
	/** The restore point the marker carries: the retaken one when the live
	 *  database changed after the first snapshot, the first attempt's
	 *  otherwise (also when the retake itself could not be written — the
	 *  owner's rule keeps the first, verified copy). */
	readonly restorePointName: string;
	/** Restore points the retake's own retention pass removed, oldest first
	 *  (empty when no retake ran). */
	readonly removedByRetention: readonly string[];
	/** The marker's fact: the live database changed even AFTER the retake,
	 *  so the final copy may be missing that write — the outcome names it
	 *  beside the prior-install folder. False when the final copy was taken
	 *  clean (including the no-retake path). */
	readonly libraryChangedAfterCopy: boolean;
}

/**
 * The freshness pass both restore-point stagings run right before their
 * marker (RV-6): the caller reads the live-database stamp twice — right
 * BEFORE the first snapshot begins and again right before the marker — and
 * hands both readings here. The baseline MUST predate the copy point: the
 * snapshot (`VACUUM INTO`) reflects the database as of its start, so a
 * write committed during the snapshot is absent from the copy yet would
 * sit inside any reading taken after it — a post-snapshot baseline is
 * blind to exactly that write (the audit's finding). With the baseline
 * taken before the copy begins, every write the copy can miss moves the
 * pre-marker reading away from it. Equal — nothing to do. Changed — a
 * write overtook the copy: {@link retakeRestorePointOnce} takes the copy
 * again, ONCE. Either way the stamp is read a last time; a write that
 * landed even after the retake surfaces as `libraryChangedAfterCopy` —
 * the staging goes on and the outcome says so, never a refusal and never
 * a silent loss. (BR-13c: the live merge has NO freshness pass — its
 * engine writes the working database in one transaction, no copy can be
 * overtaken; only the replace stagings run this wrapper.)
 */
export async function ensureRestorePointCopyFresh(args: {
	readonly dbPath: string;
	readonly backupsDir: string;
	/** Everything the ONE restore-point writer needs — the retake writes
	 *  with a fresh timestamp (`writer.now()`), never the first attempt's. */
	readonly writer: Omit<RestorePointDeps, "createdAt">;
	readonly firstRestorePointName: string;
	/** The stamp read right BEFORE the first snapshot begins — the copy
	 *  point's baseline (see the doc above for why it may not be taken
	 *  after the snapshot). */
	readonly stampBaseline: LiveDbStamp;
	/** The stamp read right before the marker; the retaken copies are
	 *  compared against IT, so a write landing during the retake is still
	 *  caught by the final reading. */
	readonly stampBeforeMarker: LiveDbStamp;
	/** The stamp seam — the ONE real reader unless the caller injected one. */
	readonly readLiveDbStamp: ReadLiveDbStamp;
	readonly log: AutoBackupLog;
}): Promise<RestorePointFreshness> {
	if (liveDbStampEquals(args.stampBaseline, args.stampBeforeMarker)) {
		return { restorePointName: args.firstRestorePointName, removedByRetention: [], libraryChangedAfterCopy: false };
	}
	const retaken = await retakeRestorePointOnce({
		backupsDir: args.backupsDir,
		writer: args.writer,
		firstRestorePointName: args.firstRestorePointName,
		log: args.log,
	});
	const stampAfterRetake = await args.readLiveDbStamp(args.dbPath);
	// The fact's baseline is the moment the copy the marker CARRIES was
	// taken at: the pre-retake reading when the retake succeeded, the
	// pre-copy baseline when it failed and the first, verified copy is what
	// rides (the earliest reading — a fact over-reported names a write the
	// copy in fact carries; under-reported would lose one without a word).
	const finalCopyBaseline = retaken.retaken ? args.stampBeforeMarker : args.stampBaseline;
	return {
		restorePointName: retaken.restorePointName,
		removedByRetention: retaken.removedByRetention,
		libraryChangedAfterCopy: !liveDbStampEquals(finalCopyBaseline, stampAfterRetake),
	};
}
