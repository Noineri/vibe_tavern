/**
 * The portable-copy journey (DS-13 part 4, DATA_DIRECTORY_SWITCH_PLAN wave
 * 4 — plan lines 128–129, the mockup's sections 4 and 8, the block's
 * `settings_data_location_portable` action): pick → inspect → preview →
 * confirm → progress → the terminal outcomes, every sentence ui-texts.json
 * verbatim.
 *
 * fork #1 of data-folder-move-flow.tsx (the copy family's shared skeleton —
 * see the source's header): the same pick → inspect → preview → confirm →
 * poll shape, the sessionStorage status restore and the refused frame over
 * the ONE StageRefusalBody, over the portable arm's own facts and frames.
 * Named deviations from the source:
 * - the preview states the COPY's facts (the program/data halves of the
 *   required line, the free room, the carried/excluded/private/independent
 *   points) and — the owner's decision of 2026-12-27, the mockup's section
 *   8 — the block «What stays in the original library» when the copy's
 *   inventory leaves backups behind: its title, its sentence, one line per
 *   file (the path and the reason's sentence). Nothing is refused and
 *   nothing is deleted: the user confirms the preview as always.
 * - the progress panel has NO stop: a portable operation refuses its own
 *   cancellation (`operation_not_cancellable`, the wiring's law — the
 *   assembly is not a switch, and no stop sentence exists), and the
 *   `stopped` terminal cannot arrive; the poll answers `completed` or
 *   `failed`, and `unknown` stands the panel down quietly.
 * - NO finalizing hold: the assembly never stages a switch (restartRequired
 *   false — the source stays), and the lead sentence promises the page can
 *   be closed.
 * - the done screen (the mockup's `settings_data_portable_done_title` frame): the folder
 *   line and — when backups stayed behind — the done left-behind line, and
 *   `settings_data_portable_open_copy` through `openPath`. The opened
 *   folder is the published package's own: the live session knows it from
 *   the confirmed preview binding (`target.real`); a done screen restored
 *   after reopening settings reads it from the completed status'
 *   `publishedLocation` — unknown until the DS-12.5 server part sends it,
 *   and while unknown the button is not drawn (there is nothing to open).
 * - the failed screen: the title with the agreed cause, the cause's hint
 *   (the copy family's ONE hint table, imported from the source), the
 *   «current install is unchanged» body, «Try again» re-inspecting the
 *   same folder.
 */

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import type { TFunc } from "../../../i18n/context.js";
import type {
	DataDirectoryInspectAnswer,
	DataDirectoryLeftBehindBackup,
	DataDirectoryOperationStatusAnswer,
	DataDirectoryRefusal,
} from "@vibe-tavern/api-contracts";
import {
	confirmDataDirectory,
	inspectDataDirectory,
	readDataDirectoryOperationStatus,
} from "../../../api/data-directory-api.js";
import { openPath } from "../../../api/system-api.js";
import { openNativeDialog, type NativeDialogResult } from "../../../api/import-api.js";
import { DataFolderPickFrame } from "./data-folder-pick-frame.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { formatGroupedNumber } from "../../../lib/format-grouped-number.js";
import { Icons } from "../../shared/icons.js";
import { Modal } from "../../shared/Modal.js";
import { DestructiveConfirmModal } from "../../shared/destructive-confirm-modal.js";
import { RESTORE_PROGRESS_POLL_INTERVAL_MS } from "./restore-progress.js";
import { compactActionCls } from "./section-chrome.js";
import { refusalSentenceParams, StageRefusalBody, STAGE_PANEL_CLS } from "./data-folder-open-preview.js";
import { moveFailureHint } from "./data-folder-move-flow.js";

/** Where the in-flight operation's id lives across settings reopenings (and
 *  page reloads of the same tab): sessionStorage — the journey is per-tab,
 *  and a stale id dies with the tab instead of lingering forever. The
 *  target rides beside it (the live done screen's folder line). */
const PORTABLE_OPERATION_STORAGE_KEY = "vt-data-directory-portable-operation";

/** The stored shape — the operation id plus the target the copy publishes
 *  to (the preview binding's `target.real`; the failed screen's
 *  `settings_data_try_again` re-inspects it after a reopen). */
interface StoredPortableOperation {
	readonly operationId: string;
	readonly target: string;
}

