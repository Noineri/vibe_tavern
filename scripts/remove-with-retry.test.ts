/**
 * Pins the bounded hand-rolled scratch-removal helper
 * (`removeDirectoryWithRetry`) that start.test.ts and bump-version.test.ts
 * run over their throwaway git repositories: Bun's `rm` ignores
 * `maxRetries`/`retryDelay` (dead parameters), and the sanctioned temp root
 * sits where an editor's Git watcher holds a fresh repository for about a
 * second — so the retry must be manual, bounded, and loud at the end. Every
 * fake below is deterministic on any OS: no real holder, no real sleep, no
 * clock beyond the injected one.
 */
import { describe, expect, test } from "bun:test";

import { removeDirectoryWithRetry } from "./remove-with-retry.js";

const TARGET = "scratch-dir";

function errnoError(code: string, message: string): Error {
	const error = new Error(message);
	(error as NodeJS.ErrnoException).code = code;
	return error;
}

/** A remover recording every call and answering per the script. */
function scriptedRemover(script: Array<{ code?: string; message: string }>): {
	remove: (target: string) => Promise<void>;
	calls: string[];
} {
	const calls: string[] = [];
	return {
		calls,
		remove: async (target) => {
			calls.push(target);
			const step = script[Math.min(calls.length - 1, script.length - 1)];
			if (step?.code !== undefined) throw errnoError(step.code, step.message);
		},
	};
}

/** A no-op sleep recorder — the pin never really waits. */
function fakeSleep(): { sleep: (ms: number) => Promise<void>; waits: number[] } {
	const waits: number[] = [];
	return {
		waits,
		sleep: async (ms) => {
			waits.push(ms);
		},
	};
}

describe("removeDirectoryWithRetry — the bounded hand-rolled cleanup", () => {
	test("a directory held twice (EBUSY) then released: three attempts, resolves", async () => {
		const remover = scriptedRemover([
			{ code: "EBUSY", message: "hold 1" },
			{ code: "EBUSY", message: "hold 2" },
			{ message: "removed" },
		]);
		const { sleep, waits } = fakeSleep();
		let clock = 0;

		await removeDirectoryWithRetry(TARGET, {
			remove: remover.remove,
			sleep,
			now: () => clock,
		});

		expect(remover.calls).toEqual([TARGET, TARGET, TARGET]);
		expect(waits).toEqual([100, 100]);
		expect(clock).toBe(0);
	});

	test("the budget spent: the LAST error is rethrown — a leftover that cannot go fails loudly, never silently", async () => {
		const remover = scriptedRemover([
			{ code: "EBUSY", message: "still held, attempt 1" },
			{ code: "EBUSY", message: "still held, attempt 2" },
			{ code: "EBUSY", message: "still held, attempt 3" },
			{ code: "EBUSY", message: "still held, attempt 4" },
		]);
		// The fake clock advances ONLY through the sleeps — the real
		// semantics: budget 250 ms at a 100 ms interval buys exactly three
		// retries, then the deadline is past and the fourth failure rethrows.
		let clock = 0;
		const waits: number[] = [];
		const sleep = async (ms: number) => {
			clock += ms;
			waits.push(ms);
		};

		let thrown: unknown = null;
		try {
			await removeDirectoryWithRetry(TARGET, {
				remove: remover.remove,
				sleep,
				now: () => clock,
				deadlineMs: 250,
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toBe("still held, attempt 4");
		expect(remover.calls).toEqual([TARGET, TARGET, TARGET, TARGET]);
		expect(waits).toEqual([100, 100, 100]);
	});

	test("a non-retryable code rethrows at once — one attempt, no sleeps", async () => {
		const remover = scriptedRemover([{ code: "EACCES", message: "refused, not held" }]);
		const { sleep, waits } = fakeSleep();
		let clock = 0;

		let thrown: unknown = null;
		try {
			await removeDirectoryWithRetry(TARGET, {
				remove: remover.remove,
				sleep,
				now: () => clock,
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toBe("refused, not held");
		expect(remover.calls).toEqual([TARGET]);
		expect(waits).toEqual([]);
	});
});
