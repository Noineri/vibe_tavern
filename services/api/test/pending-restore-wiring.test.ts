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
 *     the belt resolves (the hook's own never-throw contract makes this a
 *     test-only path), and then the same liveness check runs over the disk;
 *   - RV-3: an outcome that LEAVES A LIVE MARKER refuses the start through
 *     the existing typed refusal (`StartupRefusedError`) — the install is
 *     unresolved, no store may open; the retry re-runs the start, the hook
 *     resumes under RV-2's reconciliation. A marker the hook removed (or one
 *     carrying a finished-outcome record) is resolved — the boot proceeds
 *     exactly as before. The disk is the truth: the liveness answer comes
 *     from the injected reader, never from the outcome's word.
 *   - SU-12/A1, the WRAPPER reports the `pending-restore` progress event
 *     itself, through the injected reporter — including on the refusal path,
 *     BEFORE the throw (the throw ends the boot, so there the event is the
 *     screen's only record that a restore ran at this start; without it the
 *     screen would read `restoreAtThisStart` as null and say "your data was
 *     not touched" over a mixed install). The real chain — collected events
 *     into `describeStartupFailure` — is pinned here end to end.
 *
 * The placement pin follows the update-shutdown.test.ts source-read idiom:
 * server-runtime.ts must CALL the wrapper AWAITED, textually before the
 * `createRuntimeStore` call — the source IS the order guarantee. CF-2 adds
 * two more source pins: the restore-extraction leftover sweep is scheduled
 * BETWEEN the swap hook and the store open (so it runs only on a resolved
 * install, before any request-handling app exists), and the three leftover
 * names are built through the ONE shared derivations the sweep matches.
 */
import { describe, it, expect } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { swapPendingRestoreBeforeStore } from "../src/server/startup-maintenance.js";
import { describeStartupFailure, StartupRefusedError, type StartupProgressEvent } from "../src/server/startup-failure.js";
import type { PendingRestoreOutcome } from "../src/server/pending-restore.js";

const DATA_DIR = join("vt", "wiring", "data");
const DB_PATH = join("vt", "wiring", "data", "vibe-tavern.db");

/** The marker a failed swap leaves — live, referencing its staged extraction
 *  and its restore point (the sweep's and retention's spare inputs). RV-4
 *  widened the reader's echoed facts with the staged-from archive (null when
 *  the marker does not carry one). */
const LIVE_MARKER_FACTS = {
	extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
	restorePoint: "pre-restore-2026-12-04T12-00-00-000Z.vtbackup",
	sourceArchive: null,
};

/** A fake liveness reader: the given facts for calls recording the data dir,
 *  null (no live marker) otherwise. */
function fakeLiveness(facts: typeof LIVE_MARKER_FACTS | null, calls: string[]): (dataDir: string) => Promise<typeof LIVE_MARKER_FACTS | null> {
	return async (dataDir) => {
		calls.push(`liveness:${dataDir}`);
		return facts;
	};
}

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

/** The boot's progress collector — the wiring's reporter fake; the events it
 *  records are exactly what the recovery state is built from. */
function progressCollector(events: StartupProgressEvent[]): (event: StartupProgressEvent) => void {
	return (event) => events.push(event);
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
		const events: StartupProgressEvent[] = [];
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
				readLiveRestoreMarker: fakeLiveness(null, calls),
				reportProgress: progressCollector(events),
			});
			// SU-12/A1: the outcome TRAVELS — the wrapper reports it as the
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
			expect(events).toEqual([{ type: "pending-restore", status: "applied", reason: null }]);
			// The wrapper resolved AFTER the swap recorded its completion and the
			// disk's liveness answer, and BEFORE any store could open — the boot
			// awaits it.
			const storeFactory = fakeOpenStore(calls);
			await storeFactory();
			expect(calls).toEqual([
				`swap:${DATA_DIR}:${DB_PATH}`,
				`liveness:${DATA_DIR}`,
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
		const events: StartupProgressEvent[] = [];
		const console_ = captureConsole();
		try {
			const outcome = await swapPendingRestoreBeforeStore({
				dataDir: DATA_DIR,
				dbPath: DB_PATH,
				applyPendingRestore: fakeHook({ status: "no-marker" }, calls),
				readLiveRestoreMarker: fakeLiveness(null, calls),
				reportProgress: progressCollector(events),
			});
			expect(outcome).toEqual({ status: "no-marker" });
			expect(calls).toEqual([`swap:${DATA_DIR}:${DB_PATH}`, `liveness:${DATA_DIR}`]);
			// No marker — no event (SU-12/A1's contract).
			expect(events).toEqual([]);
			expect(console_.lines.join("\n")).not.toContain("crashed");
		} finally {
			console_.restore();
		}
	});

	it("a rejecting hook is caught and logged with the stable prefix — the belt resolves undefined (nothing to report), and a resolved install proceeds", async () => {
		const events: StartupProgressEvent[] = [];
		const console_ = captureConsole();
		try {
			await expect(
				swapPendingRestoreBeforeStore({
					dataDir: DATA_DIR,
					dbPath: DB_PATH,
					applyPendingRestore: async () => {
						throw new Error("injected swap crash");
					},
					readLiveRestoreMarker: async () => null,
					reportProgress: progressCollector(events),
				}),
			).resolves.toBeUndefined();
			expect(console_.lines.join("\n")).toContain("[restore] pending-restore swap crashed:");
			expect(console_.lines.join("\n")).toContain("injected swap crash");
			// A belt-caught crash on a RESOLVED install reports nothing — no
			// outcome exists and the install is one whole state.
			expect(events).toEqual([]);
		} finally {
			console_.restore();
		}
	});

	// RV-3: the unresolved swap's refusal — the outcome left a live marker,
	// the install stands between two whole states, no store may open.
	it("a failed outcome that leaves a live marker refuses the start through the typed refusal", async () => {
		const calls: string[] = [];
		const events: StartupProgressEvent[] = [];
		const console_ = captureConsole();
		try {
			const refused = await swapPendingRestoreBeforeStore({
				dataDir: DATA_DIR,
				dbPath: DB_PATH,
				applyPendingRestore: fakeHook(
					{
						resultVersion: 1,
						status: "failed",
						mode: "replace",
						nonce: "nonce-unresolved",
						restorePoint: LIVE_MARKER_FACTS.restorePoint,
						reason: "swap_failed",
						detail: "the rename into place failed: EACCES",
						movedAsideDir: null,
						appliedCount: 0,
						finishedAt: "2026-12-12T08:00:00.000Z",
					},
					calls,
				),
				readLiveRestoreMarker: fakeLiveness(LIVE_MARKER_FACTS, calls),
				reportProgress: progressCollector(events),
			}).then(
				() => null,
				(error: unknown) => error,
			);
			expect(refused).toBeInstanceOf(StartupRefusedError);
			const reason = refused instanceof StartupRefusedError ? refused.reason : "";
			// The plain-words fact (the classifier's pattern lives in it), the
			// hook's own code and the human detail all travel in the reason.
			expect(reason).toContain("restore swap is unresolved");
			expect(reason).toContain("swap_failed");
			expect(reason).toContain("EACCES");
			// The hook ran to completion first — its contract is untouched; the
			// liveness answer came from the DISK for this data dir.
			expect(calls).toEqual([`swap:${DATA_DIR}:${DB_PATH}`, `liveness:${DATA_DIR}`]);
			// The refusal's event goes out BEFORE the throw — the boot ends
			// here, so this event is the screen's only record that a restore
			// ran at this start (without it the screen would say "your data
			// was not touched" over a mixed install).
			expect(events).toEqual([{ type: "pending-restore", status: "failed", reason: "swap_failed" }]);
			// The REAL chain the recovery screen reads: the collected events
			// name the restore of this start — never a null "untouched" fact.
			const failure = describeStartupFailure(refused, events);
			expect(failure.stage).toBe("restore-point");
			expect(failure.cause).toBe("restore_unresolved");
			expect(failure.restoreAtThisStart).toEqual({ status: "failed", reason: "swap_failed" });
		} finally {
			console_.restore();
		}
	});

	it("a failed outcome whose marker the hook removed proceeds — the install is one whole state", async () => {
		const calls: string[] = [];
		const events: StartupProgressEvent[] = [];
		const console_ = captureConsole();
		try {
			const outcome = await swapPendingRestoreBeforeStore({
				dataDir: DATA_DIR,
				dbPath: DB_PATH,
				applyPendingRestore: fakeHook(
					{
						resultVersion: 1,
						status: "failed",
						mode: "replace",
						nonce: "nonce-removed",
						restorePoint: LIVE_MARKER_FACTS.restorePoint,
						reason: "restore_point_missing",
						detail: "the restore point was removed by retention",
						movedAsideDir: null,
						appliedCount: 0,
						finishedAt: "2026-12-12T08:00:00.000Z",
					},
					calls,
				),
				readLiveRestoreMarker: fakeLiveness(null, calls),
				reportProgress: progressCollector(events),
			});
			expect(outcome).toEqual({
				resultVersion: 1,
				status: "failed",
				mode: "replace",
				nonce: "nonce-removed",
				restorePoint: LIVE_MARKER_FACTS.restorePoint,
				reason: "restore_point_missing",
				detail: "the restore point was removed by retention",
				movedAsideDir: null,
				appliedCount: 0,
				finishedAt: "2026-12-12T08:00:00.000Z",
			});
			// The recorded outcome is reported on the proceed path too — the
			// boot's own record of what happened to the install.
			expect(events).toEqual([{ type: "pending-restore", status: "failed", reason: "restore_point_missing" }]);
			expect(console_.lines.join("\n")).not.toContain("Start refused");
		} finally {
			console_.restore();
		}
	});

	it("a belt-caught crash with a live marker refuses too — the disk's truth outranks the missing outcome", async () => {
		const events: StartupProgressEvent[] = [];
		const console_ = captureConsole();
		try {
			const refused = await swapPendingRestoreBeforeStore({
				dataDir: DATA_DIR,
				dbPath: DB_PATH,
				applyPendingRestore: async () => {
					throw new Error("injected swap crash");
				},
				readLiveRestoreMarker: async () => LIVE_MARKER_FACTS,
				reportProgress: progressCollector(events),
			}).then(
				() => null,
				(error: unknown) => error,
			);
			expect(refused).toBeInstanceOf(StartupRefusedError);
			// The crash line still stands — the belt's log is the developer's
			// trace; the refusal is the boot's answer.
			expect(console_.lines.join("\n")).toContain("[restore] pending-restore swap crashed:");
			const reason = refused instanceof StartupRefusedError ? refused.reason : "";
			expect(reason).toContain("restore swap is unresolved");
			// Even the outcome-less refusal reports the restore — `hook_crashed`
			// is the crash code the hook's own belt records — so the screen
			// never reads this boot as "untouched".
			expect(events).toEqual([{ type: "pending-restore", status: "failed", reason: "hook_crashed" }]);
			expect(describeStartupFailure(refused, events).restoreAtThisStart).toEqual({ status: "failed", reason: "hook_crashed" });
		} finally {
			console_.restore();
		}
	});
});

