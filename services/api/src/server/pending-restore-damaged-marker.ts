/**
 * The damaged marker's launch rule (DATA_BACKUP_RESTORE_PLAN wave 9,
 * `RV-3b_marker_launch` — the supervisor's reading of the owner's rule of
 * 2026-12-12: the user is never blocked from launching Vibe Tavern or from
 * trying to repair an install; offered to the owner for her veto).
 *
 * A marker the hook cannot act on — a file that exists but cannot be read,
 * content that does not parse, a shape or path the gate refuses — used to
 * split three ways before this module: a garbled one refused the whole
 * start (the recovery screen) on an install where no swap had begun, while
 * one that could not be read at all was treated as an ABSENT marker — a
 * silent start even where a swap may have begun. ONE disk-truth rule now
 * decides for all three classes, and it is the DISK that decides, never
 * the damaged file's word:
 *
 *   - the replaced folder is the swap's first disk effect and its workspace:
 *     the hook creates it (pending-restore.ts's mkdir) after the gates and
 *     BEFORE the reconcile save and every move, so a swap that began has
 *     always left a `replaced-<stamp>` entry directly in `backups/` (the
 *     ONE name the swap writes — restore-point-retention.ts's pattern, the
 *     gate's own rule for the marker's `replacedDir` field);
 *   - a finished outcome either REMOVES that folder (the clean rollback
 *     tail, pending-restore-rollback.ts) or NAMES it on the recorded
 *     applied result (restore-result.ts's `movedAsideDir`, written after
 *     the completion verification) — a `replaced-<stamp>` entry the
 *     recorded applied outcome names is a prior install, not unfinished
 *     work;
 *   - the live database is the swap's first item (the hook refuses a
 *     staged set without it), so a missing database file is a swap
 *     sitting mid-move — doubt by itself ("a missing live database never
 *     starts").
 *
 * {@link findSwapBeganEvidence} answers the one question the boot needs:
 * null when the disk proves no swap began (the damaged marker may be set
 * aside and the start proceed), a human-readable fact when anything stands
 * unexplained (the marker stays, the boot refuses — the recovery screen of
 * today). Every read error inside the scan is doubt, never a verdict: the
 * scan is total, it never throws.
 *
 * {@link setDamagedMarkerAside} renames the damaged marker (a file or a
 * directory) out of the path the boot reads — never deleted, byte-preserved
 * for inspection as `pending-restore.json.set-aside-<stamp>` directly in
 * `backups/` (a name no lister, sweep or retention rule matches: the
 * prior-install inventory takes the two folder-name patterns only —
 * `replaced-<stamp>` and the merge's `replaced-by-merge-<stamp>` — the
 * archive list `.vtbackup`, the start-up sweep only `backups/staging/`
 * children).
 * Best-effort: a failed rename answers null and the caller keeps today's
 * refusal — the boot then refuses over the still-live marker exactly as
 * before. The rename goes through the hook's own move seam (the bounded
 * retry the FileStore's moves use for the transient Windows sharing-violation
 * class), so a scanner holding the file waits out the hold like every other
 * rename of this boot.
 *
 * The choice over the unexplained case (OF-6, the owner's decision of
 * 2026-12-13, with the explicit confirmation): a refusal the recovery screen
 * of today no longer dead-ends there. While the marker is damaged, the swap
 * material stands unexplained and the live database file stands, the screen
 * offers "Start anyway" behind an explicit confirmation; only the dialog's
 * confirm acts, and it runs {@link startDamagedMarkerAnyway} — the same ONE
 * set-aside rename as the boot's own rule (exactly one thing moves; the
 * replaced folder, the only copy the old install may have, is never
 * touched), the record the Data section renders as "the replacement may
 * have reached the database — check your data", and then the start runs
 * again in the same process through the recovery app's retry seam. The
 * offer's conditions are re-derived from the disk at every status request
 * and again at action time ({@link findDamagedMarkerChoice}) — a stale
 * screen's press answers its named refusal, never a wrong move.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { renameWithRetry } from "@vibe-tavern/db";
import { backupTimestamp, type AutoBackupLog } from "../domain/backup/auto-backup-service.js";
import { isReplacedDirName } from "../domain/backup/restore-point-retention.js";
import { pendingRestoreMarkerPath } from "../domain/backup/pending-restore-marker-live.js";
import { gateMarker } from "./pending-restore-marker-gate.js";
import { RESULT_VERSION, readPendingRestoreResult, writeResultBestEffort, type PendingRestoreResult } from "./restore-result.js";
import { exists, isFile } from "./pending-restore-swap-item.js";

/** The set-aside file's name prefix — `pending-restore.json.set-aside-<stamp>`
 *  (plus a `-<n>` disambiguator when two set-asides land in one stamp),
 *  directly in `<dataDir>/backups/`. */
