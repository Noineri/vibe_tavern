/**
 * The boot wiring (DS-4 of the data-directory switch plan) — the ONE call
 * that composes the pure location policy (DS-1, location-policy.ts), the
 * selection store (DS-2, selection-store.ts) and the first-use resolver
 * (DS-3, first-use.ts) into this launch's data-root answer. The standalone
 * and npm entry points resolve through it (via resolveStandalonePaths, the
 * seam the update orchestrator's pre-update snapshot and the rollback CLI's
 * listing already call), so the boot, the snapshot and the rollback cannot
 * disagree about which library this install works in — the unit's required
 * result: all launch and update paths agree before any data access.
 *
 * Precedence for a managed channel, resolved ONCE per launch before this
 * process's first mkdir (the plan's DS-4 line; the entry point resolves
 * before startServerRuntime, and every later consumer — mkdir, file checks,
 * the pending-restore swap, the reconcile gate, the store open, the
 * automatic backup, the adapters — derives from the dataDir it hands down,
 * which is how a running process stays on its confirmed root until exit):
 *   1. VIBE_TAVERN_DATA_DIR — the explicit override. Wins above the record
 *      and the seed; the first-use resolver is NEVER consulted for it
 *      (first-use.ts keeps that as the wiring's call, never re-derived
 *      there). The policy hands the blankness verdict once for both
 *      overrides: a blank or whitespace-only value is unset, never a path.
 *   2. the selection record — a completed record opens its active location
 *      (the carried-library case and every boot after any first-use); an
 *      in-flight record is resumed and completed by the durable first-use
 *      transaction at ITS named location; a rejected record refuses (never
 *      a silent replacement — the recovery UI of wave 4 owns the repair);
 *      a missing record goes to DS-3's decision table (fresh beside the
 *      executable, retained legacy, or the explicit choice the machine
 *      never makes for the user).
 *   3. the channel default.
 *
 * Unmanaged launch modes (docker; the dev family — `bun run prod`, the test
 * instance, the web dev server; android) answer the stable reason code
 * alone and resolve NO paths — the caller keeps its own derivation
 * (location-policy.ts's contract; the plan's "keep defaults for unmanaged
 * launch modes").
 *
 * The refusal answers carry FACTS only — the two candidate paths, or the
 * rejection's reason code, and the settings file the state lives in. The
 * sentences the user reads for these states are agreed with the owner before
 * wave 4 (first-use.ts's own contract), so the entry point logs the fact
 * line and refuses the start, and nothing here writes interface copy.
 *
 * Every base is an injectable input: production defaults inside
 * (detectInstallKind, process.env, process.cwd, the executable's directory),
 * the per-user OS default supplied by the caller (standalone-paths.ts's
 * defaultDataDir value — the one copy of that table), so a test injects
 * disposable roots and never touches a real profile directory or the real
 * settings location.
 */

import { dirname, join, resolve } from "node:path";
import { detectInstallKind, type InstallKind } from "../../domain/update/install-kind.js";
import { validation } from "../../shared/errors.js";
import {
	locationSettingsDirName,
	resolveLocationPolicy,
	type LocationDecision,
	type SwitchingUnavailableReason,
} from "./location-policy.js";
import { resolveFirstUse, type FirstUseResolution } from "./first-use.js";
import { readLocationSelection, type LibraryIdentity, type SelectionRejectionReason } from "./selection-store.js";
import { applyPendingBootSwitch, type PendingSwitchApply } from "./switch-activation.js";
import { DataLocationRefusedError } from "./location-refusal.js";
// The boot's typed location refusals (DS-8) — minted by first-use's
// transaction and resume gate, caught by the entry points and the rollback
// CLI. Re-exported from here so the refusal vocabulary has one assembled
// home beside DataRootUnresolvedError (the leaf exists to keep first-use
// out of a cycle with this module).
export { DataLocationRefusedError, type LocationRefusalCode, type LocationRefusalFacts } from "./location-refusal.js";

/** The two environment overrides the wiring reads, by their production
 *  names — injectable so a test never mutates the real environment. The
 *  values are RAW: the policy judges blankness once, for both (a blank or
 *  whitespace-only override is unset, never a path). */
export interface BootPathEnv {
	/** VIBE_TAVERN_DATA_DIR — the explicit data override. */
	readonly dataDir?: string;
	/** VIBE_TAVERN_DB_PATH — the explicit database override. */
	readonly dbPath?: string;
	/** VIBE_TAVERN_ROOT_DIR — the base of a relative DB override. */
	readonly rootDir?: string;
}

