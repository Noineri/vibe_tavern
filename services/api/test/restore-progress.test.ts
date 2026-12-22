/**
 * OF-13 restore-preparation progress — the record module's unit tests
 * (`domain/backup/restore-progress.ts`).
 *
 * The module is the ONE process-global record of what a restore preparation
 * is doing right now, and the ONE read the progress routes answer from. The
 * record's lifecycle is pinned here: begin with the DECLARED step list (the
 * ordered steps this operation and mode will run — the wire's list; refused
 * while another preparation is tracked), the two phase-gated reporters (the
 * validator's step reports are heard only while the phase is validating —
 * the restore-point write's internal read-back must not steal the display —
 * and the stagers' reports carry the retake's repeated fact), the share
 * reporters (a loop's done/total for the RUNNING step, phase-gated the same
 * way, cleared by the next step report), the derived states of the list
 * (done before the running mark, running on it, waiting after it — exactly
 * one running), the server-clock elapsed time, end (clears), and the
 * snapshot folded with the restore hold (a staged hold answers the staged
 * snapshot whatever the record says).
 *
 * Pure module tests — no filesystem, no awaits; the hold is reset around
 * every test like every other process-global (the backup-restore-api.test.ts
 * discipline).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import {
	beginRestoreProgress,
	beginStagingPhase,
	endRestoreProgress,
	readRestoreProgressSnapshot,
	reportStagingShare,
	reportStagingStep,
	reportValidationShare,
	reportValidationStep,
	__resetRestoreProgressForTests,
	RESTORE_PROGRESS_STEPS,
	type RestoreProgressStep,
} from "../src/domain/backup/restore-progress.js";
import { __resetRestoreHoldForTests, beginRestoreApply, beginRestorePreparation, completeRestoreStaging } from "../src/domain/backup/restore-hold.js";

/** A replace upload staging's declaration — the list the stager declares. */
const REPLACE_STEPS: readonly RestoreProgressStep[] = [
	RESTORE_PROGRESS_STEPS.extract,
	RESTORE_PROGRESS_STEPS.checks,
	RESTORE_PROGRESS_STEPS.database,
	RESTORE_PROGRESS_STEPS.restorePoint,
	RESTORE_PROGRESS_STEPS.retention,
	RESTORE_PROGRESS_STEPS.marker,
];

beforeEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});

describe("restore progress — the inactive snapshot", () => {
	it("answers an inactive snapshot when no preparation is tracked", () => {
		expect(readRestoreProgressSnapshot()).toEqual({
			active: false,
			staged: false,
			operation: null,
			mode: null,
			phase: null,
			elapsedMs: null,
			steps: [],
		});
	});

	it("ends back inactive after a preparation ends", () => {
		expect(beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS })).toBe(true);
		endRestoreProgress();
		expect(readRestoreProgressSnapshot().active).toBe(false);
		expect(readRestoreProgressSnapshot().staged).toBe(false);
	});
});

