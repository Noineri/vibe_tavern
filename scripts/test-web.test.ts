import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createWebTestCommand, createWebTestCommands, discoverWebTestFiles, failingFiles, filesWithTests, junitCrossAttribution, mergeWebTestReports, runWebTestCli } from "./test-web.js";

interface CliResult {
	readonly exitCode: number;
	readonly output: string;
	readonly errors: string;
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function makeRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "vibe-tavern-test-web-"));
	temporaryDirectories.push(root);
	return root;
}

async function writeFixture(root: string, relativePath: string, body = "expect(true).toBe(true);"): Promise<void> {
	const path = join(root, relativePath);
	await mkdir(dirname(path), { recursive: true });
	await Bun.write(
		path,
		`import { expect, test } from "bun:test";\ntest("fixture", async () => {\n${body}\n});\n`,
	);
}

async function runCli(root: string, args: readonly string[]): Promise<CliResult> {
	const output: string[] = [];
	const errors: string[] = [];
	const exitCode = await runWebTestCli(
		args,
		root,
		(message) => output.push(message),
		(message) => errors.push(message),
	);
	return { exitCode, output: output.join("\n"), errors: errors.join("\n") };
}

function command(files: readonly string[], randomize = false, seed: string | undefined = undefined): readonly string[] {
	return createWebTestCommand(files, "report.xml", { randomize, seed });
}

// Gentle additions: all fixtures use makeRoot/afterEach; no outer global/env
// patches or mocks; terminal child/JUnit observations, no sleeps or timeouts;
// derived paths and one native isolated worker; no DB/build/provider setup.
test("gentle commands retain every file, isolation, seed, timeout and unique batch reports", () => {
	const files = Array.from({ length: 800 }, (_, index) => `apps/web/src/${"nested/".repeat(8)}gentle-${index}.test.tsx`);
	const commands = createWebTestCommands(files, "report.xml", { randomize: true, seed: "4321", profile: "gentle" });
	expect(commands.length).toBeGreaterThan(1);
	expect(commands.flatMap((args) => args.slice(args.indexOf("--reporter-outfile") + 2))).toEqual(files);
	for (const args of commands) {
		expect(args).toContain("--parallel=1");
		expect(args).toContain("45000");
		expect(args).toContain("--randomize");
		expect(args[args.indexOf("--seed") + 1]).toBe("4321");
		expect(args.reduce((length, arg) => length + JSON.stringify(arg).length + 1, 0)).toBeLessThanOrEqual(24_000);
	}
	expect(new Set(commands.map((args) => args[args.indexOf("--reporter-outfile") + 1])).size).toBe(commands.length);
});

test("gentle CLI runs all discovered files with fresh globals and modules on its one worker", async () => {
	const root = await makeRoot();
	const module = join(root, "apps/web/test/shared-state.ts");
	await mkdir(dirname(module), { recursive: true });
	await Bun.write(module, "export const state = { seen: false };\n");
	const body = `const { state } = await import("./shared-state.js");
		expect(state.seen).toBe(false); state.seen = true;
		expect(Reflect.has(globalThis, "gentleIsolationProbe")).toBe(false);
		Reflect.set(globalThis, "gentleIsolationProbe", true);`;
	await writeFixture(root, "apps/web/test/first.test.ts", body);
	await writeFixture(root, "apps/web/test/second.test.ts", body);
	await writeFixture(root, "apps/web/test/harness.smoke.test.tsx");
	const result = await runCli(root, ["--gentle"]);
	expect(result.exitCode).toBe(0);
	expect(result.output).toContain("max 1 workers");
	expect(result.output).toContain("Web tests: PASS (3 files)");
	expect(result.errors).toBe("");
});

test("gentle CLI keeps failure and zero-test guards armed", async () => {
	const root = await makeRoot();
	await writeFixture(root, "apps/web/test/fail.test.ts", "expect(1).toBe(2);");
	const failed = await runCli(root, ["--gentle", "apps/web/test/fail.test.ts"]);
	expect(failed.exitCode).toBe(1);
	expect(failed.errors).toContain("Web test files with failures");
	await Bun.write(join(root, "apps/web/test/empty.test.ts"), "export {};\n");
	const empty = await runCli(root, ["--gentle", "apps/web/test/empty.test.ts"]);
	expect(empty.exitCode).toBe(1);
	expect(empty.errors).toContain("Web test files declaring zero tests (1)");
});

