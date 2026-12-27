/**
 * The VIBE_TAVERN_DATA_DIR override's provenance (DS-12's composition tail;
 * the corrections' item 8): WHERE the variable that governs this boot
 * lives, as far as the app can tell — the user's Windows environment (the
 * removable one: the Data block's remove-variable button acts on it), a
 * machine-level one (never touched by any removal), or the launching
 * shortcut/script (the block shows the instruction sentence instead).
 *
 * The detection runs ONCE per process, at boot: the composition awaits
 * `detectOverrideSource` while it composes the Data block's surface, and
 * every later call reads the memo. The variable cannot change under a
 * running process, and the registry probes are not free to repeat.
 *
 * The blankness verdict is location-policy.ts's `overrideOrUndefined` —
 * the ONE verdict (a blank or whitespace-only value is unset, never a
 * path), imported, never re-spelled: a blank override has no provenance,
 * never a "launcher" answer about a path that does not exist.
 *
 * The Windows probes read the registry through `reg query` — the user hive
 * first (the removable one), the machine hive second. A stored value that
 * differs from the one this process inherited is NOT the provenance: the
 * variable the app actually booted under then comes from somewhere else (a
 * shortcut or script), and naming the registry would promise a removal
 * that changes nothing. Any probe failure (reg.exe missing, a non-zero
 * exit, an unreadable output) reads as "cannot confirm" — the next
 * candidate answers, and the honest end of the chain is `launcher`.
 *
 * Tests never touch the real registry or the real environment: they drive
 * `resolveOverrideSource` over injected seams (or `detectOverrideSource`
 * with injected seams plus the memo reset in afterAll — the memo is
 * process-global, the shared api-suite process reads it again).
 */

import type { CapabilityOverrideSource } from "../../api/adapters/data-directory-capability.js";
import { overrideOrUndefined } from "./location-policy.js";

/** The override's production name — spelled once, read by the probes and
 *  the seams alike. */
export const OVERRIDE_ENV_VARIABLE = "VIBE_TAVERN_DATA_DIR";

/** The Windows registry locations of the two environment levels, in probe
 *  order — the user's own first (HKCU\Environment, the removable one), the
 *  machine's second (the session-manager environment, never modified by
 *  this app). */
const REGISTRY_PROBE_COMMANDS = {
	user: ["reg", "query", "HKCU\\Environment", "/v", OVERRIDE_ENV_VARIABLE],
	machine: ["reg", "query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "/v", OVERRIDE_ENV_VARIABLE],
} as const;

/** Which registry level a probe reads. */
export type OverrideRegistryScope = keyof typeof REGISTRY_PROBE_COMMANDS;

export interface OverrideProvenanceSeams {
	/** The OS the server runs on (process.platform). */
	readonly platform: string;
	/** The raw environment value (process.env.VIBE_TAVERN_DATA_DIR) — the
	 *  blankness verdict is the policy's, not the caller's. */
	readonly rawOverride: string | undefined;
	/** The stored value of the variable at one registry level, or null when
	 *  the level does not hold it (or the probe cannot tell). */
	readonly probeRegistryValue: (scope: OverrideRegistryScope) => Promise<string | null>;
}

/** `reg query` prints `<key>\n<variable>  <type>  <value>` — the value is
 *  the rest of the variable's line after the REG_ type (a path with spaces
 *  included). A line without the REG_ type column answers null: the probe
 *  cannot tell, and the caller moves to the next candidate. */
function registryValueFromOutput(stdout: string): string | null {
	const line = stdout
		.split(/\r?\n/)
		.find((row) => row.trimStart().toUpperCase().startsWith(OVERRIDE_ENV_VARIABLE));
	if (line === undefined) return null;
	const match = new RegExp(`^\\s*${OVERRIDE_ENV_VARIABLE}\\s+REG_[A-Z_]+\\s(.*)$`, "i").exec(line);
	return match === null ? null : match[1].trim();
}

/** The production registry probe: `reg query` over the level's own command,
 *  every failure reading as "cannot confirm" (see the module header). */
async function queryRegistryValue(scope: OverrideRegistryScope): Promise<string | null> {
	try {
		const proc = Bun.spawn([...REGISTRY_PROBE_COMMANDS[scope]], { stdout: "pipe", stderr: "pipe" });
		const stdout = await new Response(proc.stdout).text();
		await proc.exited;
		return registryValueFromOutput(stdout);
	} catch {
		return null;
	}
}

/** The stored registry value must EQUAL the value this process inherited
 *  (whitespace-insensitive — a trailing space never demotes a provenance):
 *  a stale or different stored value is not where this boot's variable
 *  came from (see the module header). */
function storedValueMatches(stored: string, inherited: string): boolean {
	return stored.trim() === inherited.trim();
}

/** The detector over injected seams — the ONE derivation of the provenance
 *  (the module header). */
export async function resolveOverrideSource(seams: OverrideProvenanceSeams): Promise<CapabilityOverrideSource | null> {
	const override = overrideOrUndefined(seams.rawOverride);
	if (override === undefined) return null;
	if (seams.platform === "win32") {
		const user = await seams.probeRegistryValue("user");
		if (user !== null && storedValueMatches(user, override)) return "user-env";
		const machine = await seams.probeRegistryValue("machine");
		if (machine !== null && storedValueMatches(machine, override)) return "machine-env";
	}
	// Non-win32, or win32 without a confirming registry value: the variable
	// came from the launching shortcut/script (or a level the app cannot
	// see) — the instruction sentence, never a removable-variable promise.
	return "launcher";
}

/** The production seams: the real environment value and the real registry
 *  probes. A test never constructs these. */
function productionSeams(): OverrideProvenanceSeams {
	return {
		platform: process.platform,
		rawOverride: process.env[OVERRIDE_ENV_VARIABLE],
		probeRegistryValue: queryRegistryValue,
	};
}

let memo: Promise<CapabilityOverrideSource | null> | undefined;

/** The override's provenance for THIS process — computed once (run at boot;
 *  every later call reads the memo). The seams parameter exists for the
 *  tests alone: production always calls it bare. */
export function detectOverrideSource(seams: OverrideProvenanceSeams = productionSeams()): Promise<CapabilityOverrideSource | null> {
	memo ??= resolveOverrideSource(seams);
	return memo;
}

/** Test seam — the memo is process-global; a test that primes it resets it
 *  so a later file in the shared api-suite process never reads a stale
 *  provenance. */
export function __resetOverrideProvenanceForTests(): void {
	memo = undefined;
}
