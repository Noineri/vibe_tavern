/**
 * RecoveryScreen tests (SU-11/C1): one test per fact combination of the
 * approved design — the three title/what-happened pairs, the five cause
 * codes landing in the sentence, the four data lines in their order of
 * precedence (a lastRestore older than bootStartedAt is ignored), retry iff
 * storeOpened === false, the step pair per cause and for the opened-store
 * case, the restore button only with onRestore, the remote variant without
 * buttons, the details disclosure (aria-expanded + wrapped reason), the
 * copied error report (version, title, cause, stage, reason, restore) and
 * the retry button's in-flight disable + refusal line.
 *
 * i18n: the shared co-load seam with the recovery keys registered for
 * interpolation — the rendered strings are the bundled EN templates (the
 * owner-approved copy), everything else echoes raw keys. Copy goes through
 * the shared copyText helper, mocked here (the observable boundary, as in
 * ExperiencePlayground.test.tsx).
 */

import { afterEach, describe, expect, mock, test } from "bun:test";

// hygiene:allow-abs-path-inputs — the fixtures QUOTE absolute paths as input
// data: the refused staging's detail carries the real WHY, and an ENOSPC
// message's text is the operating system's own — a Windows path included.
// Nothing here opens these paths.

const { useDomEnv } = await import("../../../test/dom-env.js");
useDomEnv();

const { installI18nContextSeam } = await import("../../../test/i18n-context-seam.js");
installI18nContextSeam({
	interpolateKeys: [
		"recovery_title_start_failed",
		"recovery_title_update_failed",
		"recovery_what_refused",
		"recovery_what_update_failed",
		"recovery_what_failed",
		"recovery_cause_disk_full",
		"recovery_cause_access_denied",
		"recovery_cause_file_locked",
		"recovery_cause_database_damaged",
		"recovery_cause_unknown",
		// RV-3: the interrupted restore's own cause sentence and retry step.
		"recovery_cause_restore_unresolved",
		"recovery_step_retry_restore_unresolved",
		// DS-14 part 2: the location family's agreed fallback sentences (the
		// unknown-cause mappings replaced when the named screens registered
		// the families).
		"recovery_location_missing_title",
		"recovery_location_changed_title",
		"recovery_location_unwritable_title",
		"recovery_location_missing_step_retry",
		"recovery_location_unwritable_step_retry",
		"recovery_data_untouched",
		"recovery_data_update_interrupted",
		"recovery_data_opened",
		"recovery_restore_applied_again",
		"recovery_restore_not_applied",
		"recovery_what_to_do",
		"recovery_step_retry_disk_full",
		"recovery_step_retry_access_denied",
		"recovery_step_retry_file_locked",
		"recovery_step_retry_unknown",
		"recovery_step_restart",
		"recovery_step_restore",
		"recovery_step_report",
		"recovery_step_report_after_restore",
		"recovery_step_restore_or_report",
		// OF-9: the damaged-note steps — the restore-first pair over a start
		// refused over a damaged pending-restore marker.
		"recovery_step_damaged_marker_restore",
		"recovery_step_damaged_marker_restore_or_start",
		"recovery_start_anyway_button",
		"recovery_restore_button",
		"recovery_copy_error",
		"recovery_details",
		"recovery_remote_title",
		"recovery_remote_body",
		"recovery_retry_failed",
		"recovery_report_cause",
		"recovery_report_stage",
		"recovery_stage_restore_point",
		"recovery_stage_boot",
		"recovery_report_update",
		"recovery_update_not_reached",
		"recovery_update_refused",
		"recovery_update_approved",
		"recovery_update_not_needed",
		"recovery_report_store_opened",
		// SU-12/B item 4: the store's readiness — the line added right after
		// the opened line.
		"recovery_report_store_ready",
		"recovery_report_error",
		"recovery_report_restore",
		"recovery_report_restore_status_only",
		"recovery_report_restore_refused",
		// Reused pre-existing keys the screen renders.
		"retry",
		"copied",
		"cc_lore_constant_on",
		"cc_lore_constant_off",
		"stt_local_copy_failed",
		"experience_effect_status_unknown",
	],
});

// The copy seam goes in BEFORE the component import (mock.module ordering).
const realClipboard = await import("../../lib/clipboard.js");
const copyText = mock((_text: string): Promise<import("../../lib/clipboard.js").CopyResult> =>
	Promise.resolve({ ok: true }),
);
mock.module("../../lib/clipboard.js", () => ({
	...realClipboard,
	copyText,
}));

const { render, fireEvent, waitFor, act } = await import("@testing-library/react");
const { RecoveryScreen } = await import("./RecoveryScreen.js");

import type { RecoveryStatusResponse } from "@vibe-tavern/api";

type RecoveryInfo = RecoveryStatusResponse["recovery"];
type FailureInfo = RecoveryInfo["failure"];
type LastRestoreInfo = NonNullable<RecoveryInfo["lastRestore"]>;

afterEach(() => {
	copyText.mockClear();
	copyText.mockImplementation(async () => ({ ok: true }));
});

// ── Fixtures ─────────────────────────────────────────────────────────────────

const BOOT_STARTED_AT = "2026-12-07T10:00:00.000Z";
const OLDER_THAN_BOOT = "2026-12-07T09:00:00.000Z";
const TECH_REASON = "the restore point could not be written: ENOSPC";

