/**
 * The move journey (DS-13 part 2, DATA_DIRECTORY_SWITCH_PLAN wave 4, plan
 * lines 130 and 132 — the block's `settings_data_location_move` action):
 * pick → inspect → preview → confirm → progress → the terminal outcomes,
 * every sentence ui-texts.json verbatim.
 *
 * - After the pick the preview describes the ACTUAL operation (line 130):
 *   from/to paths, the size, the required space with the disk's free room,
 *   the retained source (`_keeps_original`), the secrets carried
 *   (`_carries`), the active library's change (`_restarts`), and the
 *   dedicated child for a destination that holds other files (the
 *   corrections' item 3 — the subfolder sentence and the `_subfolder_new`
 *   suffix on the To row). A target that inspects as a recognized Vibe
 *   Tavern library renders the ONE open preview stage instead
 *   (data-folder-open-preview.tsx — the supervisor's ruling of 2026-12-27);
 *   the move binding for such a target is dropped, never confirmed.
 * - Confirmation consumes the preview binding ONCE (the button disables
 *   while the request waits, and every settled answer leaves the preview
 *   state — a second confirm is impossible from the dialog, and the server
 *   refuses a consumed id by name anyway).
 * - Progress (line 132): the same panel family as the restore's, the five
 *   steps in the contract's phase order (preparing → snapshot → copying →
 *   verifying → switching) derived from the polled phase — the ONE
 *   mapping below — with the copy row's counter reusing the restore
 *   progress files sentence (the corrections' reuse list). The stop button
 *   asks for the cancellation; the poll answers `stopped` when the domain
 *   honored it.
 * - Terminal outcomes: completed → the staged switch's frame (the ONE
 *   StagedSwitchFrame export; the app closes by itself — the corrections'
 *   item 2; DS-13.6 adds its «Cancel the switch» button — the switch cancel
 *   by the operation id, any settled outcome re-reading the capability and
 *   closing the panel); stopped → `settings_data_move_stopped_title`, both folders
 *   unchanged; failed → the title with the agreed cause, its hint, and the
 *   untouched/partial-remains fact, with `settings_data_try_again` (a fresh
 *   inspection of the same folder) and `close`.
 * - Status restore (line 132): the operation id rides sessionStorage, so a
 *   reopened settings section polls the same operation and the panel
 *   returns (the page can be closed — the lead sentence promises it). An
 *   `unknown` answer (the process restarted) stands the panel down quietly.
 * - The leave guard (line 132): the section's own counted holds arm it
 *   while the operation FINALIZES — the switching phase onward, through the
 *   completed staged switch (nothing to go back to while the switch stages
 *   and the app exits), released on stopped/failed. The preparing/copying/
 *   verifying phases hold nothing: the page can be closed freely.
 *
 * A pick the chooser cancelled (or could not open — `{cancelled}`,
 * `{available: false}`, `{error}`) performs no work, exactly the recovery
 * surface's `no_selection` mapping for the same native-dialog seam: the
 * journey closes and both locations stand untouched.
 *
 * DS-13 part 4 forks this family for the portable journey
 * (data-folder-portable-flow.tsx, fork #1): the same stage shapes — the
 * pick → inspect → preview → confirm → poll skeleton, the sessionStorage
 * restore, the refused frame over the ONE StageRefusalBody — over the
 * portable arm's own facts, steps and terminal outcomes (no staged switch,
 * no stop: a portable operation refuses its own cancellation). The failed
 * screen's hint mapping below is the family's ONE table — the portable
 * failed panel reads it from here, never a second spelling.
 */

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { useT } from "../../../i18n/context.js";
import type { TFunc } from "../../../i18n/context.js";
import type {
	DataDirectoryInspectAnswer,
	DataDirectoryOperationStatusAnswer,
	DataDirectoryRefusal,
} from "@vibe-tavern/api-contracts";
import {
	cancelDataDirectoryOperation,
	confirmDataDirectory,
	fetchDataDirectoryCapability,
	inspectDataDirectory,
	readDataDirectoryOperationStatus,
} from "../../../api/data-directory-api.js";
import { openNativeDialog, type NativeDialogResult } from "../../../api/import-api.js";
import { formatBytes } from "../../../lib/format-bytes.js";
import { formatGroupedNumber } from "../../../lib/format-grouped-number.js";
import { Icons } from "../../shared/icons.js";
import { Modal } from "../../shared/Modal.js";
import { DestructiveConfirmModal } from "../../shared/destructive-confirm-modal.js";
import { DataFolderPickFrame } from "./data-folder-pick-frame.js";
import { RESTORE_PROGRESS_POLL_INTERVAL_MS } from "./restore-progress.js";
import { compactActionCls } from "./section-chrome.js";
import {
	OpenPreviewStage,
	STAGE_PANEL_CLS,
	StageRefusalBody,
	StagedSwitchFrame,
	refusalSentenceParams,
} from "./data-folder-open-preview.js";

