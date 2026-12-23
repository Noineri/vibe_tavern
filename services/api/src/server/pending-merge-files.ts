/**
 * The merge's FILE-ONLY content operations of the pending-restore hook
 * (DATA_BACKUP_RESTORE_PLAN RV-10, wave 9 item 10) — the sibling of
 * pending-merge-media.ts for the op kinds RV-10 added: a user theme file
 * (`themes/<id>.css`) and a whole file-backed skill folder
 * (`<skillRoot>/<id>/`, nested structure included) chosen by the engine's
 * file plan (RV-9's `MergeFilePlanEntry`, derived against the staged tree —
 * the staged flow derived a marker's, the live merge derives its own since
 * BR-13c — and validated by the marker gate).
 *
 * The apply loop is NOT forked: this module derives each op's two relative
 * paths through the ONE derivation (`mergeFileOpPaths`, the marker shape's
 * own) and hands them to the shared move-aside-then-in primitive
 * (`applyMergeOps` in pending-merge-media.ts) — the same intent-before-move
 * journaling, the same aside-first preservation of the live content, the
 * same `media-swapped` completion entries with their staged fingerprints.
 * Applied AFTER the merged database and the media ops, within the same
 * journalled swap: a failure at any file move rolls the database back with
 * the files — all of them or none — and a kill at any move converges on the
 * next start through the journal's reconciliation. The path derivation
 * (`mergeFileOpPaths`) lives with the marker's shape in
 * restore-service.ts so the reconcile, the rollback and the hook's
 * completion verification name the items identically.
 */

import type { PendingMergeFileOp } from "../domain/backup/restore-service.js";
import { mergeFileOpPaths } from "../domain/backup/restore-service.js";
import { applyMergeOps, type MergeOpFacts } from "./pending-merge-media.js";
import type { StagedContentDigest } from "./pending-restore-reconcile.js";

/** The facts the file ops move between — the hook's gated MarkerFacts,
 *  narrowed to what the primitive reads plus this kind's op list. */
export interface MergeFileFacts extends MergeOpFacts {
	readonly fileOps: readonly PendingMergeFileOp[];
}

/**
 * Apply every merge file op, idempotently, through the shared primitive
 * (see pending-merge-media.ts for the journal contract). Throws on a
 * damaged staged set — the caller's rollback covers it exactly as an item
 * swap's failure does.
 */
export async function applyMergeFileOps(
	facts: MergeFileFacts,
	move: (from: string, to: string) => Promise<void>,
	saveMarker: () => Promise<void>,
	exists: (path: string) => Promise<boolean>,
	stagedDigests: Map<string, StagedContentDigest>,
): Promise<void> {
	await applyMergeOps(facts, facts.fileOps.map(mergeFileOpPaths), move, saveMarker, exists, stagedDigests);
}