function makeFailure(overrides: Partial<FailureInfo> = {}): FailureInfo {
	return {
		stage: "restore-point",
		storageUpdate: "refused",
		storeOpened: false,
		// SU-12/A1: the store's true state and the start's own restore outcome
		// — the defaults read as "nothing opened, no restore of this start".
		storeReady: false,
		restoreAtThisStart: null,
		restorePointPath: null,
		reason: TECH_REASON,
		errorName: "StartupRefusedError",
		cause: "disk_full",
		...overrides,
	};
}

function makeLastRestore(overrides: Partial<LastRestoreInfo> = {}): LastRestoreInfo {
	return {
		resultVersion: 1,
		status: "applied",
		mode: "replace",
		nonce: null,
		restorePoint: null,
		reason: null,
		detail: null,
		movedAsideDir: "replaced-1",
		appliedCount: 3,
		finishedAt: BOOT_STARTED_AT,
		...overrides,
	};
}

function makeRecovery(overrides: Partial<RecoveryInfo> = {}): RecoveryInfo {
	return {
		failure: makeFailure(),
		appVersion: "1.2.3",
		bootStartedAt: BOOT_STARTED_AT,
		actionToken: "token-abc",
		lastRestore: null,
		// OF-9: the damaged-note refusal fact — the default status is an
		// ordinary refusal; the step tests below flip it on.
		refusedOverDamagedMarker: false,
		// OF-6: the damaged marker's choice — the default status does not offer
		// it; the button tests below flip it on.
		startAnyway: { available: false, evidence: null },
		...overrides,
	};
}

/** The approved disk_full refusal — the design mock's exact scenario. */
function mockScenarioRecovery(): RecoveryInfo {
	return makeRecovery();
}

// ── Render helpers ───────────────────────────────────────────────────────────

const retryAccepted = (): Promise<boolean> => Promise.resolve(true);

/** A refused staging's facts as app.tsx holds them for the copied report (SU-11/P B4). */
type StageRefusal = {
	readonly code: string | null;
	readonly cause: string | null;
	readonly message: string | null;
	readonly detail: string | null;
};

function renderLocal(
	recovery: RecoveryInfo,
	options: { onRetry?: () => Promise<boolean>; onRestore?: () => void; onStartAnyway?: () => void; stageRefusal?: StageRefusal | null } = {},
) {
	return render(
		<RecoveryScreen
			kind="recovery"
			recovery={recovery}
			onRetry={options.onRetry ?? retryAccepted}
			onRestore={options.onRestore}
			onStartAnyway={options.onStartAnyway}
			stageRefusal={options.stageRefusal}
		/>,
	);
}

function renderRemote() {
	return render(<RecoveryScreen kind="remote" />);
}

function textOf(view: { container: HTMLElement }): string {
	return view.container.textContent ?? "";
}

// The bundled EN templates the seam renders (the owner-approved copy).
const COPY = {
	titleStart: "Vibe Tavern could not start",
	titleUpdate: "The data update could not finish",
	cause: {
		disk_full: "there is not enough space on the disk",
		access_denied: "the app has no access to its data folder",
		file_locked: "a data file is held by another program",
		database_damaged: "the database file is damaged",
		unknown: "a technical error occurred",
		// RV-3: the interrupted restore's cause sentence (the bundled EN copy).
		restore_unresolved: "a data restore was interrupted midway",
		// DS-14 part 2: the location family's agreed titles (the fallback
		// screen names each location cause by its own family's title).
		location_missing: "The data folder is not available",
		location_changed: "This folder holds different data",
		location_unwritable: "The data folder cannot be written to",
	},
	whatRefused: "Before it updates your data, the app makes a backup. This time that did not work:",
	whatUpdateFailed: "The update began but stopped with an error:",
	whatFailed: "The app stopped with an error:",
	dataUntouched: "Your data was not touched.",
	dataUpdateInterrupted: "The data update began and stopped halfway.",
	dataOpened: "The app opened your data but stopped during startup.",
	// SU-12/B item 4 (the owner's decision of 2026-12-08, option A): with the
	// fact now reported truly, a start whose restore applied can stop for
	// ANOTHER reason — the sentence no longer claims the same error.
	restoreAppliedAgain: "The data was restored from the backup, but the application stopped again during startup.",
	// SU-11/P B6 (owner-approved copy): the line no longer interpolates the
	// server's internal code — the report keeps the code instead.
	restoreNotApplied: "The restore at this start did not go through. Choose another backup or write to the developer.",
	whatToDo: "What to do:",
	stepRetryDiskFull: "Free up space on the disk and press Retry.",
	stepRetryAccessDenied: "Let the app access its data folder (check your antivirus) and press Retry.",
	stepRetryFileLocked: "Close the program that holds the data file and press Retry.",
	stepRetryUnknown: "Press Retry — if the failure was a random one, it will not happen again.",
	// RV-3: the interrupted restore's step 1 — the retry re-runs the start and
	// the hook finishes or undoes the swap under the journal reconciliation.
	stepRetryRestoreUnresolved: "Press Retry — the app will try to finish or undo the interrupted restore.",
	// DS-14 part 2: the missing and unwritable arms' agreed retry steps; the
	// changed arm has none (its remedies are find/return/open) and keeps the
	// unknown step (stepRetryUnknown above).
	stepRetryLocationMissing: "Reconnect the drive and press “Retry”.",
	stepRetryLocationUnwritable: "Allow writing to the folder and press “Retry”.",
	stepRestart: "Start the app again — if the failure was a random one, it will not happen again.",
	stepRestore: "The database file is damaged — restore your data from a backup",
	stepReport: "If that does not help, write to the developer and attach the error description",
	stepReportAfterRestore: "If that does not work, write to the developer and attach the error description",
	stepRestoreOrReport: "If the error stays, restore your data from a backup or write to the developer",
	// OF-9: the damaged-note steps (the bundled EN copy). The two sentences
	// share their lead — assertions pin the whole sentence, never the lead
	// alone, so the no-choice pin cannot pass on the choice sentence.
	stepDamagedRestore:
		'The restore note is damaged — restore your data from a backup (the "Restore from a backup…" button).',
	stepDamagedRestoreOrStart:
		'The restore note is damaged — restore your data from a backup, or start the app without restoring (the "Start anyway" button).',
	// OF-6: the damaged marker's third button (the bundled EN copy).
	startAnywayButton: "Start anyway",
	restoreButton: "Restore from a backup…",
	copyButton: "Copy error description",
	details: "Details",
	remoteTitle: "Vibe Tavern did not start",
	remoteBody: "Details and recovery are on the device where Vibe Tavern is installed.",
	retryFailed: "Could not try again. Start the app again.",
	copied: "Copied",
	copyFailed: "Copy failed",
	reportCause: (cause: string, code: string): string => `Cause: ${cause} (${code})`,
	reportStageRestorePoint: "Stage: the update could not be prepared",
	reportStageBoot: "Stage: a failure while starting",
	reportUpdateRefused: "Storage update: the update was not started",
	reportUpdateNotReached: "Storage update: the update was not reached",
	reportUpdateApproved: "Storage update: the update was started",
	reportDataOpenedNo: "Data opened: No",
	reportDataOpenedYes: "Data opened: Yes",
	// SU-12/B item 4: the store's readiness — the line right after "opened".
	reportDataReadyNo: "Data ready: No",
	reportDataReadyYes: "Data ready: Yes",
	reportError: (name: string, reason: string): string => `Error (${name}): ${reason}`,
	reportRestore: (status: string, reason: string): string => `The restore at this start: ${status} — ${reason}`,
	reportRestoreStatusOnly: (status: string): string => `The restore at this start: ${status}`,
	// SU-11/P B4 (owner-approved copy): the refused staging's line in the
	// copied description, after the this-start restore line.
	reportRestoreRefused: (reason: string): string => `The restore from the backup was refused: ${reason}`,
} as const;

