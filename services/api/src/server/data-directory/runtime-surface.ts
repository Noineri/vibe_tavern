/**
 * The data-directory runtime surface (DATA_DIRECTORY_SWITCH_PLAN DS-12's
 * composition tail): the ONE factory that composes the Data block's ACTION
 * slice over the boot's own facts, and the channel-unavailable surface for
 * an unmanaged boot. The composition in server-runtime builds this after
 * the RuntimeApiAdapter exists — the surface reads the adapter's own busy
 * answer (`serverBusy`, server-busy.ts's ONE inventory composition), never
 * a second one.
 *
 * What the factory binds, and where each answer comes from:
 * - `readCapability` over the facts carrier (boot-resolution.ts's
 *   DataDirectoryFacts) and the injected override provenance
 *   (override-provenance.ts, primed once at boot). The record reads inside
 *   the capability mapping re-read the selection file per call — the
 *   record changes mid-process.
 * - `inspectDataDirectory` / `confirmDataDirectory` over the boot's own
 *   active root, live database (the `VIBE_TAVERN_DB_PATH` seam's answer,
 *   never re-derived) and program directory, with the free-space probe
 *   bound to the ONE real probe (statFreeBytes) and the running journal
 *   read through the ONE file fork (migration-journal-file.ts) over the
 *   same live database path — the recovery surface's own reading, so both
 *   surfaces cannot disagree about the running schema.
 * - `inUseRoots` re-reads the selection record PER CALL (below): the
 *   pending choice and the previous working location change mid-process
 *   (a staged switch, a recovery action), and the in-use family's facts
 *   must answer the record as it stands now — never a boot-time snapshot.
 * - the lifecycle reads and the cancels delegate verbatim to the
 *   operations module (their process-scoped registry).
 *
 * The production inspection scratch lives OUTSIDE the movable tree: a
 * scratch under the data root would sit inside the copy walk's SOURCE —
 * the inventory's exclusions cover `.tmp-`-named FILES, never a directory
 * standing inside the tree it walks. `os.tmpdir()` matches the dialog
 * temp file precedent (api/routes/fs.ts); the inspection copy's writer
 * mkdirs it on demand (library-db-preview.ts).
 *
 * The channel-unavailable surface answers an UNMANAGED boot (the dev
 * family, docker, android — the classifier's own reason): the capability
 * route renders the block's one-line "the data folder is set by this
 * launch mode" sentence from it, and every action refuses loudly — an
 * unmanaged channel has no managed facts, and a surface that answered
 * them would lie about where the user's library lives. A managed kind
 * reaching this factory is a wiring bug, thrown loudly (the facts
 * carrier's own discipline).
 */

import { join } from "node:path";
import { tmpdir } from "node:os";
import type { RuntimeApi } from "../../api/contract/runtime-api.js";
import type { CapabilityOverrideSource } from "../../api/adapters/data-directory-capability.js";
import { readCapability } from "../../api/adapters/data-directory-capability.js";
import { inspectDataDirectoryTarget, type DataDirectoryInspectDeps } from "../../api/adapters/data-directory-inspect.js";
import {
	cancelOperation,
	cancelPendingSwitch,
	confirmDataDirectory,
	readOperationStatus,
} from "../../api/adapters/data-directory-operations.js";
import { removeOverrideVariable } from "../../api/adapters/data-directory-override-removal.js";
import { removeUserEnvVariableFromWindowsEnvironment, type RemoveUserEnvVariable } from "./override-removal.js";
import { statFreeBytes, type StatFreeBytes } from "../../domain/backup/storage-errors.js";
import { detectInstallKind, type InstallKind } from "../../domain/update/install-kind.js";
import { getUpdateOrchestrator } from "../../domain/update/update-orchestrator.js";
import { readJournalFromFile } from "../migration-journal-file.js";
import { StartupRefusedError } from "../startup-failure.js";
import { validation } from "../../shared/errors.js";
import type { DataDirectoryRuntimeApi } from "../../api/contract/data-directory-api.js";
import {
	readRecoveryStatus,
	runRecoveryAction,
	type DataDirectoryRecoveryDeps,
	type DataDirectoryRecoveryState,
} from "../../api/adapters/data-directory-recovery.js";
import { openNativeFolderDialog } from "../../api/routes/fs.js";
import { resolveRuntimeStorePaths } from "../../runtime/session/session-runtime-store.js";
import { DataRootUnresolvedError, type DataDirectoryFacts } from "./boot-resolution.js";
import { DataLocationRefusedError } from "./location-refusal.js";
import { isManagedInstallKind } from "./location-policy.js";
import { detectOverrideSource } from "./override-provenance.js";
import { readLocationSelection } from "./selection-store.js";

