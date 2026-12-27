/**
 * The data-directory location policy — the ONE precedence rule across the
 * desktop channels, the managed modes and the environment overrides
 * (DS-1 of the data-directory switch plan).
 *
 * Pure by contract: no file system access inside it. Every base is an
 * injected input — the OS-convention default, the program directory, the
 * shell's working directory, the overrides and the selection — so a test
 * never touches a real profile directory, and DS-4's wiring (the entry
 * points and the path resolvers) supplies the real values at boot.
 *
 * Precedence for a managed channel, highest first:
 *   1. VIBE_TAVERN_DATA_DIR — the explicit data override. Wins in every
 *      channel and keeps exactly today's meaning: a relative value resolves
 *      against the shell's working directory, as every existing resolver
 *      (standalone-paths.ts, prod-server.ts, session-runtime-store.ts)
 *      already treats it. A blank or whitespace-only value is unset, never
 *      a path — today's meaning at every seam, where an empty variable is
 *      absent; DS-4 hands the raw environment value here.
 *   2. the selection store's active location (DS-2's record) — honored only
 *      when absolute. A relative one is ignored, never resolved against the
 *      shell's directory: guessing the user's library from where the shell
 *      happened to start is the silent replacement this plan forbids. DS-2
 *      persists the choice as an absolute path; DS-8 checks identity before
 *      any return.
 *   3. the channel default — the installed channels (inno-setup, npm) take
 *      the per-user OS default; the ZIP channel (the Windows ZIP and the
 *      Linux standalone) takes `<programDir>/data`, resolved against the
 *      program directory, never the shell working directory.
 *
 * VIBE_TAVERN_DB_PATH keeps exactly the meaning it has today at the one seam
 * that honors it (runtime/session/session-runtime-store.ts resolveDbPath):
 * it re-points the database ALONE — the database may lie outside the data
 * directory — and a relative value resolves against rootDir. A blank or
 * whitespace-only value is unset the same way as a blank data override.
 *
 * Unmanaged launch modes (docker; the dev family — `bun run prod`/the test
 * instance and the web dev server all classify `dev`; android) keep today's
 * resolution: the answer names the mode unmanaged with a stable reason code
 * and resolves NO paths — the caller keeps its own. The interface's
 * sentences for these codes are agreed with the owner before wave 4; none
 * is written here.
 *
 * The web bundle is independent of the selected root: `webBundleAnchor` is
 * the program directory in every row, whatever override or selection moved
 * the data directory. DS-4 wires `web/` from this anchor, never from the
 * selected root.
 *
 * Settings-file locations — the naming decisions DS-2 (the selection store),
 * DS-3 (the ZIP's first-use seed) and DS-4 (the updater's protected set)
 * build on:
 *   installed channels: a per-user settings file OUTSIDE the movable tree —
 *     a sibling directory of the OS default, channel-scoped file inside it:
 *     `<sibling>/VibeTavernLocation/<channel>.json` on Windows/macOS,
 *     `<sibling>/vibe-tavern-location/<channel>.json` on Linux (mirroring
 *     the OS default's own casing convention — `VibeTavern` vs
 *     `vibe-tavern`).
 *   ZIP channel: one protected settings file beside the executable,
 *     `<programDir>/.vibe-tavern-location.json` — DS-4 adds the name to the
 *     updater's PROTECTED_NAMES so a swap or rollback never touches it.
 */

import { posix, win32 } from "node:path";
import type { InstallKind } from "../../domain/update/install-kind.js";

/** The ZIP channel's settings file, beside the executable — the one name
 *  DS-4 adds to the updater's protected set (server/updater.ts
 *  PROTECTED_NAMES). Exported so that set reads the decision from here. */
export const ZIP_SETTINGS_FILENAME = ".vibe-tavern-location.json";

/** The distribution channels that may switch their data directory at all:
 *  the Windows installer (inno-setup), desktop Bun/npm, and the ZIP channel
 *  (the Windows ZIP and the Linux standalone, both classified standalone). */
export const MANAGED_INSTALL_KINDS = ["standalone", "inno-setup", "npm"] as const;

export type ManagedInstallKind = (typeof MANAGED_INSTALL_KINDS)[number];

/** Stable reason codes for "managed switching is unavailable here" — the
 *  code is the launch mode's own install kind. Wave 4 maps each to the
 *  owner-agreed sentence; DS-1 defines the codes, no sentence. */
export type SwitchingUnavailableReason = Exclude<InstallKind, ManagedInstallKind>;

export function isManagedInstallKind(kind: InstallKind): kind is ManagedInstallKind {
	// `includes` wants the wide element type: the one legal widening of the
	// const-asserted tuple above (a supertype read — `as any` is never the
	// tool). Deriving the guard from the array keeps ONE list — add a kind
	// to MANAGED_INSTALL_KINDS and the guard follows it, so no second
	// hand-written list can ever drift from the first.
	return (MANAGED_INSTALL_KINDS as readonly InstallKind[]).includes(kind);
}

