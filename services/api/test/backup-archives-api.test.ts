/**
 * BR-10 — the Data section's archive routes: GET /api/backup/archives (the
 * list the recovery screen's `listRestorableArchives` answers), POST
 * /api/backup/archives/restore (the staging of an archive already in
 * `backups/` — `stageRecoveryRestore`, the SU-11/B machinery reused, not
 * rebuilt) and DELETE /api/backup/archives/:name, through the real adapter
 * and the shared error mapping (the backup-restore-api.test.ts construction:
 * real stores, one Hono app with the backup routes, `app.request(...)`).
 *
 * Wire contract pinned here: the list answers `{ archives, directLocal }`
 * newest first with the list's own classification, `directLocal` being the
 * ONE `isDirectLocalRequest` derivation answered per request (RV-0) — true
 * for a loopback peer, false for a remote one. Since the owner's
 * remote-boundary decision of 2026-12-12 (RV-0) BOTH actions answer EVERY
 * device the owner authorized: the BR-10 direct-local gate is gone, and a
 * REMOTE peer holding the valid mobile token stages the restore and deletes
 * through the REAL auth middleware (the zz-review-g probe's construction).
 * The restore validates its body `{ name }` through the ONE recovery name
 * schema and ONLY after a completed staging exits through the updater's path
 * exactly once (the injected exit pair records it; a refusal records
 * nothing, watched over the WHOLE grace window); the delete removes exactly
 * the named archive. Every response carries `Cache-Control: no-store`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, stat, readdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { createBackupRoutes, RESTORE_EXIT_GRACE_MS, type RestoreExitDeps } from "../src/api/routes/backup.js";
import { RESTART_REQUESTED_EXIT_CODE } from "../src/domain/update/update-orchestrator.js";
import { createRemoteAddressMiddleware } from "../src/server/remote-address.js";
import { createMobileAuthMiddleware } from "../src/domain/mobile-access/mobile-auth.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";

const ARCHIVES_URL = "/api/backup/archives";
const RESTORE_ARCHIVE_URL = "/api/backup/archives/restore";

/** TEST-NET-2: never loopback, never an RFC 1918 trusted subnet — remote
 *  under every configuration of the trusted-client rule (the probe's
 *  address). */
const REMOTE_IP = "192.0.2.111";
const TOKEN = "archives-api-mobile-token";

interface ErrorEnvelope {
	error: { kind: string; message: string; resource?: string; details?: Record<string, unknown> };
}

interface WireArchive {
	name: string;
	size: number;
	modifiedAt: string;
	/** The archive name's own stamp (FIX-V1) — the taken moment, not the copy time. */
	archivedAt: string;
	kind: "auto-backup" | "pre-restore" | "other";
	/** What the archive's own manifest says it carries (OF-7); null when the manifest cannot be read. */
	manifestKind: "full" | "db-only" | "db-and-files" | null;
}

let dataRoot = "";
let dataDir = "";
let backupsDir = "";
let stores: StoreContainer;
/** Mutable per test: "unknown" (the no-server default — never local), a
 *  loopback address, or the TEST-NET-2 remote one. */
let peerAddress: () => string = () => "unknown";
/** The plain app and the remote-token app — the latter behind the REAL auth
 *  middleware, exactly the saved zz-review-g probe's construction. */
let app: Hono;
let remoteApp: Hono;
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
 *  (never a bare sleep). Takes the TARGET exit count — the counters
 *  accumulate across this file's stagings, so a bare `length > 0` poll would
 *  return on a PREVIOUS test's recorded exit (the probe's
 *  `waitForExit(expectedCount)` idiom). */
