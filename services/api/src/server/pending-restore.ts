/**
 * The pending-restore start-up hook (DATA_BACKUP_RESTORE_PLAN BR-6, wave 4;
 * the swap commit of the unit's four).
 *
 * Boot contract: the runtime calls {@link applyPendingRestore} immediately
 * before `createRuntimeStore` — before ANY connection to the old database
 * exists (so the renames below never meet an open handle) and before BR-4's
 * start-up staging sweep runs (the sweep is readiness-gated and deletes
 * every staging child; the hook consumes the staged extraction first). The
 * hook itself never opens the database: the swap is renames, and the
 * incoming snapshot is one self-contained file (the create side forces
 * journal-mode DELETE on every snapshot it packs).
 *
 * With no marker it is a no-op that writes nothing. With the marker the
 * staging commit wrote, it performs the replace swap of the wave text, item
 * by item, by RENAME with a journal:
 *
 *   1. every current item is first moved aside into
 *      `<dataDir>/backups/replaced-<timestamp>/` (same volume — a rename,
 *      never a copy), then the staged item moves into place;
 *   2. the journal in the marker file records each item as it completes, the
 *      marker rewritten through the staging commit's atomic write after
 *      EVERY item;
 *   3. the database's `-wal`/`-shm` travel with the DB file, and a resumed
 *      run moves any sidecar the crashed pass left behind aside BEFORE the
 *      staged snapshot lands — a stale WAL can never survive next to the new
 *      database;
 *   4. files that exist locally but not in the archive are moved aside too,
 *      never deleted (the orchestrator's arrangement: a replace loses
 *      nothing the restore point would not hold); a `db-only` archive swaps
 *      the DB alone and leaves every data file as it is (the marker's kind);
 *   5. excluded paths are never touched — the extras walk reads the ONE
 *      exclusion-aware list, and the staged set never carries an excluded
 *      entry (the validator dropped them).
 *
 * Crash safety: the journal is rewritten atomically, but the crash window
 * between a rename and its journal write cannot be closed — so the per-item
 * logic does not trust the journal alone. Each item's state is derived from
 * file existence (aside copy present? target present?), which makes every
 * step idempotent: a crash at ANY point leaves a state the next call brings
 * to exactly one whole state — resumed forward to the new install. The
 * journal is advisory for this reason: a marker with a damaged journal still
 * recovers (its journal degrades to empty and the existence logic re-derives
 * everything).
 *
 * Records that outlive their own swap (SU-12/A1): the marker removals are
 * best-effort, so both finished outcomes put their record ON the marker
 * before the removal is attempted — a completed swap saves
 * `swapCompleted: true`, a cleanly rolled-back one `swapRolledBack: true` —
 * and the next start that finds either moves nothing: no swap loop, no
 * extras walk, no per-item rollback; it rewrites the outcome from the
 * marker's facts and cleans up. A marker claiming both records is corrupt.
 *
 * The recovery variant (SU-11/B): a marker with `origin: "recovery"` and
 * `restorePoint: null` was staged by `stageRecoveryRestore` from an archive
 * already in `backups/` while the app could not start — no restore-point
 * archive exists BY DEFINITION, and the replaced folder is the only copy of
 * the replaced state. The swap itself is unchanged; what is weaker is the
 * rollback's fallback: `restoreItemFromRestorePoint` refuses at once (there
 * is nothing to fall back to, and no recovery root is even created), the
 * item is recorded as a recovery failure, and the outcome is the existing
 * partial-recovery path — `failed`, reason `recovery_incomplete`, the
 * marker kept with the reduced journal, the next start resuming forward to
 * the restored install.
 *
 * On failure: roll back through the journal in reverse — the staged content
 * moves back into the extraction, the old content (plus DB sidecars) moves
 * back into place, moved-aside extras return; where a rename-back fails, the
 * item is restored from the restore point (the contract's fallback: the
 * restore point is this unit's own complete archive, extracted through the
 * ONE extractor). A clean rollback removes the marker, the staged extraction
 * and the emptied replaced folder, and records `rolled-back`. If even the
 * fallback fails for an item, the outcome is `failed`, the marker STAYS (its
 * journal reduced to the items still swapped in place) so the next start
 * resumes to one whole state, and the result file says so. The outcome — ok,
 * or failed with its reason — is always recorded in
 * `<dataDir>/backups/restore-result.json` (the status route reads it), and
 * the hook NEVER throws into the boot sequence: every path returns a value.
 */

