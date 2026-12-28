/**
 * The ONE open-preview stage (DS-13 part 2, DATA_DIRECTORY_SWITCH_PLAN wave
 * 4; the supervisor's ruling of 2026-12-27 on the escalated question): the
 * connection preview for a folder that holds a recognized Vibe Tavern
 * library — "For a recognized target, preview its contents and offer
 * connection only" (plan line 131, binding for the move journey too). The
 * move journey renders this file when its pick inspects as `vt-library`;
 * DS-13 part 3's open journey renders THIS FILE for its own pick — never a
 * copy. The stage owns everything the CONNECT arm answers for the folder:
 *
 * - it inspects with the CONNECT action itself; a move arm's `vt-library`
 *   answer is used only to DETECT the case, and its MOVE binding is dropped
 *   and never confirmed (confirming it would run a move ONTO the library);
 * - refused — the refusal frame (title + the code's sentence; `busy` its
 *   own);
 * - a folder without Vibe Tavern data (`empty`, and `unrelated-contents` —
 *   a folder of other files is equally one without Vibe Tavern data, and
 *   its «Move here» lands in the caller's move preview, where the
 *   corrections' item 3 dedicated-subfolder preview applies) — the empty
 *   frame with `settings_data_open_empty_move_here` through `onMoveHere`;
 * - a recognized library — the preview (folder, contents' counts, last
 *   changed, the no-copy / own-state / restart sentences) whose confirm
 *   sends the CONNECT binding; the contract answers a staged switch, and
 *   the stage renders the staged frame — the ONE implementation, reused by
 *   the move journey's completed panel through the same export.
 *
 * Every sentence is ui-texts.json verbatim; no key here is invented.
 *
 * DS-13 part 3 (the connect journey, the mockup's section 3 — the binding
 * screens for exactly these frames) extended the stage in place, per the
 * supervisor's part-3 note: the frames' way forward lives here too, never a
 * second copy —
 * - every refusal frame carries Back (the reuse key `back`) back to the
 *   caller's picker, plus the code's own action where its sentence names
 *   one (`folder_in_use` → try again, `folder_unavailable` → retry, with
 *   the back slot spelled choose-another, `folder_changed` → check
 *   again); the re-inspection re-runs the CONNECT inspection for a fresh
 *   binding;
 * - the empty frame's way back is choose-another (`settings_data_choose_
 *   another`), not Cancel — the mockup's empty frame offers the next
 *   folder, not a bare dismissal;
 * - the preview renders the upgrade note (`settings_data_open_older_note`)
 *   when the recognized library's `schemaOlder` fact stands — an upgrade
 *   notice, not a refusal (the contract's own doc).
 *
 * DS-13 part 4 (the portable journey) extends the ONE refusal vocabulary
 * and body in place, the same never-a-second-copy law: the portable arm's
 * own code (`program_unverified` — the distribution's program cannot vouch
 * for its payload, the inspect mapping's refusal) joins the ONE key table
 * with its agreed sentence, and the refusal body's title becomes a slot —
 * the portable frames name the portable refused title
 * (`settings_data_portable_refused_title`), the connect/move frames keep
 * the open one.
 *
 * DS-13.6 gives the staged frame its mockup button («Cancel the switch»,
 * `settings_data_switch_cancel`): the switch cancel goes out by the
 * operation id, and ANY settled outcome closes the stage — the caller's
 * `onSwitchCancelled` re-read plus the close, the block's ordinary state
 * again.
 */

import { useEffect, useState } from "react";
import { useT } from "../../../i18n/context.js";
import type { TFunc } from "../../../i18n/context.js";
import type { DataDirectoryInspectAnswer, DataDirectoryRefusal } from "@vibe-tavern/api-contracts";
import { cancelDataDirectorySwitch, confirmDataDirectory, inspectDataDirectory } from "../../../api/data-directory-api.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { cn } from "../../../lib/cn.js";
import { Icons } from "../../shared/icons.js";
import { Modal } from "../../shared/Modal.js";
import { SECONDARY_OUTLINE_CORE } from "../../shared/destructive-confirm-modal.js";
import { compactActionCls } from "./section-chrome.js";

/** The compact confirm panel's chrome — the DestructiveConfirmModal family's
 *  own shape (the compact rounded-lg dialog canon, NOT the modalPanelCls
 *  family): the stage's states render inside one panel over `Modal`
 *  directly, since their button rows differ from the cancel+confirm pair.
 *  Exported for the move journey's refusal frame — the same family, never a
 *  second spelling. */
