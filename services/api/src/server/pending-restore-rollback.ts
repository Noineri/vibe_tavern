/**
 * The pending-restore swap's rollback (DATA_BACKUP_RESTORE_PLAN BR-6; the
 * file-derived undo and the account guard are RV-2, wave 9) — one cohesive
 * concern, extracted from pending-restore.ts when the durable intent pushed
 * that file over its 800-line arch-gate cap (the recorded outcome,
 * swap-item, merge-media and reconcile extractions set the precedent).
 *
 * Roll the swap back through the journal in reverse — each item's undo
 * derived from its FILES (pending-restore-reconcile.ts: the mirror of the
 * forward swap's existence logic) and journaled as it completes — restore
 * what the undo cannot from the restore point, and record the outcome. A
 * clean rollback removes everything the attempt added THAT the journal
 * accounts for; a partial one keeps the marker with the journal's per-item
 * truth so the next start reconciles it and resumes to one whole state.
 * The orchestrator (applyPendingRestore) stays the one boot-contract owner;
 * this module holds only the rollback and its record's builder.
 */

import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { extractArchive } from "./archive-extract.js";
import { SNAPSHOT_ARCHIVE_NAME } from "../domain/backup/backup-service.js";
import { restoreItemTempRoot } from "../domain/backup/upload-staging.js";
import {
	mergeFileOpPaths,
	pendingRestoreMarkerPath,
	writeMarker,
	type PendingRestoreJournalEntry,
	type PendingRestoreMarker,
} from "../domain/backup/restore-service.js";
import type { MarkerFacts } from "./pending-restore-marker-gate.js";
import { setJournalState, undoJournalItem, unaccountedAsideFiles } from "./pending-restore-reconcile.js";
import { exists } from "./pending-restore-swap-item.js";
import type { AutoBackupLog } from "../domain/backup/auto-backup-service.js";
import { RESULT_VERSION, writeResultBestEffort, type PendingRestoreResult } from "./restore-result.js";

/** The seams the rollback needs of the hook's input — structural: the hook
 *  passes its own `ApplyPendingRestoreInput` (log + the marker-writer seam;
 *  the rename seam arrives through `move`). */
export interface RollbackSeams {
	/** Injected logger — the boot wiring owns the console. */
	readonly log: AutoBackupLog;
	/** The marker-writer seam — every undo save and the rollback record ride
	 *  it (SU-12/A1), so a test can fail exactly one save. */
	readonly writeMarker?: typeof writeMarker;
}

/**
 * The cleanly rolled-back swap's exact marker shape (SU-12/A1 R5): the
 * marker the swap began with, plus the persisted item list, the replaced
 * folder and the journal — and `swapRolledBack: true`, the field that makes
 * the NEXT start move nothing (the old install is live). The sibling of the
 * completion builder in pending-restore.ts; a marker claiming both records
 * is refused by the gate as corrupt.
 */
