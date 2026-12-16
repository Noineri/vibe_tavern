/**
 * The restore dialog (SU-11/C2 — owner-approved copy of 2026-12-07): the
 * second step behind the recovery screen's restore-from-a-backup button.
 * The server side is SU-11/B1/B2 (the list, the guarded restore, the exit
 * for restart); this dialog is its UI. A restore is the heaviest thing the
 * recovery screen can do: nothing here may be a surprise after the click —
 * the list says what each archive holds BEFORE the choice, and the
 * confirmation names the consequences, including the easy-to-miss one: a
 * restore saves the data but does not guarantee that THIS version of the
 * app starts.
 *
 * fork #1 of provider-helper-setup's dual-mode overlay shell (one
 * `overlayBody` on the shared ScrollArea lane, `<BottomSheet>` on a phone and
 * `<Modal>` + `modalPanelCls` on a desktop — the body is one element rendered
 * into either shell). Deviations from the exemplar, all deliberate: the
 * subtitle lives INSIDE the scroll region (it is part of the one shared
 * body, not the exemplar's screen-reader-only description); a pinned footer
 * sits below the scroll region (the modal-helpers.ts sanctioned
 * pinned-footer shape — the exemplar scrolls its buttons away); and the
 * confirmation is the DestructiveConfirmModal stacked above the shell (the
 * StoryCardDialog idiom — the restore REPLACES the data, so the destructive
 * canon owns the choice).
 *
 * One state machine: loading → list | empty | listFailed → confirm →
 * staging → done | failed. The failed state's back button RE-READS the list
 * (the server may have archived something new); since SU-11/P (owner
 * answers of 2026-12-07) its body is ONE plain Russian/English sentence
 * mapped from what the server answered (`recovery-restore-failure-key.ts`),
 * with the server's technical message in a muted line under it — and the
 * refusal's facts travel up through `onStageRefused` into the copied error
 * description. Every closing gesture (the shells' Escape, backdrop, swipe)
 * is ignored while the archive is being checked and after it is staged —
 * there is nothing to go back to: the app is about to close. The component
 * draws only: it decides nothing about the server — the list and the
 * staging go through the recovery seam's discriminated results, and the
 * status (the update's copy by name and the action token) arrives through
 * props. OF-13: while the staging runs, the dialog polls the recovery
 * app's progress route and draws the live steps display under the busy
 * sentence (the shared display of the Data section's flows).
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import * as RadioGroup from "@radix-ui/react-radio-group";
import type { RecoveryBackupsResponse, RecoveryStatusResponse, RestoreProgressWireResponse } from "@vibe-tavern/api";
import { fetchRecoveryBackups, stageRecoveryRestore, type RecoveryRestoreRefusalFacts, type RecoveryRestoreStageResult } from "../../api/recovery-api.js";
import { fetchRecoveryRestoreProgress } from "../../api/restore-progress-api.js";
import { recoveryRestoreFailureKey } from "../../api/recovery-restore-failure-key.js";
import { useIsMobile } from "../../hooks/use-mobile.js";
import { useT } from "../../i18n/context.js";
import { cn } from "../../lib/cn.js";
import { ARCHIVE_CONTENT_KEYS, ARCHIVE_IDENTITY_KEYS, archiveIdentity } from "../../lib/archive-identity.js";
import { formatArchiveDate } from "../../lib/format-archive-date.js";
import { formatBytes } from "../../lib/format-bytes.js";
import { RestoreProgressDetail, RESTORE_PROGRESS_POLL_INTERVAL_MS } from "../settings/backup-restore/restore-progress.js";
import { BottomSheet } from "../shared/BottomSheet.js";
import { DestructiveConfirmModal } from "../shared/destructive-confirm-modal.js";
import { Icons } from "../shared/icons.js";
import { Modal } from "../shared/Modal.js";
import { modalPanelCls } from "../shared/modal-helpers.js";
import { ScrollArea } from "../shared/scroll-area.js";

type Archive = RecoveryBackupsResponse["backups"][number];

export interface RecoveryRestoreDialogProps {
	readonly open: boolean;
	readonly onClose: () => void;
	/** The recovery status: the update's copy (`failure.restorePointPath`) and the action token. */
	readonly recovery: RecoveryStatusResponse["recovery"];
	/** SU-11/P B4: the refused staging's facts for the copied error description
	 *  — called with the refusal when a staging is refused and with null when
	 *  one succeeds (a later success erases an earlier refusal's line).
	 *  app.tsx holds the fact; the recovery screen renders it in the report. */
	readonly onStageRefused?: (refusal: RecoveryRestoreRefusalFacts | null) => void;
}

