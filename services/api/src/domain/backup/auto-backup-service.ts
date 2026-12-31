/**
 * Automatic startup backup (DATA_BACKUP_RESTORE_PLAN BR-3b, wave 2; the
 * file content added by OF-4 per the owner's decision of 2026-12-13).
 *
 * The plan's constraint, verbatim in behavior: at server start, when the
 * newest automatic backup is older than 24 hours, write
 * `<dataDir>/backups/auto-<timestamp>.vtbackup` — the DB snapshot (API keys
 * INCLUDED — the file sits on the same disk as the DB that already holds
 * them; traces excluded) PLUS every file of the file-only content roots
 * (`merge-file-plan.ts`'s `MERGE_FILE_ROOT_PATHS`: the user themes and the
 * file-backed skill libraries) — an automatic copy is a whole install
 * without media and traces — then run count-based retention. This code runs
 * BY ITSELF at every server start against the user's real data directory,
 * with nobody watching, so three properties are hard:
 *   1. the live DB is opened read-only at most; every modifying statement
 *      runs on the snapshot copy — the shared BR-3 pipeline guarantees that;
 *   2. the only files this unit ever deletes are automatic backups it can
 *      name exactly — files DIRECTLY in `<dataDir>/backups/` whose WHOLE
 *      name matches this module's `auto-<timestamp>.vtbackup` pattern;
 *   3. no failure reaches the caller — every outcome, including a failure,
 *      is returned (and logged through the injected logger), never thrown.
 *
 * Order, exactly: a disabled toggle does nothing at all — no write and no
 * delete. Enabled: the archive is written first (write-then-rename — the
 * temp name is `.tmp-auto-…`, so a crashed run can never leave a half-
 * written file that looks like a valid backup), and only after it is
 * complete does retention run, oldest first, until `keepCount` remain — a
 * failed write never costs the user a backup.
 *
 * Reuse, never fork: the snapshot core (`vacuumIntoWithRetry`), the scrub
 * (`scrubSnapshotCopy` with the fixed automatic posture — secrets included,
 * traces emptied + VACUUMed), the ONE Bun.Archive packing core
 * (`packBackupArchive`), the packed-list builder (`buildPackedList`) and the
 * temp-snapshot discipline (`freeTempSnapshotPath`) all come from the BR-3
 * create-backup service;
 * the file walk is the ONE exclusion-aware walker scoped to the file roots
 * (`walkDataDirRoots`). The manifest kind is `db-and-files` — restoring one
 * swaps the database and the roots' own content, and moves a local root
 * file the copy does not carry aside (pending-restore.ts's scoped extras
 * walk); archives written before OF-4 carry the older `db-only` kind and
 * restore as they always did, the database alone.
 *
 * One automatic backup at a time: a second call while one runs is a no-op
 * that is logged. It does not coordinate with a user-started full backup —
 * they use separate temp paths (the full path carries a random suffix, this
 * one is deterministic under the single-flight lock). Retention also never
 * touches a `.tmp-` file, the updater's `pre-update-*.db` snapshots, a
 * future `pre-restore-*` archive (BR-6's), a subdirectory, or anything
 * outside `backups/` — and since RV-4 it spares, for as long as a
 * pending-restore marker is live, every archive that marker names (its
 * staged-from source archive above all).
 *
 * forks: 1 — services/api/src/domain/backup/restore-service.ts
 * (retainRestorePoints: the same whole-name-pattern retention, this unit's
 * own `pre-restore-*` pattern).
 */

import { mkdir, open, readdir, rename, rm, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	buildPackedList,
	freeTempSnapshotPath,
	packBackupArchive,
	scrubSnapshotCopy,
	walkDataDirRoots,
	type ManifestMeta,
} from "./backup-service.js";
import { vacuumIntoWithRetry } from "../update/update-db-snapshot.js";
import { readLiveRestoreMarker } from "./pending-restore-marker-live.js";
import { MERGE_FILE_ROOT_PATHS } from "./merge-file-plan.js";
import { packPortraits, PORTRAIT_BACKUP_KIND } from "./backup-portraits.js";

/** One automatic backup per this interval: newer than this means skip. */
const AUTO_BACKUP_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * The whole-name pattern of THIS unit's own files — the only names retention
 * may ever delete. The timestamp is ISO UTC with BR-3's separators
 * (`:` and `.` → `-`), so the names sort chronologically.
 */