export interface BootPathOptions {
	/** The distribution's own directory — the executable's directory for a
	 *  compiled binary, the package root for npm (npm-server.ts passes its
	 *  import.meta.dir). Also the web bundle's anchor. */
	readonly baseDir?: string;
	/** The distribution channel — production detects it; tests inject. */
	readonly installKind?: InstallKind;
	/** The per-user OS default data dir, standalone-paths.ts's
	 *  defaultDataDir() value, supplied by the caller (the one copy of that
	 *  table). Required for a managed resolution; an unmanaged answer never
	 *  reads it. A test injects a disposable root, never a real profile
	 *  directory. */
	readonly osDefaultDataDir?: string;
	/** The shell's working directory — the base for a RELATIVE data
	 *  override (today's meaning at every seam). */
	readonly workingDir?: string;
	/** The environment the wiring reads — production passes process.env. */
	readonly env?: BootPathEnv;
}

/** Which first-use row this boot's resolution ran — the boot log names the
 *  transaction's row once (first-use.ts's contract: the wiring logs it). */
export type BootFirstUse =
	| { readonly status: "open" }
	| { readonly status: "overridden" }
	| { readonly status: "initialized"; readonly via: "fresh" | "retained-legacy" | "resumed" };

/** The resolved data root for a managed channel — the policy's answers with
 *  the first-use row that decided it. */
export interface ResolvedBootDataRoot {
	readonly kind: "resolved";
	/** The channel this resolution ran for — the ONE classifier's answer
	 *  (the corrections' DS-1 line: never a second classification). The
	 *  capability facts carrier (dataDirectoryFactsOf) hands it to the Data
	 *  block verbatim, so a consumer never re-detects. */
	readonly installKind: InstallKind;
	/** Which precedence level won (the policy's answer for the final
	 *  derivation — after the first-use transaction, the record's location
	 *  IS the selection the policy honors). */
	readonly decision: LocationDecision;
	/** The data root that won. */
	readonly dataDir: string;
	/** The database file — the policy's derivation, the same meaning the
	 *  runtime-store seam (session-runtime-store.ts resolveDbPath) applies
	 *  when the store opens, pinned agreeing in the tests. */
	readonly dbPath: string;
	readonly settingsFile: string;
	readonly channelDefaultDataDir: string;
	/** The web bundle's anchor — the program directory, whatever override or
	 *  selection moved the data root (the policy's own contract,
	 *  location-policy.ts). The ONE derivation the seam reads its web dir
	 *  from (standalone-paths.ts resolveStandalonePaths); an unmanaged
	 *  answer carries no anchor. */
	readonly webBundleAnchor: string;
	readonly firstUse: BootFirstUse;
	/** The switch this boot applied (DS-8) — `applied` when a staged pending
	 *  choice became the active location at this restart, `not-applied` with
	 *  its stable reason when the target did not verify (the pending stays
	 *  for a later restart; the boot opens the record's active location),
	 *  null when the record carried no pending choice. Facts only — the
	 *  interface's sentence for the waiting switch is agreed with the owner
	 *  before wave 4. */
	readonly switchApplied: PendingSwitchApply | null;
	/** The established record's identity (DS-8's boot identity check input):
	 *  present exactly when a completed selection record governs this boot
	 *  (`firstUse` "open" — after any apply), undefined for an overridden,
	 *  freshly initialized or unmanaged boot, where no record-based check
	 *  applies. Carries the settings file the record lives in (the
	 *  re-confirm's write target) and the identity the active location was
	 *  last confirmed under (the token the comparison reads). */
	readonly activeLocation: BootActiveLocation | undefined;
	/** DS-8's read-only-program-folder fallback fact — which settings
	 *  location the record took, and why; null when the record lives at the
	 *  policy's own answer. The owner's decision of 2026-12-25, carried as a
	 *  stable code for wave 4's agreed notice. */
	readonly settingsFallback: SettingsLocationFallback | null;
}

/** A resolved boot's established record facts — DS-8's identity-pass input
 *  (startup-data-location.ts reads it; the entry points thread it from the
 *  resolution into the runtime config). */
export interface BootActiveLocation {
	/** The settings file the operative record lives in — the re-confirm's
	 *  write target after a restore. */
	readonly settingsFile: string;
	/** The identity the active location was last confirmed under — the token
	 *  the comparison reads against the library's stamp. */
	readonly activeIdentity: LibraryIdentity;
}

/** The capability facts carrier (DS-12's composition): what the Data block's
 *  capability surface derives its managed arm from — the boot's OWN answers,
 *  threaded from the entry points' resolution through the runtime config,
 *  never re-derived by a consumer. `programDir` is the distribution's own
 *  directory (the policy's `webBundleAnchor` — the ONE anchor the resolution
 *  already carried): the portable preview's manifest source and the
 *  application families' target. */
