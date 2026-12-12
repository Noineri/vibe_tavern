/**
 * The item-swap primitive of the pending-restore hook (DATA_BACKUP_RESTORE_
 * PLAN BR-6, wave 4; durable intent RV-2, wave 9) — one cohesive concern,
 * extracted from pending-restore.ts when the aside-move journaling pushed
 * that file over its 800-line arch-gate cap (the recorded-outcome extraction
 * to restore-result.ts and the merge's media ops to pending-merge-media.ts
 * set the precedent).
 *
 * Swap one item, idempotently: the item's INTENT (`pending`) is written to
 * the marker BEFORE its first rename — the crash window between a rename and
 * its journal write cannot be closed, so the intent must precede the move it
 * describes; then the live content moves aside whole into the replaced
 * folder, then the staged copy moves into its place. Every COMPLETED move is
 * journaled and SAVED the moment it lands (the caller's marker-writer seam is
 * threaded through): an aside as `moved-aside`, the whole item as `swapped`
 * together with the staged content's fingerprint (byte size + SHA-256,
 * captured before the move — the completion verification's reference) —
 * a failure of the into-place rename (or of anything later) rolls the moved
 * content back from the replaced folder, never lets the clean rollback tail
 * delete the folder with the only copy in it. The state is derived from file
 * existence, so a crash anywhere between two saves is recovered by running
 * the same logic again — and the journal's per-item states let the resumed
 * run's reconcile (pending-restore-reconcile.ts) tell a completed forward
 * move from a completed undo.
 */

import { mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SNAPSHOT_ARCHIVE_NAME } from "../domain/backup/backup-service.js";
import type { MarkerFacts } from "./pending-restore-marker-gate.js";
import { contentDigestOf, DB_SIDECAR_SUFFIXES, journalStateOf, setJournalState, type StagedContentDigest } from "./pending-restore-reconcile.js";

// ─── Small helpers ───────────────────────────────────────────────────────────

/** Existence probes shared with the hook (ONE definition, imported back —
 *  the rollback and the extras walk use the same semantics). */
export const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

export const isFile = (path: string): Promise<boolean> =>
	stat(path).then((entry) => entry.isFile(), () => false);

// The sidecars that travel with the DB file live with the journal's
// reconciliation (pending-restore-reconcile.ts) — the undo and the clean
// tail's account guard need the same list; this module imports it back.

// ─── The primitive ───────────────────────────────────────────────────────────

/**
 * Swap one item, idempotently: the intent is journaled before the first
 * rename and every completed move is journaled and saved as it lands (see
 * the module doc). `dbPath` is the RESOLVED live DB path (the hook resolves
 * it once); `saveMarker` is the caller's marker-writer seam — every journal
 * write below persists through it before the next move starts;
 * `stagedDigests` collects each item's staged-content fingerprint
 * (byte size + SHA-256) captured BEFORE the into-place rename — the
 * completion verification's reference, and the resumed run's through the
 * journaled copy of the same numbers.
 */
export async function swapItem(
	dbPath: string,
	facts: MarkerFacts,
	item: string,
	stagedDbAbs: string,
	move: (from: string, to: string) => Promise<void>,
	saveMarker: () => Promise<void>,
	stagedDigests: Map<string, StagedContentDigest>,
): Promise<void> {
	const isDb = item === SNAPSHOT_ARCHIVE_NAME;
	const stagedAbs = isDb ? stagedDbAbs : join(facts.scopeRoot, ...item.split("/"));
	const targetAbs = isDb ? dbPath : join(facts.dataDirAbs, ...item.split("/"));
	const asideAbs = isDb ? join(facts.replacedDirAbs, SNAPSHOT_ARCHIVE_NAME) : join(facts.replacedDirAbs, ...item.split("/"));
	// The INTENT, before the first rename: a crash inside the item's first
	// move leaves a marker that names the item, so the rollback's file-derived
	// undo (and the resumed run's reconcile) knows an aside copy may exist
	// even when no completed move names it.
	if (journalStateOf(facts.journal, item) === undefined) {
		setJournalState(facts.journal, { path: item, kind: "pending" });
		await saveMarker();
	}
	if (!(await isFile(stagedAbs))) {
		// The extraction copy is consumed. Renames MOVE — the staged copy can
		// only vanish through this item's own into-place rename — so a
		// consumed copy with the item present at its target IS the resume
		// state "already fully in place, only the journal write was lost": the
		// caller journals it and moves on (no staged copy remains to
		// fingerprint, so the entry carries no digest and the completion
		// verifies this item by presence — its truth is the reconcile's). An
		// existing local item additionally has its old bytes aside; a FRESH
		// item (the install never had this file) legitimately does not — its
		// absence proves nothing wrong. Without the target, nothing placed
		// the item: a damaged staged set.
		if (await isFile(targetAbs)) {
			setJournalState(facts.journal, { path: item, kind: "swapped" });
			await saveMarker();
			return;
		}
		throw new Error(`the staged set is damaged: ${item} is missing`);
	}
	if (isDb) {
		// The old DB's sidecars travel with it — and a resumed run moves any
		// sidecar the crashed pass left behind aside BEFORE the staged
		// snapshot lands (a stale WAL next to the new database would corrupt
		// it). rename overwrites, so a twice-moved sidecar stays correct.
		// Every completed aside move is journaled AND SAVED immediately: a
		// failure of the into-place rename (or of anything later) must roll
		// the moved content back from the replaced folder, never let the
		// clean rollback tail delete the folder with the only copy in it.
		for (const suffix of DB_SIDECAR_SUFFIXES) {
			const sidecar = targetAbs + suffix;
			const asideSidecar = asideAbs + suffix;
			if ((await exists(sidecar)) && !(await exists(asideSidecar))) {
				await move(sidecar, asideSidecar);
				setJournalState(facts.journal, { path: item + suffix, kind: "moved-aside" });
				await saveMarker();
			}
		}
		if (await exists(targetAbs)) {
			await move(targetAbs, asideAbs);
			setJournalState(facts.journal, { path: item, kind: "moved-aside" });
			await saveMarker();
		}
	} else if ((await exists(targetAbs)) && !(await exists(asideAbs))) {
		// Fresh item: the old bytes move aside first (same volume — a rename).
		// A resumed mid-item crash finds the aside copy already there and
		// skips this (its target is then absent, so the staged rename lands
		// without an aside overwrite). Journaled and saved at once — see the
		// DB branch.
		await mkdir(dirname(asideAbs), { recursive: true });
		await move(targetAbs, asideAbs);
		setJournalState(facts.journal, { path: item, kind: "moved-aside" });
		await saveMarker();
	}
	await mkdir(dirname(targetAbs), { recursive: true });
	// The staged content's fingerprint, captured BEFORE the move: whatever
	// later lands at the target must match these numbers, or the completion
	// never records `applied` (RV-2's verification).
	const stagedDigest = await contentDigestOf(stagedAbs);
	stagedDigests.set(item, stagedDigest);
	await move(stagedAbs, targetAbs);
	setJournalState(facts.journal, { path: item, kind: "swapped", size: stagedDigest.size, sha256: stagedDigest.sha256 });
	await saveMarker();
}