test("gives the suite the same timeout headroom on every platform", () => {
	// Same hazard as the packages/services suites: a loaded runner blows through
	// bun's default 5s per-test timeout. Windows is the worst case, but suites now
	// run several at a time, so contention reaches Linux too. See scripts/test.ts.
	expect(command(["a.test.tsx"])).toContain("--timeout");
	expect(command(["a.test.tsx"])).toContain("45000");
});

test("runs every file under a bounded pool of isolated workers", () => {
	// This assertion is the structural successor to "one subprocess per file":
	// `--parallel=N` implies `--isolate`, which is what buys the property the web
	// suite cannot lose — a fresh global AND module registry per file, so the
	// happy-dom window dom-env.ts registers (and deliberately never unregisters)
	// cannot survive into a DOM-averse file such as avatar.test.ts.
	//
	// Pinned structurally rather than behaviourally on purpose: a leak only
	// surfaces when two specific files share a worker, so a fixture-based probe
	// would pass or fail on scheduling. The real suite was verified instead —
	// all 217 files forced through a single worker (`--parallel=1`): 2304 pass,
	// 0 fail. Dropping `--parallel` here reverts to a shared registry, which is
	// exactly what this catches.
	//
	// The cap also keeps the suite from oversubscribing the box while
	// scripts/test.ts runs the other seven alongside it.
	expect(command(["a.test.tsx", "b.test.tsx"])).toContain("--parallel=8");
});

test("passes randomized ordering and its seed through to bun", () => {
	// The reproducible successor to the old --reverse flag: --reverse could only
	// ever try one alternative order, and per-file isolation made in-process order
	// dependence structurally impossible anyway. A seed makes a shuffled failure
	// replayable.
	expect(command(["a.test.tsx"], false)).not.toContain("--randomize");
	expect(command(["a.test.tsx"], true)).toContain("--randomize");
	const seeded = command(["a.test.tsx"], true, "1234");
	expect(seeded).toContain("--seed");
	expect(seeded[seeded.indexOf("--seed") + 1]).toBe("1234");
});

test("bounds command length without losing files, isolation, seed or per-batch reports", () => {
	const files = Array.from({ length: 800 }, (_, index) => `apps/web/src/components/${"nested/".repeat(5)}fixture-${index}.test.tsx`);
	const commands = createWebTestCommands(files, "report.xml", { randomize: true, seed: "1234" });
	expect(commands.length).toBeGreaterThan(1);
	expect(commands.flatMap((args) => args.slice(args.indexOf("--reporter-outfile") + 2))).toEqual(files);
	for (const args of commands) {
		expect(args.reduce((length, arg) => length + JSON.stringify(arg).length + 1, 0)).toBeLessThanOrEqual(24_000);
		expect(args).toContain("--parallel=8");
		expect(args).toContain("--randomize");
		expect(args[args.indexOf("--seed") + 1]).toBe("1234");
	}
	expect(new Set(commands.map((args) => args[args.indexOf("--reporter-outfile") + 1])).size).toBe(commands.length);
});

test("merges batch coverage and later-batch failures into one JUnit document", () => {
	const merged = mergeWebTestReports([
		'<?xml version="1.0"?><testsuites><testsuite><testcase file="apps/web/a.test.ts" name="a" /></testsuite></testsuites>',
		'<?xml version="1.0"?><testsuites><testsuite><testcase file="apps/web/b.test.ts" name="b"><failure>later batch failure</failure></testcase></testsuite></testsuites>',
	]);
	expect([...filesWithTests(merged)]).toEqual(["apps/web/a.test.ts", "apps/web/b.test.ts"]);
	expect(failingFiles(merged).get("apps/web/b.test.ts")?.entries[0]?.message).toBe("later batch failure");
	expect(merged.match(/<testsuites>/g)).toHaveLength(1);
	expect(merged.match(/<\/testsuites>/g)).toHaveLength(1);
	expect(merged).not.toContain("<?xml");
});