const AUTO_BACKUP_NAME_PATTERN = /^auto-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z\.vtbackup$/;

/** The injected logger — the start-up wrapper owns the console. */
export type AutoBackupLog = (message: string, error?: unknown) => void;

export interface AutoBackupInput {
	/** The install's data directory; the archive lands in `<dataDir>/backups/`. */
	readonly dataDir: string;
	/**
	 * The live SQLite database file path, resolved by the caller from the
	 * runtime seam that opened the store (`VIBE_TAVERN_DB_PATH` honoured
	 * there) — never recomputed here.
	 */
	readonly dbPath: string;
	/** The automatic-backups toggle. False → nothing at all happens. */
	readonly enabled: boolean;
	/** How many automatic backups retention keeps (a validated ≥ 1 setting). */
	readonly keepCount: number;
	/** The running VT version for the manifest (the updater seam's value). */
	readonly vtVersion: string;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** Injected logger — a failure is logged here, never thrown. */
	readonly log: AutoBackupLog;
}

export type AutoBackupOutcome =
	| { readonly status: "disabled" }
	| { readonly status: "fresh" }
	| { readonly status: "busy" }
	| {
			readonly status: "written";
			/** The complete archive's path (`<dataDir>/backups/auto-<ts>.vtbackup`). */
			readonly archivePath: string;
			readonly createdAt: string;
			/** Automatic backup names retention removed, oldest first. */
			readonly removedByRetention: readonly string[];
	  }
	| { readonly status: "failed"; readonly error: unknown };

/**
 * The single-flight marker — one automatic backup at a time. Module-scoped
 * on purpose: the unit has exactly one caller per process, and the check-
 * and-set below must run synchronously before the first await so a second
 * call in the same tick deterministically sees it.
 */
let inFlight = false;

/**
 * The one archive-name timestamp discipline: ISO UTC with `:` and `.` folded
 * to `-`, so every archive name in `backups/` is filesystem-safe and sorts
 * chronologically. Exported for the replace-restore staging (BR-6), whose
 * `pre-restore-<timestamp>` names ride the same discipline — never a second
 * formatter.
 */
export function backupTimestamp(date: Date): string {
	return date.toISOString().replace(/[:.]/g, "-");
}

/** Parse THIS unit's own name pattern; null for anything else. Exported (not
 *  restated) for the restorable-archive listing's `archivedAt` (FIX-V1): the
 *  ONE parser of THIS pattern, consumed where the archive row is built. */
export function parseAutoBackupTimestamp(name: string): number | null {
	const match = AUTO_BACKUP_NAME_PATTERN.exec(name);
	if (match === null) return null;
	const [, year, month, day, hour, minute, second, ms] = match;
	return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number(ms));
}

/** True when this whole name is one of THIS module's automatic-backup files
 *  (`auto-<timestamp>.vtbackup`) — exported for the recovery screen's
 *  restorable-archive listing (SU-11/B), which classifies by name through
 *  the ONE pattern instead of restating it. */
export function isAutoBackupName(name: string): boolean {
	return AUTO_BACKUP_NAME_PATTERN.test(name);
}

/**
 * Run one automatic-backup check. Never throws: every outcome — skipped
 * (disabled / fresh / busy), written, or failed — comes back as a value,
 * and a failure is logged through the injected logger. See the module doc
 * for the fixed order and the deletion contract.
 */
export async function runAutomaticBackup(input: AutoBackupInput): Promise<AutoBackupOutcome> {
	// Disabled does NOTHING at all — no write, no delete, not even the lock.
	if (!input.enabled) return { status: "disabled" };
	// Check-and-set before the first await (see the marker's doc).
	if (inFlight) {
		input.log("[backup] automatic DB-and-files backup already in progress — skipped");
		return { status: "busy" };
	}
	inFlight = true;
	try {
		return await runChecked(input);
	} catch (error) {
		input.log("[backup] automatic DB-and-files backup failed", error);
		return { status: "failed", error };
	} finally {
		inFlight = false;
	}
}

