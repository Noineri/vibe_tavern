/**
 * RV-17a_access_regression — the ACCESS table over every backup route and
 * every storage route of this wave (DATA_BACKUP_RESTORE_PLAN wave 9, item
 * 17, row RV-17a): each of the twelve backup routes and the three storage
 * routes answers the app on its own device AND an authorized remote device
 * through the REAL access middleware chain (the ONE remote-address
 * middleware feeding `remoteIp`, then `createMobileAuthMiddleware` — the
 * chain the app factory mounts), and an unauthorized remote device gets
 * exactly the middleware's 401 — no refusal beyond the token policy.
 *
 * The owner's remote-boundary decision of 2026-12-12 (RV-0): Vibe Tavern is
 * a single-user product, so every backup operation — export, upload, a
 * restore from an upload or from the archives list, deleting an archive,
 * the trace cleanup — is available from any device the owner authorized.
 * This file pins that per route at the wire: one row per route, each row
 * once per session kind.
 *
 * The three session kinds, all through the ONE middleware-mounted app:
 *   - `local` — the app on its own device: a loopback peer address
 *     (127.0.0.1), no token — the middleware's trusted-client path;
 *   - `authorizedRemote` — a phone the owner authorized: a TEST-NET-2 peer
 *     (never loopback, never an RFC 1918 trusted subnet) holding the valid
 *     Bearer token;
 *   - `unauthorizedRemote` — the same remote peer with no token: the
 *     middleware's own 401 envelope, before any route handler runs.
 *
 * The construction is the backup-archives-api.test.ts one (real stores, the
 * real BackupAdapter and StorageAdapter, the shared DomainError → JSON
 * mapping, `app.request(...)`) plus the real auth middleware in front of
 * BOTH route families — so a regression here (a direct-local gate back on a
 * route, a route that skips the middleware, a refusal beyond the policy)
 * fails this file's named row instead of a phone.
 *
 * Characterized first (the temporary zz-rv17a probe, removed after capture):
 * the two authorized sessions' answers are identical on every route except
 * the DESIGNED `directLocal` wire fact (RV-0) that rides the validate
 * preview and the archives list — true for the app on its own device, false
 * for a remote device. That flip is pinned here explicitly, everything else
 * pinned equal.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, readdir, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { StorageAdapter } from "../src/api/adapters/storage-adapter.js";
import { createBackupRoutes, RESTORE_EXIT_GRACE_MS, type RestoreExitDeps } from "../src/api/routes/backup.js";
import { RESTART_REQUESTED_EXIT_CODE } from "../src/domain/update/update-orchestrator.js";
import { createStorageRoutes } from "../src/api/routes/storage.js";
import { createRemoteAddressMiddleware } from "../src/server/remote-address.js";
import { createMobileAuthMiddleware } from "../src/domain/mobile-access/mobile-auth.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/pending-restore-marker-live.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** TEST-NET-2 — never loopback, never an RFC 1918 trusted subnet, so the
 *  session is remote under every configuration of the trusted-client rule. */
const REMOTE_IP = "192.0.2.111";
/** The loopback peer the app on its own device presents. */
const LOCAL_IP = "127.0.0.1";
const TOKEN = "rv17a-access-token";

interface ErrorEnvelope {
	error: { kind: string; message: string; resource?: string; details?: Record<string, unknown> };
}

interface WireArchive {
	name: string;
	size: number;
	modifiedAt: string;
	archivedAt: string;
	kind: "auto-backup" | "pre-restore" | "other";
}

interface WirePriorInstall {
	name: string;
	replacedAt: string;
	bytes: number;
	removable: boolean;
	blockedReason: string | null;
}

/** The three session kinds of the access table. */
type SessionKind = "local" | "authorizedRemote" | "unauthorizedRemote";
const AUTHORIZED_KINDS = ["local", "authorizedRemote"] as const;

let dataRoot = "";
let dataDir = "";
let backupsDir = "";
let stores: StoreContainer;
/** Mutable per request: the peer address the ONE remote-address middleware reports. */
let peerAddress: () => string = () => "unknown";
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

/** Wait for the route's exit grace to elapse on a bounded terminal-state
 *  poll (never a bare sleep). Takes the TARGET exit count — the counters
 *  accumulate across this file's stagings, so a bare `length > 0` poll would
 *  return on a PREVIOUS row's recorded exit. */