async function waitForExit(expectedCount: number): Promise<void> {
	for (let turn = 0; turn < 200; turn++) {
		if (exits.length >= expectedCount) return;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("the route never recorded an exit after a completed staging");
}

/**
 * The INVERSE observation: watch the WHOLE exit grace window (plus a margin)
 * and assert that no stop and no exit lands in it — a refusal must never
 * schedule the updater-path exit.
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
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-archives-api-"));
	dataDir = join(dataRoot, "data");
	backupsDir = join(dataDir, "backups");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	stores = await createStoreContainer(dbPath, dataDir);
	await stores.providers.create({
		name: "Archives Route Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: "sk-vt-archives-route-KEY",
	});

	const adapter = new BackupAdapter({ stores, dataDir });
	const sharedOnError = (error: Error, c: { json: (data: unknown, status?: unknown) => Response }): Response => {
		// The shared DomainError → JSON mapping, exactly as production.
		if (isDomainError(error)) {
			return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
		}
		return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
	};
	app = new Hono()
		.use(createRemoteAddressMiddleware((_request, _server) => peerAddress()))
		.onError(sharedOnError)
		.route("/", createBackupRoutes(adapter, fakeExit));
	// The remote-token app: the real auth middleware in front of the same
	// routes (the probe's construction) — a phone's token ADMITS every action.
	remoteApp = new Hono()
		.use(createRemoteAddressMiddleware((_request, _server) => peerAddress()))
		.use("*", createMobileAuthMiddleware({ token: () => TOKEN, enforceWhenTokenMissing: true }))
		.onError(sharedOnError)
		.route("/", createBackupRoutes(adapter, fakeExit));
});

/** The bytes of one freshly created backup (POST /api/backup, keys on) — a
 *  real archive, so the restore staging's full validation passes. */
async function createBackupBytes(): Promise<Uint8Array> {
	const res = await app.request("/api/backup", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ secretsIncluded: true, tracesIncluded: true }),
	});
	expect(res.status).toBe(200);
	return new Uint8Array(await res.arrayBuffer());
}

/** Seed one REAL archive directly in `backups/`, created by the landed
 *  create pipeline — never a test fork of the writer. */
async function seedArchive(name: string): Promise<Uint8Array> {
	const bytes = await createBackupBytes();
	await writeFile(join(backupsDir, name), bytes);
	return bytes;
}


// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin, so every test starts
// from idle and the file ends clean — without it a later file in the shared
// api-suite process would find the hold still staged.
beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("GET /api/backup/archives — the Data section's list", () => {
	it("carries the ONE direct-local derivation on the wire: true for a loopback peer, false for a remote one", async () => {
		peerAddress = () => "127.0.0.1";
		const local = await app.request(ARCHIVES_URL);
		expect(local.status).toBe(200);
		expect(((await local.json()) as { directLocal: boolean }).directLocal).toBe(true);

		// A phone's token admits the read; the fact flips with the peer.
		peerAddress = () => REMOTE_IP;
		const remote = await remoteApp.request(ARCHIVES_URL, { headers: { Authorization: `Bearer ${TOKEN}` } });
		expect(remote.status).toBe(200);
		expect(((await remote.json()) as { directLocal: boolean }).directLocal).toBe(false);
	});

	it("answers the archives directly in backups/ through the landed list, newest first", async () => {
		const old = new Date("2026-01-01T00:00:00.000Z");
		const newer = new Date("2026-01-02T00:00:00.000Z");
		const seeded = [
			["auto-2026-01-01T00-00-00-000Z.vtbackup", old],
			["custom-collection.vtbackup", newer],
		] as const;
		for (const [name] of seeded) await seedArchive(name);
		await writeFile(join(backupsDir, "notes.txt"), "not a backup", "utf-8");
		await writeFile(join(backupsDir, ".tmp-auto-x.vtbackup"), "temp", "utf-8");
		await mkdir(join(backupsDir, "folder.vtbackup"), { recursive: true });
		// The order the list answers in is the mtimes', so the test sets them
		// explicitly (a fresh write's mtime is "now" for every seed).
		for (const [name, mtime] of seeded) {
			const archivePath = join(backupsDir, name);
			await stat(archivePath);
			await utimes(archivePath, mtime, mtime);
		}

		const res = await app.request(ARCHIVES_URL);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = (await res.json()) as { archives: WireArchive[] };
		// Newest first; the temp file, the directory, the foreign name are not listed.
		expect(body.archives.map((archive) => archive.name)).toEqual([
			"custom-collection.vtbackup",
			"auto-2026-01-01T00-00-00-000Z.vtbackup",
		]);
		expect(body.archives[1]?.kind).toBe("auto-backup");
		expect(body.archives[0]?.kind).toBe("other");
		expect(body.archives[0]?.size).toBeGreaterThan(0);
		expect(new Date(body.archives[0]?.modifiedAt ?? "").getTime()).toBe(newer.getTime());
		// FIX-V1: the row carries the name's own stamp as `archivedAt` — the
		// auto backup's date is its NAME's moment, not this seed file's mtime.
		expect(body.archives[1]?.archivedAt).toBe("2026-01-01T00:00:00.000Z");
		// OF-7: the content fact reads the archive's own manifest — these seed
		// archives are real create-pipeline bytes (kind "full") under both
		// names, so even the auto-named row says what it carries, not what its
		// name suggests.
		expect(body.archives[0]?.manifestKind).toBe("full");
		expect(body.archives[1]?.manifestKind).toBe("full");
	});

	it("an empty backups folder answers an empty list", async () => {
		peerAddress = () => "unknown";
		const emptyDir = join(dataRoot, "empty-backups-data");
		await mkdir(join(emptyDir, "backups"), { recursive: true });
		// The route reads the adapter's own dataDir; an empty list comes from the
		// real dataDir only after its backups/ empties — assert the shape on the
		// fresh install instead through a second adapter.
		const freshStores = await createStoreContainer(join(emptyDir, "vibe-tavern.db"), emptyDir);
		const freshApp = new Hono()
			.onError((error, c) => {
				if (isDomainError(error)) {
					return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
				}
				return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
			})
			.route("/", createBackupRoutes(new BackupAdapter({ stores: freshStores, dataDir: emptyDir }), fakeExit));
		const res = await freshApp.request(ARCHIVES_URL);
		expect(res.status).toBe(200);
		// The wire fact rides every list answer; this test app has no
		// remote-address middleware, so the conservative not-local answer stands.
		expect((await res.json()) as { archives: WireArchive[]; directLocal: boolean }).toEqual({
			archives: [],
			directLocal: false,
		});
	});
});

