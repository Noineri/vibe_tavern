/**
 * The restore preparation's progress record (OF-13, DATA_BACKUP_RESTORE_PLAN
 * wave 9) — the ONE process-global record of what a restore preparation is
 * doing right now, and the ONE read the progress routes answer from.
 *
 * Why a module and not a return value: a preparation runs inside ONE request
 * (the validate route's validation, or a staging POST), while the surfaces
 * that wait for it are OTHER requests — the confirming page's poll, a page
 * opened meanwhile, the recovery dialog. The record is how the running
 * preparation tells them what it is doing, step by step, without any new
 * channel: the routes read it, the pages poll at the loading placeholder's
 * one-second interval.
 *
 * The record rides the ONE hold's lifecycle (restore-hold.ts — idle,
 * preparing, staged): a stager begins the record before its single-flight
 * gate and ends it when the gate's promise settles, so the record exists
 * exactly while `preparing` (and briefly into `staged`, until the stager's
 * finally). The snapshot below folds the hold in: a STAGED hold answers the
 * staged snapshot — the preparation is complete, the process is about to
 * exit for the swap — whatever the record still says; after the hold's lift
 * timer (or a failure) the record is gone and the snapshot is inactive.
 *
 * The two reporters, and why they are two:
 * - `reportValidationStep` — BR-5's validator reports its check steps while
 *   it extracts and checks an archive. Heard ONLY while the record's phase
 *   is `validating`: the restore-point write runs the same validator as its
 *   read-back proof while the phase is already `staging`, and those internal
 *   steps must not steal the staging display.
 * - `reportStagingStep` / `beginStagingPhase` — the stagers report their own
 *   steps (the merge's seven, the restore point and its retake, retention,
 *   the marker). `beginStagingPhase` flips the phase once, after the incoming
 *   validation returned; `repeated` names a step running its SECOND time —
 *   the retake a write that overtook the copy forces (RV-6; the merge's
 *   merge and restore-point steps, through retakeRestorePointOnce, the ONE
 *   retake mechanics both retake paths flow through).
 *
 * A begin while a preparation is already tracked returns false — the caller
 * (a second staging the hold refuses, a validate route racing a staging)
 * must not end the running preparation's record; its own `end` is guarded by
 * the begin's answer. Reports without a tracked record are dropped — a
 * stager reports only after its begin, and a stray report never resurrects
 * a record.
 *
 * The step vocabulary is the wire's stable codes: the interface's sentence
 * keys map from them (restore-progress.tsx), the route answers them, and the
 * tests pin the exact list. Renaming a code is a client-facing change.
 */

import { getRestoreHold } from "./restore-hold.js";

// ─── Vocabulary ──────────────────────────────────────────────────────────────

/** The preparation's steps, in the order the preparations run them. The
 *  validating four belong to BR-5's validator (every preparation's step 1);
 *  the rest are the stagers'. A recovery staging runs no restore point and
 *  no retention (it cannot be made — the recovery staging's own contract);
 *  a replace runs no merge steps; the merge's steps are the seven the
 *  supervisor counted in the owner's finding. */
export const RESTORE_PROGRESS_STEPS = {
	extract: "extract",
	checks: "checks",
	database: "database",
	mergeAnalysis: "merge-analysis",
	merge: "merge",
	mergedFile: "merged-file",
	mediaOps: "media-ops",
	restorePoint: "restore-point",
	retention: "retention",
	marker: "marker",
} as const;

export type RestoreProgressStep = (typeof RESTORE_PROGRESS_STEPS)[keyof typeof RESTORE_PROGRESS_STEPS];

/** Which restore the preparation belongs to: an uploaded archive (the
 *  validate route and both upload stagings), one already in `backups/` (the
 *  Data section's healthy listed staging), or the recovery screen's
 *  emergency staging. */
export type RestoreProgressOperation = "upload" | "archive-list" | "recovery";

export type RestoreProgressMode = "replace" | "merge";

/** `validating` — BR-5's checks over the archive; `staging` — everything
 *  after them (the merge, the restore point, the marker). */
export type RestoreProgressPhase = "validating" | "staging";