// ── Titles and what-happened ─────────────────────────────────────────────────

describe("RecoveryScreen titles and what-happened", () => {
	test("the approved disk_full refusal: start title, refused sentence, untouched data", () => {
		const view = renderLocal(mockScenarioRecovery(), { onRestore: () => {} });

		expect(textOf(view)).toContain(COPY.titleStart);
		expect(textOf(view)).toContain(`${COPY.whatRefused} ${COPY.cause.disk_full}.`);
		expect(textOf(view)).toContain(COPY.dataUntouched);
		expect(textOf(view)).toContain(COPY.whatToDo);
	});

	test("an approved update that then failed: update title and update-failed sentence", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ stage: "boot", storageUpdate: "approved", storeOpened: true }) }));

		expect(textOf(view)).toContain(COPY.titleUpdate);
		expect(textOf(view)).toContain(`${COPY.whatUpdateFailed} ${COPY.cause.disk_full}.`);
	});

	test("any other failure: start title and the plain stopped sentence", () => {
		const view = renderLocal(
			makeRecovery({ failure: makeFailure({ stage: "boot", storageUpdate: "not-needed", storeOpened: true, cause: "unknown" }) }),
		);

		expect(textOf(view)).toContain(COPY.titleStart);
		expect(textOf(view)).toContain(`${COPY.whatFailed} ${COPY.cause.unknown}.`);
	});
});

// ── Cause codes ──────────────────────────────────────────────────────────────

describe("RecoveryScreen cause codes", () => {
	for (const cause of ["disk_full", "access_denied", "file_locked", "database_damaged", "unknown", "restore_unresolved"] as const) {
		test(`${cause} lands in the what-happened sentence`, () => {
			const view = renderLocal(makeRecovery({ failure: makeFailure({ cause }) }));
			expect(textOf(view)).toContain(`${COPY.whatRefused} ${COPY.cause[cause]}.`);
		});
	}
});

// ── The location causes' agreed fallback sentences (DS-14 part 2) ────────────
// The DS-8 location family rode the unknown-cause sentence until wave 4
// registered the owner-agreed recovery_location_* families (the named
// screens of DataLocationRecoveryScreen.tsx). This fallback screen — which
// renders only when the named status cannot be read — now names each
// location cause by its agreed title; the missing and unwritable arms
// carry their agreed retry step, the changed arm keeps the unknown one (its
// remedies are find/return/open, actions this screen cannot offer).

describe("RecoveryScreen location causes' agreed fallback sentences (DS-14 part 2)", () => {
	test("location_missing names its agreed title and its agreed retry step", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "location_missing" }) }));
		expect(textOf(view)).toContain(`${COPY.whatRefused} ${COPY.cause.location_missing}.`);
		expect(textOf(view)).toContain(COPY.stepRetryLocationMissing);
		expect(textOf(view)).not.toContain(COPY.stepRetryUnknown);
	});

	test("location_unwritable names its agreed title and its agreed retry step", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "location_unwritable" }) }));
		expect(textOf(view)).toContain(`${COPY.whatRefused} ${COPY.cause.location_unwritable}.`);
		expect(textOf(view)).toContain(COPY.stepRetryLocationUnwritable);
		expect(textOf(view)).not.toContain(COPY.stepRetryUnknown);
	});

	test("location_changed names its agreed title; its step stays the unknown sentence (no retry remedy exists)", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "location_changed" }) }));
		expect(textOf(view)).toContain(`${COPY.whatRefused} ${COPY.cause.location_changed}.`);
		expect(textOf(view)).toContain(COPY.stepRetryUnknown);
		expect(textOf(view)).not.toContain(COPY.stepRetryLocationMissing);
	});
});

