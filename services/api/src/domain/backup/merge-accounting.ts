/**
 * The merge's ONE accounting (DATA_BACKUP_RESTORE_PLAN RV-11, wave 9
 * item 11): the vocabulary the merge's counts and reasons carry through the
 * whole chain — the engine's result (`backup-merge-apply.ts`), the live
 * apply's log line and recorded outcome (BR-13c's `live-merge-restore.ts`
 * and `server/restore-result.ts`; the start-up hook copies a marker's
 * accounting verbatim onto an applied outcome), and the status wire the
 * client reads (`api/contract/backup-api.ts`'s `BackupRestoreStatus`). One
 * shape, one derivation, one parse — every
 * consumer reads them from here, so the numbers the preview promised, what
 * the merge applied, and what the status says are the same
 * numbers, and each number is true to the rows.
 *
 * This module is the recorded extraction remedy (RV-11): the engine, the
 * stager and the marker gate stand near the architecture gate's 800-line
 * cap, so the accounting lives in a module of its own and the consumers
 * stay thin.
 *
 * Field vocabulary (what RV-12 renders — field names, units, reason values):
 * - `conflictPolicy` — the ONE conflict choice the merge ran under,
 *   echoed so the record names the choice the numbers answer to;
 * - `applied` — entities each policy branch applied (inserted / overwritten /
 *   kept both), unit: entities;
 * - `skippedEntities` — arriving entities skipped WHOLE because a family
 *   FOREIGN KEY of theirs points into a family that does not arrive; unit:
 *   entities, key: root table;
 * - `skippedRows` — arriving rows skipped because their rewritten identity
 *   still collides with a current row (unresolvable keys, content-addressed
 *   chunks); unit: rows, key: table. An overwritten root's own insert
 *   refusal is NOT here — under «take from backup» the root row arrived by
 *   its update, so there was nothing lost to report (RV-11, the supervisor's
 *   live check S-5 of 2026-12-13);
 * - `skippedJsonDocuments` — arriving JSON documents that could not be
 *   parsed and were carried exactly as they came; unit: documents, key:
 *   `<table>.<column>`;
 * - `promotedDependents` — identical dependents promoted to arrive because
 *   their parent arrived by replacement or fresh identity (RV-8); unit:
 *   entities, key: root table;
 * - `restoredTraceRows` — current trace rows written back after a
 *   traces-omitted replacement (RV-8); unit: rows, key: table;
 * - `lostDependentRows` — rows of OTHER entities a replacement removed with
 *   neither an arriving copy nor a write-back substitute (RV-8's
 *   no-silent-loss rule); unit: rows, key: table;
 * - `missingFileItems` — file-only content references inside arriving rows
 *   that name a file neither side carries (RV-9), one entry per root+id;
 * - `fileItems` — the file-only content plan's counts (RV-9's planner under
 *   the ONE choice); unit: items;
 * - `previewDrift` — WHY the applied result may differ from the preview it
 *   was confirmed under, present only when it may: the live library changed
 *   while the staging ran (the merge re-ran from a fresh copy — RV-6), or a
 *   write landed even after the carried copy. Since BR-13 the live merge
 *   records NO drift — no copy can be overtaken — so the field survives
 *   only on the staged flow's records. A changed result is never
 *   silently applied under a stale preview — the record names the reason.
 */

import type { MergeApplyResult } from "./backup-merge-apply.js";
import type { MergeConflictPolicy } from "./merge-file-plan.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * Why a merge's applied result may differ from the preview it was
 * confirmed under — stable codes (BR-10's i18n-key class; RV-12 renders the
 * sentence for each). Since BR-13 the live merge records no drift — no copy
 * can be overtaken — so the codes survive only on the staged flow's records.
 * Declared `as const` so the values are the ONE source of the
 * reason vocabulary on the record and the wire.
 */
export const MERGE_PREVIEW_DRIFT_REASONS = {
	/** The live database changed while the staging ran — the merge re-ran
	 *  from a fresh copy of the current database (RV-6's retake), so the
	 *  counts describe a state the confirmed preview may not have shown. */
	libraryChangedDuringStaging: "library_changed_during_staging",
	/** A write landed even AFTER the copy the restore carries — the result
	 *  may be missing that write (it survives in the prior-install folder
	 *  the record names beside it, the marker's `libraryChangedAfterCopy`
	 *  fact). */
	libraryChangedAfterCopy: "library_changed_after_copy",
} as const;

/** One stable drift-reason code (see {@link MERGE_PREVIEW_DRIFT_REASONS}). */
export type MergePreviewDriftReason =
	(typeof MERGE_PREVIEW_DRIFT_REASONS)[keyof typeof MERGE_PREVIEW_DRIFT_REASONS];

/**
 * The merge's accounting: the counts and reasons of ONE merge — derived by
 * the live apply from the engine's result (BR-13c), or carried verbatim by
 * a merge marker an older build wrote — as the recorded outcome carries
 * them to the status route, and the wire carries them to the client. Every
 * count is a non-negative integer; the per-table records' keys name the
 * table (or the `<table>.<column>` JSON site). Absent records mean zero —
 * the shape carries only the non-empty ones, exactly like the engine's
 * result.
 */