import { mkdir, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { renameWithRetry } from "@vibe-tavern/db";
import { extractArchive } from "./archive-extract.js";
import { SNAPSHOT_ARCHIVE_NAME, walkDataDir } from "../domain/backup/backup-service.js";
import { walkFiles } from "../domain/backup/backup-validator.js";
import {
	pendingRestoreMarkerPath,
	writeMarker,
	type PendingRestoreJournalEntry,
	type PendingRestoreMarker,
	type ReplaceRestoreMode,
} from "../domain/backup/restore-service.js";
import { gateMarker, type GateRefusal, type MarkerFacts } from "./pending-restore-marker-gate.js";
import type { AutoBackupLog } from "../domain/backup/auto-backup-service.js";
// The recorded outcome — moved VERBATIM to restore-result.ts (SU-12/A1: the
// completion/rollback records pushed this file over its 800-line cap) and
// imported back; the public names are re-exported below so every importer
// keeps its path.
import {
	pendingRestoreResultPath,
	readPendingRestoreResult,
	recordOutcomeForRerun,
	writeResultBestEffort,
	RESTORE_RESULT_NAME,
	RESULT_VERSION,
	type PendingRestoreOutcome,
	type PendingRestoreResult,
} from "./restore-result.js";

export {
	pendingRestoreResultPath,
	readPendingRestoreResult,
	RESTORE_RESULT_NAME,
	type PendingRestoreOutcome,
	type PendingRestoreResult,
} from "./restore-result.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/** Sidecars that travel with the DB file, wherever it goes. */
const DB_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface ApplyPendingRestoreInput {
	/** The install's data directory. */
	readonly dataDir: string;
	/**
	 * The install's SQLite database file path, resolved by the caller from
	 * the runtime seam that will open the store (`VIBE_TAVERN_DB_PATH`
	 * honoured there) — never recomputed here.
	 */
	readonly dbPath: string;
	/** Injected logger — the boot wiring owns the console. */
	readonly log: AutoBackupLog;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/**
	 * The rename seam — every ITEM move of the swap goes through it (the
	 * marker and result writes keep their own atomic writes: a failed marker
	 * rewrite must roll the swap back, a failed result write must not). A
	 * rename failure is what triggers the rollback, so the seam is injectable
	 * and tests can force a mid-swap failure on a named destination without
	 * touching the filesystem. Defaults to the db package's `renameWithRetry`
	 * — the same bounded retry the FileStore's moves use for the transient
	 * Windows sharing-violation class (EPERM/EBUSY/EACCES from a scanner or
	 * the indexer holding a path, or Bun.write's own handle not yet released
	 * — SU-12/A3); contract failures (ENOENT source missing, EEXIST/ENOTEMPTY
	 * destination occupied) stay immediate.
	 */
	readonly rename?: (from: string, to: string) => Promise<void>;
	/**
	 * The marker-writer seam — EVERY save of the swap phase goes through it:
	 * the per-item progress saves AND the final completion save (SU-12/A1).
	 * Injectable for tests so a test can fail EXACTLY the completion save
	 * (its marker is the only one carrying `swapCompleted`) and pin that a
	 * failed completion save rolls the finished swap back. Defaults to the
	 * domain `writeMarker`.
	 */
	readonly writeMarker?: typeof writeMarker;
}

// ─── Paths ───────────────────────────────────────────────────────────────────

// ─── Small helpers ───────────────────────────────────────────────────────────

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

const isFile = (path: string): Promise<boolean> =>
	stat(path).then((entry) => entry.isFile(), () => false);

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// ─── The hook ────────────────────────────────────────────────────────────────

/**
 * Apply a pending replace restore, if the staging commit left a marker.
 * Never throws: every outcome — no marker, applied, rolled back, failed —
 * is returned as a value (and recorded in the result file where a marker
 * existed).
 */
export async function applyPendingRestore(input: ApplyPendingRestoreInput): Promise<PendingRestoreOutcome> {
	try {
		return await applyChecked(input);
	} catch (error) {
		// The last line of the boot contract, under every inner guard: a
		// crash here is logged and returned, never surfaced into startup.
		input.log("[restore] pending-restore hook crashed:", error);
		return {
			resultVersion: RESULT_VERSION,
			status: "failed",
			mode: null,
			nonce: null,
			restorePoint: null,
			reason: "hook_crashed",
			detail: messageOf(error),
			movedAsideDir: null,
			appliedCount: 0,
			finishedAt: (input.now ?? (() => new Date()))().toISOString(),
		};
	}
}

async function applyChecked(input: ApplyPendingRestoreInput): Promise<PendingRestoreOutcome> {
	const now = input.now ?? (() => new Date());
	const dataDir = resolve(input.dataDir);
	const dbPath = resolve(input.dbPath);
	const move = input.rename ?? renameWithRetry;
	const saveMarkerImpl = input.writeMarker ?? writeMarker;

	// ── 1. The marker ── no marker, no-op: nothing is read further, nothing
	// written — not even a result file (this boot is an ordinary start).
	const markerPath = pendingRestoreMarkerPath(dataDir);
	const rawMarker = await Bun.file(markerPath).text().catch(() => null);
	if (rawMarker === null) return { status: "no-marker" };

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawMarker);
	} catch (error) {
		// A marker this build cannot read may name a half-finished swap — it
		// is never removed; the loud log and the result file say what happened.
		return await recordRefusal(input, dataDir, now, null, {
			reason: "corrupt_marker",
			detail: messageOf(error),
			removeMarker: false,
		});
	}

	// ── 2. Shape and path gates (no side effects; refusals recorded here).
	const gated = gateMarker(dataDir, now, parsed);
	if ("refusal" in gated) {
		return await recordRefusal(input, dataDir, now, null, gated.refusal);
	}

	// ── 2b. A completed swap (SU-12/A1): the marker records its own
	// completion, so this run moves NOTHING — no swap loop, no extras walk
	// (the walk would sweep every file the app or the user created since the
	// restore into the replaced folder). Straight to the result write and
	// the cleanup.
	if (gated.facts.marker.swapCompleted === true) {
		return await recordAppliedAndCleanup(input, dataDir, gated.facts, now);
	}

	// ── 2c. A cleanly rolled-back swap (SU-12/A1 R5): the marker records the
	// rollback, so this run moves NOTHING — no swap loop, no extras walk, no
	// per-item rollback (the old install is already live). Straight to the
	// rolled-back result and the cleanup, BEFORE the restore-point check: a
	// restore point may have been removed by retention since, and a recorded
	// rollback must not be refused for it.
	if (gated.facts.marker.swapRolledBack === true) {
		return await recordRolledBackAgain(input, dataDir, gated.facts, now);
	}

	// ── 3. The staged set and the restore point — all before ANY move. A
	// begun swap reads its ORIGINAL item list from the marker: consumed items
	// are gone from the extraction, so a resumed run must not re-derive the
	// set from what is left there.
	const stagedDbAbs = join(gated.facts.scopeRoot, SNAPSHOT_ARCHIVE_NAME);
	// The restore-point refusal applies to a STRING restore point only — a
	// recovery marker (null) has no restore point by definition; its missing
	// fallback is handled per item by the rollback's recovery-failure path.
	if (
		gated.facts.marker.restorePoint !== null &&
		gated.facts.restorePointPath !== null &&
		!(await isFile(gated.facts.restorePointPath))
	) {
		return await recordRefusal(input, dataDir, now, gated.facts.marker, {
			reason: "restore_point_missing",
			detail: gated.facts.marker.restorePoint,
			removeMarker: !gated.facts.swapStarted,
		});
	}
	let stagedItems: readonly string[];
	if (gated.facts.marker.staged !== undefined) {
		stagedItems = gated.facts.marker.staged;
	} else {
		try {
			stagedItems = [...(await walkFiles(gated.facts.scopeRoot))].sort();
		} catch (error) {
			return await recordRefusal(input, dataDir, now, gated.facts.marker, {
				reason: "staged_set_missing",
				detail: messageOf(error),
				removeMarker: !gated.facts.swapStarted,
			});
		}
	}
	if (!stagedItems.includes(SNAPSHOT_ARCHIVE_NAME)) {
		return await recordRefusal(input, dataDir, now, gated.facts.marker, {
			reason: "staged_db_missing",
			detail: SNAPSHOT_ARCHIVE_NAME,
			removeMarker: !gated.facts.swapStarted,
		});
	}
	const facts: MarkerFacts = { ...gated.facts, stagedItems };

	// ── 4. The replaced folder and the staged list: named on the marker
	// before the first move, so a crash mid-swap resumes into the same folder
	// with the same item set.
	await mkdir(facts.replacedDirAbs, { recursive: true });
	const saveMarker = async (): Promise<void> => {
		await saveMarkerImpl(dataDir, join(dataDir, "backups"), {
			...facts.marker,
			staged: [...stagedItems],
			replacedDir: facts.replacedDirName,
			journal: facts.journal,
		});
	};
	await saveMarker();

	// ── 5. The swap, item by item (sorted, journaled as each completes).
	try {
		for (const item of stagedItems) {
			if (facts.journal.some((entry) => entry.path === item && entry.kind === "swapped")) continue;
			await swapItem(input, facts, item, stagedDbAbs, move);
			facts.journal.push({ path: item, kind: "swapped" });
			await saveMarker();
		}

		// ── 6. The extras walk — locals not in the archive move aside, never
		// deleted; a db-only archive skips it entirely (the DB alone swaps).
		// The hook's OWN live DB (plus its sidecars) is never an extra: the
		// walker excludes it by its RESOLVED path — the ONE derivation shared
		// with the create side (`isLiveDbDataDirPath`) — because the documented
		// `VIBE_TAVERN_DB_PATH` seam can put the live database INSIDE the data
		// dir under another name, and the freshly swapped database sits exactly
		// there after its item moved into place.
		if ((facts.marker.kind ?? "full") !== "db-only") {
			const walked = await walkDataDir(dataDir, dbPath);
			const incoming = new Set(stagedItems);
			const extras = walked.files.filter((path) => !incoming.has(path)).sort();
			for (const extra of extras) {
				if (facts.journal.some((entry) => entry.path === extra && entry.kind === "moved-aside")) continue;
				const targetAbs = join(dataDir, ...extra.split("/"));
				if (!(await exists(targetAbs))) continue; // resumed: already aside
				const asideAbs = join(facts.replacedDirAbs, ...extra.split("/"));
				await mkdir(dirname(asideAbs), { recursive: true });
				await move(targetAbs, asideAbs);
				facts.journal.push({ path: extra, kind: "moved-aside" });
				await saveMarker();
			}
		}

		// ── 6b. The completion record (SU-12/A1): the swap loop AND the extras
		// walk are done — a final marker save records it BEFORE the result
		// write, because the marker removal below is best-effort and a marker
		// that outlives the swap must be known-complete (the next start then
		// moves nothing). A failed save lands in the catch: a complete swap
		// whose completion cannot be recorded rolls back to the old install,
		// never leaves a marker the next start would resume with an extras
		// walk over the files created since the restore.
		await saveMarkerImpl(dataDir, join(dataDir, "backups"), buildCompletedMarker(facts.marker, stagedItems, facts.replacedDirName, facts.journal));
	} catch (error) {
		return await rollBackAndRecord(input, facts, dataDir, dbPath, stagedDbAbs, move, now, error);
	}

	// ── 7. Success: the marker goes, the restore point stays, the staged
	// extraction goes (the staged archive file is BR-4's — the start-up sweep
	// removes the upload dir after readiness). Migrations run on the incoming
	// DB as the normal start continues.
	return await recordAppliedAndCleanup(input, dataDir, facts, now);
}