// ─── The record ──────────────────────────────────────────────────────────────

interface RestoreProgressRecord {
	readonly operation: RestoreProgressOperation;
	readonly mode: RestoreProgressMode | null;
	readonly phase: RestoreProgressPhase;
	readonly step: RestoreProgressStep;
	readonly repeated: boolean;
}

let record: RestoreProgressRecord | null = null;

/**
 * Begin tracking one preparation: `validating` at the first step (the
 * extraction the validator is about to start). False when a preparation is
 * already tracked — the caller must then NOT end the record (its begin was
 * refused; the running preparation owns it).
 */
export function beginRestoreProgress(init: {
	readonly operation: RestoreProgressOperation;
	/** Null while validating an upload for the preview — the mode is the
	 *  user's next choice, not the validation's fact. */
	readonly mode: RestoreProgressMode | null;
}): boolean {
	if (record !== null) return false;
	record = { operation: init.operation, mode: init.mode, phase: "validating", step: RESTORE_PROGRESS_STEPS.extract, repeated: false };
	return true;
}

/** End the tracked preparation — success or failure alike: the record
 *  exists only while the preparation runs (a completed staging leaves the
 *  hold `staged`, and the staged snapshot below is what the routes answer). */
export function endRestoreProgress(): void {
	record = null;
}

/**
 * The validator's step report — heard only while the record's phase is
 * `validating` (see the header for the read-back rule).
 */
export function reportValidationStep(step: RestoreProgressStep): void {
	if (record === null || record.phase !== "validating") return;
	record = { ...record, step, repeated: false };
}

/**
 * Flip the phase to `staging`, naming the first staging step — the stager's
 * one call, right after its incoming validation returned.
 */
export function beginStagingPhase(step: RestoreProgressStep): void {
	if (record === null) return;
	record = { ...record, phase: "staging", step, repeated: false };
}

/**
 * The stagers' step report. `repeated: true` names a step running its
 * SECOND time — the retake a write that overtook the copy forces; the next
 * report resets it.
 */
export function reportStagingStep(step: RestoreProgressStep, repeated = false): void {
	if (record === null) return;
	record = { ...record, step, repeated };
}

// ─── The snapshot ────────────────────────────────────────────────────────────

/** What the progress routes answer. `active` — a preparation runs now (the
 *  validating or staging facts ride); `staged` — the preparation completed,
 *  the hold is `staged` and the process is inside its exit grace for the
 *  swap (the facts are already cleared — the surfaces show their completion
 *  notices, not the steps). Both false — nothing is going on. */
export interface RestoreProgressSnapshot {
	readonly active: boolean;
	readonly staged: boolean;
	readonly operation: RestoreProgressOperation | null;
	readonly mode: RestoreProgressMode | null;
	readonly phase: RestoreProgressPhase | null;
	readonly step: RestoreProgressStep | null;
	readonly repeated: boolean;
}

const STAGED_SNAPSHOT: RestoreProgressSnapshot = {
	active: false,
	staged: true,
	operation: null,
	mode: null,
	phase: null,
	step: null,
	repeated: false,
};

const INACTIVE_SNAPSHOT: RestoreProgressSnapshot = {
	active: false,
	staged: false,
	operation: null,
	mode: null,
	phase: null,
	step: null,
	repeated: false,
};

/** The ONE read the progress routes answer from: the record folded with the
 *  hold (a staged hold outranks whatever the record still carries). */
export function readRestoreProgressSnapshot(): RestoreProgressSnapshot {
	if (getRestoreHold() === "staged") return STAGED_SNAPSHOT;
	if (record !== null) return { active: true, staged: false, ...record };
	return INACTIVE_SNAPSHOT;
}

/**
 * Test seam: clear the record. Process-global like the hold it rides (one
 * install, one stager per process), so every test file that runs a staging
 * or a validate call resets it between tests and in `afterAll` — the
 * `__resetRestoreHoldForTests` discipline (the stagers' own finally clears
 * the record on every settled path; this seam is the belt the shared
 * api-suite process needs).
 */
export function __resetRestoreProgressForTests(): void {
	record = null;
}