export function buildRolledBackMarker(
	marker: PendingRestoreMarker,
	stagedItems: readonly string[],
	replacedDirName: string,
	journal: readonly PendingRestoreJournalEntry[],
): PendingRestoreMarker {
	return {
		...marker,
		staged: [...stagedItems],
		replacedDir: replacedDirName,
		journal,
		swapRolledBack: true,
	};
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Roll the swap back through the journal in reverse, restore what the undo
 * cannot from the restore point, and record the outcome. Never throws: the
 * outcome is always a recorded result.
 */
export async function rollBackAndRecord(
	input: RollbackSeams,
	facts: MarkerFacts,
	dataDir: string,
	dbPath: string,
	stagedDbAbs: string,
	move: (from: string, to: string) => Promise<void>,
	now: () => Date,
	originalError: unknown,
): Promise<PendingRestoreResult> {
	// (the same marker-writer seam applyChecked binds — the per-item undo
	// saves and the record save ride it so a test can fail exactly one save)
	const saveMarkerImpl = input.writeMarker ?? writeMarker;
	const saveRollbackMarker = async (): Promise<void> => {
		await saveMarkerImpl(dataDir, join(dataDir, "backups"), {
			...facts.marker,
			staged: [...facts.stagedItems],
			replacedDir: facts.replacedDirName,
			journal: facts.journal,
		});
	};
	const failures: string[] = [];
	const failedPaths = new Set<string>();
	// The walk covers every item the marker's OWN set names, not only the
	// journaled ones (RV-2): an unresolvable trigger can fire on items the
	// journal never intended (an old release's reduced journal) — their undo
	// runs from a synthetic intent so the restore-point fallback reaches them
	// exactly as it reaches a journaled item.
	const journaled = new Set(facts.journal.map((entry) => entry.path));
	const unjournaled: PendingRestoreJournalEntry[] = [
		...facts.stagedItems.filter((path) => !journaled.has(path)).map((path) => ({ path, kind: "pending" as const })),
		...facts.mediaOps
			.map((op) => ({ path: `${op.folder}/${op.toName}`, from: `${op.folder}/${op.fromName}` }))
			.filter((op) => !journaled.has(op.path))
			.map((op) => ({ path: op.path, kind: "pending" as const, from: op.from })),
		// The file ops' intents ride the same list (RV-10): an op the swap
		// never reached (or whose intent write was lost) is undone from its
		// files exactly like a journaled one.
		...facts.fileOps
			.map((op) => mergeFileOpPaths(op))
			.filter((op) => !journaled.has(op.targetRel))
			.map((op) => ({ path: op.targetRel, kind: "pending" as const, from: op.fromRel })),
	];
	for (const entry of [...[...facts.journal].reverse(), ...unjournaled]) {
		const isDb = entry.path === SNAPSHOT_ARCHIVE_NAME;
		const targetAbs = isDb ? dbPath : join(facts.dataDirAbs, ...entry.path.split("/"));
		// The staged slot the undo returns content to: a media item's source
		// (`from`) may differ from its live path (a re-id'd folder landed
		// under a new name); a media INTENT carries the same `from`.
		const stagedSourceAbs = entry.from !== undefined
			? join(facts.scopeRoot, ...entry.from.split("/"))
			: isDb
				? stagedDbAbs
				: join(facts.scopeRoot, ...entry.path.split("/"));
		const asideAbs = isDb ? join(facts.replacedDirAbs, SNAPSHOT_ARCHIVE_NAME) : join(facts.replacedDirAbs, ...entry.path.split("/"));
		try {
			// The undo reads the item's copies, never the entry's word — an
			// interrupted rollback's unjournaled undo, an intent whose first
			// move landed unjournaled, an old release's appended journal: all
			// derive the same correct restore from what is actually on disk.
			// Only the marker's OWN items may rename their content back into
			// the extraction — a moved-aside EXTRA must never (its only live
			// copy would land in a folder the clean tail deletes).
			const allowsRenameBack = entry.from !== undefined || facts.stagedItems.includes(entry.path);
			await undoJournalItem({ entry, targetAbs, stagedSourceAbs, asideAbs, isDb, allowsRenameBack, move, exists });
			// The undo COMPLETED — journal it as it goes (RV-2): a kill before
			// the next item's undo leaves every finished item named
			// `rolled-back`, and the next start's reconcile re-swaps those
			// forward instead of trusting a full forward journal over a
			// half-rolled-back install. A failed save is only the crash window
			// again — logged, never thrown (the fallback below must not run
			// for a completed undo).
			setJournalState(facts.journal, { path: entry.path, kind: "rolled-back", ...(entry.from !== undefined ? { from: entry.from } : {}) });
			await saveRollbackMarker().catch((error) => {
				input.log(`[restore] the undo journal of ${entry.path} could not be saved onto the pending-restore marker`, error);
			});
		} catch {
			// The undo failed — the restore point is the contract's fallback
			// for exactly this.
			try {
				await restoreItemFromRestorePoint(facts, entry, targetAbs, move);
				setJournalState(facts.journal, { path: entry.path, kind: "rolled-back", ...(entry.from !== undefined ? { from: entry.from } : {}) });
				await saveRollbackMarker().catch((error) => {
					input.log(`[restore] the undo journal of ${entry.path} could not be saved onto the pending-restore marker`, error);
				});
			} catch (fallbackError) {
				failedPaths.add(entry.path);
				failures.push(`${entry.path}: ${messageOf(fallbackError)}`);
			}
		}
	}

	if (failures.length === 0) {
		// The account guard (RV-2): the clean tail removes the replaced
		// folder, but a file inside it that NO journal entry names may be the
		// only viable copy of an item the swap moved and the journal lost —
		// such a file is never removed: the swap stays unresolved (failed,
		// marker kept) until the journal can account for it.
		const unaccounted = await unaccountedAsideFiles(facts.replacedDirAbs, facts.journal);
		if (unaccounted.length > 0) {
			const detail = `${messageOf(originalError)}; the replaced folder holds files the journal cannot account for: ${unaccounted.join(", ")}`;
			const result: PendingRestoreResult = {
				resultVersion: RESULT_VERSION,
				status: "failed",
				mode: facts.marker.mode,
				nonce: facts.marker.nonce,
				restorePoint: facts.marker.restorePoint,
				reason: "recovery_incomplete",
				detail,
				movedAsideDir: facts.replacedDirName,
				appliedCount: facts.journal.filter((entry) => entry.kind === "swapped").length,
				finishedAt: now().toISOString(),
				// RV-6: the fact is the STAGING's — every recorded outcome of this
				// marker names when its copy was overtaken.
				...(facts.marker.libraryChangedAfterCopy === true ? { libraryChangedAfterCopy: true as const } : {}),
			};
			await writeResultBestEffort(input.log, dataDir, result);
			input.log(`[restore] pending replace restore FAILED — the replaced folder keeps unaccounted copies: ${detail}`);
			return result;
		}
		// The rollback is DONE — record it on the marker BEFORE the result
		// write and the best-effort removals (SU-12/A1 R5): the marker
		// removal below is best-effort, and a marker that outlives the
		// rollback must be known-rolled-back so the next start moves nothing
		// and never reports "applied" over the old install. When the record's
		// own save fails, the hook LOGS it and goes on with today's tail —
		// never a throw, never a second rollback attempt: the rollback is
		// done, the only thing lost is the record, and the tail's removals
		// usually succeed anyway.
		await saveMarkerImpl(dataDir, join(dataDir, "backups"), buildRolledBackMarker(facts.marker, facts.stagedItems, facts.replacedDirName, facts.journal)).catch((error) => {
			input.log("[restore] the rollback record could not be saved onto the pending-restore marker", error);
		});
		const result: PendingRestoreResult = {
			resultVersion: RESULT_VERSION,
			status: "rolled-back",
			mode: facts.marker.mode,
			nonce: facts.marker.nonce,
			restorePoint: facts.marker.restorePoint,
			reason: "swap_failed",
			detail: messageOf(originalError),
			movedAsideDir: null,
			appliedCount: 0,
			finishedAt: now().toISOString(),
			// RV-6: the fact is the STAGING's — a rolled-back restore still says
			// when its copy was overtaken.
			...(facts.marker.libraryChangedAfterCopy === true ? { libraryChangedAfterCopy: true as const } : {}),
		};
		await writeResultBestEffort(input.log, dataDir, result);
		// Clean rollback: nothing of the attempt lingers. The staged content
		// went back into the extraction, so removing it loses nothing (the
		// staged archive file is BR-4's); the replaced folder holds only
		// copies the journal accounts for (the guard above).
		await rm(facts.extractionAbs, { recursive: true, force: true }).catch(() => {
			input.log("[restore] the staged extraction could not be removed after a rolled-back swap");
		});
		await rm(facts.replacedDirAbs, { recursive: true, force: true }).catch(() => {
			input.log("[restore] the replaced folder could not be removed after a rolled-back swap");
		});
		await rm(pendingRestoreMarkerPath(dataDir), { force: true }).catch(() => {
			input.log("[restore] the pending-restore marker could not be removed after a rolled-back swap");
		});
		input.log(`[restore] pending replace restore FAILED and rolled back: ${messageOf(originalError)}`);
		return result;
	}

	// Partial recovery: keep the marker with the journal's per-item truth —
	// the undone items named `rolled-back`, the items still swapped in place
	// named `swapped` (RV-2: the reduction to only-swapped entries is what
	// let a next start read a rolled-back item as "already in place" once
	// its staged copy was gone). The next start's reconcile reads these
	// states against the files and resumes to one whole state (the new one)
	// through the ordinary path, or rolls back when a staged copy was lost.
	// The result says failed until then. The staged item list is persisted
	// here too: it was written before the first move, and a resumed run must
	// read the ORIGINAL set from the marker — never re-derive it from the
	// consumed extraction, or an item still swapped in place (its extraction
	// copy gone) would be misread as a local extra and moved aside (BR-6b/B pin).
	await writeMarker(dataDir, join(dataDir, "backups"), {
		...facts.marker,
		staged: [...facts.stagedItems],
		replacedDir: facts.replacedDirName,
		journal: facts.journal,
	}).catch((error) => {
		input.log("[restore] the marker could not be rewound after a partially recovered swap", error);
	});
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "failed",
		mode: facts.marker.mode,
		nonce: facts.marker.nonce,
		restorePoint: facts.marker.restorePoint,
		reason: "recovery_incomplete",
		detail: `${messageOf(originalError)}; recovery failures: ${failures.join("; ")}`,
		movedAsideDir: facts.replacedDirName,
		appliedCount: facts.journal.filter((entry) => entry.kind === "swapped").length,
		finishedAt: now().toISOString(),
		// RV-6: the fact is the STAGING's — every recorded outcome of this
		// marker names when its copy was overtaken.
		...(facts.marker.libraryChangedAfterCopy === true ? { libraryChangedAfterCopy: true as const } : {}),
	};
	await writeResultBestEffort(input.log, dataDir, result);
	input.log(`[restore] pending replace restore FAILED with incomplete recovery: ${result.detail}`);
	return result;
}