// ─── The completion record ───────────────────────────────────────────────────

/**
 * The completed swap's exact marker shape (SU-12/A1): the marker the swap
 * began with, plus the persisted item list, the replaced folder and the
 * journal — and `swapCompleted: true`, the field that makes the NEXT start
 * move nothing (no swap loop, no extras walk). ONE pure builder, so the
 * write half of the completion contract has its own pin and the final save
 * cannot drift from it; the gate refuses any non-boolean completion, so the
 * field must be exactly the boolean `true`.
 */
export function buildCompletedMarker(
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
		swapCompleted: true,
	};
}

/**
 * The cleanly rolled-back swap's exact marker shape (SU-12/A1 R5): the
 * marker the swap began with, plus the persisted item list, the replaced
 * folder and the journal — and `swapRolledBack: true`, the field that makes
 * the NEXT start move nothing (the old install is live). The sibling of
 * {@link buildCompletedMarker}; a marker claiming both records is refused by
 * the gate as corrupt.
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

// ─── Recording a re-run's outcome ───────────────────────────────────────────

// ─── The success tail ────────────────────────────────────────────────────────

/**
 * The success tail shared by a fresh completion and a re-run that finds the
 * completion recorded (SU-12/A1): write the result (best-effort), then remove
 * the staged extraction and the marker — both best-effort, in that order. One
 * derivation: both paths record the same shape (`applied`, the journal's
 * swapped count) and answer it to the boot.
 */
