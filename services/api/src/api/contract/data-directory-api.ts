import type {
	DataDirectoryCancelAnswer,
	DataDirectoryCapability,
	DataDirectoryConfirmAnswer,
	DataDirectoryConfirmRequest,
	DataDirectoryInspectAnswer,
	DataDirectoryInspectRequest,
	DataDirectoryOperationRequest,
	DataDirectoryOperationStatusAnswer,
	DataDirectoryRecoveryActionAnswer,
	DataDirectoryRecoveryActionRequest,
	DataDirectoryRecoveryStatus,
	DataDirectoryRefusal,
	DataDirectoryRemoveOverrideAnswer,
	DataDirectoryRemoveOverrideRequest,
	DataDirectorySwitchCancelAnswer,
} from "@vibe-tavern/api-contracts";

/**
 * The data-directory slice of the runtime API (DATA_DIRECTORY_SWITCH_PLAN
 * wave 4, DS-11 part 1): what this launch can do with the data folder, the
 * ONE preview a candidate target goes through per action, and the
 * confirmation that takes the preview's opaque id — never a second
 * arbitrary path. Progress, cancel and recovery ride the same operation id
 * in the unit's part 2.
 *
 * Request and answer types are the api-contracts schemas' own parsed types,
 * re-exported under their canonical names — one source per shape. The
 * answers' refusal vocabulary is the shared `DataDirectoryRefusal` union:
 * stable codes + placeholder facts, never a sentence (the corrections'
 * line of 2026-12-25; the sentences are ui-texts.json's, registered by the
 * UI units). The wiring (DS-12) maps the domain's own answers — DS-5's
 * inspection, DS-7's operation results, DS-8's boot refusals — into these
 * shapes and mints the preview/operation ids; every doc below names the
 * binding each surface honors. No tokens, keys or file contents ever ride
 * these answers (plan line 123): counts, bytes, paths and codes only.
 */
export type {
	DataDirectoryCapability,
	DataDirectoryInspectRequest,
	DataDirectoryInspectAnswer,
	DataDirectoryConfirmRequest,
	DataDirectoryConfirmAnswer,
	DataDirectoryOperationRequest,
	DataDirectoryOperationStatusAnswer,
	DataDirectoryCancelAnswer,
	DataDirectorySwitchCancelAnswer,
	DataDirectoryRecoveryStatus,
	DataDirectoryRecoveryActionRequest,
	DataDirectoryRecoveryActionAnswer,
	DataDirectoryRefusal,
	DataDirectoryRemoveOverrideRequest,
	DataDirectoryRemoveOverrideAnswer,
};