test("reads covered files out of a JUnit report", () => {
	// The zero-test guard's only input. `bun test` exits 0 for a file that
	// registers nothing, so an empty file is invisible without this.
	const report = `<testsuites>
  <testsuite name="a" file="apps/web/test/a.test.ts" tests="1">
    <testcase name="one" classname="" time="0.1" file="apps/web/test/a.test.ts" assertions="1" />
  </testsuite>
</testsuites>`;
	expect([...filesWithTests(report)]).toEqual(["apps/web/test/a.test.ts"]);
	expect(filesWithTests("<testsuites></testsuites>").size).toBe(0);
});

test("re-slashes the platform separators the JUnit reporter writes", () => {
	// Pins the Windows shape from every platform. The reporter emits the native
	// separator, while every file key in this script is forward-slashed; without
	// the conversion the guard matches nothing on Windows and reports all 226
	// files as declaring zero tests.
	const windowsReport = String.raw`<testsuites>
  <testsuite name="a" file="apps\web\test\a.test.ts" tests="1">
    <testcase name="one" classname="" time="0.1" file="apps\web\test\a.test.ts" assertions="1" />
  </testsuite>
</testsuites>`;
	expect([...filesWithTests(windowsReport)]).toEqual(["apps/web/test/a.test.ts"]);
});

