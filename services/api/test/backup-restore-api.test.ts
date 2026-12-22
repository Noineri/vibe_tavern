/**
 * BR-6 replace restore — the ROUTE tests (stage 4): POST /api/backup/restore
 * and GET /api/backup/restore/status through the real error mapping (the
 * backup-validate-api.test.ts construction: real stores, real adapter, one
 * Hono app with the backup routes, the shared DomainError → JSON mapping,
 * `app.request(...)`).
 *
 * The wire contract pinned here: the restore body is `{ uploadId, mode }` (a
 * body that does not parse, or carries anything beyond the schema, is a named
 * 400); the 200 answer after a completed staging is exactly
 * `{ restartRequired: true }` — the non-dismissable restart notice is BR-10's
 * — and ONLY THEN does the route exit through the updater's path: the injected
 * exit pair records exactly ONE exit (the restore's dedicated restart-request
 * code — RESTART_REQUESTED_EXIT_CODE) with the server stop before it.
 * A staging failure never exits: every refusal surfaces as its named
 * DomainError and the exit pair records nothing. The status route answers the
 * last swap's recorded outcome verbatim — the JSON body is `null` when no
 * swap outcome exists. `Cache-Control: no-store` on every response: staged
 * archives and restore outcomes are no cache content.
 *
 * The exit pair is INJECTED into `createBackupRoutes` — no test ever exits
 * the test process (the unit notes' rule). The route's own grace before the
 * exit (the updater's finishAndExit idiom) means the green test waits for the
 * recorded exit on a bounded terminal-state poll, never a bare sleep.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { createBackupRoutes, RESTORE_EXIT_GRACE_MS, type RestoreExitDeps } from "../src/api/routes/backup.js";
import { RESTART_REQUESTED_EXIT_CODE } from "../src/domain/update/update-orchestrator.js";
import { pendingRestoreResultPath, type PendingRestoreResult } from "../src/server/pending-restore.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { __resetRestoreProgressForTests, readRestoreProgressSnapshot } from "../src/domain/backup/restore-progress.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";

const RESTORE_URL = "/api/backup/restore";
const STATUS_URL = "/api/backup/restore/status";
const PROGRESS_URL = "/api/backup/restore/progress";

interface ErrorEnvelope {
	error: { kind: string; message: string; resource?: string; details?: Record<string, unknown> };
}

let dataRoot = "";
let dataDir = "";
let stores: StoreContainer;
let app: Hono;
let stops = 0;
let exits: number[] = [];

/** The injected exit pair: every call is recorded, nothing ever exits. */
const fakeExit: RestoreExitDeps = {
	stopServer: async () => {
		stops += 1;
		return true;
	},
	exit: (code) => {
		exits.push(code);
	},
};

/** Wait for the route's exit grace to elapse on a bounded terminal-state poll
 *  (the waitUntilGone idiom — never a bare sleep). Takes the TARGET exit
 *  count — the counters accumulate across this file's stagings, so a bare
 *  `length > 0` poll would return on a PREVIOUS test's recorded exit. */
async function waitForExit(expectedCount: number): Promise<void> {
	for (let turn = 0; turn < 200; turn++) {
		if (exits.length >= expectedCount) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("the route never recorded an exit after a completed staging");
}

/**
 * The INVERSE observation: watch the WHOLE exit grace window (plus a margin)
 * and assert that no stop and no exit lands in it. A refused staging must
 * not merely not-have-exited YET at assertion time — an exit scheduled
 * regardless of the staging outcome (before or around the refusal) fires
 * ~1.5 s later, INSIDE this window, and goes red here; an immediate delta
 * check would pass it.
 */
async function assertNoExitLandsWithinGrace(stopsBefore: number, exitsBefore: number): Promise<void> {
	const deadline = Date.now() + RESTORE_EXIT_GRACE_MS + 250;
	while (Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	expect(stops).toBe(stopsBefore);
	expect(exits.length).toBe(exitsBefore);
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-restore-api-"));
	dataDir = join(dataRoot, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	stores = await createStoreContainer(dbPath, dataDir);
	await stores.providers.create({
		name: "Restore Route Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: "sk-vt-restore-route-KEY",
	});

	const adapter = new BackupAdapter({ stores, dataDir });
	app = new Hono()
		.onError((error, c) => {
			// The shared DomainError → JSON mapping, exactly as production.
			if (isDomainError(error)) {
				return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
			}
			return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
		})
		.route("/", createBackupRoutes(adapter, fakeExit));
});

async function mkdirIfNeeded(_path: string): Promise<void> {
	// mkdtemp + createStoreContainer create the tree; nothing extra needed.
}

/** The bytes of one freshly created backup (POST /api/backup, keys on). */
async function createBackupBytes(): Promise<Uint8Array> {
	const res = await app.request("/api/backup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ secretsIncluded: true, tracesIncluded: true }),
	});
	expect(res.status).toBe(200);
	return new Uint8Array(await res.arrayBuffer());
}

/** Start → chunk → complete through the routes — the production upload path. */
async function stageThroughRoutes(bytes: Uint8Array): Promise<string> {
	const startRes = await app.request("/api/backup/upload", { method: "POST" });
	expect(startRes.status).toBe(200);
	const { uploadId } = (await startRes.json()) as { uploadId: string };
	const chunkRes = await app.request(`/api/backup/upload/${uploadId}/chunk?index=0&offset=0`, {
		method: "POST",
		body: bytes,
	});
	expect(chunkRes.status).toBe(200);
	const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	const completeRes = await app.request(`/api/backup/upload/${uploadId}/complete`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ size: bytes.byteLength, sha256 }),
	});
	expect(completeRes.status).toBe(200);
	return uploadId;
}


// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin, so every test starts
// from idle and the file ends clean — without it a later file in the shared
// api-suite process would find the hold still staged. The progress record
// (OF-13) rides the same lifecycle; the stagers' finally clears it, and the
// reset is the shared-suite belt.
beforeEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});

describe("POST /api/backup/restore — stage, then exit once", () => {
	it("stages a validated upload, answers restartRequired, and exits exactly once", async () => {
		const archiveBytes = await createBackupBytes();
		const uploadId = await stageThroughRoutes(archiveBytes);

		const res = await app.request(RESTORE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId, mode: "replace" }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ restartRequired: true });

		// RV-6: the completed staging holds the process `staged` inside the
		// exit grace — a second restore attempted NOW is the domain's own
		// named refusal (the staging route passes the app's grace middleware
		// and reaches this gate), never a superseding marker and never the
		// generic 503. The scheduled exit has not fired yet.
		const conflictRes = await app.request(RESTORE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId, mode: "replace" }),
		});
		expect(conflictRes.status).toBe(409);
		const conflictEnvelope = (await conflictRes.json()) as ErrorEnvelope;
		expect(conflictEnvelope.error.kind).toBe("Conflict");
		expect(conflictEnvelope.error.details?.reason).toBe("restore_already_staged");
		expect(exits.length).toBe(0);

		// Only a completed staging exits: exactly one stop, exactly one exit,
		// the restore's dedicated restart-request code (RS-1) — the updater's
		// ending, never a relaunch. (This is the file's FIRST staging: the
		// target exit count is 1.)
		await waitForExit(1);
		expect(stops).toBe(1);
		expect(exits).toEqual([RESTART_REQUESTED_EXIT_CODE]);
	});

	it("a second restore while one is in flight answers the named 409 staging_in_progress through this route", async () => {
		// A staging parked at its volume probe (the adapter's statFree seam);
		// the second request meets the hold's `preparing` gate — the
		// route-level pin of the two-at-once refusal (the recovery route pins
		// it through recovery-app.test.ts, the domain seam through
		// restore-hold.test.ts).
		const archiveBytes = await createBackupBytes();
		const uploadId = await stageThroughRoutes(archiveBytes);
		let probes = 0;
		let release: () => void = () => {};
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const parkingAdapter = new BackupAdapter({
			stores,
			dataDir,
			statFree: async () => {
				probes += 1;
				if (probes === 1) await parked;
				return Number.MAX_SAFE_INTEGER;
			},
		});
		const parkingApp = new Hono()
			.onError((error, c) => {
				// The shared DomainError mapping, exactly as production.
				if (isDomainError(error)) {
					return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
				}
				return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
			})
			.route("/", createBackupRoutes(parkingAdapter, fakeExit));
		const init = {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId, mode: "replace" }),
		};
		const held = parkingApp.request(RESTORE_URL, init);
		// The hold gate is set before the staging's first await; the parked
		// probe proves the staging ENTERED — a bounded poll, never a sleep.
		for (let turn = 0; turn < 200 && probes === 0; turn++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(probes).toBeGreaterThanOrEqual(1);

		const conflict = await parkingApp.request(RESTORE_URL, init);
		expect(conflict.status).toBe(409);
		const envelope = (await conflict.json()) as ErrorEnvelope;
		expect(envelope.error.kind).toBe("Conflict");
		expect(envelope.error.details?.reason).toBe("staging_in_progress");

		// The parked staging completes once released — exactly one exit, this
		// file's counters.
		release();
		const heldResponse = await held;
		expect(heldResponse.status).toBe(200);
		expect(await heldResponse.json()).toEqual({ restartRequired: true });
		await waitForExit(exits.length + 1);
	});

	it("never exits when staging fails: the refusal surfaces as its named error", async () => {
		const stopsBefore = stops;
		const exitsBefore = exits.length;
		const res = await app.request(RESTORE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId: "00000000-0000-4000-8000-000000000000", mode: "replace" }),
		});
		expect(res.status).toBe(404);
		const envelope = (await res.json()) as ErrorEnvelope;
		expect(envelope.error.details?.reason).toBe("unknown_upload");
		// The refusal is the end of it — observed across the WHOLE grace window:
		// an exit scheduled regardless of the staging outcome would fire inside
		// it (a failed staging keeps the server serving so the user can pick
		// another archive).
		await assertNoExitLandsWithinGrace(stopsBefore, exitsBefore);
	});

	it("refuses a merge without its conflict choice as the named 400 and does not exit", async () => {
		// The schema carries the policy as optional (for the wire's sake), so
		// this body PASSES the schema and the adapter's domain re-gate names
		// the refusal — the two-layer precedent. Since RV-0 the interface
		// always sends its keep-current default for every merge, so this body
		// is a hostile or stale client's input, never the ordinary path; the
		// refusal and the kept-exit behavior stay exactly as they were.
		const stopsBefore = stops;
		const exitsBefore = exits.length;
		const res = await app.request(RESTORE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId: "00000000-0000-4000-8000-000000000000", mode: "merge" }),
		});
		expect(res.status).toBe(400);
		const envelope = (await res.json()) as ErrorEnvelope;
		expect(envelope.error.kind).toBe("Validation");
		expect(envelope.error.details?.reason).toBe("missing_conflict_policy");
		// Same whole-window observation, same delta rule: the green test's
		// recorded exit stays in the array by design — this route must add
		// nothing to it.
		await assertNoExitLandsWithinGrace(stopsBefore, exitsBefore);
	});

	it("a merge applies live: the answer says no restart, no exit is ever scheduled, and the outcome is already recorded", async () => {
		// BR-13c: the merge lands in the working installation while the server
		// runs — the route answers `{ restartRequired: false }` and keeps
		// serving; the exit pair records NOTHING (the exit is a replace's
		// alone). The status route answers the recorded outcome without any
		// restart — the same record the Data section shows.
		const stopsBefore = stops;
		const exitsBefore = exits.length;
		const archiveBytes = await createBackupBytes();
		const uploadId = await stageThroughRoutes(archiveBytes);

		const res = await app.request(RESTORE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId, mode: "merge", conflictPolicy: "keep-both" }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ restartRequired: false });

		// No stop and no exit lands in the WHOLE grace window — an exit
		// scheduled for a merge would fire inside it and go red here.
		await assertNoExitLandsWithinGrace(stopsBefore, exitsBefore);

		// The outcome is on disk in the status route's shape: applied, the
		// merge mode, the restore point named — no restart needed to see it.
		const statusRes = await app.request(STATUS_URL, { method: "GET" });
		expect(statusRes.status).toBe(200);
		const record = (await statusRes.json()) as PendingRestoreResult | null;
		expect(record?.status).toBe("applied");
		expect(record?.mode).toBe("merge");
		expect(record?.mergeAccounting?.conflictPolicy).toBe("keep-both");
		// The route-level fixture shares one data dir across this file's
		// tests; the record goes so the status describe's before-any-swap pin
		// reads a clean install, exactly as it did before this test existed.
		await rm(pendingRestoreResultPath(dataDir), { force: true });
	});
});

