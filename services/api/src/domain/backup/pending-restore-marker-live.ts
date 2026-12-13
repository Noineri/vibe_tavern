/**
 * The pending-restore marker's liveness (DATA_BACKUP_RESTORE_PLAN wave 9,
 * item 3 — RV-3): the ONE answer to "does a live marker remain on disk",
 * consumed by the boot refusal (startup-maintenance.ts's wrapper), the
 * start-up staging sweep (upload-staging.ts) and the restore-point retention
 * (restore-point-retention.ts) — never a second hand-written reading of the
 * marker file.
 *
 * Liveness is the DISK's truth, not the hook outcome's word: the marker
 * removals after a finished swap are best-effort (SU-12/A1), so the only
 * honest check after the hook ran is the file itself. A marker is LIVE when
 * it exists and does not carry exactly one finished-outcome record —
 * `swapCompleted: true` or `swapRolledBack: true`, either alone means the
 * next start moves nothing (the re-run tail re-attempts the cleanup), so
 * nothing on disk is still needed. A marker claiming BOTH records is the
 * contradiction the marker gate calls corrupt: live here too, so a boot
 * refuses on it exactly as the hook refuses. A file this reader cannot
 * parse at all is LIVE with no usable facts — the need is unknown, never
 * proven absent, and every consumer's conservative answer (refuse the
 * start, spare everything) stands. The same holds since RV-3b for a file
 * that exists but cannot be READ at all: the old single read conflated
 * "absent" with "exists but cannot be read", so a boot with a swap
 * possibly mid-flight started as if nothing were staged; the existence
 * probe separates the two and the unreadable file is live with no usable
 * facts.
 *
 * This module is a leaf: node built-ins only, no domain imports — the
 * marker's file name and its path derivation moved here from
 * restore-service.ts (which re-exports them, so every importer keeps its
 * path) precisely because the sweep and retention consume this reader and
 * restore-service imports both of them.
 */

import { stat } from "node:fs/promises";
import { join } from "node:path";

/** The pending marker's file name, directly in `<dataDir>/backups/`. */
export const PENDING_RESTORE_MARKER_NAME = "pending-restore.json";

/**
 * The marker write's temporary name — the atomic write's `.tmp-` source
 * path, directly in `<dataDir>/backups/` (restore-service.ts's writeMarker,
 * through `writeFileAtomic`). A crash between the temp write and the rename
 * leaves exactly this name behind; the startup leftover sweep
 * (upload-staging.ts's `sweepRestoreExtractionLeftovers`) removes it. ONE
 * derivation, shared by the writer and the sweep — never a second
 * hand-built copy of the name.
 */
export const TEMP_PENDING_RESTORE_MARKER_NAME = `.tmp-${PENDING_RESTORE_MARKER_NAME}`;

/** The pending marker's absolute path for this install — the ONE derivation,
 *  shared with restore-service.ts's writer (which re-exports this function;
 *  every importer keeps its path). */
export function pendingRestoreMarkerPath(dataDir: string): string {
	return join(dataDir, "backups", PENDING_RESTORE_MARKER_NAME);
}

/**
 * The material a LIVE marker names, as far as it can be read: the staged
 * extraction's data-dir-relative path (`backups/staging/<uploadId>/…`), the
 * restore-point file's name in `backups/`, and — RV-4 — the archive file's
 * name in `backups/` the pending restore was staged FROM. A field the
 * marker does not carry in a readable shape is null — including the whole
 * record for a marker this reader cannot parse (still live: the consumers
 * spare everything they cannot rule out).
 */
export interface LiveRestoreMarker {
	readonly extractionDir: string | null;
	readonly restorePoint: string | null;
	/** The archive file name directly in `backups/` this pending restore was
	 *  staged FROM (RV-4: both listed stagings — the healthy one and the
	 *  recovery one — record it in the marker). Null when absent (an
	 *  uploaded marker, or one written before the field existed) or wrongly
	 *  typed. */
	readonly sourceArchive: string | null;
}

/** The existence probe — the ONE separation of "absent" from "exists but
 *  cannot be read" (node built-ins only; the leaf rule). */
const pathExists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/**
 * Read the pending-restore marker and answer whether a live one remains.
 * Null: no marker, or one carrying exactly one finished-outcome record —
 * the install is resolved, nothing on disk is still needed. Non-null: a
 * live marker and the material it names (fields null when unreadable —
 * still live). A marker that exists but cannot be read at all is live with
 * no usable facts (RV-3b) — never "absent". Never throws, for any file
 * content or read error.
 */
export async function readLiveRestoreMarker(dataDir: string): Promise<LiveRestoreMarker | null> {
	const markerPath = pendingRestoreMarkerPath(dataDir);
	if (!(await pathExists(markerPath))) return null;
	const raw = await Bun.file(markerPath).text().catch(() => null);
	if (raw === null) return { extractionDir: null, restorePoint: null, sourceArchive: null };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// Unparseable: live, nothing readable about what it needs.
		return { extractionDir: null, restorePoint: null, sourceArchive: null };
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { extractionDir: null, restorePoint: null, sourceArchive: null };
	}
	const record = parsed as Record<string, unknown>;
	const completed = record["swapCompleted"] === true;
	const rolledBack = record["swapRolledBack"] === true;
	if (completed && rolledBack) {
		// The contradiction no hook can write (a swap is finished or rolled
		// back, never both — the gate refuses it as corrupt): live.
		return liveFactsOf(record);
	}
	if (completed || rolledBack) return null;
	return liveFactsOf(record);
}

function liveFactsOf(record: Record<string, unknown>): LiveRestoreMarker {
	return {
		extractionDir: extractionDirOf(record),
		restorePoint: restorePointOf(record),
		sourceArchive: sourceArchiveOf(record),
	};
}

function extractionDirOf(record: Record<string, unknown>): string | null {
	return typeof record["extractionDir"] === "string" ? record["extractionDir"] : null;
}

function restorePointOf(record: Record<string, unknown>): string | null {
	return typeof record["restorePoint"] === "string" ? record["restorePoint"] : null;
}

function sourceArchiveOf(record: Record<string, unknown>): string | null {
	return typeof record["sourceArchive"] === "string" ? record["sourceArchive"] : null;
}
