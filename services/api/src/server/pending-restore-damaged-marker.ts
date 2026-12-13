/**
 * The damaged marker's launch rule (DATA_BACKUP_RESTORE_PLAN wave 9,
 * `RV-3b_marker_launch` — the supervisor's reading of the owner's rule of
 * 2026-12-12: the user is never blocked from launching Vibe Tavern or from
 * trying to repair an install; offered to the owner for her veto).
 *
 * A marker the hook cannot act on — a file that exists but cannot be read,
 * content that does not parse, a shape or path the gate refuses — used to
 * split three ways before this module: a garbled one refused the whole
 * start (the recovery screen) on an install where no swap had begun, while
 * one that could not be read at all was treated as an ABSENT marker — a
 * silent start even where a swap may have begun. ONE disk-truth rule now
 * decides for all three classes, and it is the DISK that decides, never
 * the damaged file's word:
 *
 *   - the replaced folder is the swap's first disk effect and its workspace:
 *     the hook creates it (pending-restore.ts's mkdir) after the gates and
 *     BEFORE the reconcile save and every move, so a swap that began has
 *     always left a `replaced-<stamp>` entry directly in `backups/` (the
 *     ONE name the swap writes — restore-point-retention.ts's pattern, the
 *     gate's own rule for the marker's `replacedDir` field);
 *   - a finished outcome either REMOVES that folder (the clean rollback
 *     tail, pending-restore-rollback.ts) or NAMES it on the recorded
 *     applied result (restore-result.ts's `movedAsideDir`, written after
 *     the completion verification) — a `replaced-<stamp>` entry the
 *     recorded applied outcome names is a prior install, not unfinished
 *     work;
 *   - the live database is the swap's first item (the hook refuses a
 *     staged set without it), so a missing database file is a swap
 *     sitting mid-move — doubt by itself ("a missing live database never
 *     starts").
 *
 * {@link findSwapBeganEvidence} answers the one question the boot needs:
 * null when the disk proves no swap began (the damaged marker may be set
 * aside and the start proceed), a human-readable fact when anything stands
 * unexplained (the marker stays, the boot refuses — the recovery screen of
 * today). Every read error inside the scan is doubt, never a verdict: the
 * scan is total, it never throws.
 *
 * {@link setDamagedMarkerAside} renames the damaged marker (a file or a
 * directory) out of the path the boot reads — never deleted, byte-preserved
 * for inspection as `pending-restore.json.set-aside-<stamp>` directly in
 * `backups/` (a name no lister, sweep or retention rule matches: the
 * prior-install inventory takes `replaced-<stamp>` only, the archive list
 * `.vtbackup`, the start-up sweep only `backups/staging/` children).
 * Best-effort: a failed rename answers null and the caller keeps today's
 * refusal — the boot then refuses over the still-live marker exactly as
 * before. The rename goes through the hook's own move seam (the bounded
 * retry the FileStore's moves use for the transient Windows sharing-violation
 * class), so a scanner holding the file waits out the hold like every other
 * rename of this boot.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { backupTimestamp, type AutoBackupLog } from "../domain/backup/auto-backup-service.js";
import { isReplacedDirName } from "../domain/backup/restore-point-retention.js";
import { pendingRestoreMarkerPath } from "../domain/backup/pending-restore-marker-live.js";
import { readPendingRestoreResult } from "./restore-result.js";
import { exists, isFile } from "./pending-restore-swap-item.js";

/** The set-aside file's name prefix — `pending-restore.json.set-aside-<stamp>`
 *  (plus a `-<n>` disambiguator when two set-asides land in one stamp),
 *  directly in `<dataDir>/backups/`. */
export const SET_ASIDE_MARKER_PREFIX = "pending-restore.json.set-aside-";

export interface FindSwapBeganEvidenceInput {
	/** The install's data directory (resolved by the hook). */
	readonly dataDir: string;
	/** The install's live SQLite database file path, resolved by the caller —
	 *  the swap's first item, so its absence is the mid-move window. */
	readonly dbPath: string;
	readonly log: AutoBackupLog;
}