/** The Data block's action slice — the same Pick the RuntimeApi contract
 *  carries (runtime-api-composite.ts), the recovery slice deliberately not
 *  (it mounts where the boot refused). */
export type DataDirectoryActionSlice = RuntimeApi["dataDirectory"];

/** The production inspection scratch — outside the movable tree (the
 *  module header). Exported as the ONE spelling: the main surface and the
 *  recovery surface read it, never a second scratch decision. */
export const PRODUCTION_INSPECTION_SCRATCH_DIR = join(tmpdir(), "vibe-tavern-inspection");

export interface DataDirectorySurfaceInput {
	/** The boot's facts carrier (dataDirectoryFactsOf) — a managed boot's
	 *  own answers, threaded from the entry point. */
	readonly facts: DataDirectoryFacts;
	/** The active library root the boot resolved — the copy flows' source. */
	readonly activeRoot: string;
	/** The resolved live database — the inventory's snapshot source,
	 *  wherever `VIBE_TAVERN_DB_PATH` put it. */
	readonly liveDbPath: string;
	/** The caller-owned scratch the inspection copies live in — production
	 *  passes PRODUCTION_INSPECTION_SCRATCH_DIR; a test its own disposable
	 *  root. */
	readonly inspectionScratchDir: string;
	/** The server's busy answer — the adapter's ONE composition
	 *  (RuntimeApiAdapter.serverBusy), handed to the copy operation
	 *  verbatim. */
	readonly serverBusy: () => boolean;
	/** Whether a self-update is in flight — the composition wires the
	 *  update orchestrator's own accessor (`isRunning`), the same flag
	 *  copy-operation.ts refuses `update_in_progress` on. */
	readonly updateInFlight: () => boolean;
	/** The override's provenance — the boot-primed answer of the ONE
	 *  detector (override-provenance.ts). */
	readonly overrideSource: () => CapabilityOverrideSource | null;
	/** The USER-level environment removal seam (DS-12.4) — production binds
	 *  the ONE real mechanism (override-removal.ts); a test injects a fake
	 *  that records its calls. REQUIRED, no default: an absent seam must
	 *  never fall through to the real registry write (the batch's hazard
	 *  rule), so the composition fails loudly without one. */
	readonly removeUserEnvVariable: RemoveUserEnvVariable;
	/** RV-5b's free-space probe — production binds the ONE real probe; a
	 *  test injects its own answer. */
	readonly statFree?: StatFreeBytes;
}

/** The roots this install uses or has staged — read from the selection
 *  record PER CALL (the module header): the pending choice and the
 *  previous working location change mid-process, and the in-use family's
 *  facts answer the record as it stands now. A record that cannot be read
 *  contributes nothing (nothing readable to keep — the capability
 *  mapping's own recordFacts reading). */
async function inUseRootsOf(settingsFile: string): Promise<string[]> {
	const read = await readLocationSelection(settingsFile);
	if (read.status !== "ok") return [];
	const roots: string[] = [];
	if (read.record.pendingChoice !== null) roots.push(read.record.pendingChoice.location);
	if (read.record.previousWorkingLocation !== null) roots.push(read.record.previousWorkingLocation.location);
	return roots;
}

/**
 * The Data block's action surface over the boot's own facts (see the
 * module header). Every record read inside runs per call; nothing here
 * reads the environment.
 */