function readStoredPortable(): StoredPortableOperation | null {
	try {
		const raw = sessionStorage.getItem(PORTABLE_OPERATION_STORAGE_KEY);
		if (raw === null) return null;
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			typeof (parsed as Record<string, unknown>).operationId === "string" &&
			typeof (parsed as Record<string, unknown>).target === "string"
		) {
			const record = parsed as Record<string, string>;
			return { operationId: record.operationId, target: record.target };
		}
		return null;
	} catch {
		return null;
	}
}

function storePortableOperation(stored: StoredPortableOperation): void {
	try {
		sessionStorage.setItem(PORTABLE_OPERATION_STORAGE_KEY, JSON.stringify(stored));
	} catch {
		// A privacy mode refused the write — the journey still runs; only the
		// across-reopen restore is lost.
	}
}

function clearStoredPortable(): void {
	try {
		sessionStorage.removeItem(PORTABLE_OPERATION_STORAGE_KEY);
	} catch {
		// Same privacy-mode contract as the write above.
	}
}

/** The three steps in the contract's phase order (data-directory-schema.ts's
 *  mapping doc: `program` ← program-staged, `data` ← data-staged, `verify` ←
 *  rechecked/publishing/published) — the ONE phase→sentence mapping and the
 *  ONE order the panel derives done/running/waiting from. A portable never
 *  reports the move phases. */
const PORTABLE_STEP_ORDER = ["program", "data", "verify"] as const;
const PORTABLE_STEP_KEYS: Readonly<Record<(typeof PORTABLE_STEP_ORDER)[number], Parameters<TFunc>[0]>> = {
	program: "settings_data_portable_step_program",
	data: "settings_data_portable_step_data",
	verify: "settings_data_portable_step_verify",
};

/** The failed title's {cause} slot — the copy family's agreed causes; the
 *  five copy causes ride the move cause sentences (the contract's own doc:
 *  the codes serve both failed titles), and the program's own refusal at
 *  operation time maps to `program_unverified`, whose sentence the failure
 *  screen reads (the contract's own doc). Since DS-13.5 the data staging's
 *  own mints at operation time — the copy walk's unmappable offender and
 *  the unreadable newer stamp — ride their agreed sentences too
 *  (`unmappable_path`'s {path} through refusalSentenceParams at the
 *  title). A station code (a coordination refusal at operation time) has
 *  no agreed sentence, so the slot rides empty rather than an invented
 *  word (the empty-fact precedent), and the state goes to the report's
 *  owner questions. */
export const PORTABLE_FAILURE_CAUSE_KEYS: Readonly<Record<string, Parameters<TFunc>[0]>> = {
	disk_full: "settings_data_move_cause_disk_full",
	drive_removed: "settings_data_move_cause_drive_removed",
	files_changed: "settings_data_move_cause_files_changed",
	checksum: "settings_data_move_cause_checksum",
	access: "settings_data_move_cause_access",
	program_unverified: "settings_data_portable_refused_program_unverified",
	unmappable_path: "settings_data_refused_unmappable_path",
	newer_stamp_unreadable: "settings_data_refused_newer_stamp",
};

/** The left-behind block's reason sentences — the contract's three reason
 *  values mapped to their agreed sentences (the supervisor's part-4 note;
 *  a code the contract sends with no sentence here would be an owner
 *  question — the enum carries exactly these three). */
const LEFT_BEHIND_REASON_KEYS: Readonly<Record<DataDirectoryLeftBehindBackup["reason"], Parameters<TFunc>[0]>> = {
	unrecognized_backup_file: "settings_data_portable_left_behind_reason_unrecognized",
	unverifiable_backup_archive: "settings_data_portable_left_behind_reason_unverifiable",
	backup_archive_access_material: "settings_data_portable_left_behind_reason_access_material",
};

/** The portable arm's inspected answer. */
type PortableInspected = Extract<DataDirectoryInspectAnswer, { status: "inspected"; action: "portable" }>;
/** The lifecycle's running answer. */
type PortableRunning = Extract<DataDirectoryOperationStatusAnswer, { status: "running" }>;

