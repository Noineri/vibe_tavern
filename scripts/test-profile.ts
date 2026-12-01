import { constants, getPriority, setPriority } from "node:os";
import { join } from "node:path";

export const TEST_PROFILE_ENV = "VIBE_TAVERN_TEST_PROFILE";
export type TestProfile = "normal" | "gentle";

/** Opt-in only: neither the normal command nor CI changes its default budget. */
export function readTestProfile(environment: Readonly<Record<string, string | undefined>>, gentleFlag = false): TestProfile {
  if (gentleFlag) return "gentle";
  const value = environment[TEST_PROFILE_ENV];
  if (value === undefined || value === "" || value === "normal") return "normal";
  if (value === "gentle") return "gentle";
  throw new Error(`Invalid ${TEST_PROFILE_ENV}: ${value}; expected normal or gentle`);
}

export function getSuiteTestConcurrency(profile: TestProfile, normalConcurrency: number): number {
  return profile === "gentle" ? 1 : normalConcurrency;
}

export function getWebTestWorkers(profile: TestProfile): number {
  // Preserve the measured normal pool; gentle deliberately trades time for
  // headroom and retains --parallel=1's full global/module isolation.
  return profile === "gentle" ? 1 : 8;
}

/** Lower priority BEFORE the actual command starts, not by racing its PID. */
export function getTestProfileCommand(command: readonly string[], profile: TestProfile): readonly string[] {
  if (profile === "normal") return command;
  return [process.execPath, "--no-orphans", join(import.meta.dir, "test-profile.ts"), ...command];
}

async function main(): Promise<void> {
  const command = process.argv.slice(2);
  if (command[0] === "--") command.shift();
  if (command.length === 0) throw new Error("The gentle test launcher requires a command");
  // Never raise a process already running at an even lower priority. Children
  // inherit this nice level / Windows BelowNormal (or Idle) priority class.
  // Failure is explicit and occurs before the workload, never a silent retry
  // at normal priority. The caller's process priority is untouched.
  setPriority(0, Math.max(getPriority(), constants.priority.PRIORITY_BELOW_NORMAL));
  const child = Bun.spawn(command, {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
    env: { ...Bun.env, [TEST_PROFILE_ENV]: "gentle" },
  });
  process.exitCode = await child.exited;
}

if (import.meta.main) await main();