describe("GET /api/backup/restore/status — the last swap's outcome", () => {
	it("answers null before any swap outcome exists", async () => {
		const res = await app.request(STATUS_URL, { method: "GET" });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toBeNull();
	});

	it("answers the recorded outcome verbatim", async () => {
		const recorded: PendingRestoreResult = {
			resultVersion: 1,
			status: "applied",
			mode: "replace",
			nonce: "nonce-route-status",
			restorePoint: "pre-restore-2026-12-04T12-00-00-000Z.vtbackup",
			reason: null,
			detail: null,
			movedAsideDir: "replaced-2026-12-04T12-00-00-000Z",
			appliedCount: 4,
			finishedAt: "2026-12-04T12:10:00.000Z",
		};
		await writeFile(pendingRestoreResultPath(dataDir), `${JSON.stringify(recorded, null, 2)}\n`, "utf-8");
		const res = await app.request(STATUS_URL, { method: "GET" });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual(recorded);
	});

	it("answers null for an unreadable result file", async () => {
		await writeFile(pendingRestoreResultPath(dataDir), "{ not json", "utf-8");
		const res = await app.request(STATUS_URL, { method: "GET" });
		expect(res.status).toBe(200);
		expect(await res.json()).toBeNull();
	});
});

// ── OF-13: GET /api/backup/restore/progress ──────────────────────────────────
//
// The route is the ONE read every waiting surface polls (the loading
// placeholder's interval): the preparation's declared step list with its
// states and the server-clock elapsed time while it runs, the staged fact
// inside the exit grace, inactive otherwise. The record's step vocabulary
// and lifecycle have their own unit and stager tests; these pins are the
// route's own contract.