// ── Data lines, in their order of precedence (SU-12/B item 4) ────────────────
// The screen no longer reads the result FILE's lastRestore for "a restore of
// this start" — the fact arrives through the status's
// `failure.restoreAtThisStart` (null when no marker existed). The pre-existing
// tests keep their boundary — the same sentences for the same situations —
// with the fact arriving through the new field.

describe("RecoveryScreen data lines", () => {
	test("a restoreAtThisStart of THIS start recorded as applied: the applied sentence, whatever else the status says", () => {
		// The rest of the status contradicts: the result file holds an OLDER
		// applied restore, the store is open-but-not-ready with the update
		// approved — the restore of THIS start still answers first.
		const view = renderLocal(
			makeRecovery({
				lastRestore: makeLastRestore({ status: "applied", finishedAt: OLDER_THAN_BOOT }),
				failure: makeFailure({ storeOpened: true, storeReady: true, storageUpdate: "approved", restoreAtThisStart: { status: "applied", reason: null } }),
			}),
		);
		expect(textOf(view)).toContain(COPY.restoreAppliedAgain);
		expect(textOf(view)).not.toContain(COPY.dataUntouched);
		expect(textOf(view)).not.toContain(COPY.dataUpdateInterrupted);
		expect(textOf(view)).not.toContain(COPY.dataOpened);
	});

	// SU-11/P B6 still holds: the line never interpolates the server's
	// internal code (the copied report keeps the code).
	test("a restoreAtThisStart rolled-back: the not-applied line, without the code", () => {
		const view = renderLocal(
			makeRecovery({
				failure: makeFailure({ storeOpened: true, restoreAtThisStart: { status: "rolled-back", reason: "swap_failed" } }),
			}),
		);
		expect(textOf(view)).toContain(COPY.restoreNotApplied);
		expect(textOf(view)).not.toContain("swap_failed");
	});

	test("a restoreAtThisStart failed with a null reason: the same not-applied line", () => {
		const view = renderLocal(
			makeRecovery({
				failure: makeFailure({ storeOpened: true, restoreAtThisStart: { status: "failed", reason: null } }),
			}),
		);
		expect(textOf(view)).toContain(COPY.restoreNotApplied);
		expect(textOf(view)).not.toContain(COPY.cause.unknown);
	});

	test("a lastRestore of THIS start recorded as applied: the same sentence, the fact through the new field", () => {
		// The pre-existing boundary: an applied restore of this start reads the
		// applied sentence. The lastRestore fact below still stands in the
		// status (the server keeps sending it) but the sentence's driver is the
		// new field.
		const view = renderLocal(
			makeRecovery({
				lastRestore: makeLastRestore({ status: "applied" }),
				failure: makeFailure({ storeOpened: true, restoreAtThisStart: { status: "applied", reason: null } }),
			}),
		);
		expect(textOf(view)).toContain(COPY.restoreAppliedAgain);
		expect(textOf(view)).not.toContain(COPY.dataUntouched);
	});

	test("a restoreAtThisStart failed with a reason: the not-applied line, without the code", () => {
		const view = renderLocal(
			makeRecovery({
				lastRestore: makeLastRestore({ status: "failed", reason: "swap_failed" }),
				failure: makeFailure({ storeOpened: true, restoreAtThisStart: { status: "failed", reason: "swap_failed" } }),
			}),
		);
		expect(textOf(view)).toContain(COPY.restoreNotApplied);
		expect(textOf(view)).not.toContain("swap_failed");
	});

	test("a lastRestore older than bootStartedAt is ignored: the store-not-opened line wins", () => {
		const view = renderLocal(
			makeRecovery({ lastRestore: makeLastRestore({ finishedAt: OLDER_THAN_BOOT, status: "applied" }) }),
		);
		expect(textOf(view)).toContain(COPY.dataUntouched);
		expect(textOf(view)).not.toContain(COPY.restoreAppliedAgain);
	});

	test("no lastRestore with the store not opened: the data was not touched", () => {
		const view = renderLocal(mockScenarioRecovery());
		expect(textOf(view)).toContain(COPY.dataUntouched);
	});

	test("no lastRestore, store opened, update approved: the update stopped halfway", () => {
		const view = renderLocal(
			makeRecovery({ failure: makeFailure({ stage: "boot", storageUpdate: "approved", storeOpened: true }) }),
		);
		expect(textOf(view)).toContain(COPY.dataUpdateInterrupted);
	});

	// Row 3's guard: the readiness fact gates the interrupted line — a store
	// that opened AND finished (storeReady) cannot read as interrupted, even
	// with the update approved.
	test("storeReady true beats the approved update: the app opened the data", () => {
		const view = renderLocal(
			makeRecovery({ failure: makeFailure({ stage: "boot", storageUpdate: "approved", storeOpened: true, storeReady: true }) }),
		);
		expect(textOf(view)).toContain(COPY.dataOpened);
		expect(textOf(view)).not.toContain(COPY.dataUpdateInterrupted);
	});

	test("store opened but not ready, update not needed: the app opened the data", () => {
		const view = renderLocal(
			makeRecovery({
				failure: makeFailure({ stage: "boot", storageUpdate: "not-needed", storeOpened: true, storeReady: false, cause: "unknown" }),
			}),
		);
		expect(textOf(view)).toContain(COPY.dataOpened);
	});
});

