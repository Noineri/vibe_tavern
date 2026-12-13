/**
 * BR-3 create-backup — the ROUTE tests (stage 3): `POST /api/backup` over the
 * real adapter and the real service, with a FILE-backed DB (a `:memory:` DB
 * cannot be `VACUUM INTO`-snapshot) and a temp data dir the test creates.
 *
 * Pinned here, at the wire: an absent/empty body means both checkboxes off
 * (the diagnostics route's idiom); a body that IS present must parse —
 * malformed input is a named validation rejection; the response headers
 * (no-store — the archive can hold API keys — attachment with a .vtbackup
 * name, zip content type); the streamed bytes are a real archive whose
 * manifest and checksums verify; a download aborted mid-stream leaves no
 * temp snapshot behind; and the production compression middleware passes the
 * stream through untouched (application/zip is not a compressible type —
 * never re-deflated, never buffered).
 *
 * App construction per diagnostics.test.ts: real stores, `new Hono()` with
 * the routes, `app.request(...)`.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { createBackupRoutes } from "../src/api/routes/backup.js";
import { createApp } from "../src/server/app-factory.js";
import { extractArchive } from "../src/server/archive-extract.js";
import { getCurrentVersion } from "../src/server/updater.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";
import { BACKUP_FORMAT_VERSION, type BackupManifest } from "../src/domain/backup/backup-manifest.js";
import { makeRuntimeApi } from "./routes-test-builders.js";

const API_KEY = "sk-vt-route-seed-KEY";

let dataRoot = "";
let dataDir = "";
let stores: StoreContainer;
let app: Hono;

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Drain the response stream and round-trip it through the real extractor. */
async function extractResponse(res: Response, label: string): Promise<{ extractDir: string; manifest: BackupManifest }> {
	const reader = res.body!.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) {
			chunks.push(value);
			total += value.byteLength;
		}
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const zipPath = join(dataRoot, "artifacts", `${label}.zip`);
	const extractDir = join(dataRoot, "artifacts", label);
	await mkdir(join(dataRoot, "artifacts"), { recursive: true });
	await writeFile(zipPath, bytes);
	await extractArchive(zipPath, extractDir);
	const manifest = JSON.parse(await Bun.file(join(extractDir, "manifest.json")).text()) as BackupManifest;
	return { extractDir, manifest };
}

function snapshotApiKey(extractDir: string): string | null {
	const sqlite = new Database(join(extractDir, "vibe-tavern.db"));
	try {
		const rows = sqlite.query("SELECT api_key FROM provider_profiles").all() as { api_key: string | null }[];
		expect(rows.length).toBe(1);
		return rows[0]?.api_key ?? null;
	} finally {
		sqlite.close();
	}
}

function expectBackupHeaders(res: Response): void {
	expect(res.status).toBe(200);
	expect(res.headers.get("Cache-Control")).toBe("no-store");
	expect(res.headers.get("Content-Type")).toBe("application/zip");
	const disposition = res.headers.get("Content-Disposition");
	expect(disposition?.startsWith("attachment")).toBe(true);
	expect(disposition?.includes(".vtbackup")).toBe(true);
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-api-"));
	dataDir = join(dataRoot, "data");
	await mkdir(dataDir, { recursive: true });
	// FILE-backed DB at the adapter's resolved default path
	// (resolveRuntimeStorePaths with VIBE_TAVERN_DB_PATH unset) — same seam,
	// no env mutation.
	stores = await createStoreContainer(join(dataDir, "vibe-tavern.db"), dataDir);
	await stores.providers.create({
		name: "Route Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: API_KEY,
	});
	await mkdir(join(dataDir, "characters"), { recursive: true });
	await writeFile(join(dataDir, "characters", "mira.json"), JSON.stringify({ name: "Mira" }), "utf-8");

	const adapter = new BackupAdapter({ stores, dataDir });
	app = new Hono()
		.onError((error, c) => {
			// Hono's status parameter is its StatusCode union; the shared helper
			// returns a plain number, so the status rides a Response object —
			// hono/dist/context.js #newResponse reads arg.status for that form.
			if (isDomainError(error)) {
				return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
			}
			return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
		})
		.route("/", createBackupRoutes(adapter));
});

afterAll(async () => {
	// No manual rm here: the template-backed store connection holds the file
	// open on Windows (EBUSY), and the test:file wrapper's private TEMP root is
	// swept on exit; the preload's closeAllDbs sweep owns `vt-`-prefixed roots.
});