export const SET_ASIDE_MARKER_PREFIX = "pending-restore.json.set-aside-";

export interface FindSwapBeganEvidenceInput {
	/** The install's data directory (resolved by the hook). */
	readonly dataDir: string;
	/** The install's live SQLite database file path, resolved by the caller —
	 *  the swap's first item, so its absence is the mid-move window. */
	readonly dbPath: string;
	readonly log: AutoBackupLog;
}

/**
 * The disk-truth scan: null when the files on disk prove no swap began for
 * the marker the hook cannot read, else the fact that stands unexplained
 * (the boot's reason to keep today's refusal). Never throws.
 */
export async function findSwapBeganEvidence(input: FindSwapBeganEvidenceInput): Promise<string | null> {
	try {
		// The swap's first item is the database: a missing live database file
		// is the swap sitting mid-move (or an install with nothing to
		// preserve) — doubt by itself, never a set-aside.
		if (!(await isFile(input.dbPath))) {
			return `the live database file is missing (${input.dbPath}) — a swap may sit mid-move`;
		}
		const backupsDir = join(input.dataDir, "backups");
		// No catch here: a listing that cannot be read is DOUBT (the contract's
		// own rule, and this module's doc) — the throw lands in the outer
		// catch, which answers the doubt the boot refuses through. An empty
		// answer would be the one inverted verdict: "no swap began" from a
		// read error.
		const dirents = await readdir(backupsDir, { withFileTypes: true });
		const replaced = dirents.filter((entry) => isReplacedDirName(entry.name)).map((entry) => entry.name).sort();
		if (replaced.length === 0) return null;
		// Every replaced folder must be a prior install — the recorded applied
		// outcome's own moved-aside folder, written after that swap's
		// completion verification. Anything more, less or differently named is
		// unfinished swap work: the damaged marker may be its journal.
		const recorded = await readPendingRestoreResult(input.dataDir);
		if (
			recorded === null ||
			recorded.status !== "applied" ||
			recorded.movedAsideDir === null ||
			!isReplacedDirName(recorded.movedAsideDir)
		) {
			return `a replaced folder (${replaced.join(", ")}) stands in backups/ with no recorded applied restore naming it`;
		}
		if (replaced.length !== 1 || replaced[0] !== recorded.movedAsideDir) {
			return `replaced folders other than the recorded outcome's own (${replaced.join(", ")}) stand in backups/`;
		}
		return null;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		input.log("[restore] the damaged marker's disk-truth scan failed:", error);
		return `the disk-truth scan failed: ${detail}`;
	}
}

export interface SetDamagedMarkerAsideInput {
	/** The install's data directory (resolved by the hook). */
	readonly dataDir: string;
	/** The hook's move seam — every rename of this boot goes through it (the
	 *  bounded sharing-violation retry; tests inject failures through it). */
	readonly move: (from: string, to: string) => Promise<void>;
	readonly now: () => Date;
	readonly log: AutoBackupLog;
}

/**
 * Set the damaged marker aside by RENAME — never deleted, content preserved
 * byte for byte under {@link SET_ASIDE_MARKER_PREFIX}`<stamp>` directly in
 * `backups/`. Works for a plain file and for a directory standing at the
 * marker path alike (a same-volume rename moves both). Answers the set-aside
 * name, or null when the rename failed (the caller keeps today's refusal —
 * the boot refuses over the still-live marker). Best-effort, never throws.
 */
export async function setDamagedMarkerAside(input: SetDamagedMarkerAsideInput): Promise<string | null> {
	const markerPath = pendingRestoreMarkerPath(input.dataDir);
	const backupsDir = join(input.dataDir, "backups");
	// The stamp disambiguates in practice (millisecond precision); the counter
	// covers two set-asides inside one stamp without overwriting anything.
	for (let attempt = 0; attempt < 100; attempt++) {
		const suffix = attempt === 0 ? "" : `-${attempt}`;
		const name = `${SET_ASIDE_MARKER_PREFIX}${backupTimestamp(input.now())}${suffix}`;
		const target = join(backupsDir, name);
		if (await exists(target)) continue;
		try {
			await input.move(markerPath, target);
			return name;
		} catch (error) {
			input.log("[restore] the damaged pending-restore marker could not be set aside:", error);
			return null;
		}
	}
	input.log("[restore] the damaged pending-restore marker could not be set aside: every set-aside name for this stamp is taken");
	return null;
}

