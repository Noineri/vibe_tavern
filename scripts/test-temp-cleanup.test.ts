import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	removeTestRunRoot,
	realTempCleanupDeps,
	sweepStaleTestRunRoots,
	SPOT_ROOT_PREFIX,
	RUN_ROOT_PREFIX,
	TEST_ROOT_STALE_MS,
	type TempCleanupDeps,
} from "./test-temp-cleanup.js";

// SU-12/A2 (Item 11): ONE sweep derivation for BOTH wrappers, and ONE
// bounded, never-throwing removal. Every pin runs on injected seams — no
// real holder, no real sleep, no wall-clock waits.

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function tempBase(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "vt-cleanup-sweep-"));
	temporaryDirectories.push(dir);
	return dir;
}

function errnoError(code: string, message: string): Error {
	const error = new Error(message);
	(error as NodeJS.ErrnoException).code = code;
	return error;
}

/** Cleanup seams with a scripted remover (default: a REAL rm, so the pins
 *  assert the filesystem), a no-op sleep, the real clock and a recording
 *  log. */
function scriptedCleanup(script?: (target: string) => Promise<void>): {
	deps: TempCleanupDeps;
	logLines: string[];
	calls: string[];
} {
	const calls: string[] = [];
	const logLines: string[] = [];
	return {
		calls,
		logLines,
		deps: {
			remove: script ?? (async (target) => {
				calls.push(target);
				await rm(target, { recursive: true, force: true });
			}),
			sleep: async () => {},
			now: () => Date.now(),
			log: (message) => logLines.push(message),
		},
	};
}

async function makeEntry(base: string, name: string, stale: boolean): Promise<void> {
	const path = join(base, name);
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "marker.txt"), "x");
	if (stale) {
		const old = new Date(Date.now() - TEST_ROOT_STALE_MS - 10_000);
		await utimes(path, old, old);
	}
}

describe("sweepStaleTestRunRoots — the ONE sweep for both wrappers (SU-12/A2)", () => {
	test("a stale runner root and a stale spot root are removed; a fresh one of each stays; an entry with another name stays even when old", async () => {
		const base = await tempBase();
		await makeEntry(base, `${RUN_ROOT_PREFIX}stale-one`, true);
		await makeEntry(base, `${SPOT_ROOT_PREFIX}stale-two`, true);
		await makeEntry(base, `${RUN_ROOT_PREFIX}fresh-one`, false);
		await makeEntry(base, `${SPOT_ROOT_PREFIX}fresh-two`, false);
		await makeEntry(base, "unrelated-old", true);

		const { deps, logLines, calls } = scriptedCleanup();
		await sweepStaleTestRunRoots(base, deps);

		const left = (await readdir(base)).sort();
		expect(left).toEqual([`${RUN_ROOT_PREFIX}fresh-one`, `${SPOT_ROOT_PREFIX}fresh-two`, "unrelated-old"].sort());
		expect(left).toContain(`${RUN_ROOT_PREFIX}fresh-one`);
		expect(left).toContain(`${SPOT_ROOT_PREFIX}fresh-two`);
		expect(left).toContain("unrelated-old");
		expect(left).not.toContain(`${RUN_ROOT_PREFIX}stale-one`);
		expect(left).not.toContain(`${SPOT_ROOT_PREFIX}stale-two`);
		expect(logLines).toEqual([]);
		expect(calls).toHaveLength(2);
	});

	test("an entry that refuses removal is logged (which entry, the error's code) and the others are still removed — never fatal", async () => {
		const base = await tempBase();
		await makeEntry(base, `${RUN_ROOT_PREFIX}held`, true);
		await makeEntry(base, `${SPOT_ROOT_PREFIX}gone`, true);
		// A NON-retryable code: the refusal is logged at once (no real deadline
		// wait — the retry path itself is pinned with an injected clock below).
		const { deps, logLines } = scriptedCleanup(async (target) => {
			if (target.endsWith("held")) throw errnoError("EACCES", "refused, not held");
			await rm(target, { recursive: true, force: true });
		});
		await sweepStaleTestRunRoots(base, deps);

		const left = await readdir(base);
		expect(left).toContain(`${RUN_ROOT_PREFIX}held`);
		expect(left).not.toContain(`${SPOT_ROOT_PREFIX}gone`);
		expect(logLines).toHaveLength(1);
		expect(logLines[0]).toContain("vibe-tavern-test-run-held");
		expect(logLines[0]).toContain("EACCES");
	});

	test("a missing temp base is not an error", async () => {
		const base = await tempBase();
		const { deps, logLines } = scriptedCleanup();
		await expect(sweepStaleTestRunRoots(join(base, "absent"), deps)).resolves.toBeUndefined();
		expect(logLines).toEqual([]);
	});

	test("the threshold is the one named constant — an hour", () => {
		// The spot wrapper's original 24 h kept crashed roots alive for a day
		// while they piled up INSIDE the stale window: nine overnight leftovers
		// (~8 GiB) on a ~3-GiB-free drive collapsed the api suite's free-space
		// preflights — six red tests at the DS-15.1 gate (2026-12-28). A live
		// run is minutes old (slowest observed ~15 min), so the hour never
		// matches one, while the next invocation reclaims within the hour.
		expect(TEST_ROOT_STALE_MS).toBe(60 * 60 * 1000);
		expect(SPOT_ROOT_PREFIX).toBe("vibe-tavern-spot-");
		expect(RUN_ROOT_PREFIX).toBe("vibe-tavern-test-run-");
	});
});

describe("removeTestRunRoot — the bounded, never-throwing cleanup (SU-12/A2)", () => {
	test("a remover that refuses twice with EBUSY and then succeeds: three attempts, resolves, no line", async () => {
		const calls: string[] = [];
		let refusals = 0;
		let clock = 0;
		const logLines: string[] = [];
		await removeTestRunRoot("the-root", {
			remove: async (target) => {
				calls.push(target);
				if (refusals < 2) {
					refusals += 1;
					throw errnoError("EBUSY", "held");
				}
			},
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
			log: (message) => logLines.push(message),
			deadlineMs: 250,
		});
		expect(calls).toEqual(["the-root", "the-root", "the-root"]);
		expect(logLines).toEqual([]);
	});

	test("a remover that always refuses: nothing throws, and one loud line names the folder and promises the next sweep", async () => {
		const calls: string[] = [];
		let clock = 0;
		const logLines: string[] = [];
		await removeTestRunRoot("vibe-tavern-test-run-stuck", {
			remove: async (target) => {
				calls.push(target);
				throw errnoError("EBUSY", "still held");
			},
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
			log: (message) => logLines.push(message),
			deadlineMs: 250,
		});
		expect(calls.length).toBeGreaterThanOrEqual(2);
		expect(logLines).toHaveLength(1);
		expect(logLines[0]).toContain("vibe-tavern-test-run-stuck");
		expect(logLines[0]).toContain("EBUSY");
		expect(logLines[0]).toContain("the next run sweeps it");
	});

	test("the real dependencies remove for real", async () => {
		const base = await tempBase();
		const doomed = join(base, `${RUN_ROOT_PREFIX}real`);
		await mkdir(doomed, { recursive: true });
		await writeFile(join(doomed, "f.txt"), "x");
		await removeTestRunRoot(doomed, realTempCleanupDeps(() => {}));
		expect(await Bun.file(join(doomed, "f.txt")).exists()).toBe(false);
	});
});