export interface MergeAccounting {
	/** The ONE conflict choice the merge ran under (echoed). */
	readonly conflictPolicy: MergeConflictPolicy;
	/** Entities each policy branch applied (unit: entities). */
	readonly applied: {
		readonly inserted: number;
		readonly overwritten: number;
		readonly keptBoth: number;
	};
	/** Entities skipped whole — a family FK points into a family that does
	 *  not arrive (unit: entities, key: root table). */
	readonly skippedEntities: Readonly<Record<string, number>>;
	/** Rows skipped — the rewritten identity still collides with a current
	 *  row (unit: rows, key: table; an overwritten root's own insert
	 *  refusal is not a skip — see the module doc). */
	readonly skippedRows: Readonly<Record<string, number>>;
	/** JSON documents carried unparseable exactly as they came (unit:
	 *  documents, key: `<table>.<column>`). */
	readonly skippedJsonDocuments: Readonly<Record<string, number>>;
	/** Identical dependents promoted to arrive (RV-8; unit: entities,
	 *  key: root table). */
	readonly promotedDependents: Readonly<Record<string, number>>;
	/** Current trace rows written back after a traces-omitted replacement
	 *  (RV-8; unit: rows, key: table). */
	readonly restoredTraceRows: Readonly<Record<string, number>>;
	/** Rows of other entities a replacement removed with no substitute
	 *  (RV-8; unit: rows, key: table). */
	readonly lostDependentRows: Readonly<Record<string, number>>;
	/** File-only references naming a file neither side carries (RV-9),
	 *  deduped per root+id, sorted. */
	readonly missingFileItems: readonly { readonly root: string; readonly id: string }[];
	/** The file-only content plan's counts (RV-9; unit: items). */
	readonly fileItems: {
		readonly inserted: number;
		readonly overwritten: number;
		readonly keptBoth: number;
		readonly total: number;
	};
	/** Why the staged result may differ from the confirmed preview —
	 *  present only when it may (see {@link MERGE_PREVIEW_DRIFT_REASONS}). */
	readonly previewDrift?: readonly MergePreviewDriftReason[];
}

// ─── The derivation ──────────────────────────────────────────────────────────

/**
 * Derive the accounting from the engine's result, the staged conflict
 * choice, and the staging's drift facts. ONE derivation: the stager builds
 * the marker's record and its log line's numbers from THIS call, so the log,
 * the marker and the recorded outcome can never disagree.
 */
export function mergeAccountingOf(
	result: MergeApplyResult,
	conflictPolicy: MergeConflictPolicy,
	previewDrift?: readonly MergePreviewDriftReason[],
): MergeAccounting {
	const fileEntries = result.mediaPlan.fileItems;
	return {
		conflictPolicy,
		applied: result.applied,
		skippedEntities: result.skippedEntities,
		skippedRows: result.skippedRows,
		skippedJsonDocuments: result.skippedJsonDocuments,
		promotedDependents: result.promotedDependents,
		restoredTraceRows: result.restoredTraceRows,
		lostDependentRows: result.lostDependentRows,
		missingFileItems: result.missingFileItems,
		fileItems: {
			inserted: fileEntries.filter((entry) => entry.action === "insert").length,
			overwritten: fileEntries.filter((entry) => entry.action === "overwrite").length,
			keptBoth: fileEntries.filter((entry) => entry.action === "reid").length,
			total: fileEntries.length,
		},
		...(previewDrift !== undefined && previewDrift.length > 0 ? { previewDrift } : {}),
	};
}

// ─── The parse ───────────────────────────────────────────────────────────────

/** A finite non-negative integer field, or null. */
function nonNegativeInt(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/** A per-table count record: every key a table name, every value a
 *  non-negative integer. Null when the shape is not that. */
function parseCountRecord(value: unknown): Readonly<Record<string, number>> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const parsed: Record<string, number> = {};
	for (const [key, count] of Object.entries(value)) {
		const parsedCount = nonNegativeInt(count);
		if (parsedCount === null) return null;
		parsed[key] = parsedCount;
	}
	return parsed;
}

function parseApplied(value: unknown): MergeAccounting["applied"] | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	const inserted = nonNegativeInt(record["inserted"]);
	const overwritten = nonNegativeInt(record["overwritten"]);
	const keptBoth = nonNegativeInt(record["keptBoth"]);
	if (inserted === null || overwritten === null || keptBoth === null) return null;
	return { inserted, overwritten, keptBoth };
}

function parseMissingFileItems(value: unknown): MergeAccounting["missingFileItems"] | null {
	if (!Array.isArray(value)) return null;
	const items: { root: string; id: string }[] = [];
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return null;
		const record = entry as Record<string, unknown>;
		if (typeof record["root"] !== "string" || typeof record["id"] !== "string") return null;
		items.push({ root: record["root"], id: record["id"] });
	}
	return items;
}

/**
 * Parse a carried accounting field-by-field, never a blind cast — the ONE
 * parse the marker gate and the result-file reader share. Null covers every
 * "not an accounting this build understands" case: the gate refuses the
 * marker as corrupt (the same policy as its sibling merge fields), the
 * result-file reader drops the field (a status display reads as data, never
 * as a data source).
 */