/**
 * The disk-truth scan: null when the files on disk prove no swap began for
 * the marker the hook cannot read, else the fact that stands unexplained
 * (the boot's reason to keep today's refusal). Never throws.
 */
export async function findSwapBeganEvidence(input: FindSwapBeganEvidenceInput): Promise<string | null> {
	try {
		// The swap's first item is the database: a missing live database file
		// is the swap sitting mid-move (or an install with nothing to
		// preserve) — doubt by itself, never a set-aside.
		if (!(await isFile(input.dbPath))) {
			return `the live database file is missing (${input.dbPath}) — a swap may sit mid-move`;
		}
		const backupsDir = join(input.dataDir, "backups");
		// No catch here: a listing that cannot be read is DOUBT (the contract's
		// own rule, and this module's doc) — the throw lands in the outer
		// catch, which answers the doubt the boot refuses through. An empty
		// answer would be the one inverted verdict: "no swap began" from a
		// read error.
		const dirents = await readdir(backupsDir, { withFileTypes: true });
		const replaced = dirents.filter((entry) => isReplacedDirName(entry.name)).map((entry) => entry.name).sort();
		if (replaced.length === 0) return null;
		// Every replaced folder must be a prior install — the recorded applied
		// outcome's own moved-aside folder, written after that swap's
		// completion verification. Anything more, less or differently named is
		// unfinished swap work: the damaged marker may be its journal.
		const recorded = await readPendingRestoreResult(input.dataDir);
		if (
			recorded === null ||
			recorded.status !== "applied" ||
			recorded.movedAsideDir === null ||
			!isReplacedDirName(recorded.movedAsideDir)
		) {
			return `a replaced folder (${replaced.join(", ")}) stands in backups/ with no recorded applied restore naming it`;
		}
		if (replaced.length !== 1 || replaced[0] !== recorded.movedAsideDir) {
			return `replaced folders other than the recorded outcome's own (${replaced.join(", ")}) stand in backups/`;
		}
		return null;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		input.log("[restore] the damaged marker's disk-truth scan failed:", error);
		return `the disk-truth scan failed: ${detail}`;
	}
}

export interface SetDamagedMarkerAsideInput {
	/** The install's data directory (resolved by the hook). */
	readonly dataDir: string;
	/** The hook's move seam — every rename of this boot goes through it (the
	 *  bounded sharing-violation retry; tests inject failures through it). */
	readonly move: (from: string, to: string) => Promise<void>;
	readonly now: () => Date;
	readonly log: AutoBackupLog;
}

/**
 * Set the damaged marker aside by RENAME — never deleted, content preserved
 * byte for byte under {@link SET_ASIDE_MARKER_PREFIX}`<stamp>` directly in
 * `backups/`. Works for a plain file and for a directory standing at the
 * marker path alike (a same-volume rename moves both). Answers the set-aside
 * name, or null when the rename failed (the caller keeps today's refusal —
 * the boot refuses over the still-live marker). Best-effort, never throws.
 */
export async function setDamagedMarkerAside(input: SetDamagedMarkerAsideInput): Promise<string | null> {
	const markerPath = pendingRestoreMarkerPath(input.dataDir);
	const backupsDir = join(input.dataDir, "backups");
	// The stamp disambiguates in practice (millisecond precision); the counter
	// covers two set-asides inside one stamp without overwriting anything.
	for (let attempt = 0; attempt < 100; attempt++) {
		const suffix = attempt === 0 ? "" : `-${attempt}`;
		const name = `${SET_ASIDE_MARKER_PREFIX}${backupTimestamp(input.now())}${suffix}`;
		const target = join(backupsDir, name);
		if (await exists(target)) continue;
		try {
			await input.move(markerPath, target);
			return name;
		} catch (error) {
			input.log("[restore] the damaged pending-restore marker could not be set aside:", error);
			return null;
		}
	}
	input.log("[restore] the damaged pending-restore marker could not be set aside: every set-aside name for this stamp is taken");
	return null;
}