describe("POST /api/backup/archives/restore — stage an archive already in backups/", () => {
	it("stages a REMOTE token holder's archive in full and exits exactly once (RV-0: the gate is gone)", async () => {
		// The owner's remote-boundary decision of 2026-12-12: every backup
		// operation is available from any device the owner authorized. The
		// request goes through the REAL auth middleware (the probe's
		// construction) from a TEST-NET-2 peer — the BR-10 direct-local gate
		// would have answered it the named 403.
		peerAddress = () => REMOTE_IP;
		const name = "auto-2026-03-02T00-00-00-000Z.vtbackup";
		const bytes = await seedArchive(name);
		const stopsBefore = stops;
		const exitsBefore = exits.length;

		const res = await remoteApp.request(RESTORE_ARCHIVE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
			body: JSON.stringify({ name }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = (await res.json()) as { restartRequired: boolean; name: string; kind: string };
		expect(body.restartRequired).toBe(true);
		expect(body.name).toBe(name);
		await waitForExit(exitsBefore + 1);
		expect(stops).toBe(stopsBefore + 1);
		expect(exits.slice(exitsBefore)).toEqual([RESTART_REQUESTED_EXIT_CODE]);
		// The staging ran for real: the original archive untouched, the marker written.
		expect((await stat(join(backupsDir, name))).size).toBe(bytes.byteLength);
		const markerNames = await readdir(backupsDir);
		expect(markerNames).toContain("pending-restore.json");

		// And without any token the middleware itself still answers the 401 —
		// authorization stays, only the device gate is gone.
		const noTokenRes = await remoteApp.request(RESTORE_ARCHIVE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name }),
		});
		expect(noTokenRes.status).toBe(401);
	});

	it("stages a local peer's archive in full, answers the staged facts, and exits exactly once", async () => {
		peerAddress = () => "127.0.0.1";
		const name = "auto-2026-03-01T00-00-00-000Z.vtbackup";
		const bytes = await seedArchive(name);
		expect(bytes.byteLength).toBeGreaterThan(0);
		const stopsBefore = stops;
		const exitsBefore = exits.length;

		const res = await app.request(RESTORE_ARCHIVE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name }),
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = (await res.json()) as { restartRequired: boolean; name: string; kind: string; createdAt: string | null };
		expect(body.restartRequired).toBe(true);
		expect(body.name).toBe(name);
		expect(body.kind).toBe("full");
		expect(typeof body.createdAt).toBe("string");
		await waitForExit(exitsBefore + 1);
		// Delta counts: the remote peer's staging above already recorded its own
		// exit — this local staging adds exactly one of each.
		expect(stops).toBe(stopsBefore + 1);
		expect(exits.slice(exitsBefore)).toEqual([RESTART_REQUESTED_EXIT_CODE]);
		// The original archive is never moved or written by the staging.
		expect((await stat(join(backupsDir, name))).size).toBe(bytes.byteLength);
		// The pending marker exists — the swap is the NEXT start's hook.
		const markerNames = await readdir(backupsDir);
		expect(markerNames).toContain("pending-restore.json");
	});

	it("the healthy staging makes a verified restore point of the current state and the marker names its source (RV-4)", async () => {
		peerAddress = () => "127.0.0.1";
		const name = "auto-2026-03-03T00-00-00-000Z.vtbackup";
		await seedArchive(name);
		const stopsBefore = stops;
		const exitsBefore = exits.length;

		const res = await app.request(RESTORE_ARCHIVE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name }),
		});
		expect(res.status).toBe(200);
		expect(((await res.json()) as { restartRequired: boolean }).restartRequired).toBe(true);
		await waitForExit(exitsBefore + 1);
		expect(stops).toBe(stopsBefore + 1);

		// The restore point of the CURRENT state, directly in backups/ — the
		// healthy staging's fresh, verified copy the uploaded replace also
		// makes. This file's earlier RV-0 stagings each wrote their own (the
		// healthy staging serves them all now), so the COUNT on disk is not
		// this test's pin: the marker names the one THIS staging made, and
		// that file exists.
		const markerNames = await readdir(backupsDir);
		const restorePointNames = markerNames.filter((entry) =>
			/^pre-restore-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.vtbackup$/.test(entry),
		);
		expect(restorePointNames.length).toBeGreaterThan(0);
		// The marker: the healthy form — restore point named, NO origin —
		// naming the archive it was staged from. The swap is still the next
		// start's hook.
		const marker = JSON.parse(await readFile(join(backupsDir, "pending-restore.json"), "utf-8")) as {
			restorePoint: string | null;
			origin?: string;
			sourceArchive?: string;
		};
		expect(marker.restorePoint).not.toBeNull();
		const markerRestorePoint = marker.restorePoint;
		if (markerRestorePoint === null) throw new Error("the healthy staging's marker carries no restore point");
		expect(restorePointNames).toContain(markerRestorePoint);
		expect(marker.origin).toBeUndefined();
		expect(marker.sourceArchive).toBe(name);
	});

	it("refuses an unknown name with the named 404 and never exits", async () => {
		peerAddress = () => "127.0.0.1";
		const stopsBefore = stops;
		const exitsBefore = exits.length;
		const res = await app.request(RESTORE_ARCHIVE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "auto-2026-09-09T00-00-00-000Z.vtbackup" }),
		});
		expect(res.status).toBe(404);
		const body = (await res.json()) as ErrorEnvelope;
		expect(body.error.details?.["reason"]).toBe("archive_not_found");
		await assertNoExitLandsWithinGrace(stopsBefore, exitsBefore);
	});

	it("refuses a hostile name with the named 400 before any path is built", async () => {
		peerAddress = () => "127.0.0.1";
		const res = await app.request(RESTORE_ARCHIVE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "../escape.vtbackup" }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as ErrorEnvelope;
		expect(body.error.details?.["reason"]).toBe("invalid_archive_name");
	});

	it("refuses a body that is not the ONE name schema", async () => {
		peerAddress = () => "127.0.0.1";
		const res = await app.request(RESTORE_ARCHIVE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "x.vtbackup", uploadId: "extra" }),
		});
		expect(res.status).toBe(400);
	});
});

