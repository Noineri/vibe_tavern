/**
 * The named location states' screen (DS-14 part 2 — the recovery states):
 * the five arms the refused boot serves beside the old recovery status —
 * location_missing / location_changed / location_unwritable (DS-8's typed
 * refusals and the startup pass's classified causes) and settings_damaged /
 * settings_newer (the rejected record). Each arm draws its own title, its
 * what-sentence with exactly the facts the arm carries (the schema's own
 * per-arm doc), the agreed steps in the contract's order and the action
 * row: the arm's own tuple IS the offer contract — the buttons render in
 * the tuple's order, the head primary (the mockup's §6 rec-btns:
 * the retry button primary, the rest outline).
 *
 * fork #2 of RecoveryScreen.tsx (components/layout/RecoveryScreen.tsx):
 * the same full-screen scroll law (`h-screen overflow-y-auto`, the column
 * centered through AUTO MARGINS on itself — the sibling's measured
 * deviation, never "simplified" back), the <Logo>, the title class, the
 * what-sentence's paragraph class, the LEFT-ALIGNED numbered steps list and
 * the sibling's two button chromes (the api-save-btn primary, the outline
 * border button). Named deviations: the action row renders the status's
 * tuple instead of the sibling's fixed retry/restore pair; the two two-step
 * actions open their confirm dialogs from THIS screen (the calm
 * DestructiveConfirmModal tone — nothing is deleted, the danger canon would
 * lie; the sibling hosts its dialogs in app.tsx, this screen owns no
 * external state); a refused action renders the shared refusal sentence as
 * a danger line (the FirstUseScreen's precedent); the mockup's two
 * what-paragraphs are the one agreed sentence's halves — the key renders
 * whole, the screen never splits an agreed sentence by hand.
 *
 * The component draws only: it fetches nothing and decides nothing — the
 * status arrives through props and every action runs through the onAction
 * callback (the client seam's discriminated outcome — never a thrown
 * error). accepted → the page reloads: `retry` re-runs the boot in this
 * process and every written action hands control to a fresh boot (the
 * contract carries both as accepted — the reload is the recovery app's own
 * retry law, the answer went out before the hand-over, the reload carries
 * the user into the app or back into this screen at the next state);
 * no_selection (find_folder's cancelled chooser) → quiet, nothing happened;
 * refused → the mapped sentence (the ONE vocabulary mapping, the shared
 * dataRefusalSentence helper; a code with no sentence of its own renders no
 * line at all — DS-13.5: the wire-only and unknown codes never ride another
 * code's sentence); failed → likewise nothing to draw, the row re-arms.
 *
 * The return step's {path} is the record's previous working location —
 * null when the record keeps none. A sentence this build cannot fill is
 * never half-filled (the FirstUseScreen's copy-hint law), so the step line
 * holds back whole; the button itself stays — the tuple is the render
 * contract, and a press over nothing to return to answers the mapped
 * refusal line honestly.
 */

import { useState } from "react";
import {
	type DataDirectoryRecoveryAction,
	type DataDirectoryRecoveryActionRequest,
	type DataDirectoryRefusal,
} from "@vibe-tavern/api-contracts";
import {
	type DataDirectoryRecoveryActionOutcome,
	type LocationRecoveryStatus,
} from "../../api/data-directory-recovery-api.js";
import { useT, type TFunc } from "../../i18n/context.js";
import { Logo } from "../shared/Logo.js";
import { DestructiveConfirmModal } from "../shared/destructive-confirm-modal.js";
import { dataRefusalSentence } from "../settings/backup-restore/data-folder-open-preview.js";

export type DataLocationRecoveryScreenProps = {
	readonly status: LocationRecoveryStatus;
	/** Runs one recovery action through the pre-store recovery surface (the
	 *  client seam's discriminated outcome — never a thrown error). The
	 *  two-step actions send confirm: true only from their dialog. */
	readonly onAction: (request: DataDirectoryRecoveryActionRequest) => Promise<DataDirectoryRecoveryActionOutcome>;
};

/** The location/settings arms' own actions — the vocabulary narrows to the
 *  five the tuples carry (the first-use choices have their own screen). */
type LocationAction = Extract<
	DataDirectoryRecoveryAction,
	"retry" | "find_folder" | "return_previous" | "start_over" | "open_this_folder"
>;

/** The buttons' sentence keys — static literals, never a dynamic key (i18n
 *  extraction). `retry` reuses the app's existing key (the corrections'
 *  reuse rule); the rest are the agreed recovery_* actions of ui-texts.json. */
