/**
 * The recorded restore outcome — the result file the recovery status route
 * reads (`<dataDir>/backups/restore-result.json`) and its shape — moved
 * VERBATIM from pending-restore.ts (SU-12/A1: the completion/rollback
 * records pushed that file over its 800-line arch-gate cap; the recorded
 * outcome is one cohesive concern with its own consumer, the status route).
 * The public names keep their path: pending-restore.ts re-exports them, so
 * the recovery app, the contract type and the tests are untouched. The file
 * is written atomically (`.tmp-` name, then rename) — by the hook on its
 * swap path and by the live merge (BR-13c) before its route answers — and
 * read back as data — a damaged or foreign file reads as "no recorded
 * outcome".
 */

import { join } from "node:path";
import { writeFileAtomic } from "@vibe-tavern/db";
import type { ReplaceRestoreMode } from "../domain/backup/restore-service.js";
import type { AutoBackupLog } from "../domain/backup/auto-backup-service.js";
import { parseMergeAccounting, type MergeAccounting } from "../domain/backup/merge-accounting.js";

/** The result file the status route reads, directly in `<dataDir>/backups/`. */
export const RESTORE_RESULT_NAME = "restore-result.json";

export const RESULT_VERSION = 1;

/**
 * What the last restore recorded — the hook's swap, or the live merge
 * (BR-13c). `reason` is a stable code (BR-10's i18n key);
 * `detail` carries the human context. `appliedCount` counts the items
 * swapped into place (moved-aside extras are not restorations).
 */
export interface PendingRestoreResult {
	readonly resultVersion: 1;
	readonly status: "applied" | "rolled-back" | "failed";
	readonly mode: ReplaceRestoreMode | null;
	readonly nonce: string | null;
	readonly restorePoint: string | null;
	readonly reason: string | null;
	readonly detail: string | null;
	/** The replaced folder's NAME under `<dataDir>/backups/` — where the old
	 *  install lives after an applied swap; null when nothing was moved. */
	readonly movedAsideDir: string | null;
	readonly appliedCount: number;
	readonly finishedAt: string;
	/** Recorded by the staging (RV-6): the live database changed even AFTER
	 *  the copy this restore carries, so what the restore put in place may
	 *  be missing that write — it survives in the prior-install folder this
	 *  record names beside it (the swap moves the old install aside, it
	 *  never deletes). Present exactly when the marker carried the fact;
	 *  absent on results written before the field existed and on every
	 *  restore whose final copy was taken clean. */
	readonly libraryChangedAfterCopy?: true;
	/** The merge's ONE accounting (RV-11) — the applied/skip/dependent
	 *  counts and reasons the merge produced, the conflict choice
	 *  they answer to, and the recorded drift reasons when the result may
	 *  differ from the confirmed preview. Derived at the live apply
	 *  (BR-13c), or copied verbatim from a merge marker an older build
	 *  wrote, onto an APPLIED outcome only: a rolled-back or failed restore
	 *  put nothing in place, so its counts would describe a state that does
	 *  not exist. Absent on results written before the field existed. */
	readonly mergeAccounting?: MergeAccounting;
	/** BR-13c: the file operations of a live merge that did NOT land — one
	 *  entry per operation, by its data-dir-relative target path and the
	 *  failure's reason. The database's half is whole by the engine's one
	 *  transaction, so the outcome stays `applied`; a failed operation is
	 *  never absorbed into a clean answer — it is named here, and the
	 *  restore point the run wrote stays where a replace can use it. Absent
	 *  when every operation landed (and on results written before the field
	 *  existed). */
	readonly failedFiles?: readonly { readonly name: string; readonly reason: string }[];
}

/** What the hook returns: the no-op, or exactly what it recorded on disk. */
export type PendingRestoreOutcome = { readonly status: "no-marker" } | PendingRestoreResult;

/** The restore result file's absolute path for this install. */
export function pendingRestoreResultPath(dataDir: string): string {
	return join(dataDir, "backups", RESTORE_RESULT_NAME);
}

/**
 * Read the last restore's recorded outcome, or null when there is none. The
 * file is written atomically by the live merge or the hook and read back by
 * the status route
 * through the adapter — this is the shape owner's parse, so no consumer
 * re-derives it. Null covers every "nothing to show" case: the file absent
 * (no restore ever ran), unparseable, or not a v1 result (external damage —
 * the next restore rewrites it; the safe reading is "no recorded outcome").
 */