// ─── The recovery screen's choice over the damaged marker (OF-6) ────────────

/**
 * The recorded outcome's reason code for a start the user chose to make over
 * a damaged marker whose swap material the disk cannot explain (OF-6, the
 * owner's decision of 2026-12-13 with the explicit confirmation): the Data
 * section keys its "the replacement may have reached the database — check
 * your data" sentence on it. Declared here beside its ONE writer
 * ({@link startDamagedMarkerAnyway}); the web reads it as a literal beside
 * the other recorded reasons.
 */
export const DAMAGED_MARKER_START_ANYWAY_REASON = "damaged_marker_start_anyway";

/** The choice's fact: the unexplained swap material the disk shows — the
 *  record's technical detail and the honest answer to why the choice stands. */
export interface DamagedMarkerChoice {
	readonly evidence: string;
}

/**
 * The refusal reasons a DAMAGED marker produces — the recorded outcome's
 * reason codes the boot's damaged-marker rule can write (the two pre-gate
 * refusals record `corrupt_marker`; the gate's own damaged classes are the
 * other four). The recovery screen's choice (OF-6) is offered only over
 * THIS start's own refusal of one of these kinds: a begun swap's refusal
 * (`swap_failed`, `recovery_incomplete`, `staged_db_missing`, ...) or a
 * start that never answered over a marker must not offer it.
 */
export const DAMAGED_MARKER_REFUSAL_REASONS: readonly string[] = [
	"corrupt_marker",
	"unsupported_marker_version",
	"unsupported_restore_mode",
	"unsupported_marker_kind",
	"unsafe_marker_path",
];

/** True when a recorded outcome's reason names a damaged-marker refusal. */
export function isDamagedMarkerRefusalReason(reason: string | null | undefined): boolean {
	return reason != null && (DAMAGED_MARKER_REFUSAL_REASONS as readonly string[]).includes(reason);
}

export interface FindDamagedMarkerChoiceInput {
	readonly dataDir: string;
	/** The install's live SQLite database file path, resolved by the caller —
	 *  the choice is offered only while the file stands (the supervisor's
	 *  reading of the owner's rule, offered for her veto with the design: a
	 *  start without it would open an empty install and look like a total
	 *  loss; the restore button stays the way in every case). */
	readonly dbPath: string;
	readonly log: AutoBackupLog;
}

/**
 * Whether the recovery screen may offer the damaged marker's choice, and the
 * fact it is offered over. All three conditions must hold together (OF-6):
 *
 *   1. a marker stands at the boot's path AND the hook cannot act on it —
 *      the same read → parse → gate sequence the boot runs answers "damaged"
 *      again. A marker that parses and gates fine is a begun swap's journal:
 *      the start is never forced over it — the hook's own reconcile,
 *      rollback and resume decide;
 *   2. the live database file stands;
 *   3. swap material stands unexplained ({@link findSwapBeganEvidence} — the
 *      disk fact the boot refused through; with no unexplained material the
 *      boot would not have refused at all, so a null here means the disk
 *      changed under the stale screen and the choice says nothing).
 *
 * Answers null when any of the three fails. Never throws: an unexpected read
 * error is doubt, and doubt never offers the choice — the recovery screen
 * stays as it is (retry and restore remain).
 */
export async function findDamagedMarkerChoice(input: FindDamagedMarkerChoiceInput): Promise<DamagedMarkerChoice | null> {
	try {
		const markerPath = pendingRestoreMarkerPath(input.dataDir);
		if (!(await exists(markerPath))) return null;
		// The same three damaged classes the boot's hook answers: a file that
		// cannot be read, content that does not parse, a shape or path the
		// gate refuses. The gate is fs-free by contract, so the re-run here
		// decides from the marker's own bytes, never from a recorded word.
		const raw = await Bun.file(markerPath).text().catch(() => null);
		if (raw === null) return await choiceWhenDamaged(input);
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			return await choiceWhenDamaged(input);
		}
		const gated = gateMarker(input.dataDir, () => new Date(), parsed);
		if ("refusal" in gated) return await choiceWhenDamaged(input);
		return null;
	} catch (error) {
		input.log("[restore] the damaged marker's choice scan failed:", error);
		return null;
	}
}