const ACTION_KEYS = {
	retry: "retry",
	find_folder: "recovery_find_folder",
	return_previous: "recovery_return_previous",
	start_over: "recovery_start_over",
	open_this_folder: "recovery_open_this_folder",
} as const satisfies Record<LocationAction, Parameters<TFunc>[0]>;

/** The sibling's outline button chrome (RecoveryScreen's Start-anyway /
 *  Restore buttons verbatim) — the action row's non-primary buttons. */
const OUTLINE_BTN_CLS =
	"h-11 cursor-pointer rounded-md border border-border bg-transparent px-4 font-ui text-[calc(var(--ui-fs)-1px)] text-t3 transition-colors duration-150 hover:text-t1";

/** The arms' title and what-sentence keys — static literals per arm. */
const STATE_KEYS = {
	location_missing: { title: "recovery_location_missing_title", what: "recovery_location_missing_what" },
	location_changed: { title: "recovery_location_changed_title", what: "recovery_location_changed_what" },
	location_unwritable: { title: "recovery_location_unwritable_title", what: "recovery_location_unwritable_what" },
	settings_damaged: { title: "recovery_settings_damaged_title", what: "recovery_settings_damaged_what" },
	settings_newer: { title: "recovery_settings_newer_title", what: "recovery_settings_newer_what" },
} as const satisfies Record<
	LocationRecoveryStatus["state"],
	{ readonly title: Parameters<TFunc>[0]; readonly what: Parameters<TFunc>[0] }
>;

/**
 * The what-sentence's {path}: the data dir for the location arms, the
 * settings file for the damaged arm; the newer arm's sentence carries no
 * placeholder (the schema's own doc — the sentence names no version) and
 * takes no facts.
 */
function whatParams(status: LocationRecoveryStatus): Record<string, string> | undefined {
	if (status.state === "settings_damaged") return { path: status.settingsFile };
	if (status.state === "settings_newer") return undefined;
	return { path: status.dataDir };
}

/** One step sentence: the key and the facts its placeholders need. */
type StepSentence = { readonly key: Parameters<TFunc>[0]; readonly params?: Record<string, string> };

/** The arms' step keys in the contract's order — static literals (i18n
 *  extraction); the list renders in exactly this order (the mockup's ol). */
const STEP_KEYS: Record<LocationRecoveryStatus["state"], readonly Parameters<TFunc>[0][]> = {
	location_missing: [
		"recovery_location_missing_step_retry",
		"recovery_location_missing_step_find",
		"recovery_location_missing_step_return",
		"recovery_location_missing_step_start_over",
	],
	location_changed: [
		"recovery_location_changed_step_find",
		"recovery_location_changed_step_return",
		"recovery_location_changed_step_open",
	],
	location_unwritable: ["recovery_location_unwritable_step_retry", "recovery_location_unwritable_step_find"],
	settings_damaged: ["recovery_settings_damaged_step_find"],
	settings_newer: ["recovery_settings_newer_step"],
};

/** The two return steps carry {path} — the record's previous working
 *  location. The record keeping none means the sentence cannot fill, and
 *  the line holds back whole (never half-filled). */
const RETURN_STEP_KEYS: readonly string[] = [
	"recovery_location_missing_step_return",
	"recovery_location_changed_step_return",
];

/** The arm's step sentences, fillable ones only, in the contract's order. */
function stateSteps(status: LocationRecoveryStatus): readonly StepSentence[] {
	const previous =
		status.state === "settings_damaged" || status.state === "settings_newer" ? null : (status.previousLocation ?? null);
	const steps: StepSentence[] = [];
	for (const key of STEP_KEYS[status.state]) {
		if (RETURN_STEP_KEYS.includes(key)) {
			if (previous === null) continue;
			steps.push({ key, params: { path: previous } });
			continue;
		}
		steps.push({ key });
	}
	return steps;
}

