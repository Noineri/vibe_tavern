/**
 * The restore preparation's step display (OF-13, DATA_BACKUP_RESTORE_PLAN
 * wave 9): the live answer to the owner's finding of 2026-12-16 — she watched
 * one static sentence about checking the copy for many minutes and could not
 * tell when to restart. Every waiting surface renders this display, reading
 * the ONE progress record the server keeps (the fetchers in
 * `api/restore-progress-api.ts`, polled at the loading placeholder's
 * one-second interval):
 *
 * - the Data section's upload flow (the validating and staging phases,
 *   RestoreBackupBlock) and the archives-list restore (BackupArchivesBlock);
 * - the recovery screen's restore dialog (its own recovery twin of the
 *   route);
 * - the Data section's top panel for a page that did NOT confirm the
 *   restore — opened while a preparation is running, it shows the same
 *   display (DataSettingsSection).
 *
 * WHAT IS SHOWN, AND WHEN (the copy file's rules — the owner's sentences,
 * her edits verbatim in the locale files):
 * - a PREVIEW VALIDATION (the record's mode is still null — nothing is
 *   confirmed): the running time and the step list. Nothing else — a closed
 *   page loses its preview, so nothing may promise that the page can be
 *   closed or that the application will close.
 * - a STAGING (a confirmed restore — the mode is named): the running time,
 *   the lead sentence above the list, the list, and the sentences under
 *   it. Since BR-13 the mode chooses them:
 *   - a MERGE applies to the working installation while the server runs —
 *     nothing is staged and nothing exits: the merge lead (the page can be
 *     closed and the phone locked), and under the list the merge sentence
 *     (no changes are accepted while it writes; the page returns by itself
 *     and shows the outcome). No step runs a second time any more — the
 *     second-pass sentences left with the merge's staged copy (BR-13c), and
 *     a live merge has no staged copy at all.
 *   - a REPLACE stages and exits: today's lead and the closing sentence,
 *     unchanged.
 *   - the stop sentence follows the mode too (the owner's decision of
 *     2026-12-23): a replace can be stopped before the swap — nothing is
 *     applied; a merge cannot be stopped by closing the page — it
 *     finishes in the application, and the outcome waits on the page.
 *
 * The list IS the server's: the record carries the ordered steps with each
 * one's state (done / running / waiting), and this display renders it as it
 * arrives — no step, no order and no state is derived here from anything
 * else. The running time moves every second between two poll answers (a
 * local ticker over the record's server-clock base) and is set right by
 * every answer. The share renders on the RUNNING step only, and only while
 * its own loop counts; its two numbers carry the interface language's digit
 * grouping (`formatGroupedNumber` — the separators belong to the language,
 * not to the code), and the total ALSO rides to the translation as its raw
 * number under `count`: the number chooses the plural form, the grouped
 * spelling travels in `{total}` — one value cannot carry both (a string
 * count silently falls back to the base sentence; round 4, 2026-12-16).
 *
 * Assistive technology: the running step is announced once per step, not
 * every second — the live region holds the step list alone; the time stands
 * outside it with its own label, and the running step's share (the file
 * count, which changes many times a second while its own loop counts) is
 * not announced at all (`aria-hidden`) — the step's sentence and its state
 * word stay announced.
 */

import { useEffect, useRef, useState } from "react";
import { useT } from "../../../i18n/context.js";
import type { TFunc } from "../../../i18n/context.js";
import type { RestoreProgressWireResponse } from "@vibe-tavern/api";
import { formatGroupedNumber } from "../../../lib/format-grouped-number.js";
import { Icons } from "../../shared/icons.js";

/**
 * The poll interval — the loading placeholder's own one second
 * (`services/api/src/server/loading-placeholder.ts`), the interval every
 * progress poll of this feature reuses (the section's restart wait reuses
 * it too). ONE constant: every poller imports it from here — and the local
 * ticker that moves the running time between two answers ticks at it.
 */
export const RESTORE_PROGRESS_POLL_INTERVAL_MS = 1_000;