/**
 * Restore one item from the restore point — the contract's fallback when the
 * journal's rename-back cannot. The restore point is this unit's own archive
 * (BR-3's layout: every item at the archive root, forward slashes), extracted
 * through the ONE extractor into a `.tmp-` folder under `backups/` (the ONE
 * builder — upload-staging.ts's, whose prefix the startup leftover sweep
 * matches; a process death mid-extraction leaves the folder behind holding
 * the unpacked restore point, and the sweep removes it at the next resolved
 * start), then the item renamed into place. A recovery marker (restorePoint
 * null) has no fallback: this throws at once, BEFORE any recovery root is
 * created — the caller records the item as a recovery failure.
 */
async function restoreItemFromRestorePoint(
	facts: MarkerFacts,
	entry: PendingRestoreJournalEntry,
	targetAbs: string,
	move: (from: string, to: string) => Promise<void>,
): Promise<void> {
	const restorePointPath = facts.restorePointPath;
	if (restorePointPath === null) {
		throw new Error(`the recovery restore has no restore point to fall back to for ${entry.path}`);
	}
	const tempRoot = restoreItemTempRoot(facts.dataDirAbs);
	try {
		await mkdir(tempRoot, { recursive: true });
		await extractArchive(restorePointPath, tempRoot);
		const source = join(tempRoot, ...entry.path.split("/"));
		// Presence, not file-ness: the restore point carries FOLDER items
		// too — a merge's entity-folder op and, since RV-10, a skill op —
		// and a file-only probe made every folder item's fallback fail by
		// construction ("does not carry"), turning a recoverable rollback
		// into a recovery_incomplete.
		if (!(await exists(source))) {
			throw new Error(`the restore point does not carry ${entry.path}`);
		}
		await mkdir(dirname(targetAbs), { recursive: true });
		await move(source, targetAbs);
	} finally {
		await rm(tempRoot, { recursive: true, force: true });
	}
}
