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
 * preparing, staged, applying): a stager begins the record before its single-flight
 * gate and ends it when the gate's promise settles, so the record exists
 * exactly while `preparing` (and briefly into `staged`, until the stager's
 * finally). The snapshot below folds the hold in: a STAGED hold answers the
 * staged snapshot — the preparation is complete, the process is about to
 * exit for the swap — whatever the record still says; after the hold's lift
 * timer (or a failure) the record is gone and the snapshot is inactive.
 * BR-13: an APPLYING hold never reads as the staged one — the merge writes
 * while the surfaces poll, so the snapshot keeps answering the running
 * record: a running preparation, never the completion notice.
 *
 * THE STEP LIST IS THE SERVER'S. The caller that begins a preparation
 * declares the ordered steps THIS operation and mode will run (the
 * validator's steps, then the stager's or the live apply's — a replace, a
 * merge and the recovery staging differ; a retaken restore point runs its
 * step a second time), and every report moves the running mark INSIDE that
 * declaration. The snapshot derives each entry's state from the mark alone:
 * everything before it is done, it is running, everything after it waits —
 * exactly one entry runs while a preparation is active. The web renders the
 * list as it arrives and derives no step, no order and no state from
 * anything else; two derivations of what comes next would drift apart, and
 * the user is the one who sees the drift.
 *
 * The two reporters, and why they are two:
 * - `reportValidationStep` — BR-5's validator reports its check steps while
 *   it extracts and checks an archive. Heard ONLY while the record's phase
 *   is `validating`: the restore-point write runs the same validator as its
 *   read-back proof while the phase is already `staging`, and those internal
 *   steps must not steal the staging display.
 * - `reportStagingStep` / `beginStagingPhase` — the stagers and the live
 *   apply report their own steps (the restore point and its retake,
 *   retention, the marker; the live merge's merge and media-ops steps).
 *   `beginStagingPhase` flips the phase once, after the incoming validation
 *   returned. (The old `repeated` second-pass fact left with BR-13c: its
 *   only producers were the merge's freshness pass — gone with the staged
 *   copy — and the restore point's retake, which still moves the running
 *   mark back to the restore-point step but carries no second-pass flag.)
 *
 * The share reporters are phase-gated the same way — a loop's done/total for
 * the RUNNING step, read from that loop and never estimated: the extraction
 * and the manifest checksums report through `reportValidationShare` (heard
 * only while validating), the restore-point packing reports through
 * `reportStagingShare` (heard only while staging) — so the read-back's own
 * extraction cannot overwrite the packing share with its own counts. A step
 * report clears the share: the next step's loop has counted nothing yet.
 *
 * THE RECORD STAYS OBSERVATIONAL. A failure inside it can neither stop nor
 * reorder a step: every public mutator runs its mutation under a guard that
 * swallows anything at all, so a bug here — or a reporter handed to one of
 * the counting loops that throws — never reaches a stager's outcome. (The
 * loops guard their side too: archive-extract.ts and the backup pack's
 * checksum pass wrap the observer invocation, so a throwing observer cannot
 * break the extraction or the pack.) A report naming a step the declaration does not
 * carry is dropped the same way — the display can never gain or lose a step.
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
 *  the rest are the stagers' and the live apply's. A recovery staging runs
 *  no restore point and no retention (it cannot be made — the recovery
 *  staging's own contract); a replace runs no merge steps; the live merge
 *  (BR-13c) runs the validation's four, then the restore point, its
 *  retention, the merge itself and the arranging of the files — the old
 *  `merged-file` step left with the staged copy: nothing is assembled any
 *  more, the engine writes the working database directly. */
export const RESTORE_PROGRESS_STEPS = {
	extract: "extract",
	checks: "checks",
	database: "database",
	mergeAnalysis: "merge-analysis",
	merge: "merge",
	mediaOps: "media-ops",
	restorePoint: "restore-point",
	retention: "retention",
	marker: "marker",
} as const;

export type RestoreProgressStep = (typeof RESTORE_PROGRESS_STEPS)[keyof typeof RESTORE_PROGRESS_STEPS];

/** A step's state on the wire, derived from the running mark alone. */
export type RestoreProgressStepState = "done" | "running" | "waiting";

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
	/** The declared, ordered steps of THIS operation and mode — the list the
	 *  surfaces draw, never re-derived on the web. */
	readonly steps: readonly RestoreProgressStep[];
	/** Index into `steps` of the step running right now. */
	readonly runningIndex: number;
	/** The running step's own loop share — done/total — or null while its
	 *  loop counts nothing (a step without a counting loop, or none yet). */
	readonly share: Readonly<{ done: number; total: number }> | null;
	/** `Date.now()` at the begin — the elapsed time's base (server clock). */
	readonly startedAtMs: number;
}

let record: RestoreProgressRecord | null = null;

/**
 * The observational guard: the record must never break a preparation. Every
 * public mutator runs through it — a bug in this module, or a reporter a
 * counting loop was handed that throws, surfaces nowhere (the staging's
 * outcome and its files are the same with a throwing reporter; the tests pin
 * it at the real extraction loop).
 */
function guardly(mutate: () => void): void {
	try {
		mutate();
	} catch {
		// Observational only — the record can neither stop nor reorder a step.
	}
}

/**
 * Begin tracking one preparation: `validating` at the declared list's first
 * step. `steps` is the ordered declaration of what THIS operation and mode
 * will run — the begin callers own it (the validator's steps, then the
 * stager's). False when a preparation is already tracked — the caller must
 * then NOT end the record (its begin was refused; the running preparation
 * owns it).
 */
