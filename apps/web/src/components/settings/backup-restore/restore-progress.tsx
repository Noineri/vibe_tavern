/**
 * The restore preparation's step display (OF-13, DATA_BACKUP_RESTORE_PLAN
 * wave 9): the live answer to the owner's finding of 2026-12-16 — she watched
 * one static sentence about checking the copy for many minutes and could not
 * tell when to restart. Every waiting surface renders this display under its
 * own spinner line, reading the ONE progress record the server keeps (the
 * fetchers in `api/restore-progress-api.ts`, polled at the loading
 * placeholder's one-second interval):
 *
 * - the Data section's upload flow (the validating and staging phases,
 *   RestoreBackupBlock) and the archives-list restore (BackupArchivesBlock);
 * - the recovery screen's restore dialog (its own recovery twin of the
 *   route);
 * - the Data section's top panel for a page that did NOT confirm the
 *   restore — opened while a preparation is running, it shows the same
 *   steps (DataSettingsSection).
 *
 * The display is the one place that carries the preparation's plain-words
 * facts: what step it is at (with the second-pass marker for a step the
 * retake runs again), that the preparation runs in Vibe Tavern itself so
 * the page may be closed and the phone locked, that stopping Vibe Tavern
 * before it finishes changes nothing (nothing live has been written), and
 * what happens when it completes (the app closes; the restore applies at
 * the next start). Consumers with their own waiting sentence keep it — this
 * display renders BELOW it.
 */

import { useT } from "../../../i18n/context.js";
import type { TFunc } from "../../../i18n/context.js";
import type { RestoreProgressWireResponse } from "@vibe-tavern/api";

/**
 * The poll interval — the loading placeholder's own one second
 * (`services/api/src/server/loading-placeholder.ts`), the interval every
 * progress poll of this feature reuses (the section's restart wait reuses
 * it too). ONE constant: every poller imports it from here.
 */
export const RESTORE_PROGRESS_POLL_INTERVAL_MS = 1_000;

/**
 * The wire's stable step codes (`RestoreProgressStep`, the progress
 * module's vocabulary) → the sentence keys. ONE map: the displays read it,
 * and nothing else re-derives the step words. An unknown code (a newer
 * server, a renamed code) maps to nothing — the display draws the teaching
 * sentences alone rather than a wrong sentence.
 */
const RESTORE_PROGRESS_STEP_KEYS: Readonly<Record<string, Parameters<TFunc>[0]>> = {
	extract: "restore_progress_step_extract",
	checks: "restore_progress_step_checks",
	database: "restore_progress_step_database",
	"merge-analysis": "restore_progress_step_merge_analysis",
	merge: "restore_progress_step_merge",
	"merged-file": "restore_progress_step_merged_file",
	"media-ops": "restore_progress_step_media_ops",
	"restore-point": "restore_progress_step_restore_point",
	retention: "restore_progress_step_retention",
	marker: "restore_progress_step_marker",
};

/**
 * The step display: the current step's sentence (with the second-pass
 * marker), then the preparation's three plain-words facts. Renders the
 * facts alone when the record's step has no sentence (the fallback the
 * unknown-code case leaves standing). The caller owns the spinner line and
 * renders this below it; `active` records only — an inactive or null record
 * renders nothing (the caller's plain sentence stands).
 */
export function RestoreProgressDetail({ progress }: { progress: RestoreProgressWireResponse | null }) {
	const { t } = useT();
	if (progress === null || !progress.active) return null;
	const stepKey = progress.step === null ? null : (RESTORE_PROGRESS_STEP_KEYS[progress.step] ?? null);
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			{stepKey !== null && (
				<div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t1">
					{t(stepKey)}
					{progress.repeated && (
						<span className="text-warning-text"> — {t("restore_progress_second_pass")}</span>
					)}
				</div>
			)}
			<div className="min-w-0 break-words text-[calc(var(--ui-fs)-3px)] text-t3">{t("restore_progress_runs_in_app")}</div>
			<div className="min-w-0 break-words text-[calc(var(--ui-fs)-3px)] text-t3">{t("restore_progress_stop_before_end")}</div>
			<div className="min-w-0 break-words text-[calc(var(--ui-fs)-3px)] text-t3">{t("restore_progress_when_complete")}</div>
		</div>
	);
}

/**
 * The midway panel: the section's top display for a page that did NOT
 * confirm the restore and found a preparation running (the same spinner,
 * panel chrome and title tier as the staged notice it hands over to — when
 * the preparation completes, this panel is replaced by that notice).
 */
export function RestoreProgressPanel({ progress }: { progress: RestoreProgressWireResponse | null }) {
	const { t } = useT();
	if (progress === null || !progress.active) return null;
	return (
		<div role="status" className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
			<span aria-hidden="true" className="mt-0.5 h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent" />
			<div className="min-w-0">
				<div className="text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t("restore_progress_title")}</div>
				<div className="mt-1.5">
					<RestoreProgressDetail progress={progress} />
				</div>
			</div>
		</div>
	);
}