export const STAGE_PANEL_CLS =
	"w-[min(440px,calc(100vw-32px))] max-h-[calc(100dvh-32px)] flex flex-col rounded-lg border border-border bg-surface p-7 shadow-xl";

/** The canon footer pair (the DestructiveConfirmModal family): the outline
 *  cancel — `SECONDARY_OUTLINE_CORE` plus that component's own utilities —
 *  and the calm accent primary (the destructive-confirm pair verbatim, the
 *  confirmDisabled dimming included: a confirm that waits never looks ready
 *  to press). Both are exported beside the panel — the primary for the move
 *  flow's refusal frame's `settings_data_choose_another` /
 *  `settings_data_check_again`, the cancel joined by it for the local pick
 *  frame's pair (DS-13.6 — the same family, never a second spelling). */
export const STAGE_CANCEL_CLS = cn(SECONDARY_OUTLINE_CORE, "h-8 px-3.5 text-[calc(var(--ui-fs)-1px)] text-t3 duration-150 hover:text-t1");
export const STAGE_PRIMARY_CLS =
	"h-8 cursor-pointer rounded-md border-0 bg-accent px-[18px] font-ui text-[calc(var(--ui-fs)-1px)] font-medium text-on-accent transition-[filter] duration-100 hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40";

/**
 * The inspection refusal's ONE sentence key — the stable codes the inspect
 * arms answer, mapped to their ui-texts keys (the contract's own doc names
 * the family: settings_data_open_refused_* and the three target-safety
 * sentences; `busy` its own; the operation cause codes at an inspection are
 * the move cause sentences). ONE map for every journey that renders a
 * refused inspection — the move flow reads it too, never a second table.
 * A code with no entry is a station code (preview_unknown and the
 * coordination family — no agreed sentence): the frame renders the refusal
 * title and its actions alone, never an invented sentence.
 */
export const INSPECTION_REFUSAL_KEYS: Readonly<Record<string, Parameters<TFunc>[0]>> = {
	current_folder: "settings_data_open_refused_current",
	nested_folder: "settings_data_open_refused_nested",
	folder_in_use: "settings_data_open_refused_in_use",
	application_directory: "settings_data_target_refused_program_folder",
	application_rollback_directory: "settings_data_target_refused_rollback_folder",
	link_escape: "settings_data_target_refused_link",
	folder_unavailable: "settings_data_open_refused_unavailable",
	damaged_data: "settings_data_open_refused_damaged",
	newer_version: "settings_data_open_refused_newer",
	folder_unwritable: "settings_data_open_refused_unwritable",
	folder_changed: "settings_data_open_refused_changed",
	busy: "settings_data_open_busy",
	disk_full: "settings_data_move_cause_disk_full",
	access: "settings_data_move_cause_access",
	program_unverified: "settings_data_portable_refused_program_unverified",
	// DS-13.5: the walk's unmappable offender and the unreadable newer stamp
	// — their own sentences since the supervisor's provisional texts of
	// 2026-12-27 (ui-texts.json); `unmappable_path`'s {path} rides
	// refusalSentenceParams below.
	unmappable_path: "settings_data_refused_unmappable_path",
	newer_stamp_unreadable: "settings_data_refused_newer_stamp",
};

/** The sentence's named facts: `newer_version` fills {version} — the
 *  library stamp's appVersion since DS-3b landed the producer (the
 *  contract's own doc), still nullable for a stamp that names none, and an
 *  empty spelling rides instead of a crash, the backupRefusalParams
 *  precedent; `unmappable_path` fills {path} with the walk's FIRST
 *  offender's data-dir-relative path (DS-13.5's wire fact). Every other
 *  mapped key takes no facts. */
export function refusalSentenceParams(refusal: DataDirectoryRefusal): Record<string, string> | undefined {
	if (refusal.code === "newer_version") return { version: refusal.version ?? "" };
	if (refusal.code === "unmappable_path") return { path: refusal.path };
	return undefined;
}

