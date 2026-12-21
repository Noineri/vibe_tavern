import { afterEach, afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

import { createDb } from "@vibe-tavern/db";

import { createRecoveryApp, recoveryErrorResponse, RECOVERY_BACKUPS_PATH, RECOVERY_RESTORE_PATH, RECOVERY_RESTORE_PROGRESS_PATH, RECOVERY_RETRY_PATH, RECOVERY_STATUS_PATH, type RecoveryActions } from "../src/server/recovery-app.js";
import { createConfiguredOriginGuardMiddleware } from "../src/server/request-origin-guard.js";
import type { StartupFailure } from "../src/server/startup-failure.js";
import { readJournalFromFile } from "../src/server/migration-journal-file.js";
import { pendingRestoreResultPath } from "../src/server/pending-restore.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/restore-service.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { __resetRestoreProgressForTests } from "../src/domain/backup/restore-progress.js";
import { RESTART_REQUESTED_EXIT_CODE } from "../src/domain/update/update-orchestrator.js";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { cancelled, unauthorized, type DomainErrorStatus } from "../src/shared/errors.js";
import { RECOVERY_TOKEN_HEADER, recoveryStartupFailureSchema } from "@vibe-tavern/api-contracts";

// SU-11/A: the recovery app — what a refused or failed start serves instead
// of a dead end. The same bundle plus ONE read-only endpoint that says what
// happened; /health answers 503 so no poller is told the app is usable.
// Request-level through app.request, like the other app-shape suites.

const failure: StartupFailure = {
	stage: "restore-point",
	storageUpdate: "refused",
	storeOpened: false,
	// SU-12/A1: the store's true state and the start's own restore outcome —
	// this refusal read as "nothing opened, no restore of this start".
	storeReady: false,
	restoreAtThisStart: null,
	restorePointPath: null,
	reason: "the restore point could not be written or validated",
	errorName: "StartupRefusedError",
	cause: "unknown",
};

// SU-11/B3: the copy button's facts, required on every recovery app — the
// running version (through getCurrentVersion, the backup manifest's source)
// and when THIS process began its start.
const bootDeps = { appVersion: "1.5.2-test" as string | null, bootStartedAt: "2026-12-07T09:00:00.000Z" };

const temporaryDirectories: string[] = [];

// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin (the recovery route's own
// `exit_scheduled` gate answers first, but a staging that completed in this
// file must not refuse a later file's staging in the shared suite process).
// The progress record (OF-13) rides the same lifecycle; the reset is the
// shared-suite belt.
afterEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function scratchStaticDir(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "vt-recovery-app-"));
	temporaryDirectories.push(root);
	await Bun.write(join(root, "index.html"), "<!DOCTYPE html><html><body><main>recovery app</main></body></html>");
	return root;
}

function embeddedMap(files: Record<string, string>): ReadonlyMap<string, Blob> {
	const map = new Map<string, Blob>();
	for (const [urlPath, content] of Object.entries(files)) {
		const type = urlPath.endsWith(".js") ? "text/javascript;charset=utf-8" : "text/html;charset=utf-8";
		map.set(urlPath, new Blob([content], { type }));
	}
	return map;
}

// ─── Shared action-endpoint fixtures (SU-11/B2 restore, SU-11/B3 retry) ────
//
// One copy, two consumers: the token, the peer headers, the fake actions and
// the empty data dir are the same fixtures both describes speak through.

const TOKEN = "b2-recovery-test-token";
const LOCAL_PEER = "127.0.0.1";
const REMOTE_PEER = "203.0.113.9";
// SU-12/A2: the archive the exit-window pins stage — hoisted beside TOKEN so
// the SU-11/B2 restore describe and the SU-12/A2 window describe share ONE
// fixture instead of carrying a copy each.
const ARCHIVE_NAME = "auto-2026-12-01T00-00-00-000Z.vtbackup";

const localHeaders = (): Record<string, string> => ({ "x-test-peer": LOCAL_PEER });
const remoteHeaders = (): Record<string, string> => ({ "x-test-peer": REMOTE_PEER });

interface RecordedActions {
	actions: RecoveryActions;
	/** The shutdown runs captured by the injected scheduleShutdown. */
	scheduled: Array<() => Promise<void>>;
}

function fakeActions(dataDir: string, overrides: Partial<RecoveryActions> = {}): RecordedActions {
	const scheduled: Array<() => Promise<void>> = [];
	const actions: RecoveryActions = {
		dataDir,
		// OF-6: the live database file path the damaged marker's choice reads —
		// the same seam resolution the real wiring runs.
		dbPath: join(dataDir, "vibe-tavern.db"),
		readRunningMigrationJournal: async () => ({ lastCreatedAt: 1_000, appliedMigrationCount: 42 }),
		readApplicationMigrationJournal: async () => ({ lastCreatedAt: 900, appliedMigrationCount: 40 }),
		stopServer: () => true,
		exit: () => {},
		log: () => {},
		peerAddress: (request) => request.headers.get("x-test-peer") ?? REMOTE_PEER,
		createToken: () => TOKEN,
		scheduleShutdown: (run) => {
			scheduled.push(run);
		},
		retry: async () => {},
		...overrides,
	};
	return { actions, scheduled };
}

/** An empty data dir: every "nothing happened" observation reads true.
 *  The roots here are NOT registered for the afterEach rm (the SU-11/A
 *  helper's discipline): fixtures that ran the staging open DB file
 *  handles that Windows cannot unlink under them — the restore suites'
 *  rule applies (restore-stage.test.ts), and the test:file wrapper's
 *  private TEMP root sweep owns the `vt-`-prefixed leftovers. */
async function emptyDataDir(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "vt-recovery-b2-"));
	const dataDir = join(root, "data");
	await mkdir(dataDir, { recursive: true });
	return dataDir;
}

/** A template-backed install with ONE real archive of itself in backups/,
 *  built with the restore suites' own create pipeline and writer. Hoisted to
 *  module scope at SU-12/A2 so the exit-window pins stage the SAME real
 *  archive as the SU-11/B2 describe — one fixture, two consumers. */