export interface LocationPolicyInput {
	/** The OS the server runs on (process.platform). Selects the path
	 *  grammar — win32 for Windows-style paths, posix everywhere else — so
	 *  the table test's OS axis runs on any host; on a real launch the
	 *  selected ops are exactly node:path's platform defaults. */
	readonly platform: string;
	/** The distribution channel, from the shared install-kind classifier. */
	readonly installKind: InstallKind;
	/** The shell's working directory — the base for a RELATIVE data override
	 *  (today's meaning at every seam) and the anchor the ZIP default must
	 *  ignore. */
	readonly workingDir: string;
	/** VIBE_TAVERN_ROOT_DIR ?? cwd — the base for a RELATIVE DB override
	 *  (the runtime-store seam's meaning, session-runtime-store.ts
	 *  resolveDbPath). */
	readonly rootDir: string;
	/** The distribution's own directory: the executable's directory for a
	 *  compiled binary, the package root for npm (npm-server.ts passes
	 *  import.meta.dir). Anchors the ZIP data default, the ZIP settings
	 *  file and the web bundle. */
	readonly programDir: string;
	/** The OS-convention per-user default data dir, injected by the caller
	 *  (standalone-paths.ts defaultDataDir's value) — a test injects a
	 *  synthetic path, never a real profile directory. */
	readonly osDefaultDataDir: string;
	/** VIBE_TAVERN_DATA_DIR — the explicit data override. */
	readonly dataDirOverride?: string;
	/** VIBE_TAVERN_DB_PATH — the explicit database override. */
	readonly dbPathOverride?: string;
	/** The selection store's (DS-2) active location — an explicitly chosen
	 *  external library, persisted as an absolute path. */
	readonly selectedLocation?: string;
}

/** Which precedence level won the data root. */
export type LocationDecision = "explicit-data-override" | "selected-location" | "channel-default";

export interface ManagedLocationPolicy {
	readonly managed: true;
	readonly decision: LocationDecision;
	/** The data root that won. */
	readonly dataDir: string;
	/** The database file: the DB override's path, else `<dataDir>/vibe-tavern.db`. */
	readonly dbPath: string;
	/** The channel's own default root — where this channel would be WITHOUT
	 *  an override or a selection (DS-3's first-use logic reads it to tell a
	 *  fresh ZIP default from a chosen library). */
	readonly channelDefaultDataDir: string;
	/** Where this channel's selection file lives (DS-2 reads and writes
	 *  it; DS-4 protects it during swaps). */
	readonly settingsFile: string;
	/** The web bundle's anchor — the program directory, never the selected
	 *  root: switching the library never moves the frontend. */
	readonly webBundleAnchor: string;
}

export interface UnmanagedLocationPolicy {
	readonly managed: false;
	/** The stable reason code; the caller keeps today's resolution. */
	readonly switchingUnavailableReason: SwitchingUnavailableReason;
}

export type LocationPolicyResult = ManagedLocationPolicy | UnmanagedLocationPolicy;

/** The per-user settings dir's name, mirroring the OS default's own casing
 *  convention (VibeTavern on Windows/macOS, vibe-tavern on Linux). Exported
 *  since DS-8: the read-only-program-folder fallback derives its per-user
 *  record's path under the SAME rule — the installed channels' directory
 *  with a per-copy key — so no second spelling of the name can drift. */
export function locationSettingsDirName(platform: string): string {
	return platform === "linux" ? "vibe-tavern-location" : "VibeTavernLocation";
}

/** A blank or whitespace-only override is ABSENT, never a path. Every seam
 *  today treats an empty variable as unset (standalone-paths.ts and
 *  session-runtime-store.ts both test the value's truthiness before
 *  resolving it), and a library that silently became the shell's working
 *  directory would be the silent replacement this plan forbids. DS-4 hands
 *  the policy the raw environment values — an environment value is never a
 *  path just because it is set, so the blankness verdict is made here, once,
 *  for both overrides. Exported since DS-12: the override-provenance
 *  detector (override-provenance.ts) answers about the SAME variable and
 *  reads the SAME verdict — a blank override has no provenance, never a
 *  "launcher" answer about a path that does not exist. */
export function overrideOrUndefined(value: string | undefined): string | undefined {
	return value !== undefined && value.trim() === "" ? undefined : value;
}

/** Resolve the ONE precedence rule for this launch. See the module header. */
export function resolveLocationPolicy(input: LocationPolicyInput): LocationPolicyResult {
	if (!isManagedInstallKind(input.installKind)) {
		return { managed: false, switchingUnavailableReason: input.installKind };
	}

	const paths = input.platform === "win32" ? win32 : posix;

	// The ZIP channel keeps its data beside the executable; the installed
	// channels keep the per-user OS default.
	const channelDefaultDataDir =
		input.installKind === "standalone"
			? paths.resolve(input.programDir, "data")
			: input.osDefaultDataDir;

	// A persisted choice is absolute by contract (DS-2 writes it that way);
	// anything else is not a choice — ignored, never CWD-resolved.
	const selectedLocation =
		input.selectedLocation !== undefined && paths.isAbsolute(input.selectedLocation)
			? input.selectedLocation
			: undefined;

	const dataDirOverride = overrideOrUndefined(input.dataDirOverride);
	const dbPathOverride = overrideOrUndefined(input.dbPathOverride);

	const dataDir =
		dataDirOverride !== undefined
			? paths.resolve(input.workingDir, dataDirOverride)
			: selectedLocation !== undefined
				? selectedLocation
				: channelDefaultDataDir;
	const decision: LocationDecision =
		dataDirOverride !== undefined
			? "explicit-data-override"
			: selectedLocation !== undefined
				? "selected-location"
				: "channel-default";

	const dbPath =
		dbPathOverride !== undefined
			? paths.resolve(input.rootDir, dbPathOverride)
			: paths.resolve(dataDir, "vibe-tavern.db");

	const settingsFile =
		input.installKind === "standalone"
			? paths.join(input.programDir, ZIP_SETTINGS_FILENAME)
			: paths.join(
					paths.dirname(input.osDefaultDataDir),
					locationSettingsDirName(input.platform),
					`${input.installKind}.json`,
				);

	return {
		managed: true,
		decision,
		dataDir,
		dbPath,
		channelDefaultDataDir,
		settingsFile,
		webBundleAnchor: input.programDir,
	};
}
