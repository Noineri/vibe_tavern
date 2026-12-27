import type { DataDirectoryCapability } from "../contract/data-directory-api.js";
import type { InstallKind } from "../../domain/update/install-kind.js";
import {
	isManagedInstallKind,
	type LocationDecision,
	type ManagedInstallKind,
} from "../../server/data-directory/location-policy.js";
import type { SettingsLocationFallback } from "../../server/data-directory/boot-resolution.js";
import { readLocationSelection } from "../../server/data-directory/selection-store.js";

/** The wire's override-source union, derived from the schema's own enum —
 *  one spelling (the capability arm's `override` field, the corrections'
 *  item 8). */
export type CapabilityOverrideSource = NonNullable<
	Extract<DataDirectoryCapability, { status: "managed" }>["override"]
>["source"];

/**
 * The capability mapping (DATA_DIRECTORY_SWITCH_PLAN DS-11's contract,
 * wired by DS-12): the Data block's ground truth — what THIS launch can do
 * with the data folder — mapped from the boot's own resolution. Reads no
 * state beyond the boot's facts and the selection record the boot itself
 * opened under; the environment is read only through the caller's
 * `overrideSource` seam, never here.
 *
 * The managed arm carries the active location with its block kind
 * (settings_data_location_kind_*), the staged switch and the previous
 * working location straight from the record, the override's provenance and
 * DS-8's read-only-program-folder fallback. The unavailable arm mirrors the
 * unmanaged channels (location-policy's SwitchingUnavailableReason); a
 * non-local client answers `remote` at the ROUTE — the route knows the
 * request's origin, this surface does not (the contract's own doc,
 * data-directory-api.ts).
 *
 * `portableCopyAvailable` is the Windows installer and ZIP channels only
 * (the corrections' item 1) — a channel fact, never a location fact: the
 * read-only-program-folder notice's "not portable" copy (notice_program_
 * readonly_*) is the SAME channel rule, so the arm carries one answer.
 */
export interface DataDirectoryCapabilityDeps {
	/** The launch's channel, from the ONE classifier (the corrections' DS-1
	 *  line: import from install-kind.ts, never a second classification). */
	readonly installKind: InstallKind;
	/** The managed boot's facts — the resolution's own answers. REQUIRED on
	 *  a managed channel (readCapability refuses loudly without them — the
	 *  operations deps' wiring-bug discipline); ignored on an unmanaged
	 *  one, where the unavailable arm carries no facts at all. */
	readonly dataDir?: string;
	/** Which precedence level won the data root (location-policy.ts) — the
	 *  active location's block kind derives from it. */
	readonly decision?: LocationDecision;
	/** The record's file — the staged switch and the previous location are
	 *  read from the record the boot itself honors, never re-derived. */
	readonly settingsFile?: string;
	/** DS-8's read-only-program-folder fallback fact, verbatim; null when
	 *  the record lives at the policy's own answer. */
	readonly settingsFallback?: SettingsLocationFallback | null;
	/** The override's provenance, as far as the caller can tell — null when
	 *  no override governs this boot or the caller cannot tell where the
	 *  variable lives (the corrections' item 8: the user's Windows
	 *  environment = the removable one, a machine-level one is never
	 *  touched, a shortcut or script gets the instruction). The
	 *  composition's detector fills it; a test injects the answer. */
	readonly overrideSource?: () => CapabilityOverrideSource | null;
}

/** The active location's block kind (dataDirectoryLocationKindSchema:
 *  default | portable | selected) from the boot's decision — the ONE
 *  mapping (the schema's own doc: "the channel's own default, beside the
 *  program (a ZIP/standalone default or a chosen portable location), or a
 *  folder the user chose"). A selection and an explicit override are both
 *  a folder the user chose (`selected` — the override's panel carries the
 *  provenance line, the kind label stays truthful); the channel default is
 *  `portable` exactly on the ZIP channel, whose data sits beside the
 *  program, and `default` everywhere else. */
function wireLocationKind(decision: LocationDecision, installKind: ManagedInstallKind): "default" | "portable" | "selected" {
	if (decision === "selected-location" || decision === "explicit-data-override") return "selected";
	return installKind === "standalone" ? "portable" : "default";
}

/** The record's staged switch and previous location — null both when the
 *  record cannot be read (missing, rejected): nothing readable to keep,
 *  the recovery surface's previousLocationOf reading (data-directory-
 *  recovery.ts). The record's chosenAt is already the stored ISO-8601 UTC
 *  instant (selection-store.ts's PendingLocationChoice doc) — passed
 *  through, never re-formatted. */
async function recordFacts(settingsFile: string): Promise<{
	pendingSwitch: { location: string; operationId: string; chosenAt: string } | null;
	previousLocation: string | null;
}> {
	const read = await readLocationSelection(settingsFile);
	if (read.status !== "ok") return { pendingSwitch: null, previousLocation: null };
	const pending = read.record.pendingChoice;
	return {
		pendingSwitch:
			pending === null ? null : { location: pending.location, operationId: pending.operationId, chosenAt: pending.chosenAt },
		previousLocation: read.record.previousWorkingLocation?.location ?? null,
	};
}

/** The capability answer over the boot's facts (see the module doc). */
export async function readCapability(deps: DataDirectoryCapabilityDeps): Promise<DataDirectoryCapability> {
	if (!isManagedInstallKind(deps.installKind)) {
		// The unmanaged arm: the classifier's own reason (android | docker |
		// dev — the policy's SwitchingUnavailableReason, the schema's enum).
		return { status: "unavailable", reason: deps.installKind };
	}
	// Managed: the facts are the composition's obligation — a missing one is
	// a wiring bug, refused loudly before any answer could lie about a path
	// (the operations deps' settingsFile discipline).
	if (deps.dataDir === undefined || deps.decision === undefined || deps.settingsFile === undefined || deps.overrideSource === undefined) {
		throw new Error(
			"[data-directory] the managed capability facts are missing (dataDir, decision, settingsFile, overrideSource) — a wiring bug: the composition supplies them on every managed channel",
		);
	}
	const { pendingSwitch, previousLocation } = await recordFacts(deps.settingsFile);
	const answer: DataDirectoryCapability = {
		status: "managed",
		installKind: deps.installKind,
		portableCopyAvailable: deps.installKind === "standalone" || deps.installKind === "inno-setup",
		activeLocation: { path: deps.dataDir, kind: wireLocationKind(deps.decision, deps.installKind) },
		pendingSwitch,
		previousLocation,
		override: (() => {
			const source = deps.overrideSource();
			return source === null ? null : { source };
		})(),
		settingsFallback: deps.settingsFallback ?? null,
	};
	return answer;
}
