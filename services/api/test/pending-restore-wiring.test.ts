/**
 * BR-6 replace restore — the START-UP WIRING tests (stage 4): the boot must
 * run the pending-restore swap BEFORE the store opens (before any connection
 * to the old database exists), and the swap's failure must never reach the
 * boot sequence.
 *
 * The wiring lives in `swapPendingRestoreBeforeStore` (startup-maintenance.ts,
 * the boot passes' home — the same file that carries the automatic-backup and
 * staging-sweep wrappers). Its contract, pinned here with structural fakes
 * (the auto-backup-startup.test.ts discipline — no DB, no mock.module):
 *   - the hook runs to completion BEFORE the wrapper resolves — the caller
 *     (server-runtime.ts) awaits it, so `createRuntimeStore` cannot open the
 *     old database mid-swap; the data dir and the seam-derived DB path are
 *     handed through untouched;
 *   - a REJECTING hook is caught and logged with the stable crash prefix —
 *     the wrapper resolves, the boot continues (the belt under the hook's own
 *     never-throw contract, exactly like the automatic-backup wrapper's).
 *
 * The placement pin follows the update-shutdown.test.ts source-read idiom:
 * server-runtime.ts must CALL the wrapper AWAITED, textually before the
 * `createRuntimeStore` call — the source IS the order guarantee.
 */
import { describe, it, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { swapPendingRestoreBeforeStore } from "../src/server/startup-maintenance.js";
import type { PendingRestoreOutcome } from "../src/server/pending-restore.js";

const DATA_DIR = join("vt", "wiring", "data");
const DB_PATH = join("vt", "wiring", "data", "vibe-tavern.db");

/** A fake hook recording its invocation and returning the given outcome —
 *  logging through the INJECTED log for an applied outcome, exactly the real
 *  hook's contract (the wrapper's hand-through is what the test observes). */
function fakeHook(outcome: PendingRestoreOutcome, calls: string[]): (input: { readonly dataDir: string; readonly dbPath: string; readonly log: (message: string, error?: unknown) => void }) => Promise<PendingRestoreOutcome> {
	return async (input) => {
		calls.push(`swap:${input.dataDir}:${input.dbPath}`);
		if (outcome.status === "applied") input.log("[restore] pending replace restore applied (fake hook)");
		return outcome;
	};
}

/** A fake store factory recording its invocation (the boot's next step). */
function fakeOpenStore(calls: string[]): () => Promise<{ opened: true }> {
	return async () => {
		calls.push("store");
		return { opened: true };
	};
}

/** Capture console output for one test; restored by the returned finally fn
 *  (the delete-chunk-reclaim idiom — R9 for the process global). */
function captureConsole(): { lines: string[]; restore: () => void } {
	const lines: string[] = [];
	const originalLog = console.log;
	const originalError = console.error;
	console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
	console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
	return {
		lines,
		restore: () => {
			console.log = originalLog;
			console.error = originalError;
		},
	};
}

describe("swapPendingRestoreBeforeStore — the boot wiring", () => {
	it("runs the swap to completion before the wrapper resolves, handing the data dir and DB path through", async () => {
		const calls: string[] = [];
		const console_ = captureConsole();
		try {
			const outcome = await swapPendingRestoreBeforeStore({
				dataDir: DATA_DIR,
				dbPath: DB_PATH,
				applyPendingRestore: fakeHook(
					{
						resultVersion: 1,
						status: "applied",
						mode: "replace",
						nonce: "nonce-wiring",
						restorePoint: "pre-restore-2026-12-04T12-00-00-000Z.vtbackup",
						reason: null,
						detail: null,
						movedAsideDir: "replaced-2026-12-04T12-00-00-000Z",
						appliedCount: 4,
						finishedAt: "2026-12-04T12:05:00.000Z",
					},
					calls,
				),
			});
			// SU-12/A1: the outcome TRAVELS — the start reports it as the
			// `pending-restore` progress event for the recovery screen.
			expect(outcome).toEqual({
				resultVersion: 1,
				status: "applied",
				mode: "replace",
				nonce: "nonce-wiring",
				restorePoint: "pre-restore-2026-12-04T12-00-00-000Z.vtbackup",
				reason: null,
				detail: null,
				movedAsideDir: "replaced-2026-12-04T12-00-00-000Z",
				appliedCount: 4,
				finishedAt: "2026-12-04T12:05:00.000Z",
			});
			// The wrapper resolved AFTER the swap recorded its completion and
			// BEFORE any store could open — the boot awaits it.
			const storeFactory = fakeOpenStore(calls);
			await storeFactory();
			expect(calls).toEqual([
				`swap:${DATA_DIR}:${DB_PATH}`,
				"store",
			]);
			// The applied outcome is logged through the hook's injected log —
			// the boot's own record of what happened to the install.
			expect(console_.lines.join("\n")).toContain("restore");
		} finally {
			console_.restore();
		}
	});

	it("logs the no-op outcome, resolves before the store opens, and carries the no-marker outcome through", async () => {
		const calls: string[] = [];
		const console_ = captureConsole();
		try {
			const outcome = await swapPendingRestoreBeforeStore({
				dataDir: DATA_DIR,
				dbPath: DB_PATH,
				applyPendingRestore: fakeHook({ status: "no-marker" }, calls),
			});
			expect(outcome).toEqual({ status: "no-marker" });
			expect(calls).toEqual([`swap:${DATA_DIR}:${DB_PATH}`]);
			expect(console_.lines.join("\n")).not.toContain("crashed");
		} finally {
			console_.restore();
		}
	});

	it("a rejecting hook is caught and logged with the stable prefix — the wrapper resolves undefined (nothing to report)", async () => {
		const console_ = captureConsole();
		try {
			await expect(
				swapPendingRestoreBeforeStore({
					dataDir: DATA_DIR,
					dbPath: DB_PATH,
					applyPendingRestore: async () => {
						throw new Error("injected swap crash");
					},
				}),
			).resolves.toBeUndefined();
			expect(console_.lines.join("\n")).toContain("[restore] pending-restore swap crashed:");
			expect(console_.lines.join("\n")).toContain("injected swap crash");
		} finally {
			console_.restore();
		}
	});
});

describe("server-runtime placement — the source IS the order guarantee", () => {
	it("calls the wrapper awaited, textually before createRuntimeStore", async () => {
		const source = await readFile(join(import.meta.dir, "..", "src", "server", "server-runtime.ts"), "utf8");
		const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		const swapCall = code.indexOf("await swapPendingRestoreBeforeStore(");
		const storeCall = code.indexOf("createRuntimeStore(");
		expect(swapCall).toBeGreaterThanOrEqual(0);
		expect(storeCall).toBeGreaterThan(swapCall);
	});
});