/**
 * The refused recovery action's ONE sentence (DS-14's screens): the
 * first-use copy's room ask has its own agreed sentence
 * (`first_use_not_enough_space`, the refusal's requiredBytes); every other
 * mapped code renders the inspection vocabulary's agreed sentence — the
 * ONE mapping (INSPECTION_REFUSAL_KEYS above), never a second copy. A code
 * with no sentence of its own renders NOTHING — the helper answers null
 * and the callers draw no line at all (DS-13.5: the station codes gained
 * their own sentences — `unmappable_path`, `newer_stamp_unreadable`, the
 * supervisor's provisional texts of 2026-12-27 —, the wire-only codes
 * (`confirmation_required` and the coordination family) are never drawn,
 * and an unknown code never rides another code's sentence: the unwritable
 * fallback is gone). Exported for both screens (the first-use choice's and
 * the location states') — one helper beside its two inputs, two consumers.
 */
export function dataRefusalSentence(refusal: DataDirectoryRefusal, t: TFunc): string | null {
	if (refusal.code === "insufficient_space") {
		return t("first_use_not_enough_space", { size: formatBytes(refusal.requiredBytes) });
	}
	const sentenceKey = INSPECTION_REFUSAL_KEYS[refusal.code];
	return sentenceKey === undefined ? null : t(sentenceKey, refusalSentenceParams(refusal));
}

/** The refused inspection's hint sentence, when its code has one — the
 *  disk-full family's own numbers (the preview's probe may have been
 *  refused, the facts are null and the hint rides without them, the same
 *  empty-fact precedent). */
function refusalHint(refusal: DataDirectoryRefusal): { key: Parameters<TFunc>[0]; params?: Record<string, string> } | null {
	if (refusal.code === "disk_full") {
		return {
			key: "settings_data_move_hint_disk_full",
			params: {
				required: refusal.requiredBytes === null ? "" : formatBytes(refusal.requiredBytes),
				free: refusal.freeBytes === null ? "" : formatBytes(refusal.freeBytes),
			},
		};
	}
	return null;
}

/**
 * The staged switch's sentences — the ONE implementation for every surface
 * that ends in a staged switch (the move journey's completed panel and this
 * stage's accepted connect alike): the title, the body naming the folder
 * the next start opens, and — while VIBE_TAVERN_DATA_DIR sets the folder —
 * the override sentence (the waiting switch, the corrections' item 8).
 *
 * DS-13.6 adds the mockup's «Cancel the switch» button
 * (`settings_data_switch_cancel`): the switch cancel goes out by the
 * operation id (`cancelDataDirectorySwitch`); the flag disables the button
 * while the request waits, and ANY settled outcome — `cancelled`, `refused`
 * (`switch_unknown` — the id binds no pending choice), or `failed` (an
 * unreadable answer) — calls `onCancelled` exactly once, so the owner
 * surface closes and re-reads (a failed ask leaves the staged switch on the
 * wire; the re-read then shows the state the server still holds).
 */
export function StagedSwitchFrame({
	path,
	override,
	operationId,
	onCancelled,
}: {
	path: string;
	override: boolean;
	operationId: string;
	onCancelled: () => void;
}) {
	const { t } = useT();
	// The request-in-flight flag: the button disables while the cancel waits
	// (a confirm that waits never looks ready to press), and the settled
	// outcome reports exactly once.
	const [cancelling, setCancelling] = useState(false);
	const onCancelSwitch = async (): Promise<void> => {
		if (cancelling) return;
		setCancelling(true);
		await cancelDataDirectorySwitch({ operationId });
		onCancelled();
	};
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="break-words text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t("settings_data_switch_staged_title")}</div>
			<div className="break-words text-[calc(var(--ui-fs)-1px)] text-t2">{t("settings_data_switch_staged_body", { path })}</div>
			{override && (
				<div className="break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">{t("settings_data_switch_staged_override_body")}</div>
			)}
			<div className="mt-2">
				<button type="button" className={compactActionCls} disabled={cancelling} onClick={() => void onCancelSwitch()}>
					{t("settings_data_switch_cancel")}
				</button>
			</div>
		</div>
	);
}

/** One preview fact row: the label, then the value wrapped whole (authored
 *  data never ellipsizes). */
function FactRow({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex flex-wrap items-baseline gap-x-2">
			<span className="shrink-0 text-[calc(var(--ui-fs)-3px)] text-t3">{label}</span>
			<span className="min-w-0 flex-1 break-words text-[calc(var(--ui-fs)-2px)] text-t1">{value}</span>
		</div>
	);
}

/** The contents fact row's value (DS-13.5): the counts sentence, prefixed
 *  with the library's version segment when the stamp names one — "Vibe
 *  Tavern {version} · " (the mockup's contents line; the brand name is not
 *  a translated sentence, the RU mockup carries it verbatim) — and the
 *  counts alone when the fact is null: the segment is never drawn half, no
 *  version is invented. */
