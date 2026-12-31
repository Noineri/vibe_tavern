import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { RUN_ROOT_PREFIX, SPOT_ROOT_PREFIX, TEST_ROOT_STALE_MS } from "./test-temp-cleanup.js";
import type { QuarantineEntry } from "./test-quarantine.js";
import {
	createTestSuites,
	runTestCli,
	runTestSuites,
	suiteConcurrency,
	type TestSuite,
} from "./test.js";

const cwd = import.meta.dir;
const root = resolve(import.meta.dir, "..");

async function runTestScript(args: readonly string[]) {
	const child = Bun.spawn(["bun", "scripts/test.ts", ...args], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

describe("test suite orchestration", () => {
	// Gentle-profile additions: derived paths/private swept roots; no global
	// patches or mocks; parked dispatch promise and terminal child exits;
	// runtime OS paths/priority; isolated child state and stable result pins;
	// tiny native fixtures only, no DB, build, provider or timeout changes.
	test("gentle mode serializes every suite even when a larger pool is requested", async () => {
		const tempBase = await mkdtemp(join(tmpdir(), "vibe-tavern-gentle-pool-"));
		const firstDispatch = Promise.withResolvers<void>();
		const started: string[] = [];
		const suites = [0, 4, 0].map((exitCode, index) => ({
			name: `probe-${index}`, cwd,
			command: [process.execPath, "-e", `console.log(process.env.VIBE_TAVERN_TEST_PROFILE); process.exit(${exitCode})`],
		}));
		const running = runTestSuites(suites, (suite) => {
			started.push(suite.name);
			firstDispatch.resolve();
		}, { tempBase, concurrency: 8, profile: "gentle" });
		try {
			await firstDispatch.promise;
			// The dispatch callback precedes that suite's awaited mkdtemp, so no
			// first child can finish before this observation of the worker pool.
			expect(started).toEqual(["probe-0"]);
			const results = await running;
			expect(started).toEqual(["probe-0", "probe-1", "probe-2"]);
			expect(results.map((result) => result.exitCode)).toEqual([0, 4, 0]);
			for (const result of results) expect(result.stdout.trim()).toBe("gentle");
		} finally {
			await running;
			await rm(tempBase, { recursive: true, force: true });
		}
	});

	test("gentle CLI selection preserves scope, continuation and failure reporting", async () => {
		const suites = [
			{ name: "excluded", cwd, command: [process.execPath, "-e", "process.exit(9)"] },
			{ name: "fail", cwd, command: [process.execPath, "-e", "process.exit(4)"] },
			{ name: "pass", cwd, command: [process.execPath, "-e", "process.exit(0)"] },
		];
		const output: string[] = [];
		const code = await runTestCli(suites, ["--gentle", "fail", "pass"], (line) => output.push(line), process.platform, {});
		expect(code).toBe(1);
		expect(output.join("\n")).toContain("max 1 at a time");
		expect(output.join("\n")).toContain("gentle");
		expect(output.join("\n")).toContain("[2/2] pass");
		expect(output.join("\n")).toContain("Suites: 1 passed, 1 failed");
		expect(output.join("\n")).not.toContain("excluded");
	});

	test("an explicitly selected environment profile is honored and invalid profiles fail before dispatch", async () => {
		const suite = { name: "probe", cwd, command: [process.execPath, "-e", "process.exit(0)"] };
		const output: string[] = [];
		expect(await runTestCli([suite], [], (line) => output.push(line), process.platform, { VIBE_TAVERN_TEST_PROFILE: "gentle" })).toBe(0);
		expect(output.join("\n")).toContain("max 1 at a time");
		output.length = 0;
		expect(await runTestCli([suite], [], (line) => output.push(line), process.platform, { VIBE_TAVERN_TEST_PROFILE: "typo" })).toBe(1);
		expect(output.join("\n")).toContain("Invalid VIBE_TAVERN_TEST_PROFILE");
		expect(output.join("\n")).not.toContain("[1/1]");
	});

	test("gives child suites one disposable temp root and removes it after the run", async () => {
		const tempBase = await mkdtemp(join(tmpdir(), "vibe-tavern-orchestrator-test-"));
		try {
			const suites = [{
				name: "temp-probe",
				cwd,
				command: [
					process.execPath,
					"-e",
					'import { tmpdir } from "node:os"; await Bun.write(`${tmpdir()}/probe.txt`, "ok"); console.log(tmpdir())',
				],
			}] as const satisfies readonly TestSuite[];

			const [result] = await runTestSuites(suites, undefined, { tempBase });
			const childTemp = result?.stdout.trim();

			expect(result?.exitCode).toBe(0);
			expect(childTemp?.startsWith(tempBase)).toBe(true);
			expect(await Bun.file(join(childTemp ?? "", "probe.txt")).exists()).toBe(false);
		} finally {
			await rm(tempBase, { recursive: true, force: true });
		}
	});

	test("gives every bun:test suite the same timeout headroom on every platform", () => {
		// A loaded runner blows through bun's default 5s per-test timeout on any
		// suite that touches SQLite and the filesystem — `db` was the first to hit
		// it, `api` (avatar adapter) the second. Windows is the worst case, but the
		// pool in runTestSuites puts several suites on the box at once, so the same
		// contention reaches Linux; the headroom is unconditional.
		const bunTestSuites = createTestSuites().filter((suite) => suite.command[1] === "test");
		expect(bunTestSuites.map((suite) => suite.name)).toEqual([
			"api",
			"db",
			"scripts",
			"prompt-pipeline",
			"api-contracts",
			"import-export",
			"domain",
		]);
		for (const suite of bunTestSuites) {
			expect(suite.command).toContain("--timeout");
			expect(suite.command).toContain("45000");
		}
	});

	test("declares the long suites first so the pool never trails a late starter", () => {
		// `web` fans out to its own 8-way subprocess pool and is the longest suite
		// on Linux; declared last it would start last and run alone at the tail.
		expect(createTestSuites().map((suite) => suite.name).slice(0, 3)).toEqual(["web", "api", "db"]);
	});

	test("keeps bun test flags ahead of the positional filter", () => {
		const scripts = createTestSuites().find((suite) => suite.name === "scripts");
		expect(scripts?.command.at(-1)).toBe("scripts");
	});

	test("declares the platform-agnostic web suite for Windows CI skipping", () => {
		// All but two of web's 336 files are React components and stores; two touch
		// the filesystem. On a Windows CI runner where every syscall costs 2–4× Linux,
		// that is ~83s for no platform-specific coverage. Local Windows runs include it.
		const suites = createTestSuites();
		expect(suites.find((suite) => suite.name === "web")?.skipOnWindows).toBe(true);
		for (const suite of suites) {
			if (suite.name !== "web") expect(suite.skipOnWindows).toBeUndefined();
		}
	});

	test("skips Windows-only suites only for bare Windows CI runs", async () => {
		// Given
		const probe = { name: "probe", cwd, command: [process.execPath, "-e", "process.exit(0)"], skipOnWindows: true } as const;
		const keep = { name: "keep", cwd, command: [process.execPath, "-e", "process.exit(0)"] } as const;
		const suites = [probe, keep] as const satisfies readonly TestSuite[];

		// When
		const windowsCi: string[] = [];
		const windowsLocal: string[] = [];
		const linuxCi: string[] = [];
		const linuxLocal: string[] = [];
		await runTestCli(suites, [], (message) => windowsCi.push(message), "win32", { CI: "true" });
		await runTestCli(suites, [], (message) => windowsLocal.push(message), "win32", {});
		await runTestCli(suites, [], (message) => linuxCi.push(message), "linux", { CI: "true" });
		await runTestCli(suites, [], (message) => linuxLocal.push(message), "linux", {});

		// Then
		expect(windowsCi.join("\n")).toContain("Skipping on win32: probe");
		expect(windowsCi.join("\n")).toContain("Running 1 isolated test suites");
		for (const output of [windowsLocal, linuxCi, linuxLocal]) {
			expect(output.join("\n")).toContain("Running 2 isolated test suites");
			expect(output.join("\n")).not.toContain("Skipping");
		}
	});

	test("keeps explicit suite selection unaffected by the platform and CI", async () => {
		// Given
		const probe = { name: "probe", cwd, command: [process.execPath, "-e", "process.exit(0)"], skipOnWindows: true } as const;
		const keep = { name: "keep", cwd, command: [process.execPath, "-e", "process.exit(0)"] } as const;
		const suites = [probe, keep] as const satisfies readonly TestSuite[];

		// When / Then
		for (const [platform, environment] of [
			["win32", { CI: "true" }],
			["win32", {}],
			["linux", { CI: "true" }],
			["linux", {}],
		] as const) {
			const output: string[] = [];
			await runTestCli(suites, ["probe"], (message) => output.push(message), platform, environment);
			expect(output.join("\n")).toContain("[1/1] probe");
			expect(output.join("\n")).not.toContain("Skipping");
		}
	});

	test("runs suites concurrently instead of one at a time", async () => {
		// Given: two suites that each sleep, so a sequential runner takes twice as
		// long as a parallel one. Pinned on overlap, not wall clock — a loaded CI
		// box can stretch either number, but only a sequential runner serialises them.
		const sleeper = (name: string) => ({
			name,
			cwd,
			command: [
				process.execPath,
				"-e",
				`console.log(Date.now()); await Bun.sleep(400); console.log(Date.now())`,
			],
		});
		const suites = [sleeper("first"), sleeper("second")] as const satisfies readonly TestSuite[];

		// When
		const results = await runTestSuites(suites, undefined, { concurrency: 2 });

		// Then: the two windows overlap.
		const spans = results.map((result) => result.stdout.trim().split("\n").map(Number));
		const [firstStart, firstEnd] = [spans[0]?.[0] ?? 0, spans[0]?.[1] ?? 0];
		const [secondStart, secondEnd] = [spans[1]?.[0] ?? 0, spans[1]?.[1] ?? 0];
		expect(firstStart).toBeLessThan(secondEnd);
		expect(secondStart).toBeLessThan(firstEnd);
	});

	test("keeps results in declaration order when suites finish out of order", async () => {
		// Given: the first suite outlives the second, so a pool completes them backwards.
		const suites = [
			{ name: "slow", cwd, command: [process.execPath, "-e", 'await Bun.sleep(300); console.log("slow")'] },
			{ name: "fast", cwd, command: [process.execPath, "-e", 'console.log("fast")'] },
		] as const satisfies readonly TestSuite[];

		// When
		const results = await runTestSuites(suites, undefined, { concurrency: 2 });

		// Then
		expect(results.map((result) => result.name)).toEqual(["slow", "fast"]);
		expect(results[0]?.stdout).toContain("slow");
		expect(results[1]?.stdout).toContain("fast");
	});

	// ─── SU-12/A2 (Item 11): the runner removes its own temp root reliably ────
	//
	// The final removal retries BY HAND (Bun's rm ignores maxRetries) and
	// when the deadline passes it does NOT throw: the results and the exit
	// code stay those of the tests, and one loud line names the folder. The
	// remover, sleep, clock and log are injected through the cleanup option.

	test("the final removal retries against a remover that refuses twice with EBUSY and then succeeds — the results come back and the remover was called three times", async () => {
		const tempBase = await mkdtemp(join(tmpdir(), "vibe-tavern-cleanup-retry-"));
		try {
			const calls: string[] = [];
			let refusals = 0;
			let clock = 0;
			const cleanup = {
				remove: async (target: string) => {
					calls.push(target);
					if (refusals < 2) {
						refusals += 1;
						const error = new Error("held by a fresh git repository");
						(error as NodeJS.ErrnoException).code = "EBUSY";
						throw error;
					}
				},
				sleep: async (ms: number) => {
					clock += ms;
				},
				now: () => clock,
				log: () => {},
				deadlineMs: 250,
			};
			const suites = [{ name: "probe", cwd, command: [process.execPath, "-e", 'console.log("ran")'] }] as const satisfies readonly TestSuite[];

			const results = await runTestSuites(suites, undefined, { tempBase, cleanup });

			expect(results.map((result) => result.exitCode)).toEqual([0]);
			expect(results[0]?.stdout).toContain("ran");
			expect(calls.length).toBe(3);
			expect(calls.every((call) => call.startsWith(tempBase))).toBe(true);
		} finally {
			await rm(tempBase, { recursive: true, force: true });
		}
	});

	test("a remover that always refuses: the results still come back, nothing throws, and a loud line names the folder", async () => {
		const tempBase = await mkdtemp(join(tmpdir(), "vibe-tavern-cleanup-stuck-"));
		try {
			const logLines: string[] = [];
			let clock = 0;
			const cleanup = {
				remove: async () => {
					const error = new Error("still held");
					(error as NodeJS.ErrnoException).code = "EBUSY";
					throw error;
				},
				sleep: async (ms: number) => {
					clock += ms;
				},
				now: () => clock,
				log: (message: string) => logLines.push(message),
				deadlineMs: 250,
			};
			const suites = [{ name: "probe", cwd, command: [process.execPath, "-e", 'console.log("ran")'] }] as const satisfies readonly TestSuite[];

			const results = await runTestSuites(suites, undefined, { tempBase, cleanup });

			expect(results.map((result) => result.exitCode)).toEqual([0]);
			expect(logLines.join("\n")).toContain("vibe-tavern-test-run-");
			expect(logLines.join("\n")).toContain("the next run sweeps it");
		} finally {
			await rm(tempBase, { recursive: true, force: true });
		}
	});

	test("sweeps stale run and spot roots from the temp base before its own run — the runner heals leftovers (SU-12/A2 Item 11)", async () => {
		const tempBase = await mkdtemp(join(tmpdir(), "vibe-tavern-sweep-seed-"));
		try {
			// Seed the base BEFORE the call: the sweep runs at start, before the
			// runner creates its own root. A stale run root, a stale spot root,
			// a fresh run root, and an old entry with ANOTHER name — the sweep
			// takes the first two only.
			const staleRun = join(tempBase, `${RUN_ROOT_PREFIX}stale-seed`);
			const staleSpot = join(tempBase, `${SPOT_ROOT_PREFIX}stale-seed`);
			const freshRun = join(tempBase, `${RUN_ROOT_PREFIX}fresh-seed`);
			const unrelated = join(tempBase, "unrelated-old");
			for (const path of [staleRun, staleSpot, freshRun, unrelated]) {
				await mkdir(path, { recursive: true });
			}
			const old = new Date(Date.now() - TEST_ROOT_STALE_MS - 10_000);
			for (const path of [staleRun, staleSpot, unrelated]) {
				await utimes(path, old, old);
			}
			const suites = [{ name: "probe", cwd, command: [process.execPath, "-e", 'console.log("ran")'] }] as const satisfies readonly TestSuite[];

			const results = await runTestSuites(suites, undefined, { tempBase });

			expect(results.map((result) => result.exitCode)).toEqual([0]);
			// The sweep ran AT START: both stale roots swept, the fresh one and
			// the old differently-named entry stayed, and the run's own root is
			// cleaned up on the way out — nothing else in the base remains.
			const left = (await readdir(tempBase)).sort();
			expect(left).toEqual([`${RUN_ROOT_PREFIX}fresh-seed`, "unrelated-old"].sort());
			expect(left).not.toContain(`${RUN_ROOT_PREFIX}stale-seed`);
			expect(left).not.toContain(`${SPOT_ROOT_PREFIX}stale-seed`);
		} finally {
			await rm(tempBase, { recursive: true, force: true });
		}
	});

	test("caps the pool at half the cores, between 2 and 4", () => {
		expect(suiteConcurrency(1)).toBe(2);
		expect(suiteConcurrency(4)).toBe(2);
		expect(suiteConcurrency(6)).toBe(3);
		expect(suiteConcurrency(16)).toBe(4);
	});

	test("continues after a failed suite and captures every result", async () => {
		// Given
		const suites = [
			{
				name: "passing-before",
				cwd,
				command: ["bun", "-e", 'console.log("passing noise")'],
			},
			{
				name: "failing",
				cwd,
				command: [
					"bun",
					"-e",
					'console.log("failure stdout"); console.error("failure stderr"); process.exit(3)',
				],
			},
			{
				name: "passing-after",
				cwd,
				command: ["bun", "-e", 'console.log("ran after failure")'],
			},
		] as const satisfies readonly TestSuite[];

		// When
		const results = await runTestSuites(suites);

		// Then
		expect(results.map(({ name, exitCode }) => ({ name, exitCode }))).toEqual([
			{ name: "passing-before", exitCode: 0 },
			{ name: "failing", exitCode: 3 },
			{ name: "passing-after", exitCode: 0 },
		]);
		expect(results[1]?.stdout).toContain("failure stdout");
		expect(results[1]?.stderr).toContain("failure stderr");
		expect(results[2]?.stdout).toContain("ran after failure");
	});

	test("returns a failed exit code after running every selected suite", async () => {
		// Given
		const suites = [
			{
				name: "failing",
				cwd,
				command: [process.execPath, "-e", "process.exit(4)"],
			},
			{
				name: "still-runs",
				cwd,
				command: [process.execPath, "-e", 'console.log("completed")'],
			},
		] as const satisfies readonly TestSuite[];
		const output: string[] = [];

		// When
		const exitCode = await runTestCli(suites, [], (message) => output.push(message));

		// Then
		expect(exitCode).toBe(1);
		expect(output.join("\n")).toContain("Suites: 1 passed, 1 failed");
	});

	test("runs only suites named on the command line", async () => {
		// Given
		const suites = [
			{
				name: "unselected-failure",
				cwd,
				command: [process.execPath, "-e", "process.exit(5)"],
			},
			{
				name: "selected-pass",
				cwd,
				command: [process.execPath, "-e", "process.exit(0)"],
			},
		] as const satisfies readonly TestSuite[];
		const output: string[] = [];

		// When
		const exitCode = await runTestCli(suites, ["selected-pass"], (message) => output.push(message));

		// Then
		expect(exitCode).toBe(0);
		expect(output.join("\n")).toContain("[1/1] selected-pass");
		expect(output.join("\n")).not.toContain("unselected-failure");
	});

	test("selects every suite in declaration order when invoked without positionals", async () => {
		// Given
		const suites = [
			{ name: "first", cwd, command: [process.execPath, "-e", 'console.log("first")'] },
			{ name: "second", cwd, command: [process.execPath, "-e", 'console.log("second")'] },
		] as const satisfies readonly TestSuite[];
		const output: string[] = [];

		// When
		const exitCode = await runTestCli(suites, [], (message) => output.push(message));

		// Then
		expect(exitCode).toBe(0);
		expect(output.join("\n")).toContain("Running 2 isolated test suites");
		expect(output).toContain("[1/2] first");
		expect(output).toContain("[2/2] second");
	});

	test("treats unrecognised option-looking arguments as invalid suite positionals", async () => {
		// Given
		const suites = [{ name: "scripts", cwd, command: [process.execPath, "-e", "process.exit(0)"] }] as const satisfies readonly TestSuite[];
		const output: string[] = [];

		// When
		const exitCode = await runTestCli(suites, ["--only-failures"], (message) => output.push(message));

		// Then
		expect(exitCode).toBe(1);
		expect(output.join("\n")).toContain("Unknown test suite: --only-failures");
		expect(output.join("\n")).not.toContain("[1/1] scripts");
	});

	test("forwards values after Bun's separator as suite positionals instead of bun test flags", async () => {
		// Given: no valid suite is selected, so this cannot recurse into the scripts suite.

		// When
		const result = await runTestScript(["--", "not-a-suite"]);

		// Then: Bun consumes `--`; the script receives only the following positional.
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toContain("Unknown test suite: not-a-suite");
		expect(result.stdout).not.toContain("Unknown test suite: --");
		expect(result.stderr).toBe("");
	});

	test("collects a JUnit report for every non-web suite and hands the web suite a path instead", () => {
		// TH-8 fix step 10.2: every suite must produce a JUnit report for the
		// quarantine verdict — but the web suite's `bun run test` command rejects
		// unknown flags (strict parseArgs, exit 2), so it receives a handoff PATH
		// (VIBE_TAVERN_TEST_JUNIT_OUT) and writes the report itself. The reporter
		// flags for the other suites are appended at SPAWN time and must never
		// appear in the declared command — `suite.command.at(-1)` is the pinned
		// positional filter, and `suite.command[1] === "test"` selects these suites.
		for (const suite of createTestSuites()) {
			if (suite.name === "web") {
				expect(suite.junit).toBe("child");
			} else {
				expect(suite.junit).toBe("appended");
				expect(suite.command).not.toContain("--reporter=junit");
			}
		}
	});

	test("passes a suite whose only failures are quarantined and lists them", async () => {
		// Given: a real `bun test` suite with one failing test, quarantined via
		// an injected list — the full spawn → JUnit report → verdict → report
		// path, not a mock of any of them.
		const dir = await mkdtemp(join(tmpdir(), "vibe-tavern-quarantine-"));
		try {
			await Bun.write(
				join(dir, "flaky.test.ts"),
				'import { expect, test } from "bun:test";\ntest("flaky probe", () => {\n\texpect(1).toBe(2);\n});\n',
			);
			const suite = {
				name: "probe",
			cwd: dir,
			command: [process.execPath, "test"],
			junit: "appended",
			} as const satisfies TestSuite;
			const quarantine: readonly QuarantineEntry[] = [{
				suite: "probe",
				file: "flaky.test.ts",
				test: "flaky probe",
				reason: "TH-8 10.2 composition probe — TEST_SUITE_HYGIENE_REPORT step 10",
				since: "2026-10-06",
			}];
			const output: string[] = [];

			// When
			const exitCode = await runTestCli(
				[suite],
				[],
				(message) => output.push(message),
				process.platform,
				process.env,
				quarantine,
			);

			// Then: bun exited 1, the verdict is green, and the report names the debt.
			const text = output.join("\n");
			expect(exitCode).toBe(0);
			expect(text).toContain("PASS  probe");
			expect(text).toContain("Quarantined failures");
			expect(text).toContain("probe · flaky.test.ts · flaky probe · since 2026-10-06");
			expect(text.indexOf("PASS  probe")).toBeLessThan(text.indexOf("Quarantined failures"));
			expect(text.indexOf("Quarantined failures")).toBeLessThan(text.indexOf("Suites: 1 passed, 0 failed"));
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("still fails a suite whose failures are not quarantined", async () => {
		// The inverse of the quarantine pass: an empty list is exactly today's
		// behaviour — any failure is red, no block is printed.
		const dir = await mkdtemp(join(tmpdir(), "vibe-tavern-blocking-"));
		try {
				await Bun.write(
					join(dir, "boom.test.ts"),
					'import { expect, test } from "bun:test";\ntest("unlisted probe", () => {\n\texpect(1).toBe(2);\n});\n',
				);
				const suite = {
					name: "probe",
				cwd: dir,
				command: [process.execPath, "test"],
				junit: "appended",
				} as const satisfies TestSuite;
				const output: string[] = [];

			// When
			const exitCode = await runTestCli(
					[suite],
					[],
					(message) => output.push(message),
					process.platform,
					process.env,
					[],
				);

			// Then
			const text = output.join("\n");
			expect(exitCode).toBe(1);
			expect(text).toContain("FAIL  probe");
			expect(text).toContain("JUnit blocking failures (1):");
			expect(text).toContain("unlisted probe");
			expect(text).toContain("Suites: 0 passed, 1 failed");
			expect(text).not.toContain("Quarantined failures");
			} finally {
				await rm(dir, { recursive: true, force: true });
			}
	});

});