export function createDataDirectoryRuntimeSurface(input: DataDirectorySurfaceInput): DataDirectoryActionSlice {
	const inspectDeps: Omit<DataDirectoryInspectDeps, "inUseRoots"> = {
		activeRoot: input.activeRoot,
		programDir: input.facts.programDir,
		liveDbPath: input.liveDbPath,
		inspectionScratchDir: input.inspectionScratchDir,
		readRunningMigrationJournal: readJournalFromFile(input.liveDbPath),
		statFree: input.statFree ?? statFreeBytes,
	};
	/** The deps THIS call runs with — the record read fresh every time (the
	 *  module header's per-call discipline; the confirm's recheck re-runs
	 *  the preview's inputs through the same builder). */
	const currentInspectDeps = async (): Promise<DataDirectoryInspectDeps> => ({
		...inspectDeps,
		inUseRoots: await inUseRootsOf(input.facts.settingsFile),
	});
	return {
		readCapability: () =>
			readCapability({
				installKind: input.facts.installKind,
				dataDir: input.activeRoot,
				decision: input.facts.decision,
				settingsFile: input.facts.settingsFile,
				settingsFallback: input.facts.settingsFallback,
				overrideSource: input.overrideSource,
			}),
		inspectDataDirectory: async (request) => inspectDataDirectoryTarget(request, await currentInspectDeps()),
		confirmDataDirectory: async (request) =>
			confirmDataDirectory(request, {
				...(await currentInspectDeps()),
				settingsFile: input.facts.settingsFile,
				serverBusy: input.serverBusy,
				updateInFlight: input.updateInFlight,
			}),
		readOperationStatus: (request) => readOperationStatus(request),
		cancelOperation: (request) => cancelOperation(request),
		cancelPendingSwitch: (request) => cancelPendingSwitch(request, { settingsFile: input.facts.settingsFile }),
		removeOverrideVariable: (request) =>
			removeOverrideVariable(request, {
				settingsFile: input.facts.settingsFile,
				activeRoot: input.activeRoot,
				overrideSource: input.overrideSource,
				removeUserEnvVariable: input.removeUserEnvVariable,
			}),
	};
}

/**
 * The channel-unavailable surface for an UNMANAGED boot — the capability
 * answers the classifier's own reason, the actions refuse loudly (see the
 * module header). A managed kind here is a wiring bug: the managed facts
 * carrier must have been threaded instead.
 */
export function createChannelUnavailableSurface(installKind: InstallKind): DataDirectoryActionSlice {
	if (isManagedInstallKind(installKind)) {
		throw validation(
			"a managed launch must thread the data-directory facts carrier — the channel-unavailable surface answers only an unmanaged one",
			{ installKind },
		);
	}
	const refuse = (): never => {
		throw validation("the data-directory actions do not exist on an unmanaged channel", { reason: installKind });
	};
	return {
		readCapability: async () => ({ status: "unavailable", reason: installKind }),
		inspectDataDirectory: refuse,
		confirmDataDirectory: refuse,
		readOperationStatus: refuse,
		cancelOperation: refuse,
		cancelPendingSwitch: refuse,
		removeOverrideVariable: refuse,
	};
}

/**
 * The boot composition (server-runtime's call, after the RuntimeApiAdapter
 * exists): the managed surface over the boot's own facts with the ONE
 * primed provenance (override-provenance.ts — detected once per process,
 * at boot) and the update orchestrator's own accessor wired as the
 * copy operation's `updateInFlight` (copy-operation.ts refuses
 * `update_in_progress` on exactly that flag); an unmanaged boot answers
 * the channel-unavailable surface. The stats probe is the ONE real probe
 * and the scratch is the ONE production scratch (the module header).
 */
export async function composeBootDataDirectorySurface(input: {
	readonly facts: DataDirectoryFacts | undefined;
	readonly activeRoot: string;
	readonly liveDbPath: string;
	readonly serverBusy: () => boolean;
}): Promise<DataDirectoryActionSlice> {
	if (input.facts === undefined) {
		return createChannelUnavailableSurface(detectInstallKind());
	}
	const overrideSource = await detectOverrideSource();
	return createDataDirectoryRuntimeSurface({
		facts: input.facts,
		activeRoot: input.activeRoot,
		liveDbPath: input.liveDbPath,
		inspectionScratchDir: PRODUCTION_INSPECTION_SCRATCH_DIR,
		serverBusy: input.serverBusy,
		updateInFlight: () => getUpdateOrchestrator().isRunning(),
		overrideSource: () => overrideSource,
		removeUserEnvVariable: removeUserEnvVariableFromWindowsEnvironment,
	});
}

// ─── The recovery slice from a caught boot failure (the catch's wiring) ─────

/** The attempt config the catch hands in — the narrow fields the slice
 *  reads (a ServerRuntimeConfig satisfies it structurally). */
export interface BootFailureAttemptConfig {
	/** The data root THIS attempt ran with (the entry point's refused-boot
	 *  config carries the refusal's own dataDir). */
	readonly dataDir: string;
	/** The facts carrier — present when the attempt's resolution completed
	 *  before the failure; absent on the refused-boot config. */
	readonly dataDirectory?: DataDirectoryFacts;
	/** The channel default the entry point derived for a refused boot (see
	 *  ServerRuntimeConfig.refusedBootChannelDefault). */
	readonly refusedBootChannelDefault?: string;
}