async function recordAppliedAndCleanup(
	input: ApplyPendingRestoreInput,
	dataDir: string,
	facts: MarkerFacts,
	now: () => Date,
): Promise<PendingRestoreResult> {
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "applied",
		mode: facts.marker.mode,
		nonce: facts.marker.nonce,
		restorePoint: facts.marker.restorePoint,
		reason: null,
		detail: null,
		movedAsideDir: facts.replacedDirName,
		appliedCount: facts.journal.filter((entry) => entry.kind === "swapped").length,
		finishedAt: now().toISOString(),
	};
	// A re-run over an already-recorded applied outcome leaves the record
	// exactly as it is and answers it (SU-12/A1 R-B).
	const answered = await recordOutcomeForRerun(input.log, dataDir, result, facts.marker.nonce);
	await rm(facts.extractionAbs, { recursive: true, force: true }).catch(() => {
		input.log("[restore] the staged extraction could not be removed after a successful swap");
	});
	await rm(pendingRestoreMarkerPath(dataDir), { force: true }).catch(() => {
		input.log("[restore] the pending-restore marker could not be removed after a successful swap");
	});
	input.log(`[restore] pending replace restore applied: ${answered.appliedCount} item(s) swapped, old install in ${facts.replacedDirName}`);
	return answered;
}

