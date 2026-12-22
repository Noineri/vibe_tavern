/**
 * The merge's media operations of the pending-restore hook (DATA_BACKUP_
 * RESTORE_PLAN BR-8, wave 5) — one cohesive concern, extracted from
 * pending-restore.ts when the merge mode pushed that file over its 800-line
 * arch-gate cap (the recorded-outcome extraction to restore-result.ts set
 * the precedent). The orchestrator (`applyPendingRestore`) stays the one
 * boot-contract owner: this module holds only the merge's own items — the
 * folder/file moves the merge staging derived — and nothing else of the
 * swap. Since RV-10 it also owns the move primitive ITSELF
 * (`applyMergeOps`), generalized over relative-path moves so the file-only
 * content ops (pending-merge-files.ts) run the SAME loop — one primitive,
 * one journal contract, two op kinds; the marker's journal names a
 * completed op of either kind `media-swapped` ("a merge op applied: the
 * staged copy `from` is in place at `path`").
 *
 * Each op is the SAME move-aside-then-in primitive the item swap uses, at
 * folder/file granularity: the live content at the op's target moves aside
 * whole (never deleted) into the replaced folder, then the staged copy
 * inside the extraction moves into its place. A re-id'd entity's folder
 * lands under its NEW name with the identity file already rewritten in the
 * staged tree by the derivation (`live-merge-restore.ts`, BR-13c — the
 * merge staging it replaced), so the apply is
 * a pure rename. Journal discipline — the rollback contract
 * rides on it: the op's INTENT (`pending`, carrying its extraction-relative
 * `from`) is journaled BEFORE its first rename, the aside is journaled as
 * `moved-aside` THE MOMENT it completes (before the into-place rename can
 * fail — a failure then rolls the live content back from the replaced folder
 * instead of the clean rollback tail deleting the folder with the only live
 * copy in it), and the completed op is journaled as `media-swapped` (with
 * its extraction-relative `from`); a resume that finds the op complete but
 * unjournaled reconciles the journal first. The marker is saved through the
 * hook's own writer seam around each journal write — the crash contract is
 * the hook's: each op's state derives from file existence, so a crash
 * anywhere before the journal write is recovered by running the same logic
 * again.
 */

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PendingMergeMediaOp, PendingRestoreJournalEntry } from "../domain/backup/restore-service.js";
import { contentDigestOf, journalStateOf, setJournalState, type StagedContentDigest } from "./pending-restore-reconcile.js";

/** The facts the ops move between — the hook's gated MarkerFacts, narrowed
 *  to the paths this module touches (structural: the hook passes its own). */
export interface MergeMediaFacts {
	readonly dataDirAbs: string;
	/** The extraction's data-dir root (the staged media lives here). */
	readonly scopeRoot: string;
	readonly replacedDirAbs: string;
	readonly mediaOps: readonly PendingMergeMediaOp[];
	/** Mutated as ops complete — the hook journals and saves around this. */
	readonly journal: PendingRestoreJournalEntry[];
}

/** The fact subset the move primitive itself reads — shared with the file
 *  ops' module (RV-10), whose facts are these plus its own op list. */
export interface MergeOpFacts {
	readonly dataDirAbs: string;
	/** The extraction's data-dir root (the staged copy lives here). */
	readonly scopeRoot: string;
	readonly replacedDirAbs: string;
	/** Mutated as ops complete — the hook journals and saves around this. */
	readonly journal: PendingRestoreJournalEntry[];
}

/** One op's two relative paths: where the staged copy sits inside the
 *  extraction and where it lands under the data dir. Each op kind derives
 *  these through its own marker shape (media ops inline below, file ops
 *  through `mergeFileOpPaths`) and the primitive stays kind-blind. */
export interface MergeOpMove {
	readonly targetRel: string;
	readonly fromRel: string;
}