// ── Retry button ─────────────────────────────────────────────────────────────

describe("RecoveryScreen retry button", () => {
	test("present when the store was not opened", () => {
		const view = renderLocal(mockScenarioRecovery());
		expect(view.getByRole("button", { name: "Retry" })).toBeTruthy();
	});

	test("absent when the store was opened", () => {
		const view = renderLocal(
			makeRecovery({ failure: makeFailure({ stage: "boot", storageUpdate: "approved", storeOpened: true }) }),
		);
		expect(view.queryByRole("button", { name: "Retry" })).toBeNull();
	});
});

// ── Step pairs ───────────────────────────────────────────────────────────────

describe("RecoveryScreen steps", () => {
	test("disk_full: free up space, then the report step", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "disk_full" }) }));
		expect(textOf(view)).toContain(COPY.stepRetryDiskFull);
		expect(textOf(view)).toContain(COPY.stepReport);
	});

	test("access_denied: grant access, then the report step", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "access_denied" }) }));
		expect(textOf(view)).toContain(COPY.stepRetryAccessDenied);
		expect(textOf(view)).toContain(COPY.stepReport);
	});

	test("file_locked: close the holding program, then the report step", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "file_locked" }) }));
		expect(textOf(view)).toContain(COPY.stepRetryFileLocked);
		expect(textOf(view)).toContain(COPY.stepReport);
	});

	test("unknown cause: press retry, then the report step", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "unknown" }) }));
		expect(textOf(view)).toContain(COPY.stepRetryUnknown);
		expect(textOf(view)).toContain(COPY.stepReport);
	});

	// RV-3: the interrupted restore's own step pair — the retry re-runs the
	// start (the hook finishes or undoes the swap), then the report step. The
	// restore button stays available beside the retry for this cause too.
	test("restore_unresolved: finish-or-undo retry, then the report step", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "restore_unresolved" }) }));
		expect(textOf(view)).toContain(COPY.stepRetryRestoreUnresolved);
		expect(textOf(view)).toContain(COPY.stepReport);
		expect(textOf(view)).not.toContain(COPY.stepRetryUnknown);
		expect(view.getByRole("button", { name: "Retry" })).toBeTruthy();
	});

	test("database_damaged: the restore is step 1, with the after-restore report step", () => {
		const view = renderLocal(makeRecovery({ failure: makeFailure({ cause: "database_damaged" }) }));
		expect(textOf(view)).toContain(COPY.stepRestore);
		expect(textOf(view)).toContain(COPY.stepReportAfterRestore);
		expect(textOf(view)).not.toContain(COPY.stepRetryDiskFull);
	});

	test("store opened (no retry): start the app again, then restore-or-report", () => {
		const view = renderLocal(
			makeRecovery({ failure: makeFailure({ stage: "boot", storageUpdate: "not-needed", storeOpened: true, cause: "unknown" }) }),
		);
		expect(textOf(view)).toContain(COPY.stepRestart);
		expect(textOf(view)).toContain(COPY.stepRestoreOrReport);
	});
});

// ── Steps over a damaged note (OF-9) ─────────────────────────────────────────
// A start refused over a damaged pending-restore marker refuses again on a
// retry — the note still stands — so the first step names what works on this
// screen: restoring the data from a backup and, while the status offers the
// choice, starting the application without restoring. Every other case keeps
// its step: a begun swap's refusal (swap_failed, the fact false) still reads
// the finish-or-undo retry, because there the retry CAN help.

describe("RecoveryScreen steps over a damaged note (OF-9)", () => {
	/** The damaged-marker refusal as the boot records it: a failed outcome of
	 *  THIS start over a marker the hook could not act on (the cause classifies
	 *  as restore_unresolved — the refusal's own sentence — which is exactly
	 *  the state that used to read "Press Retry"). */
	function damagedMarkerFailure(overrides: Partial<FailureInfo> = {}): FailureInfo {
		return makeFailure({
			restoreAtThisStart: { status: "failed", reason: "corrupt_marker" },
			reason: "the pending restore swap is unresolved (failed: corrupt_marker): the install stands between two whole states of a restore",
			cause: "restore_unresolved",
			...overrides,
		});
	}

	test("the fact true, the choice not offered: step 1 is the restore, then the after-restore report — never the retry", () => {
		const view = renderLocal(makeRecovery({ failure: damagedMarkerFailure(), refusedOverDamagedMarker: true }));

		expect(textOf(view)).toContain(COPY.stepDamagedRestore);
		expect(textOf(view)).toContain(COPY.stepReportAfterRestore);
		expect(textOf(view)).not.toContain(COPY.stepRetryRestoreUnresolved);
		expect(textOf(view)).not.toContain("without restoring");
		expect(textOf(view)).not.toContain(COPY.startAnywayButton);
	});

	test("the fact true with the choice offered: step 1 names the restore and the start without restoring", () => {
		const view = renderLocal(
			makeRecovery({
				failure: damagedMarkerFailure(),
				refusedOverDamagedMarker: true,
				startAnyway: { available: true, evidence: "a replaced folder stands in backups/" },
			}),
			{ onRestore: () => {}, onStartAnyway: () => {} },
		);

		expect(textOf(view)).toContain(COPY.stepDamagedRestoreOrStart);
		expect(textOf(view)).toContain(COPY.stepReportAfterRestore);
		expect(textOf(view)).not.toContain(COPY.stepRetryRestoreUnresolved);
		// The buttons the step names stand under it.
		expect(view.getByRole("button", { name: COPY.startAnywayButton })).toBeTruthy();
		expect(view.getByRole("button", { name: COPY.restoreButton })).toBeTruthy();
	});

	test("a begun swap's refusal over the same facts keeps the finish-or-undo retry — there the retry helps", () => {
		const view = renderLocal(
			makeRecovery({
				failure: damagedMarkerFailure({ restoreAtThisStart: { status: "failed", reason: "swap_failed" } }),
				refusedOverDamagedMarker: false,
				startAnyway: { available: true, evidence: "a replaced folder stands in backups/" },
			}),
		);

		expect(textOf(view)).toContain(COPY.stepRetryRestoreUnresolved);
		expect(textOf(view)).toContain(COPY.stepReport);
		expect(textOf(view)).not.toContain(COPY.stepDamagedRestore);
		expect(textOf(view)).not.toContain(COPY.stepDamagedRestoreOrStart);
	});
});