describe("POST /api/backup", () => {
	it("streams a both-off backup for an empty body, with the pinned headers", async () => {
		const res = await app.request("/api/backup", { method: "POST" });
		expectBackupHeaders(res);

		const { extractDir, manifest } = await extractResponse(res, "empty-body");
		expect(manifest.formatVersion).toBe(BACKUP_FORMAT_VERSION);
		expect(manifest.kind).toBe("full");
		expect(manifest.vtVersion).toBe(getCurrentVersion());
		expect(manifest.sourcePlatform).toBe(process.platform);
		expect(manifest.secretsIncluded).toBe(false);
		expect(manifest.tracesIncluded).toBe(false);
		const paths = new Set(manifest.entries.map((entry) => entry.path));
		expect(paths.has("characters/mira.json")).toBe(true);
		expect(paths.has("vibe-tavern.db")).toBe(true);
		expect(paths.has("manifest.json")).toBe(false);

		// Manifest sizes and checksums verify against the extracted files.
		for (const entry of manifest.entries) {
			const bytes = await readFile(join(extractDir, ...entry.path.split("/")));
			expect(entry.size).toBe(bytes.byteLength);
			expect(entry.sha256).toBe(sha256Hex(bytes));
		}

		// Secrets off: the seeded key is NULL in the snapshot.
		expect(snapshotApiKey(extractDir)).toBeNull();
	});

	it("carries explicit options from the JSON body through to the snapshot", async () => {
		const res = await app.request("/api/backup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ secretsIncluded: true, tracesIncluded: true }),
		});
		expectBackupHeaders(res);

		const { extractDir, manifest } = await extractResponse(res, "explicit-on");
		expect(manifest.secretsIncluded).toBe(true);
		expect(manifest.tracesIncluded).toBe(true);
		expect(snapshotApiKey(extractDir)).toBe(API_KEY);
	});

	it("honours an explicit both-off JSON body exactly like the empty-body default", async () => {
		const res = await app.request("/api/backup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ secretsIncluded: false, tracesIncluded: false }),
		});
		expectBackupHeaders(res);
		const { extractDir, manifest } = await extractResponse(res, "explicit-off");
		expect(manifest.secretsIncluded).toBe(false);
		expect(manifest.tracesIncluded).toBe(false);
		expect(snapshotApiKey(extractDir)).toBeNull();
	});

	it("rejects a malformed JSON body as a named validation error", async () => {
		const res = await app.request("/api/backup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{not json at all",
		});
		expect(res.status).toBe(400);
		const payload = (await res.json()) as { error: { kind: string; message: string } };
		expect(payload.error.kind).toBe("Validation");
		expect(payload.error.message).toContain("must be JSON");
	});

	it("rejects a wrong-shape JSON body with the schema issues named", async () => {
		const res = await app.request("/api/backup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ secretsIncluded: "yes-please" }),
		});
		expect(res.status).toBe(400);
		const payload = (await res.json()) as { error: { kind: string; message: string; details?: { issues?: unknown[] } } };
		expect(payload.error.kind).toBe("Validation");
		expect(payload.error.message).toContain("Invalid backup request");
		expect(Array.isArray(payload.error.details?.issues)).toBe(true);
	});

	it("refuses an unknown body key by name instead of silently dropping it", async () => {
		// The create schema is strict like every sibling in backup-schema.ts:
		// a body key beyond the two checkboxes is a client bug, so the refusal
		// must name the key (zod's unrecognized_keys issue), never accept the
		// request with the field stripped off.
		const res = await app.request("/api/backup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ secretsIncluded: false, tracesIncluded: false, unknownOption: true }),
		});
		expect(res.status).toBe(400);
		const payload = (await res.json()) as { error: { kind: string; message: string; details?: { issues?: unknown[] } } };
		expect(payload.error.kind).toBe("Validation");
		expect(payload.error.message).toContain("Invalid backup request");
		expect(JSON.stringify(payload.error.details?.issues)).toContain("unknownOption");
	});

	it("accepts each of the four documented checkbox combinations", async () => {
		for (const secretsIncluded of [false, true]) {
			for (const tracesIncluded of [false, true]) {
				const res = await app.request("/api/backup", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ secretsIncluded, tracesIncluded }),
				});
				expectBackupHeaders(res);
				// Drain the archive stream to completion: the service deletes
				// its temp snapshot when the body is fully read (the
				// aborted-download test below pins that contract).
				await res.arrayBuffer();
			}
		}
	});

	it("leaves no temp snapshot behind when the download is aborted mid-stream", async () => {
		const res = await app.request("/api/backup", { method: "POST" });
		const reader = res.body!.getReader();
		await reader.read();
		await reader.read();
		await reader.cancel();
		// The cancel path unlinks the temp snapshot asynchronously — read the
		// terminal state on disk with a bounded poll instead of racing the
		// unlink right after cancel().
		let leftovers: string[] = [];
		for (let attempt = 0; attempt < 100; attempt++) {
			leftovers = (await readdir(join(dataDir, "backups"))).filter((name) => name.startsWith(".tmp-"));
			if (leftovers.length === 0) break;
			await Bun.sleep(10);
		}
		expect(leftovers).toEqual([]);
	});

	it("passes through the production compression middleware untouched", async () => {
		// The real app pipeline (compress() on *): application/zip is not a
		// compressible content type, so the response must carry no
		// Content-Encoding and the archive bytes must survive intact.
		const productionApp = await createApp({ runtime: makeRuntimeApi({ backup: new BackupAdapter({ stores, dataDir }) }) });
		const res = await productionApp.request("/api/backup", {
			method: "POST",
			headers: { "Accept-Encoding": "gzip" },
		});
		expect(res.headers.get("Content-Encoding")).toBeNull();
		expect(res.headers.get("Content-Type")).toBe("application/zip");
		const { manifest } = await extractResponse(res, "compression");
		expect(manifest.secretsIncluded).toBe(false);
		expect(manifest.entries.length).toBeGreaterThan(0);
	});
});