describe("GET /api/backup/restore/progress — the preparation's step facts", () => {
	it("answers inactive when nothing runs", async () => {
		const res = await app.request(PROGRESS_URL, { method: "GET" });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({
			active: false,
			staged: false,
			operation: null,
			mode: null,
			phase: null,
			elapsedMs: null,
			steps: [],
		});
	});

	it("answers the validating facts while a replace staging is parked in its validation", async () => {
		const archiveBytes = await createBackupBytes();
		const uploadId = await stageThroughRoutes(archiveBytes);
		let probes = 0;
		let release: () => void = () => {};
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		// Parked at the FIRST volume probe — the incoming validation's
		// extraction room ask — the staging's validating facts are the
		// route's answer to a concurrent poll (a page opened meanwhile).
		const parkingAdapter = new BackupAdapter({
			stores,
			dataDir,
			statFree: async () => {
				probes += 1;
				if (probes === 1) await parked;
				return Number.MAX_SAFE_INTEGER;
			},
		});
		const parkingApp = new Hono()
			.onError((error, c) => {
				if (isDomainError(error)) {
					return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
				}
				return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
			})
			.route("/", createBackupRoutes(parkingAdapter, fakeExit));
		const held = parkingApp.request(RESTORE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId, mode: "replace" }),
		});
		for (let turn = 0; turn < 200 && probes === 0; turn++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(probes).toBeGreaterThanOrEqual(1);

		const progressRes = await parkingApp.request(PROGRESS_URL, { method: "GET" });
		expect(progressRes.status).toBe(200);
		expect(progressRes.headers.get("Cache-Control")).toBe("no-store");
		// The record the route answers: the replace staging's declared list —
		// exactly one step running, the server-clock time riding.
		expect(await progressRes.json()).toEqual({
			active: true,
			staged: false,
			operation: "upload",
			mode: "replace",
			phase: "validating",
			elapsedMs: expect.any(Number),
			steps: [
				{ step: "extract", state: "running", share: null },
				{ step: "checks", state: "waiting", share: null },
				{ step: "database", state: "waiting", share: null },
				{ step: "restore-point", state: "waiting", share: null },
				{ step: "retention", state: "waiting", share: null },
				{ step: "marker", state: "waiting", share: null },
			],
		});

		// Released, the staging completes: inside the exit grace the route
		// answers the STAGED fact — the preparation is complete, the process
		// is about to exit for the swap. This is how a page that did not
		// confirm the restore learns it is complete.
		release();
		const heldResponse = await held;
		expect(heldResponse.status).toBe(200);
		const stagedRes = await parkingApp.request(PROGRESS_URL, { method: "GET" });
		expect(await stagedRes.json()).toEqual({
			active: false,
			staged: true,
			operation: null,
			mode: null,
			phase: null,
			elapsedMs: null,
			steps: [],
		});
		await waitForExit(exits.length + 1);
	});

	it("answers inactive after a refused staging — the refusal is the caller's sentence", async () => {
		const res = await app.request(RESTORE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId: "00000000-0000-4000-8000-000000000000", mode: "replace" }),
		});
		expect(res.status).toBe(404);
		const progressRes = await app.request(PROGRESS_URL, { method: "GET" });
		expect(await progressRes.json()).toEqual({
			active: false,
			staged: false,
			operation: null,
			mode: null,
			phase: null,
			elapsedMs: null,
			steps: [],
		});
		// The module-level belt for the shared suite process.
		expect(readRestoreProgressSnapshot().active).toBe(false);
	});
});