describe("restore progress — the declared list and its states", () => {
	it("a begun preparation is active and validating at the declared list's first step", () => {
		expect(beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS })).toBe(true);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.active).toBe(true);
		expect(snapshot.operation).toBe("upload");
		expect(snapshot.mode).toBe("replace");
		expect(snapshot.phase).toBe("validating");
		// The list is the declaration, carried verbatim; exactly the first
		// step runs, everything after it waits.
		expect(snapshot.steps.map((entry) => entry.step)).toEqual([
			"extract",
			"checks",
			"database",
			"restore-point",
			"retention",
			"marker",
		]);
		expect(snapshot.steps.map((entry) => entry.state)).toEqual([
			"running",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
		]);
		// The elapsed time rides every answer (server clock at the read).
		expect(typeof snapshot.elapsedMs).toBe("number");
		expect(snapshot.elapsedMs).toBeGreaterThanOrEqual(0);
	});

	it("exactly one entry runs at every report; the states derive from the mark alone", () => {
		beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS });
		reportValidationStep(RESTORE_PROGRESS_STEPS.checks);
		let snapshot = readRestoreProgressSnapshot();
		expect(snapshot.steps.map((entry) => entry.state)).toEqual([
			"done",
			"running",
			"waiting",
			"waiting",
			"waiting",
			"waiting",
		]);
		reportValidationStep(RESTORE_PROGRESS_STEPS.database);
		beginStagingPhase(RESTORE_PROGRESS_STEPS.restorePoint);
		reportStagingStep(RESTORE_PROGRESS_STEPS.retention);
		snapshot = readRestoreProgressSnapshot();
		expect(snapshot.phase).toBe("staging");
		expect(snapshot.steps.map((entry) => entry.state)).toEqual([
			"done",
			"done",
			"done",
			"done",
			"running",
			"waiting",
		]);
		// Exactly one running entry at every snapshot.
		expect(snapshot.steps.filter((entry) => entry.state === "running")).toHaveLength(1);
	});

	it("a second begin while a preparation is tracked is refused and keeps the first record", () => {
		beginRestoreProgress({ operation: "upload", mode: "merge", steps: REPLACE_STEPS });
		reportValidationStep(RESTORE_PROGRESS_STEPS.checks);
		// A second caller (a refused second staging, a validate route racing a
		// staging) gets false — it must not end the first preparation's record.
		expect(beginRestoreProgress({ operation: "archive-list", mode: "replace", steps: REPLACE_STEPS })).toBe(false);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.operation).toBe("upload");
		expect(snapshot.mode).toBe("merge");
		expect(snapshot.steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.checks);
	});

	it("a begin without steps is refused — the list is the declaration, never empty", () => {
		expect(beginRestoreProgress({ operation: "upload", mode: "replace", steps: [] })).toBe(false);
		expect(readRestoreProgressSnapshot().active).toBe(false);
	});

	it("a report naming a step the declaration does not carry is dropped — the list can neither gain nor lose a step", () => {
		beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS });
		// A merge-only step no replace declaration carries.
		reportValidationStep(RESTORE_PROGRESS_STEPS.mergeAnalysis);
		reportStagingStep(RESTORE_PROGRESS_STEPS.mediaOps);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.steps.map((entry) => entry.step)).toEqual([...REPLACE_STEPS]);
		expect(snapshot.steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.extract);
	});
});

describe("restore progress — the validating phase", () => {
	it("the validation step reports drive the running mark while validating", () => {
		beginRestoreProgress({ operation: "upload", mode: null, steps: [RESTORE_PROGRESS_STEPS.extract, RESTORE_PROGRESS_STEPS.checks, RESTORE_PROGRESS_STEPS.database, RESTORE_PROGRESS_STEPS.mergeAnalysis] });
		reportValidationStep(RESTORE_PROGRESS_STEPS.checks);
		expect(readRestoreProgressSnapshot().steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.checks);
		reportValidationStep(RESTORE_PROGRESS_STEPS.database);
		reportValidationStep(RESTORE_PROGRESS_STEPS.mergeAnalysis);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.mergeAnalysis);
		expect(snapshot.phase).toBe("validating");
		expect(snapshot.mode).toBeNull(); // the preview validation: the mode is not chosen yet
	});
});