async function dataDirWithArchive(): Promise<{ dataDir: string; dbPath: string }> {
	const root = await mkdtemp(join(tmpdir(), "vt-recovery-b2-"));
	const dataDir = join(root, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	const db = await createDb(dbPath);
	db.$client.close();
	const backupsDir = join(dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });
	const created = await createVtBackup({ dataDir, dbPath, vtVersion: "1.5.2-test", secretsIncluded: true, tracesIncluded: true });
	await writeArchiveToFile(created.archive, join(backupsDir, ARCHIVE_NAME));
	return { dataDir, dbPath };
}

describe("recovery app (SU-11/A)", () => {
	test("/health answers 503 with the recovery shape, no-store, and NO Retry-After", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const res = await app.request("/health");
		expect(res.status).toBe(503);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		// Nothing is still coming — a poller must not be told to wait.
		expect(res.headers.get("Retry-After")).toBeNull();
		expect(await res.json()).toEqual({
			ok: false,
			service: "vibe-tavern-api",
			error: "Server could not start — recovery mode",
			recovery: { stage: "restore-point", storageUpdate: "refused", storeOpened: false },
		});
	});

	test("/api/recovery/status answers 200 with the failure verbatim", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const res = await app.request(RECOVERY_STATUS_PATH);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ ok: false, recovery: { failure, appVersion: bootDeps.appVersion, bootStartedAt: bootDeps.bootStartedAt, refusedOverDamagedMarker: false, startAnyway: { available: false, evidence: null } } });
	});

	// SU-12/A1: the status failure's WIRE shape has one contract schema — the
	// REAL status answer's failure parses with it, so the server's shape and
	// the contract cannot drift apart. (A drift guard by construction: green
	// exactly when the shapes agree.)
	test("the real status answer's failure parses with recoveryStartupFailureSchema — the refusal shape", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const res = await app.request(RECOVERY_STATUS_PATH);
		expect(res.status).toBe(200);
		const body = await res.json() as { recovery: { failure: unknown } };
		const parsed = recoveryStartupFailureSchema.safeParse(body.recovery.failure);
		expect(parsed.success).toBe(true);
		expect(parsed.success && parsed.data.stage).toBe("restore-point");
		expect(parsed.success && parsed.data.storeReady).toBe(false);
		expect(parsed.success && parsed.data.restoreAtThisStart).toBeNull();
	});

	test("every other API request, any method, answers the not-ready 503", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const post = await app.request("/api/characters", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		expect(post.status).toBe(503);
		expect(await post.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });

		const get = await app.request("/api/settings");
		expect(get.status).toBe(503);
		expect(get.headers.get("Retry-After")).toBe("2");

		// Regression pin (SU-11/A audit): Hono's /api/* wildcard also matches
		// the BARE /api — a future route change must not reopen that hole.
		const bare = await app.request("/api");
		expect(bare.status).toBe(503);
		expect(await bare.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });
	});

	test("/ and a deep link answer the app bundle from the scratch static directory", async () => {
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ ...bootDeps, failure, staticDir });
		for (const path of ["/", "/chats/chat_1"]) {
			const res = await app.request(path);
			expect(res.status, path).toBe(200);
			expect(await res.text()).toContain("<main>recovery app</main>");
		}
	});

	test("a missing asset is a 404, never the SPA document", async () => {
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ ...bootDeps, failure, staticDir });
		const res = await app.request("/assets/missing.js");
		expect(res.status).toBe(404);
		expect(await res.text()).toBe("Asset not found: /assets/missing.js");
	});

	test("the embedded-only variant serves /index.html from the map", async () => {
		const app = await createRecoveryApp({
			...bootDeps,
			failure,
			embeddedWebFiles: embeddedMap({ "/index.html": "<main>embedded</main>" }),
		});
		const res = await app.request("/index.html");
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("<main>embedded</main>");
	});

	test("the API-only variant answers / with the JSON 404", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const res = await app.request("/");
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Route not found: GET /" });
	});

	test("a foreign Origin on /api/recovery/status is refused exactly as the configured origin guard refuses it", async () => {
		// Pin the helper's own answer directly on a bare guarded app…
		const guarded = new Hono();
		guarded.use("*", createConfiguredOriginGuardMiddleware());
		guarded.get(RECOVERY_STATUS_PATH, (c) => c.json({ ok: true }));
		const reference = await guarded.request(RECOVERY_STATUS_PATH, { headers: { Origin: "http://foreign.example" } });
		expect(reference.status).toBe(403);
		const referenceBody = await reference.json();

		// …then require the recovery app to give the identical answer.
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ ...bootDeps, failure, staticDir });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: { Origin: "http://foreign.example" } });
		expect(res.status).toBe(reference.status);
		expect(await res.json()).toEqual(referenceBody);
	});

	test("the catch-all answers unknown non-API paths with the route-not-found JSON", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const res = await app.request("/nowhere");
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Route not found: GET /nowhere" });
	});
});

// ─── SU-11/B2: the recovery endpoints — the restore button's server side ───
//
// The status/backups/restore routes plus the local-peer guard and the token,
// exercised through app.request(...) with an injected peerAddress (a test
// never plays a real socket). The token check runs before the staging, the
// body through the contract schema, and ONLY a completed staging schedules
// the exit. Where the staging should run for real, the fixture builds a real
// archive of a template-backed install with the restore suites' own code.