describe("server-runtime placement — the source IS the order guarantee", () => {
	// DS-8 moved the swap hook's call site into the data-location preparation
	// (startup-data-location.ts, called by createRuntimeApp ahead of every
	// other data step) — the boundary is the SAME one these rows have pinned
	// since BR-6/CF-2, read at the call's new home: the wrapper is awaited,
	// before the store open, with the sweep scheduled after it.
	it("calls the wrapper awaited, textually before createRuntimeStore", async () => {
		const locationModule = await readFile(join(import.meta.dir, "..", "src", "server", "startup-data-location.ts"), "utf8");
		const locationCode = locationModule.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		const swapCall = locationCode.indexOf("await swapPendingRestoreBeforeStore(");
		expect(swapCall).toBeGreaterThanOrEqual(0);
		const source = await readFile(join(import.meta.dir, "..", "src", "server", "server-runtime.ts"), "utf8");
		const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		const prepareCall = code.indexOf("prepareBootDataLocation(");
		const storeCall = code.indexOf("createRuntimeStore(");
		expect(prepareCall).toBeGreaterThanOrEqual(0);
		expect(storeCall).toBeGreaterThan(prepareCall);
	});

	// CF-2: the restore-extraction leftovers' sweep is scheduled BETWEEN the
	// swap hook and the store open. The placement is the safety proof: the
	// hook above refuses the boot over a LIVE marker (everything a pending
	// restore still needs is never reached by the sweep), and no
	// request-handling app exists yet — it binds only after createRuntimeApp
	// returns — so no staging of this process can be mid-marker-write; every
	// entry the sweep sees was left by a dead process.
	it("schedules the restore-extraction leftover sweep between the swap hook and the store open", async () => {
		const source = await readFile(join(import.meta.dir, "..", "src", "server", "server-runtime.ts"), "utf8");
		const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		const prepareCall = code.indexOf("prepareBootDataLocation(");
		const sweepCall = code.indexOf("scheduleRestoreLeftoverSweep(");
		const storeCall = code.indexOf("createRuntimeStore(");
		expect(prepareCall).toBeGreaterThanOrEqual(0);
		expect(sweepCall).toBeGreaterThan(prepareCall);
		expect(storeCall).toBeGreaterThan(sweepCall);
	});

	// CF-2: the three leftover names have ONE derivation each — the builders
	// (and the marker temp constant) the sweep matches are the exact ones the
	// producers write with. A hand-built name literal here would let the
	// producers and the sweep drift apart silently; the source must not
	// carry one.
	it("builds every extraction temp root and the marker temp through the ONE shared derivations", async () => {
		const rollback = await readFile(join(import.meta.dir, "..", "src", "server", "pending-restore-rollback.ts"), "utf8");
		expect(rollback).toContain("restoreItemTempRoot(");
		expect(rollback).not.toContain("`.tmp-restore-item-${");
		const reconcile = await readFile(join(import.meta.dir, "..", "src", "server", "pending-restore-reconcile.ts"), "utf8");
		expect(reconcile).toContain("reconcileEvidenceTempRoot(");
		expect(reconcile).not.toContain("`.tmp-reconcile-${");
		const restoreService = await readFile(join(import.meta.dir, "..", "src", "domain", "backup", "restore-service.ts"), "utf8");
		expect(restoreService).toContain("TEMP_PENDING_RESTORE_MARKER_NAME");
		expect(restoreService).not.toContain("`.tmp-${PENDING_RESTORE_MARKER_NAME}`");
	});
});
