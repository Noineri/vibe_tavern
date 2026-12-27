/**
 * The recovery screen (SU-11/C1 — owner-approved copy of 2026-12-07): drawn
 * from the recovery status the server reports while the app cannot start.
 * The user here is not technical and has just seen the app refuse to start,
 * afraid the characters and chats are gone — the screen's first job is to
 * calm that fear truthfully ("your data was not touched"), the second to say
 * what to do, cheapest safe step first.
 *
 * fork #1 of the session-revoked screen (app.tsx): the same full-screen
 * centered column, the <Logo>, the title and description classes, and the
 * api-save-btn retry button. Several paragraphs and up to two buttons
 * replace the sibling's one paragraph and one button; the steps list, the
 * copy action and the details disclosure are this screen's additions.
 * forks: 2 — FirstUseScreen.tsx (DS-14's first-use choice, the same
 * column and Logo with option rows per the mockup),
 * DataLocationRecoveryScreen.tsx (DS-14 part 2's named location states,
 * the same column and steps list with the tuple's action row).
 *
 * Named deviation from the sibling's root: the sibling is `h-screen
 * overflow-hidden` with `justify-center` on the flex parent — a centered
 * flex column taller than the viewport clips at BOTH ends and nothing can
 * scroll (supervisor-measured 2026-12-07: with the details open the title
 * and the data line vanished). The deviation is exactly two classes plus the
 * centering: the root keeps the sibling's `h-screen` box but carries
 * `overflow-y-auto` instead of `overflow-hidden`, and the column centers
 * through AUTO MARGINS on itself (`my-auto`) instead of `justify-center` on
 * the parent — when the column is taller than the root, the margins collapse
 * to zero and the ROOT scrolls (it is the scroll box: this app's document
 * never scrolls — styles.css sets `html, body { height: 100%; overflow:
 * hidden }` — and `min-h-screen` would only be a floor, making the root grow
 * with its content so it never overflows itself; measured live, do not
 * "simplify" it back). Centered while it fits, fully reachable by scrolling
 * when it does not. The remote variant obeys the same law. The two-step list
 * is a LEFT-ALIGNED block inside the centered column (numbers outside,
 * wrapped lines aligned with the text — the approved layout), while the
 * paragraphs keep the sibling's centered text.
 *
 * The component draws only: it fetches nothing and decides nothing about
 * the server — the status arrives through props and the retry decision
 * through the onRetry callback (accepted → this screen reloads, the server
 * has already put its loading page back; refused → the line under the
 * steps). The restore dialog (SU-11/C2) is hosted by app.tsx beside this
 * screen — the button renders only when onRestore is given, and app.tsx
 * passes it (the dialog draws nothing while closed; SU-12/B item 4 moved
 * the data line and the copied report onto the status's true facts:
 * `restoreAtThisStart` / `storeReady`). OF-6 adds the damaged marker's
 * third button beside them — rendered only while the status's
 * `startAnyway.available` offers the choice, opening its own confirmation
 * dialog hosted by app.tsx; until it is pressed the screen stays as it is.
 */

import { useState } from "react";
import type { RecoveryStatusResponse } from "@vibe-tavern/api";
import type { RecoveryRestoreRefusalFacts } from "../../api/recovery-api.js";
import { useT, type TFunc } from "../../i18n/context.js";
import { copyText } from "../../lib/clipboard.js";
import { cn } from "../../lib/cn.js";
import { codeQuoteCls } from "../../lib/field-tokens.js";
import { Logo } from "../shared/Logo.js";
import { Icons } from "../shared/icons.js";
import { AnimatedDisclosure } from "../shared/AnimatedDisclosure.js";