/**
 * A re-run that finds the rollback recorded (SU-12/A1 R5): the data was
 * already rolled back to the old install — this run moves NOTHING (no swap
 * loop, no extras walk, no per-item rollback) and answers `rolled-back`.
 * The recorded result is left exactly as it is when it already says this
 * outcome for this nonce — its detail and finishedAt are the ORIGINAL
 * failure's facts (SU-12/A1 R-B); otherwise it is written fresh from the
 * facts the marker carries (mode, nonce, restore point; reason
 * `swap_failed`). Then the removals: the extraction and the replaced folder
 * — both already gone in the ordinary case, so best-effort — and the
 * marker.
 */
async function recordRolledBackAgain(
	input: ApplyPendingRestoreInput,
	dataDir: string,
	facts: MarkerFacts,
	now: () => Date,
): Promise<PendingRestoreResult> {
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "rolled-back",
		mode: facts.marker.mode,
		nonce: facts.marker.nonce,
		restorePoint: facts.marker.restorePoint,
		reason: "swap_failed",
		detail: null,
		movedAsideDir: null,
		appliedCount: 0,
		finishedAt: now().toISOString(),
	};
	// A re-run over an already-recorded rolled-back outcome leaves the record
	// exactly as it is — its detail and finishedAt are the ORIGINAL failure's
	// facts — and answers it (SU-12/A1 R-B). Otherwise (no result file — its
	// first write failed; another nonce; another status) the fresh result is
	// written.
	const answered = await recordOutcomeForRerun(input.log, dataDir, result, facts.marker.nonce);
	await rm(facts.extractionAbs, { recursive: true, force: true }).catch(() => {
		input.log("[restore] the staged extraction could not be removed after a recorded rollback");
	});
	await rm(facts.replacedDirAbs, { recursive: true, force: true }).catch(() => {
		input.log("[restore] the replaced folder could not be removed after a recorded rollback");
	});
	await rm(pendingRestoreMarkerPath(dataDir), { force: true }).catch(() => {
		input.log("[restore] the pending-restore marker could not be removed after a recorded rollback");
	});
	input.log("[restore] pending replace restore was already rolled back — nothing moved, the old install is live");
	return answered;
}