test("counts failing test cases per file with names and messages, ignoring passes and platform separators", () => {
	// The truncation-proof failure list (see failingFiles doc comment): GitHub's
	// "... N additional diagnostic sections omitted" eats the failing test names
	// on every red CI run of a large suite — twice on PR #39 — so the summary
	// itself must name the files. Failure bodies contain nested XML and escaped
	// quotes; passes are self-closing. Names+messages matter because a
	// file-level error lands in JUnit WITHOUT bun ever naming it in the tally.
	const report = String.raw`<testsuites>
  <testsuite name="a" file="apps\web\test\a.test.ts" tests="2">
    <testcase name="pass" classname="" time="0.1" file="apps\web\test\a.test.ts" assertions="1" />
    <testcase name="boom" classname="" time="0.1" file="apps\web\test\a.test.ts" assertions="1"><failure>Expected: 1&lt;br&gt;Received: 2 — a &quot;quoted&quot; diff&lt;stack frame hidden&gt;</failure></testcase>
  </testsuite>
  <testsuite name="b" file="apps/web/src/b.test.tsx" tests="2">
    <testcase name="hard" classname="" time="0.1" file="apps/web/src/b.test.tsx" assertions="0"><error message="TypeError: undefined is not an object"></error></testcase>
    <testcase name="ok" classname="" time="0.1" file="apps/web/src/b.test.tsx" assertions="1" />
  </testsuite>
</testsuites>`;
	const failing = [...failingFiles(report).values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	expect(failing.map((f) => [f.file, f.count])).toEqual([
		["apps/web/src/b.test.tsx", 1],
		["apps/web/test/a.test.ts", 1],
	]);
	expect(failing[0]?.entries[0]?.name).toBe("hard");
	expect(failing[1]?.entries[0]?.message).toContain('Received: 2 — a "quoted" diff');
	expect(failing[1]?.entries[0]?.message).not.toContain("stack frame hidden");
	expect(failingFiles("<testsuites></testsuites>").size).toBe(0);
});

test("junitCrossAttribution flags a junit file that disagrees with the failing stack frame", () => {
	// --parallel junit cross-attribution, observed on Bun 1.4.0 (PR #39, runs 34664917488 /
	// 34668434046): the testcase name+file come from one worker while the failure
	// message (and its stack frame) come from another — a four-CI-cycle chase
	// before the pattern was named. The stack is the thing to trust.
	const galleryFile = "apps/web/src/api/gallery-api.test.ts";
	const crossMsg = 'AssertionError: expect(received).toBe(expected)\n\nExpected: "https://x/v1"\nReceived: "https://x"\n at apps/web/src/components/settings/provider/tts/TtsProfileEditor.test.tsx:364:34';
	expect(junitCrossAttribution(galleryFile, crossMsg)).toBe(
		"junit filed under apps/web/src/api/gallery-api.test.ts, stack points to apps/web/src/components/settings/provider/tts/TtsProfileEditor.test.tsx — parallel junit cross-attribution, trust the stack",
	);
	// Agreement → silent.
	expect(junitCrossAttribution("apps/web/src/components/settings/provider/tts/TtsProfileEditor.test.tsx", crossMsg)).toBeNull();
	// No stack frame, or a non-test frame (e.g. source file) → silent.
	expect(junitCrossAttribution(galleryFile, "plain assertion failure, no frame")).toBeNull();
	expect(junitCrossAttribution(galleryFile, " at services/api/src/shared/foo.ts:1:2")).toBeNull();
	// Windows-slashed and parenthesized frames normalize.
	expect(
		junitCrossAttribution(galleryFile, " at (apps\\web\\src\\lib\\x.test.ts:5:6"),
	).toBe("junit filed under apps/web/src/api/gallery-api.test.ts, stack points to apps/web/src/lib/x.test.ts — parallel junit cross-attribution, trust the stack");
});

test("the cross-attribution frame check reads the full failure text, not the 200-char cut", () => {
	// SC-8b harness fix: parseFailingEntry used to cap the failure text at 200
	// characters BEFORE junitCrossAttribution read it, so the guard went silent
	// exactly where it matters most — long failure messages whose stack frame
	// sits at the end. The motivating shape: the frame-runtime freshness test
	// throws the generator's sizes plus the first diverging byte, so in SC-8a
	// the stale-artifact failure surfaced only in the full web suite, filed
	// under the wrong file, and took three runs to isolate because the «trust
	// the stack» warning never printed. The parser now keeps the full cleaned
	// text as `fullMessage`; only the on-screen summary line stays cut.
	const filedUnder = "apps/web/src/components/shared/SegmentedControl.test.tsx";
	const frame = "apps/web/src/lib/experience-frame-runtime.test.ts";
	const filler = "A".repeat(260);
	const body = `generator --check failed (exit 1): experience-frame-runtime.source.ts is STALE: ${filler} committed: 149793 bytes, fresh build: 150812 bytes, first divergence at byte 34767 — bun run gen:experience-frame-runtime at ${frame}:57:12`;
	const report = `<testsuites>
  <testsuite name="a" file="${filedUnder}" tests="1">
    <testcase name="the committed artifact byte-matches a fresh generator run" classname="" time="0.1" file="${filedUnder}" assertions="1"><failure>${body}</failure></testcase>
  </testsuite>
</testsuites>`;
	const entry = failingFiles(report).get(filedUnder)?.entries[0];
	expect(entry).toBeDefined();
	// The on-screen line stays cut — and the frame sits past the cut.
	expect(entry?.message.length).toBe(200);
	expect(entry?.message).not.toContain(frame);
	// The frame check reads the full text, so the warning fires.
	expect(entry?.fullMessage).toContain(`at ${frame}:57:12`);
	expect(junitCrossAttribution(filedUnder, entry?.fullMessage ?? "")).toBe(
		`junit filed under ${filedUnder}, stack points to ${frame} — parallel junit cross-attribution, trust the stack`,
	);
});

test("discovers normalized source tests in lexical order and appends the harness canary", async () => {
	// Given
	const root = await makeRoot();
	await writeFixture(root, "apps/web/src/zeta.test.ts");
	await writeFixture(root, "apps/web/src/nested/alpha.test.tsx");
	await writeFixture(root, "apps/web/test/bun-plugin-data-component.test.ts");
	await writeFixture(root, "apps/web/test/harness.smoke.test.tsx");
	await Bun.write(join(root, "apps/web/src/nested/not-a-test.ts"), "export {};\n");
	await Bun.write(join(root, "apps/web/test/dom-env.ts"), "export {};\n");

	// When
	const files = await discoverWebTestFiles(root);

	// Then
	expect(files).toEqual([
		"apps/web/src/nested/alpha.test.tsx",
		"apps/web/src/zeta.test.ts",
		"apps/web/test/bun-plugin-data-component.test.ts",
		"apps/web/test/harness.smoke.test.tsx",
	]);
});

test("runs only selected positional files", async () => {
	// Given
	const root = await makeRoot();
	await writeFixture(root, "apps/web/test/selected.test.ts", 'console.log("SELECTED-MARKER");');
	await writeFixture(root, "apps/web/test/ignored.test.ts", 'console.log("IGNORED-MARKER");');

	// When
	const result = await runCli(root, ["apps/web/test/selected.test.ts"]);

	// Then
	expect(result.exitCode).toBe(0);
	expect(result.output).toContain("SELECTED-MARKER");
	expect(result.output).not.toContain("IGNORED-MARKER");
});

test("propagates a failing fixture as a nonzero result", async () => {
	// Given
	const root = await makeRoot();
	await writeFixture(root, "apps/web/test/failing.test.ts", "expect(1).toBe(2);");
	await writeFixture(root, "apps/web/test/passing.test.ts");

	// When
	const result = await runCli(root, [
		"apps/web/test/failing.test.ts",
		"apps/web/test/passing.test.ts",
	]);

	// Then
	expect(result.exitCode).toBe(1);
	expect(result.output).toContain("Web tests: FAIL");
	// bun's own reporter names the failing file and assertion; the orchestrator
	// forwards that verbatim rather than re-deriving a second summary from the
	// JUnit report. Match the basename only — that forwarded text carries the
	// platform separator, so a slashed path would not match on Windows.
	expect(result.output).toContain("(fail)");
	expect(result.output).toContain("failing.test.ts");
});

test("rejects a default suite with zero discovered source tests", async () => {
	// Given
	const root = await makeRoot();
	await writeFixture(root, "apps/web/test/harness.smoke.test.tsx");

	// When
	const result = await runCli(root, []);

	// Then
	expect(result.exitCode).toBe(1);
	expect(result.output).toContain("No web source test files discovered");
});

test("rejects a selected file that declares zero tests", async () => {
	// bun test is happy to run a file that registers nothing and exit 0, so a
	// test file gutted down to `export {}` would otherwise pass forever.
	const root = await makeRoot();
	const path = join(root, "apps/web/test/empty.test.ts");
	await mkdir(dirname(path), { recursive: true });
	await Bun.write(path, "export {};\n");

	// When
	const result = await runCli(root, ["apps/web/test/empty.test.ts"]);

	// Then
	expect(result.exitCode).toBe(1);
	expect(result.errors).toContain("Web test files declaring zero tests (1)");
	expect(result.errors).toContain("apps/web/test/empty.test.ts");
});

test("rejects duplicate selected paths after normalization", async () => {
	// Given
	const root = await makeRoot();
	await writeFixture(root, "apps/web/test/duplicate.test.ts");

	// When
	const result = await runCli(root, [
		"apps/web/test/duplicate.test.ts",
		"./apps/web/test/duplicate.test.ts",
	]);

	// Then
	expect(result.exitCode).toBe(1);
	expect(result.output).toContain("Duplicate web test file: apps/web/test/duplicate.test.ts");
});

test("rejects a missing selected test file before spawning", async () => {
	// Given
	const root = await makeRoot();

	// When
	const result = await runCli(root, ["apps/web/test/missing.test.ts"]);

	// Then
	expect(result.exitCode).toBe(1);
	expect(result.output).toContain("Missing web test file: apps/web/test/missing.test.ts");
});

test("rejects a path outside the repository root", async () => {
	// Given
	const root = await makeRoot();

	// When
	const result = await runCli(root, ["../escape.test.ts"]);

	// Then
	expect(result.exitCode).toBe(1);
	expect(result.output).toContain("Web test file must be inside the repository root");
});

test("rejects unknown flags with a distinct exit code", async () => {
	// Given
	const root = await makeRoot();

	// When
	const result = await runCli(root, ["--nope"]);

	// Then
	expect(result.exitCode).toBe(2);
	expect(result.output).toContain("Invalid web test arguments");
});