// ── Restore button ───────────────────────────────────────────────────────────

describe("RecoveryScreen restore button", () => {
	test("rendered only when onRestore is given", () => {
		const withRestore = renderLocal(mockScenarioRecovery(), { onRestore: () => {} });
		expect(withRestore.getByRole("button", { name: COPY.restoreButton })).toBeTruthy();
		withRestore.unmount();

		const withoutRestore = renderLocal(mockScenarioRecovery());
		expect(withoutRestore.queryByRole("button", { name: COPY.restoreButton })).toBeNull();
	});

	test("clicking it asks the parent to open the restore dialog (SU-11/C2 wiring)", () => {
		const onRestore = mock(() => {});
		const view = renderLocal(mockScenarioRecovery(), { onRestore });

		fireEvent.click(view.getByRole("button", { name: COPY.restoreButton }));

		expect(onRestore).toHaveBeenCalledTimes(1);
	});
});

// ── Start anyway button (OF-6) ───────────────────────────────────────────────

describe("RecoveryScreen start anyway button (OF-6)", () => {
	test("rendered only when the status offers the choice AND onStartAnyway is given", () => {
		const offered = makeRecovery({ startAnyway: { available: true, evidence: "a replaced folder stands in backups/" } });
		const withHandler = renderLocal(offered, { onStartAnyway: () => {} });
		expect(withHandler.getByRole("button", { name: COPY.startAnywayButton })).toBeTruthy();
		withHandler.unmount();

		// The choice's own dialog is the owner's explicit-confirmation
		// addition: without the handler prop the button cannot open anything,
		// so it does not render.
		const withoutHandler = renderLocal(offered);
		expect(withoutHandler.queryByRole("button", { name: COPY.startAnywayButton })).toBeNull();
		withoutHandler.unmount();

		// The restore button stays the way in every case (the supervisor's
		// reading, offered for her veto with the design).
		const restoreStillThere = renderLocal(offered, { onRestore: () => {} });
		expect(restoreStillThere.getByRole("button", { name: COPY.restoreButton })).toBeTruthy();
	});

	test("a status that does not offer the choice renders no button — the screen stays as it is (today's characterization)", () => {
		const view = renderLocal(mockScenarioRecovery(), { onStartAnyway: () => {}, onRestore: () => {} });
		expect(view.queryByRole("button", { name: COPY.startAnywayButton })).toBeNull();
		expect(view.getByRole("button", { name: COPY.restoreButton })).toBeTruthy();
	});

	test("clicking it asks the parent to open the explicit confirmation (the dialog owns the decision)", () => {
		const onStartAnyway = mock(() => {});
		const view = renderLocal(makeRecovery({ startAnyway: { available: true, evidence: null } }), { onStartAnyway });

		fireEvent.click(view.getByRole("button", { name: COPY.startAnywayButton }));

		expect(onStartAnyway).toHaveBeenCalledTimes(1);
	});
});

// ── Remote variant ───────────────────────────────────────────────────────────

describe("RecoveryScreen remote variant", () => {
	test("shows its two sentences and no buttons", () => {
		const view = renderRemote();
		expect(textOf(view)).toContain(COPY.remoteTitle);
		expect(textOf(view)).toContain(COPY.remoteBody);
		expect(textOf(view)).not.toContain(COPY.titleStart);
		expect(view.container.querySelectorAll("button")).toHaveLength(0);
	});
});

// ── Details disclosure ───────────────────────────────────────────────────────

describe("RecoveryScreen details disclosure", () => {
	test("starts collapsed, reveals the technical reason, and toggles aria-expanded", async () => {
		const view = renderLocal(mockScenarioRecovery());
		const toggle = view.getByRole("button", { name: COPY.details }) as HTMLButtonElement;

		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(textOf(view)).not.toContain(TECH_REASON);

		fireEvent.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(textOf(view)).toContain(TECH_REASON);
		expect(textOf(view)).toContain("StartupRefusedError");

		fireEvent.click(toggle);
		// The state flips synchronously; the body's exit animation (the shared
		// AnimatedDisclosure, 0.25s) removes the text — wait for it, no sleeps.
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		await waitFor(() => expect(textOf(view)).not.toContain(TECH_REASON));
	});
});

// ── Copied error report ──────────────────────────────────────────────────────