// ─── The item swap ───────────────────────────────────────────────────────────

/**
 * Swap one item, idempotently: the state is derived from file existence, so
 * a crash anywhere before the journal write lands is recovered by running
 * the same logic again.
 */
async function swapItem(
	input: ApplyPendingRestoreInput,
	facts: MarkerFacts,
	item: string,
	stagedDbAbs: string,
	move: (from: string, to: string) => Promise<void>,
): Promise<void> {
	const isDb = item === SNAPSHOT_ARCHIVE_NAME;
	const stagedAbs = isDb ? stagedDbAbs : join(facts.scopeRoot, ...item.split("/"));
	const targetAbs = isDb ? resolve(input.dbPath) : join(facts.dataDirAbs, ...item.split("/"));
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
		for (const suffix of DB_SIDECAR_SUFFIXES) {
			const sidecar = targetAbs + suffix;
			const asideSidecar = asideAbs + suffix;
			if ((await exists(sidecar)) && !(await exists(asideSidecar))) {
				await move(sidecar, asideSidecar);
			}
		}
		if (await exists(targetAbs)) await move(targetAbs, asideAbs);
	} else if ((await exists(targetAbs)) && !(await exists(asideAbs))) {
		// Fresh item: the old bytes move aside first (same volume — a rename).
		// A resumed mid-item crash finds the aside copy already there and
		// skips this (its target is then absent, so the staged rename lands
		// without an aside overwrite).
		await mkdir(dirname(asideAbs), { recursive: true });
		await move(targetAbs, asideAbs);
	}
	await mkdir(dirname(targetAbs), { recursive: true });
	await move(stagedAbs, targetAbs);
}

// ─── Rollback ────────────────────────────────────────────────────────────────

/**
 * Roll the swap back through the journal in reverse, restore what
 * rename-back cannot from the restore point, and record the outcome. A clean
 * rollback removes everything the attempt added; a partial one keeps the
 * marker (with the journal reduced to the items still swapped in place) so
 * the next start resumes to one whole state.
 */