export function parseMergeAccounting(candidate: unknown): MergeAccounting | null {
	if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
	const record = candidate as Record<string, unknown>;
	const conflictPolicy = record["conflictPolicy"];
	if (conflictPolicy !== "keep-current" && conflictPolicy !== "take-backup" && conflictPolicy !== "keep-both") return null;
	const applied = parseApplied(record["applied"]);
	if (applied === null) return null;
	const skippedEntities = parseCountRecord(record["skippedEntities"]);
	if (skippedEntities === null) return null;
	const skippedRows = parseCountRecord(record["skippedRows"]);
	if (skippedRows === null) return null;
	const skippedJsonDocuments = parseCountRecord(record["skippedJsonDocuments"]);
	if (skippedJsonDocuments === null) return null;
	const promotedDependents = parseCountRecord(record["promotedDependents"]);
	if (promotedDependents === null) return null;
	const restoredTraceRows = parseCountRecord(record["restoredTraceRows"]);
	if (restoredTraceRows === null) return null;
	const lostDependentRows = parseCountRecord(record["lostDependentRows"]);
	if (lostDependentRows === null) return null;
	const missingFileItems = parseMissingFileItems(record["missingFileItems"]);
	if (missingFileItems === null) return null;
	if (typeof record["fileItems"] !== "object" || record["fileItems"] === null || Array.isArray(record["fileItems"])) return null;
	const fileItemsRecord = record["fileItems"] as Record<string, unknown>;
	const fileInserted = nonNegativeInt(fileItemsRecord["inserted"]);
	const fileOverwritten = nonNegativeInt(fileItemsRecord["overwritten"]);
	const fileKeptBoth = nonNegativeInt(fileItemsRecord["keptBoth"]);
	const fileTotal = nonNegativeInt(fileItemsRecord["total"]);
	if (fileInserted === null || fileOverwritten === null || fileKeptBoth === null || fileTotal === null) return null;
	let previewDrift: readonly MergePreviewDriftReason[] | undefined;
	if (record["previewDrift"] !== undefined) {
		if (!Array.isArray(record["previewDrift"])) return null;
		const reasons: MergePreviewDriftReason[] = [];
		for (const reason of record["previewDrift"]) {
			if (
				reason !== MERGE_PREVIEW_DRIFT_REASONS.libraryChangedDuringStaging &&
				reason !== MERGE_PREVIEW_DRIFT_REASONS.libraryChangedAfterCopy
			) {
				return null;
			}
			reasons.push(reason);
		}
		previewDrift = reasons;
	}
	return {
		conflictPolicy,
		applied,
		skippedEntities,
		skippedRows,
		skippedJsonDocuments,
		promotedDependents,
		restoredTraceRows,
		lostDependentRows,
		missingFileItems,
		fileItems: { inserted: fileInserted, overwritten: fileOverwritten, keptBoth: fileKeptBoth, total: fileTotal },
		...(previewDrift !== undefined ? { previewDrift } : {}),
	};
}

// ─── The log line ────────────────────────────────────────────────────────────

/**
 * Compact per-table counts for the log line — `none` when nothing skipped
 * (the engine's skips are never silent; this keeps them visible in the one
 * place the user's story is told). Moved VERBATIM from the merge staging
 * (merge-restore-staging.ts, BR-13c's live-merge-restore.ts now) with the
 * RV-11 accounting (the log line and the carried record must render from
 * ONE source).
 */
function formatSkipCounts(counts: Readonly<Record<string, number>>): string {
	const entries = Object.entries(counts).filter(([, count]) => count > 0);
	return entries.length === 0 ? "none" : entries.map(([table, count]) => `${table}=${count}`).join(", ");
}

/**
 * The counts segment of the merge-restore log line — everything
 * after the `; ` in it, named per group so each skip count says its why.
 * The live apply interpolates this verbatim; the tests pin it against the
 * engine's result, so the log's numbers are provably the result's numbers.
 */
export function mergeAccountingCountsLine(accounting: MergeAccounting): string {
	return [
		`inserted ${accounting.applied.inserted}`,
		`overwritten ${accounting.applied.overwritten}`,
		`kept both ${accounting.applied.keptBoth}`,
		`skipped entities (${formatSkipCounts(accounting.skippedEntities)})`,
		`skipped rows (${formatSkipCounts(accounting.skippedRows)})`,
		`skipped json documents (${formatSkipCounts(accounting.skippedJsonDocuments)})`,
		`promoted dependents (${formatSkipCounts(accounting.promotedDependents)})`,
		`restored traces (${formatSkipCounts(accounting.restoredTraceRows)})`,
		`lost dependent rows (${formatSkipCounts(accounting.lostDependentRows)})`,
		`file items ${accounting.fileItems.total} (inserted ${accounting.fileItems.inserted}, overwritten ${accounting.fileItems.overwritten}, kept both ${accounting.fileItems.keptBoth})`,
		`missing file refs ${accounting.missingFileItems.length}`,
	].join(", ");
}