/** Where the in-flight operation's id lives across settings reopenings (and
 *  page reloads of the same tab): sessionStorage — the journey is per-tab,
 *  and a stale id dies with the tab instead of lingering forever. */
const MOVE_OPERATION_STORAGE_KEY = "vt-data-directory-move-operation";

/** The stored shape — the operation id plus the target it copies to (the
 *  failed screen's `settings_data_try_again` re-inspects it after a
 *  reopen). */
interface StoredMoveOperation {
	readonly operationId: string;
	readonly target: string;
}

function readStoredMove(): StoredMoveOperation | null {
	try {
		const raw = sessionStorage.getItem(MOVE_OPERATION_STORAGE_KEY);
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

function storeMoveOperation(stored: StoredMoveOperation): void {
	try {
		sessionStorage.setItem(MOVE_OPERATION_STORAGE_KEY, JSON.stringify(stored));
	} catch {
		// A privacy mode refused the write — the journey still runs; only the
		// across-reopen restore is lost.
	}
}

function clearStoredMove(): void {
	try {
		sessionStorage.removeItem(MOVE_OPERATION_STORAGE_KEY);
	} catch {
		// Same privacy-mode contract as the write above.
	}
}

/** The five steps in the contract's phase order (data-directory-schema.ts's
 *  mapping doc) — the ONE phase→sentence mapping and the ONE order the
 *  panel derives done/running/waiting from. */
const MOVE_STEP_ORDER = ["preparing", "snapshot", "copying", "verifying", "switching"] as const;
const MOVE_STEP_KEYS: Readonly<Record<(typeof MOVE_STEP_ORDER)[number], Parameters<TFunc>[0]>> = {
	preparing: "settings_data_move_step_preparing",
	snapshot: "settings_data_move_step_snapshot",
	copying: "settings_data_move_step_copying",
	verifying: "settings_data_move_step_verifying",
	switching: "settings_data_move_step_switching",
};

/** The failed title's {cause} slot — the five agreed causes, and since
 *  DS-13.5 the copy walk's own unmappable offender and the staging
 *  conflict's unreadable newer stamp (the operation's own mints — their
 *  agreed sentences ride the slot, `unmappable_path`'s {path} through
 *  refusalSentenceParams at the title); a station code (a coordination
 *  refusal at operation time) has no agreed sentence, so the slot rides
 *  empty rather than an invented word (the empty-fact precedent), and the
 *  state goes to the report's owner questions. */
export const MOVE_FAILURE_CAUSE_KEYS: Readonly<Record<string, Parameters<TFunc>[0]>> = {
	disk_full: "settings_data_move_cause_disk_full",
	drive_removed: "settings_data_move_cause_drive_removed",
	files_changed: "settings_data_move_cause_files_changed",
	checksum: "settings_data_move_cause_checksum",
	access: "settings_data_move_cause_access",
	unmappable_path: "settings_data_refused_unmappable_path",
	newer_stamp_unreadable: "settings_data_refused_newer_stamp",
};

/** The failed screen's hint sentence, when its cause has one — the
 *  disk-full hint's own numbers, null facts riding empty (the probe was
 *  refused). The copy family's ONE hint table: the portable failed panel
 *  imports it (fork #1's shared mapping — the cause codes and their hints
 *  serve both actions per the contract's own doc). */
export function moveFailureHint(refusal: DataDirectoryRefusal): { key: Parameters<TFunc>[0]; params?: Record<string, string> } | null {
	if (refusal.code === "disk_full") {
		return {
			key: "settings_data_move_hint_disk_full",
			params: {
				required: refusal.requiredBytes === null ? "" : formatBytes(refusal.requiredBytes),
				free: refusal.freeBytes === null ? "" : formatBytes(refusal.freeBytes),
			},
		};
	}
	if (refusal.code === "drive_removed") return { key: "settings_data_move_hint_drive_removed" };
	if (refusal.code === "files_changed") return { key: "settings_data_move_hint_files_changed" };
	if (refusal.code === "checksum") return { key: "settings_data_move_hint_checksum" };
	if (refusal.code === "access") return { key: "settings_data_move_hint_access" };
	return null;
}

/** The {drive} of `_keeps_original` — the volume the SOURCE sits on,
 *  spelled from the path itself (the wire carries no separate drive fact):
 *  a Windows drive root without the trailing separator (`C:`), the POSIX
 *  root elsewhere. Pure string work — the web bundle has no path module. */
function sourceDrive(sourcePath: string): string {
	const drive = /^[A-Za-z]:/.exec(sourcePath);
	return drive !== null ? drive[0] : "/";
}

/** The move arm's inspected answer. */
type MoveInspected = Extract<DataDirectoryInspectAnswer, { status: "inspected"; action: "move" }>;
/** The lifecycle's running answer. */
type MoveRunning = Extract<DataDirectoryOperationStatusAnswer, { status: "running" }>;

/** The journey's stages. */
type MoveFlowState =
	| { readonly kind: "idle" }
	/** The native chooser answered unavailable (DS-13.6): the local pick
	 *  frame — this journey's own title, a path field on the shared
	 *  TextInput, the confirm that inspects the typed path. */
	| { readonly kind: "pick" }
	/** A refused inspection or confirm — the refusal frame. `retry` names
	 *  the way forward the code's sentence offers: `settings_data_choose_another`
	 *  re-opens the picker, `settings_data_check_again` re-inspects the same
	 *  folder. */
	| { readonly kind: "refused"; readonly refusal: DataDirectoryRefusal; readonly target: string | null; readonly retry: "pick" | "reinspect" }
	/** The move preview dialog up (a non-library target). */
	| { readonly kind: "preview"; readonly answer: MoveInspected; readonly override: boolean; readonly confirming: boolean }
	/** The target is a recognized library — the ONE open preview stage. */
	| { readonly kind: "open"; readonly folder: string }
	/** The confirmed move runs; the poll refreshes `status` every second. */
	| { readonly kind: "running"; readonly operationId: string; readonly target: string; readonly status: MoveRunning | null; readonly cancelling: boolean }
	/** The copy stands published and the switch staged (the app closes by
	 *  itself); `pendingChoiceRefusal` names the copy-published-but-not-staged
	 *  edge — no agreed sentence exists for that state's own line (the
	 *  contract station-marks it), so the refusal's own sentence rides and
	 *  the state goes to the report's owner questions. `operationId` rides
	 *  from the poll's closure — the staged frame's cancel sends the switch
	 *  cancel by it (DS-13.6). */
	| {
			readonly kind: "completed";
			readonly operationId: string;
			readonly pendingLocation: string | null;
			readonly pendingChoiceRefusal: DataDirectoryRefusal | null;
	  }
	| { readonly kind: "stopped" }
	| {
			readonly kind: "failed";
			readonly refusal: DataDirectoryRefusal;
			readonly partialCopyPath: string | null;
			readonly target: string;
	  };

/** What opens the journey: the block's move action
 *  (`settings_data_location_move`, a pick) or a pre-picked folder — part 3's
 *  open journey hands its `settings_data_open_empty_move_here` folder
 *  straight here (the supervisor's ruling of 2026-12-27: the
 *  journey stays enterable with a pre-picked folder). */
export type DataFolderMoveRequest = { readonly kind: "pick" } | { readonly kind: "folder"; readonly path: string };

interface DataFolderMoveFlowProps {
	/** The section's pending request; the flow consumes it and reports back
	 *  through `onRequestConsumed` (the section owns the state — nothing
	 *  here is a store, the section's own law). */
	readonly request: DataFolderMoveRequest | null;
	readonly onRequestConsumed: () => void;
	/** The finalizing hold — the section counts it into its leave guard
	 *  (the restore staging holds' shape). */
	readonly onFinalizingChange: (active: boolean) => void;
	/** The staged frame's settled cancel (DS-13.6) — the section's capability
	 *  re-read bump; the completed panel closes right after it. Optional:
	 *  without it the cancel still closes the panel. */
	readonly onSwitchCancelled?: () => void;
}

export function DataFolderMoveFlow({ request, onRequestConsumed, onFinalizingChange, onSwitchCancelled }: DataFolderMoveFlowProps) {
	const { t, locale } = useT();
	const [state, setState] = useState<MoveFlowState>({ kind: "idle" });
	// Whether VIBE_TAVERN_DATA_DIR sets the data folder — the preview's
	// override note and the staged frame's waiting-switch sentence. Read
	// once through the ONE capability seam; null until it settles.
	const [override, setOverride] = useState<boolean | null>(null);

	// The capability read (the override flag's source) and the restore read:
	// a stored operation id re-arms the running panel on mount — the status
	// restore after the settings are reopened (line 132).
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const capability = await fetchDataDirectoryCapability();
			if (cancelled) return;
			if (capability !== null && capability.status === "managed") setOverride(capability.override !== null);
		})();
		const stored = readStoredMove();
		if (stored !== null) {
			setState({ kind: "running", operationId: stored.operationId, target: stored.target, status: null, cancelling: false });
		}
		return () => {
			cancelled = true;
		};
	}, []);

	// The lifecycle poll — the loading placeholder's one-second interval,
	// one ask at a time (the section's own poll shape), the first ask
	// immediate so a restored panel fills within the first beat. The effect
	// arms ONCE per running episode (the id is the dependency — a status
	// update must never re-arm the chain), and every update lands through a
	// functional setState so no poll closure can spread a stale frame.
	// Terminal answers move the journey off `running`; `unknown` (the
	// process restarted) stands the panel down quietly and clears the
	// stored id.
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
			if (answer.status === "unknown") {
				clearStoredMove();
				setState({ kind: "idle" });
				return;
			}
			if (answer.status === "completed") {
				setState({
					kind: "completed",
					operationId,
					pendingLocation: answer.pendingLocation,
					pendingChoiceRefusal: answer.pendingChoiceRefusal,
				});
				return;
			}
			if (answer.status === "stopped") {
				setState({ kind: "stopped" });
				return;
			}
			setState((prev) =>
				prev.kind === "running"
					? { kind: "failed", refusal: answer.refusal, partialCopyPath: answer.partialCopyPath, target: prev.target }
					: prev,
			);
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
	}, [state.kind, runningOperationId]);

	// The finalizing hold: the switching phase onward, and the completed
	// staged switch (the app exits behind it — the restoreStaged law).
	// Reported through the section's counted hold; the cleanup releases it.
	const finalizing =
		(state.kind === "running" && state.status?.phase === "switching") ||
		(state.kind === "completed" && state.pendingLocation !== null && state.pendingChoiceRefusal === null);
	useEffect(() => {
		onFinalizingChange(finalizing);
		return () => onFinalizingChange(false);
	}, [finalizing, onFinalizingChange]);

	/** One folder's move inspection — the shared tail of both entries (the
	 *  picker's path and part 3's pre-picked folder). */
	const inspectFolder = async (folderPath: string): Promise<void> => {
		const answer = await inspectDataDirectory({ action: "move", path: folderPath });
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
		// The flow asked for the move inspection; any other action's arm in
		// the answer is not ours to render — the journey closes, nothing has
		// happened.
		if (answer.action !== "move") {
			setState({ kind: "idle" });
			return;
		}
		if (answer.kind === "vt-library") {
			// A recognized library: the ONE open preview stage (the
			// supervisor's ruling of 2026-12-27). This move answer — its MOVE
			// preview binding included — is dropped and never confirmed.
			setState({ kind: "open", folder: folderPath });
			return;
		}
		setState({ kind: "preview", answer, override: override ?? false, confirming: false });
	};

	// The block's move action (`settings_data_location_move`): the native
	// inspection. A chooser that cancelled, is unavailable, or errored
	// performs no work (the recovery surface's `no_selection` law for the
	// same seam) — both locations stand untouched.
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
		if (request.kind === "pick") void pickAndInspect();
		else void inspectFolder(request.path);
		// The request object IS the trigger; the handlers read only state
		// their closures may hold stale (the override flag's default false
		// self-corrects at the staged frames).
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [request]);

	// The preview's confirm — the binding leaves ONCE (the flag disables the
	// button while the request waits; every settled answer leaves the
	// preview state, so a second send is impossible from the dialog).
	const onConfirmMove = async (answer: MoveInspected): Promise<void> => {
		if (state.kind !== "preview" || state.confirming) return;
		setState({ ...state, confirming: true });
		const destination = answer.subfolder !== null ? answer.subfolder.path : answer.target.real;
		const outcome = await confirmDataDirectory({ previewId: answer.previewId });
		if (outcome.kind === "accepted") {
			storeMoveOperation({ operationId: outcome.operationId, target: destination });
			setState({ kind: "running", operationId: outcome.operationId, target: destination, status: null, cancelling: false });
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

	// The stop button: ask for the cancellation; the poll answers
	// `stopped` when the domain honored it (past publication the refusal
	// arrives and the panel keeps polling).
	const onStop = async (operationId: string): Promise<void> => {
		if (state.kind !== "running" || state.cancelling) return;
		setState({ ...state, cancelling: true });
		await cancelDataDirectoryOperation({ operationId });
	};

	const dismissTerminal = (): void => {
		clearStoredMove();
		setState({ kind: "idle" });
	};

	// The dialog-unavailable pick frame (DS-13.6): the typed path is
	// inspected; cancel leaves with nothing done — the cancelled chooser's
	// own law.
	if (state.kind === "pick") {
		return (
			<DataFolderPickFrame
				titleKey="settings_data_move_pick_title"
				onConfirm={(folderPath) => {
					setState({ kind: "idle" });
					void inspectFolder(folderPath);
				}}
				onCancel={() => setState({ kind: "idle" })}
			/>
		);
	}

	// Idle renders nothing — the section's flow slot is empty until the
	// block's action (or part 3's hand-off) opens a stage.
	if (state.kind === "idle") return null;

	// The running panel (the mockup's copy-progress heading — the restore
	// panel's family): spinner, lead, the five steps with the counter on the
	// copying row, the closing sentences, the stop button.
	if (state.kind === "running") {
		const currentPhase = state.status?.phase ?? null;
		// The wire's phase union names the portable phases too; a move never
		// reports them (the schema's own doc), and one that did would find no
		// step in the order — the panel then runs no row rather than a wrong
		// one.
		const isMovePhase = (phase: string): phase is (typeof MOVE_STEP_ORDER)[number] =>
			(MOVE_STEP_ORDER as readonly string[]).includes(phase);
		const currentIdx = currentPhase !== null && isMovePhase(currentPhase) ? MOVE_STEP_ORDER.indexOf(currentPhase) : -1;
		const counters = state.status !== null && state.status.filesTotal !== null;
		return (
			<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2.5">
						<span aria-hidden="true" className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-accent border-t-transparent" />
						<span className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-t1">{t("settings_data_move_progress_lead")}</span>
					</div>
					<ol className="mt-1.5 flex min-w-0 flex-col gap-0.5">
						{MOVE_STEP_ORDER.map((phase, index) => {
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
										{t(MOVE_STEP_KEYS[phase])}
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
					<div className="mt-1.5 break-words text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_move_progress_next")}</div>
					<div className="break-words text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_move_progress_stop")}</div>
					<div className="mt-2">
						<button type="button" className={compactActionCls} disabled={state.cancelling} onClick={() => void onStop(state.operationId)}>
							{t("settings_data_move_stop")}
						</button>
					</div>
				</div>
			</div>
		);
	}

	// The completed panel: the ONE staged frame (the app closes by itself —
	// the corrections' item 2). The copy-published-but-not-staged edge has
	// its own agreed sentence (DS-13.5): settings_data_move_switch_not_recorded
	// renders ALONE — no sentence of the refusal's own code beside it (the
	// staging conflict's mint and the wire-only coordination codes alike;
	// the unwritable fallback is gone).
	if (state.kind === "completed") {
		return (
			<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
				<span aria-hidden="true" className="mt-0.5 text-accent-t">
					<Icons.Check />
				</span>
				<div className="min-w-0 flex-1">
					{state.pendingLocation !== null ? (
						<StagedSwitchFrame
							path={state.pendingLocation}
							override={override ?? false}
							operationId={state.operationId}
							onCancelled={() => {
								// The cancel settled (DS-13.6) — the section re-reads the
								// capability or the status, and the panel closes: the
								// block's ordinary state again.
								onSwitchCancelled?.();
								dismissTerminal();
							}}
						/>
					) : state.pendingChoiceRefusal !== null ? (
						<div className="min-w-0 break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">
							{t("settings_data_move_switch_not_recorded")}
						</div>
					) : null}
				</div>
			</div>
		);
	}

	// The stopped panel: both folders unchanged; the Close returns to the
	// block (the mockup's frame draws no actions — the dismissal is this
	// panel's own chrome, named in the report).
	if (state.kind === "stopped") {
		return (
			<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
				<div className="min-w-0 flex-1">
					<div className="break-words text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">{t("settings_data_move_stopped_title")}</div>
					<div className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_move_stopped_body")}</div>
					<div className="mt-2">
						<button type="button" className={compactActionCls} onClick={dismissTerminal}>
							{t("close")}
						</button>
					</div>
				</div>
			</div>
		);
	}

	// The failed panel: the title with the agreed cause, its hint, the
	// untouched/partial-remains fact, and the way forward —
	// `settings_data_try_again` re-inspects the same folder (a fresh
	// binding), `close` returns to the block.
	if (state.kind === "failed") {
		const causeKey = MOVE_FAILURE_CAUSE_KEYS[state.refusal.code];
		const hint = moveFailureHint(state.refusal);
		return (
			<div className="flex items-start gap-2.5 rounded-md bg-s2 px-3 py-2.5">
				<span aria-hidden="true" className="mt-0.5 text-t2">
					<Icons.alert />
				</span>
				<div className="min-w-0 flex-1">
					<div className="break-words text-[calc(var(--ui-fs)-1px)] font-semibold text-t1">
						{t("settings_data_move_failed_title", { cause: causeKey === undefined ? "" : t(causeKey, refusalSentenceParams(state.refusal)) })}
					</div>
					{hint !== null && <div className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t(hint.key, hint.params)}</div>}
					<div className="mt-0.5 break-words text-[calc(var(--ui-fs)-2px)] text-t2">
						{state.partialCopyPath === null
							? t("settings_data_move_failed_untouched")
							: t("settings_data_move_failed_remains", { path: state.partialCopyPath })}
					</div>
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
	// StageRefusalBody over the stage file's own panel chrome, with the
	// code's way forward — `settings_data_choose_another` (the picker
	// again) or `settings_data_check_again` (the same folder re-inspected)
	// — and `close`.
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
						actions={[
							{ label: retryLabel, onClick: retryAction },
							{ label: t("close"), onClick: () => setState({ kind: "idle" }) },
						]}
					/>
				</div>
			</Modal>
		);
	}

	// The recognized-library target: the ONE open preview stage.
	if (state.kind === "open") {
		return (
			<OpenPreviewStage
				folderPath={state.folder}
				override={override ?? false}
				onMoveHere={(folderPath) => void inspectFolder(folderPath)}
				onPickAgain={() => {
					setState({ kind: "idle" });
					void pickAndInspect();
				}}
				onClose={() => setState({ kind: "idle" })}
				onStaged={() => {
					// The staged switch rides the stage's own frame; the journey
					// has nothing more to poll (the connect staging completes
					// inside its confirm).
				}}
				onSwitchCancelled={onSwitchCancelled}
			/>
		);
	}

	// The move preview dialog (a non-library target): the actual operation's
	// facts and sentences, cancel + the confirm whose label names the
	// destination shape (the dedicated subfolder's own sentence).
	const preview = state.answer;
	const destinationPath = preview.subfolder !== null ? preview.subfolder.path : preview.target.real;
	const toValue =
		preview.subfolder !== null
			? `${preview.subfolder.path} ${t("settings_data_move_subfolder_new", { path: preview.target.real })}`
			: preview.target.real;
	return (
		<DestructiveConfirmModal
			tone="calm"
			title={t("settings_data_move_preview_title")}
			body={
				<div className="text-left">
					<div className="flex min-w-0 flex-col gap-1.5">
						<div className="flex flex-wrap items-baseline gap-x-2">
							<span className="shrink-0 text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_move_from")}</span>
							<span className="min-w-0 flex-1 break-words text-[calc(var(--ui-fs)-2px)] text-t1">{preview.source}</span>
						</div>
						<div className="flex flex-wrap items-baseline gap-x-2">
							<span className="shrink-0 text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_move_to")}</span>
							<span className="min-w-0 flex-1 break-words text-[calc(var(--ui-fs)-2px)] text-t1">{toValue}</span>
						</div>
						<div className="flex flex-wrap items-baseline gap-x-2">
							<span className="shrink-0 text-[calc(var(--ui-fs)-3px)] text-t3">{t("settings_data_move_size")}</span>
							<span className="min-w-0 flex-1 break-words text-[calc(var(--ui-fs)-2px)] text-t1">
								{formatBytes(preview.sourceBytes)}
							</span>
						</div>
						{preview.freeBytes !== null && (
							<div className="break-words text-[calc(var(--ui-fs)-2px)] text-t1">
								{t("settings_data_move_required", {
									size: formatBytes(preview.requiredBytes),
									free: formatBytes(preview.freeBytes),
								})}
							</div>
						)}
					</div>
					<ul className="mt-2 flex min-w-0 flex-col gap-1">
						{preview.subfolder !== null && (
							<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_move_subfolder")}</li>
						)}
						<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">{t("settings_data_move_carries")}</li>
						<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">
							{t("settings_data_move_keeps_original", { drive: sourceDrive(preview.source) })}
						</li>
						<li className="break-words text-[calc(var(--ui-fs)-2px)] text-t2">
							{t("settings_data_move_restarts", { path: destinationPath })}
						</li>
						{(state.override ?? false) && (
							<li className="break-words text-[calc(var(--ui-fs)-2px)] text-warning-text">{t("settings_data_move_override_note")}</li>
						)}
					</ul>
				</div>
			}
			confirmLabel={
				preview.subfolder !== null ? t("settings_data_move_confirm_subfolder") : t("settings_data_move_confirm")
			}
			confirmDisabled={state.confirming}
			onConfirm={() => void onConfirmMove(preview)}
			onCancel={() => setState({ kind: "idle" })}
		/>
	);
}
