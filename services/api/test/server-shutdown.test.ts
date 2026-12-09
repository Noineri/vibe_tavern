/**
 * The signal-driven graceful shutdown's bounded steps (SU-12/A2, Item 9).
 * Each AWAITED step — the runtime teardowns, the SOCKS-bridge cleanup — is
 * bounded by one named deadline from the module that owns the step; when a
 * step exceeds it, one log line says which and the exit continues, exactly
 * once. With steps that resolve, the behavior is exactly today's: stop,
 * teardowns, bridges, exit 0 — the order does not change.
 */

import { afterEach, describe, expect, it } from "bun:test";

import { gracefulShutdown, SHUTDOWN_STEP_DEADLINE_MS } from "../src/server/server-shutdown.js";
import { addRuntimeTeardown, clearRuntimeTeardowns } from "../src/server/runtime-shutdown.js";

/** The only thing gracefulShutdown uses on the server is `stop` — a single
 *  structural cast, named at the test's edge. */
function stubServer(): Bun.Server<undefined> {
	return { stop: () => {} } as Bun.Server<undefined>;
}

afterEach(() => {
	// The teardown registry is process-global and shared across files in this
	// suite — every test that registers leaves it empty again.
	clearRuntimeTeardowns();
});

describe("gracefulShutdown — the bounded steps (SU-12/A2)", () => {
	it("a runtime teardown that never resolves cannot hold the exit: exit runs once, after the bound, and the log names the step", async () => {
		addRuntimeTeardown(() => new Promise<void>(() => {})); // never resolves — the deadline must win
		const exits: number[] = [];
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
		const startedAt = Date.now();
		try {
			await gracefulShutdown(stubServer(), "[test]", {
				deadlineMs: 80,
				exit: (code) => exits.push(code),
			});
		} finally {
			console.warn = originalWarn;
		}
		expect(exits).toEqual([0]);
		// A lower bound only, set BELOW the 80 ms deadline on purpose:
		// Date.now() truncates wall-clock ms while timers ride the monotonic
		// clock, so 1-2 ms of OS timer jitter can read a waited-out deadline
		// as 79. 60 still proves the exit waited out the deadline rather than
		// returning immediately; a loaded machine only makes it larger.
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(60);
		expect(warnings.join("\n")).toContain("the runtime teardowns");
		expect(warnings.join("\n")).toContain("deadline");
	});

	it("with steps that resolve, the behavior is exactly today's: teardowns run, then exit 0", async () => {
		const order: string[] = [];
		let teardownRan = false;
		addRuntimeTeardown(() => {
			teardownRan = true;
			order.push("teardown");
		});
		await gracefulShutdown(stubServer(), "[test]", {
			exit: (code) => order.push(`exit:${code}`),
		});
		expect(teardownRan).toBe(true);
		expect(order).toEqual(["teardown", "exit:0"]);
	});

	it("the default deadline is the module's named ten-second constant", () => {
		expect(SHUTDOWN_STEP_DEADLINE_MS).toBe(10_000);
	});
});