/**
 * The dialog's phases, in flow order. `list` and `confirm` both show the
 * rows (the confirmation stacks above them); `staging`/`done` are the
 * unclosable end states.
 */
type Phase =
	| { readonly kind: "loading" }
	| { readonly kind: "list" }
	| { readonly kind: "empty" }
	| { readonly kind: "listFailed" }
	| { readonly kind: "confirm" }
	| { readonly kind: "staging" }
	| { readonly kind: "done" }
	/** The refused staging's full result: the plain-sentence key comes from the
	 *  mapping (`recoveryRestoreFailureKey`), the server's technical message
	 *  rides under the sentence as the bug-report line. */
	| { readonly kind: "failed"; readonly refusal: Extract<RecoveryRestoreStageResult, { kind: "refused" }> };

/** The modal footer pair (AvatarCropModal canon): cancel / confirm. */
const CANCEL_CLS =
	"h-[37px] cursor-pointer rounded-md bg-transparent py-0 px-4 font-ui text-[calc(var(--ui-fs)-2px)] text-t3 transition-all hover:text-t1";
const CONFIRM_CLS =
	"h-[37px] cursor-pointer rounded-md bg-accent py-0 px-[21px] font-ui text-[calc(var(--ui-fs)-2px)] font-medium text-on-accent transition-all hover:brightness-110 disabled:opacity-50";

/** The archive's own NAME from the status's restore-point path — the path's
 * last segment. The server builds the path with `join` onto the data dir, so
 * both separators occur on the wire. */
function archiveNameOfRestorePoint(path: string): string {
	const segments = path.split(/[\\/]/);
	return segments[segments.length - 1] ?? "";
}

// The row's identity rules and the row date formatter live in ONE place now:
// lib/archive-identity.ts and lib/format-archive-date.ts (moved verbatim,
// BR-10 — the Data section's archive rows render both too).

