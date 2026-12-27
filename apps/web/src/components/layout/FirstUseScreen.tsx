/**
 * The first-use screen (DS-14 part 1 — the choice the machine never makes,
 * boot-resolution.ts's first-use-choice served as the recovery status's
 * `first_use` state): an existing Vibe Tavern library stands on this
 * computer and this launch needs an explicit choice — bring the data here
 * beside the program, open it where it is, or start a separate empty
 * library. The screen arrives instead of the generic recovery screen when
 * the data-directory recovery status names this state (use-vibe-tavern-app
 * asks the pre-store surface beside the old recovery status).
 *
 * fork #1 of RecoveryScreen.tsx (components/layout/RecoveryScreen.tsx):
 * the same full-screen scroll law (`h-screen overflow-y-auto`, the column
 * centered through AUTO MARGINS on itself — the sibling's measured
 * deviation, never "simplified" back), the <Logo>, the title class and the
 * api-save-btn primary. The option rows (bold title + hint per the mockup's
 * §5 frame — plans/DATA_DIRECTORY_SWITCH_mockups/data-location.html, the
 * owner's agreed screens of 2026-12-25) and the Continue button are this
 * screen's additions; the paragraphs keep the sibling's classes.
 *
 * Correspondence map against the sibling: root/main/column classes
 * verbatim; Logo verbatim; build-section-title/sub for the paragraphs; the
 * sibling's steps list becomes the option rows; the retry button becomes
 * Continue (same chrome, disabled while the choice is in flight). Named
 * deviations: the option rows are real radios (role="radio" in a
 * role="radiogroup" — the mockup's <label> rows are a sketch; the screen
 * needs a real single-select group), left-aligned inside the centered
 * column exactly like the sibling's steps list.
 *
 * The component draws only: it fetches nothing and decides nothing about
 * the server — the status arrives through props and the choice through the
 * onChoose callback (accepted + restartRequired → this screen reloads, the
 * contract's "hands control to a fresh boot" and the recovery retry's own
 * law; refused → the refusal's line under the options — the copy's room ask
 * renders first_use_not_enough_space with its requiredBytes, every other
 * mapped code renders the inspection vocabulary's agreed sentence).
 */

import { useState } from "react";
import {
	type DataDirectoryRecoveryAction,
	type DataDirectoryRefusal,
} from "@vibe-tavern/api-contracts";
import { type DataDirectoryRecoveryActionOutcome, type FirstUseRecoveryStatus } from "../../api/data-directory-recovery-api.js";
import { useT, type TFunc } from "../../i18n/context.js";
import { formatBytes } from "../../lib/format-bytes.js";
import { cn } from "../../lib/cn.js";
import { Logo } from "../shared/Logo.js";
import { INSPECTION_REFUSAL_KEYS, refusalSentenceParams } from "../settings/backup-restore/data-folder-open-preview.js";

export type FirstUseScreenProps = {
	readonly status: FirstUseRecoveryStatus;
	/** Runs the chosen action through the pre-store recovery surface (the
	 *  client seam's discriminated outcome — never a thrown error). */
	readonly onChoose: (action: DataDirectoryRecoveryAction) => Promise<DataDirectoryRecoveryActionOutcome>;
};

/** The three actions the first-use state's tuple offers — the option rows'
 *  own union (the full recovery action vocabulary narrows to these). */
type FirstUseChoiceAction = Extract<DataDirectoryRecoveryAction, "copy_here" | "connect_in_place" | "start_fresh">;

/** The option rows' sentence keys per action — static literals, never a
 *  dynamic key (i18n extraction). The render order is the status's own
 *  actions tuple (the offer contract): the rows map over it, never over a
 *  second hand-kept list. */
const FIRST_USE_OPTION_KEYS = {
	copy_here: { title: "first_use_copy_title", hint: "first_use_copy_hint" },
	connect_in_place: { title: "first_use_connect_title", hint: "first_use_connect_hint" },
	start_fresh: { title: "first_use_fresh_title", hint: "first_use_fresh_hint" },
} as const satisfies Record<FirstUseChoiceAction, { readonly title: Parameters<TFunc>[0]; readonly hint: Parameters<TFunc>[0] }>;

/**
 * The option's hint sentence. The copy option's hint carries the {size}
 * fact — a room probe that has not answered (`requiredBytes` null, the
 * schema's own "not yet probed" arm) renders NO hint line and the title
 * stays: a sentence this build cannot fill is never half-filled. The other
 * two hints carry no facts and always render.
 */
function optionHint(action: FirstUseChoiceAction, requiredBytes: number | null, t: TFunc): string | null {
	if (action === "copy_here") {
		return requiredBytes === null ? null : t("first_use_copy_hint", { size: formatBytes(requiredBytes) });
	}
	return t(FIRST_USE_OPTION_KEYS[action].hint);
}