describe("DELETE /api/backup/archives/:name — the per-row delete", () => {
	it("deletes for a REMOTE token holder too (RV-0: the gate is gone)", async () => {
		peerAddress = () => REMOTE_IP;
		const name = "auto-2026-04-03T00-00-00-000Z.vtbackup";
		const sibling = "auto-2026-04-04T00-00-00-000Z.vtbackup";
		await seedArchive(name);
		await seedArchive(sibling);

		const res = await remoteApp.request(`${ARCHIVES_URL}/${encodeURIComponent(name)}`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${TOKEN}` },
		});
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await stat(join(backupsDir, name)).then(() => true, () => false)).toBe(false);
		expect(await stat(join(backupsDir, sibling)).then(() => true, () => false)).toBe(true);
	});

	it("deletes exactly the named archive and leaves the siblings", async () => {
		peerAddress = () => "127.0.0.1";
		const name = "auto-2026-04-01T00-00-00-000Z.vtbackup";
		const sibling = "auto-2026-04-02T00-00-00-000Z.vtbackup";
		await seedArchive(name);
		await seedArchive(sibling);

		const res = await app.request(`${ARCHIVES_URL}/${encodeURIComponent(name)}`, { method: "DELETE" });
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await stat(join(backupsDir, name)).then(() => true, () => false)).toBe(false);
		expect(await stat(join(backupsDir, sibling)).then(() => true, () => false)).toBe(true);
	});

	it("refuses an unknown name with the named 404", async () => {
		peerAddress = () => "127.0.0.1";
		const res = await app.request(`${ARCHIVES_URL}/${encodeURIComponent("auto-2026-09-09T00-00-00-000Z.vtbackup")}`, {
			method: "DELETE",
		});
		expect(res.status).toBe(404);
		expect(((await res.json()) as ErrorEnvelope).error.details?.["reason"]).toBe("archive_not_found");
	});

	it("refuses a traversal name with the named 400", async () => {
		peerAddress = () => "127.0.0.1";
		const res = await app.request(`${ARCHIVES_URL}/${encodeURIComponent("../escape.vtbackup")}`, { method: "DELETE" });
		expect(res.status).toBe(400);
		expect(((await res.json()) as ErrorEnvelope).error.details?.["reason"]).toBe("invalid_archive_name");
	});

	// RV-4: what the LIVE pending marker still needs is never deletable —
	// its source archive and its restore point answer the named 409; the
	// stable reason is the contract's own (`protected_by_pending_restore`).
	it("refuses to delete an archive the pending marker still needs, with the stable reason (RV-4)", async () => {
		peerAddress = () => "127.0.0.1";
		// The live marker the restore tests above staged — still unresolved
		// (no swap has ever run in this fixture install).
		const marker = JSON.parse(await readFile(join(backupsDir, "pending-restore.json"), "utf-8")) as {
			restorePoint: string | null;
			sourceArchive?: string;
		};
		expect(marker.sourceArchive).toBeDefined();
		expect(marker.restorePoint).not.toBeNull();
		for (const protectedName of [marker.sourceArchive as string, marker.restorePoint as string]) {
			const res = await app.request(`${ARCHIVES_URL}/${encodeURIComponent(protectedName)}`, { method: "DELETE" });
			expect(res.status, protectedName).toBe(409);
			expect(((await res.json()) as ErrorEnvelope).error.details?.["reason"], protectedName).toBe("protected_by_pending_restore");
			// The protected archive survives the refused delete.
			expect(await stat(join(backupsDir, protectedName)).then(() => true, () => false)).toBe(true);
		}
	});
});