async function waitForExit(expectedCount: number): Promise<void> {
	for (let turn = 0; turn < 200; turn++) {
		if (exits.length >= expectedCount) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("the route never recorded an exit after a completed staging");
}

/**
 * The INVERSE observation: watch the WHOLE exit grace window (plus a margin)
 * and assert that no stop and no exit lands in it — an unauthorized remote
 * request must never schedule the updater-path exit (the middleware refused
 * it before any route handler ran).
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
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-storage-access-"));
	dataDir = join(dataRoot, "data");
	backupsDir = join(dataDir, "backups");
	await mkdir(dataDir, { recursive: true });
	stores = await createStoreContainer(join(dataDir, "vibe-tavern.db"), dataDir);
	await stores.providers.create({
		name: "Access Table Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: "sk-vt-access-table-KEY",
	});

	const backupAdapter = new BackupAdapter({ stores, dataDir });
	const storageAdapter = new StorageAdapter({ stores, dataDir });
	const sharedOnError = (error: Error, c: { json: (data: unknown, status?: unknown) => Response }): Response => {
		// The shared DomainError → JSON mapping, exactly as production.
		if (isDomainError(error)) {
			return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
		}
		return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
	};
	// The ONE app for all three session kinds: the real access middleware
	// chain (remote address, then mobile auth) in front of BOTH route
	// families — the local session proves the middleware's trusted-client
	// path, not a middleware-less bypass.
	app = new Hono()
		.use(createRemoteAddressMiddleware((_request, _server) => peerAddress()))
		.use("*", createMobileAuthMiddleware({ token: () => TOKEN, enforceWhenTokenMissing: true }))
		.onError(sharedOnError)
		.route("/", createBackupRoutes(backupAdapter, fakeExit))
		.route("/", createStorageRoutes(storageAdapter));
});

// The restore hold (RV-6) and the pending-restore marker are process/fixture
// state left by this file's restore stagings: every row starts clean and the
// file ends clean — without it a later row (or a later file in the shared
// api-suite process) meets a hold still `staged` or a marker still live.
beforeEach(async () => {
	__resetRestoreHoldForTests();
	await rm(pendingRestoreMarkerPath(dataDir), { force: true });
});
afterEach(async () => {
	__resetRestoreHoldForTests();
	await rm(pendingRestoreMarkerPath(dataDir), { force: true });
});
afterAll(async () => {
	__resetRestoreHoldForTests();
	// No manual rm here: the template-backed store connection holds the file
	// open on Windows (EBUSY), and the test:file wrapper's private TEMP root is
	// swept on exit; the preload's closeAllDbs sweep owns `vt-`-prefixed roots.
});

/** One request as one session kind, through the ONE middleware-mounted app. */
async function requestAs(kind: SessionKind, path: string, init?: RequestInit): Promise<Response> {
	peerAddress = kind === "local" ? () => LOCAL_IP : () => REMOTE_IP;
	const headers =
		kind === "authorizedRemote"
			? { ...init?.headers, Authorization: `Bearer ${TOKEN}` }
			: init?.headers;
	return await app.request(path, { ...init, headers });
}

/** The unauthorized remote refusal — the middleware's OWN envelope, named:
 *  401 Unauthorized "Invalid or missing token", and NO Cache-Control of any
 *  route answer (every route answer below carries `no-store`; the refusal
 *  came before any route handler ran). */
async function expectUnauthorizedRemoteRefusal(res: Response): Promise<void> {
	expect(res.status).toBe(401);
	expect(res.headers.get("Cache-Control")).toBeNull();
	const body = (await res.json()) as ErrorEnvelope;
	expect(body.error.kind).toBe("Unauthorized");
	expect(body.error.message).toBe("Invalid or missing token");
}

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

async function fileExists(path: string): Promise<boolean> {
	return await stat(path).then(() => true, () => false);
}

// ── Fixture preparation (through the plain route calls of the LOCAL
//    session; the rows' asserted requests are the per-session-kind ones) ──

/** The bytes of one freshly created backup (POST /api/backup, keys on). */
async function createBackupBytes(): Promise<Uint8Array> {
	const res = await requestAs("local", "/api/backup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ secretsIncluded: true, tracesIncluded: true }),
	});
	expect(res.status).toBe(200);
	return new Uint8Array(await res.arrayBuffer());
}