export type RecoveryScreenProps =
	| {
			readonly kind: "recovery";
			readonly recovery: RecoveryStatusResponse["recovery"];
			/** Accepted → the page reloads (the server put its loading page back); refused → the line under the steps. */
			readonly onRetry: () => Promise<boolean>;
			/** Opens the restore dialog (SU-11/C2: app.tsx hosts the dialog and passes this); the button renders only when given. */
			readonly onRestore?: () => void;
			/** OF-6: opens the damaged marker's Start anyway confirmation (app.tsx
			 *  hosts the dialog and passes this); the button renders only when the
			 *  status's fact offers the choice AND this is given. */
			readonly onStartAnyway?: () => void;
			/** SU-11/P B4: the refused staging's facts the restore dialog reported
			 *  through app.tsx — the copied error description names them; null
			 *  (or absent) once no refused staging stands or one succeeded. */
			readonly stageRefusal?: RecoveryRestoreRefusalFacts | null;
	  }
	| { readonly kind: "remote" };

/** The cause code's plain-words key — static literals, never a dynamic key (i18n extraction).
 * DS-8's location family named the unknown-cause sentence until wave 4
 * registered the owner-agreed `recovery_location_*` families (DS-14 part
 * 2's named screens); this fallback screen — which renders only when the
 * named status cannot be read (no slice mounted, an answer this build
 * cannot trust) — now names each location cause by its agreed title. */
const CAUSE_KEYS = {
	restore_unresolved: "recovery_cause_restore_unresolved",
	location_missing: "recovery_location_missing_title",
	location_changed: "recovery_location_changed_title",
	location_unwritable: "recovery_location_unwritable_title",
	disk_full: "recovery_cause_disk_full",
	access_denied: "recovery_cause_access_denied",
	file_locked: "recovery_cause_file_locked",
	database_damaged: "recovery_cause_database_damaged",
	unknown: "recovery_cause_unknown",
} as const;

const STAGE_KEYS = {
	"restore-point": "recovery_stage_restore_point",
	boot: "recovery_stage_boot",
} as const;

const UPDATE_KEYS = {
	"not-reached": "recovery_update_not_reached",
	refused: "recovery_update_refused",
	approved: "recovery_update_approved",
	"not-needed": "recovery_update_not_needed",
} as const;

/** Step 1 per cause while the retry button exists (the store was not opened).
 * DS-14 part 2: the missing and unwritable arms carry an agreed retry step
 * of their own; the changed arm has none — its agreed remedies are
 * find/return/open, actions this fallback screen cannot offer, so its
 * fallback step stays the unknown sentence (the copied report is the
 * document there; the named screen carries the real remedies). */
const RETRY_STEP_KEYS = {
	restore_unresolved: "recovery_step_retry_restore_unresolved",
	location_missing: "recovery_location_missing_step_retry",
	location_changed: "recovery_step_retry_unknown",
	location_unwritable: "recovery_location_unwritable_step_retry",
	disk_full: "recovery_step_retry_disk_full",
	access_denied: "recovery_step_retry_access_denied",
	file_locked: "recovery_step_retry_file_locked",
	unknown: "recovery_step_retry_unknown",
} as const;

/**
 * Whether the data was touched — in the design's order of precedence, by the
 * facts the status reports (SU-12/B item 4). The first match answers:
 * 1. a restore ran at THIS start (`failure.restoreAtThisStart`, null when no
 *    marker existed): `applied` → the applied sentence, anything else → the
 *    not-applied line. (Until SU-12/B this came from the result FILE's
 *    lastRestore compared against `bootStartedAt` — the server now reports
 *    the outcome of THIS start directly; the file's lastRestore is still
 *    sent and stays in the contract, but nothing on this screen reads it.)
 * 2. the store never opened → untouched.
 * 3. the store opened but never finished while the update was approved →
 *    the update began and did not finish.
 * 4. otherwise → the data was opened.
 */
function dataLine(recovery: RecoveryStatusResponse["recovery"], t: TFunc): string {
	const { failure } = recovery;
	const atThisStart = failure.restoreAtThisStart;
	if (atThisStart !== null) {
		if (atThisStart.status === "applied") return t("recovery_restore_applied_again");
		// SU-11/P B6: the line no longer interpolates the server's internal
		// code — the code stays in the copied error description only.
		return t("recovery_restore_not_applied");
	}
	if (!failure.storeOpened) return t("recovery_data_untouched");
	if (!failure.storeReady && failure.storageUpdate === "approved") return t("recovery_data_update_interrupted");
	return t("recovery_data_opened");
}