/**
 * The refused action's line. The copy's room ask has its own agreed
 * sentence (first_use_not_enough_space, the refusal's requiredBytes); every
 * other mapped code renders the inspection vocabulary's agreed sentence —
 * the ONE mapping (data-folder-open-preview.ts's INSPECTION_REFUSAL_KEYS),
 * never a second copy. The station-marked codes without a sentence
 * (unmappable_path, newer_stamp_unreadable — the copy's own edges) ride the
 * move flow's fallback line, the same precedent; their sentences are the
 * supervisor's station to own.
 */
function refusalSentence(refusal: DataDirectoryRefusal, t: TFunc): string {
	if (refusal.code === "insufficient_space") {
		return t("first_use_not_enough_space", { size: formatBytes(refusal.requiredBytes) });
	}
	return t(INSPECTION_REFUSAL_KEYS[refusal.code] ?? "settings_data_open_refused_unwritable", refusalSentenceParams(refusal));
}

export function FirstUseScreen({ status, onChoose }: FirstUseScreenProps) {
	const { t, locale } = useT();
	// The first row starts selected (the mockup's `opt sel` on the copy
	// option — the tuple's head).
	const [selected, setSelected] = useState<DataDirectoryRecoveryAction>(status.actions[0]);
	const [inFlight, setInFlight] = useState(false);
	const [refusal, setRefusal] = useState<DataDirectoryRefusal | null>(null);

	const handleContinue = (): void => {
		setRefusal(null);
		setInFlight(true);
		void onChoose(selected).then((outcome) => {
			if (outcome.kind === "accepted" && outcome.restartRequired) {
				// The contract's restartRequired: the action handed control to a
				// fresh boot — the reload is the recovery retry's own law (the
				// answer went out before the hand-over; the reload carries the
				// user into the app or back into this screen).
				window.location.reload();
				return;
			}
			setInFlight(false);
			if (outcome.kind === "refused") setRefusal(outcome.refusal);
			// no_selection (find_folder's quiet answer, unreachable for the
			// first-use choices) and failed (no answer this build could trust)
			// leave nothing to draw: nothing happened, the screen stands as it
			// was and the button re-arms.
		});
	};

	return (
		<div className="flex h-screen overflow-y-auto bg-bg text-t1 font-ui">
			<main className="flex min-w-0 flex-1 flex-col items-center">
				<div className="my-auto" style={{ display: "grid", gap: 12, maxWidth: 420, padding: 24, textAlign: "center" }}>
					<Logo className="h-[80px] w-[80px] mx-auto" />
					<div className="build-section-title">{t("first_use_title")}</div>
					<div className="build-section-sub">{status.legacyDataDir}</div>
					{status.library !== null && status.library.lastActivityAt !== null && (
						<div className="build-section-sub">
							{
								// The date is the interface language's own spelling —
								// the locale chooses the format, never a hand-written
								// one (the open-preview's own precedent).
								t("first_use_last_opened", { date: new Date(status.library.lastActivityAt).toLocaleString(locale) })
							}
						</div>
					)}
					<div className="build-section-sub">{t("first_use_question")}</div>
					<div role="radiogroup" aria-label={t("first_use_question")} className="flex w-full flex-col gap-2 text-left">
						{status.actions.map((action) => {
							const hint = optionHint(action, status.requiredBytes, t);
							const isSelected = selected === action;
							return (
								// The selection canon's own shape (master-list-row.tsx:92):
								// the 3px accent left border, the dim accent ground and
								// the accent title — the mockup's `.opt.sel` verbatim.
								<button
									key={action}
									type="button"
									role="radio"
									aria-checked={isSelected}
									onClick={() => setSelected(action)}
									className={cn(
										"w-full cursor-pointer rounded-lg border border-border border-l-[3px] px-3.5 py-3 text-left transition-colors",
										isSelected ? "border-l-accent bg-accent-dim" : "border-l-border bg-s2",
									)}
								>
									<span className={cn("block text-[calc(var(--ui-fs)-1px)] font-medium", isSelected ? "text-accent-t" : "text-t1")}>
										{t(FIRST_USE_OPTION_KEYS[action].title)}
									</span>
									{hint !== null && <span className="mt-1 block text-[calc(var(--ui-fs)-2px)] text-t2">{hint}</span>}
								</button>
							);
						})}
					</div>
					{refusal !== null && (
						<div className="font-ui text-[calc(var(--ui-fs)-1px)] text-danger">{refusalSentence(refusal, t)}</div>
					)}
					<div className="flex flex-wrap items-center justify-center gap-3">
						<button className="api-save-btn" onClick={handleContinue} disabled={inFlight}>
							{t("first_use_continue")}
						</button>
					</div>
				</div>
			</main>
		</div>
	);
}
