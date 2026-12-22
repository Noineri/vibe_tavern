/**
 * The merge operations' LIVE applier (DATA_BACKUP_RESTORE_PLAN BR-13c) — the
 * ONE entry point that applies a merge's media and file operations for a
 * caller that runs WHILE THE SERVER LIVES: the start-up hook's own appliers
 * (pending-merge-media.ts's `applyMergeOps` move-aside-then-in primitive —
 * the same loop, the same aside-first preservation of live content), reached
 * WITHOUT a marker. The start-up hook keeps its own paths (it applies a merge
 * marker written by an older build, journaled and roll-back-able); this
 * module is the no-marker form of the same operations for the live apply
 * (`live-merge-restore.ts`): there is no journal to persist, so the hook's
 * marker-writer seam is a no-op and the journal lives in memory for the run,
 * and there is no rollback to run — a failed operation is REPORTED, by its
 * data-dir-relative target path and the failure's message, and the run goes
 * on with the remaining operations (the outcome carries the failures; the
 * restore point the live apply wrote is where a replace can recover from).
 *
 * The move primitive is the hook's own — every operation still moves the live
 * content at its target aside WHOLE (never deleted) into the aside folder
 * before the staged copy moves in, so a re-id'd or overwritten folder keeps
 * its prior bytes recoverable; the report's failures are the caller's
 * `failedFiles` record, never a silent loss.
 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { renameWithRetry } from "@vibe-tavern/db";
import {
	mergeFileOpPaths,
	type PendingMergeFileOp,
	type PendingMergeMediaOp,
	type PendingRestoreJournalEntry,
} from "../domain/backup/restore-service.js";
import { exists } from "./pending-restore-swap-item.js";
import { applyMergeOps, type MergeOpFacts } from "./pending-merge-media.js";

/** The paths and operations one live apply moves between — the hook's gated
 *  facts' shape, narrowed to what the primitive reads, WITHOUT the journal
 *  and the marker-writer seam (the live apply owns neither on disk). */
export interface LiveMergeOpsInput {
	/** The install's data directory (resolved). */
	readonly dataDirAbs: string;
	/** The staged tree's data-dir root — the staged copies live here (the
	 *  extraction's scope root, the same reading the hook's facts carry). */
	readonly scopeRoot: string;
	/** Where live content an operation overwrites moves aside — created per
	 *  move exactly as the hook's replaced folder is. */
	readonly replacedDirAbs: string;
	readonly mediaOps: readonly PendingMergeMediaOp[];
	readonly fileOps: readonly PendingMergeFileOp[];
	/** Stale portrait files to move aside (a portrait archive's plan names
	 *  them) — the hook applies them beside the ops for a portrait merge;
	 *  the live apply keeps that, aside-only, never deleted. */
	readonly portraitExtras?: readonly string[];
	/** The rename seam — every move goes through it. Defaults to the db
	 *  package's `renameWithRetry` (the hook's own default); a test forces a
	 *  named failure on a named destination. */
	readonly move?: (from: string, to: string) => Promise<void>;
}

/** What one live application did. `applied` counts the operations that
 *  landed (a portrait extra that existed to move counts as one — it is a
 *  move the plan asked for); `failed` names every operation that did not
 *  land, in order, by target path and reason. */
export interface LiveMergeOpsReport {
	readonly applied: number;
	readonly failed: readonly { readonly name: string; readonly reason: string }[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Apply a merge's media and file operations (and a portrait archive's stale
 * portrait extras) against the live tree, through the hook's ONE primitive,
 * one operation at a time: a failed operation is recorded by name and the
 * remaining operations still run. Never throws for an operation's failure —
 * the report is the outcome's source; an unexpected failure of the module's
 * own setup propagates (there is nothing to record it against).
 */
export async function applyMergeOpsLive(input: LiveMergeOpsInput): Promise<LiveMergeOpsReport> {
	const move = input.move ?? renameWithRetry;
	// The hook's journal discipline without the disk: the entries are the
	// primitive's own idempotency bookkeeping for this run (a fresh journal
	// skips nothing), and the marker-writer seam is a no-op — there is no
	// marker to save.
	const journal: PendingRestoreJournalEntry[] = [];
	const facts: MergeOpFacts = {
		dataDirAbs: input.dataDirAbs,
		scopeRoot: input.scopeRoot,
		replacedDirAbs: input.replacedDirAbs,
		journal,
	};
	const saveMarker = async (): Promise<void> => {};
	const stagedDigests = new Map<string, { readonly size: number; readonly sha256: string }>();

	const ops = [
		...input.mediaOps.map((op) => ({ targetRel: `${op.folder}/${op.toName}`, fromRel: `${op.folder}/${op.fromName}` })),
		...input.fileOps.map(mergeFileOpPaths),
	];
	const failed: { name: string; reason: string }[] = [];
	let applied = 0;
	for (const op of ops) {
		try {
			await applyMergeOps(facts, [op], move, saveMarker, exists, stagedDigests);
			applied += 1;
		} catch (error) {
			failed.push({ name: op.targetRel, reason: messageOf(error) });
		}
	}

	// The portrait extras: aside-only moves (the hook's extras handling for a
	// portrait merge — the live content moves aside, never deleted; the
	// staged tree brings nothing for them).
	for (const extra of input.portraitExtras ?? []) {
		const targetAbs = join(input.dataDirAbs, ...extra.split("/"));
		const asideAbs = join(input.replacedDirAbs, ...extra.split("/"));
		try {
			if (!(await exists(targetAbs))) continue; // resumed/absent: nothing to move
			await mkdir(dirname(asideAbs), { recursive: true });
			await move(targetAbs, asideAbs);
			applied += 1;
		} catch (error) {
			failed.push({ name: extra, reason: messageOf(error) });
		}
	}

	return { applied, failed };
}