/**
 * The two steps. Step 1 follows the cause — for `database_damaged` it is
 * the restore, not the retry; with the store opened a same-process retry is
 * not safe, so step 1 is starting the app again. Step 2 is the report step:
 * the after-restore wording when step 1 was the restore, the
 * restore-or-report wording when step 1 is the restart.
 *
 * OF-9: over a damaged restore note (the status's own
 * `refusedOverDamagedMarker` fact) the retry cannot help — the start
 * refuses over the same note again — so the retry step never fires there,
 * whatever the cause classified as. Step 1 names what works on this screen:
 * restoring the data from a backup, and — while the status's
 * `startAnyway.available` offers the choice — starting the application
 * without restoring (the confirmed button of OF-6). Step 2 is the
 * after-restore report wording, the same pair the `database_damaged` case
 * reads. Every other case keeps its step.
 */
function steps(recovery: RecoveryStatusResponse["recovery"], t: TFunc): [string, string] {
	const { failure } = recovery;
	if (recovery.refusedOverDamagedMarker === true) {
		if (recovery.startAnyway.available === true) {
			return [t("recovery_step_damaged_marker_restore_or_start"), t("recovery_step_report_after_restore")];
		}
		return [t("recovery_step_damaged_marker_restore"), t("recovery_step_report_after_restore")];
	}
	if (failure.cause === "database_damaged") {
		return [t("recovery_step_restore"), t("recovery_step_report_after_restore")];
	}
	if (failure.storeOpened) {
		return [t("recovery_step_restart"), t("recovery_step_restore_or_report")];
	}
	return [t(RETRY_STEP_KEYS[failure.cause]), t("recovery_step_report")];
}

/**
 * The copied error description — plain text, one block, pasted into a
 * message to the developer. The labels are translated; the values (codes,
 * names) stay technical. The first line names the app version (`unknown`
 * when the server reports none) and the screen's title. SU-11/P B4: a
 * refused staging on this screen adds ONE line after the this-start restore
 * line, naming the server's code and technical message (each `unknown` when
 * the server sent none) — the plain sentences of the dialog are never in
 * it: this is the developer's document. SU-12/B item 4: the store's
 * READINESS stands right after the "opened" line (the open can have started
 * and not finished), and the restore line reads its status and reason from
 * `failure.restoreAtThisStart`.
 */
function buildErrorReport(
	recovery: RecoveryStatusResponse["recovery"],
	title: string,
	t: TFunc,
	stageRefusal: RecoveryRestoreRefusalFacts | null | undefined,
): string {
	const { failure, appVersion } = recovery;
	const lines = [
		`Vibe Tavern ${appVersion ?? t("experience_effect_status_unknown")} — ${title}`,
		t("recovery_report_cause", { cause: t(CAUSE_KEYS[failure.cause]), code: failure.cause }),
		t("recovery_report_stage", { stage: t(STAGE_KEYS[failure.stage]) }),
		t("recovery_report_update", { state: t(UPDATE_KEYS[failure.storageUpdate]) }),
		t("recovery_report_store_opened", {
			answer: failure.storeOpened ? t("cc_lore_constant_on") : t("cc_lore_constant_off"),
		}),
		t("recovery_report_store_ready", {
			answer: failure.storeReady ? t("cc_lore_constant_on") : t("cc_lore_constant_off"),
		}),
		t("recovery_report_error", { name: failure.errorName, reason: failure.reason }),
	];
	// Only an outcome of THIS start stands under "the restore at this start"
	// — the server reports it directly (`restoreAtThisStart`, null when no
	// marker existed at this start). An applied restore records reason: null —
	// the status alone, through the status-only sentence (the approved
	// sentence without its reason part).
	if (failure.restoreAtThisStart !== null) {
		const atThisStart = failure.restoreAtThisStart;
		lines.push(
			atThisStart.reason !== null
				? t("recovery_report_restore", { status: atThisStart.status, reason: atThisStart.reason })
				: t("recovery_report_restore_status_only", { status: atThisStart.status }),
		);
	}
	if (stageRefusal != null) {
		// <code>[/<cause>] (<message>[ — <detail>]) — each absent part "unknown";
		// the cause joins the code with "/" when the server named one (a
		// staging_failed/disk_full is worth more to the developer than the code
		// alone), and the detail carries the real WHY where the message is
		// generic (staging_failed's ENOSPC/EACCES text, the validator's
		// extraction error).
		const codePart =
			stageRefusal.cause !== null
				? `${stageRefusal.code ?? "unknown"}/${stageRefusal.cause}`
				: (stageRefusal.code ?? "unknown");
		const messagePart =
			stageRefusal.detail !== null
				? `${stageRefusal.message ?? "unknown"} — ${stageRefusal.detail}`
				: (stageRefusal.message ?? "unknown");
		lines.push(
			t("recovery_report_restore_refused", {
				reason: `${codePart} (${messagePart})`,
			}),
		);
	}
	return lines.join("\n");
}

