import type {
	DataDirectoryCapability,
	DataDirectoryConfirmAnswer,
	DataDirectoryConfirmRequest,
	DataDirectoryInspectAnswer,
	DataDirectoryInspectRequest,
	DataDirectoryRefusal,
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
	DataDirectoryRefusal,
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
	 * answers the named code (the current/nested/in-use/unavailable/
	 * damaged/newer/unwritable families).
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
}