/**
 * The caught boot failure onto the recovery surface's named state — the
 * ONE mapping (server-runtime's catch; any other failure mounts nothing):
 *
 * - DS-8's typed location refusal → `location-refused`, the code and the
 *   refusal's own facts verbatim;
 * - DS-14: `DataRootUnresolvedError` — the boot's two answers that carry no
 *   paths — by its resolution's own kind: `first-use-choice-required` →
 *   `first-use-choice` (the detected library, the portable default and the
 *   settings file, the facts the first-use screen renders), a rejected
 *   record → `settings-rejected` (the damaged/newer family). Both were
 *   `process.exit(1)` in the entry points before this unit — the entry
 *   points now serve the recovery app, and the mapping is what keeps the
 *   machine from ever choosing by itself (first-use.ts's contract);
 * - the startup pass's `StartupRefusedError` by its ONE-WRITER phrases
 *   (startup-data-location.ts's refusals are the only writers of these
 *   openings): "the data location is not available" → `location_missing`,
 *   "the data location holds a different library" → `location_changed`,
 *   "the data location cannot be written to" → `location_unwritable`;
 *   the attempt's facts carrier supplies the settings file — without one
 *   there is no honest settings fact, and the failure mounts nothing;
 * - anything else (the reconcile gate's refusal, a pending-restore
 *   refusal, an accident) → null: the recovery screen serves it through
 *   the startup failure's own state, not through the data-directory
 *   states.
 */
function recoveryStateOfBootFailure(error: unknown, attemptConfig: BootFailureAttemptConfig): DataDirectoryRecoveryState | null {
	if (error instanceof DataLocationRefusedError) {
		return { kind: "location-refused", code: error.code, dataDir: error.facts.dataDir, settingsFile: error.facts.settingsFile };
	}
	if (error instanceof DataRootUnresolvedError) {
		const resolution = error.resolution;
		return resolution.kind === "first-use-choice-required"
			? {
					kind: "first-use-choice",
					legacyDataDir: resolution.legacyDataDir,
					portableDataDir: resolution.portableDataDir,
					settingsFile: resolution.settingsFile,
				}
			: { kind: "settings-rejected", reason: resolution.reason, settingsFile: resolution.settingsFile };
	}
	if (error instanceof StartupRefusedError) {
		const cause =
			error.message.startsWith("the data location is not available")
				? ("location_missing" as const)
				: error.message.startsWith("the data location holds a different library")
					? ("location_changed" as const)
					: error.message.startsWith("the data location cannot be written to")
						? ("location_unwritable" as const)
						: null;
		if (cause === null) return null;
		const settingsFile = attemptConfig.dataDirectory?.settingsFile;
		if (settingsFile === undefined) return null;
		return { kind: "startup-location", cause, dataDir: attemptConfig.dataDir, settingsFile };
	}
	return null;
}

/**
 * The recovery surface for a FAILED boot (server-runtime's catch): the
 * named state's status and actions over the production seams — the ONE
 * production scratch, the journal reader over the attempt's own database
 * (the recovery actions' same derivation, recovery-mode.ts), the host's
 * own native picker (fs.ts's openNativeFolderDialog — the plan's
 * "reusing native selection"), the free-space probe bound to the ONE real
 * probe, and the rerun seam the caller hands in (`recoveryActions.retry`
 * — read through the CURRENT recovery actions, which a retry attempt
 * re-assigns). A failure the state mapping cannot name mounts nothing.
 */
export function dataDirectoryRecoverySlice(
	error: unknown,
	attemptConfig: BootFailureAttemptConfig,
	rerunBoot: () => Promise<void> | void,
): Pick<DataDirectoryRuntimeApi, "readRecoveryStatus" | "runRecoveryAction"> | undefined {
	const state = recoveryStateOfBootFailure(error, attemptConfig);
	if (state === null) return undefined;
	const defaultLocation = attemptConfig.dataDirectory?.channelDefaultDataDir ?? attemptConfig.refusedBootChannelDefault;
	if (defaultLocation === undefined) {
		throw validation(
			"the failed boot's config carries no channel default — the recovery surface's start_over cannot answer honestly",
			{ state },
		);
	}
	const deps: DataDirectoryRecoveryDeps = {
		state,
		defaultLocation,
		inspectionScratchDir: PRODUCTION_INSPECTION_SCRATCH_DIR,
		readRunningMigrationJournal: readJournalFromFile(resolveRuntimeStorePaths(attemptConfig.dataDir).dbPath),
		selectFolder: () => openNativeFolderDialog(),
		rerunBoot,
		statFree: statFreeBytes,
	};
	return {
		readRecoveryStatus: () => readRecoveryStatus(deps),
		runRecoveryAction: (request) => runRecoveryAction(request, deps),
	};
}
