/**
 * The merge engine's RESULT types, moved VERBATIM out of
 * backup-merge-apply.ts with BR-13a — the live destination's input work
 * pushed the engine over its arch-gate cap, and this is the same extraction
 * remedy as every phase helper before it (merge-apply-statements.ts,
 * merge-apply-insert.ts, …). Types only — no behavior; the engine's module
 * doc carries the merge's rules. backup-merge-apply.ts re-exports every
 * name, so every importer keeps its path (the MERGE_CONFLICT_POLICIES
 * precedent).
 */

import type { MergeFilePlanEntry } from "./merge-file-plan.js";

/** One arriving media-bearing entity the stager must move a folder for. */
export interface MergeMediaEntityEntry {
	readonly kind: "character" | "persona";
	/** The entity's id in the BACKUP (the staged folder's identity). */
	readonly backupId: string;
	/** The id the entity carries after the merge (fresh when re-id'd). */
	readonly appliedId: string;
	readonly action: "insert" | "overwrite" | "reid";
	/** The arriving display name, for the stager's directory-name derivation. */
	readonly displayName: string;
}

/** One flat legacy asset the stager must place (`assets/{id}.{ext}`). */
export interface MergeMediaAssetEntry {
	readonly attachment?: true;
	readonly fromAssetId: string;
	/** Equal to `fromAssetId` for a plain copy; fresh when relocated. */
	readonly toAssetId: string;
}

export interface MergeMediaPlan {
	readonly entities: readonly MergeMediaEntityEntry[];
	readonly assets: readonly MergeMediaAssetEntry[];
	/** RV-9: the arriving file-only content — user themes and file-backed
	 *  skills — under the ONE conflict choice (merge-file-plan.ts's planner;
	 *  the file operations that place them are RV-10's). */
	readonly fileItems: readonly MergeFilePlanEntry[];
}

export interface MergeApplyResult {
	readonly mediaPlan: MergeMediaPlan;
	/** Where the merged result stands — the copy path, or the working
	 *  database's own path on a live run (BR-13a). */
	readonly destinationPath: string;
	/** How many entities each policy branch applied (diagnostics for the log). */
	readonly applied: {
		readonly inserted: number;
		readonly overwritten: number;
		readonly keptBoth: number;
	};
	/** Arriving entities skipped WHOLE (family included) because a family FK
	 *  of theirs points into the family of an entity that does not arrive —
	 *  counted per ROOT table (diagnostics for the log; see the engine's
	 *  module doc). */
	readonly skippedEntities: Readonly<Record<string, number>>;
	/** Arriving family rows skipped because their rewritten identity still
	 *  collides with a current row (unresolvable keys, content-addressed
	 *  chunks) — counted per table (diagnostics for the log). */
	readonly skippedRows: Readonly<Record<string, number>>;
	/** Arriving JSON documents that could not be parsed and were carried
	 *  exactly as they came (BR-8b's no-silent-skip rule) — counted per
	 *  `<table>.<column>`. */
	readonly skippedJsonDocuments: Readonly<Record<string, number>>;
	/** Identical dependent entities promoted to arrive because they hang on a
	 *  parent arriving by replacement or fresh identity, and that actually
	 *  arrived (skip-decided ones count under `skippedEntities`) — per ROOT
	 *  table (RV-8; see the engine's module doc). */
	readonly promotedDependents: Readonly<Record<string, number>>;
	/** Current-install trace rows written back after a traces-omitted
	 *  replacement — the resolvable local associations preserved (RV-8) —
	 *  per table. */
	readonly restoredTraceRows: Readonly<Record<string, number>>;
	/** Rows of OTHER entities that a «take from backup» replacement removed
	 *  and that neither arrived again nor were written back — per table, the
	 *  replacement's named cost (RV-8's no-silent-loss rule). */
	readonly lostDependentRows: Readonly<Record<string, number>>;
	/** File-only content references inside ARRIVING rows that name a file
	 *  neither side carries — counted and named (RV-9), never a refusal
	 *  (the owner's rule of 2026-12-12). Deduped per root+id, sorted. */
	readonly missingFileItems: readonly { readonly root: string; readonly id: string }[];
}
