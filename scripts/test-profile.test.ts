import { expect, test } from "bun:test";
import { constants, getPriority } from "node:os";
import { getSuiteTestConcurrency, getTestProfileCommand, getWebTestWorkers, readTestProfile } from "./test-profile.js";

// L1: (1) derived module/executable paths, no disk fixtures; (2) no global,
// registry or env mutations; (3) terminal child exits, no waits/timeouts;
// (4) runtime OS priority/constants; (5) no mocks/shared worker changes;
// (6) final argv, exit codes and child observations; (7) two tiny child
// commands, no DB, filesystem tree, build, provider or discovery setup.

test("normal remains the default and gentle is explicitly selected", () => {
  expect(readTestProfile({})).toBe("normal");
  expect(readTestProfile({ VIBE_TAVERN_TEST_PROFILE: "" })).toBe("normal");
  expect(readTestProfile({ VIBE_TAVERN_TEST_PROFILE: "normal" })).toBe("normal");
  expect(readTestProfile({ VIBE_TAVERN_TEST_PROFILE: "gentle" })).toBe("gentle");
  expect(readTestProfile({}, true)).toBe("gentle");
  expect(() => readTestProfile({ VIBE_TAVERN_TEST_PROFILE: "typo" })).toThrow("Invalid VIBE_TAVERN_TEST_PROFILE");
});

test("gentle caps both scheduling levels without changing normal budgets", () => {
  expect(getSuiteTestConcurrency("normal", 4)).toBe(4);
  expect(getSuiteTestConcurrency("normal", 2)).toBe(2);
  expect(getSuiteTestConcurrency("gentle", 8)).toBe(1);
  expect(getSuiteTestConcurrency("gentle", 2)).toBe(1);
  expect(getWebTestWorkers("normal")).toBe(8);
  expect(getWebTestWorkers("gentle")).toBe(1);
});

test("normal preserves argv while gentle adds a parent-death-safe priority launcher", () => {
  const command = [process.execPath, "-e", "process.exit(0)", "spaced argument", "--literal"];
  expect(getTestProfileCommand(command, "normal")).toEqual(command);
  const gentle = getTestProfileCommand(command, "gentle");
  expect(gentle[0]).toBe(process.execPath);
  expect(gentle).toContain("--no-orphans");
  expect(gentle.slice(-command.length)).toEqual(command);
});

async function run(command: readonly string[]) {
  const child = Bun.spawn([...getTestProfileCommand(command, "gentle")], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { exitCode, stdout, stderr };
}

test("the real launcher lowers priority before the actual command starts and forwards its environment", async () => {
  const parentPriority = getPriority();
  const result = await run([process.execPath, "-e", `import { getPriority } from "node:os";
    console.log(JSON.stringify({ priority: getPriority(), profile: process.env.VIBE_TAVERN_TEST_PROFILE }));`]);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual({
    priority: Math.max(parentPriority, constants.priority.PRIORITY_BELOW_NORMAL), profile: "gentle",
  });
  expect(getPriority()).toBe(parentPriority);
});

test("the real launcher forwards output and a failing command's exit status", async () => {
  const result = await run([process.execPath, "-e", 'console.log("stdout-marker"); console.error("stderr-marker"); process.exit(7)']);
  expect(result.exitCode).toBe(7);
  expect(result.stdout.trim()).toBe("stdout-marker");
  expect(result.stderr.trim()).toBe("stderr-marker");
});