async function runChecked(input: AutoBackupInput): Promise<AutoBackupOutcome> {
	const now = input.now ?? (() => new Date());
	const createdAt = now();
	const backupsDir = join(input.dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });

	// Freshness: a newest existing automatic backup younger than 24 h means
	// skip — no snapshot, no temp file, nothing written.
	const newest = await newestAutomaticBackupTimestamp(backupsDir);
	if (newest !== null && createdAt.getTime() - newest < AUTO_BACKUP_MIN_INTERVAL_MS) {
		return { status: "fresh" };
	}

	const stamp = backupTimestamp(createdAt);
	const finalPath = join(backupsDir, `auto-${stamp}.vtbackup`);
	if (await stat(finalPath).then(() => true, () => false)) {
		// Unreachable in production (freshness forces 24 h between writes and
		// the lock serializes runs), but an existing file is never overwritten.
		throw new Error(`an automatic backup named auto-${stamp}.vtbackup already exists`);
	}
	// The temp ARCHIVE name is deterministic (the single-flight lock owns the
	// window) and carries the unit's `.tmp-` prefix: a crashed run can never
	// leave a half-written file that looks like a valid backup — the name is
	// excluded from every backup listing on its own.
	const tempArchivePath = join(backupsDir, `.tmp-auto-${stamp}.vtbackup`);

	// 1. Snapshot the live DB (read-only open inside the shared core)…
	const tempSnapshotPath = await freeTempSnapshotPath(backupsDir, createdAt);
	try {
		await vacuumIntoWithRetry(input.dbPath, tempSnapshotPath);
		// 2. …scrub the COPY with the automatic posture: keys stay, traces go
		// (and the copy is VACUUMed, which releases their pages).
		const migration = await scrubSnapshotCopy(tempSnapshotPath, true, false);
		// 3. …pack through the ONE Bun.Archive packing core: the snapshot plus
		// every file of the file-only content roots (OF-4, the owner's
		// decision of 2026-12-13 — the copy is a whole install without media
		// and traces: the user themes and the file-backed skill libraries ride
		// beside the database), walked with the ONE exclusion-aware walker
		// scoped to MERGE_FILE_ROOT_PATHS, written straight to the temp
		// archive file (Bun.Archive streams every entry from its disk file —
		// memory bounded as in the bench). The zip carries the snapshot's
		// bytes now, so the temp copy is removed here.
		const walked = await walkDataDirRoots(input.dataDir, MERGE_FILE_ROOT_PATHS, input.dbPath);
		const packed = [...buildPackedList(input.dataDir, walked.files, tempSnapshotPath), ...await packPortraits(input.dataDir, tempSnapshotPath, input.dbPath)];
		const meta: ManifestMeta = {
			kind: PORTRAIT_BACKUP_KIND,
			vtVersion: input.vtVersion,
			createdAt: createdAt.toISOString(),
			sourcePlatform: process.platform,
			secretsIncluded: true,
			tracesIncluded: false,
			migration,
		};
		await packBackupArchive({ packed, skippedEntries: walked.skippedEntries, meta, destination: tempArchivePath });
		await rm(tempSnapshotPath, { force: true });
		// The write is complete — only now does the archive get its real name.
		await rename(tempArchivePath, finalPath);
	} catch (error) {
		// The failed run's leftovers are the unit's alone. The temp archive is
		// removed best-effort (it may never have been created, or a test may
		// have seeded the path with a directory); the temp snapshot is the
		// same cleanup createVtBackup performs on its own pre-phase failure.
		try {
			await rm(tempArchivePath, { force: true });
		} catch {
			// The temp path was never a file of this run (or is already gone).
		}
		try {
			await rm(tempSnapshotPath, { force: true });
		} catch {
			// Already removed right after the pack, or never created.
		}
		throw error;
	}

	// 4. Retention — only after a COMPLETE write, oldest first, until
	// keepCount remain; a failed write above never reaches this.
	let removedByRetention: readonly string[] = [];
	try {
		removedByRetention = await retainAutomaticBackups(backupsDir, input.keepCount, input.log);
	} catch (error) {
		input.log("[backup] automatic backup retention failed", error);
	}
	input.log(`[backup] automatic DB-and-files backup written: auto-${stamp}.vtbackup (retention removed ${removedByRetention.length})`);
	return { status: "written", archivePath: finalPath, createdAt: createdAt.toISOString(), removedByRetention };
}