describe("RecoveryScreen copied error report", () => {
	test("writes the plain-text report — version, title, cause, stage, update state, data opened, error — and shows Copied", async () => {
		const view = renderLocal(mockScenarioRecovery());

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain("Vibe Tavern 1.2.3 — Vibe Tavern could not start");
		expect(report).toContain(COPY.reportCause(COPY.cause.disk_full, "disk_full"));
		expect(report).toContain(COPY.reportStageRestorePoint);
		expect(report).toContain(COPY.reportUpdateRefused);
		expect(report).toContain(COPY.reportDataOpenedNo);
		expect(report).toContain(COPY.reportError("StartupRefusedError", TECH_REASON));
		expect(report).not.toContain("The restore at this start");

		await waitFor(() => expect(textOf(view)).toContain(COPY.copied));
	});

	test("names the boot stage and the approved update in the report", async () => {
		const view = renderLocal(
			makeRecovery({ failure: makeFailure({ stage: "boot", storageUpdate: "approved", storeOpened: true }) }),
		);

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain(COPY.reportStageBoot);
		expect(report).toContain(COPY.reportUpdateApproved);
		expect(report).toContain(COPY.reportDataOpenedYes);
	});

	test("includes this start's restore outcome in the report", async () => {
		const view = renderLocal(
			makeRecovery({
				lastRestore: makeLastRestore({ status: "failed", reason: "swap_failed" }),
				failure: makeFailure({ storeOpened: true, restoreAtThisStart: { status: "failed", reason: "swap_failed" } }),
			}),
		);

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain(COPY.reportRestore("failed", "swap_failed"));
	});

	// SU-12/B item 4: the store's readiness is the line right after the
	// "opened" line — the developer's document names both states apart.
	test("the report carries the store's readiness line right after the opened line", async () => {
		const view = renderLocal(
			makeRecovery({ failure: makeFailure({ storeOpened: true, storeReady: false }) }),
		);

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		const openedLine = report.indexOf(COPY.reportDataOpenedYes);
		const readyLine = report.indexOf(COPY.reportDataReadyNo);
		expect(openedLine).toBeGreaterThanOrEqual(0);
		expect(readyLine).toBeGreaterThan(openedLine);
	});

	test("a ready store names Yes in the readiness line", async () => {
		const view = renderLocal(
			makeRecovery({ failure: makeFailure({ storeOpened: true, storeReady: true }) }),
		);

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain(COPY.reportDataReadyYes);
	});

	// SU-12/B item 4: the restore line takes its status and reason from
	// `failure.restoreAtThisStart` — not from the result file's lastRestore.
	test("a restoreAtThisStart of rolled-back with a reason names both in the restore line", async () => {
		const view = renderLocal(
			makeRecovery({
				failure: makeFailure({ storeOpened: true, restoreAtThisStart: { status: "rolled-back", reason: "swap_failed" } }),
			}),
		);

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain(COPY.reportRestore("rolled-back", "swap_failed"));
	});

	// ── SU-11/P B4: the refused staging's line in the copied description ──

	test("a refused staging's facts land in the report: code/cause, message, and the detail carrying the real WHY", async () => {
		const view = renderLocal(mockScenarioRecovery(), {
			stageRefusal: {
				code: "staging_failed",
				cause: "disk_full",
				message: "The restore could not be prepared.",
				detail: "ENOSPC: no space left on device, write 'C:\\vt\\data'",
			},
		});

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain(
			COPY.reportRestoreRefused("staging_failed/disk_full (The restore could not be prepared. — ENOSPC: no space left on device, write 'C:\\vt\\data')"),
		);
	});

	test("without a cause the reason is the bare code; without a detail the parens hold the message alone", async () => {
		const view = renderLocal(mockScenarioRecovery(), {
			stageRefusal: { code: "corrupt_archive", cause: null, message: "crc mismatch in db/vibe-tavern.db", detail: null },
		});

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		// The refused LINE as a whole: the bare code (no "/cause" join) and the
		// message alone (no " — detail") — the fixture's own "db/vibe-tavern.db"
		// slash must not muddy a report-wide scan.
		const refusedLine = report.split("\n").find((line) => line.includes("corrupt_archive ("));
		expect(refusedLine).toBe(COPY.reportRestoreRefused("corrupt_archive (crc mismatch in db/vibe-tavern.db)"));
	});

	test("the refused line fills `unknown` for facts the server did not send", async () => {
		const view = renderLocal(mockScenarioRecovery(), {
			stageRefusal: { code: null, cause: null, message: null, detail: null },
		});

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain(COPY.reportRestoreRefused("unknown (unknown)"));
	});

	test("no refused staging — the report carries no refused line", async () => {
		const view = renderLocal(mockScenarioRecovery());

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).not.toContain("refused");
	});

	test("a cleared refusal (a staging succeeded) — the report carries no refused line", async () => {
		const view = renderLocal(mockScenarioRecovery(), { stageRefusal: null });

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).not.toContain("refused");
	});

	test("the refused line stands AFTER the this-start restore line", async () => {
		const view = renderLocal(
			makeRecovery({
				lastRestore: makeLastRestore({ status: "failed", reason: "swap_failed" }),
				failure: makeFailure({ storeOpened: true, restoreAtThisStart: { status: "failed", reason: "swap_failed" } }),
			}),
			{
				stageRefusal: {
					code: "staging_in_progress",
					cause: null,
					message: "staging is already in progress",
					detail: null,
				},
			},
		);

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		const restoreLine = report.indexOf(COPY.reportRestore("failed", "swap_failed"));
		const refusedLine = report.indexOf(COPY.reportRestoreRefused("staging_in_progress (staging is already in progress)"));
		expect(restoreLine).toBeGreaterThanOrEqual(0);
		expect(refusedLine).toBeGreaterThan(restoreLine);
	});

	test("an outcome of an EARLIER start stands under no restore label in the report", async () => {
		const view = renderLocal(
			makeRecovery({ lastRestore: makeLastRestore({ status: "applied", finishedAt: OLDER_THAN_BOOT }) }),
		);

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).not.toContain("The restore at this start");
	});

	test("an applied restore (reason null) renders the status alone — no literal null", async () => {
		const view = renderLocal(
			makeRecovery({
				lastRestore: makeLastRestore({ status: "applied", reason: null }),
				failure: makeFailure({ storeOpened: true, restoreAtThisStart: { status: "applied", reason: null } }),
			}),
		);

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain(COPY.reportRestoreStatusOnly("applied"));
		expect(report).not.toContain("null");
	});

	test("falls back to the unknown word when the server reports no version", async () => {
		const view = renderLocal(makeRecovery({ appVersion: null }));

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(copyText).toHaveBeenCalledTimes(1));
		const report = copyText.mock.calls[0][0] as string;
		expect(report).toContain("Vibe Tavern Unknown —");
	});

	test("shows the failure line when the copy is rejected", async () => {
		copyText.mockImplementation(async () => ({ ok: false, error: "rejected" }));
		const view = renderLocal(mockScenarioRecovery());

		fireEvent.click(view.getByRole("button", { name: COPY.copyButton }));

		await waitFor(() => expect(textOf(view)).toContain(COPY.copyFailed));
		expect(textOf(view)).not.toContain(COPY.copied);
	});
});