export interface DataDirectoryFacts {
	readonly decision: LocationDecision;
	readonly settingsFile: string;
	readonly channelDefaultDataDir: string;
	readonly installKind: InstallKind;
	readonly settingsFallback: SettingsLocationFallback | null;
	readonly programDir: string;
}

/** The ONE mapping from a resolved boot onto the carrier — the resolution's
 *  answers verbatim (the fallback's effective channel default included, the
 *  answer the boot itself opened under). A refused boot carries no carrier:
 *  it resolved no root, and the recovery state names itself (the recovery
 *  surface's own inputs). */
export function dataDirectoryFactsOf(resolution: ResolvedBootDataRoot): DataDirectoryFacts {
	return {
		decision: resolution.decision,
		settingsFile: resolution.settingsFile,
		channelDefaultDataDir: resolution.channelDefaultDataDir,
		installKind: resolution.installKind,
		settingsFallback: resolution.settingsFallback,
		programDir: resolution.webBundleAnchor,
	};
}

/** DS-8's read-only-program-folder fallback fact (the owner's decision of
 *  2026-12-25): which settings location the record took, and why. Facts and
 *  a stable code — the interface's notice is agreed with the owner
 *  (`notice_program_readonly_*`, ui-texts.json) and wave 4 shows it; no
 *  sentence is written here. */
export interface SettingsLocationFallback {
	/** The per-user settings file the record took — the installed channels'
	 *  directory under a PER-COPY key (the program directory's digest: two
	 *  read-only ZIP copies on one PC never share one record). */
	readonly file: string;
	/** The one reason this build falls back: the settings file beside the
	 *  executable could not be written — the program folder is read-only
	 *  (a ZIP under Program Files, a Linux standalone in /opt). */
	readonly reason: "program_dir_unwritable";
	/** The program folder the write was refused for — the notice's
	 *  {programDir} (DS-14.3's agreed fact): the SAME directory the fallback
	 *  itself consulted (the policy's `webBundleAnchor`), carried on the fact
	 *  so every consumer shows the one folder, never a re-derivation. */
	readonly programDir: string;
}

/** The ZIP channel's fallback record path — the installed channels' own
 *  rule (the per-user settings directory beside the OS default,
 *  location-policy.ts's ONE naming) with a per-copy key: the program
 *  directory's SHA-256 digest, so two read-only ZIP copies on one PC never
 *  share one record (the installed channels' files are per channel; the
 *  fallback needs its own key). Exported as the ONE derivation — the
 *  fallback rows and the later status surfaces read the same spelling. */
export function zipFallbackSettingsFile(input: {
	readonly platform: string;
	readonly osDefaultDataDir: string;
	readonly programDir: string;
}): string {
	const copyKey = new Bun.CryptoHasher("sha256").update(input.programDir).digest("hex").slice(0, 12);
	return join(dirname(input.osDefaultDataDir), locationSettingsDirName(input.platform), `standalone-${copyKey}.json`);
}

/** The explicit first-use choice the machine never makes: an existing local
 *  library plus an unconsumed fresh seed (the manual-extraction-over-an-
 *  older-build case). Facts for wave 4's UI; nothing was decided. */
export interface FirstUseChoiceRequiredBoot {
	readonly kind: "first-use-choice-required";
	readonly legacyDataDir: string;
	readonly portableDataDir: string;
	readonly settingsFile: string;
}

/** A location record this build refuses — corrupt, or from a newer Vibe
 *  Tavern. The recovery UI of wave 4 owns the repair; the wiring initializes
 *  nothing (selection-store.ts's contract: a rejected record is never
 *  overwritten). */
export interface SettingsRejectedBoot {
	readonly kind: "settings-rejected";
	readonly reason: SelectionRejectionReason;
	readonly detail: string;
	readonly settingsFile: string;
}

export type BootDataRootResolution =
	| { readonly kind: "unmanaged"; readonly switchingUnavailableReason: SwitchingUnavailableReason }
	| ResolvedBootDataRoot
	| FirstUseChoiceRequiredBoot
	| SettingsRejectedBoot;

/** The refusal resolveStandalonePaths throws — the two answers that carry no
 *  paths, with the fact line as the message (the entry point logs it and
 *  refuses the start; the update paths read it as a soft, nothing-touched
 *  failure). The resolution rides along whole so a consumer never re-derives
 *  the facts. */
export class DataRootUnresolvedError extends Error {
	constructor(readonly resolution: FirstUseChoiceRequiredBoot | SettingsRejectedBoot, message: string) {
		super(message);
		this.name = "DataRootUnresolvedError";
	}
}

