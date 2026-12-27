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
 */

import { useEffect, useState } from "react";
import { useT } from "../../../i18n/context.js";
import type { TFunc } from "../../../i18n/context.js";
import type { DataDirectoryInspectAnswer, DataDirectoryRefusal } from "@vibe-tavern/api-contracts";
import { confirmDataDirectory, inspectDataDirectory } from "../../../api/data-directory-api.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { cn } from "../../../lib/cn.js";
import { Icons } from "../../shared/icons.js";
import { Modal } from "../../shared/Modal.js";
import { SECONDARY_OUTLINE_CORE } from "../../shared/destructive-confirm-modal.js";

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
 *  to press). The primary is exported beside the panel for the move flow's
 *  refusal frame's `settings_data_choose_another` /
 *  `settings_data_check_again`. */
const STAGE_CANCEL_CLS = cn(SECONDARY_OUTLINE_CORE, "h-8 px-3.5 text-[calc(var(--ui-fs)-1px)] text-t3 duration-150 hover:text-t1");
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
};

/** The sentence's named facts: `newer_version` fills {version} — null
 *  today (the fact's producer is unset, the contract's own doc), and an
 *  empty spelling rides instead of a crash, the backupRefusalParams
 *  precedent. Every other mapped key takes no facts. */
export function refusalSentenceParams(refusal: DataDirectoryRefusal): Record<string, string> | undefined {
	if (refusal.code === "newer_version") return { version: refusal.version ?? "" };
	return undefined;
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
 */
export function StagedSwitchFrame({ path, override }: { path: string; override: boolean }) {
	const { t } = useT();
	return (
		<div className="flex min-w-0 flex-col gap-1.5">
			<div className="break-words text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t("settings_data_switch_staged_title")}</div>
			<div className="break-words text-[calc(var(--ui-fs)-1px)] text-t2">{t("settings_data_switch_staged_body", { path })}</div>
			{override && (
				<div className="break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">{t("settings_data_switch_staged_override_body")}</div>
			)}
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
	| { readonly kind: "staged" }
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
	/** Close the stage — nothing has happened (both locations untouched). */
	readonly onClose: () => void;
	/** The connect confirm's acceptance — the staged switch rides the
	 *  caller's operation lifecycle ({operationId} pollable by id). */
	readonly onStaged: (answer: { operationId: string }) => void;
}

/**
 * The open preview stage, rendered over its own modal. The dialog is up
 * from the first frame (a spinner while the inspection runs — the restore
 * display's waiting shape); every settled state renders inside the same
 * panel, so the folder the user picked never leaves the screen.
 */
export function OpenPreviewStage({ folderPath, override, onMoveHere, onClose, onStaged }: OpenPreviewStageProps) {
	const { t, locale } = useT();
	const [state, setState] = useState<OpenPreviewState>({ kind: "inspecting" });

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
		// The stage inspects ONCE per mount — the folder is fixed by the prop
		// and the callbacks are the caller's stable handlers.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [folderPath]);

	// The connect confirm: the preview's ONE binding, sent once — the flag
	// disables the button while the request waits, and a settled answer
	// leaves the preview state for the staged/refused one, so a second send
	// is impossible from this dialog (the duplicate-confirmation law).
	const onConfirm = async (): Promise<void> => {
		if (state.kind !== "preview" || state.confirming) return;
		setState({ ...state, confirming: true });
		const outcome = await confirmDataDirectory({ previewId: state.answer.previewId });
		if (outcome.kind === "accepted") {
			setState({ kind: "staged" });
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
					<StageRefusalBody refusal={state.refusal} actions={[{ label: t("close"), onClick: onClose }]} />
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
							<button type="button" className={STAGE_CANCEL_CLS} onClick={onClose}>
								{t("cancel")}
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
										value={t("settings_data_open_counts", {
											chats: state.answer.library.chatCount,
											characters: state.answer.library.characterCount,
										})}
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
				{state.kind === "staged" && <StagedSwitchFrame path={folderPath} override={override} />}
			</div>
		</Modal>
	);
}

/** The refusal body inside the stage panel: the title, the mapped sentence,
 *  the hint when the code carries one, and the caller's actions. Exported —
 *  the move journey's refused pick and refused confirm render this ONE
 *  body, never a fork. */
export function StageRefusalBody({
	refusal,
	actions,
}: {
	refusal: DataDirectoryRefusal;
	actions: readonly { readonly label: string; readonly onClick: () => void }[];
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
					<div className="break-words text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t("settings_data_open_refused_title")}</div>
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