// ── Scroll and layout contract (supervisor audit 2026-12-07) ────────────────
// A DOM test cannot measure layout, so the contract is pinned by the rendered
// class names. The app's document never scrolls — styles.css sets
// `html, body { height: 100%; overflow: hidden }` — so the screen's root
// must be the scroll box itself: EXACTLY the viewport tall (`h-screen`,
// the box every full screen of this app lives in) with `overflow-y-auto`
// (the deviation from the sibling's `overflow-hidden`), the column centered
// through auto margins that collapse to zero on overflow, and no
// overflow-hidden / justify-center left to clip or trap the column.
// `min-h-screen` is a measured NO: a floor only makes the root grow with its
// content, so it never overflows itself and never scrolls.

describe("RecoveryScreen scroll and layout contract", () => {
	test("the local screen: h-screen scroll-box root, auto-margin column, no clipping classes", () => {
		const view = renderLocal(mockScenarioRecovery());

		const root = view.container.firstElementChild as HTMLElement;
		expect(root.className.split(" ")).toContain("h-screen");
		expect(root.className).toContain("overflow-y-auto");
		expect(root.className.split(" ")).not.toContain("overflow-hidden");
		expect(root.className.split(" ")).not.toContain("min-h-screen");

		const main = root.firstElementChild as HTMLElement;
		expect(main.className).not.toContain("justify-center");
		expect(main.className).not.toContain("overflow-hidden");

		const column = main.firstElementChild as HTMLElement;
		expect(column.className).toContain("my-auto");
	});

	test("the remote variant obeys the same scroll contract", () => {
		const view = renderRemote();

		const root = view.container.firstElementChild as HTMLElement;
		expect(root.className.split(" ")).toContain("h-screen");
		expect(root.className).toContain("overflow-y-auto");
		expect(root.className.split(" ")).not.toContain("overflow-hidden");
		expect(root.className.split(" ")).not.toContain("min-h-screen");

		const main = root.firstElementChild as HTMLElement;
		expect(main.className).not.toContain("justify-center");

		const column = main.firstElementChild as HTMLElement;
		expect(column.className).toContain("my-auto");
	});

	test("the two steps are a left-aligned block: numbers outside, wrapped lines aligned with the text, centered as a block", () => {
		const view = renderLocal(mockScenarioRecovery());

		const list = view.container.querySelector("ol") as HTMLOListElement;
		expect(list.className).toContain("text-left");
		expect(list.className).toContain("pl-10");
		expect(list.className).toContain("mx-auto");
		expect(list.className).toContain("w-fit");
		expect(list.className).not.toContain("list-inside");
	});
});

// ── Retry flow ───────────────────────────────────────────────────────────────

describe("RecoveryScreen retry flow", () => {
	test("disables while the retry is in flight and shows the failure line on refused", async () => {
		let release!: (accepted: boolean) => void;
		const inFlight = new Promise<boolean>((resolve) => {
			release = resolve;
		});
		const onRetry = mock(() => inFlight);
		const view = renderLocal(mockScenarioRecovery(), { onRetry });

		const retryButton = view.getByRole("button", { name: "Retry" }) as HTMLButtonElement;
		expect(retryButton.disabled).toBe(false);

		fireEvent.click(retryButton);
		expect(onRetry).toHaveBeenCalledTimes(1);
		expect(retryButton.disabled).toBe(true);
		expect(textOf(view)).not.toContain(COPY.retryFailed);

		await act(async () => {
			release(false);
			await inFlight;
		});

		expect(textOf(view)).toContain(COPY.retryFailed);
		expect(retryButton.disabled).toBe(false);
	});

	test("a rejected onRetry clears the in-flight state and shows the failure line", async () => {
		let reject!: (error: Error) => void;
		const rejecting = new Promise<boolean>((_resolve, fail) => {
			reject = fail;
		});
		const onRetry = mock(() => rejecting);
		const view = renderLocal(mockScenarioRecovery(), { onRetry });

		const retryButton = view.getByRole("button", { name: "Retry" }) as HTMLButtonElement;
		fireEvent.click(retryButton);
		expect(retryButton.disabled).toBe(true);

		await act(async () => {
			reject(new Error("the retry request exploded"));
			await rejecting.catch(() => undefined);
		});

		expect(textOf(view)).toContain(COPY.retryFailed);
		expect(retryButton.disabled).toBe(false);
	});
});