/** The journey's stages. */
type PortableFlowState =
	| { readonly kind: "idle" }
	/** The native chooser answered unavailable (DS-13.6): the local pick
	 *  frame — this journey's own title, a path field on the shared
	 *  TextInput, the confirm that inspects the typed path. */
	| { readonly kind: "pick" }
	/** A refused inspection or confirm — the refusal frame (the portable
	 *  refused title over the ONE body). `retry` names the way forward:
	 *  `settings_data_choose_another` re-opens the picker,
	 *  `settings_data_check_again` re-inspects the same folder. */
	| { readonly kind: "refused"; readonly refusal: DataDirectoryRefusal; readonly target: string | null; readonly retry: "pick" | "reinspect" }
	/** The portable preview dialog up. */
	| { readonly kind: "preview"; readonly answer: PortableInspected; readonly confirming: boolean }
	/** The confirmed assembly runs; the poll refreshes `status` every second.
	 *  `restored` — the panel re-armed from the stored id (a reopened
	 *  settings), so its terminal answers read their facts from the wire,
	 *  never from a binding this session never saw. */
	| { readonly kind: "running"; readonly operationId: string; readonly target: string; readonly restored: boolean; readonly status: PortableRunning | null }
	/** The copy stands published at `path` (null when the session does not
	 *  know it — a restored screen whose status carries no
	 *  `publishedLocation` yet): the done screen draws the open-copy button
	 *  only when the folder is known. */
	| { readonly kind: "completed"; readonly path: string | null; readonly leftBehind: readonly DataDirectoryLeftBehindBackup[] }
	| {
			readonly kind: "failed";
			readonly refusal: DataDirectoryRefusal;
			readonly target: string;
	  };

/** What opens the journey: the block's portable action — a pick. */
export type DataFolderPortableRequest = { readonly kind: "pick" };

interface DataFolderPortableFlowProps {
	/** The section's pending request; the flow consumes it and reports back
	 *  through `onRequestConsumed` (the section owns the state — the move
	 *  journey's own law). */
	readonly request: DataFolderPortableRequest | null;
	readonly onRequestConsumed: () => void;
}