export function beginRestoreProgress(init: {
	readonly operation: RestoreProgressOperation;
	/** Null while validating an upload for the preview — the mode is the
	 *  user's next choice, not the validation's fact. */
	readonly mode: RestoreProgressMode | null;
	/** The ordered steps this preparation will run — the wire's list. */
	readonly steps: readonly RestoreProgressStep[];
}): boolean {
	if (record !== null) return false;
	if (init.steps.length === 0) return false;
	record = {
		operation: init.operation,
		mode: init.mode,
		phase: "validating",
		steps: [...init.steps],
		runningIndex: 0,
		share: null,
		startedAtMs: Date.now(),
	};
	return true;
}

/** End the tracked preparation — success or failure alike: the record
 *  exists only while the preparation runs (a completed staging leaves the
 *  hold `staged`, and the staged snapshot below is what the routes answer). */
export function endRestoreProgress(): void {
	guardly(() => {
		record = null;
	});
}

/** Move the running mark to `step` in the declared list (a report naming a
 *  step the declaration does not carry is dropped — the list is the
 *  declaration's, never the reports'). Clears the share: the new step's
 *  loop has counted nothing yet. */
function runDeclaredStep(step: RestoreProgressStep): void {
	const current = record;
	if (current === null) return;
	const index = current.steps.lastIndexOf(step);
	if (index < 0) return;
	record = { ...current, runningIndex: index, share: null };
}

/**
 * The validator's step report — heard only while the record's phase is
 * `validating` (see the header for the read-back rule).
 */
export function reportValidationStep(step: RestoreProgressStep): void {
	guardly(() => {
		if (record === null || record.phase !== "validating") return;
		runDeclaredStep(step);
	});
}

/**
 * Flip the phase to `staging`, naming the first staging step — the stager's
 * one call, right after its incoming validation returned.
 */
export function beginStagingPhase(step: RestoreProgressStep): void {
	guardly(() => {
		if (record === null) return;
		record = { ...record, phase: "staging" };
		runDeclaredStep(step);
	});
}

/**
 * The stagers' and the live apply's step report — the retake moves the mark
 * back to the restore-point step the same way (BR-13c: no second-pass flag
 * any more; the mark moving back IS the second pass the display shows).
 */
export function reportStagingStep(step: RestoreProgressStep): void {
	guardly(() => {
		if (record === null) return;
		runDeclaredStep(step);
	});
}

/**
 * A counting loop's share for the RUNNING step — the number done and the
 * total, read from that loop and never estimated. Heard only while the
 * phase is `validating`: the restore-point write's read-back extraction
 * counts must not overwrite the staging's own share.
 */
export function reportValidationShare(done: number, total: number): void {
	guardly(() => {
		if (record === null || record.phase !== "validating") return;
		record = { ...record, share: { done, total } };
	});
}

/**
 * The staging's share reporter — the restore-point packing's done/total.
 * Heard only while the phase is `staging`.
 */
export function reportStagingShare(done: number, total: number): void {
	guardly(() => {
		if (record === null || record.phase !== "staging") return;
		record = { ...record, share: { done, total } };
	});
}

// ─── The snapshot ────────────────────────────────────────────────────────────

/** One entry of the wire's step list: the code, the state derived from the
 *  running mark, and the running step's loop share (present only while a
 *  counting loop feeds it). */
export interface RestoreProgressStepEntry {
	readonly step: RestoreProgressStep;
	readonly state: RestoreProgressStepState;
	readonly share: Readonly<{ done: number; total: number }> | null;
}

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
	/** Server-clock milliseconds since the operation began — every read
	 *  re-derives it, so every poll answers the time as of NOW. Null when
	 *  inactive or staged. */
	readonly elapsedMs: number | null;
	/** The declared steps with their states, in the declared order; empty
	 *  when inactive or staged. Exactly one entry runs while active. */
	readonly steps: readonly RestoreProgressStepEntry[];
}

const STAGED_SNAPSHOT: RestoreProgressSnapshot = {
	active: false,
	staged: true,
	operation: null,
	mode: null,
	phase: null,
	elapsedMs: null,
	steps: [],
};

const INACTIVE_SNAPSHOT: RestoreProgressSnapshot = {
	active: false,
	staged: false,
	operation: null,
	mode: null,
	phase: null,
	elapsedMs: null,
	steps: [],
};

/** The declared list folded with the running mark: every entry before the
 *  mark is done, the mark is running, everything after it waits. Exactly one
 *  running entry while a preparation is active. */
function stepEntriesOf(current: RestoreProgressRecord): RestoreProgressStepEntry[] {
	return current.steps.map((step, index) => ({
		step,
		state: index < current.runningIndex ? "done" : index === current.runningIndex ? "running" : "waiting",
		share: index === current.runningIndex ? current.share : null,
	}));
}

/** The ONE read the progress routes answer from: the record folded with the
 *  hold (a staged hold outranks whatever the record still carries — and
 *  ONLY a staged hold: an `applying` hold falls through to the record, the
 *  running preparation the surfaces must keep showing while the merge
 *  writes). The elapsed time is read from the server's clock at every
 *  call, so every poll answers the time as of now. */
export function readRestoreProgressSnapshot(): RestoreProgressSnapshot {
	if (getRestoreHold() === "staged") return STAGED_SNAPSHOT;
	const current = record;
	if (current !== null) {
		return {
			active: true,
			staged: false,
			operation: current.operation,
			mode: current.mode,
			phase: current.phase,
			elapsedMs: Math.max(0, Date.now() - current.startedAtMs),
			steps: stepEntriesOf(current),
		};
	}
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