/**
 * The wire's stable step codes (`RestoreProgressStep`, the progress
 * module's vocabulary) → the sentence keys. ONE map: the display reads it,
 * and nothing else re-derives the step words. An unknown code (a newer
 * server, a renamed code) maps to nothing — the display draws no row for it
 * rather than a wrong sentence.
 */
const RESTORE_PROGRESS_STEP_KEYS: Readonly<Record<string, Parameters<TFunc>[0]>> = {
	extract: "settings_data_restore_step_extracting",
	checks: "settings_data_restore_step_checking",
	database: "settings_data_restore_step_database",
	"merge-analysis": "settings_data_restore_step_analysing",
	merge: "settings_data_restore_step_merging",
	"media-ops": "settings_data_restore_step_arranging",
	"restore-point": "settings_data_restore_step_restore_point",
	retention: "settings_data_restore_step_retention",
	marker: "settings_data_restore_step_marker",
};

/** m:ss below an hour, h:mm:ss beyond — the running time's wall shape. */
function formatElapsed(ms: number): string {
	const totalSeconds = Math.floor(ms / 1000);
	const two = (value: number): string => String(value).padStart(2, "0");
	const hours = Math.floor(totalSeconds / 3600);
	const minutes = Math.floor(totalSeconds / 60) % 60;
	const seconds = totalSeconds % 60;
	return hours > 0 ? `${hours}:${two(minutes)}:${two(seconds)}` : `${two(minutes)}:${two(seconds)}`;
}

/**
 * The step display: the spinner line with the running time, the lead (or
 * the second-pass sentence) above the step list, the list in the server's
 * order inside its own live region, and — a staging only — the two
 * sentences under it. A preview validation draws the time and the list
 * alone. While the record has not arrived yet (the first poll answers
 * within the second) the spinner line stands alone. `active` records only —
 * the caller decides when a wait is on at all.
 */