/** The refusal's fact line for the boot log — paths and state codes only
 *  (waves 1–3 write no interface sentence; first-use.ts's contract). */
export function describeBootRefusal(resolution: FirstUseChoiceRequiredBoot | SettingsRejectedBoot): string {
	if (resolution.kind === "first-use-choice-required") {
		return [
			"the data location needs an explicit first-use choice",
			`existing library at ${resolution.legacyDataDir}`,
			`portable default at ${resolution.portableDataDir}`,
			`(the choice is recorded in ${resolution.settingsFile})`,
		].join(" — ");
	}
	return [
		`the location settings record was rejected (${resolution.reason}: ${resolution.detail})`,
		resolution.settingsFile,
	].join(" — ");
}

/**
 * Resolve this launch's data root — the ONE composition of the policy, the
 * selection record and the first-use transaction (see the module header for
 * the precedence). Pure of interface copy; the only writes it can perform
 * are DS-3's own durable first-use transaction (the record and the library
 * stamp), on the locations its injected inputs name.
 */
export async function resolveBootDataRoot(options: BootPathOptions = {}): Promise<BootDataRootResolution> {
	const workingDir = options.workingDir ?? process.cwd();
	const env = options.env ?? process.env;
	const installKind = options.installKind ?? detectInstallKind();
	const osDefault = options.osDefaultDataDir;
	const policyInput = (selectedLocation?: string) => ({
		platform: process.platform,
		installKind,
		workingDir,
		rootDir: resolve(env.rootDir ?? workingDir),
		programDir: options.baseDir ?? dirname(process.execPath),
		osDefaultDataDir: osDefault ?? "",
		dataDirOverride: env.dataDir,
		dbPathOverride: env.dbPath,
		selectedLocation,
	});

	// The policy is the one precedence rule — including the unmanaged
	// verdict, whose reason code the caller keeps today's resolution under.
	const policy = resolveLocationPolicy(policyInput());
	if (!policy.managed) {
		return { kind: "unmanaged", switchingUnavailableReason: policy.switchingUnavailableReason };
	}

	// A managed resolution reads the per-user default (the installed channels'
	// own default, the legacy-library probe, the settings file's parent). The
	// check is here so a caller cannot forget the input: production supplies
	// standalone-paths.ts's defaultDataDir() value; a test a disposable root.
	if (osDefault === undefined || osDefault.length === 0) {
		throw validation("a managed data-root resolution needs the per-user OS default data dir", {
			reason: "os_default_data_dir_missing",
			installKind,
		});
	}

	// 1. The explicit override wins above the record and the seed — the
	//    first-use resolver is never consulted for it, and DS-8's apply sits
	//    behind this very check: a pending choice staged while the variable
	//    is set waits (never applied, never cancelled) — the override stays
	//    authoritative, and the interface explains the waiting switch in
	//    wave 4.
	if (policy.decision === "explicit-data-override") {
		return {
			kind: "resolved",
			installKind,
			decision: policy.decision,
			dataDir: policy.dataDir,
			dbPath: policy.dbPath,
			settingsFile: policy.settingsFile,
			channelDefaultDataDir: policy.channelDefaultDataDir,
			webBundleAnchor: policy.webBundleAnchor,
			firstUse: { status: "overridden" },
			switchApplied: null,
			activeLocation: undefined,
			settingsFallback: null,
		};
	}

	// 2. The record decides. The first-use resolver owns the whole decision
	//    table and the durable transaction; the policy supplies its answers
	//    as inputs (first-use.ts's wiring contract).
	//
	//    DS-8's read-only-program-folder fallback (the owner's decision of
	//    2026-12-25): for the ZIP channel, a settings location beside the
	//    executable that cannot be written — a ZIP extracted under Program
	//    Files, a Linux standalone in /opt — falls back to the per-user
	//    locations instead of refusing: the record takes the installed
	//    channels' per-user settings directory under a PER-COPY key (two
	//    read-only ZIP copies on one PC never share one record), and a
	//    fresh library initializes at the per-user OS default — the install
	//    works as it did before this plan and is not portable; a legacy
	//    library is retained exactly as everywhere else. A boot never
	//    guesses: the record beside the executable is read first, and the
	//    fallback is consulted only when that location cannot be written AND
	//    still holds no record. The fact rides as a stable code — wave 4
	//    shows the owner-agreed notice (`notice_program_readonly_*`); no
	//    sentence is written here.
	let settingsFallback: SettingsLocationFallback | null = null;
	let firstUse: FirstUseResolution;
	try {
		firstUse = await resolveFirstUse({
			settingsFile: policy.settingsFile,
			channelDefaultDataDir: policy.channelDefaultDataDir,
			osDefaultDataDir: osDefault,
		});
	} catch (error) {
		const refusedWrite = error instanceof DataLocationRefusedError && error.code === "settings_unwritable";
		const primaryStillMissing = (await readLocationSelection(policy.settingsFile)).status === "missing";
		if (!refusedWrite || installKind !== "standalone" || !primaryStillMissing) throw error;
		const fallbackFile = zipFallbackSettingsFile({
			platform: process.platform,
			osDefaultDataDir: osDefault,
			programDir: policy.webBundleAnchor,
		});
		firstUse = await resolveFirstUse({
			settingsFile: fallbackFile,
			channelDefaultDataDir: osDefault,
			osDefaultDataDir: osDefault,
		});
		settingsFallback = { file: fallbackFile, reason: "program_dir_unwritable", programDir: policy.webBundleAnchor };
	}
	// The settings file the operative record lives in — the primary, or the
	// fallback's when the record took it; every later consumer (the boot
	// apply, the identity pass's input, the answer) reads this ONE answer.
	const operativeSettingsFile = settingsFallback !== null ? settingsFallback.file : policy.settingsFile;

	if (firstUse.status === "first-use-choice-required") {
		return {
			kind: "first-use-choice-required",
			legacyDataDir: firstUse.legacyDataDir,
			portableDataDir: firstUse.portableDataDir,
			settingsFile: operativeSettingsFile,
		};
	}
	if (firstUse.status === "settings-rejected") {
		return {
			kind: "settings-rejected",
			reason: firstUse.reason,
			detail: firstUse.detail,
			settingsFile: operativeSettingsFile,
		};
	}

	// `open` or `initialized` — a root is named. An `open` boot first runs
	// DS-8's apply: the pending choice a copy staged becomes the active
	// location only here, operation-scoped and verified against the target's
	// journal and stamp (switch-activation.ts); the boot then continues from
	// the record the apply answered — the NEW active location when the switch
	// landed, the record's own active location untouched when it did not
	// (the pending stays for a later restart; neither library is lost).
	let switchApplied: PendingSwitchApply | null = null;
	let openDataDir = firstUse.dataDir;
	let openIdentity: LibraryIdentity | undefined;
	if (firstUse.status === "open") {
		const activation = await applyPendingBootSwitch(operativeSettingsFile, firstUse.record);
		switchApplied = activation.apply;
		openDataDir = activation.record.activeLocation;
		openIdentity = activation.record.activeIdentity;
		if (switchApplied !== null) {
			const suffix = switchApplied.state === "not-applied" ? ` (${switchApplied.refusalReason})` : "";
			console.log(`[data-root] Pending switch ${switchApplied.state}${suffix}: ${switchApplied.target}`);
		}
	}
	// The FINAL policy call re-derives the paths under the root that won
	// (the dbPath's one derivation, the same meaning the runtime-store seam
	// applies at the store open), and the transaction's row is the boot-log
	// fact the wiring logs once.
	if (firstUse.status === "initialized") {
		console.log(`[data-root] First-use initialization (${firstUse.via}): ${firstUse.dataDir}`);
	}
	const final = resolveLocationPolicy(policyInput(openDataDir));
	if (!final.managed) {
		// Unreachable by construction — the same install kind answered managed
		// above and the policy is pure in its inputs — but stated as a guard
		// so the compiler's contract never needs a cast.
		throw validation("the location policy answered unmanaged for a channel it had answered managed", {
			reason: "policy_answer_changed_mid_resolution",
			installKind,
		});
	}
	return {
		kind: "resolved",
		installKind,
		decision: final.decision,
		dataDir: final.dataDir,
		dbPath: final.dbPath,
		// The OPERATIVE record's home — the fallback's file when the record
		// took it — and the install's effective default, which the fallback
		// moved to the per-user OS default (a fresh library initializes
		// there; the wave-4 start-over text names this same default).
		settingsFile: operativeSettingsFile,
		channelDefaultDataDir: settingsFallback !== null ? osDefault : policy.channelDefaultDataDir,
		webBundleAnchor: policy.webBundleAnchor,
		firstUse:
			firstUse.status === "initialized"
				? { status: "initialized", via: firstUse.via }
				: { status: "open" },
		switchApplied,
		activeLocation:
			openIdentity === undefined
				? undefined
				: { settingsFile: operativeSettingsFile, activeIdentity: openIdentity },
		// The fallback's stable fact — which location the record took, and
		// why; wave 4 shows the owner-agreed notice from it.
		settingsFallback,
	};
}