function contentsValue(library: { readonly version: string | null; readonly chatCount: number; readonly characterCount: number }, t: TFunc): string {
	const counts = t("settings_data_open_counts", { chats: library.chatCount, characters: library.characterCount });
	return library.version === null ? counts : `Vibe Tavern ${library.version} · ${counts}`;
}

/** One preview point row (the mockup's ul.pts): one sentence per row. */
function PointRow({ text }: { text: string }) {
	return <li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">{text}</li>;
}

/** The stage's internal states. `confirming` rides the preview state so the
 *  confirm button's disabled shape is per-dialog (the binding is one-shot:
 *  after ANY settled answer the preview cannot confirm again). */
type OpenPreviewState =
	| { readonly kind: "inspecting" }
	| { readonly kind: "refused"; readonly refusal: DataDirectoryRefusal }
	| { readonly kind: "empty" }
	| {
			readonly kind: "preview";
			readonly answer: Extract<DataDirectoryInspectAnswer, { status: "inspected"; action: "connect" }>;
			readonly confirming: boolean;
	  }
	/** The staged switch rides its operation id — the frame's cancel sends
	 *  the switch cancel by it (DS-13.6). */
	| { readonly kind: "staged"; readonly operationId: string }
	| { readonly kind: "confirmRefused"; readonly refusal: DataDirectoryRefusal };

interface OpenPreviewStageProps {
	/** The folder the stage previews — inspected with the CONNECT action on
	 *  mount; never re-picked inside. */
	readonly folderPath: string;
	/** Whether VIBE_TAVERN_DATA_DIR sets the data folder (the staged frame's
	 *  override sentence; the caller's capability read is the source). */
	readonly override: boolean;
	/** The empty frame's `settings_data_open_empty_move_here`: hands the
	 *  folder to the caller's move preview (part 3's open journey passes its
	 *  move journey's entry; the move journey passes its own preview
	 *  opener). */
	readonly onMoveHere: (folderPath: string) => void;
	/** The frames' way back to the caller's picker (the mockup's Back
	 *  button, and the empty frame's choose-another): the caller closes the
	 *  stage and re-opens its own pick — nothing has happened. */
	readonly onPickAgain: () => void;
	/** Close the stage — nothing has happened (both locations untouched). */
	readonly onClose: () => void;
	/** The connect confirm's acceptance — the staged switch rides the
	 *  caller's operation lifecycle ({operationId} pollable by id). */
	readonly onStaged: (answer: { operationId: string }) => void;
	/** The staged frame's settled cancel (DS-13.6) — the caller re-reads the
	 *  capability or the status (the section's one re-read seam); the stage
	 *  closes right after it. Optional: a caller without the re-read seam
	 *  omits it — the cancel still closes the stage. */
	readonly onSwitchCancelled?: () => void;
}

/**
 * The open preview stage, rendered over its own modal. The dialog is up
 * from the first frame (a spinner while the inspection runs — the restore
 * display's waiting shape); every settled state renders inside the same
 * panel, so the folder the user picked never leaves the screen.
 */