export function RecoveryRestoreDialog({ open, onClose, recovery, onStageRefused }: RecoveryRestoreDialogProps) {
	const { t } = useT();
	const mobile = useIsMobile();
	const [phase, setPhase] = useState<Phase>({ kind: "loading" });
	const [backups, setBackups] = useState<readonly Archive[]>([]);
	const [chosenName, setChosenName] = useState<string | null>(null);
	// Only the LATEST load may paint: a slow answer from a closed dialog must
	// never overwrite a reopened one's fresh list — and since SU-12/B item 3 a
	// load still in flight when the dialog closes is invalidated outright (the
	// close bumps this sequence too), so its answer cannot write the rows and
	// the phase into the closed dialog either.
	const loadSeq = useRef(0);

	const restorePointPath = recovery.failure.restorePointPath;
	const restorePointName = restorePointPath === null ? null : archiveNameOfRestorePoint(restorePointPath);

	// OF-13: while the staging POST is in flight, the dialog polls the
	// recovery app's progress route (the same record the healthy server's
	// backup route answers) at the loading placeholder's one-second
	// interval, and draws the live steps display under the busy sentence —
	// the recovery preparation is the same validation-and-marker staging
	// the Data section's flows are, and it takes minutes on a big archive.
	// A null answer (a hiccup, a 403, the exit) draws nothing — the busy
	// sentence stands. The poll lives exactly while the phase is staging.
	const [progress, setProgress] = useState<RestoreProgressWireResponse | null>(null);
	useEffect(() => {
		if (phase.kind !== "staging") return;
		let cancelled = false;
		const poll = async (): Promise<void> => {
			const record = await fetchRecoveryRestoreProgress();
			if (cancelled || record === null) return;
			setProgress(record);
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		const schedule = (): void => {
			if (cancelled) return;
			timer = setTimeout(() => {
				void poll().finally(schedule);
			}, RESTORE_PROGRESS_POLL_INTERVAL_MS);
		};
		schedule();
		return () => {
			cancelled = true;
			if (timer !== undefined) clearTimeout(timer);
		};
	}, [phase.kind]);

	const loadList = useCallback(async () => {
		const seq = ++loadSeq.current;
		setPhase({ kind: "loading" });
		const result = await fetchRecoveryBackups();
		if (seq !== loadSeq.current) return;
		if (result.kind === "refused") {
			setPhase({ kind: "listFailed" });
			return;
		}
		setBackups(result.backups);
		if (result.backups.length === 0) {
			setPhase({ kind: "empty" });
			return;
		}
		// The update's own copy is the one chosen by default; otherwise the
		// restore button waits.
		const updateCopy =
			restorePointName === null ? undefined : result.backups.find((archive) => archive.name === restorePointName);
		setChosenName(updateCopy?.name ?? null);
		setPhase({ kind: "list" });
	}, [restorePointName]);

	// Fresh list on every open — archives can appear while the dialog was shut.
	useEffect(() => {
		if (open) void loadList();
	}, [open, loadList]);

	// SU-11/P item 5a: a reopen paints its FIRST frame from the current phase,
	// so while the dialog is closed the phase goes back to loading — a reopen
	// never paints one frame of the stale body (the old rows, or the failed
	// notice with its footer) before the open effect's loadList() swaps
	// anything in. SU-12/B item 3: the close ALSO invalidates every load in
	// flight (bumping the same sequence the loads bump) — a list answer
	// arriving to a closed dialog is discarded outright: written rows and a
	// list phase would otherwise stand here, and the reopen above would paint
	// that stale body as its first frame (a real browser paints between the
	// commits; the DOM test environment pins the commit instead).
	useEffect(() => {
		if (!open) {
			++loadSeq.current;
			setPhase({ kind: "loading" });
		}
	}, [open]);

	const chosen = chosenName === null ? undefined : backups.find((archive) => archive.name === chosenName);

	const confirmRestore = (): void => {
		if (chosen === undefined) return;
		const name = chosen.name;
		setPhase({ kind: "staging" });
		void stageRecoveryRestore(recovery.actionToken, name).then((result) => {
			if (result.kind === "staged") {
				// The app is about to close — a previous refusal's report line is gone.
				onStageRefused?.(null);
				setPhase({ kind: "done" });
			} else {
				// The copied error description names what the server answered (B4):
				// the code, the cause, the message and the technical detail. A
				// NO-ANSWER refusal (status null — a thrown fetch; SU-12/B item 3)
				// hands NOTHING up: the staging may in fact be staged on the
				// server, so the report must not claim a refusal ("unknown
				// (unknown)") — an earlier refusal's line is left as it is, and
				// the mapping's no-answer sentence is all the user gets.
				if (result.status !== null) {
					onStageRefused?.({ code: result.code, cause: result.cause, message: result.message, detail: result.detail });
				}
				setPhase({ kind: "failed", refusal: result });
			}
		});
	};

	// Nothing to go back to once the staging started or completed: the app is
	// about to close. Every closing gesture routes through here (and the
	// sheet's `dirty` snaps its swipe back instead of animating a close).
	const locked = phase.kind === "staging" || phase.kind === "done";
	const requestClose = (): void => {
		if (locked) return;
		onClose();
	};

	const rows = backups.map((archive) => {
		const identity = archiveIdentity(archive, restorePointName);
		const chosenRow = chosenName === archive.name;
		// SU-12/B item 3: the Item IS the row's button — Radix's RadioGroup (the
		// repository's radio engine, SegmentedControl's own base) owns the
		// roles, the ONE tab stop and the arrow keys the WAI-ARIA radio pattern
		// promises; the hand-rolled roles declared that pattern but never wired
		// its keyboard model. The classes are the row's, unchanged.
		return (
			<RadioGroup.Item
				value={archive.name}
				key={archive.name}
				// The full row is the target (a phone's thumb); title and details wrap, never truncate.
				className="flex min-h-11 w-full cursor-pointer items-center gap-3 px-4 py-2 text-left font-ui text-[calc(var(--ui-fs)-1px)] text-t2 transition-colors hover:bg-s2 active:bg-s3"
			>
				<span className="flex w-5 shrink-0 justify-center text-accent-t">{chosenRow && <Icons.Check />}</span>
				<span className="flex min-w-0 flex-col gap-0.5">
					{identity.identityKey !== null && (
						<span className="font-medium text-t1">{t(ARCHIVE_IDENTITY_KEYS[identity.identityKey])}</span>
					)}
					<span>
						{/* FIX-V1: the taken moment (the archive name's own stamp the
							server derives as `archivedAt`), never the file's mtime — a
							copied install must not show the copy time. */}
						{formatArchiveDate(archive.archivedAt)}
						{" · "}
						{formatBytes(archive.size)}
					</span>
					<span className="text-[calc(var(--ui-fs)-2px)] text-t3">{t(ARCHIVE_CONTENT_KEYS[identity.contentKey])}</span>
				</span>
			</RadioGroup.Item>
		);
	});

	let phaseBody: ReactNode;
	switch (phase.kind) {
		case "loading":
			phaseBody = <p role="status">{t("recovery_restore_list_loading")}</p>;
			break;
		case "empty":
			phaseBody = <p role="status">{t("recovery_restore_list_empty")}</p>;
			break;
		case "listFailed":
			phaseBody = <p role="status">{t("recovery_restore_list_failed")}</p>;
			break;
		case "staging":
			// OF-13: the live steps display in place of the old busy sentence —
			// the spinner line with the running time, the step list in the
			// server's order, the lead and the two teaching sentences (the
			// record the dialog polls carries it all).
			phaseBody = <RestoreProgressDetail progress={progress} />;
			break;
		case "done":
			phaseBody = (
				<>
					<p className="font-medium text-t1">{t("recovery_done_title")}</p>
					<p>{t("recovery_done_body")}</p>
				</>
			);
			break;
		case "failed": {
			// SU-11/P part B: ONE plain sentence chosen from what the server
			// answered (the mapping's key — never the raw code, never the
			// technical English line as the body), and under it the server's
			// technical line — the message, and when the server put the real WHY
			// in `details.detail` (the staging_failed wrap's ENOSPC/EACCES text,
			// the validator's extraction error), that after it. No message and
			// no detail: no line. It wraps anywhere it must (a long unbreakable
			// run — a Windows path — has no break opportunity, and the scroll
			// lane clips X): its end must stay readable.
			const technical = [phase.refusal.message, phase.refusal.detail]
				.filter((part) => part !== null)
				.join(" — ");
			phaseBody = (
				<>
					<p className="font-medium text-t1">{t("recovery_failed_title")}</p>
					<p>{t(recoveryRestoreFailureKey(phase.refusal))}</p>
					{technical !== "" && (
						<p className="break-words text-[calc(var(--ui-fs)-2px)] text-t3">{technical}</p>
					)}
				</>
			);
			break;
		}
		default:
			// SU-12/B item 3: the group is Radix's RadioGroup.Root — the chosen
			// row is the Root's value ("" when nothing is chosen), the label and
			// each row's content stay as they were, and the keyboard model is
			// the engine's (loop included — ArrowUp from the first row wraps to
			// the last, Radix's default). Measured in the real browser on the
			// built screen (SU-12/B rework, 2026-12-10): the ARROW KEYS and
			// SPACE choose a row, ENTER on a row does not — the engine prevents
			// the default, exactly as in every SegmentedControl; with nothing
			// chosen, the group's entry focus lands on the first row.
			phaseBody = (
				<RadioGroup.Root
					value={chosenName ?? ""}
					onValueChange={(next) => setChosenName(next)}
					aria-label={t("recovery_restore_dialog_subtitle")}
				>
					{rows}
				</RadioGroup.Root>
			);
	}

	// ONE body for both shells: the subtitle (the dialog's purpose) and the phase's content on the shared scroll lane.
	// SU-11/P item 2 (owner's answer of 2026-12-07): the subtitle says what to CHOOSE —
	// it has no job while the archive is checked and after it is staged; the
	// phase's content takes its place as the first line of the body.
	const showSubtitle = phase.kind !== "staging" && phase.kind !== "done";
	const overlayBody = (
		<ScrollArea
			scrollbarSize="thin"
			className={mobile ? "max-h-[50vh]" : "max-h-[60dvh]"}
			contentClassName={mobile ? "px-4 pb-2 pt-1" : "p-4 sm:p-5"}
			viewportProps={mobile ? { className: "overscroll-contain" } : undefined}
		>
			<div className="flex flex-col gap-2 font-ui text-[calc(var(--ui-fs)-1px)] leading-[1.55] text-t2">
				{showSubtitle && <p className="text-[calc(var(--ui-fs)-2px)] text-t3">{t("recovery_restore_dialog_subtitle")}</p>}
				{phaseBody}
			</div>
		</ScrollArea>
	);

	// Pinned below the scroll region: Cancel, or Cancel + the waiting
	// Restore (recovery_restore_choose); the failed state's single button
	// re-reads the list; no footer at all while checking or done (nothing is
	// clickable).
	const footer =
		locked ? null : (
			<div className="flex flex-wrap items-center justify-end gap-2.5 px-4 pb-4 sm:px-5 sm:pb-5">
				{phase.kind === "failed" ? (
					<button type="button" className={CANCEL_CLS} onClick={() => void loadList()}>
						{t("back")}
					</button>
				) : (
					<>
						<button type="button" className={CANCEL_CLS} onClick={onClose}>
							{t("cancel")}
						</button>
						{(phase.kind === "list" || phase.kind === "confirm") && (
							<button
								type="button"
								className={CONFIRM_CLS}
								disabled={chosenName === null}
								onClick={() => setPhase({ kind: "confirm" })}
							>
								{t("recovery_restore_choose")}
							</button>
						)}
					</>
				)}
			</div>
		);

	if (!open) return null;

	const shell = mobile ? (
		<BottomSheet open onClose={requestClose} title={t("recovery_restore_dialog_title")} dirty={locked}>
			{overlayBody}
			{footer}
		</BottomSheet>
	) : (
		<Modal
			open
			onClose={requestClose}
			title={t("recovery_restore_dialog_title")}
			description={t("recovery_restore_dialog_subtitle")}
		>
			<div className={cn(modalPanelCls, "flex w-[min(560px,calc(100vw-32px))] flex-col")}>
				<h2 className="px-5 pt-4 font-ui font-semibold text-t1">{t("recovery_restore_dialog_title")}</h2>
				{overlayBody}
				{footer}
			</div>
		</Modal>
	);

	return (
		<>
			{shell}
			{phase.kind === "confirm" && chosen !== undefined && (
				<DestructiveConfirmModal
					title={t("recovery_confirm_title", { date: formatArchiveDate(chosen.archivedAt) })}
					body={t("recovery_confirm_body")}
					confirmLabel={t("recovery_restore_choose")}
					onConfirm={confirmRestore}
					onCancel={() => setPhase({ kind: "list" })}
				/>
			)}
		</>
	);
}
