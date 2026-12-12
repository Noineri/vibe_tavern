/**
 * BR-10 — the Data section's archive routes: GET /api/backup/archives (the
 * list the recovery screen's `listRestorableArchives` answers), POST
 * /api/backup/archives/restore (the staging of an archive already in
 * `backups/` — `stageRecoveryRestore`, the SU-11/B machinery reused, not
 * rebuilt) and DELETE /api/backup/archives/:name, through the real adapter
 * and the shared error mapping (the backup-restore-api.test.ts construction:
 * real stores, one Hono app with the backup routes, `app.request(...)`).
 *
 * Wire contract pinned here: the list answers `{ archives }` newest first
 * with the list's own classification; the restore staging demands the DIRECT
 * LOCAL peer (the one `isDirectLocalRequest` derivation — a remote viewer is
 * the named 403 and never an exit), validates its body `{ name }` through the
 * ONE recovery name schema, and ONLY after a completed staging exits through
 * the updater's path exactly once (the injected exit pair records it; a
 * refusal records nothing, watched over the WHOLE grace window); the delete
 * removes exactly the named archive behind the same local gate. Every
 * response carries `Cache-Control: no-store`.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { mkdir, mkdtemp, writeFile, stat, readdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { createBackupRoutes, RESTORE_EXIT_GRACE_MS, type RestoreExitDeps } from "../src/api/routes/backup.js";
import { createRemoteAddressMiddleware } from "../src/server/remote-address.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";

const ARCHIVES_URL = "/api/backup/archives";
const RESTORE_ARCHIVE_URL = "/api/backup/archives/restore";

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
}

let dataRoot = "";
let dataDir = "";
let backupsDir = "";
let stores: StoreContainer;
/** Mutable per test: "unknown" (the no-server default — never local) or a loopback address. */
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

/** Wait for the route's exit grace to elapse on a bounded terminal-state poll
 *  (never a bare sleep). */
async function waitForExit(): Promise<void> {
	for (let turn = 0; turn < 200; turn++) {
		if (exits.length > 0) return;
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
	app = new Hono()
		.use(createRemoteAddressMiddleware((_request, _server) => peerAddress()))
		.onError((error, c) => {
			// The shared DomainError → JSON mapping, exactly as production.
			if (isDomainError(error)) {
				return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
			}
			return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
		})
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

describe("GET /api/backup/archives — the Data section's list", () => {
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
		expect((await res.json()) as { archives: WireArchive[] }).toEqual({ archives: [] });
	});
});

describe("POST /api/backup/archives/restore — stage an archive already in backups/", () => {
	it("refuses a remote peer with the named 403 and never schedules the exit", async () => {
		peerAddress = () => "unknown";
		const name = "remote-refusal-archive.vtbackup";
		await seedArchive(name);
		const stopsBefore = stops;
		const exitsBefore = exits.length;

		const res = await app.request(RESTORE_ARCHIVE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name }),
		});
		expect(res.status).toBe(403);
		const body = (await res.json()) as ErrorEnvelope;
		expect(body.error.kind).toBe("Forbidden");
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		// The whole grace window is watched: no exit may land in it.
		await assertNoExitLandsWithinGrace(stopsBefore, exitsBefore);
		// The archive and the empty marker state survive untouched.
		expect(await stat(join(backupsDir, name)).then(() => true, () => false)).toBe(true);
	});

	it("stages a local peer's archive in full, answers the staged facts, and exits exactly once", async () => {
		peerAddress = () => "127.0.0.1";
		const name = "auto-2026-03-01T00-00-00-000Z.vtbackup";
		const bytes = await seedArchive(name);
		expect(bytes.byteLength).toBeGreaterThan(0);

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
		await waitForExit();
		expect(stops).toBe(1);
		expect(exits).toEqual([0]);
		// The original archive is never moved or written by the staging.
		expect((await stat(join(backupsDir, name))).size).toBe(bytes.byteLength);
		// The pending marker exists — the swap is the NEXT start's hook.
		const markerNames = await readdir(backupsDir);
		expect(markerNames).toContain("pending-restore.json");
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
	it("refuses a remote peer with the named 403 and deletes nothing", async () => {
		peerAddress = () => "unknown";
		const name = "remote-delete-refusal.vtbackup";
		await seedArchive(name);
		const res = await app.request(`${ARCHIVES_URL}/${encodeURIComponent(name)}`, { method: "DELETE" });
		expect(res.status).toBe(403);
		expect(((await res.json()) as ErrorEnvelope).error.kind).toBe("Forbidden");
		expect(await stat(join(backupsDir, name)).then(() => true, () => false)).toBe(true);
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
});
