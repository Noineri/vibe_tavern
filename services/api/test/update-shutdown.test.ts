/**
 * Pins how a successful update ends: the process stops serving and exits for
 * good. It must never relaunch itself.
 *
 * The regression this guards against is concrete. An earlier revision ended the
 * update with `Bun.spawn([process.execPath], { detached: true, stdio: ignore })`.
 * On POSIX `detached` is setsid(): the replacement left the launching shell's
 * foreground process group and gave up the controlling terminal, so Ctrl+C no
 * longer stopped Vibe Tavern and the only way out was `pkill`. Windows
 * DETACHED_PROCESS orphans it the same way, minus a console.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { RESTART_REQUESTED_EXIT_CODE, shutdownAfterUpdate } from "../src/domain/update/update-orchestrator.js";

const ORCHESTRATOR_SOURCE = join(
	import.meta.dir,
	"..",
	"src",
	"domain",
	"update",
	"update-orchestrator.ts",
);

describe("shutdownAfterUpdate", () => {
	it("awaits an async stop before exiting, and exits zero", async () => {
		const calls: string[] = [];

		await shutdownAfterUpdate(
			async () => {
				// stopServer is now async-capable; the exit must wait for it.
				await new Promise((resolve) => setTimeout(resolve, 10));
				calls.push("stop");
				return true;
			},
			(code) => {
				calls.push(`exit:${code}`);
			},
		);

		expect(calls).toEqual(["stop", "exit:0"]);
	});

	it("still exits when no server was registered to stop", async () => {
		let exitCode: number | null = null;

		await shutdownAfterUpdate(
			async () => false,
			(code) => {
				exitCode = code;
			},
		);

		expect(exitCode).toBe(0);
	});

	it("still exits when stopping the server throws", async () => {
		// A server that refuses to stop must not keep the pre-update build
		// alive on the port the user is about to relaunch into.
		let exitCode: number | null = null;

		await shutdownAfterUpdate(
			async () => {
				throw new Error("stop failed");
			},
			(code) => {
				exitCode = code;
			},
		);

		expect(exitCode).toBe(0);
	});

	it("still exits when an async stop rejects", async () => {
		let exitCode: number | null = null;

		await shutdownAfterUpdate(
			async () => {
				throw new Error("async stop failed");
			},
			(code) => {
				exitCode = code;
			},
		);

		expect(exitCode).toBe(0);
	});
});

// ─── SU-12/A2 (Item 9): the exit path's bounded teardown ───────────────────
//
// A hanging teardown must not close the port while the process never exits —
// the screen says the application will close, and it must. The awaited stop
// is bounded by one named deadline; when it passes, a log line names the
// step and the exit continues, exactly once.

describe("shutdownAfterUpdate — the bounded stop (SU-12/A2)", () => {
	it("a stopServer that never resolves cannot hold the exit: exit still runs, once, after the bound, and the log names the step", async () => {
		const exits: number[] = [];
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
		const startedAt = Date.now();
		try {
			await shutdownAfterUpdate(
				() => new Promise<boolean>(() => {}), // never resolves — the deadline must win
				(code) => exits.push(code),
				{ deadlineMs: 80 },
			);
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
		expect(warnings.join("\n")).toContain("stopServer");
		expect(warnings.join("\n")).toContain("deadline");
	});
});

// ─── FIX-V1 (finding 6): the final line names what ended ────────────────────
//
// The live defect: a staged restore's exit logged "update complete — start
// Vibe Tavern again to run the new version" — a lie on the restore path.
// After: the default stays the update's line; the restore exits pass
// `outcome: "restore"` and the line says what happened.

describe("shutdownAfterUpdate — the log names what ended (FIX-V1)", () => {
	async function captureLog(run: () => Promise<void>): Promise<string[]> {
		const logs: string[] = [];
		const originalLog = console.log;
		console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
		try {
			await run();
		} finally {
			console.log = originalLog;
		}
		return logs;
	}

	it("a real update keeps its own line: update complete — start again to run the new version", async () => {
		const logs = await captureLog(() => shutdownAfterUpdate(async () => true, () => {}));
		expect(logs.join("\n")).toContain("update complete — start Vibe Tavern again to run the new version.");
		expect(logs.join("\n")).not.toContain("restore");
	});

	it("a staged restore's exit says the restore is staged — start again to apply it", async () => {
		const logs = await captureLog(() => shutdownAfterUpdate(async () => true, () => {}, { outcome: "restore" }));
		expect(logs.join("\n")).toContain("restore staged — start Vibe Tavern again to apply it.");
		expect(logs.join("\n")).not.toContain("update complete");
	});
});

// ─── RS-1 (the restart-after-restore plan): the exit code is the request ────
//
// The server asks for the restart with ONE dedicated exit code; every
// supervisor — the Android launcher today, Electron later, a container's
// restart policy — reads that one code and nothing else (no file, no log
// line, no timer). The code is additive: a supervisor that does not know it
// sees an ordinary exit. The update's own ending keeps 0; the process never
// restarts itself (the no-respawn pin below stays).

describe("shutdownAfterUpdate — the exit code asks for the restart (RS-1)", () => {
	it("pins RESTART_REQUESTED_EXIT_CODE's value in one place — a change of the number is a deliberate edit", () => {
		// Why 75 — the supervisor's reading: sysexits.h EX_TEMPFAIL, which
		// service supervisors read as "start me again"; it collides with
		// nothing this repository exits with (0, 1, 2, 64, 159).
		expect(RESTART_REQUESTED_EXIT_CODE).toBe(75);
	});

	it("the update's exit is 0 with outcome \"update\" spoken explicitly", async () => {
		let exitCode: number | null = null;
		await shutdownAfterUpdate(
			async () => true,
			(code) => {
				exitCode = code;
			},
			{ outcome: "update" },
		);
		expect(exitCode).toBe(0);
	});

	it("a staged restore's exit is the dedicated code — the restart request, once, after the stop", async () => {
		const calls: string[] = [];
		await shutdownAfterUpdate(
			async () => {
				calls.push("stop");
				return true;
			},
			(code) => {
				calls.push(`exit:${code}`);
			},
			{ outcome: "restore" },
		);
		expect(calls).toEqual(["stop", `exit:${RESTART_REQUESTED_EXIT_CODE}`]);
	});

	it("a bounded stop on the restore path still exits once, with the restore's code", async () => {
		const exits: number[] = [];
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
		try {
			await shutdownAfterUpdate(
				() => new Promise<boolean>(() => {}), // never resolves — the deadline must win
				(code) => exits.push(code),
				{ deadlineMs: 80, outcome: "restore" },
			);
		} finally {
			console.warn = originalWarn;
		}
		expect(exits).toEqual([RESTART_REQUESTED_EXIT_CODE]);
		expect(warnings.join("\n")).toContain("stopServer");
	});
});

describe("update orchestrator process handling", () => {
	it("never spawns a replacement process", async () => {
		const source = await readFile(ORCHESTRATOR_SOURCE, "utf8");
		// Comments explain why the respawn is gone; code must not bring it back.
		const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

		expect(code).not.toInclude("Bun.spawn");
		expect(code).not.toInclude("detached");
		expect(code).not.toInclude("execve");
	});
});