describe("restore progress — the staging phase", () => {
	it("the phase flip names the first staging step, and the stagers' reports drive it", () => {
		beginRestoreProgress({ operation: "upload", mode: "merge", steps: REPLACE_STEPS });
		beginStagingPhase(RESTORE_PROGRESS_STEPS.restorePoint);
		expect(readRestoreProgressSnapshot().phase).toBe("staging");
		expect(readRestoreProgressSnapshot().steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.restorePoint);
		reportStagingStep(RESTORE_PROGRESS_STEPS.retention);
		reportStagingStep(RESTORE_PROGRESS_STEPS.marker);
		expect(readRestoreProgressSnapshot().steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.marker);
	});

	it("a retaken step moves the running mark back — the restore-point step runs again, with no second-pass flag", () => {
		// BR-13c removed the `repeated` fact end to end: the retake (the ONE
		// retake mechanics, retakeRestorePointOnce) still reports the step,
		// and the mark moving back IS the second pass the display shows.
		beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS });
		reportStagingStep(RESTORE_PROGRESS_STEPS.retention);
		expect(readRestoreProgressSnapshot().steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.retention);
		reportStagingStep(RESTORE_PROGRESS_STEPS.restorePoint);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.restorePoint);
		// The entries carry the state and the share — and nothing else.
		expect(snapshot.steps.map((entry) => Object.keys(entry).sort())).toEqual(
			snapshot.steps.map(() => ["share", "state", "step"]),
		);
		// The next step's report moves the mark forward again.
		reportStagingStep(RESTORE_PROGRESS_STEPS.marker);
		expect(readRestoreProgressSnapshot().steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.marker);
	});

	it("validation step reports are NOT heard once the phase is staging", () => {
		// The restore-point write runs BR-5's validator as its read-back proof;
		// its validation steps must not steal the staging display.
		beginRestoreProgress({ operation: "recovery", mode: "replace", steps: REPLACE_STEPS });
		beginStagingPhase(RESTORE_PROGRESS_STEPS.marker);
		reportValidationStep(RESTORE_PROGRESS_STEPS.extract);
		reportValidationStep(RESTORE_PROGRESS_STEPS.checks);
		reportValidationStep(RESTORE_PROGRESS_STEPS.database);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.marker);
		expect(snapshot.phase).toBe("staging");
	});

	it("reports without a tracked preparation are silently dropped", () => {
		// A stager reports only after its begin; a stray report (a direct
		// validator call in a test, a staging whose begin was refused) must not
		// resurrect a record.
		reportValidationStep(RESTORE_PROGRESS_STEPS.extract);
		reportStagingStep(RESTORE_PROGRESS_STEPS.marker);
		beginStagingPhase(RESTORE_PROGRESS_STEPS.merge);
		expect(readRestoreProgressSnapshot().active).toBe(false);
	});
});

describe("restore progress — the running step's share", () => {
	it("a validation share rides the running entry while validating", () => {
		beginRestoreProgress({ operation: "upload", mode: null, steps: [RESTORE_PROGRESS_STEPS.extract, RESTORE_PROGRESS_STEPS.checks] });
		reportValidationShare(3, 40);
		const entry = readRestoreProgressSnapshot().steps.find((item) => item.state === "running");
		expect(entry?.share).toEqual({ done: 3, total: 40 });
		// Waiting entries carry no share.
		expect(readRestoreProgressSnapshot().steps.filter((item) => item.state === "waiting").every((item) => item.share === null)).toBe(true);
	});

	it("a staging share rides the running entry only while staging — the read-back's counts cannot steal it", () => {
		beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS });
		// While validating, a STAGING share is dropped (the packing runs only
		// inside the staging phase).
		reportStagingShare(1, 12);
		expect(readRestoreProgressSnapshot().steps.find((item) => item.state === "running")?.share).toBeNull();
		beginStagingPhase(RESTORE_PROGRESS_STEPS.restorePoint);
		reportStagingShare(2, 12);
		expect(readRestoreProgressSnapshot().steps.find((item) => item.state === "running")?.share).toEqual({ done: 2, total: 12 });
		// The read-back's VALIDATION share is dropped while staging — the
		// packing's counts stay on the restore-point step.
		reportValidationShare(7, 40);
		expect(readRestoreProgressSnapshot().steps.find((item) => item.state === "running")?.share).toEqual({ done: 2, total: 12 });
	});

	it("a step report clears the share — the new step's loop has counted nothing yet", () => {
		beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS });
		reportValidationShare(3, 40);
		reportValidationStep(RESTORE_PROGRESS_STEPS.checks);
		expect(readRestoreProgressSnapshot().steps.find((item) => item.state === "running")?.share).toBeNull();
	});

	it("shares without a tracked preparation are silently dropped", () => {
		reportValidationShare(1, 2);
		reportStagingShare(1, 2);
		expect(readRestoreProgressSnapshot().active).toBe(false);
	});
});

