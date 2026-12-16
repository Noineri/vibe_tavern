/**
 * The pending-restore start-up hook (DATA_BACKUP_RESTORE_PLAN BR-6, wave 4;
 * the swap commit of the unit's four).
 *
 * Boot contract: the runtime calls {@link applyPendingRestore} immediately
 * before `createRuntimeStore` — before ANY connection to the old database
 * exists (so the renames below never meet an open handle) and before BR-4's
 * start-up staging sweep runs (the sweep is readiness-gated and spares the
 * staging child a live marker references — RV-3; on an unresolved swap this
 * boot is refused before readiness, so the sweep never runs against the
 * staged extraction at all). The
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
 *   2. the journal in the marker file is written as INTENT, not as hope
 *      (RV-2): each item's `pending` entry is saved to the marker BEFORE its
 *      first rename, each COMPLETED MOVE is journaled and saved the moment
 *      it lands — an aside as `moved-aside` (a failure of the into-place
 *      rename, or of anything later, rolls the moved content back from the
 *      replaced folder instead of the clean rollback tail deleting the
 *      folder with the only copy in it), the whole item as `swapped` when it
 *      is in place — and the rollback journals its undo the same way
 *      (`rolled-back` per item as the undo completes);
 *   3. the database's `-wal`/`-shm` travel with the DB file, and a resumed
 *      run moves any sidecar the crashed pass left behind aside BEFORE the
 *      staged snapshot lands — a stale WAL can never survive next to the new
 *      database;
 *   4. files that exist locally but not in the archive are moved aside too,
 *      never deleted (the orchestrator's arrangement: a replace loses
 *      nothing the restore point would not hold); the marker's kind scopes
 *      the walk — a full archive sweeps every included path, a `db-and-
 *      files` archive (the automatic copy, OF-4) sweeps only the file-only
 *      content roots' own extras (media and every file outside the roots
 *      stay), and a `db-only` archive swaps the DB alone and leaves every
 *      data file as it is;
 *   5. excluded paths are never touched — the extras walk reads the ONE
 *      exclusion-aware list, and the staged set never carries an excluded
 *      entry (the validator dropped them).
 *
 * Crash safety: the atomic marker write cannot close the window between a
 * rename and its journal write — so the INTENT precedes the move it
 * describes (a kill inside the item's first move still leaves a marker that
 * names the item and where its copies may sit), and the beginning of EVERY
 * run RECONCILES the journal with the files that are actually there — which
 * of the target, the aside copy and the staged copy holds each item — before
 * it moves or removes anything (pending-restore-reconcile.ts, RV-2). A
 * reconciled item whose staged copy is gone and whose journal state proves
 * the target holds the OLD bytes makes the swap UNRESOLVABLE: the run rolls
 * back to the old install instead of ever recording `applied` over a mixed
 * one, and `applied` is recorded only after every staged item (and every
 * media op) is VERIFIED at its target AGAINST ITS STAGED CONTENT — byte
 * size and SHA-256 digest (a folder's: its sorted file manifest), captured
 * before each into-place move and, for resumed runs, carried on the
 * journaled entry; an item with no comparable reference (its staged copy
 * was consumed before this run, by pre-digest code or a consumed-staged
 * resume) verifies by PRESENCE alone, its truth owned by the reconcile's
 * journal states. The rollback itself undoes
 * each item from its FILES — the mirror of the forward swap's existence
 * logic — never from the journal's word alone; the clean rollback tail
 * refuses to remove anything the journal cannot account for.
 *
 * Records that outlive their own swap (SU-12/A1): the marker removals are
 * best-effort, so both finished outcomes put their record ON the marker
 * before the removal is attempted — a completed swap saves
 * `swapCompleted: true`, a cleanly rolled-back one `swapRolledBack: true` —
 * and the next start that finds either moves nothing: no swap loop, no
 * extras walk, no per-item rollback; it rewrites the outcome from the
 * marker's facts and cleans up. A marker claiming both records is corrupt.
 *
 * The damaged marker (RV-3b): a marker the hook cannot act on — a file that
 * exists but cannot be read, content that does not parse, a shape or path
 * the gate refuses — is decided by the DISK, never by the file's word
 * (pending-restore-damaged-marker.ts): where no replaced folder stands
 * unexplained in backups/ and the live database is present, no swap can
 * have begun — the damaged file is set aside by a rename (never deleted),
 * the recorded outcome says the restore did not happen and why, and this
 * boot proceeds ordinarily; anything unexplained (a begun swap's material,
 * a missing database, a failed set-aside rename) keeps the marker and the
 * refusal — the recovery screen, where since OF-6 (the owner's decision of
 * 2026-12-13, with the explicit confirmation) the same module offers the
 * choice while the marker is damaged, the material unexplained and the live
 * database present: the confirmed press runs the ONE set-aside rename again
 * (never deleted, exactly one thing moves), records the "the replacement
 * may have reached the database — check your data" outcome
 * (`damaged_marker_start_anyway`) and runs the start again — see
 * pending-restore-damaged-marker.ts's `findDamagedMarkerChoice` /
 * `startDamagedMarkerAnyway` and the recovery app's start-anyway route.
 *
 * The recovery variant (SU-11/B): a marker with `origin: "recovery"` and
 * `restorePoint: null` was staged from an archive already in `backups/`
 * while the current state could not be archived — by `stageRecoveryRestore`
 * (the app could not start: no restore-point archive exists BY DEFINITION)
 * and, since RV-4, by `stageHealthyArchiveRestore` when its restore-point
 * write failed on the healthy server (the owner's rule of 2026-12-12: the
 * restore is never refused for want of a copy). In both cases the replaced
 * folder is the only copy of the replaced state. The swap itself is
 * unchanged; what is weaker is the
 * rollback's fallback: `restoreItemFromRestorePoint` refuses at once (there
 * is nothing to fall back to, and no recovery root is even created), the
 * item is recorded as a recovery failure, and the outcome is the existing
 * partial-recovery path — `failed`, reason `recovery_incomplete`, the
 * marker kept with the journal's per-item truth, the next start reconciling
 * it and resuming forward to the restored install.
 *
 * The merge variant (BR-8): a marker with `mode: "merge"` swaps the MERGED
 * database the merge staging built, then applies the marker's media ops and
 * — since RV-10 — its file-only content ops (the chosen themes and skills;
 * their own module, pending-merge-files.ts, over the shared primitive in
 * pending-merge-media.ts) — and NEVER runs the extras walk: a
 * merge touches only its own items, never the files it did not bring. The
 * rollback is a replace's, media and file entries included.
 *
 * On failure: roll back (its own module, pending-restore-rollback.ts,
 * extracted when the durable intent pushed this file over the arch-gate
 * cap) through the journal in reverse, each item's undo derived from its
 * files (pending-restore-reconcile.ts) and journaled as it completes — the
 * staged content moves back into the extraction, the old
 * content (plus DB sidecars) moves back into place, moved-aside extras
 * return; where the undo cannot, the item is restored from the restore
 * point (the contract's fallback: the restore point is this unit's own
 * complete archive, extracted through the ONE extractor). A clean rollback
 * removes the marker, the staged extraction and the emptied replaced folder
 * — but only files the journal accounts for; an aside copy no entry names
 * keeps the folder and the marker (it may be the only viable copy) — and
 * records `rolled-back`. If even the fallback fails for an item, the
 * outcome is `failed`, the marker STAYS with its per-item journal so the
 * next start reconciles it and resumes to one whole state, and the result
 * file says so. The outcome — ok, or failed with its reason — is always
 * recorded in `<dataDir>/backups/restore-result.json` (the status route
 * reads it), and the hook NEVER throws into the boot sequence: every path
 * returns a value.
 */

import { mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { renameWithRetry } from "@vibe-tavern/db";
import { SNAPSHOT_ARCHIVE_NAME, walkDataDir, walkDataDirRoots } from "../domain/backup/backup-service.js";
import { MERGE_FILE_ROOT_PATHS } from "../domain/backup/merge-file-plan.js";
import { PORTRAIT_BACKUP_KIND } from "../domain/backup/backup-portraits.js";
import { assertPortraitSwapPaths } from "./pending-restore-portraits.js";
import { walkFiles } from "../domain/backup/backup-validator.js";
import { exists, isFile, swapItem } from "./pending-restore-swap-item.js";
import {
	mergeFileOpPaths,
	pendingRestoreMarkerPath,
	writeMarker,
	type PendingRestoreJournalEntry,
	type PendingRestoreMarker,
	type ReplaceRestoreMode,
} from "../domain/backup/restore-service.js";
import { gateMarker, type GateRefusal, type MarkerFacts } from "./pending-restore-marker-gate.js";
import { contentDigestOf, journalFingerprint, journalStateOf, reconcileJournal, setJournalState, type StagedContentDigest } from "./pending-restore-reconcile.js";
import { rollBackAndRecord } from "./pending-restore-rollback.js";
import { applyMergeMediaOps } from "./pending-merge-media.js";
import { applyMergeFileOps } from "./pending-merge-files.js";
import { findSwapBeganEvidence, setDamagedMarkerAside } from "./pending-restore-damaged-marker.js";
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
	// RV-3b: the read's old fallback conflated "absent" with "exists but
	// cannot be read" — an unreadable marker was a silent no-op even where a
	// swap may have begun. The existence probe separates the two; the
	// unreadable file takes the damaged-marker rule below.
	const markerPath = pendingRestoreMarkerPath(dataDir);
	if (!(await exists(markerPath))) return { status: "no-marker" };
	const rawMarker = await Bun.file(markerPath).text().catch(() => null);
	if (rawMarker === null) {
		return await recordDamagedMarkerRefusal(input, dataDir, dbPath, now, move, {
			reason: "corrupt_marker",
			detail: "the marker file exists but could not be read",
			removeMarker: false,
		});
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawMarker);
	} catch (error) {
		// A marker this build cannot read may name a half-finished swap — the
		// disk truth (RV-3b) decides whether it is set aside on an intact
		// install or kept for the recovery screen; the result file always
		// says what happened.
		return await recordDamagedMarkerRefusal(input, dataDir, dbPath, now, move, {
			reason: "corrupt_marker",
			detail: messageOf(error),
			removeMarker: false,
		});
	}

	// ── 2. Shape and path gates (no side effects; refusals recorded here).
	const gated = gateMarker(dataDir, now, parsed);
	if ("refusal" in gated) {
		return await recordDamagedMarkerRefusal(input, dataDir, dbPath, now, move, gated.refusal);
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
	if (facts.marker.kind === PORTRAIT_BACKUP_KIND) {
		try {
			await assertPortraitSwapPaths(dataDir, dbPath, facts);
		} catch (error) {
			return await recordRefusal(input, dataDir, now, facts.marker, { reason: "unsafe_marker_path", detail: messageOf(error), removeMarker: !facts.swapStarted });
		}
	}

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

	// ── 4b. The reconcile (RV-2): the journal meets the files that are
	// actually there — which of the target, the aside copy and the staged
	// copy holds each item — BEFORE any move or removal of this run, and the
	// rewritten states are persisted at once. An item the reconcile proves
	// unresolvable (its staged copy is gone while its journal state says the
	// target holds the old bytes, or a copy set no move sequence produces)
	// turns the whole run into a rollback: the old install is restored
	// whole instead of ever recording `applied` over a mixed install.
	const reconciled = await reconcileJournal({
		journal: facts.journal,
		stagedItems,
		mediaOps: facts.mediaOps,
		fileOps: facts.fileOps,
		dbPath,
		scopeRoot: facts.scopeRoot,
		dataDirAbs: facts.dataDirAbs,
		replacedDirAbs: facts.replacedDirAbs,
		restorePointPath: facts.restorePointPath,
		log: input.log,
		exists,
		isFile,
	});
	await saveMarker();
	if (reconciled.unresolvable.length > 0) {
		return await rollBackAndRecord(
			{ log: input.log, writeMarker: input.writeMarker },
			facts,
			dataDir,
			dbPath,
			stagedDbAbs,
			move,
			now,
			new Error(`the swap cannot resume forward: the staged copy of ${reconciled.unresolvable.join(", ")} is gone (the staged set is damaged mid-swap)`),
		);
	}

	// ── 5. The swap, item by item (sorted). The primitive journals the
	// intent before the item's first rename and every completed move as it
	// lands, saving the marker each time; an item whose reconciled state is
	// `swapped` is already fully in place and skipped. Each item's staged
	// content is fingerprinted BEFORE its into-place move — the completion's
	// verification reference (and the resumed runs', through the journaled
	// copy of the same numbers).
	const stagedDigests = new Map<string, StagedContentDigest>();
	try {
		for (const item of stagedItems) {
			if (journalStateOf(facts.journal, item)?.kind === "swapped") continue;
			await swapItem(dbPath, facts, item, stagedDbAbs, move, saveMarker, stagedDigests);
		}

		// ── 5b. The merge's media ops (BR-8): the merged database swapped
		// above; now each staged folder/file moves into place under the SAME
		// move-aside-then-in primitive, intent- and move-journaled per op —
		// the ops live in their own module (pending-merge-media.ts, extracted
		// when the merge mode pushed this file over the arch-gate cap); this
		// call hands it the hook's gated facts, its move seam and its
		// marker-writer seam.
		await applyMergeMediaOps(facts, move, saveMarker, exists, stagedDigests);

		// ── 5c. The merge's file ops (RV-10): the chosen themes and skills
		// land with the merged database, right after the media ops, under the
		// SAME primitive and journal contract (pending-merge-files.ts — the
		// new op kinds' own module; the primitive itself is shared). Same
		// atomicity: a failure at any file move rolls the database back with
		// the files.
		await applyMergeFileOps(facts, move, saveMarker, exists, stagedDigests);

		// ── 6. The extras walk — locals not in the archive move aside, never
		// deleted; a MERGE always skips it (BR-8: a merge touches only its own
		// items — the media ops above — never the files it did not bring).
		// The marker KIND scopes the walk (OF-4): a full archive sweeps every
		// included path (the whole-install contract); a db-and-files archive —
		// the automatic copy — sweeps only the file-only content roots' own
		// extras (a local theme or skill the copy does not carry moves aside;
		// media and every file outside the roots stay exactly as they are); a
		// db-only archive swaps the DB alone and touches nothing else.
		// The hook's OWN live DB (plus its sidecars) is never an extra: the
		// walker excludes it by its RESOLVED path — the ONE derivation shared
		// with the create side (`isLiveDbDataDirPath`) — because the documented
		// `VIBE_TAVERN_DB_PATH` seam can put the live database INSIDE the data
		// dir under another name, and the freshly swapped database sits exactly
		// there after its item moved into place.
		if (facts.marker.mode !== "merge" || facts.marker.kind === PORTRAIT_BACKUP_KIND) {
			const markerKind = facts.marker.kind ?? "full";
			const walked =
				markerKind === "db-only" || facts.marker.mode === "merge"
					? null
					: markerKind === "db-and-files" || markerKind === PORTRAIT_BACKUP_KIND
						? await walkDataDirRoots(dataDir, MERGE_FILE_ROOT_PATHS, dbPath)
						: await walkDataDir(dataDir, dbPath);
			const incoming = new Set(stagedItems);
			for (const op of facts.mediaOps) incoming.add(`${op.folder}/${op.toName}`);
			const extras = [...new Set([...(walked?.files ?? []), ...(facts.marker.portraitExtras ?? [])])].filter((path) => !incoming.has(path)).sort();
			for (const extra of extras) {
				const extraEntry = journalStateOf(facts.journal, extra);
				if (extraEntry?.kind === "moved-aside") continue; // old-marker state: already aside
				const targetAbs = join(dataDir, ...extra.split("/"));
				if (!(await exists(targetAbs))) continue; // resumed: already aside
				// The extra's INTENT, before its move — the same durable-intent
				// rule every other item runs on: a crash between the move and
				// its journal write leaves the aside copy named by the marker.
				if (extraEntry === undefined) {
					setJournalState(facts.journal, { path: extra, kind: "pending" });
					await saveMarker();
				}
				const asideAbs = join(facts.replacedDirAbs, ...extra.split("/"));
				await mkdir(dirname(asideAbs), { recursive: true });
				await move(targetAbs, asideAbs);
				setJournalState(facts.journal, { path: extra, kind: "moved-aside" });
				await saveMarker();
			}
		}

		// ── 6a. The completion verification (RV-2): `applied` is recorded only
		// after every staged item AND every merge op (media and file alike) is
		// verified at its target AGAINST ITS STAGED CONTENT — byte size and
		// SHA-256 digest (a folder's: its sorted file manifest's), captured
		// before the move and, for resumed runs, carried on the journaled
		// entry. A target that holds other content than the staged copy — the
		// mid-swap interference class — rolls the swap back instead of ever
		// reaching the completion record. Only an item whose staged copy was
		// consumed BEFORE this run began (a resume of an entry the pre-digest
		// code wrote, or the consumed-staged resume state) has no reference to
		// compare: those verify by presence, their truth owned by the
		// reconcile's journal states. ONE loop over the three derivations of
		// "what should stand where" (the reconcile walks the same three lists
		// as one item list): the staged files probe presence by file-ness, the
		// op targets (folders or files) by presence alone — the digest branch
		// reads either shape.
		const verificationTargets: readonly { readonly rel: string; readonly abs: string; readonly present: (path: string) => Promise<boolean> }[] = [
			...stagedItems.map((item) => ({
				rel: item,
				abs: item === SNAPSHOT_ARCHIVE_NAME ? dbPath : join(facts.dataDirAbs, ...item.split("/")),
				present: isFile,
			})),
			...facts.mediaOps.map((op) => ({
				rel: `${op.folder}/${op.toName}`,
				abs: join(facts.dataDirAbs, ...`${op.folder}/${op.toName}`.split("/")),
				present: exists,
			})),
			...facts.fileOps.map((op) => ({
				rel: mergeFileOpPaths(op).targetRel,
				abs: join(facts.dataDirAbs, ...mergeFileOpPaths(op).targetRel.split("/")),
				present: exists,
			})),
		];
		const incompleteAtTarget: string[] = [];
		for (const target of verificationTargets) {
			const expected = stagedDigests.get(target.rel) ?? journalFingerprint(journalStateOf(facts.journal, target.rel));
			if (expected !== undefined) {
				const actual = await contentDigestOf(target.abs).catch(() => null);
				if (actual === null || actual.size !== expected.size || actual.sha256 !== expected.sha256) {
					incompleteAtTarget.push(`${target.rel} (content does not match the staged copy: ${expected.size} bytes, sha256 ${expected.sha256})`);
				}
			} else if (!(await target.present(target.abs))) {
				incompleteAtTarget.push(`${target.rel} (missing at its target)`);
			}
		}
		if (incompleteAtTarget.length > 0) {
			throw new Error(`the swap did not complete: ${incompleteAtTarget.join(", ")}`);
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
		return await rollBackAndRecord({ log: input.log, writeMarker: input.writeMarker }, facts, dataDir, dbPath, stagedDbAbs, move, now, error);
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

// The rolled-back record's builder lives with the rollback
// (pending-restore-rollback.ts) — re-exported so every importer keeps its
// path, the same convention restore-result.ts's extraction set.
export { buildRolledBackMarker } from "./pending-restore-rollback.js";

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
		appliedCount: facts.journal.filter((entry) => entry.kind === "swapped" || entry.kind === "media-swapped").length,
		finishedAt: now().toISOString(),
		// RV-6: the changed-after-copy fact rides beside the prior-install
		// folder the record already names — the write the restore's copy may
		// be missing survives exactly there.
		...(facts.marker.libraryChangedAfterCopy === true ? { libraryChangedAfterCopy: true as const } : {}),
		// RV-11: the merge's accounting rides an APPLIED outcome only — the
		// numbers describe what the swap put in place; a rolled-back or
		// failed restore put nothing in place, so its record stays without
		// them. The gate already parsed the shape (corrupt otherwise), so
		// this copy is verbatim.
		...(facts.marker.mergeAccounting !== undefined ? { mergeAccounting: facts.marker.mergeAccounting } : {}),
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
	// FIX-V1: the line names the MODE that was applied — a merge completion
	// is not logged as a replace (the live log said "replace" for both).
	input.log(`[restore] pending ${facts.marker.mode} restore applied: ${answered.appliedCount} item(s) swapped, old install in ${facts.replacedDirName}`);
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
		// RV-6: the fact is the STAGING's, not the swap's — a rolled-back
		// restore still says when its copy was overtaken.
		...(facts.marker.libraryChangedAfterCopy === true ? { libraryChangedAfterCopy: true as const } : {}),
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
		// RV-6: the fact is the STAGING's — a refused marker still says when
		// its copy was overtaken.
		...(marker?.libraryChangedAfterCopy === true ? { libraryChangedAfterCopy: true as const } : {}),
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

// ─── The damaged marker's launch rule (RV-3b) ────────────────────────────────

/**
 * Record a refusal for a marker the hook cannot act on — a file that exists
 * but cannot be read, content that does not parse, a shape or path the gate
 * refuses. The DISK decides (pending-restore-damaged-marker.ts, RV-3b — the
 * supervisor's reading of the owner's rule of 2026-12-12: the user is never
 * blocked from launching or from trying to repair): when it proves no swap
 * began — no unexplained replaced folder in backups/, the live database
 * present — the damaged file is set aside by a rename (never deleted), the
 * recorded outcome says the restore did not happen and why, and the boot
 * proceeds (the marker path is clear, so the boot's liveness check answers
 * resolved). Anything unexplained — a begun swap's material, a missing
 * database, a failed set-aside rename — keeps the marker and today's
 * refusal: the boot refuses into the recovery screen exactly as before,
 * where OF-6's confirmed choice (the same module's
 * `startDamagedMarkerAnyway`, through the recovery app's start-anyway
 * route) may set the damaged marker aside and run the start after all.
 * Never throws.
 */
async function recordDamagedMarkerRefusal(
	input: ApplyPendingRestoreInput,
	dataDir: string,
	dbPath: string,
	now: () => Date,
	move: (from: string, to: string) => Promise<void>,
	refusal: GateRefusal,
): Promise<PendingRestoreResult> {
	const evidence = await findSwapBeganEvidence({ dataDir, dbPath, log: input.log });
	let setAsideName: string | null = null;
	if (evidence === null) {
		setAsideName = await setDamagedMarkerAside({ dataDir, move, now, log: input.log });
	} else {
		input.log(`[restore] the damaged marker stays: the disk shows swap material (${evidence}) — the next start refuses again`);
	}
	// The recorded detail NAMES the set-aside (RV-3b): the Data section's
	// technical line (the record's `detail`) must say where the damaged file
	// went, not only the boot log. The detail is a technical string, never a
	// locale sentence, so the name is appended verbatim.
	const recorded: GateRefusal =
		setAsideName === null
			? refusal
			: { ...refusal, detail: `${refusal.detail} (the damaged marker file was set aside as ${setAsideName} in backups)` };
	const result = await recordRefusal(input, dataDir, now, null, recorded);
	if (setAsideName !== null) {
		input.log(`[restore] the damaged pending-restore marker was set aside as ${setAsideName}: the disk proves no swap began — the restore did not happen, Vibe Tavern starts ordinarily`);
	}
	return result;
}
