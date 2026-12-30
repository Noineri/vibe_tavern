/**
 * The USER-level Windows environment removal — the mechanism behind the
 * data-folder block's remove-variable button (DATA_DIRECTORY_SWITCH_PLAN
 * DS-12.4; the corrections' item 8, the owner's order of 2026-12-25). The
 * ORDER lives with the caller (data-directory-override-removal.ts): the
 * selection record is anchored to the booted root FIRST, and only then
 * does this module's seam run — a machine-level variable never reaches it
 * (the caller refuses `override_machine_env` before anything is written).
 *
 * The mechanism is the .NET environment setter through Windows PowerShell:
 * `[Environment]::SetEnvironmentVariable(name, $null, 'User')` deletes the
 * value from HKCU\Environment AND broadcasts the environment-change
 * message itself, so the shell and the processes it launches see the
 * removal without a sign-out (the plan's line: the change is broadcast).
 * `reg.exe delete` would skip the broadcast; the .NET route is the ONE
 * spawn that does both. The process spawns through an args array — never
 * through a shell — and the variable's name is interpolated with
 * PowerShell's own quoting (a single quote doubled), though in production
 * the name is always the provenance module's own constant.
 *
 * The seam is injectable (`RemoveUserEnvVariable`): a test injects a fake
 * that records its calls — a real registry write or a real broadcast never
 * runs under a test (the batch's hazard rule).
 */

import { OVERRIDE_ENV_VARIABLE } from "./override-provenance.js";

/** The variable the action removes — the provenance module's ONE spelling
 *  (override-provenance.ts), read by the caller and the tests alike. */
export { OVERRIDE_ENV_VARIABLE };

/** The seam the caller runs AFTER the record is anchored: remove the named
 *  variable from the USER-level Windows environment. A failure throws —
 *  the caller's answer then never claims the variable is gone. */
export type RemoveUserEnvVariable = (variable: string) => Promise<void>;

/** The production command's argv — exported as the ONE spelling so a test
 *  can pin the exact scope and the shell-free shape without spawning
 *  anything. */
export function userEnvRemovalCommand(variable: string): readonly string[] {
	const quoted = variable.replace(/'/g, "''");
	return [
		"powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		`[Environment]::SetEnvironmentVariable('${quoted}', $null, 'User')`,
	];
}

/** The production seam: the ONE real removal (see the module header). A
 *  non-zero exit or a spawn failure throws with the tool's own stderr —
 *  the variable is then NOT gone, and nothing may claim it is. */
export async function removeUserEnvVariableFromWindowsEnvironment(variable: string): Promise<void> {
	const proc = Bun.spawn([...userEnvRemovalCommand(variable)], { stdout: "pipe", stderr: "pipe" });
	const stderr = await new Response(proc.stderr).text();
	const exitCode = await proc.exited;
	if (exitCode !== 0) {
		throw new Error(`removing ${variable} from the user environment failed (exit ${exitCode}): ${stderr.trim()}`);
	}
}