export interface DataDirectoryRuntimeApi {
	/**
	 * What this launch can do with the data folder — the Data block's ground
	 * truth. The managed arm carries the active location and its kind, the
	 * staged switch, the previous location, the override's provenance and
	 * DS-8's settings fallback; the unavailable arm names the unmanaged
	 * channel, and the local gate (DS-12) answers `remote` for a non-local
	 * client. Reads no state beyond the boot's own resolution.
	 */
	readCapability: () => Promise<DataDirectoryCapability>;
	/**
	 * The ONE preview a candidate target goes through for the named action
	 * (the plan's DS-5 composition under the wire): no mutation of the
	 * target — the inspection copy and every sidecar live in the caller's
	 * scratch. A safe kind mints the opaque `previewId`, bound server-side
	 * to THIS action and the target's baseline facts; a refused target
	 * answers the named code (the current/nested/in-use/application/
	 * link-escape/unavailable/damaged/newer/unwritable families — the
	 * three target-safety codes joined the vocabulary in DS-12, the
	 * supervisor's ruling of 2026-12-27: never folded, each names its own
	 * cause).
	 */
	inspectDataDirectory: (request: DataDirectoryInspectRequest) => Promise<DataDirectoryInspectAnswer>;
	/**
	 * Confirm the preview: the request carries the previewId and nothing
	 * else — the schema is strict, so a path key is refused on the wire
	 * (plan line 122: the user confirms what she was shown, never a second
	 * arbitrary path). `accepted` mints the operationId (the lifecycle key
	 * part 2 rides) and carries the explicit restart requirement; `refused`
	 * names the cause — a target that changed after the preview is
	 * `folder_changed`, an id that binds nothing is `preview_unknown`, a
	 * held stage is `busy`.
	 */
	confirmDataDirectory: (request: DataDirectoryConfirmRequest) => Promise<DataDirectoryConfirmAnswer>;
	/**
	 * The operation lifecycle (DS-11 part 2), keyed by the confirmation's
	 * operationId and nothing else. The status answer carries the phase
	 * (the ui-texts step keys' vocabulary, mapped from the copy journal's
	 * phases), the file and byte counters, the active/pending locations
	 * and the restart requirement; the terminal arms are completed
	 * (restartRequired explicit, the staged choice's own refusal when the
	 * copy stands but the switch's staging was refused), stopped (both
	 * folders unchanged), failed (the {cause} refusal plus the
	 * partial-copy path) and unknown (the id binds nothing here — the
	 * operations are process-scoped).
	 */
	readOperationStatus: (request: DataDirectoryOperationRequest) => Promise<DataDirectoryOperationStatusAnswer>;
	/**
	 * Cancel a running operation by its id: `cancel_requested` — the
	 * operation stops at the next phase boundary or file stream and
	 * nothing changes until it does; honored only BEFORE publication (a
	 * published library is never un-published, DS-7's rule) — past it the
	 * answer refuses `operation_not_cancellable`.
	 */
	cancelOperation: (request: DataDirectoryOperationRequest) => Promise<DataDirectoryCancelAnswer>;
	/**
	 * Cancel the staged switch, keyed by the capability arm's
	 * pendingSwitch.operationId (the waiting switch's button,
	 * settings_data_switch_cancel): `cancelled` clears the pending choice,
	 * the active location untouched; an id that binds no pending choice
	 * refuses `switch_unknown`.
	 */
	cancelPendingSwitch: (request: DataDirectoryOperationRequest) => Promise<DataDirectorySwitchCancelAnswer>;
	/**
	 * The override variable's removal (settings_data_location_override_
	 * remove, DATA_DIRECTORY_SWITCH_PLAN DS-12.4; the corrections' item 8):
	 * the request takes NOTHING — the action is bound to this
	 * installation's own override (the capability arm's `override`), never
	 * to a path, and the strict empty schema refuses any key on the wire.
	 * The owner's order of 2026-12-25: FIRST the override's root is
	 * recorded as the active location (`anchorRecordToBootedRoot`, the
	 * identity read from the library's stamp) — its refusal is the answer
	 * and the variable stays — THEN `VIBE_TAVERN_DATA_DIR` leaves the
	 * USER-level Windows environment; a machine-level variable refuses
	 * `override_machine_env` and is never touched. `accepted` carries the
	 * recorded location — the root the record names now.
	 */
	removeOverrideVariable: (request: DataDirectoryRemoveOverrideRequest) => Promise<DataDirectoryRemoveOverrideAnswer>;
	/**
	 * The pre-store location recovery status (DS-11 part 2; DS-14 renders
	 * it, DS-12 wires it with process-scoped authorization): the named
	 * state the boot refused with (missing / changed / unwritable /
	 * settings damaged / settings newer) with the facts its sentences'
	 * placeholders need, or the first-use choice with the detected
	 * library's facts and the sizes. NOT the backup recovery's own surface
	 * (recovery-schema.ts) — the data-directory one beside it.
	 */
	readRecoveryStatus: () => Promise<DataDirectoryRecoveryStatus>;
	/**
	 * Run one recovery action by name: the two-step actions (start_over,
	 * open_this_folder) demand `confirm: true` — a false value refuses
	 * `confirmation_required`; a cancelled chooser answers `no_selection`
	 * (no work was done); `accepted` carries the operationId when the
	 * action starts one (`copy_here`) and the explicit restart fact
	 * (true — a fresh boot takes over; false for `retry`, which re-runs
	 * the boot in this process).
	 */
	runRecoveryAction: (request: DataDirectoryRecoveryActionRequest) => Promise<DataDirectoryRecoveryActionAnswer>;
}