export function RecoveryScreen(props: RecoveryScreenProps) {
	const { t } = useT();
	const [retryInFlight, setRetryInFlight] = useState(false);
	const [retryFailed, setRetryFailed] = useState(false);
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [copied, setCopied] = useState(false);
	const [copyFailed, setCopyFailed] = useState(false);

	if (props.kind === "remote") {
		// Another device reached the server: a notice only — details and
		// recovery live on the machine the server runs on. The same scroll law
		// as the local screen: nothing clipped, in any language.
		return (
			<div className="flex h-screen overflow-y-auto bg-bg text-t1 font-ui">
				<main className="flex min-w-0 flex-1 flex-col items-center">
					<div className="my-auto" style={{ display: "grid", gap: 12, maxWidth: 420, padding: 24, textAlign: "center" }}>
						<Logo className="h-[80px] w-[80px] mx-auto" />
						<div className="build-section-title">{t("recovery_remote_title")}</div>
						<div className="build-section-sub">{t("recovery_remote_body")}</div>
					</div>
				</main>
			</div>
		);
	}

	const recovery = props.recovery;
	const failure = recovery.failure;
	const causeText = t(CAUSE_KEYS[failure.cause]);
	const title = failure.storageUpdate === "approved" ? t("recovery_title_update_failed") : t("recovery_title_start_failed");
	const whatHappened =
		failure.stage === "restore-point"
			? t("recovery_what_refused", { cause: causeText })
			: failure.storageUpdate === "approved"
				? t("recovery_what_update_failed", { cause: causeText })
				: t("recovery_what_failed", { cause: causeText });
	const dataText = dataLine(recovery, t);
	const [step1, step2] = steps(recovery, t);
	// The retry exists only while the store was never opened — with it opened,
	// a same-process retry is not safe and step 1 says to start the app again.
	const showRetry = failure.storeOpened === false;
	// OF-6: the damaged marker's choice — the server computed it from the
	// disk (the marker the hook cannot act on, the unexplained material, the
	// live database standing); the screen only offers what the server's fact
	// says, the confirmation dialog owns the decision.
	const startAnywayAvailable = recovery.startAnyway.available === true;

	const handleRetry = (): void => {
		setRetryFailed(false);
		setRetryInFlight(true);
		void props.onRetry().then(
			(accepted) => {
				if (accepted) {
					// The server has already put its loading page back; the reload
					// carries the user into the app or into this screen again.
					window.location.reload();
					return;
				}
				setRetryInFlight(false);
				setRetryFailed(true);
			},
			() => {
				// A rejected callback must not leave the button disabled forever —
				// the refusal line is the honest answer either way.
				setRetryInFlight(false);
				setRetryFailed(true);
			},
		);
	};

	const handleCopy = (): void => {
		void copyText(buildErrorReport(recovery, title, t, props.stageRefusal)).then((result) => {
			if (result.ok) {
				setCopied(true);
				setCopyFailed(false);
			} else {
				setCopyFailed(true);
				setCopied(false);
			}
		});
	};

	return (
		<div className="flex h-screen overflow-y-auto bg-bg text-t1 font-ui">
			<main className="flex min-w-0 flex-1 flex-col items-center">
				<div className="my-auto" style={{ display: "grid", gap: 12, maxWidth: 420, padding: 24, textAlign: "center" }}>
					<Logo className="h-[80px] w-[80px] mx-auto" />
					<div className="build-section-title">{title}</div>
					<div className="build-section-sub">{whatHappened}</div>
					<div className="build-section-sub">{dataText}</div>
					<div className="build-section-sub">{t("recovery_what_to_do")}</div>
					<ol className="mx-auto my-0 w-fit list-decimal pl-10 pr-0 text-left text-[calc(var(--ui-fs)-1px)] leading-[1.55] text-t2">
						<li>{step1}</li>
						<li>{step2}</li>
					</ol>
					{retryFailed && (
						<div className="font-ui text-[calc(var(--ui-fs)-1px)] text-danger">{t("recovery_retry_failed")}</div>
					)}
					{(showRetry || props.onRestore !== undefined || props.onStartAnyway !== undefined) && (
						<div className="flex flex-wrap items-center justify-center gap-3">
							{showRetry && (
								<button className="api-save-btn" onClick={handleRetry} disabled={retryInFlight}>
									{t("retry")}
								</button>
							)}
							{startAnywayAvailable && props.onStartAnyway !== undefined && (
								// OF-6: the row's third button is the restore button's own
								// chrome, cloned verbatim — the risk signal lives in the
								// confirmation dialog it opens, whose confirm button alone
								// acts.
								<button
									className="h-11 cursor-pointer rounded-md border border-border bg-transparent px-4 font-ui text-[calc(var(--ui-fs)-1px)] text-t3 transition-colors duration-150 hover:text-t1"
									onClick={props.onStartAnyway}
								>
									{t("recovery_start_anyway_button")}
								</button>
							)}
							{props.onRestore !== undefined && (
								<button
									className="h-11 cursor-pointer rounded-md border border-border bg-transparent px-4 font-ui text-[calc(var(--ui-fs)-1px)] text-t3 transition-colors duration-150 hover:text-t1"
									onClick={props.onRestore}
								>
									{t("recovery_restore_button")}
								</button>
							)}
						</div>
					)}
					<div className="flex flex-wrap items-center justify-center gap-4">
						<button
							className="cursor-pointer font-ui text-[calc(var(--ui-fs)-1px)] text-t3 transition-colors duration-150 hover:text-t1"
							onClick={handleCopy}
						>
							{t("recovery_copy_error")}
						</button>
						<button
							className="flex cursor-pointer items-center gap-1.5 font-ui text-[calc(var(--ui-fs)-1px)] text-t3 transition-colors duration-150 hover:text-t1"
							aria-expanded={detailsOpen}
							onClick={() => setDetailsOpen((open) => !open)}
						>
							<span className={cn("transition-transform", detailsOpen && "rotate-90")}>
								<Icons.Caret direction="r" />
							</span>
							{t("recovery_details")}
						</button>
					</div>
					{copied && <div className="font-ui text-[calc(var(--ui-fs)-2px)] text-t3">{t("copied")}</div>}
					{copyFailed && <div className="font-ui text-[calc(var(--ui-fs)-2px)] text-danger">{t("stt_local_copy_failed")}</div>}
					<AnimatedDisclosure open={detailsOpen}>
						<div className={cn(codeQuoteCls, "text-left")}>{`${failure.errorName}\n${failure.reason}`}</div>
					</AnimatedDisclosure>
				</div>
			</main>
		</div>
	);
}
