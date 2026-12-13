/**
 * Restore-point retention and THIS staging unit's backup-name patterns —
 * moved VERBATIM from restore-service.ts (SU-12/A1: the failed-marker-write
 * cleanup, the journal fallback and the list's vanished-file skip pushed that
 * file over its 800-line arch-gate cap; retention plus the name patterns it
 * parses is one cohesive concern). The public names keep their path:
 * restore-service.ts re-exports them, so the marker gate and the tests are
 * untouched.
 */

import { readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { backupTimestamp, type AutoBackupLog } from "./auto-backup-service.js";
import { readLiveRestoreMarker } from "./pending-restore-marker-live.js";

/**
 * How many restore points retention keeps. The plan's own agent proposal
 * (2026-09-30, shown to the owner without objection) — awaiting user
 * verification, like the automatic-backup defaults.
 */
export const RESTORE_POINT_KEEP_COUNT = 3;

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

/** Parse THIS unit's own name pattern; null for anything else. Exported (not
 *  restated) for the restorable-archive listing's `archivedAt` (FIX-V1): the
 *  ONE parser of THIS pattern, consumed where the archive row is built. */
export function parseRestorePointTimestamp(name: string): number | null {
	const match = RESTORE_POINT_NAME_PATTERN.exec(name);
	if (match === null) return null;
	const [, year, month, day, hour, minute, second, ms] = match;
	return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number(ms));
}

/** Parse the replaced-folder pattern above into the moment the swap took the
 *  old install aside; null for anything else. Exported for the prior-install
 *  inventory's `replacedAt` (RV-15): the ONE parser of THIS pattern, beside
 *  the restore-point parser above — the identity a consumer renders, never
 *  restated. */
export function parseReplacedDirTimestamp(name: string): number | null {
	const match = REPLACED_DIR_NAME_PATTERN.exec(name);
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
 *
 * RV-3: the restore point a LIVE pending-restore marker names is rollback
 * material — the swap's per-item fallback reads it (and the pre-RV-3 boot
 * could reach this retention while such a marker was kept, deleting exactly
 * that file). The named point is spared (it still counts toward the keep
 * count — the excess falls on the oldest unnamed) and the spare is logged.
 * RV-4 extends the spare to the marker's `sourceArchive` — the archive the
 * pending restore was staged FROM is protected material too (plan item 4:
 * the selected archive is protected during retention and removal); names
 * that do not match THIS unit's pattern can never be in this retention's
 * delete set and spare nothing here.
 * A live marker whose record cannot be read (no extraction field) suspends
 * the whole run — the need is unknown, never proven absent; a marker whose
 * restore point is legitimately null (the recovery variant) names no file
 * and spares nothing by that field; a resolved marker (a finished-outcome
 * record) is not live and protects nothing.
 */
export async function retainRestorePoints(backupsDir: string, keepCount: number, log: AutoBackupLog): Promise<string[]> {
	// The ONE reading of the marker file (the liveness reader — the sweep and
	// the boot refusal consume the same one). The marker sits in backups/'
	// parent, the layout every caller hands over as `<dataDir>/backups`.
	const live = await readLiveRestoreMarker(dirname(backupsDir));
	const unreadableMarker = live !== null && live.extractionDir === null;
	// Every archive name the live marker needs, filtered to the pattern THIS
	// retention may delete — the only names a spare can matter for.
	const sparedNames = new Set(
		live === null
			? []
			: [live.restorePoint, live.sourceArchive].filter((name): name is string => name !== null && isRestorePointName(name)),
	);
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
	// A live marker whose record cannot be read suspends the whole run — the
	// need is unknown, never proven absent.
	if (unreadableMarker) return removed;
	let excess = restorePoints.length - keepCount;
	for (const restorePoint of restorePoints) {
		if (excess <= 0) break;
		// A spared point keeps its keep-count slot: skip it without
		// decrementing, so the excess falls on the next oldest unnamed point.
		if (sparedNames.has(restorePoint.name)) {
			log(`[backup] restore-point retention spares ${restorePoint.name} — the live pending-restore marker names it`);
			continue;
		}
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