export function OpenPreviewStage({
	folderPath,
	override,
	onMoveHere,
	onPickAgain,
	onClose,
	onStaged,
	onSwitchCancelled,
}: OpenPreviewStageProps) {
	const { t, locale } = useT();
	const [state, setState] = useState<OpenPreviewState>({ kind: "inspecting" });
	// The inspection's attempt counter — the refusal frames' code actions
	// (try again / retry / check again) re-run the CONNECT inspection for a
	// fresh binding through it; the stage still inspects once per mount on
	// its own.
	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const answer = await inspectDataDirectory({ action: "connect", path: folderPath });
			if (cancelled) return;
			if (answer === null) {
				// The inspection itself could not be read (the seam's null
				// contract) — nothing arrived to name or to show. The stage closes
				// the way a cancelled chooser does: nothing happened, both
				// locations untouched.
				onClose();
				return;
			}
			if (answer.status === "refused") {
				setState({ kind: "refused", refusal: answer.refusal });
				return;
			}
			// The stage asked for the connect inspection; any other action's
			// arm in the answer is not ours to render — the stage closes the
			// way a cancelled chooser does, nothing has happened.
			if (answer.action !== "connect") {
				onClose();
				return;
			}
			if (answer.kind === "empty" || answer.kind === "unrelated-contents") {
				setState({ kind: "empty" });
				return;
			}
			setState({ kind: "preview", answer, confirming: false });
		})();
		return () => {
			cancelled = true;
		};
		// The stage inspects once per mount AND once per re-inspection (the
		// refusal frames' way-forward actions) — the folder is fixed by the
		// prop and the callbacks are the caller's stable handlers.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [folderPath, attempt]);

	/** The refusal frames' code action: the same folder re-inspected — a
	 *  fresh CONNECT inspection and binding. */
	const reinspect = (): void => {
		setState({ kind: "inspecting" });
		setAttempt((count) => count + 1);
	};

	/** The refusal frame's way forward — the mockup's section 3: Back on
	 *  every refusal (the caller's picker again; the unavailable panel
	 *  spells it choose-another and puts its Retry first), plus the
	 *  code's own action where its sentence names one. Both end in the same
	 *  two places: the caller's picker, or this folder re-inspected. */
	const refusalActions = (refusal: DataDirectoryRefusal): readonly { readonly key: Parameters<TFunc>[0]; readonly onClick: () => void }[] => {
		const back: Parameters<TFunc>[0] = refusal.code === "folder_unavailable" ? "settings_data_choose_another" : "back";
		const extra: Parameters<TFunc>[0] | null =
			refusal.code === "folder_in_use"
				? "settings_data_try_again"
				: refusal.code === "folder_unavailable"
					? "retry"
					: refusal.code === "folder_changed"
						? "settings_data_check_again"
						: null;
		if (extra === null) return [{ key: back, onClick: onPickAgain }];
		const backAction = { key: back, onClick: onPickAgain };
		const extraAction = { key: extra, onClick: reinspect };
		return refusal.code === "folder_unavailable" ? [extraAction, backAction] : [backAction, extraAction];
	};

	// The connect confirm: the preview's ONE binding, sent once — the flag
	// disables the button while the request waits, and a settled answer
	// leaves the preview state for the staged/refused one, so a second send
	// is impossible from this dialog (the duplicate-confirmation law).
	const onConfirm = async (): Promise<void> => {
		if (state.kind !== "preview" || state.confirming) return;
		setState({ ...state, confirming: true });
		const outcome = await confirmDataDirectory({ previewId: state.answer.previewId });
		if (outcome.kind === "accepted") {
			// The staged arm carries the operation id — the frame's cancel sends
			// the switch cancel by it (DS-13.6).
			setState({ kind: "staged", operationId: outcome.operationId });
			onStaged({ operationId: outcome.operationId });
			return;
		}
		if (outcome.kind === "refused") {
			setState({ kind: "confirmRefused", refusal: outcome.refusal });
			return;
		}
		// `failed` — no answer this build could trust; the binding is consumed
		// either way, so the preview cannot confirm. The refusal body carries
		// no code to name — the close action is the way out (nothing has
		// happened; the caller can reopen the folder freshly).
		setState({ kind: "confirmRefused", refusal: { code: "preview_unknown" } });
	};

	return (
		<Modal open={true} onClose={onClose} overlayClassName="z-[700]" hideOverlay>
			<div className={STAGE_PANEL_CLS}>
				{state.kind === "inspecting" && (
					<div className="flex items-center justify-center gap-2.5 py-4">
						<span aria-hidden="true" className="h-3 w-3 animate-spin rounded-full border-2 border-accent border-t-transparent" />
					</div>
				)}
				{(state.kind === "refused" || state.kind === "confirmRefused") && (
					<StageRefusalBody
						refusal={state.refusal}
						actions={refusalActions(state.refusal).map((action) => ({ label: t(action.key), onClick: action.onClick }))}
					/>
				)}
				{state.kind === "empty" && (
					<div className="flex min-w-0 flex-col gap-4">
						<div className="break-words text-[calc(var(--ui-fs)+2px)] leading-6 font-medium text-t1">
							{t("settings_data_open_empty_title")}
						</div>
						<div className="break-words text-[calc(var(--ui-fs)-1px)] leading-[1.55] text-t3">
							{t("settings_data_open_empty_body")}
						</div>
						<div className="flex flex-wrap justify-center gap-2.5">
							{/* The way back is choose-another — the mockup's empty
								frame offers the next folder, not a bare dismissal. */}
							<button type="button" className={STAGE_CANCEL_CLS} onClick={onPickAgain}>
								{t("settings_data_choose_another")}
							</button>
							<button
								type="button"
								className={STAGE_PRIMARY_CLS}
								onClick={() => {
									onClose();
									onMoveHere(folderPath);
								}}
							>
								{t("settings_data_open_empty_move_here")}
							</button>
						</div>
					</div>
				)}
				{state.kind === "preview" && (
					<div className="flex min-w-0 flex-col gap-4">
						<div className="break-words text-[calc(var(--ui-fs)+2px)] leading-6 font-medium text-t1">
							{t("settings_data_open_preview_title")}
						</div>
						<div className="flex min-w-0 flex-col gap-1.5">
							<FactRow label={t("settings_data_open_folder")} value={state.answer.target.real} />
							{state.answer.library !== null && (
								<>
									<FactRow
										label={t("settings_data_open_contents")}
										value={contentsValue(state.answer.library, t)}
									/>
									{state.answer.library.lastActivityAt !== null && (
										<FactRow
											label={t("settings_data_open_last_changed")}
											// The date is the interface language's own spelling —
											// the locale chooses the format, never a hand-written
											// one.
											value={new Date(state.answer.library.lastActivityAt).toLocaleString(locale)}
										/>
									)}
								</>
							)}
						</div>
						<ul className="flex min-w-0 flex-col gap-1">
							<PointRow text={t("settings_data_open_no_copy")} />
							<PointRow text={t("settings_data_open_own_state")} />
							<PointRow text={t("settings_data_open_restarts")} />
							{state.answer.library?.schemaOlder === true && (
								// The upgrade note — an upgrade notice, not a refusal
								// (the contract's own doc); the mockup draws it as the
								// quieter info tone, a step down from the points above.
								<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t3">
									{t("settings_data_open_older_note")}
								</li>
							)}
						</ul>
						<div className="flex flex-wrap justify-center gap-2.5">
							<button type="button" className={STAGE_CANCEL_CLS} onClick={onClose}>
								{t("cancel")}
							</button>
							<button type="button" className={STAGE_PRIMARY_CLS} disabled={state.confirming} onClick={() => void onConfirm()}>
								{t("settings_data_open_confirm")}
							</button>
						</div>
					</div>
				)}
				{state.kind === "staged" && (
					<StagedSwitchFrame
						path={folderPath}
						override={override}
						operationId={state.operationId}
						onCancelled={() => {
							// The cancel settled — the caller re-reads the capability or
							// the status, and the stage closes: the block's ordinary
							// state again (the DS-13.6 notes' law).
							onSwitchCancelled?.();
							onClose();
						}}
					/>
				)}
			</div>
		</Modal>
	);
}

