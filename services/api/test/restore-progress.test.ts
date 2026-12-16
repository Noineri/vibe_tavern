/**
 * OF-13 restore-preparation progress — the record module's unit tests
 * (`domain/backup/restore-progress.ts`).
 *
 * The module is the ONE process-global record of what a restore preparation
 * is doing right now (the step the validation or the staging is at), and the
 * ONE read the progress routes answer from. The record's lifecycle is pinned
 * here: begin (refused while another preparation is tracked), the two
 * reporters (the validator's step reports are heard only while the phase is
 * validating — the restore-point write's internal read-back must not steal
 * the display — and the stagers' reports carry the retake's repeated fact),
 * end (clears), and the snapshot folded with the restore hold (a staged hold
 * answers the staged snapshot whatever the record says).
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
	reportStagingStep,
	reportValidationStep,
	__resetRestoreProgressForTests,
	RESTORE_PROGRESS_STEPS,
	type RestoreProgressStep,
} from "../src/domain/backup/restore-progress.js";
import { __resetRestoreHoldForTests, completeRestoreStaging } from "../src/domain/backup/restore-hold.js";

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
			step: null,
			repeated: false,
		});
	});

	it("ends back inactive after a preparation ends", () => {
		expect(beginRestoreProgress({ operation: "upload", mode: "replace" })).toBe(true);
		endRestoreProgress();
		expect(readRestoreProgressSnapshot().active).toBe(false);
		expect(readRestoreProgressSnapshot().staged).toBe(false);
	});
});

describe("restore progress — the validating phase", () => {
	it("a begun preparation is active and validating at its first step", () => {
		expect(beginRestoreProgress({ operation: "upload", mode: "replace" })).toBe(true);
		expect(readRestoreProgressSnapshot()).toEqual({
			active: true,
			staged: false,
			operation: "upload",
			mode: "replace",
			phase: "validating",
			step: RESTORE_PROGRESS_STEPS.extract,
			repeated: false,
		});
	});

	it("the validation step reports drive the step while validating", () => {
		beginRestoreProgress({ operation: "upload", mode: null });
		reportValidationStep(RESTORE_PROGRESS_STEPS.checks);
		expect(readRestoreProgressSnapshot().step).toBe(RESTORE_PROGRESS_STEPS.checks);
		reportValidationStep(RESTORE_PROGRESS_STEPS.database);
		reportValidationStep(RESTORE_PROGRESS_STEPS.mergeAnalysis);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.step).toBe(RESTORE_PROGRESS_STEPS.mergeAnalysis);
		expect(snapshot.phase).toBe("validating");
		expect(snapshot.mode).toBeNull(); // the preview validation: the mode is not chosen yet
	});

	it("a second begin while a preparation is tracked is refused and keeps the first record", () => {
		beginRestoreProgress({ operation: "upload", mode: "merge" });
		reportValidationStep(RESTORE_PROGRESS_STEPS.checks);
		// A second caller (a refused second staging, a validate route racing a
		// staging) gets false — it must not end the first preparation's record.
		expect(beginRestoreProgress({ operation: "archive-list", mode: "replace" })).toBe(false);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.operation).toBe("upload");
		expect(snapshot.mode).toBe("merge");
		expect(snapshot.step).toBe(RESTORE_PROGRESS_STEPS.checks);
	});
});

describe("restore progress — the staging phase", () => {
	it("the phase flip names the first staging step, and the stagers' reports drive it", () => {
		beginRestoreProgress({ operation: "upload", mode: "merge" });
		beginStagingPhase(RESTORE_PROGRESS_STEPS.merge);
		expect(readRestoreProgressSnapshot().phase).toBe("staging");
		expect(readRestoreProgressSnapshot().step).toBe(RESTORE_PROGRESS_STEPS.merge);
		reportStagingStep(RESTORE_PROGRESS_STEPS.mergedFile);
		reportStagingStep(RESTORE_PROGRESS_STEPS.mediaOps);
		reportStagingStep(RESTORE_PROGRESS_STEPS.restorePoint);
		reportStagingStep(RESTORE_PROGRESS_STEPS.retention);
		reportStagingStep(RESTORE_PROGRESS_STEPS.marker);
		expect(readRestoreProgressSnapshot().step).toBe(RESTORE_PROGRESS_STEPS.marker);
	});

	it("a retaken step carries the repeated fact until the next report", () => {
		beginRestoreProgress({ operation: "upload", mode: "merge" });
		beginStagingPhase(RESTORE_PROGRESS_STEPS.restorePoint);
		reportStagingStep(RESTORE_PROGRESS_STEPS.restorePoint, true);
		expect(readRestoreProgressSnapshot().repeated).toBe(true);
		// The next step's report is a first pass again.
		reportStagingStep(RESTORE_PROGRESS_STEPS.retention);
		expect(readRestoreProgressSnapshot().repeated).toBe(false);
	});

	it("validation step reports are NOT heard once the phase is staging", () => {
		// The restore-point write runs BR-5's validator as its read-back proof;
		// its validation steps must not steal the staging display.
		beginRestoreProgress({ operation: "recovery", mode: "replace" });
		beginStagingPhase(RESTORE_PROGRESS_STEPS.marker);
		reportValidationStep(RESTORE_PROGRESS_STEPS.extract);
		reportValidationStep(RESTORE_PROGRESS_STEPS.checks);
		reportValidationStep(RESTORE_PROGRESS_STEPS.database);
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.step).toBe(RESTORE_PROGRESS_STEPS.marker);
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

describe("restore progress — the staged hold", () => {
	it("a staged hold answers the staged snapshot even while the record lingers", () => {
		// The completed staging's end runs after the hold went staged; inside
		// that window the hold's answer outranks the record.
		beginRestoreProgress({ operation: "upload", mode: "replace" });
		beginStagingPhase(RESTORE_PROGRESS_STEPS.marker);
		completeRestoreStaging();
		const snapshot = readRestoreProgressSnapshot();
		expect(snapshot.active).toBe(false);
		expect(snapshot.staged).toBe(true);
		expect(snapshot.step).toBeNull();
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
			"merged-file",
			"media-ops",
			"restore-point",
			"retention",
			"marker",
		]);
	});
});