export function DataLocationRecoveryScreen({ status, onAction }: DataLocationRecoveryScreenProps) {
	const { t } = useT();
	// The action in flight — the row's buttons all hold while it waits
	// (find_folder's request waits on the host's own picker; a second press
	// meanwhile would be a second operation racing the first).
	const [inFlight, setInFlight] = useState<LocationAction | null>(null);
	// The two-step dialog now open (start_over / open_this_folder), null
	// when none; the dialog's confirm sends the second step (confirm: true).
	const [confirming, setConfirming] = useState<"start_over" | "open_this_folder" | null>(null);
	// The last refused action's line — under the steps, above the buttons.
	const [refusal, setRefusal] = useState<DataDirectoryRefusal | null>(null);
	// The refusal line's sentence — null for a code with no sentence of its
	// own (DS-13.5): the wire-only and unknown codes draw no line at all, a
	// code never rides another code's sentence.
	const refusalLine = refusal === null ? null : dataRefusalSentence(refusal, t);

	const runAction = (action: LocationAction, confirm: boolean): void => {
		setRefusal(null);
		setInFlight(action);
		void onAction({ action, confirm }).then((outcome) => {
			if (outcome.kind === "accepted") {
				// retry's rerun and every written action hand control to a fresh
				// boot — the reload is the recovery app's own retry law (the
				// answer went out before the hand-over; the reload carries the
				// user into the app or back into this screen at the next state).
				window.location.reload();
				return;
			}
			setInFlight(null);
			setConfirming(null);
			// no_selection (find_folder's cancelled chooser) leaves nothing to
			// draw — nothing happened; failed (no answer this build could
			// trust) likewise; refused names its cause.
			if (outcome.kind === "refused") setRefusal(outcome.refusal);
		});
	};

	const press = (action: LocationAction): void => {
		// The contract's two-step actions open their dialog instead of
		// sending — the confirmation is the first step, the dialog's confirm
		// sends the request with confirm: true.
		if (action === "start_over" || action === "open_this_folder") {
			setConfirming(action);
			return;
		}
		runAction(action, false);
	};

	return (
		<div className="flex h-screen overflow-y-auto bg-bg text-t1 font-ui">
			<main className="flex min-w-0 flex-1 flex-col items-center">
				<div className="my-auto" style={{ display: "grid", gap: 12, maxWidth: 420, padding: 24, textAlign: "center" }}>
					<Logo className="h-[80px] w-[80px] mx-auto" />
					<div className="build-section-title">{t(STATE_KEYS[status.state].title)}</div>
					<div className="build-section-sub">{t(STATE_KEYS[status.state].what, whatParams(status))}</div>
					<div className="build-section-sub">{t("recovery_what_to_do")}</div>
					<ol className="mx-auto my-0 w-fit list-decimal pl-10 pr-0 text-left text-[calc(var(--ui-fs)-1px)] leading-[1.55] text-t2">
						{stateSteps(status).map((step) => (
							<li key={step.key}>{t(step.key, step.params)}</li>
						))}
					</ol>
					{refusalLine !== null && (
						<div className="font-ui text-[calc(var(--ui-fs)-1px)] text-danger">{refusalLine}</div>
					)}
					<div className="flex flex-wrap items-center justify-center gap-3">
						{status.actions.map((action, index) => (
							<button
								key={action}
								type="button"
								className={index === 0 ? "api-save-btn" : OUTLINE_BTN_CLS}
								disabled={inFlight !== null}
								onClick={() => press(action)}
							>
								{t(ACTION_KEYS[action])}
							</button>
						))}
					</div>
				</div>
			</main>
			{confirming === "start_over" && status.state === "location_missing" && (
				// The corrections' item 5 behind its confirmation: the new library
				// lands at the channel default, the gone folder stays as the
				// previous working location so it can be opened again later. The
				// keeps bullet's {path} is the arm's own data dir — the folder the
				// data stays in (the mockup's §6 dialog).
				<DestructiveConfirmModal
					tone="calm"
					title={t("recovery_start_over_confirm_title")}
					body={
						<>
							<p>{t("recovery_start_over_confirm_default", { path: status.defaultLocation })}</p>
							<p>{t("recovery_start_over_confirm_keeps", { path: status.dataDir })}</p>
						</>
					}
					confirmLabel={t("recovery_start_over")}
					confirmDisabled={inFlight !== null}
					onConfirm={() => runAction("start_over", true)}
					onCancel={() => setConfirming(null)}
				/>
			)}
			{confirming === "open_this_folder" && status.state === "location_changed" && (
				// The changed folder's adoption behind its confirmation: the data
				// that was here before stays in its folder and can be returned to.
				<DestructiveConfirmModal
					tone="calm"
					title={t("recovery_open_this_confirm_title")}
					body={<p>{t("recovery_open_this_confirm_body")}</p>}
					confirmLabel={t("recovery_open_this_folder")}
					confirmDisabled={inFlight !== null}
					onConfirm={() => runAction("open_this_folder", true)}
					onCancel={() => setConfirming(null)}
				/>
			)}
		</div>
	);
}