/** The refusal body inside the stage panel: the title, the mapped sentence,
 *  the hint when the code carries one, and the caller's actions. Exported —
 *  the move journey's refused pick and refused confirm render this ONE
 *  body, never a fork. `titleKey` names the frame's title sentence — the
 *  open preview's own by default, the portable journey's refused title for
 *  its frames (part 4; the sentence stays ui-texts', only the slot moves). */
export function StageRefusalBody({
	refusal,
	actions,
	titleKey,
}: {
	refusal: DataDirectoryRefusal;
	actions: readonly { readonly label: string; readonly onClick: () => void }[];
	readonly titleKey?: Parameters<TFunc>[0];
}) {
	const { t } = useT();
	const sentenceKey = INSPECTION_REFUSAL_KEYS[refusal.code];
	const hint = refusalHint(refusal);
	return (
		<div className="flex min-w-0 flex-col gap-3">
			<div className="flex items-start gap-2.5">
				<span aria-hidden="true" className="mt-0.5 text-t2">
					<Icons.alert />
				</span>
				<div className="min-w-0">
					<div className="break-words text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">
						{t(titleKey ?? "settings_data_open_refused_title")}
					</div>
					{sentenceKey !== undefined && (
						<div className="mt-1 break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t(sentenceKey, refusalSentenceParams(refusal))}</div>
					)}
					{hint !== null && <div className="mt-1 break-words text-[calc(var(--ui-fs)-2px)] text-t3">{t(hint.key, hint.params)}</div>}
				</div>
			</div>
			<div className="flex flex-wrap justify-center gap-2.5">
				{actions.map((action) => (
					<button key={action.label} type="button" className={STAGE_CANCEL_CLS} onClick={action.onClick}>
						{action.label}
					</button>
				))}
			</div>
		</div>
	);
}