export async function readPendingRestoreResult(dataDir: string): Promise<PendingRestoreResult | null> {
	const raw = await Bun.file(pendingRestoreResultPath(dataDir)).text().catch(() => null);
	if (raw === null) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	if (record["resultVersion"] !== RESULT_VERSION) return null;
	if (record["status"] !== "applied" && record["status"] !== "rolled-back" && record["status"] !== "failed") return null;
	// Field-by-field, never a blind cast: a hand-edited file with junk reads
	// as nulls — a status display, not a data source.
	// The merge accounting (RV-11) parses through the ONE shared parse; a
	// damaged or foreign value drops the field (a status display, never a
	// data source) exactly like every other field here.
	const mergeAccounting = parseMergeAccounting(record["mergeAccounting"]);
	const failedFiles = parseFailedFiles(record["failedFiles"]);
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: record["status"],
		mode: record["mode"] === "replace" || record["mode"] === "merge" ? record["mode"] : null,
		nonce: typeof record["nonce"] === "string" ? record["nonce"] : null,
		restorePoint: typeof record["restorePoint"] === "string" ? record["restorePoint"] : null,
		reason: typeof record["reason"] === "string" ? record["reason"] : null,
		detail: typeof record["detail"] === "string" ? record["detail"] : null,
		movedAsideDir: typeof record["movedAsideDir"] === "string" ? record["movedAsideDir"] : null,
		appliedCount: typeof record["appliedCount"] === "number" ? record["appliedCount"] : 0,
		finishedAt: typeof record["finishedAt"] === "string" ? record["finishedAt"] : "",
		// The changed-after-copy fact (RV-6) travels the same way as the
		// marker's: present exactly as `true`, absent otherwise — a result
		// file written before the field existed reads without it.
		...(record["libraryChangedAfterCopy"] === true ? { libraryChangedAfterCopy: true as const } : {}),
		...(mergeAccounting !== null ? { mergeAccounting } : {}),
		...(failedFiles !== null ? { failedFiles } : {}),
	};
	return result;
}

/**
 * The failed file operations of a live merge (BR-13c), parsed field-by-field
 * like every neighbour: an array of entries, each carrying a string `name`
 * (the data-dir-relative target path) and a string `reason`. Null when the
 * field is absent or damaged — a status display reads as data, never as a
 * data source.
 */
function parseFailedFiles(value: unknown): PendingRestoreResult["failedFiles"] | null {
	if (!Array.isArray(value)) return null;
	const failed: { name: string; reason: string }[] = [];
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
		const record = entry as Record<string, unknown>;
		if (typeof record["name"] !== "string" || typeof record["reason"] !== "string") return null;
		failed.push({ name: record["name"], reason: record["reason"] });
	}
	return failed;
}

/**
 * What a re-run tail records (SU-12/A1 R-B): when a result file already
 * exists that says exactly this outcome — the same status and the same
 * marker nonce — it is left EXACTLY as it is (its detail and its finishedAt
 * are the ORIGINAL failure's facts, what the normal app reads as "the last
 * restore's outcome"; a start that moved nothing must not move the record),
 * and it is what the hook answers. Otherwise — no result file (its first
 * write failed on a full disk), or one of another nonce or another status —
 * the fresh result is written. ONE helper for both re-run tails; the FIRST
 * completion and the FIRST rollback write exactly as before (a result of
 * this marker's nonce cannot exist on a fresh path).
 */
export async function recordOutcomeForRerun(
	log: AutoBackupLog,
	dataDir: string,
	fresh: PendingRestoreResult,
	markerNonce: string,
): Promise<PendingRestoreResult> {
	const recorded = await readPendingRestoreResult(dataDir);
	if (recorded !== null && recorded.status === fresh.status && recorded.nonce === markerNonce) {
		return recorded;
	}
	await writeResultBestEffort(log, dataDir, fresh);
	return fresh;
}

/**
 * Write the result file through the ONE atomic write (`writeFileAtomic`:
 * the `.tmp-` name, then the bounded-retry rename — SU-12/A3, the same
 * measured linger the marker write absorbs). Best-effort by contract: a
 * failed result write must never throw into the boot sequence and must
 * never roll a completed swap back — the hook's return value still carries
 * the outcome. The live merge (BR-13c) awaits this write before its route
 * answers.
 */
export async function writeResultBestEffort(log: AutoBackupLog, dataDir: string, result: PendingRestoreResult): Promise<void> {
	try {
		const tempPath = join(dataDir, "backups", `.tmp-${RESTORE_RESULT_NAME}`);
		await writeFileAtomic(tempPath, pendingRestoreResultPath(dataDir), `${JSON.stringify(result, null, 2)}\n`);
	} catch (error) {
		log("[restore] the restore result file could not be written", error);
	}
}