export function DataFolderPortableFlow({ request, onRequestConsumed }: DataFolderPortableFlowProps) {
	const { t, locale } = useT();
	const [state, setState] = useState<PortableFlowState>({ kind: "idle" });

	// The restore read: a stored operation id re-arms the running panel on
	// mount — the status restore after the settings are reopened (the move
	// journey's own law). No capability read: no portable screen carries the
	// override line (the copy is independent of where the variable points).
	useEffect(() => {
		const stored = readStoredPortable();
		if (stored !== null) {
			setState({ kind: "running", operationId: stored.operationId, target: stored.target, restored: true, status: null });
		}
	}, []);

	// The lifecycle poll — the move journey's own shape, one ask at a time,
	// the first ask immediate. The effect arms ONCE per running episode (the
	// id is the dependency), and every update lands through a functional
	// setState. Terminal answers move the journey off `running`; `unknown`
	// (the process restarted) stands the panel down quietly. `stopped`
	// cannot arrive for a portable operation — the wiring refuses its
	// cancellation by name — and one that somehow did would stand the panel
	// down the same quiet way rather than invent a sentence.
	const runningOperationId = state.kind === "running" ? state.operationId : null;
	useEffect(() => {
		if (runningOperationId === null) return;
		const operationId = runningOperationId;
		let cancelled = false;
		const poll = async (): Promise<void> => {
			const answer = await readDataDirectoryOperationStatus({ operationId });
			if (cancelled || answer === null) return;
			if (answer.status === "running") {
				setState((prev) => (prev.kind === "running" && prev.operationId === operationId ? { ...prev, status: answer } : prev));
				return;
			}
			if (answer.status === "unknown" || answer.status === "stopped") {
				clearStoredPortable();
				setState({ kind: "idle" });
				return;
			}
			if (answer.status === "completed") {
				// The done screen's folder: the LIVE session knows it from the
				// confirmed binding's target; a restored screen reads the wire's
				// `publishedLocation` — null (and no button) until DS-12.5 sends
				// it (the supervisor's ruling of 2026-12-27).
				const path =
					state.kind === "running" && !state.restored ? state.target : (answer.publishedLocation ?? null);
				clearStoredPortable();
				setState({ kind: "completed", path, leftBehind: answer.leftBehindBackups });
				return;
			}
			setState((prev) => (prev.kind === "running" ? { kind: "failed", refusal: answer.refusal, target: prev.target } : prev));
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		const schedule = (): void => {
			if (cancelled) return;
			timer = setTimeout(() => {
				void poll().finally(schedule);
			}, RESTORE_PROGRESS_POLL_INTERVAL_MS);
		};
		void poll().finally(schedule);
		return () => {
			cancelled = true;
			if (timer !== undefined) clearTimeout(timer);
		};
		// The restored flag is read through the state at the completed arm —
		// it is fixed for the episode (set at mount/confirm, never after).
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [state.kind, runningOperationId]);

	/** One folder's portable inspection. */
	const inspectFolder = async (folderPath: string): Promise<void> => {
		const answer = await inspectDataDirectory({ action: "portable", path: folderPath });
		if (answer === null) {
			// The inspection could not be read — nothing arrived to show; the
			// journey closes the way a cancelled chooser does.
			setState({ kind: "idle" });
			return;
		}
		if (answer.status === "refused") {
			setState({ kind: "refused", refusal: answer.refusal, target: folderPath, retry: "pick" });
			return;
		}
		// The flow asked for the portable inspection; any other action's arm
		// in the answer is not ours to render — the journey closes, nothing
		// has happened.
		if (answer.action !== "portable") {
			setState({ kind: "idle" });
			return;
		}
		setState({ kind: "preview", answer, confirming: false });
	};

	// The block's portable action: the native inspection. A chooser that
	// cancelled, is unavailable, or errored performs no work (the recovery
	// surface's `no_selection` law for the same seam) — both locations stand
	// untouched.
	const pickAndInspect = async (): Promise<void> => {
		let picked: NativeDialogResult;
		try {
			picked = await openNativeDialog();
		} catch {
			toast.error(t("settings_data_location_failed"));
			return;
		}
		if ("path" in picked) {
			await inspectFolder(picked.path);
			return;
		}
		// The dialog is unavailable on this launch (DS-13.6): the local pick
		// frame stands in — its own title, a typed path inspected. A chooser
		// that cancelled or errored still performs no work (the fall-through).
		if ("available" in picked) setState({ kind: "pick" });
	};

	// The section's pending request, consumed once.
	useEffect(() => {
		if (request === null) return;
		onRequestConsumed();
		void pickAndInspect();
		// The request object IS the trigger; the handler reads only state
		// its closure may hold stale (none — the pick reads no state).
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [request]);

	// The preview's confirm — the binding leaves ONCE (the move journey's
	// own law: the flag disables the button while the request waits; every
	// settled answer leaves the preview state, so a second send is
	// impossible from the dialog).
	const onConfirmPortable = async (answer: PortableInspected): Promise<void> => {
		if (state.kind !== "preview" || state.confirming) return;
		setState({ ...state, confirming: true });
		const outcome = await confirmDataDirectory({ previewId: answer.previewId });
		if (outcome.kind === "accepted") {
			const target = answer.target.real;
			storePortableOperation({ operationId: outcome.operationId, target });
			setState({ kind: "running", operationId: outcome.operationId, target, restored: false, status: null });
			return;
		}
		if (outcome.kind === "refused") {
			setState({ kind: "refused", refusal: outcome.refusal, target: answer.target.real, retry: "reinspect" });
			return;
		}
		// `failed` — no trustworthy answer; the binding is consumed either
		// way. The refusal frame renders the station's empty-sentence shape
		// (preview_unknown names nothing on any screen).
		setState({ kind: "refused", refusal: { code: "preview_unknown" }, target: answer.target.real, retry: "reinspect" });
	};

	// The done screen's `settings_data_portable_open_copy`: open the published package's
	// folder through the open-path seam — the About open's exact failure
	// idiom (the block's own open button).
	const onOpenCopy = async (folderPath: string): Promise<void> => {
		try {
			const result = await openPath(folderPath);
			if (!("opened" in result)) toast.error(t("settings_about_open_data_dir_failed"));
		} catch {
			toast.error(t("settings_about_open_data_dir_failed"));
		}
	};

	const dismissTerminal = (): void => {
		clearStoredPortable();
		setState({ kind: "idle" });
	};

	// The dialog-unavailable pick frame (DS-13.6): the typed path is
	// inspected; cancel leaves with nothing done — the cancelled chooser's
	// own law.
	if (state.kind === "pick") {
		return (
			<DataFolderPickFrame
				titleKey="settings_data_portable_pick_title"
				onConfirm={(folderPath) => {
					setState({ kind: "idle" });
					void inspectFolder(folderPath);
				}}
				onCancel={() => setState({ kind: "idle" })}
			/>
		);
	}

	// Idle renders nothing — the section's flow slot is empty until the
	// block's action opens a stage.
	if (state.kind === "idle") return null;

	// The running panel (the move journey's own family — the restore
	// panel's shape): spinner, lead, the three steps with the counter on the
	// running row. No stop: a portable operation refuses its own
	// cancellation (the wiring's law), and no stop sentence exists.
	if (state.kind === "running") {
		const currentPhase = state.status?.phase ?? null;
		// The wire's phase union names the move phases too; a portable never
		// reports them (the schema's own doc), and one that did would find no
		// step in the order — the panel then runs no row rather than a wrong
		// one.
		const isPortablePhase = (phase: string): phase is (typeof PORTABLE_STEP_ORDER)[number] =>
			(PORTABLE_STEP_ORDER as readonly string[]).includes(phase);
		const currentIdx = currentPhase !== null && isPortablePhase(currentPhase) ? PORTABLE_STEP_ORDER.indexOf(currentPhase) : -1;
		const counters = state.status !== null && state.status.filesTotal !== null;
		return (
			<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2.5">
						<span aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent" />
						<span className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t1">{t("settings_data_portable_progress_lead")}</span>
					</div>
					<ol className="mt-1.5 flex min-w-0 flex-col gap-0.5">
						{PORTABLE_STEP_ORDER.map((phase, index) => {
							const isRunning = index === currentIdx;
							const isDone = currentIdx >= 0 && index < currentIdx;
							return (
								<li key={phase} className="flex min-w-0 items-baseline gap-1.5">
									{isDone && (
										<span aria-hidden="true" className="shrink-0 text-accent-t">
											<Icons.Check />
										</span>
									)}
									<span
										className={`min-w-0 break-words text-[calc(var(--ui-fs)-2px)] ${isRunning ? "text-t1" : isDone ? "text-t2" : "text-t3"}`}
									>
										{t(PORTABLE_STEP_KEYS[phase])}
									</span>
									{isRunning && counters && (
										<span
											aria-hidden="true"
											className="shrink-0 tabular-nums text-[calc(var(--ui-fs)-3px)] text-t3"
										>
											{t("settings_data_restore_progress_files", {
												count: state.status?.filesTotal ?? 0,
												done: formatGroupedNumber(state.status?.filesDone ?? 0, locale),
												total: formatGroupedNumber(state.status?.filesTotal ?? 0, locale),
											})}
										</span>
									)}
								</li>
							);
						})}
					</ol>
				</div>
			</div>
		);
	}

	// The done panel (the mockup's Done frame): the check, the title,
	// the folder line (the {path} rides empty while the session does not
	// know the folder — a restored screen before DS-12.5 sends the wire
	// fact), the left-behind line when backups stayed behind, the
	// open-copy action when the folder is known, and the Close that returns
	// to the block (the frame draws no dismiss — the panel's own chrome,
	// the move journey's stopped panel's rule).
	if (state.kind === "completed") {
		return (
			<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
				<span aria-hidden="true" className="mt-0.5 text-accent-t">
					<Icons.Check />
				</span>
				<div className="min-w-0 flex-1">
					<div className="break-words text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t("settings_data_portable_done_title")}</div>
					<div className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-t2">
						{t("settings_data_portable_done_body", { path: state.path ?? "" })}
					</div>
					{state.leftBehind.length > 0 && (
						<div className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">
							{t("settings_data_portable_done_left_behind")}
						</div>
					)}
					<div className="mt-2 flex flex-wrap gap-2">
						{state.path !== null && (
							<button type="button" className={compactActionCls} onClick={() => void onOpenCopy(state.path as string)}>
								<Icons.folder />
								{t("settings_data_portable_open_copy")}
							</button>
						)}
						<button type="button" className={compactActionCls} onClick={dismissTerminal}>
							{t("close")}
						</button>
					</div>
				</div>
			</div>
		);
	}

	// The failed panel: the title with the agreed cause, its hint (the copy
	// family's ONE hint table — `program_unverified` has none: its sentence
	// itself carries the next step), the «current install is unchanged»
	// body, and the way forward — `settings_data_try_again` re-inspects the
	// same folder (a fresh binding), `close` returns to the block. The
	// failed answer's `partialCopyPath` has no portable sentence (the
	// agreed file carries ONE body for the portable failure — the source
	// stays, whatever remained at the target is named by no agreed word),
	// so the fact rides unrendered rather than an invented line.
	if (state.kind === "failed") {
		const causeKey = PORTABLE_FAILURE_CAUSE_KEYS[state.refusal.code];
		const hint = moveFailureHint(state.refusal);
		return (
			<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
				<span aria-hidden="true" className="mt-0.5 text-t2">
					<Icons.alert />
				</span>
				<div className="min-w-0 flex-1">
					<div className="break-words text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">
						{t("settings_data_portable_failed_title", { cause: causeKey === undefined ? "" : t(causeKey, refusalSentenceParams(state.refusal)) })}
					</div>
					{hint !== null && <div className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t(hint.key, hint.params)}</div>}
					<div className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_portable_failed_body")}</div>
					<div className="mt-2 flex flex-wrap gap-2">
						<button type="button" className={compactActionCls} onClick={() => void inspectFolder(state.target)}>
							{t("settings_data_try_again")}
						</button>
						<button type="button" className={compactActionCls} onClick={dismissTerminal}>
							{t("close")}
						</button>
					</div>
				</div>
			</div>
		);
	}

	// The refusal frame (a refused inspection or confirm): the ONE
	// StageRefusalBody under the portable refused title, with the code's
	// way forward — `settings_data_choose_another` (the picker again) or
	// `settings_data_check_again` (the same folder re-inspected) — and
	// `close`.
	if (state.kind === "refused") {
		const retryLabel = state.retry === "pick" ? t("settings_data_choose_another") : t("settings_data_check_again");
		const retryAction = (): void => {
			setState({ kind: "idle" });
			if (state.retry === "pick") void pickAndInspect();
			else if (state.target !== null) void inspectFolder(state.target);
		};
		return (
			<Modal open={true} onClose={() => setState({ kind: "idle" })} overlayClassName="z-[700]" hideOverlay>
				<div className={STAGE_PANEL_CLS}>
					<StageRefusalBody
						refusal={state.refusal}
						titleKey="settings_data_portable_refused_title"
						actions={[
							{ label: retryLabel, onClick: retryAction },
							{ label: t("close"), onClick: () => setState({ kind: "idle" }) },
						]}
					/>
				</div>
			</Modal>
		);
	}

	// The portable preview dialog: the copy's facts and sentences (the
	// mockup's section 4), the left-behind block when the inventory leaves
	// backups behind (section 8 — after the size facts, before the carry
	// points), cancel + the one confirm.
	const preview = state.answer;
	return (
		<DestructiveConfirmModal
			tone="calm"
			title={t("settings_data_portable_preview_title", { path: preview.target.real })}
			body={
				<div className="text-left">
					<div className="flex min-w-0 flex-col gap-1.5">
						<div className="break-words text-[calc(var(--ui-fs)-2px)] text-t1">
							{t("settings_data_portable_required", {
								size: formatBytes(preview.requiredBytes),
								program: formatBytes(preview.programBytes),
								data: formatBytes(preview.dataBytes),
							})}
						</div>
						{preview.freeBytes !== null && (
							<div className="flex flex-wrap items-baseline gap-x-2">
								<span className="shrink-0 text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_portable_free")}</span>
								<span className="min-w-0 flex-1 break-words text-[calc(var(--ui-fs)-2px)] text-t1">
									{formatBytes(preview.freeBytes)}
								</span>
							</div>
						)}
					</div>
					{preview.leftBehindBackups.length > 0 && (
						<div className="mt-2 flex min-w-0 flex-col gap-1">
							<div className="break-words text-[calc(var(--ui-fs)-2px)] font-semibold text-t1">
								{t("settings_data_portable_left_behind_title")}
							</div>
							<div className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">
								{t("settings_data_portable_left_behind_body")}
							</div>
							<ul className="flex min-w-0 flex-col gap-1">
								{preview.leftBehindBackups.map((backup) => (
									<li key={backup.path} className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">
										{backup.path} — {t(LEFT_BEHIND_REASON_KEYS[backup.reason])}
									</li>
								))}
							</ul>
						</div>
					)}
					<ul className="mt-2 flex min-w-0 flex-col gap-1">
						<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_portable_carries")}</li>
						<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_portable_excludes")}</li>
						<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_portable_private")}</li>
						<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_portable_independent")}</li>
					</ul>
				</div>
			}
			confirmLabel={t("settings_data_portable_confirm")}
			confirmDisabled={state.confirming}
			onConfirm={() => void onConfirmPortable(preview)}
			onCancel={() => setState({ kind: "idle" })}
		/>
	);
}
