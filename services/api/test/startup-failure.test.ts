import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
	StartupRefusedError,
	describeStartupFailure,
	type StartupProgressEvent,
} from "../src/server/startup-failure.js";

// SU-11/A: the typed startup failure. A start that is refused (no restore
// point) or fails must answer with its reason instead of a dead end —
// describeStartupFailure turns the boot error plus the progress events into
// the plain data the recovery screen stands on. It never throws.

const RESTORE_POINT_PATH = "backups/pre-unification-restore-point.vtbackup";

function events(...list: StartupProgressEvent[]): StartupProgressEvent[] {
	return list;
}

describe("describeStartupFailure", () => {
	test("a refused start: stage restore-point, nothing opened, no restore point, the reason carried", () => {
		const refused = new StartupRefusedError("the restore point could not be validated");
		const failure = describeStartupFailure(refused, []);
		expect(failure).toEqual({
			stage: "restore-point",
			storageUpdate: "refused",
			storeOpened: false,
			restorePointPath: null,
			reason: "the restore point could not be validated",
			errorName: "StartupRefusedError",
		});
	});

	// The refusal happens before the store opens — even a start that somehow
	// reported progress before refusing must read as "nothing was touched".
	test("the refused case ignores any progress events", () => {
		const refused = new StartupRefusedError("denied: injected backup failure");
		const failure = describeStartupFailure(refused, events(
			{ type: "storage-update", state: "approved", restorePointPath: RESTORE_POINT_PATH },
			{ type: "store-opened" },
		));
		expect(failure.stage).toBe("restore-point");
		expect(failure.storageUpdate).toBe("refused");
		expect(failure.storeOpened).toBe(false);
		expect(failure.restorePointPath).toBeNull();
		expect(failure.reason).toBe("denied: injected backup failure");
	});

	test("a raw error with no events: boot stage, storage update not reached", () => {
		const failure = describeStartupFailure(new Error("tokenizer warmup failed"), []);
		expect(failure.stage).toBe("boot");
		expect(failure.storageUpdate).toBe("not-reached");
		expect(failure.storeOpened).toBe(false);
		expect(failure.restorePointPath).toBeNull();
		expect(failure.reason).toBe("tokenizer warmup failed");
		expect(failure.errorName).toBe("Error");
	});

	test("an approved storage update: its state and restore point ride on the failure", () => {
		const approved = events({ type: "storage-update", state: "approved", restorePointPath: RESTORE_POINT_PATH });

		const withStore = describeStartupFailure(new Error("seed failed"), [...approved, { type: "store-opened" }]);
		expect(withStore.stage).toBe("boot");
		expect(withStore.storageUpdate).toBe("approved");
		expect(withStore.restorePointPath).toBe(RESTORE_POINT_PATH);
		expect(withStore.storeOpened).toBe(true);

		const beforeStore = describeStartupFailure(new Error("store open failed"), approved);
		expect(beforeStore.stage).toBe("boot");
		expect(beforeStore.storageUpdate).toBe("approved");
		expect(beforeStore.restorePointPath).toBe(RESTORE_POINT_PATH);
		expect(beforeStore.storeOpened).toBe(false);
	});

	test("a not-needed storage update passes through untouched", () => {
		const failure = describeStartupFailure(new Error("compaction failed"), events(
			{ type: "storage-update", state: "not-needed", restorePointPath: null },
			{ type: "store-opened" },
		));
		expect(failure.storageUpdate).toBe("not-needed");
		expect(failure.restorePointPath).toBeNull();
		expect(failure.storeOpened).toBe(true);
	});

	test("thrown non-Error values never throw and carry their string form", () => {
		const thrownString = describeStartupFailure("boom", []);
		expect(thrownString.stage).toBe("boot");
		expect(thrownString.reason).toBe("boom");
		expect(thrownString.errorName).toBe("string");

		const thrownNull = describeStartupFailure(null, []);
		expect(thrownNull.stage).toBe("boot");
		expect(thrownNull.reason).toBe("null");
	});

	test("an Error without a message never throws", () => {
		const failure = describeStartupFailure(new Error(), []);
		expect(failure.stage).toBe("boot");
		expect(failure.reason).not.toBe("");
		expect(failure.errorName).toBe("Error");
	});
});

describe("server-runtime wiring — recovery mode on failure (the source is the guarantee)", () => {
	// No test boots the real runtime (a full boot needs tokenizer files and a
	// real environment) — reading the source is the existing idiom for this
	// wiring (storage-reconcile-gate.test.ts's placement pin).
	test("the catch hands the error and the progress events to startRecoveryMode and swaps the handler", async () => {
		const source = await readFile(join(import.meta.dir, "..", "src", "server", "server-runtime.ts"), "utf8");
		const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		// A refused start is a decision, not an accident — its own log line.
		expect(code).toContain("Start refused:");
		expect(code).toContain("Initialization failed:");
		const handoff = code.indexOf("fetchHandler = await startRecoveryMode(");
		expect(handoff).toBeGreaterThanOrEqual(0);
		const callSite = code.slice(handoff, code.indexOf(");", handoff));
		expect(callSite).toContain("error: err");
		expect(callSite).toContain("events: startupEvents");
		// The collector rides into createRuntimeApp as onStartupProgress.
		expect(code).toContain("onStartupProgress: collectStartupProgress");
	});

	test("createRuntimeApp reports store-opened right after the store open", async () => {
		const source = await readFile(join(import.meta.dir, "..", "src", "server", "server-runtime.ts"), "utf8");
		const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		const storeCall = code.indexOf("await createRuntimeStore(");
		expect(storeCall).toBeGreaterThanOrEqual(0);
		const after = code.slice(storeCall, storeCall + 400);
		expect(after).toContain('"store-opened"');
	});
});