describe("recovery endpoints — the restore action, its guard, and the exit (SU-11/B2)", () => {
	test("a local status answers the failure, the action token, and lastRestore null without a result file", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ ok: false, recovery: { failure, appVersion: bootDeps.appVersion, bootStartedAt: bootDeps.bootStartedAt, actionToken: TOKEN, lastRestore: null, refusedOverDamagedMarker: false, startAnyway: { available: false, evidence: null } } });
	});

	test("the status carries the recorded last restore when a result file exists", async () => {
		const dataDir = await emptyDataDir();
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const recorded = {
			resultVersion: 1,
			status: "failed",
			mode: "replace",
			nonce: "nonce-1",
			restorePoint: null,
			reason: "recovery_incomplete",
			detail: "the swap failed",
			movedAsideDir: "replaced-x",
			appliedCount: 2,
			finishedAt: "2026-12-07T00:00:00.000Z",
		};
		await Bun.write(pendingRestoreResultPath(dataDir), JSON.stringify(recorded));
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		const body = await res.json() as { recovery: { lastRestore: object } };
		expect(body.recovery.lastRestore).toEqual(recorded);
	});

	test("a non-local status is a 403 Forbidden whose body carries no token — never a 401", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: remoteHeaders() });
		expect(res.status).toBe(403);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = await res.json() as { error: { kind: string; message: string } };
		expect(body.error.kind).toBe("Forbidden");
		expect(typeof body.error.message).toBe("string");
		expect(JSON.stringify(body)).not.toContain(TOKEN);
	});

	test("the backups list answers 200 locally with the restorable archives", async () => {
		const dataDir = await emptyDataDir();
		const backupsDir = join(dataDir, "backups");
		await mkdir(backupsDir, { recursive: true });
		await Bun.write(join(backupsDir, ARCHIVE_NAME), "archive-bytes");
		await Bun.write(join(backupsDir, "notes.txt"), "not a backup");
		await Bun.write(join(backupsDir, ".tmp-hidden.vtbackup"), "temp file");
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_BACKUPS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({
			// FIX-V1: the row carries `archivedAt` too — the name-stamp date the
			// screens render (here the file name carries no stamp, so it equals
			// the mtime the server read). OF-7: the row carries `manifestKind`
			// too — null here, the bytes are not an archive, so the row falls
			// back to the checked-when-chosen sentence.
			backups: [
				{
					name: ARCHIVE_NAME,
					size: "archive-bytes".length,
					modifiedAt: expect.any(String),
					archivedAt: expect.any(String),
					kind: "auto-backup",
					manifestKind: null,
				},
			],
		});
	});

	test("the backups list is local-only", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_BACKUPS_PATH, { headers: remoteHeaders() });
		expect(res.status).toBe(403);
		expect((await res.json() as { error: { kind: string } }).error.kind).toBe("Forbidden");
	});

	test("a non-local restore is refused before the staging is ever called", async () => {
		const { dataDir } = await dataDirWithArchive();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...remoteHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(res.status).toBe(403);
		// The staging never ran: backups/ holds exactly the archive it started with.
		expect(await readdir(join(dataDir, "backups"))).toEqual([ARCHIVE_NAME]);
	});

	test("a restore without a token or with a wrong token is refused", async () => {
		const { dataDir } = await dataDirWithArchive();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		for (const token of [undefined, "wrong-token"]) {
			const headers: Record<string, string> = { ...localHeaders(), "Content-Type": "application/json" };
			if (token !== undefined) headers[RECOVERY_TOKEN_HEADER] = token;
			const res = await app.request(RECOVERY_RESTORE_PATH, { method: "POST", headers, body: JSON.stringify({ name: ARCHIVE_NAME }) });
			expect(res.status, token ?? "missing token").toBe(403);
		}
		expect(await readdir(join(dataDir, "backups"))).toEqual([ARCHIVE_NAME]);
	});

	test("a malformed restore body is the named 400", async () => {
		const dataDir = await emptyDataDir();
		const { actions, scheduled } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const bodies = [
			"not json",
			"",
			"{}",
			JSON.stringify({ name: "" }),
			JSON.stringify({ name: 42 }),
			JSON.stringify({ name: "x.vtbackup", mode: "replace" }),
		];
		for (const body of bodies) {
			const res = await app.request(RECOVERY_RESTORE_PATH, {
				method: "POST",
				headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
				body,
			});
			expect(res.status, body).toBe(400);
			expect((await res.json() as { error: { kind: string } }).error.kind).toBe("Validation");
		}
		expect(scheduled).toEqual([]);
	});

	test("an unknown archive name answers the staging's 404 with its reason, and never schedules the exit", async () => {
		const dataDir = await emptyDataDir();
		const { actions, scheduled } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: "absent-2026-12-01T00-00-00-000Z.vtbackup" }),
		});
		expect(res.status).toBe(404);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = await res.json() as { error: { kind: string; details: { reason: string } } };
		expect(body.error.kind).toBe("NotFound");
		expect(body.error.details.reason).toBe("archive_not_found");
		expect(scheduled).toEqual([]);
	});

	test("a staging already in flight answers the named conflict 409; the held staging's own refusal never schedules", async () => {
		const { dataDir } = await dataDirWithArchive();
		let signalReaderEntered: () => void = () => {};
		const readerEntered = new Promise<void>((resolve) => {
			signalReaderEntered = resolve;
		});
		let releaseReader: () => void = () => {};
		let failReader = false;
		const readerGate = new Promise<void>((resolve) => {
			releaseReader = resolve;
		});
		const { actions, scheduled } = fakeActions(dataDir, {
			readRunningMigrationJournal: async () => {
				signalReaderEntered();
				await readerGate;
				if (failReader) throw new Error("injected journal crash");
				return { lastCreatedAt: 1_000, appliedMigrationCount: 42 };
			},
			// The fallback fails too — the held staging's refusal stays
			// `running_journal_unreadable`, exactly what this pin exercises
			// (SU-12/A1 made the fallback live for every staging).
			readApplicationMigrationJournal: async () => {
				throw new Error("injected application journal crash");
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const init = {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		};
		const held = app.request(RECOVERY_RESTORE_PATH, init);
		await readerEntered;
		const conflict = await app.request(RECOVERY_RESTORE_PATH, init);
		expect(conflict.status).toBe(409);
		const conflictBody = await conflict.json() as { error: { kind: string; details: { reason: string } } };
		expect(conflictBody.error.kind).toBe("Conflict");
		expect(conflictBody.error.details.reason).toBe("staging_in_progress");
		failReader = true;
		releaseReader();
		const heldResponse = await held;
		expect(heldResponse.status).toBe(422);
		expect(scheduled).toEqual([]);
	});

	test("a successful restore stages for real, answers the staged shape, and schedules the exit exactly once", async () => {
		const { dataDir, dbPath } = await dataDirWithArchive();
		const { actions, scheduled } = fakeActions(dataDir, { readRunningMigrationJournal: readJournalFromFile(dbPath) });
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ restartRequired: true, name: ARCHIVE_NAME, kind: "full", createdAt: expect.any(String) });
		expect(scheduled.length).toBe(1);
		const marker = JSON.parse(await readFile(pendingRestoreMarkerPath(dataDir), "utf8")) as { origin?: string };
		expect(marker.origin).toBe("recovery");
	});

	// ─── SU-11/P B3: the staging's environment failures get a name ────
	//
	// A staging that throws something that is NOT a DomainError (the disk
	// filled, a folder refused access, a file was held) becomes the named
	// 422 `staging_failed` whose `details.cause` is the ONE classifier's
	// answer, the raw message rides as `detail`, the failure reaches the
	// actions' log, and the exit is never scheduled. A `DomainError` thrown
	// by the staging answers as itself (the named-refusal cases above:
	// `archive_not_found` 404, `staging_in_progress` 409,
	// `running_journal_unreadable` 422 stay green unchanged).
	//
	// Message-controlled injections ride the staging's own `log` seam: the
	// log is the one test-controlled plain throw that escapes the REAL
	// staging (its last step, after the marker) — the log seam's first call
	// throws the injected plain error, the route wrap's own log call is the
	// second and is recorded. The fs-root case below proves the same wrap
	// for a real mid-staging failure whose message no one chose.

	function throwingLog(injected: Error): {
		log: (message: string, error?: unknown) => void;
		logged: Array<{ message: string; error: unknown }>;
	} {
		const logged: Array<{ message: string; error: unknown }> = [];
		let calls = 0;
		return {
			log: (message, error) => {
				calls += 1;
				if (calls === 1) throw injected;
				logged.push({ message, error });
			},
			logged,
		};
	}

	async function stageThroughLogThrow(injected: Error): Promise<{ res: Response; logged: Array<{ message: string; error: unknown }>; scheduled: Array<() => Promise<void>>; dataDir: string }> {
		const { dataDir, dbPath } = await dataDirWithArchive();
		const throwing = throwingLog(injected);
		const { actions, scheduled } = fakeActions(dataDir, {
			readRunningMigrationJournal: readJournalFromFile(dbPath),
			log: throwing.log,
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		return { res, logged: throwing.logged, scheduled, dataDir };
	}

	test("a staging that throws a plain error answers the named 422 staging_failed with the classifier's cause, and never schedules the exit", async () => {
		// A REAL plain failure of the staging: the staging root path holds a
		// FILE, so creating the staging directory under it throws a plain fs
		// error — no named wrapper stands in its way. Its message names no
		// startup pattern, so the cause is `unknown`.
		const { dataDir } = await dataDirWithArchive();
		await Bun.write(join(dataDir, "backups", "staging"), "not a directory");
		const logged: Array<{ message: string; error: unknown }> = [];
		const { actions, scheduled } = fakeActions(dataDir, {
			log: (message, error) => {
				logged.push({ message, error });
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(res.status).toBe(422);
		const body = await res.json() as { error: { kind: string; message: string; details: { reason: string; cause: string; detail: string } } };
		expect(body.error.kind).toBe("Unprocessable");
		expect(body.error.message).toBe("The restore could not be prepared.");
		expect(body.error.details.reason).toBe("staging_failed");
		expect(body.error.details.cause).toBe("unknown");
		expect(body.error.details.detail).toContain("ENOTDIR");
		// The failure reaches the actions' log with its error (a named answer
		// no longer logs itself — the wrap logs it).
		expect(logged).toHaveLength(1);
		expect((logged[0]?.error as Error).message).toContain("ENOTDIR");
		expect(scheduled).toEqual([]);
	});

	test("a plain staging failure whose message names ENOSPC classifies as disk_full", async () => {
		const { res, logged, scheduled } = await stageThroughLogThrow(new Error("ENOSPC: no space left on device, write"));
		expect(res.status).toBe(422);
		const body = await res.json() as { error: { details: { reason: string; cause: string; detail: string } } };
		expect(body.error.details.reason).toBe("staging_failed");
		expect(body.error.details.cause).toBe("disk_full");
		expect(body.error.details.detail).toBe("ENOSPC: no space left on device, write");
		expect(logged).toHaveLength(1);
		expect(scheduled).toEqual([]);
	});

	test("a plain staging failure whose message names EACCES classifies as access_denied", async () => {
		const { res, logged, scheduled } = await stageThroughLogThrow(new Error("EACCES: permission denied, mkdir 'data.new'"));
		expect(res.status).toBe(422);
		const body = await res.json() as { error: { details: { reason: string; cause: string } } };
		expect(body.error.details.reason).toBe("staging_failed");
		expect(body.error.details.cause).toBe("access_denied");
		expect(logged).toHaveLength(1);
		expect(scheduled).toEqual([]);
	});

	test("a plain staging failure whose message names EBUSY classifies as file_locked", async () => {
		const { res, logged, scheduled } = await stageThroughLogThrow(new Error("EBUSY: resource busy: 'archive.vtbackup'"));
		expect(res.status).toBe(422);
		const body = await res.json() as { error: { details: { reason: string; cause: string } } };
		expect(body.error.details.reason).toBe("staging_failed");
		expect(body.error.details.cause).toBe("file_locked");
		expect(logged).toHaveLength(1);
		expect(scheduled).toEqual([]);
	});

	test("a plain staging failure whose message names no pattern keeps cause unknown", async () => {
		const { res } = await stageThroughLogThrow(new Error("Something broke badly."));
		expect(res.status).toBe(422);
		const body = await res.json() as { error: { details: { reason: string; cause: string } } };
		expect(body.error.details.reason).toBe("staging_failed");
		expect(body.error.details.cause).toBe("unknown");
	});

	test("the scheduled function stops the server and then exits with the restore's dedicated restart-request code — the updater's path, with fakes", async () => {
		const { dataDir, dbPath } = await dataDirWithArchive();
		const order: string[] = [];
		// A holder, not a bare `let`: the assignment happens inside a callback,
		// which TS's control flow cannot see — a let it never sees written
		// narrows to `never`, and the guarded call below would be TS2349.
		const scheduled: { run: (() => Promise<void>) | null } = { run: null };
		const { actions } = fakeActions(dataDir, {
			readRunningMigrationJournal: readJournalFromFile(dbPath),
			stopServer: async () => {
				order.push("stop");
				return true;
			},
			exit: (code) => {
				order.push(`exit:${code}`);
			},
			scheduleShutdown: (run) => {
				scheduled.run = run;
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(res.status).toBe(200);
		if (scheduled.run === null) throw new Error("the exit was never scheduled");
		const lines: string[] = [];
		const originalLog = console.log;
		console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
		try {
			await scheduled.run();
		} finally {
			console.log = originalLog;
		}
		expect(order).toEqual(["stop", `exit:${RESTART_REQUESTED_EXIT_CODE}`]);
		expect(lines.join("\n")).toContain("[update-orchestrator]");
	});

	test("each app instance answers with its own random token, and the status's token opens the restore gate", async () => {
		const firstDir = await emptyDataDir();
		const secondDir = await emptyDataDir();
		const first = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(firstDir, { createToken: undefined }).actions });
		const second = await createRecoveryApp({ ...bootDeps, failure, actions: fakeActions(secondDir, { createToken: undefined }).actions });
		const tokenA = (await (await first.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json() as { recovery: { actionToken: string } }).recovery.actionToken;
		const tokenB = (await (await second.request(RECOVERY_STATUS_PATH, { headers: localHeaders() })).json() as { recovery: { actionToken: string } }).recovery.actionToken;
		expect(typeof tokenA).toBe("string");
		// 32 cryptographically random bytes, spelled as hex.
		expect(tokenA.length).toBe(64);
		expect(tokenA).not.toBe(tokenB);
		// The token the status handed out is the one the gate accepts: the
		// request gets past the token check into the staging's own refusal.
		const res = await second.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: tokenB, "Content-Type": "application/json" },
			body: JSON.stringify({ name: "absent-2026-12-01T00-00-00-000Z.vtbackup" }),
		});
		expect(res.status).toBe(404);
		expect((await res.json() as { error: { details: { reason: string } } }).error.details.reason).toBe("archive_not_found");
	});

	test("without actions the app is SU-11/A exactly: the status is read-only, the new routes fall through to the 503", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const status = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(status.status).toBe(200);
		expect(await status.json()).toEqual({ ok: false, recovery: { failure, appVersion: bootDeps.appVersion, bootStartedAt: bootDeps.bootStartedAt, refusedOverDamagedMarker: false, startAnyway: { available: false, evidence: null } } });
		const backups = await app.request(RECOVERY_BACKUPS_PATH, { headers: localHeaders() });
		expect(backups.status).toBe(503);
		const restore = await app.request(RECOVERY_RESTORE_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
		expect(restore.status).toBe(503);
		expect(await restore.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });
		// SU-11/B3: no actions — no retry route either; it falls through the same way.
		const retry = await app.request(RECOVERY_RETRY_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
		expect(retry.status).toBe(503);
		expect(await retry.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });
	});
});

// ─── SU-11/B3: the retry action and the copy button's facts ────────────────
//
// The recovery screen's retry button («try the start again») and the status
// payload that names the cause by its stable code plus the version and boot
// time a copied error description needs. Same discipline as the restore
// describe above: app.request with an injected peerAddress, a fake retry the
// test controls, and gates read in the order the route checks them.

describe("recovery endpoints — the retry action (SU-11/B3)", () => {
	// The existing `failure` fixture is retryable by construction: its failed
	// attempt never opened the store, so nothing was created or touched and
	// running the start again changes nothing but the outcome.
	const OPENED_FAILURE: StartupFailure = {
		stage: "boot",
		storageUpdate: "approved",
		storeOpened: true,
		// SU-12/A1: a failure AFTER the open — opened but not ready, no restore
		// of this start.
		storeReady: false,
		restoreAtThisStart: null,
		restorePointPath: "backups/pre-unification-restore-point.vtbackup",
		reason: "seed failed",
		errorName: "Error",
		cause: "unknown",
	};

	const retryInit = (): RequestInit => ({
		method: "POST",
		headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN },
	});

	test("a retryable failure answers 202 accepted and calls the retry exactly once; a never-resolving retry does not hold the answer", async () => {
		const dataDir = await emptyDataDir();
		let calls = 0;
		const { actions } = fakeActions(dataDir, {
			retry: () => {
				calls += 1;
				return new Promise<void>(() => {}); // never resolves — the answer must not wait on it
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RETRY_PATH, retryInit());
		expect(res.status).toBe(202);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ accepted: true });
		expect(calls).toBe(1);
	});

	test("a retry whose request carries a body is answered the same way — the body is not read", async () => {
		const dataDir = await emptyDataDir();
		let calls = 0;
		const { actions } = fakeActions(dataDir, {
			retry: () => {
				calls += 1;
				return new Promise<void>(() => {});
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RETRY_PATH, {
			...retryInit(),
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ unexpected: true }),
		});
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ accepted: true });
		expect(calls).toBe(1);
	});

	test("a failure that already opened the store answers the named 409 and never calls the retry", async () => {
		const dataDir = await emptyDataDir();
		let calls = 0;
		const { actions } = fakeActions(dataDir, {
			retry: () => {
				calls += 1;
				return Promise.resolve();
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure: OPENED_FAILURE, actions });
		const res = await app.request(RECOVERY_RETRY_PATH, retryInit());
		expect(res.status).toBe(409);
		const body = await res.json() as { error: { kind: string; details: { reason: string } } };
		expect(body.error.kind).toBe("Conflict");
		expect(body.error.details.reason).toBe("retry_not_safe");
		expect(calls).toBe(0);
	});

	// SU-12/A1: the boot-failure shape parses with the contract schema too —
	// opened but not ready, no restore of this start.
	test("the real status answer's failure parses with recoveryStartupFailureSchema — the boot shape", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure: OPENED_FAILURE, actions });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		const body = await res.json() as { recovery: { failure: unknown } };
		const parsed = recoveryStartupFailureSchema.safeParse(body.recovery.failure);
		expect(parsed.success).toBe(true);
		expect(parsed.success && parsed.data.stage).toBe("boot");
		expect(parsed.success && parsed.data.storeOpened).toBe(true);
		expect(parsed.success && parsed.data.storeReady).toBe(false);
	});

	test("a non-local retry is a 403 and never calls the retry", async () => {
		const dataDir = await emptyDataDir();
		let calls = 0;
		const { actions } = fakeActions(dataDir, {
			retry: () => {
				calls += 1;
				return Promise.resolve();
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RETRY_PATH, { method: "POST", headers: { ...remoteHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN } });
		expect(res.status).toBe(403);
		expect((await res.json() as { error: { kind: string } }).error.kind).toBe("Forbidden");
		expect(calls).toBe(0);
	});

	test("a retry without a token or with a wrong token is a 403 and never calls the retry", async () => {
		const dataDir = await emptyDataDir();
		let calls = 0;
		const { actions } = fakeActions(dataDir, {
			retry: () => {
				calls += 1;
				return Promise.resolve();
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		for (const token of [undefined, "wrong-token"]) {
			const headers: Record<string, string> = { ...localHeaders() };
			if (token !== undefined) headers[RECOVERY_TOKEN_HEADER] = token;
			const res = await app.request(RECOVERY_RETRY_PATH, { method: "POST", headers });
			expect(res.status, token ?? "missing token").toBe(403);
		}
		expect(calls).toBe(0);
	});

	test("a retry already in flight answers the named 409; the held retry is running exactly once", async () => {
		const dataDir = await emptyDataDir();
		let calls = 0;
		let releaseFirst: () => void = () => {};
		const firstGate = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const { actions } = fakeActions(dataDir, {
			retry: () => {
				calls += 1;
				return calls === 1 ? firstGate : Promise.resolve();
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const first = await app.request(RECOVERY_RETRY_PATH, retryInit());
		expect(first.status).toBe(202);
		const second = await app.request(RECOVERY_RETRY_PATH, retryInit());
		expect(second.status).toBe(409);
		const body = await second.json() as { error: { kind: string; details: { reason: string } } };
		expect(body.error.kind).toBe("Conflict");
		expect(body.error.details.reason).toBe("retry_in_progress");
		expect(calls).toBe(1);
		releaseFirst();
	});

	test("a retry whose promise rejects is logged through the actions' log, never left unhandled", async () => {
		const dataDir = await emptyDataDir();
		const injected = new Error("retry crashed");
		const logged: Array<{ message: string; error: unknown }> = [];
		let loggedOnce: () => void = () => {};
		const logSignal = new Promise<void>((resolve) => {
			loggedOnce = resolve;
		});
		let calls = 0;
		let secondCallStarted: () => void = () => {};
		const secondCallSignal = new Promise<void>((resolve) => {
			secondCallStarted = resolve;
		});
		const { actions } = fakeActions(dataDir, {
			retry: () => {
				calls += 1;
				if (calls === 2) secondCallStarted();
				return calls === 1 ? Promise.reject(injected) : Promise.resolve();
			},
			log: (message, error) => {
				logged.push({ message, error });
				loggedOnce();
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RETRY_PATH, retryInit());
		expect(res.status).toBe(202);
		// Deterministic: the route's catch ran, the failure went to the log.
		await logSignal;
		expect(logged.length).toBe(1);
		expect(logged[0].message).toContain("retried start failed");
		expect(logged[0].error).toBe(injected);
		// The in-flight flag cleared with the settled retry: the route accepts
		// again and the second retry actually runs (bounded drain — the flag
		// clears on the microtask queue this loop keeps yielding to).
		let again = await app.request(RECOVERY_RETRY_PATH, retryInit());
		for (let spins = 0; again.status !== 202 && spins < 100; spins += 1) {
			again = await app.request(RECOVERY_RETRY_PATH, retryInit());
		}
		expect(again.status).toBe(202);
		await secondCallSignal;
		expect(calls).toBe(2);
	});

	test("the status carries the cause and the copy button's version and boot time", async () => {
		const dataDir = await emptyDataDir();
		const classifiedFailure: StartupFailure = {
			...failure,
			reason: "EPERM: operation not permitted, rename 'data' -> 'data.new'",
			cause: "access_denied",
		};
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure: classifiedFailure, actions });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		const body = await res.json() as { recovery: { failure: StartupFailure; appVersion: string | null; bootStartedAt: string } };
		expect(body.recovery.failure.cause).toBe("access_denied");
		expect(body.recovery.appVersion).toBe(bootDeps.appVersion);
		expect(body.recovery.bootStartedAt).toBe(bootDeps.bootStartedAt);
	});

	test("a DomainError of the Unauthorized kind answers 403 with its own body — the recovery routes never answer 401", async () => {
		// The web's single fetch seam reads a 401 from our API as a dead mobile
		// token and raises the "session revoked" screen — so the mapping itself
		// is pinned through a probe app registered with the SAME function the
		// recovery app's onError hands every route to (no recovery route can
		// throw an unauthorized error today; if one ever does, this holds).
		const probe = new Hono();
		probe.onError(recoveryErrorResponse);
		probe.get("/boom", () => {
			throw unauthorized("token semantics do not apply in recovery mode");
		});
		const res = await probe.request("/boom");
		expect(res.status).toBe(403);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = await res.json() as { error: { kind: string; message: string } };
		expect(body.error.kind).toBe("Unauthorized");
		expect(body.error.message).toBe("token semantics do not apply in recovery mode");
	});
});

// ─── SU-12/A2: the guard's answers and the exit window ─────────────────────
//
// Item 1: between a completed staging and the exit NOTHING is accepted — one
// flag set synchronously with the scheduling; while it is set, restore and
// retry both answer the named 409 `exit_scheduled`, always BEHIND the
// local+token gate (a non-local peer still receives the plain 403, whose body
// carries no reason and no details). Item 2: a LOCAL peer whose token is
// missing or wrong is told so by a code (`token_mismatch`); the non-local
// 403 stays without `details`. Item 5: the retry's in-flight flag survives an
// action that throws synchronously — the route still answers 202 and admits
// the next retry.

describe("recovery guard and exit window (SU-12/A2)", () => {
	const restoreInit = (): RequestInit => ({
		method: "POST",
		headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
		body: JSON.stringify({ name: ARCHIVE_NAME }),
	});
	const retryInit = (): RequestInit => ({
		method: "POST",
		headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN },
	});

	/** The fake actions with the staging's journal reads counted: the route's
	 *  staging is the only caller of that seam, so an unchanged count after a
	 *  refused request proves the staging never ran again. The reader answers
	 *  the REAL file journal — the staging must complete for the window to
	 *  exist. */
	function countingActions(dataDir: string, dbPath: string): {
		actions: RecoveryActions;
		scheduled: Array<() => Promise<void>>;
		journalReads: () => number;
	} {
		const base = fakeActions(dataDir, { readRunningMigrationJournal: readJournalFromFile(dbPath) });
		let reads = 0;
		const baseRead = base.actions.readRunningMigrationJournal;
		const actions: RecoveryActions = {
			...base.actions,
			readRunningMigrationJournal: async () => {
				reads += 1;
				return await baseRead();
			},
		};
		return { actions, scheduled: base.scheduled, journalReads: () => reads };
	}

	test("Item 1: a second restore after one completed staging answers the named 409 exit_scheduled, and the staging ran exactly once", async () => {
		const { dataDir, dbPath } = await dataDirWithArchive();
		const { actions, scheduled, journalReads } = countingActions(dataDir, dbPath);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const first = await app.request(RECOVERY_RESTORE_PATH, restoreInit());
		expect(first.status).toBe(200);
		expect(scheduled.length).toBe(1);
		const readsAfterFirst = journalReads();
		expect(readsAfterFirst).toBeGreaterThan(0);
		const second = await app.request(RECOVERY_RESTORE_PATH, restoreInit());
		expect(second.status).toBe(409);
		const body = await second.json() as { error: { kind: string; details: { reason: string } } };
		expect(body.error.kind).toBe("Conflict");
		expect(body.error.details.reason).toBe("exit_scheduled");
		// The refused request never reached the staging again, and the exit
		// stayed scheduled exactly once.
		expect(journalReads()).toBe(readsAfterFirst);
		expect(scheduled.length).toBe(1);
	});

	test("Item 1: a retry in the exit window answers the named 409 exit_scheduled, and the retry action never ran", async () => {
		const { dataDir, dbPath } = await dataDirWithArchive();
		let retryCalls = 0;
		const { actions, scheduled } = fakeActions(dataDir, {
			readRunningMigrationJournal: readJournalFromFile(dbPath),
			retry: async () => {
				retryCalls += 1;
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const first = await app.request(RECOVERY_RESTORE_PATH, restoreInit());
		expect(first.status).toBe(200);
		const retry = await app.request(RECOVERY_RETRY_PATH, retryInit());
		expect(retry.status).toBe(409);
		const body = await retry.json() as { error: { kind: string; details: { reason: string } } };
		expect(body.error.kind).toBe("Conflict");
		expect(body.error.details.reason).toBe("exit_scheduled");
		expect(retryCalls).toBe(0);
		expect(scheduled.length).toBe(1);
	});

	test("Item 1: in the exit window a non-local peer still receives the plain 403 whose body carries no details", async () => {
		const { dataDir, dbPath } = await dataDirWithArchive();
		const { actions } = fakeActions(dataDir, { readRunningMigrationJournal: readJournalFromFile(dbPath) });
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const first = await app.request(RECOVERY_RESTORE_PATH, restoreInit());
		expect(first.status).toBe(200);
		const foreign = await app.request(RECOVERY_RESTORE_PATH, {
			...restoreInit(),
			headers: { ...remoteHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
		});
		expect(foreign.status).toBe(403);
		const body = await foreign.json() as { error: { kind: string; message: string; details?: unknown } };
		expect(body.error.kind).toBe("Forbidden");
		expect("details" in body.error).toBe(false);
	});

	test("Item 2: a local peer with a wrong token is told so by the code — 403, details.reason token_mismatch, message unchanged", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: "wrong-token", "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(res.status).toBe(403);
		const body = await res.json() as { error: { kind: string; message: string; details: { reason: string } } };
		expect(body.error.kind).toBe("Forbidden");
		expect(body.error.message).toBe("This recovery action requires the recovery token from the status endpoint.");
		expect(body.error.details.reason).toBe("token_mismatch");
	});

	test("Item 2: a local peer with NO token header gets the same token_mismatch 403", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RETRY_PATH, {
			method: "POST",
			headers: { ...localHeaders() },
		});
		expect(res.status).toBe(403);
		const body = await res.json() as { error: { kind: string; details: { reason: string } } };
		expect(body.error.kind).toBe("Forbidden");
		expect(body.error.details.reason).toBe("token_mismatch");
	});

	test("Item 2: a non-local peer with any token still gets a 403 whose body has no details", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...remoteHeaders(), [RECOVERY_TOKEN_HEADER]: "whatever-token", "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(res.status).toBe(403);
		const body = await res.json() as { error: { kind: string; details?: unknown } };
		expect(body.error.kind).toBe("Forbidden");
		expect("details" in body.error).toBe(false);
	});

	test("Item 10: a Cancelled DomainError answers 499 through the recovery mapping, and the mapping's OWN type names it", async () => {
		// The mapping's return type is DERIVED from the status table, never a
		// hand-kept list — a hand-kept cast in recoveryErrorResponse omitted
		// exactly this status (the Cancelled kind's 499).
		const allStatuses: readonly DomainErrorStatus[] = [400, 401, 404, 409, 422, 499, 500, 502];
		expect(allStatuses).toHaveLength(8);
		expect(allStatuses).toContain(499);
		const probe = new Hono();
		probe.onError(recoveryErrorResponse);
		probe.get("/cancelled", () => {
			throw cancelled("probe: cancelled");
		});
		const res = await probe.request("/cancelled");
		expect(res.status).toBe(499);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = await res.json() as { error: { kind: string } };
		expect(body.error.kind).toBe("Cancelled");
	});

	test("Item 5: a retry action that throws synchronously still answers 202, reaches the actions' log, and admits the next retry", async () => {
		const dataDir = await emptyDataDir();
		const injected = new Error("the retry action threw synchronously");
		const logged: Array<{ message: string; error: unknown }> = [];
		let signalLogged: () => void = () => {};
		const logSignal = new Promise<void>((resolve) => {
			signalLogged = resolve;
		});
		let calls = 0;
		const { actions } = fakeActions(dataDir, {
			retry: () => {
				calls += 1;
				if (calls === 1) throw injected; // a synchronous throw, not a rejection
				return Promise.resolve();
			},
			log: (message, error) => {
				logged.push({ message, error });
				signalLogged();
			},
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const first = await app.request(RECOVERY_RETRY_PATH, retryInit());
		expect(first.status).toBe(202);
		// Deterministic: the failure reached the actions' log, as a rejected
		// promise's would.
		await logSignal;
		expect(logged.length).toBe(1);
		expect(logged[0].message).toContain("retried start failed");
		expect(logged[0].error).toBe(injected);
		// The in-flight flag did not stick: the NEXT retry is admitted, not
		// refused as already running.
		const second = await app.request(RECOVERY_RETRY_PATH, retryInit());
		expect(second.status).toBe(202);
		expect(calls).toBe(2);
	});
});

// ── OF-13: the recovery app's progress route ─────────────────────────────────
//
// `GET /api/recovery/restore/progress` — the same record the healthy
// server's backup route answers, read through the ONE snapshot. The restore
// dialog polls it while its staging POST is in flight, so the waiting user
// sees the step the recovery preparation is at instead of one static
// sentence. Pinned: the read-only app's inactive answer, the local gate,
// the validating facts during a parked staging, and the staged fact inside
// the exit window (the injected scheduleShutdown captures it — no exit).

const INACTIVE_PROGRESS = {
	active: false,
	staged: false,
	operation: null,
	mode: null,
	phase: null,
	elapsedMs: null,
	steps: [],
};

describe("the recovery app's progress route (OF-13)", () => {
	test("the read-only app answers inactive — no staging can run on it", async () => {
		const app = await createRecoveryApp({ ...bootDeps, failure });
		const res = await app.request(RECOVERY_RESTORE_PROGRESS_PATH);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual(INACTIVE_PROGRESS);
	});

	test("a non-local peer gets the same 403 the sibling reads answer", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PROGRESS_PATH, { headers: remoteHeaders() });
		expect(res.status).toBe(403);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = await res.json() as { error: { kind: string } };
		expect(body.error.kind).toBe("Forbidden");
	});

	test("the validating facts ride the route while a staging is parked; the completed staging answers staged", async () => {
		const { dataDir, dbPath } = await dataDirWithArchive();
		// Parked at the journal reader (the SU-12/A2 describe's seam — the
		// schema comparison reads it during the DB inspection): the staging
		// is inside its incoming validation, at the database step — the
		// validating facts are the route's answer to a concurrent poll (the
		// dialog's poll).
		let readerEntered: (() => void) | null = null;
		let releaseReader: () => void = () => {};
		const readerGate = new Promise<void>((resolve) => {
			releaseReader = resolve;
		});
		const entered = new Promise<void>((resolve) => {
			readerEntered = resolve;
		});
		const { actions, scheduled } = fakeActions(dataDir, {
			readRunningMigrationJournal: async () => {
				readerEntered?.();
				await readerGate;
				// The REAL journal after the gate — the successful staging's
				// own reader (a fake stamp would refuse the real archive's
				// schema as newer).
				return await readJournalFromFile(dbPath)();
			},
			readApplicationMigrationJournal: readJournalFromFile(dbPath),
		});
		const app = await createRecoveryApp({ ...bootDeps, failure, actions });
		const held = app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), [RECOVERY_TOKEN_HEADER]: TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		// The staging is IN its validation (the reader parked inside it) —
		// the bounded entry wait is the SU-12/A2 describe's own idiom; a
		// poll fired before it would read an empty record.
		await entered;
		const progressRes = await app.request(RECOVERY_RESTORE_PROGRESS_PATH, { headers: localHeaders() });
		expect(progressRes.status).toBe(200);
		// The recovery staging's declared list — the validation's three steps,
		// then the marker alone (no restore point and no retention).
		expect(await progressRes.json()).toEqual({
			active: true,
			staged: false,
			operation: "recovery",
			mode: "replace",
			phase: "validating",
			elapsedMs: expect.any(Number),
			steps: [
				{ step: "extract", state: "done", repeated: false, share: null },
				{ step: "checks", state: "done", repeated: false, share: null },
				{ step: "database", state: "running", repeated: false, share: null },
				{ step: "marker", state: "waiting", repeated: false, share: null },
			],
		});

		// Released, the staging completes: inside the captured exit window
		// the route answers the STAGED fact — the dialog's own POST answers
		// by then, but a page that did not confirm learns it this way.
		releaseReader();
		const heldResponse = await held;
		expect(heldResponse.status).toBe(200);
		expect(scheduled.length).toBe(1);
		const stagedRes = await app.request(RECOVERY_RESTORE_PROGRESS_PATH, { headers: localHeaders() });
		expect(await stagedRes.json()).toEqual({ ...INACTIVE_PROGRESS, staged: true });
	});
});