/**
 * Consume an archive stream into a file. On any failure the half-open file
 * is closed and the reader cancelled (the stream's own cleanup runs — the
 * create side's temp-archive removal rides it) before the error propagates
 * to the caller's cleanup.
 *
 * Exported for the replace-restore staging (BR-6) and the storage
 * reconcile gate, which write the create side's archive stream through the
 * same writer — never a forked writer.
 */
export async function writeArchiveToFile(archive: ReadableStream<Uint8Array>, destination: string): Promise<void> {
	const reader = archive.getReader();
	let handle: FileHandle | null = null;
	try {
		handle = await open(destination, "w");
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value) await handle.writeFile(value);
		}
		await handle.close();
	} catch (error) {
		if (handle !== null) {
			try {
				await handle.close();
			} catch {
				// Best-effort: the half-written file loses its handle; the temp
				// archive itself is removed by the caller.
			}
		}
		try {
			await reader.cancel();
		} catch {
			// Best-effort: the pump may have errored out already — its cleanup
			// has then removed the temp snapshot on its own.
		}
		throw error;
	}
}

/** The newest `auto-<timestamp>.vtbackup` FILE directly in backups/, as a
 *  ms-epoch; null when none exists. Directories matching the pattern are not
 *  backups and never count. */
async function newestAutomaticBackupTimestamp(backupsDir: string): Promise<number | null> {
	const dirents = await readdir(backupsDir, { withFileTypes: true });
	let newest: number | null = null;
	for (const dirent of dirents) {
		if (!dirent.isFile()) continue;
		const timestamp = parseAutoBackupTimestamp(dirent.name);
		if (timestamp !== null && (newest === null || timestamp > newest)) newest = timestamp;
	}
	return newest;
}

/**
 * Delete automatic backups, oldest first, until keepCount remain. Only
 * files DIRECTLY in backups/ whose WHOLE name matches this unit's own
 * pattern are ever considered — never a subdirectory, never a `.tmp-` file,
 * never the updater's `pre-update-*.db`, never a `pre-restore-*` archive
 * (BR-6's), never anything outside backups/. A per-file delete failure is
 * logged and the walk continues — retention is best-effort after a complete
 * write.
 *
 * RV-4: an archive a LIVE pending-restore marker names is never removed —
 * the marker's `sourceArchive` (the archive a listed restore was staged
 * from) and, defensively, its `restorePoint` are spared, the excess falls on
 * the next oldest unprotected and the keep count still holds (the
 * restore-point retention's RV-3 spare idiom). The marker is read through
 * the ONE liveness reader (`readLiveRestoreMarker` — never a second reading
 * of the file): a resolved marker protects nothing, and a live marker the
 * reader cannot parse suspends the whole run — the need is unknown, never
 * proven absent.
 */
async function retainAutomaticBackups(backupsDir: string, keepCount: number, log: AutoBackupLog): Promise<string[]> {
	const live = await readLiveRestoreMarker(dirname(backupsDir));
	if (live !== null && live.extractionDir === null) return [];
	const sparedNames = new Set(
		live === null
			? []
			: [live.restorePoint, live.sourceArchive].filter((name): name is string => name !== null && isAutoBackupName(name)),
	);
	const dirents = await readdir(backupsDir, { withFileTypes: true });
	const backups: Array<{ name: string; timestamp: number }> = [];
	for (const dirent of dirents) {
		if (!dirent.isFile()) continue;
		const timestamp = parseAutoBackupTimestamp(dirent.name);
		if (timestamp !== null) backups.push({ name: dirent.name, timestamp });
	}
	// Timestamps are unique within the pattern (same stamp = same name), so
	// ordering by them is total; the name pattern's fixed width also makes
	// the lexical order the chronological one.
	backups.sort((a, b) => a.timestamp - b.timestamp);
	const removed: string[] = [];
	let excess = backups.length - keepCount;
	for (const backup of backups) {
		if (excess <= 0) break;
		// A spared archive keeps its keep-count slot: skip it without
		// decrementing, so the excess falls on the next oldest unprotected.
		if (sparedNames.has(backup.name)) {
			log(`[backup] automatic backup retention spares ${backup.name} — the live pending-restore marker names it`);
			continue;
		}
		excess -= 1;
		try {
			await rm(join(backupsDir, backup.name), { force: true });
			removed.push(backup.name);
		} catch (error) {
			log(`[backup] automatic backup retention could not remove ${backup.name}`, error);
		}
	}
	return removed;
}
