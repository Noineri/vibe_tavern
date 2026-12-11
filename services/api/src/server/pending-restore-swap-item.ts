/**
 * The item-swap primitive of the pending-restore hook (DATA_BACKUP_RESTORE_
 * PLAN BR-6, wave 4) — one cohesive concern, extracted from pending-restore.ts
 * when the aside-move journaling pushed that file over its 800-line arch-gate
 * cap (the recorded-outcome extraction to restore-result.ts and the merge's
 * media ops to pending-merge-media.ts set the precedent).
 *
 * Swap one item, idempotently: the live content moves aside whole into the
 * replaced folder, then the staged copy moves into its place, and every
 * COMPLETED aside move is journaled as `moved-aside` the moment it lands —
 * a failure of the into-place rename (or of anything later) rolls the moved
 * content back from the replaced folder, never lets the clean rollback tail
 * delete the folder with the only copy in it. The state is derived from file
 * existence, so a crash anywhere before the journal write is recovered by
 * running the same logic again.
 */

import { mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SNAPSHOT_ARCHIVE_NAME } from "../domain/backup/backup-service.js";
import type { MarkerFacts } from "./pending-restore-marker-gate.js";

// ─── Small helpers ───────────────────────────────────────────────────────────

/** Existence probes shared with the hook (ONE definition, imported back —
 *  the rollback and the extras walk use the same semantics). */
export const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

export const isFile = (path: string): Promise<boolean> =>
	stat(path).then((entry) => entry.isFile(), () => false);

// ─── Constants ───────────────────────────────────────────────────────────────

/** Sidecars that travel with the DB file, wherever it goes. */
export const DB_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;

// ─── The primitive ───────────────────────────────────────────────────────────

/**
 * Swap one item, idempotently: the state is derived from file existence, so
 * a crash anywhere before the journal write lands is recovered by running
 * the same logic again. `dbPath` is the RESOLVED live DB path (the hook
 * resolves it once); journal pushes land in the shared journal array the
 * caller saves through its marker-writer seam.
 */
export async function swapItem(
	dbPath: string,
	facts: MarkerFacts,
	item: string,
	stagedDbAbs: string,
	move: (from: string, to: string) => Promise<void>,
): Promise<void> {
	const isDb = item === SNAPSHOT_ARCHIVE_NAME;
	const stagedAbs = isDb ? stagedDbAbs : join(facts.scopeRoot, ...item.split("/"));
	const targetAbs = isDb ? dbPath : join(facts.dataDirAbs, ...item.split("/"));
	const asideAbs = isDb ? join(facts.replacedDirAbs, SNAPSHOT_ARCHIVE_NAME) : join(facts.replacedDirAbs, ...item.split("/"));
	if (!(await isFile(stagedAbs))) {
		// The extraction copy is consumed. Renames MOVE — the staged copy can
		// only vanish through this item's own into-place rename — so a
		// consumed copy with the item present at its target IS the resume
		// state "already fully in place, only the journal write was lost": the
		// caller journals it and moves on. An existing local item additionally
		// has its old bytes aside; a FRESH item (the install never had this
		// file) legitimately does not — its absence proves nothing wrong.
		// Without the target, nothing placed the item: a damaged staged set.
		if (await isFile(targetAbs)) return;
		throw new Error(`the staged set is damaged: ${item} is missing`);
	}
	if (isDb) {
		// The old DB's sidecars travel with it — and a resumed run moves any
		// sidecar the crashed pass left behind aside BEFORE the staged
		// snapshot lands (a stale WAL next to the new database would corrupt
		// it). rename overwrites, so a twice-moved sidecar stays correct.
		// Every completed aside move is journaled immediately: a failure of
		// the into-place rename (or of a later item) must roll the moved
		// content back from the replaced folder, never let the clean
		// rollback tail delete the folder with the only copy in it.
		for (const suffix of DB_SIDECAR_SUFFIXES) {
			const sidecar = targetAbs + suffix;
			const asideSidecar = asideAbs + suffix;
			if ((await exists(sidecar)) && !(await exists(asideSidecar))) {
				await move(sidecar, asideSidecar);
				facts.journal.push({ path: item + suffix, kind: "moved-aside" });
			}
		}
		if (await exists(targetAbs)) {
			await move(targetAbs, asideAbs);
			facts.journal.push({ path: item, kind: "moved-aside" });
		}
	} else if ((await exists(targetAbs)) && !(await exists(asideAbs))) {
		// Fresh item: the old bytes move aside first (same volume — a rename).
		// A resumed mid-item crash finds the aside copy already there and
		// skips this (its target is then absent, so the staged rename lands
		// without an aside overwrite). Journaled at once — see the DB branch.
		await mkdir(dirname(asideAbs), { recursive: true });
		await move(targetAbs, asideAbs);
		facts.journal.push({ path: item, kind: "moved-aside" });
	}
	await mkdir(dirname(targetAbs), { recursive: true });
	await move(stagedAbs, targetAbs);
}