async function rollBackAndRecord(
	input: ApplyPendingRestoreInput,
	facts: MarkerFacts,
	dataDir: string,
	dbPath: string,
	stagedDbAbs: string,
	move: (from: string, to: string) => Promise<void>,
	now: () => Date,
	originalError: unknown,
): Promise<PendingRestoreResult> {
	const failures: string[] = [];
	const failedPaths = new Set<string>();
	for (const entry of [...facts.journal].reverse()) {
		const isDb = entry.path === SNAPSHOT_ARCHIVE_NAME;
		const targetAbs = isDb ? dbPath : join(facts.dataDirAbs, ...entry.path.split("/"));
		const stagedAbs = isDb ? stagedDbAbs : join(facts.scopeRoot, ...entry.path.split("/"));
		const asideAbs = isDb ? join(facts.replacedDirAbs, SNAPSHOT_ARCHIVE_NAME) : join(facts.replacedDirAbs, ...entry.path.split("/"));
		try {
			if (entry.kind === "swapped") {
				// The staged content returns to the extraction...
				if (await exists(targetAbs)) await move(targetAbs, stagedAbs);
				// ...and the old content returns to place (sidecars included).
				if (await exists(asideAbs)) {
					await move(asideAbs, targetAbs);
					if (isDb) {
						for (const suffix of DB_SIDECAR_SUFFIXES) {
							const asideSidecar = asideAbs + suffix;
							if (await exists(asideSidecar)) await move(asideSidecar, targetAbs + suffix);
						}
					}
				}
				// (aside absent ⇒ the install never had this file: the old state
				// is the file's ABSENCE, already restored by the move above.)
			} else {
				// A moved-aside extra returns to place.
				if (!(await exists(targetAbs)) && (await exists(asideAbs))) await move(asideAbs, targetAbs);
			}
		} catch {
			// The rename-back failed — the restore point is the contract's
			// fallback for exactly this.
			try {
				await restoreItemFromRestorePoint(input, facts, entry, targetAbs, move);
			} catch (fallbackError) {
				failedPaths.add(entry.path);
				failures.push(`${entry.path}: ${messageOf(fallbackError)}`);
			}
		}
	}

	if (failures.length === 0) {
		// (the same marker-writer seam applyChecked binds — the record save
		// rides it so a test can fail exactly this save)
		const saveMarkerImpl = input.writeMarker ?? writeMarker;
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
		};
		await writeResultBestEffort(input.log, dataDir, result);
		// Clean rollback: nothing of the attempt lingers. The staged content
		// went back into the extraction, so removing it loses nothing (the
		// staged archive file is BR-4's); the replaced folder is empty.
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

	// Partial recovery: keep the marker with the journal reduced to the items
	// still swapped in place — the next start resumes to one whole state (the
	// new one) through the ordinary idempotent path. The result says failed
	// until then. The staged item list is persisted here too: it was written
	// before the first move, and a resumed run must read the ORIGINAL set
	// from the marker — never re-derive it from the consumed extraction, or
	// an item still swapped in place (its extraction copy gone) would be
	// misread as a local extra and moved aside (BR-6b/B pin).
	const remainingJournal = facts.journal.filter((entry) => entry.kind === "swapped" && failedPaths.has(entry.path));
	await writeMarker(dataDir, join(dataDir, "backups"), {
		...facts.marker,
		staged: [...facts.stagedItems],
		replacedDir: facts.replacedDirName,
		journal: remainingJournal,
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
		appliedCount: remainingJournal.length,
		finishedAt: now().toISOString(),
	};
	await writeResultBestEffort(input.log, dataDir, result);
	input.log(`[restore] pending replace restore FAILED with incomplete recovery: ${result.detail}`);
	return result;
}

/**
 * Restore one item from the restore point — the contract's fallback when the
 * journal's rename-back cannot. The restore point is this unit's own archive
 * (BR-3's layout: every item at the archive root, forward slashes), extracted
 * through the ONE extractor into a `.tmp-` folder under `backups/`, then the
 * item renamed into place. A recovery marker (restorePoint null) has no
 * fallback: this throws at once, BEFORE any recovery root is created — the
 * caller records the item as a recovery failure.
 */
async function restoreItemFromRestorePoint(
	_input: ApplyPendingRestoreInput,
	facts: MarkerFacts,
	entry: PendingRestoreJournalEntry,
	targetAbs: string,
	move: (from: string, to: string) => Promise<void>,
): Promise<void> {
	const restorePointPath = facts.restorePointPath;
	if (restorePointPath === null) {
		throw new Error(`the recovery restore has no restore point to fall back to for ${entry.path}`);
	}
	const tempRoot = join(facts.dataDirAbs, "backups", `.tmp-restore-item-${crypto.randomUUID()}`);
	try {
		await mkdir(tempRoot, { recursive: true });
		await extractArchive(restorePointPath, tempRoot);
		const source = join(tempRoot, ...entry.path.split("/"));
		if (!(await isFile(source))) {
			throw new Error(`the restore point does not carry ${entry.path}`);
		}
		await mkdir(dirname(targetAbs), { recursive: true });
		await move(source, targetAbs);
	} finally {
		await rm(tempRoot, { recursive: true, force: true });
	}
}

// ─── Recording ───────────────────────────────────────────────────────────────

/**
 * Record a refusal: write the failed result (best-effort), remove the marker
 * when the refusal's policy says so, and return the outcome. Never throws.
 */
async function recordRefusal(
	input: ApplyPendingRestoreInput,
	dataDir: string,
	now: () => Date,
	marker: PendingRestoreMarker | null,
	refusal: GateRefusal,
): Promise<PendingRestoreResult> {
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "failed",
		mode: marker?.mode ?? null,
		nonce: marker?.nonce || null,
		restorePoint: marker?.restorePoint || null,
		reason: refusal.reason,
		detail: refusal.detail,
		movedAsideDir: null,
		appliedCount: 0,
		finishedAt: now().toISOString(),
	};
	await writeResultBestEffort(input.log, dataDir, result);
	if (refusal.removeMarker) {
		await rm(pendingRestoreMarkerPath(dataDir), { force: true }).catch(() => {
			input.log("[restore] the refused marker could not be removed");
		});
	}
	input.log(`[restore] pending restore refused (${refusal.reason}): ${refusal.detail}`);
	return result;
}
