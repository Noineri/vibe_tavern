import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import {
	StartupRefusedError,
	classifyStartupCause,
	describeStartupFailure,
	type StartupProgressEvent,
} from "../src/server/startup-failure.js";

// hygiene:allow-abs-path-inputs — absolute paths appear only INSIDE quoted error-message texts (the classifier's inputs, the shapes Node prints); they are never loaded or resolved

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
			storeReady: false,
			restorePointPath: null,
			restoreAtThisStart: null,
			reason: "the restore point could not be validated",
			errorName: "StartupRefusedError",
			cause: "unknown",
		});
	});

	// SU-12/A1: the refusal branch READS the events now — the pending-restore
	// hook runs before the gate, so a refusal can follow an applied swap and
	// must say so. The storage-update facts stay refusal-fixed: the gate
	// refused, no restore point was made. (A `store-opened` event never
	// reaches a refusal in production — the gate fires before the store — so
	// the realistic event here is the hook's.)
	test("the refused case keeps its refusal facts and carries the hook's outcome from the events", () => {
		const refused = new StartupRefusedError("denied: injected backup failure");
		const failure = describeStartupFailure(refused, events(
			{ type: "pending-restore", status: "applied", reason: null },
		));
		expect(failure.stage).toBe("restore-point");
		expect(failure.storageUpdate).toBe("refused");
		expect(failure.storeOpened).toBe(false);
		expect(failure.restorePointPath).toBeNull();
		expect(failure.reason).toBe("denied: injected backup failure");
		expect(failure.restoreAtThisStart).toEqual({ status: "applied", reason: null });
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

// SU-12/A1: the failure carries the store's TRUE state and the start's own
// restore outcome — `storeOpened` from the real open (createDb's onOpened,
// the moment the database file was opened in this process), `storeReady`
// from the open completing, `restoreAtThisStart` from the pending-restore
// hook's outcome event (the hook runs before the gate, so the refusal
// branch reads it too — the screen must never say the data was untouched
// when a swap of this very start replaced it).
describe("describeStartupFailure — the store's true state and the start's restore outcome (SU-12/A1)", () => {
	test("a failure inside the store open reads storeOpened true, storeReady false", () => {
		const failure = describeStartupFailure(new Error("migration failed"), events(
			{ type: "storage-update", state: "approved", restorePointPath: RESTORE_POINT_PATH },
			{ type: "store-opened" },
		));
		expect(failure.storeOpened).toBe(true);
		expect(failure.storeReady).toBe(false);
		expect(failure.restoreAtThisStart).toBeNull();
	});

	test("a failure after the open completed reads both true", () => {
		const failure = describeStartupFailure(new Error("seed failed"), events(
			{ type: "storage-update", state: "approved", restorePointPath: RESTORE_POINT_PATH },
			{ type: "store-opened" },
			{ type: "store-ready" },
		));
		expect(failure.storeOpened).toBe(true);
		expect(failure.storeReady).toBe(true);
	});

	test("a refusal before any open reads both false", () => {
		const failure = describeStartupFailure(new StartupRefusedError("denied: the restore point failed"), []);
		expect(failure.storeOpened).toBe(false);
		expect(failure.storeReady).toBe(false);
		expect(failure.restoreAtThisStart).toBeNull();
	});

	test("the hook's outcome rides on the failure — a refusal too, the hook runs before the gate", () => {
		const refusal = describeStartupFailure(new StartupRefusedError("the restore point could not be validated"), events(
			{ type: "pending-restore", status: "applied", reason: null },
		));
		expect(refusal.stage).toBe("restore-point");
		expect(refusal.restoreAtThisStart).toEqual({ status: "applied", reason: null });

		const boot = describeStartupFailure(new Error("seed failed"), events(
			{ type: "pending-restore", status: "applied", reason: null },
		));
		expect(boot.restoreAtThisStart).toEqual({ status: "applied", reason: null });
	});

	test("the hook's failed outcome carries its reason; no marker means null", () => {
		const failed = describeStartupFailure(new Error("store open failed"), events(
			{ type: "pending-restore", status: "failed", reason: "recovery_incomplete" },
		));
		expect(failed.restoreAtThisStart).toEqual({ status: "failed", reason: "recovery_incomplete" });

		const rolledBack = describeStartupFailure(new Error("store open failed"), events(
			{ type: "pending-restore", status: "rolled-back", reason: "swap_failed" },
		));
		expect(rolledBack.restoreAtThisStart).toEqual({ status: "rolled-back", reason: "swap_failed" });

		const none = describeStartupFailure(new Error("store open failed"), []);
		expect(none.restoreAtThisStart).toBeNull();
	});
});

// SU-11/B3: the cause, named once on the server in the stable codes the
// recovery screen translates (its locale data holds the sentences). One
// classifier — the screen, the log and the copied error description must all
// name the same cause, and three hand-written readings of one message would
// drift. The checks run in a fixed order: a message can carry two codes, and
// a lock or damage is the more specific fact than a refused permission.
describe("classifyStartupCause (SU-11/B3)", () => {
	test("disk_full: the real ENOSPC message shape and its bare phrase", () => {
		expect(classifyStartupCause({ reason: "ENOSPC: no space left on device, write", errorName: "Error" })).toBe("disk_full");
		expect(classifyStartupCause({ reason: "failed to write the restore point: no space left on device", errorName: "Error" })).toBe("disk_full");
	});

	test("file_locked: EBUSY, ETXTBSY, SQLITE_BUSY and their phrases", () => {
		expect(classifyStartupCause({ reason: "EBUSY: resource busy or locked, open 'C:\\data\\vibe-tavern.db'", errorName: "Error" })).toBe("file_locked");
		expect(classifyStartupCause({ reason: "ETXTBSY: text file busy", errorName: "Error" })).toBe("file_locked");
		expect(classifyStartupCause({ reason: "SQLITE_BUSY: database is locked", errorName: "SqliteError" })).toBe("file_locked");
		expect(classifyStartupCause({ reason: "the data file is being used by another process", errorName: "Error" })).toBe("file_locked");
		expect(classifyStartupCause({ reason: "restore failed: resource busy", errorName: "Error" })).toBe("file_locked");
	});

	test("database_damaged: SQLITE_CORRUPT and SQLITE_NOTADB shapes", () => {
		expect(classifyStartupCause({ reason: "SQLITE_CORRUPT: database disk image is malformed", errorName: "SqliteError" })).toBe("database_damaged");
		expect(classifyStartupCause({ reason: "SQLITE_NOTADB: file is not a database", errorName: "SqliteError" })).toBe("database_damaged");
	});

	test("access_denied: EACCES, EPERM, EROFS and their phrases", () => {
		expect(classifyStartupCause({ reason: "EPERM: operation not permitted, rename 'a' -> 'b'", errorName: "Error" })).toBe("access_denied");
		expect(classifyStartupCause({ reason: "EACCES: permission denied, open 'C:\\data'", errorName: "Error" })).toBe("access_denied");
		expect(classifyStartupCause({ reason: "EROFS: read-only file system, open '/data/vibe-tavern.db'", errorName: "Error" })).toBe("access_denied");
		expect(classifyStartupCause({ reason: "Access is denied.", errorName: "Error" })).toBe("access_denied");
	});

	test("a message with both a lock and a permission code names the lock — the more specific fact", () => {
		expect(classifyStartupCause({
			reason: "EACCES: operation not permitted, rename 'x' -> 'y' (EBUSY: resource busy or locked)",
			errorName: "Error",
		})).toBe("file_locked");
	});

	test("damage outranks a refused permission", () => {
		expect(classifyStartupCause({
			reason: "EACCES: permission denied (SQLITE_CORRUPT: database disk image is malformed)",
			errorName: "Error",
		})).toBe("database_damaged");
	});

	test("a full disk outranks a lock", () => {
		expect(classifyStartupCause({
			reason: "ENOSPC: no space left on device while the file was also resource busy",
			errorName: "Error",
		})).toBe("disk_full");
	});

	test("matching is case-insensitive", () => {
		expect(classifyStartupCause({ reason: "ebusy: resource busy or locked, open 'x'", errorName: "error" })).toBe("file_locked");
		expect(classifyStartupCause({ reason: "Enospc: No Space Left On Device, write", errorName: "error" })).toBe("disk_full");
		expect(classifyStartupCause({ reason: "sqlite_corrupt: database disk image is malformed", errorName: "error" })).toBe("database_damaged");
	});

	test("an empty reason is unknown, whatever the error name says", () => {
		expect(classifyStartupCause({ reason: "", errorName: "SqliteError" })).toBe("unknown");
	});

	test("a message with no known code is unknown", () => {
		expect(classifyStartupCause({ reason: "tokenizer warmup failed", errorName: "Error" })).toBe("unknown");
	});

	// RV-3: the unresolved swap's refusal — the wrapper's own sentence. The
	// situation-defining fact LEADS the checks: an interrupted restore's fix
	// (retry, so the hook finishes or undoes the swap) is different from every
	// OS-cause fix, and the OS detail inside the reason still reaches the user
	// through the copied report and the details disclosure.
	test("restore_unresolved: the swap refusal's own sentence", () => {
		expect(classifyStartupCause({
			reason: "the pending restore swap is unresolved (swap_failed): the install stands between two whole states of a restore — the rename into place failed",
			errorName: "StartupRefusedError",
		})).toBe("restore_unresolved");
	});

	test("restore_unresolved outranks an OS code inside the refusal's detail", () => {
		expect(classifyStartupCause({
			reason: "the pending restore swap is unresolved (swap_failed): the install stands between two whole states of a restore — ENOSPC: no space left on device, write",
			errorName: "StartupRefusedError",
		})).toBe("restore_unresolved");
	});

	test("a lookalike message without the swap sentence is not restore_unresolved", () => {
		expect(classifyStartupCause({ reason: "the swap is unresolved somehow", errorName: "Error" })).toBe("unknown");
	});

	// DS-8: the location family's refusal phrases — the ONE writer of each is
	// the boot's own location pass and typed refusal, so the patterns cannot
	// misfire on an OS message; the family precedes the OS-code checks so a
	// refusal whose detail quotes EACCES still names the location state (the
	// same situation-defining-fact-first discipline as restore_unresolved).
	test("location_missing: the availability refusal's own sentence", () => {
		expect(classifyStartupCause({
			reason: "the data location is not available — the library E:\\vt-data is not there now",
			errorName: "Error",
		})).toBe("location_missing");
	});

	test("location_changed: the identity comparison's own sentence", () => {
		expect(classifyStartupCause({
			reason: "the data location holds a different library — the stamp at the path does not match the confirmed identity",
			errorName: "Error",
		})).toBe("location_changed");
	});

	test("location_unwritable outranks the OS access code its detail quotes", () => {
		expect(classifyStartupCause({
			reason: "the data location cannot be written to (EACCES: permission denied, open 'E:\\vt-data')",
			errorName: "Error",
		})).toBe("location_unwritable");
	});

	test("an OS access message WITHOUT the location phrase stays access_denied — the phrases are the boot's alone", () => {
		expect(classifyStartupCause({ reason: "EACCES: permission denied, open 'C:\\data'", errorName: "Error" })).toBe("access_denied");
	});
});

// SU-12/A1: SQLite reports a full disk as `database or disk is full`
// (SQLITE_FULL) — on a truly full disk that is the first surface the gate's
// snapshot hits, and the classifier answering `unknown` turned the screen's
// advice into "press Retry, the failure may be random". The message is
// pinned as SQLite's documented literal — a disk is never filled in a test —
// and the message SHAPES the installed runtime really produces are pinned by
// classifying the error a real bun:sqlite open throws.
describe("classifyStartupCause — SQLite's own full-disk message (SU-12/A1)", () => {
	test("disk_full: SQLite's SQLITE_FULL message and its bare phrase", () => {
		expect(classifyStartupCause({ reason: "SQLITE_FULL: database or disk is full", errorName: "SqliteError" })).toBe("disk_full");
		expect(classifyStartupCause({ reason: "failed to write the restore point: database or disk is full", errorName: "Error" })).toBe("disk_full");
	});

	test("the message shape is the one the installed runtime really throws: a plain text file opened as a database", async () => {
		const dir = await mkdtemp(join(tmpdir(), "vt-startup-cause-"));
		try {
			const notADatabase = join(dir, "not-a-database.db");
			await writeFile(notADatabase, "plain text, not a database", "utf-8");
			let thrown: unknown = null;
			let db: Database | null = null;
			try {
				db = new Database(notADatabase, { readonly: true });
				db.query("SELECT 1").get();
			} catch (error) {
				thrown = error;
			} finally {
				db?.close();
			}
			expect(thrown).toBeInstanceOf(Error);
			const message = (thrown as Error).message;
			// The real runtime's shape, never a typed sentence.
			expect(message).toMatch(/not a database/i);
			expect(classifyStartupCause({ reason: message, errorName: (thrown as Error).name })).toBe("database_damaged");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("describeStartupFailure fills the cause (SU-11/B3)", () => {
	test("a boot failure's reason is classified", () => {
		const failure = describeStartupFailure(new Error("EPERM: operation not permitted, rename 'data' -> 'data.new'"), []);
		expect(failure.cause).toBe("access_denied");
	});

	test("a refusal's reason — the gate's error message — is classified the same way", () => {
		const refused = new StartupRefusedError("EPERM: operation not permitted, rename 'restore-point' -> 'restore-point.tmp'");
		expect(describeStartupFailure(refused, []).cause).toBe("access_denied");
	});

	test("a damaged database reads as database_damaged", () => {
		expect(describeStartupFailure(new Error("SQLITE_CORRUPT: database disk image is malformed"), []).cause).toBe("database_damaged");
	});

	test("an ordinary failure reads as unknown", () => {
		expect(describeStartupFailure(new Error("tokenizer warmup failed"), []).cause).toBe("unknown");
	});

	// RV-3: the unresolved swap's refusal arrives WITH the hook's outcome
	// event (the wrapper reports it before throwing) — the screen's inputs
	// name the interrupted restore twice: the cause code in plain words, the
	// hook's own code on the restore line of the copied report.
	test("the swap refusal reads as restore_unresolved and carries the hook's failed outcome", () => {
		const refused = new StartupRefusedError(
			"the pending restore swap is unresolved (swap_failed): the install stands between two whole states of a restore — the rename into place failed: EACCES",
		);
		const failure = describeStartupFailure(refused, events(
			{ type: "pending-restore", status: "failed", reason: "swap_failed" },
		));
		expect(failure.stage).toBe("restore-point");
		expect(failure.cause).toBe("restore_unresolved");
		expect(failure.storeOpened).toBe(false);
		expect(failure.restoreAtThisStart).toEqual({ status: "failed", reason: "swap_failed" });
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

	test("createRuntimeApp reports store-opened from the REAL open (onOpened) and store-ready after the open returns (SU-12/A1)", async () => {
		const source = await readFile(join(import.meta.dir, "..", "src", "server", "server-runtime.ts"), "utf8");
		const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		const storeCall = code.indexOf("await createRuntimeStore(");
		expect(storeCall).toBeGreaterThanOrEqual(0);
		// `store-opened` rides INTO the store open (createDb fires it the moment
		// the database file is open — before migrations and the storage update
		// run inside that open), it is no longer emitted after the return.
		const callSite = code.slice(storeCall, code.indexOf("));", storeCall));
		expect(callSite).toContain("onOpened:");
		expect(callSite).toContain('"store-opened"');
		// `store-ready` — the open COMPLETED — right after the store call.
		const after = code.slice(storeCall, storeCall + 600);
		expect(after).toContain('"store-ready"');
	});

	test("createRuntimeApp reports the pending-restore hook's outcome as an event (SU-12/A1)", async () => {
		// DS-8 moved the swap hook's call site into the data-location
		// preparation (startup-data-location.ts) — the wiring is the SAME
		// two hops this row has pinned since SU-12/A1: the swap call wires
		// the wrapper through `reportProgress`, and the preparation's call
		// site wires the collector through `config.onStartupProgress`.
		const locationModule = await readFile(join(import.meta.dir, "..", "src", "server", "startup-data-location.ts"), "utf8");
		const locationCode = locationModule.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		const swapCall = locationCode.indexOf("await swapPendingRestoreBeforeStore(");
		expect(swapCall).toBeGreaterThanOrEqual(0);
		const swapSite = locationCode.slice(swapCall, swapCall + 400);
		// A marker's outcome is carried into the failure the screen reads —
		// RV-3 moved the reporting INTO the wrapper (the boot never gets past
		// a refusal, so the event must go out before the throw): the call
		// wires the collector through `reportProgress`, and the wrapper's own
		// wiring tests pin the event's content, refusal path included.
		expect(swapSite).toContain("reportProgress:");
		expect(swapSite).toContain("deps.reportProgress");
		const source = await readFile(join(import.meta.dir, "..", "src", "server", "server-runtime.ts"), "utf8");
		const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
		const prepareCall = code.indexOf("prepareBootDataLocation(");
		expect(prepareCall).toBeGreaterThanOrEqual(0);
		const prepareSite = code.slice(prepareCall, prepareCall + 500);
		expect(prepareSite).toContain("reportProgress:");
		expect(prepareSite).toContain("config.onStartupProgress");
	});
});