/**
 * The move-aside-then-in primitive over a list of relative-path moves —
 * THE apply loop of every merge op beyond the database (media and file
 * ops alike), journaling as each completes (`saveMarker` is the hook's
 * marker-writer seam; `stagedDigests` collects each op's staged-content
 * fingerprint captured before its into-place move, the completion
 * verification's reference). Throws on a damaged staged set — the caller's
 * rollback covers it exactly as an item swap's failure does.
 */
export async function applyMergeOps(
	facts: MergeOpFacts,
	ops: readonly MergeOpMove[],
	move: (from: string, to: string) => Promise<void>,
	saveMarker: () => Promise<void>,
	exists: (path: string) => Promise<boolean>,
	stagedDigests: Map<string, StagedContentDigest>,
): Promise<void> {
	for (const op of ops) {
		const targetRel = op.targetRel;
		const fromRel = op.fromRel;
		if (journalStateOf(facts.journal, targetRel)?.kind === "media-swapped") continue;
		// The op's INTENT, before its first rename — the same durable-intent
		// rule the item swap runs on (RV-2): the intent carries `from`, so a
		// crash inside the op's first move still tells the rollback where the
		// staged copy lives.
		if (journalStateOf(facts.journal, targetRel) === undefined) {
			setJournalState(facts.journal, { path: targetRel, kind: "pending", from: fromRel });
			await saveMarker();
		}
		const stagedAbs = join(facts.scopeRoot, ...fromRel.split("/"));
		const targetAbs = join(facts.dataDirAbs, ...targetRel.split("/"));
		const asideAbs = join(facts.replacedDirAbs, ...targetRel.split("/"));
		if (!(await exists(stagedAbs))) {
			// The extraction copy is consumed (the renames above moved it) —
			// with the target present that IS the resume state; without it
			// the staged set is damaged. A resume from the crash window
			// between the into-place rename and its journal write lands here
			// with the op unjournaled: reconcile the journal NOW, before
			// anything later can fail — a rollback must know the op completed
			// (its old content sits in the replaced folder), or a clean tail
			// would delete that folder with the only live copy in it.
			if (!(await exists(targetAbs))) {
				throw new Error(`the merge staged set is damaged: ${fromRel} is missing`);
			}
			setJournalState(facts.journal, { path: targetRel, kind: "media-swapped", from: fromRel });
			await saveMarker();
		} else {
			if (await exists(targetAbs)) {
				// The live content moves aside whole — never deleted; the
				// aside is journaled THE MOMENT it completes, so a failure of
				// the into-place rename below (or of anything after it)
				// rolls the live content back from the replaced folder
				// instead of a journal-less clean rollback tail deleting the
				// only copy with it.
				await mkdir(dirname(asideAbs), { recursive: true });
				await move(targetAbs, asideAbs);
				setJournalState(facts.journal, { path: targetRel, kind: "moved-aside" });
				await saveMarker();
			}
			await mkdir(dirname(targetAbs), { recursive: true });
			// The staged content's fingerprint, captured BEFORE the move — the
			// completion verifies whatever lands at the target against it.
			const stagedDigest = await contentDigestOf(stagedAbs);
			stagedDigests.set(targetRel, stagedDigest);
			await move(stagedAbs, targetAbs);
			setJournalState(facts.journal, { path: targetRel, kind: "media-swapped", from: fromRel, size: stagedDigest.size, sha256: stagedDigest.sha256 });
			await saveMarker();
		}
	}
}

/**
 * Apply every merge media op, idempotently — the media ops' derivation of
 * the shared primitive above (`{folder}/{name}` relative paths on both
 * sides). See {@link applyMergeOps} for the journal contract.
 */
export async function applyMergeMediaOps(
	facts: MergeMediaFacts,
	move: (from: string, to: string) => Promise<void>,
	saveMarker: () => Promise<void>,
	exists: (path: string) => Promise<boolean>,
	stagedDigests: Map<string, StagedContentDigest>,
): Promise<void> {
	await applyMergeOps(
		facts,
		facts.mediaOps.map((op) => ({ targetRel: `${op.folder}/${op.toName}`, fromRel: `${op.folder}/${op.fromName}` })),
		move,
		saveMarker,
		exists,
		stagedDigests,
	);
}