export function RestoreProgressDetail({ progress }: { progress: RestoreProgressWireResponse | null }) {
	const { t, locale } = useT();
	const running = progress !== null && progress.active;
	// The running time between two answers: a local one-second ticker over
	// the record's server-clock base — every answer resets the base (and the
	// readout), the ticker moves it in between.
	const [nowMs, setNowMs] = useState(() => Date.now());
	const receivedAtRef = useRef<number>(Date.now());
	useEffect(() => {
		receivedAtRef.current = Date.now();
		setNowMs(Date.now());
	}, [progress]);
	const ticks = progress !== null && progress.active && typeof progress.elapsedMs === "number";
	useEffect(() => {
		if (!ticks) return;
		const timer = setInterval(() => setNowMs(Date.now()), RESTORE_PROGRESS_POLL_INTERVAL_MS);
		return () => clearInterval(timer);
	}, [ticks]);

	if (!running) {
		// The record has not arrived yet — the spinner line alone stands
		// (nothing may promise what no record has said).
		return (
			<div className="flex items-center gap-2.5">
				<span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />
			</div>
		);
	}

	const preview = progress.mode === null;
	// BR-13: the mode chooses the sentences — a merge promises no restart (it
	// applies while the server runs and the page returns by itself), a
	// replace keeps the closing flow's sentences.
	const merge = progress.mode === "merge";
	const elapsedText = progress.elapsedMs === null ? null : formatElapsed(progress.elapsedMs + Math.max(0, nowMs - receivedAtRef.current));
	// The sentence above the list: the staging's lead — the merge's for a
	// live merge, the closing flow's for a replace (a preview validation
	// draws no sentence above the list).
	const aboveListKey: Parameters<TFunc>[0] | null = preview
		? null
		: merge
			? "settings_data_restore_progress_lead_merge"
			: "settings_data_restore_progress_lead";

	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			{/* The spinner line: the spinner, then the running time outside the
			    live region with its own label (the label is the copy file's item
			    7 — the preparation's own sentence for assistive technology). */}
			<div className="flex items-center gap-2.5">
				<span aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent" />
				{elapsedText !== null && (
					<span role="timer" aria-label={t(preview ? "settings_data_restore_progress_validation_elapsed_aria" : "settings_data_restore_progress_elapsed_aria")} className="tabular-nums text-[calc(var(--ui-fs)-2px)] text-t2">
						{elapsedText}
					</span>
				)}
			</div>
			{aboveListKey !== null && <div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t1">{t(aboveListKey)}</div>}
			{/* The live region holds the step list ALONE — the running step is
			    announced once per step (its state word rides the row), never
			    every second: the time above stands outside, and the running
			    share is hidden from announcement (it changes many times a
			    second while the loop counts). */}
			<div aria-live="polite">
				<ol className="flex min-w-0 flex-col gap-0.5">
					{progress.steps.map((entry) => {
						const stepKey = RESTORE_PROGRESS_STEP_KEYS[entry.step];
						if (stepKey === undefined) return null; // an unknown code: no row, never a wrong sentence
						const stateAria = entry.state === "running" ? "settings_data_restore_step_running_aria" : entry.state === "done" ? "settings_data_restore_step_done_aria" : null;
						return (
							<li key={entry.step} className="flex min-w-0 items-baseline gap-1.5">
								{entry.state === "done" && (
									<span aria-hidden="true" className="shrink-0 text-accent-t">
										<Icons.Check />
									</span>
								)}
								<span className={`min-w-0 break-words text-[calc(var(--ui-fs)-2px)] ${entry.state === "running" ? "text-t1" : "text-t3"}`}>
									{t(stepKey)}
									{stateAria !== null && <span className="sr-only"> {t(stateAria)}</span>}
								</span>
								{entry.state === "running" && entry.share !== null && (
									<span aria-hidden="true" className="shrink-0 tabular-nums text-[calc(var(--ui-fs)-3px)] text-t3">
										{t("settings_data_restore_progress_files", {
											// The count stays a NUMBER — it alone chooses the
											// plural form (a string count falls back to the
											// base key: the share read the many-form after
											// 21 until the supervisor's probe caught it,
											// 2026-12-16); the grouped spelling of the
											// total travels in its own `{total}` variable.
											count: entry.share.total,
											done: formatGroupedNumber(entry.share.done, locale),
											total: formatGroupedNumber(entry.share.total, locale),
										})}
									</span>
								)}
							</li>
						);
					})}
				</ol>
			</div>
			{!preview && (
				<>
					{/* All three sentences follow the mode: the lead, the completion
					    sentence and the stop sentence. The stop differs because a
					    replace can be stopped before the swap — nothing is applied —
					    while a merge cannot be stopped by closing the page: it
					    finishes in the application, and the outcome waits on the
					    page (the owner's decision of 2026-12-23). */}
					<div className="min-w-0 break-words text-[calc(var(--ui-fs)-3px)] text-t3">
						{t(merge ? "settings_data_restore_progress_next_merge" : "settings_data_restore_progress_next")}
					</div>
					<div className="min-w-0 break-words text-[calc(var(--ui-fs)-3px)] text-t3">
						{t(merge ? "settings_data_restore_progress_stop_merge" : "settings_data_restore_progress_stop")}
					</div>
				</>
			)}
		</div>
	);
}

/**
 * The midway panel: the section's top display for a page that did NOT
 * confirm the restore and found a preparation running — the same display the
 * confirming page draws (the panel chrome of the staged notice it hands
 * over to — when the preparation completes, this panel is replaced by that
 * notice). No title of its own: the staging's lead sentence under it opens
 * with the same words, so a title would say them twice — the panel's first
 * line is the display's time line. No live wrapper rides it either: the
 * display's own live region is the one announcer, and the running time must
 * never sit inside a status region (it changes every second).
 */
export function RestoreProgressPanel({ progress }: { progress: RestoreProgressWireResponse | null }) {
	if (progress === null || !progress.active) return null;
	return (
		<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
			<div className="min-w-0">
				<RestoreProgressDetail progress={progress} />
			</div>
		</div>
	);
}
