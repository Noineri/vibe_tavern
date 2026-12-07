import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

import { createDb } from "@vibe-tavern/db";

import { createRecoveryApp, RECOVERY_BACKUPS_PATH, RECOVERY_RESTORE_PATH, RECOVERY_STATUS_PATH, type RecoveryActions } from "../src/server/recovery-app.js";
import { createConfiguredOriginGuardMiddleware } from "../src/server/request-origin-guard.js";
import type { StartupFailure } from "../src/server/startup-failure.js";
import { readJournalFromFile } from "../src/server/migration-journal-file.js";
import { pendingRestoreResultPath } from "../src/server/pending-restore.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/restore-service.js";
import { createVtBackup } from "../src/domain/backup/backup-service.js";
import { writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";

// SU-11/A: the recovery app — what a refused or failed start serves instead
// of a dead end. The same bundle plus ONE read-only endpoint that says what
// happened; /health answers 503 so no poller is told the app is usable.
// Request-level through app.request, like the other app-shape suites.

const failure: StartupFailure = {
	stage: "restore-point",
	storageUpdate: "refused",
	storeOpened: false,
	restorePointPath: null,
	reason: "the restore point could not be written or validated",
	errorName: "StartupRefusedError",
};

const temporaryDirectories: string[] = [];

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

describe("recovery app (SU-11/A)", () => {
	test("/health answers 503 with the recovery shape, no-store, and NO Retry-After", async () => {
		const app = await createRecoveryApp({ failure });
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
		const app = await createRecoveryApp({ failure });
		const res = await app.request(RECOVERY_STATUS_PATH);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ ok: false, recovery: { failure } });
	});

	test("every other API request, any method, answers the not-ready 503", async () => {
		const app = await createRecoveryApp({ failure });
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
		const app = await createRecoveryApp({ failure, staticDir });
		for (const path of ["/", "/chats/chat_1"]) {
			const res = await app.request(path);
			expect(res.status, path).toBe(200);
			expect(await res.text()).toContain("<main>recovery app</main>");
		}
	});

	test("a missing asset is a 404, never the SPA document", async () => {
		const staticDir = await scratchStaticDir();
		const app = await createRecoveryApp({ failure, staticDir });
		const res = await app.request("/assets/missing.js");
		expect(res.status).toBe(404);
		expect(await res.text()).toBe("Asset not found: /assets/missing.js");
	});

	test("the embedded-only variant serves /index.html from the map", async () => {
		const app = await createRecoveryApp({
			failure,
			embeddedWebFiles: embeddedMap({ "/index.html": "<main>embedded</main>" }),
		});
		const res = await app.request("/index.html");
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("<main>embedded</main>");
	});

	test("the API-only variant answers / with the JSON 404", async () => {
		const app = await createRecoveryApp({ failure });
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
		const app = await createRecoveryApp({ failure, staticDir });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: { Origin: "http://foreign.example" } });
		expect(res.status).toBe(reference.status);
		expect(await res.json()).toEqual(referenceBody);
	});

	test("the catch-all answers unknown non-API paths with the route-not-found JSON", async () => {
		const app = await createRecoveryApp({ failure });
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
	const TOKEN = "b2-recovery-test-token";
	const LOCAL_PEER = "127.0.0.1";
	const REMOTE_PEER = "203.0.113.9";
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
			readRunningMigrationJournal: async () => ({ lastCreatedAt: 1_000, appliedMigrationCount: 42 }),
			stopServer: () => true,
			exit: () => {},
			log: () => {},
			peerAddress: (request) => request.headers.get("x-test-peer") ?? REMOTE_PEER,
			createToken: () => TOKEN,
			scheduleShutdown: (run) => {
				scheduled.push(run);
			},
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
	 *  built with the restore suites' own create pipeline and writer. */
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

	test("a local status answers the failure, the action token, and lastRestore null without a result file", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ failure, actions });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ ok: false, recovery: { failure, actionToken: TOKEN, lastRestore: null } });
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
		const app = await createRecoveryApp({ failure, actions });
		const res = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		const body = await res.json() as { recovery: { lastRestore: object } };
		expect(body.recovery.lastRestore).toEqual(recorded);
	});

	test("a non-local status is a 403 Forbidden whose body carries no token — never a 401", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ failure, actions });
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
		const app = await createRecoveryApp({ failure, actions });
		const res = await app.request(RECOVERY_BACKUPS_PATH, { headers: localHeaders() });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({
			backups: [{ name: ARCHIVE_NAME, size: "archive-bytes".length, modifiedAt: expect.any(String), kind: "auto-backup" }],
		});
	});

	test("the backups list is local-only", async () => {
		const dataDir = await emptyDataDir();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ failure, actions });
		const res = await app.request(RECOVERY_BACKUPS_PATH, { headers: remoteHeaders() });
		expect(res.status).toBe(403);
		expect((await res.json() as { error: { kind: string } }).error.kind).toBe("Forbidden");
	});

	test("a non-local restore is refused before the staging is ever called", async () => {
		const { dataDir } = await dataDirWithArchive();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...remoteHeaders(), "X-VT-Recovery-Token": TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(res.status).toBe(403);
		// The staging never ran: backups/ holds exactly the archive it started with.
		expect(await readdir(join(dataDir, "backups"))).toEqual([ARCHIVE_NAME]);
	});

	test("a restore without a token or with a wrong token is refused", async () => {
		const { dataDir } = await dataDirWithArchive();
		const { actions } = fakeActions(dataDir);
		const app = await createRecoveryApp({ failure, actions });
		for (const token of [undefined, "wrong-token"]) {
			const headers: Record<string, string> = { ...localHeaders(), "Content-Type": "application/json" };
			if (token !== undefined) headers["X-VT-Recovery-Token"] = token;
			const res = await app.request(RECOVERY_RESTORE_PATH, { method: "POST", headers, body: JSON.stringify({ name: ARCHIVE_NAME }) });
			expect(res.status, token ?? "missing token").toBe(403);
		}
		expect(await readdir(join(dataDir, "backups"))).toEqual([ARCHIVE_NAME]);
	});

	test("a malformed restore body is the named 400", async () => {
		const dataDir = await emptyDataDir();
		const { actions, scheduled } = fakeActions(dataDir);
		const app = await createRecoveryApp({ failure, actions });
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
				headers: { ...localHeaders(), "X-VT-Recovery-Token": TOKEN, "Content-Type": "application/json" },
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
		const app = await createRecoveryApp({ failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), "X-VT-Recovery-Token": TOKEN, "Content-Type": "application/json" },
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
		});
		const app = await createRecoveryApp({ failure, actions });
		const init = {
			method: "POST",
			headers: { ...localHeaders(), "X-VT-Recovery-Token": TOKEN, "Content-Type": "application/json" },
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
		const app = await createRecoveryApp({ failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), "X-VT-Recovery-Token": TOKEN, "Content-Type": "application/json" },
			body: JSON.stringify({ name: ARCHIVE_NAME }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await res.json()).toEqual({ restartRequired: true, name: ARCHIVE_NAME, kind: "full", createdAt: expect.any(String) });
		expect(scheduled.length).toBe(1);
		const marker = JSON.parse(await readFile(pendingRestoreMarkerPath(dataDir), "utf8")) as { origin?: string };
		expect(marker.origin).toBe("recovery");
	});

	test("the scheduled function stops the server and then exits 0 — the updater's path, with fakes", async () => {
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
		const app = await createRecoveryApp({ failure, actions });
		const res = await app.request(RECOVERY_RESTORE_PATH, {
			method: "POST",
			headers: { ...localHeaders(), "X-VT-Recovery-Token": TOKEN, "Content-Type": "application/json" },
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
		expect(order).toEqual(["stop", "exit:0"]);
		expect(lines.join("\n")).toContain("[update-orchestrator]");
	});

	test("each app instance answers with its own random token, and the status's token opens the restore gate", async () => {
		const firstDir = await emptyDataDir();
		const secondDir = await emptyDataDir();
		const first = await createRecoveryApp({ failure, actions: fakeActions(firstDir, { createToken: undefined }).actions });
		const second = await createRecoveryApp({ failure, actions: fakeActions(secondDir, { createToken: undefined }).actions });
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
			headers: { ...localHeaders(), "X-VT-Recovery-Token": tokenB, "Content-Type": "application/json" },
			body: JSON.stringify({ name: "absent-2026-12-01T00-00-00-000Z.vtbackup" }),
		});
		expect(res.status).toBe(404);
		expect((await res.json() as { error: { details: { reason: string } } }).error.details.reason).toBe("archive_not_found");
	});

	test("without actions the app is SU-11/A exactly: the status is read-only, the new routes fall through to the 503", async () => {
		const app = await createRecoveryApp({ failure });
		const status = await app.request(RECOVERY_STATUS_PATH, { headers: localHeaders() });
		expect(status.status).toBe(200);
		expect(await status.json()).toEqual({ ok: false, recovery: { failure } });
		const backups = await app.request(RECOVERY_BACKUPS_PATH, { headers: localHeaders() });
		expect(backups.status).toBe(503);
		const restore = await app.request(RECOVERY_RESTORE_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
		expect(restore.status).toBe(503);
		expect(await restore.json()).toEqual({ ok: false, service: "vibe-tavern-api", error: "Server is still starting up" });
	});
});