/** Start one upload through the start route; returns the server-issued id. */
async function startUpload(): Promise<string> {
	const startRes = await requestAs("local", "/api/backup/upload", { method: "POST" });
	expect(startRes.status).toBe(200);
	const { uploadId } = (await startRes.json()) as { uploadId: string };
	expect(uploadId).toMatch(UUID_PATTERN);
	return uploadId;
}

/** Start → chunk through the routes — one upload holding the given bytes at
 *  offset 0, not yet completed. */
async function startAndChunk(bytes: Uint8Array): Promise<string> {
	const uploadId = await startUpload();
	const chunkRes = await requestAs("local", `/api/backup/upload/${uploadId}/chunk?index=0&offset=0`, {
		method: "POST",
		body: bytes,
	});
	expect(chunkRes.status).toBe(200);
	return uploadId;
}

/** Start → chunk → complete through the routes — one staged upload of the
 *  given bytes (the production upload path). Returns the server-issued id. */
async function stageUpload(bytes: Uint8Array): Promise<string> {
	const uploadId = await startAndChunk(bytes);
	const completeRes = await requestAs("local", `/api/backup/upload/${uploadId}/complete`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ size: bytes.byteLength, sha256: sha256Hex(bytes) }),
	});
	expect(completeRes.status).toBe(200);
	return uploadId;
}

/** Seed one REAL archive file directly in `backups/` — bytes the landed
 *  create pipeline made, never a test fork of the writer. */
async function seedArchive(name: string): Promise<Uint8Array> {
	const bytes = await createBackupBytes();
	await writeFile(join(backupsDir, name), bytes);
	return bytes;
}

/** Seed one prior-install folder (`replaced-<timestamp>` — the domain
 *  module's name pattern) with one file of the given content length. */
async function seedPriorInstall(name: string, content: string): Promise<void> {
	await mkdir(join(backupsDir, name), { recursive: true });
	await writeFile(join(backupsDir, name, "vibe-tavern.db"), content, "utf-8");
}

// ── The access table — one describe per route, one row per session kind ──

describe("POST /api/backup (BR-3)", () => {
	it("answers the app on its own device and an authorized remote device, and refuses an unauthorized remote one", async () => {
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/backup", { method: "POST" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			expect(res.headers.get("Content-Type"), kind).toBe("application/zip");
			const disposition = res.headers.get("Content-Disposition");
			expect(disposition?.startsWith("attachment"), kind).toBe(true);
			expect(disposition?.includes(".vtbackup"), kind).toBe(true);
			expect((await res.arrayBuffer()).byteLength, kind).toBeGreaterThan(0);
		}
		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup", { method: "POST" }));
	});
});

describe("POST /api/backup/upload (BR-4 start)", () => {
	it("answers both authorized session kinds with a server-issued id, and refuses an unauthorized remote one", async () => {
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/backup/upload", { method: "POST" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as { uploadId: string };
			expect(body.uploadId, kind).toMatch(UUID_PATTERN);
			// Only the id is on the wire — staging paths stay server-side.
			expect(Object.keys(body), kind).toEqual(["uploadId"]);
		}
		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup/upload", { method: "POST" }));
	});
});

describe("POST /api/backup/upload/:uploadId/chunk (BR-4 chunk)", () => {
	it("stages raw bytes for both authorized session kinds, and refuses an unauthorized remote one", async () => {
		const bytes = new TextEncoder().encode("rv17a-access-chunk-bytes");
		for (const kind of AUTHORIZED_KINDS) {
			// Fixture: each session kind stages into its OWN started upload.
			const uploadId = await startUpload();
			const res = await requestAs(kind, `/api/backup/upload/${uploadId}/chunk?index=0&offset=0`, {
				method: "POST",
				body: bytes,
			});
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			expect((await res.json()) as { stagedBytes: number }, kind).toEqual({ stagedBytes: bytes.byteLength });
		}
		const anonId = await startUpload();
		await expectUnauthorizedRemoteRefusal(
			await requestAs("unauthorizedRemote", `/api/backup/upload/${anonId}/chunk?index=0&offset=0`, {
				method: "POST",
				body: bytes,
			}),
		);
	});
});