describe("restore progress — the elapsed time", () => {
	it("the elapsed time is read from the server's clock at every snapshot", () => {
		beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS });
		const first = readRestoreProgressSnapshot().elapsedMs ?? 0;
		const second = readRestoreProgressSnapshot().elapsedMs ?? 0;
		// Two reads of the same running record: the second is never before
		// the first (the clock only moves).
		expect(second).toBeGreaterThanOrEqual(first);
		endRestoreProgress();
		expect(readRestoreProgressSnapshot().elapsedMs).toBeNull();
	});
});

describe("restore progress — the staged hold", () => {
	it("a staged hold answers the staged snapshot even while the record lingers", () => {
		// The completed staging's end runs after the hold went staged; inside
		// that window the hold's answer outranks the record.
		beginRestoreProgress({ operation: "upload", mode: "replace", steps: REPLACE_STEPS });
		beginStagingPhase(RESTORE_PROGRESS_STEPS.marker);
		completeRestoreStaging();
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.active).toBe(false);
		expect(snapshot.staged).toBe(true);
		expect(snapshot.steps).toEqual([]);
		expect(snapshot.elapsedMs).toBeNull();
	});
});

describe("restore progress — the applying hold (BR-13)", () => {
	it("answers the running record while a merge applies — a running preparation, never the staged one", () => {
		// The merge writes while the surfaces poll: only a STAGED hold folds
		// to the completion snapshot, so the applying hold keeps answering
		// the record the merge's apply step drives. The declared list is the
		// live merge's own (the merge steps belong to it — REPLACE_STEPS
		// carries no merge step, and a report naming an undeclared step is
		// dropped by design).
		const mergeSteps: readonly RestoreProgressStep[] = [
			RESTORE_PROGRESS_STEPS.extract,
			RESTORE_PROGRESS_STEPS.checks,
			RESTORE_PROGRESS_STEPS.database,
			RESTORE_PROGRESS_STEPS.mergeAnalysis,
			RESTORE_PROGRESS_STEPS.restorePoint,
			RESTORE_PROGRESS_STEPS.retention,
			RESTORE_PROGRESS_STEPS.merge,
			RESTORE_PROGRESS_STEPS.mediaOps,
		];
		beginRestoreProgress({ operation: "upload", mode: "merge", steps: mergeSteps });
		beginStagingPhase(RESTORE_PROGRESS_STEPS.merge);
		beginRestorePreparation();
		beginRestoreApply();
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.active).toBe(true);
		expect(snapshot.staged).toBe(false);
		expect(snapshot.phase).toBe("staging");
		expect(snapshot.steps.find((entry) => entry.state === "running")?.step).toBe(RESTORE_PROGRESS_STEPS.merge);
	});

	it("never answers the staged snapshot while applying, even with no record", () => {
		beginRestorePreparation();
		beginRestoreApply();
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.staged).toBe(false);
		expect(snapshot.active).toBe(false);
	});
});

describe("restore progress — the step vocabulary", () => {
	it("carries exactly the steps the preparations report", () => {
		// The wire's stable step codes — the interface's sentence keys map from
		// them; a renamed code is a client-facing change.
		const steps: readonly RestoreProgressStep[] = Object.values(RESTORE_PROGRESS_STEPS);
		expect(steps).toEqual([
			"extract",
			"checks",
			"database",
			"merge-analysis",
			"merge",
			"media-ops",
			"restore-point",
			"retention",
			"marker",
		]);
	});
});