/** The damaged marker's conditions 2 and 3: the database stands and the
 *  material stands unexplained. One helper so every damaged class above runs
 *  the same two checks in the same order. */
async function choiceWhenDamaged(input: FindDamagedMarkerChoiceInput): Promise<DamagedMarkerChoice | null> {
	if (!(await isFile(input.dbPath))) return null;
	const evidence = await findSwapBeganEvidence({ dataDir: input.dataDir, dbPath: input.dbPath, log: input.log });
	if (evidence === null) return null;
	return { evidence };
}

export interface StartDamagedMarkerAnywayInput {
	readonly dataDir: string;
	/** The live SQLite database file path — passed on to
	 *  {@link findDamagedMarkerChoice}'s re-verification. */
	readonly dbPath: string;
	/** The rename seam — the set-aside goes through it (the bounded
	 *  sharing-violation retry by default; injectable for tests). */
	readonly move?: (from: string, to: string) => Promise<void>;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	readonly log: AutoBackupLog;
}

/** What the action did — the recovery route maps each kind to its answer. */
export type StartDamagedMarkerAnywayOutcome =
	/** The choice no longer stands (the marker is gone, or it parses fine, or
	 *  the database is missing, or the material is explained) — the screen's
	 *  fact was stale. Nothing moved, nothing recorded. */
	| { readonly kind: "unavailable" }
	/** The set-aside rename failed (a scanner holds the file) — the marker
	 *  stays at its path and the boot refuses exactly as before. Nothing
	 *  moved, nothing recorded. */
	| { readonly kind: "set-aside-failed" }
	/** The damaged marker is aside and the record is written — the caller
	 *  runs the start again (the retry seam); the marker path is clear, so
	 *  the boot proceeds ordinarily. */
	| { readonly kind: "started"; readonly setAsideName: string; readonly evidence: string };

/**
 * The Start anyway action's whole disk side (OF-6): re-verify the choice on
 * the disk NOW (the screen's fact may be stale), set the damaged marker
 * aside by a RENAME — never deleted, through the ONE set-aside the boot's
 * own damaged-marker rule uses — and record the outcome the Data section
 * renders as the "the replacement may have reached the database — check
 * your data" warning. Moves exactly one thing; the replaced folder and every
 * other file stand untouched. The record write is best-effort (a failed
 * write is logged and the start still runs — the owner's rule: the user is
 * never blocked from launching). Never throws.
 */
export async function startDamagedMarkerAnyway(input: StartDamagedMarkerAnywayInput): Promise<StartDamagedMarkerAnywayOutcome> {
	const choice = await findDamagedMarkerChoice(input);
	if (choice === null) return { kind: "unavailable" };
	const now = input.now ?? (() => new Date());
	const setAsideName = await setDamagedMarkerAside({
		dataDir: input.dataDir,
		move: input.move ?? renameWithRetry,
		now,
		log: input.log,
	});
	if (setAsideName === null) return { kind: "set-aside-failed" };
	// The record (the Data section's warning): status `failed` — nothing
	// verifiable was restored — with its own reason code. The damaged
	// marker's word is not readable, so nothing is known about the swap it
	// may have journaled: mode, nonce and restore point stay null (the
	// refusal record's own shape, marker: null), and the technical detail
	// names the unexplained material and the set-aside file — where the
	// damaged marker went (RV-3b's contract for the refusal record, kept
	// here for the forced start's).
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "failed",
		mode: null,
		nonce: null,
		restorePoint: null,
		reason: DAMAGED_MARKER_START_ANYWAY_REASON,
		detail: `${choice.evidence} (the damaged marker file was set aside as ${setAsideName} in backups; the start was made anyway by the user's explicit choice)`,
		movedAsideDir: null,
		appliedCount: 0,
		finishedAt: now().toISOString(),
	};
	await writeResultBestEffort(input.log, input.dataDir, result);
	input.log(
		`[restore] the damaged pending-restore marker was set aside as ${setAsideName} by the user's choice: the replacement may have reached the database — the record says so, and the start runs again now`,
	);
	return { kind: "started", setAsideName, evidence: choice.evidence };
}