describe("POST /api/backup/upload/:uploadId/complete (BR-4 complete)", () => {
	it("verifies size and SHA-256 for both authorized session kinds, and refuses an unauthorized remote one", async () => {
		const bytes = new TextEncoder().encode("rv17a-access-complete-bytes");
		for (const kind of AUTHORIZED_KINDS) {
			// Fixture: each session kind completes into its OWN chunked upload.
			const uploadId = await startAndChunk(bytes);
			const res = await requestAs(kind, `/api/backup/upload/${uploadId}/complete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ size: bytes.byteLength, sha256: sha256Hex(bytes) }),
			});
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as { uploadId: string; size: number; sha256: string };
			expect(body.uploadId, kind).toBe(uploadId);
			expect(body.size, kind).toBe(bytes.byteLength);
			expect(body.sha256, kind).toBe(sha256Hex(bytes));
		}
		const anonId = await startAndChunk(bytes);
		await expectUnauthorizedRemoteRefusal(
			await requestAs("unauthorizedRemote", `/api/backup/upload/${anonId}/complete`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ size: bytes.byteLength, sha256: sha256Hex(bytes) }),
			}),
		);
	});
});

describe("POST /api/backup/upload/validate (BR-5)", () => {
	const SLOW_TEST_TIMEOUT_MS = 30_000;

	it("returns the preview to both authorized session kinds — only the DESIGNED directLocal fact differs — and refuses an unauthorized remote one", async () => {
		// Fixture: one staged upload of REAL backup bytes, validated by all
		// three session kinds (validation re-extracts per call and never
		// consumes the staged archive).
		const uploadId = await stageUpload(await createBackupBytes());

		const bodies: Partial<Record<SessionKind, Record<string, unknown>>> = {};
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/backup/upload/validate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ uploadId }),
			});
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as Record<string, unknown>;
			bodies[kind] = body;
			// The ONE declared preview shape (the same key set the BR-5 route
			// tests pin) — the per-request direct-local fact rides it (RV-0).
			expect(Object.keys(body).sort(), kind).toEqual(
				["createdAt", "directLocal", "droppedEntries", "entityCounts", "mergeAnalysis", "secretsIncluded", "tracesIncluded", "vtVersion"],
			);
			// The DESIGNED difference: true for the app on its own device,
			// false for a remote device — the confirm's restart warning reads it.
			expect(body.directLocal, kind).toBe(kind === "local");
			const counts = body.entityCounts as Record<string, number>;
			expect(counts.provider_profiles, kind).toBe(1);
		}
		// Everything but the designed fact is identical for both authorized
		// sessions — one staged upload, two sessions, one answer.
		const localBody = { ...(bodies.local ?? {}) };
		const remoteBody = { ...(bodies.authorizedRemote ?? {}) };
		delete localBody.directLocal;
		delete remoteBody.directLocal;
		expect(remoteBody).toEqual(localBody);

		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup/upload/validate", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId }),
		}));
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("POST /api/backup/restore (BR-6 replace)", () => {
	const SLOW_TEST_TIMEOUT_MS = 30_000;

	it("stages a validated upload for both authorized session kinds and exits exactly once per staging; an unauthorized remote one never reaches the route", async () => {
		const archiveBytes = await createBackupBytes();
		for (const kind of AUTHORIZED_KINDS) {
			// Fixture: each staging stages its OWN validated upload.
			const uploadId = await stageUpload(archiveBytes);
			const stopsBefore = stops;
			const exitsBefore = exits.length;

			const res = await requestAs(kind, "/api/backup/restore", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ uploadId, mode: "replace" }),
			});
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			expect(await res.json(), kind).toEqual({ restartRequired: true });

			// The staging completed — the updater-path exit fires exactly once,
			// after the route's own grace (the injected pair records it).
			await waitForExit(exitsBefore + 1);
			expect(stops, kind).toBe(stopsBefore + 1);
			expect(exits.slice(exitsBefore), kind).toEqual([RESTART_REQUESTED_EXIT_CODE]);
			// Between stagings the process-global hold returns to idle and the
			// staged marker is dropped — otherwise the NEXT session kind's
			// staging meets the hold still `staged` and answers the named 409
			// (the hold's lift timer runs 500 ms behind the exit; the same
			// discipline the file applies in beforeEach, applied mid-row).
			__resetRestoreHoldForTests();
			await rm(pendingRestoreMarkerPath(dataDir), { force: true });
		}

		// The unauthorized remote request never reaches the route — the
		// middleware refuses it, and no exit is scheduled for it (observed
		// across the WHOLE grace window, the delta rule).
		const stopsBefore = stops;
		const exitsBefore = exits.length;
		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup/restore", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId: "00000000-0000-4000-8000-000000000000", mode: "replace" }),
		}));
		await assertNoExitLandsWithinGrace(stopsBefore, exitsBefore);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("GET /api/backup/restore/status", () => {
	it("answers the recorded outcome (null before any swap) to both authorized session kinds, and refuses an unauthorized remote one", async () => {
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/backup/restore/status", { method: "GET" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			// No swap ever ran in this fixture install — the recorded outcome is
			// literally null for every session kind.
			expect(await res.json(), kind).toBeNull();
		}
		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup/restore/status", { method: "GET" }));
	});
});

describe("GET /api/backup/restore/progress (OF-13)", () => {
	it("answers the running preparation's step facts to both authorized session kinds identically, and refuses an unauthorized remote one", async () => {
		const bodies: Partial<Record<SessionKind, unknown>> = {};
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/backup/restore/progress", { method: "GET" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as { active: boolean; staged: boolean; steps: unknown[]; elapsedMs: number | null };
			bodies[kind] = body;
			// Nothing runs in this fixture install — the inactive record with
			// the empty list, exactly what a page opened meanwhile draws
			// nothing from.
			expect(body.active, kind).toBe(false);
			expect(body.staged, kind).toBe(false);
			expect(body.steps, kind).toEqual([]);
			expect(body.elapsedMs, kind).toBeNull();
		}
		// Identical answers for both authorized sessions — every device the
		// status route answers, this one answers too.
		expect(bodies.authorizedRemote).toEqual(bodies.local);

		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup/restore/progress", { method: "GET" }));
	});
});

describe("GET /api/backup/archives (BR-10 list)", () => {
	it("lists the archives for both authorized session kinds — only the DESIGNED directLocal fact differs — and refuses an unauthorized remote one", async () => {
		const seeded = await seedArchive("auto-2026-03-10T00-00-00-000Z.vtbackup");

		const lists: Partial<Record<SessionKind, WireArchive[]>> = {};
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/backup/archives", { method: "GET" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as { archives: WireArchive[]; directLocal: boolean };
			lists[kind] = body.archives;
			// The seeded archive is listed; every row carries the wire shape.
			expect(body.archives.some((archive) => archive.name === "auto-2026-03-10T00-00-00-000Z.vtbackup"), kind).toBe(true);
			for (const archive of body.archives) {
				expect(typeof archive.name, kind).toBe("string");
				expect(archive.size, kind).toBeGreaterThan(0);
				expect(typeof archive.modifiedAt, kind).toBe("string");
				expect(typeof archive.archivedAt, kind).toBe("string");
				expect(typeof archive.kind, kind).toBe("string");
			}
			// The DESIGNED difference (RV-0): the per-request direct-local fact.
			expect(body.directLocal, kind).toBe(kind === "local");
		}
		// The lists themselves are identical for both authorized sessions.
		expect(lists.authorizedRemote).toEqual(lists.local);
		expect(seeded.byteLength).toBeGreaterThan(0);

		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup/archives", { method: "GET" }));
	});
});

describe("POST /api/backup/archives/restore (BR-10 stage)", () => {
	const SLOW_TEST_TIMEOUT_MS = 30_000;

	it("stages a listed archive for both authorized session kinds and exits exactly once per staging; an unauthorized remote one never reaches the route", async () => {
		const name = "auto-2026-03-11T00-00-00-000Z.vtbackup";
		const bytes = await seedArchive(name);
		const answers: Partial<Record<SessionKind, unknown>> = {};
		for (const kind of AUTHORIZED_KINDS) {
			const stopsBefore = stops;
			const exitsBefore = exits.length;

			const res = await requestAs(kind, "/api/backup/archives/restore", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name }),
			});
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as { restartRequired: boolean; name: string; kind: string; createdAt: string };
			answers[kind] = body;
			expect(body.restartRequired, kind).toBe(true);
			expect(body.name, kind).toBe(name);
			expect(body.kind, kind).toBe("full");
			expect(typeof body.createdAt, kind).toBe("string");

			await waitForExit(exitsBefore + 1);
			expect(stops, kind).toBe(stopsBefore + 1);
			expect(exits.slice(exitsBefore), kind).toEqual([RESTART_REQUESTED_EXIT_CODE]);
			// The original archive is never moved or written by the staging.
			expect((await stat(join(backupsDir, name))).size, kind).toBe(bytes.byteLength);
			// The hold/marker hygiene between stagings (see the replace row).
			__resetRestoreHoldForTests();
			await rm(pendingRestoreMarkerPath(dataDir), { force: true });
		}
		// The staged answer is identical for both authorized sessions.
		expect(answers.authorizedRemote).toEqual(answers.local);

		// The unauthorized remote request never reaches the route.
		const stopsBefore = stops;
		const exitsBefore = exits.length;
		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup/archives/restore", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name }),
		}));
		await assertNoExitLandsWithinGrace(stopsBefore, exitsBefore);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("DELETE /api/backup/archives/:name (BR-10 delete)", () => {
	it("deletes the named archive for both authorized session kinds; an unauthorized remote one gets the 401 and deletes nothing", async () => {
		for (const kind of AUTHORIZED_KINDS) {
			const name = kind === "local" ? "auto-2026-03-12T00-00-00-000Z.vtbackup" : "auto-2026-03-13T00-00-00-000Z.vtbackup";
			await seedArchive(name);
			const res = await requestAs(kind, `/api/backup/archives/${encodeURIComponent(name)}`, { method: "DELETE" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			expect(await res.json(), kind).toEqual({ deleted: true });
			expect(await fileExists(join(backupsDir, name)), kind).toBe(false);
		}
		// The unauthorized refusal deletes nothing: the targeted archive survives.
		const anonName = "auto-2026-03-14T00-00-00-000Z.vtbackup";
		await seedArchive(anonName);
		await expectUnauthorizedRemoteRefusal(
			await requestAs("unauthorizedRemote", `/api/backup/archives/${encodeURIComponent(anonName)}`, { method: "DELETE" }),
		);
		expect(await fileExists(join(backupsDir, anonName))).toBe(true);
	});
});

describe("GET /api/backup/prior-installs (RV-15 list)", () => {
	it("inventories the prior installs for both authorized session kinds identically, and refuses an unauthorized remote one", async () => {
		const name = "replaced-2026-12-05T10-00-00-000Z";
		const content = "rv17a prior install bytes";
		await seedPriorInstall(name, content);

		const bodies: Partial<Record<SessionKind, unknown>> = {};
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/backup/prior-installs", { method: "GET" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as { priorInstalls: WirePriorInstall[] };
			bodies[kind] = body;
			expect(body.priorInstalls).toHaveLength(1);
			const entry = body.priorInstalls[0];
			if (entry === undefined) throw new Error("the list answered no entry for the seeded folder");
			expect(entry.name, kind).toBe(name);
			expect(entry.replacedAt, kind).toBe("2026-12-05T10:00:00.000Z");
			expect(entry.bytes, kind).toBe(Buffer.byteLength(content, "utf-8"));
			// No live marker (the beforeEach hygiene) — the copy is removable.
			expect(entry.removable, kind).toBe(true);
			expect(entry.blockedReason, kind).toBeNull();
		}
		// Identical answers for both authorized sessions.
		expect(bodies.authorizedRemote).toEqual(bodies.local);

		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/backup/prior-installs", { method: "GET" }));
	});
});

describe("DELETE /api/backup/prior-installs/:name (RV-15 removal)", () => {
	it("removes the named folder for both authorized session kinds; an unauthorized remote one gets the 401 and removes nothing", async () => {
		for (const kind of AUTHORIZED_KINDS) {
			const name = kind === "local" ? "replaced-2026-12-06T10-00-00-000Z" : "replaced-2026-12-07T10-00-00-000Z";
			await seedPriorInstall(name, "rv17a removable bytes");
			const res = await requestAs(kind, `/api/backup/prior-installs/${encodeURIComponent(name)}`, { method: "DELETE" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			expect(await res.json(), kind).toEqual({ deleted: true });
			expect(await fileExists(join(backupsDir, name)), kind).toBe(false);
		}
		// The unauthorized refusal removes nothing.
		const anonName = "replaced-2026-12-08T10-00-00-000Z";
		await seedPriorInstall(anonName, "rv17a protected bytes");
		await expectUnauthorizedRemoteRefusal(
			await requestAs("unauthorizedRemote", `/api/backup/prior-installs/${encodeURIComponent(anonName)}`, { method: "DELETE" }),
		);
		expect(await fileExists(join(backupsDir, anonName))).toBe(true);
	});
});

// ── The storage routes (BR-9 / RV-14) ────────────────────────────────────

describe("GET /api/storage/usage (BR-9)", () => {
	it("answers the storage report to both authorized session kinds identically, and refuses an unauthorized remote one", async () => {
		const bodies: Partial<Record<SessionKind, unknown>> = {};
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/storage/usage", { method: "GET" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as {
				database: { fileSizeBytes: number; groups: { chats: number; traces: number; other: number } };
				dataDir: { folders: { name: string; sizeBytes: number }[]; excludedCaches: unknown[] };
			};
			bodies[kind] = body;
			expect(body.database.fileSizeBytes, kind).toBeGreaterThan(0);
			for (const group of ["chats", "traces", "other"] as const) {
				expect(typeof body.database.groups[group], kind).toBe("number");
			}
			expect(Array.isArray(body.dataDir.folders), kind).toBe(true);
		}
		expect(bodies.authorizedRemote).toEqual(bodies.local);

		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/storage/usage", { method: "GET" }));
	});
});

describe("GET /api/storage/traces/cleanup/preview (RV-14)", () => {
	it("previews the scope for both authorized session kinds identically, and refuses an unauthorized remote one", async () => {
		const bodies: Partial<Record<SessionKind, unknown>> = {};
		for (const kind of AUTHORIZED_KINDS) {
			const res = await requestAs(kind, "/api/storage/traces/cleanup/preview?scope=all", { method: "GET" });
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as {
				scope: string;
				traceCount: number;
				estimatedFreeableBytes: number;
				deferredChunkBytes: number;
				previewToken: string;
			};
			bodies[kind] = body;
			expect(body.scope, kind).toBe("all");
			// No traces were ever written in this fixture install.
			expect(body.traceCount, kind).toBe(0);
			expect(body.estimatedFreeableBytes, kind).toBe(0);
			expect(body.deferredChunkBytes, kind).toBe(0);
			expect(typeof body.previewToken, kind).toBe("string");
			expect(body.previewToken.length, kind).toBeGreaterThan(0);
		}
		// Identical answers for both authorized sessions — the token binds to
		// the previewed set, not to any session.
		expect(bodies.authorizedRemote).toEqual(bodies.local);

		await expectUnauthorizedRemoteRefusal(
			await requestAs("unauthorizedRemote", "/api/storage/traces/cleanup/preview?scope=all", { method: "GET" }),
		);
	});
});

describe("POST /api/storage/traces/cleanup (RV-14 run)", () => {
	it("runs the confirmed cleanup for both authorized session kinds identically, and refuses an unauthorized remote one", async () => {
		const results: Partial<Record<SessionKind, unknown>> = {};
		for (const kind of AUTHORIZED_KINDS) {
			// The confirmation binds to the previewed set: the run's token comes
			// from THIS session kind's own preview call.
			const previewRes = await requestAs(kind, "/api/storage/traces/cleanup/preview?scope=all", { method: "GET" });
			expect(previewRes.status, kind).toBe(200);
			const { previewToken } = (await previewRes.json()) as { previewToken: string };

			const res = await requestAs(kind, "/api/storage/traces/cleanup", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ scope: { scope: "all" }, previewToken }),
			});
			expect(res.status, kind).toBe(200);
			expect(res.headers.get("Cache-Control"), kind).toBe("no-store");
			const body = (await res.json()) as {
				scope: string;
				traceCount: number;
				estimatedFreeableBytes: number;
				deferredChunkBytes: number;
				deletedTraceCount: number;
				compaction: { status: string };
			};
			results[kind] = body;
			expect(body.scope, kind).toBe("all");
			expect(body.deletedTraceCount, kind).toBe(0);
			// An empty scope runs nothing — no VACUUM, the skipped status.
			expect(body.compaction, kind).toEqual({ status: "skipped" });
		}
		expect(results.authorizedRemote).toEqual(results.local);

		await expectUnauthorizedRemoteRefusal(await requestAs("unauthorizedRemote", "/api/storage/traces/cleanup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ scope: { scope: "all" }, previewToken: "x" }),
		}));
	});
});
