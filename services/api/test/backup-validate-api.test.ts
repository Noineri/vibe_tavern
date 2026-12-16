// hygiene:allow-abs-path-inputs — absolute paths are zip-slip ATTACK inputs
// carried by hostile archives and passed to the validator, never loaded.
/**
 * BR-5 validation — the ROUTE tests (stage 3): POST /api/backup/upload/validate
 * through the real error mapping (the backup-upload-api.test.ts construction:
 * real stores, real adapter, `new Hono()` with the backup routes, the shared
 * DomainError → JSON mapping, `app.request(...)`).
 *
 * The wire contract pinned here: the upload id travels in the JSON body;
 * `Cache-Control: no-store` on every response; the 200 body is exactly the
 * preview — VT version, date, counts per entity, `secretsIncluded`,
 * `tracesIncluded`, droppedEntries — with the server-side staging facts
 * (extractionDir, dbFile, rootPrefix, the parsed manifest) OFF the wire; and
 * every one of the validator's refusal reasons surfaces through the route as
 * its named DomainError with the mapped status — including a hostile body id
 * (refused by the validator's staging-layout guard) and every content refusal
 * a crafted staged archive can provoke.
 *
 * Archives are staged THROUGH the routes (start → chunk → complete), so
 * validation reads exactly what BR-4's wire produces. The manifest-archive
 * fixtures fork the hostile-builder helpers from the stage-1 suite
 * (backup-validator.test.ts) with fork headers on both sides.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { Database } from "bun:sqlite";
import { zipSync, Zip, ZipDeflate } from "fflate";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { createBackupRoutes } from "../src/api/routes/backup.js";
import { extractArchive } from "../src/server/archive-extract.js";
import { __resetRestoreProgressForTests } from "../src/domain/backup/restore-progress.js";
import { stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { getCurrentVersion } from "../src/server/updater.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VALIDATE_URL = "/api/backup/upload/validate";

interface ErrorEnvelope {
	error: { kind: string; message: string; resource?: string; details?: Record<string, unknown> };
}

let dataRoot = "";
let dataDir = "";
let stores: StoreContainer;
let app: Hono;
let artifactCounter = 0;

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

async function exists(path: string): Promise<boolean> {
	return await stat(path).then(() => true, () => false);
}

async function errorEnvelope(res: Response): Promise<ErrorEnvelope> {
	return (await res.json()) as ErrorEnvelope;
}

function expectNoStore(res: Response): void {
	expect(res.headers.get("Cache-Control")).toBe("no-store");
}

/** The bytes of one freshly created backup (POST /api/backup, both off). */
async function createBackupBytes(): Promise<Uint8Array> {
	const res = await app.request("/api/backup", { method: "POST" });
	expect(res.status).toBe(200);
	return new Uint8Array(await res.arrayBuffer());
}

/** Extract an archive into the artifact tree; returns the extraction dir. */
async function extractInto(archiveBytes: Uint8Array): Promise<string> {
	artifactCounter += 1;
	const zipPath = join(dataRoot, "artifacts", `archive-${artifactCounter}.zip`);
	const extractDir = join(dataRoot, "artifacts", `extracted-${artifactCounter}`);
	await mkdir(join(dataRoot, "artifacts"), { recursive: true });
	await writeFile(zipPath, archiveBytes);
	await extractArchive(zipPath, extractDir);
	return extractDir;
}

/** Start → chunk → complete through the routes — the production upload path. */
async function stageThroughRoutes(bytes: Uint8Array): Promise<string> {
	const startRes = await app.request("/api/backup/upload", { method: "POST" });
	expect(startRes.status).toBe(200);
	const { uploadId } = (await startRes.json()) as { uploadId: string };
	expect(uploadId).toMatch(UUID_PATTERN);
	const chunkRes = await app.request(`/api/backup/upload/${uploadId}/chunk?index=0&offset=0`, {
		method: "POST",
		body: bytes,
	});
	expect(chunkRes.status).toBe(200);
	const completeRes = await app.request(`/api/backup/upload/${uploadId}/complete`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ size: bytes.byteLength, sha256: sha256Hex(bytes) }),
	});
	expect(completeRes.status).toBe(200);
	return uploadId;
}

/** Stage bytes, then POST validate; returns the raw response. */
async function stageAndValidate(bytes: Uint8Array): Promise<Response> {
	const uploadId = await stageThroughRoutes(bytes);
	return await app.request(VALIDATE_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ uploadId }),
	});
}

/** POST validate with a hand-made body. */
async function validateBody(body: unknown): Promise<Response> {
	return await app.request(VALIDATE_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

// fork #1 of services/api/test/backup-validator.test.ts (manifestJson,
// zipWithDuplicateEntries — the hostile-archive fixture builders; the source
// file's header carries the fork count per the fork-count rule).
function manifestJson(params: {
	entries: ReadonlyArray<{ path: string; bytes: Uint8Array }>;
	formatVersion?: number;
	lastMigrationCreatedAt?: number | null;
	/** The one entry whose sha256 becomes 64 zeros — a valid shape, wrong value. */
	wrongShaFor?: string;
}): Uint8Array {
	const manifest = {
		formatVersion: params.formatVersion ?? 1,
		kind: "full",
		vtVersion: getCurrentVersion(),
		lastMigrationCreatedAt: params.lastMigrationCreatedAt === undefined ? null : params.lastMigrationCreatedAt,
		appliedMigrationCount: 1,
		createdAt: "2026-12-04T10:00:00.000Z",
		sourcePlatform: "test",
		secretsIncluded: false,
		tracesIncluded: false,
		entries: params.entries.map((entry) => ({
			path: entry.path,
			size: entry.bytes.byteLength,
			sha256: entry.path === params.wrongShaFor ? "0".repeat(64) : sha256Hex(entry.bytes),
		})),
		skippedEntries: [],
	};
	return encode(JSON.stringify(manifest));
}

/** A zip whose central directory carries the SAME entry name twice — a JS
 *  object literal cannot express that, so the streaming fflate writer is
 *  used directly (fork #1, see above). */
function zipWithDuplicateEntries(entries: ReadonlyArray<{ path: string; bytes: Uint8Array }>): Uint8Array {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const zip = new Zip((err, data, final) => {
		if (err !== null) throw err;
		if (data.length > 0) {
			const copy = new Uint8Array(data);
			chunks.push(copy);
			total += copy.byteLength;
		}
		if (final === true) {
			// Emitted synchronously by the sync ZipDeflate streams below.
		}
	});
	for (const entry of entries) {
		const stream = new ZipDeflate(entry.path, { level: 6 });
		zip.add(stream);
		stream.push(entry.bytes, true);
	}
	zip.end();
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-validate-api-"));
	dataDir = join(dataRoot, "data");
	await mkdir(dataDir, { recursive: true });
	stores = await createStoreContainer(join(dataDir, "vibe-tavern.db"), dataDir);
	await stores.providers.create({
		name: "Validate Route Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: "sk-vt-validate-route-KEY",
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
		.route("/", createBackupRoutes(adapter));
});

// The progress record (OF-13) is process-global: the validate route's
// adapter begins and ends it around every call, and the reset is the belt
// the shared api-suite process needs.
afterEach(() => {
	__resetRestoreProgressForTests();
});
afterAll(() => {
	__resetRestoreProgressForTests();
});

describe("POST /api/backup/upload/validate — the preparation's progress facts (OF-13)", () => {
	const PROGRESS_URL = "/api/backup/restore/progress";

	/** A parking adapter: its volume probe parks the FIRST room ask — the
	 *  incoming validation's extraction — so the validating facts are the
	 *  progress route's answer to a concurrent poll. */
	function parkingAppWith(): { app: Hono; release: () => void; probes: () => number } {
		let probes = 0;
		let release: () => void = () => {};
		const parked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const adapter = new BackupAdapter({
			stores,
			dataDir,
			statFree: async () => {
				probes += 1;
				if (probes === 1) await parked;
				return Number.MAX_SAFE_INTEGER;
			},
		});
		const parking = new Hono()
			.onError((error, c) => {
				if (isDomainError(error)) {
					return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
				}
				return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
			})
			.route("/", createBackupRoutes(adapter));
		return { app: parking, release, probes: () => probes };
	}

	it("the validating facts ride the progress route while a validation runs — the mode is null", async () => {
		const archiveBytes = await createBackupBytes();
		const uploadId = await stageThroughRoutes(archiveBytes);
		const parking = parkingAppWith();
		const held = parking.app.request(VALIDATE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId }),
		});
		for (let turn = 0; turn < 200 && parking.probes() === 0; turn++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		expect(parking.probes()).toBeGreaterThanOrEqual(1);

		const progressRes = await parking.app.request(PROGRESS_URL, { method: "GET" });
		expect(progressRes.status).toBe(200);
		expect(progressRes.headers.get("Cache-Control")).toBe("no-store");
		expect(await progressRes.json()).toEqual({
			active: true,
			staged: false,
			operation: "upload",
			mode: null,
			phase: "validating",
			elapsedMs: expect.any(Number),
			steps: [
				{ step: "extract", state: "running", repeated: false, share: null },
				{ step: "checks", state: "waiting", repeated: false, share: null },
				{ step: "database", state: "waiting", repeated: false, share: null },
				{ step: "merge-analysis", state: "waiting", repeated: false, share: null },
			],
		});

		// Released, the validation completes: the route answers inactive —
		// the preview is on screen, no preparation is running.
		parking.release();
		const heldResponse = await held;
		expect(heldResponse.status).toBe(200);
		const settled = await parking.app.request(PROGRESS_URL, { method: "GET" });
		expect(await settled.json()).toEqual({
			active: false,
			staged: false,
			operation: null,
			mode: null,
			phase: null,
			elapsedMs: null,
			steps: [],
		});
	});

	it("a refused validation leaves no record — the route answers inactive", async () => {
		const res = await app.request(VALIDATE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId: "00000000-0000-4000-8000-000000000000" }),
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
	});
});

describe("POST /api/backup/upload/validate — green path", () => {
	/**
	 * SU-12/A3's measured class, at these two green-path cases: each creates
	 * a FULL backup through the route, extracts it, and validates it IN
	 * FULL — the BR-7 merge analysis included (real migrations plus the two
	 * storage passes over a copy). Measured 1.3 s idle, 3.9 s under a
	 * parallel load; crossing bun's 5 s per-test default is load timing,
	 * not a hang (measured while the RV-5b pins landed beside them). The
	 * explicit generous timeout is the same remedy restore-stage.test.ts
	 * applies — no assertion changes.
	 */
	const SLOW_TEST_TIMEOUT_MS = 30_000;

	it("validates a staged manifest archive and returns exactly the preview, no staging facts", async () => {
		const archiveBytes = await createBackupBytes();
		const uploadId = await stageThroughRoutes(archiveBytes);

		const res = await app.request(VALIDATE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId }),
		});
		expect(res.status).toBe(200);
		expectNoStore(res);
		const preview = (await res.json()) as Record<string, unknown>;
		// RV-0: the per-request direct-local fact rides the preview — the
		// section's confirm warns from it when the restore was confirmed from
		// another device. This test app carries no remote-address middleware,
		// so the ONE predicate's conservative not-local answer stands.
		expect(Object.keys(preview).sort()).toEqual(
			["createdAt", "directLocal", "droppedEntries", "entityCounts", "mergeAnalysis", "secretsIncluded", "tracesIncluded", "vtVersion"],
		);
		expect(preview.directLocal).toBe(false);
		expect(preview.vtVersion).toBe(getCurrentVersion());
		expect(typeof preview.createdAt).toBe("string");
		expect(preview.secretsIncluded).toBe(false);
		expect(preview.tracesIncluded).toBe(false);
		const counts = preview.entityCounts as Record<string, number>;
		expect(counts.provider_profiles).toBe(1);
		expect(counts.characters).toBe(0);
		// BR-7: the merge analysis rides the same preview. A backup of THIS
		// install against THIS install is all identical, zero conflicts.
		const merge = preview.mergeAnalysis as Record<string, { new: number; identical: number; conflict: number }>;
		expect(merge.provider_profiles).toEqual({ new: 0, identical: 1, conflict: 0 });
		expect(merge.characters).toEqual({ new: 0, identical: 0, conflict: 0 });
		const dropped = preview.droppedEntries as ReadonlyArray<{ path: string; reason: string }>;
		expect(dropped.map((entry) => entry.path)).toContain("manifest.json");
	}, SLOW_TEST_TIMEOUT_MS);

	it("validates a staged legacy data-dir zip: unknown version and date, may-contain flags", async () => {
		// Real snapshot bytes: create → extract, then repack as a bare legacy
		// zip under one top-level folder (the plan's legacy input).
		const archiveBytes = await createBackupBytes();
		const extractDir = await extractInto(archiveBytes);
		const dbBytes = new Uint8Array(await readFile(join(extractDir, "vibe-tavern.db")));
		const legacyZip = zipSync({
			"data/vibe-tavern.db": dbBytes,
			"data/characters/note.json": encode('{"note":"legacy"}'),
		});

		const res = await stageAndValidate(legacyZip);
		expect(res.status).toBe(200);
		expectNoStore(res);
		const preview = (await res.json()) as Record<string, unknown>;
		expect(preview.vtVersion).toBeNull();
		expect(preview.createdAt).toBeNull();
		expect(preview.secretsIncluded).toBe(true);
		expect(preview.tracesIncluded).toBe(true);
		const counts = preview.entityCounts as Record<string, number>;
		expect(counts.provider_profiles).toBe(1);
		// A legacy zip claims nothing about secrets, so the may-contain
		// direction rules the analysis: the keys-off snapshot's nulled key IS a
		// difference against the live install's key — the honest conflict.
		const merge = preview.mergeAnalysis as Record<string, { new: number; identical: number; conflict: number }>;
		expect(merge.provider_profiles).toEqual({ new: 0, identical: 0, conflict: 1 });
		const dropped = preview.droppedEntries as unknown[];
		expect(dropped).toEqual([]);
	}, SLOW_TEST_TIMEOUT_MS);
});

describe("POST /api/backup/upload/validate — malformed bodies", () => {
	it("refuses an empty body object", async () => {
		const res = await validateBody({});
		expect(res.status).toBe(400);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("Validation");
	});

	it("refuses a non-string uploadId", async () => {
		const res = await validateBody({ uploadId: 123 });
		expect(res.status).toBe(400);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("Validation");
	});

	it("refuses extra body keys (strict)", async () => {
		const res = await validateBody({ uploadId: randomUUID(), extra: true });
		expect(res.status).toBe(400);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("Validation");
	});

	it("refuses a non-JSON body", async () => {
		const res = await app.request(VALIDATE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "not-json-at-all",
		});
		expect(res.status).toBe(400);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("Validation");
	});
});

describe("POST /api/backup/upload/validate — every refusal reason", () => {
	async function expectRefusal(bytes: Uint8Array, status: number, reason: string): Promise<ErrorEnvelope> {
		const res = await stageAndValidate(bytes);
		expect(res.status).toBe(status);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind === "Unprocessable" || payload.error.kind === "Validation" || payload.error.kind === "NotFound").toBe(true);
		expect(payload.error.details?.reason).toBe(reason);
		return payload;
	}

	it("refuses a hostile body id via the staging-layout guard (invalid_staging_path)", async () => {
		const res = await validateBody({ uploadId: "../../evil" });
		expect(res.status).toBe(400);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("Validation");
		expect(payload.error.details?.reason).toBe("invalid_staging_path");
		// Nothing was extracted anywhere outside staging.
		expect(await exists(join(dataDir, "evil"))).toBe(false);
	});

	it("refuses an unknown upload (unknown_upload, 404)", async () => {
		const res = await validateBody({ uploadId: randomUUID() });
		expect(res.status).toBe(404);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("NotFound");
		expect(payload.error.details?.reason).toBe("unknown_upload");
	});

	it("refuses an archive that is not a backup (not_a_backup)", async () => {
		const bytes = zipSync({ "readme.txt": encode("just files"), "photos/cat.png": new Uint8Array([1, 2, 3]) });
		await expectRefusal(bytes, 422, "not_a_backup");
	});

	it("refuses a traversal entry (unsafe_entry) and writes nothing outside", async () => {
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		const bytes = zipSync({
			"vibe-tavern.db": dbBytes,
			"manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: dbBytes }] }),
			"../escaped.txt": encode("pwned"),
		});
		const payload = await expectRefusal(bytes, 422, "unsafe_entry");
		expect(await exists(join(dataRoot, "escaped.txt"))).toBe(false);
		expect(payload.error.details?.actualSize).toBeUndefined();
	});

	it("refuses duplicate entry names (duplicate_entry)", async () => {
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		const bytes = zipWithDuplicateEntries([
			{ path: "manifest.json", bytes: manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: dbBytes }] }) },
			{ path: "vibe-tavern.db", bytes: dbBytes },
			{ path: "manifest.json", bytes: encode('{"manifest":"impostor"}') },
		]);
		await expectRefusal(bytes, 422, "duplicate_entry");
	});

	it("refuses a structurally broken archive (corrupt_archive)", async () => {
		// A valid zip cut in half starts like a zip — the file's first bytes
		// carry a zip signature — but has no end record, so the reader refuses
		// it without a code; the mapping to the named corrupt_archive refusal
		// is the validator's, and a hostile truncated archive must be a named
		// 422, never a 500. (Every cut of a real zip reaches the end records
		// wherever it falls and answers this pin's corrupt_archive; bytes that
		// never were a zip at all answer not_a_backup, see the pin below.)
		const valid = zipSync({ "vibe-tavern.db": encode("a small payload that compresses into a few bytes") });
		const truncated = valid.slice(0, Math.floor(valid.byteLength / 2));
		await expectRefusal(truncated, 422, "corrupt_archive");
	});

	it("refuses plain non-archive bytes as not a backup (not_a_backup)", async () => {
		await expectRefusal(encode("definitely not a zip file, just text"), 422, "not_a_backup");
	});

	it("refuses an empty file as not a backup (not_a_backup)", async () => {
		// An empty body cannot ride the production upload path — the chunk
		// route refuses it (400) before anything is staged, its own contract —
		// so the file is placed into the staging layout directly, exactly
		// where a completed zero-byte upload would sit.
		const uploadId = randomUUID();
		const archivePath = stagedUploadArchivePath(dataDir, uploadId);
		await mkdir(dirname(archivePath), { recursive: true });
		await writeFile(archivePath, new Uint8Array(0));

		const res = await validateBody({ uploadId });
		expect(res.status).toBe(422);
		const payload = await errorEnvelope(res);
		expect(payload.error.details?.reason).toBe("not_a_backup");
	});

	it("refuses a manifest of the wrong shape (invalid_manifest)", async () => {
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		// A non-numeric formatVersion, hand-built: the hostile value cannot ride
		// the typed fixture helper, so the wrong-shape manifest is a literal.
		const badManifest = encode(JSON.stringify({
			formatVersion: "two",
			kind: "full",
			vtVersion: getCurrentVersion(),
			lastMigrationCreatedAt: null,
			appliedMigrationCount: 1,
			createdAt: "2026-12-04T10:00:00.000Z",
			sourcePlatform: "test",
			secretsIncluded: false,
			tracesIncluded: false,
			entries: [{ path: "vibe-tavern.db", size: dbBytes.byteLength, sha256: sha256Hex(dbBytes) }],
			skippedEntries: [],
		}));
		const bytes = zipSync({ "vibe-tavern.db": dbBytes, "manifest.json": badManifest });
		await expectRefusal(bytes, 422, "invalid_manifest");
	});

	it("refuses a newer manifest formatVersion (newer_format_version)", async () => {
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		const bytes = zipSync({
			"vibe-tavern.db": dbBytes,
			"manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: dbBytes }], formatVersion: 2 }),
		});
		await expectRefusal(bytes, 422, "newer_format_version");
	});

	it("refuses an archive file the manifest does not list (unlisted_entry)", async () => {
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		const bytes = zipSync({
			"vibe-tavern.db": dbBytes,
			"characters/smuggled.json": encode('{"unlisted":true}'),
			"manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: dbBytes }] }),
		});
		const payload = await expectRefusal(bytes, 422, "unlisted_entry");
		expect(payload.error.details?.path).toBe("characters/smuggled.json");
	});

	it("refuses a manifest entry missing from the archive (missing_entry)", async () => {
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		const bytes = zipSync({
			"vibe-tavern.db": dbBytes,
			"manifest.json": manifestJson({
				entries: [
					{ path: "vibe-tavern.db", bytes: dbBytes },
					{ path: "characters/ghost.json", bytes: encode("promised but absent") },
				],
			}),
		});
		const payload = await expectRefusal(bytes, 422, "missing_entry");
		expect(payload.error.details?.path).toBe("characters/ghost.json");
	});

	it("refuses a checksum mismatch and names the entry (checksum_mismatch)", async () => {
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		const noteBytes = encode('{"note":"checksum target"}');
		const bytes = zipSync({
			"vibe-tavern.db": dbBytes,
			"characters/note.json": noteBytes,
			"manifest.json": manifestJson({
				entries: [
					{ path: "vibe-tavern.db", bytes: dbBytes },
					{ path: "characters/note.json", bytes: noteBytes },
				],
				wrongShaFor: "characters/note.json",
			}),
		});
		await expectRefusal(bytes, 422, "checksum_mismatch");
	});

	it("refuses a manifest archive without a database snapshot (db_missing)", async () => {
		const noteBytes = encode('{"note":"the only real file"}');
		const bytes = zipSync({
			"characters/note.json": noteBytes,
			"manifest.json": manifestJson({ entries: [{ path: "characters/note.json", bytes: noteBytes }] }),
		});
		await expectRefusal(bytes, 422, "db_missing");
	});

	it("refuses a corrupt database after its checksums pass (corrupt_db)", async () => {
		const garbage = encode("definitely not a SQLite database, just text");
		const bytes = zipSync({
			"vibe-tavern.db": garbage,
			"manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: garbage }] }),
		});
		await expectRefusal(bytes, 422, "corrupt_db");
	});

	it("refuses a migration journal without a created_at column as corrupt_db, never a 500 (BR-6b/C)", async () => {
		// The schema comparison's query has its own refusal: a journal table
		// whose created_at column is gone makes the query throw a raw
		// SQLiteError, and that must surface through the route as the named
		// corrupt_db envelope — the named 422, never an unnamed 500.
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		const brokenPath = join(dataRoot, "artifacts", "journal-no-createdat-route.db");
		await writeFile(brokenPath, dbBytes);
		const writeDb = new Database(brokenPath);
		try {
			writeDb.run("ALTER TABLE __drizzle_migrations DROP COLUMN created_at");
		} finally {
			writeDb.close();
		}
		const brokenBytes = new Uint8Array(await readFile(brokenPath));
		const bytes = zipSync({
			"vibe-tavern.db": brokenBytes,
			"manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: brokenBytes }] }),
		});
		const payload = await expectRefusal(bytes, 422, "corrupt_db");
		expect(typeof payload.error.details?.detail).toBe("string");
	});

	it("refuses a schema newer than the running install (schema_newer) with both sides of the comparison", async () => {
		const dbBytes = new Uint8Array(await readFile(join(await extractInto(await createBackupBytes()), "vibe-tavern.db")));
		const runningLast = (stores.db.$client
			.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
			.get() as { created_at: number }).created_at;
		const fabricatedAt = runningLast + 3_600_000;
		const fabricatedPath = join(dataRoot, "artifacts", "fabricated-newer-route.db");
		await writeFile(fabricatedPath, dbBytes);
		const writeDb = new Database(fabricatedPath);
		try {
			writeDb.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", ["fabricated-newer-route", fabricatedAt]);
		} finally {
			writeDb.close();
		}
		const fabricatedBytes = new Uint8Array(await readFile(fabricatedPath));
		const bytes = zipSync({
			"vibe-tavern.db": fabricatedBytes,
			"manifest.json": manifestJson({
				entries: [{ path: "vibe-tavern.db", bytes: fabricatedBytes }],
				lastMigrationCreatedAt: fabricatedAt,
			}),
		});
		const payload = await expectRefusal(bytes, 422, "schema_newer");
		expect(payload.error.details?.backupLastMigrationCreatedAt).toBe(fabricatedAt);
		expect(payload.error.details?.runningLastMigrationCreatedAt).toBe(runningLast);
	});
});

// RV-5b (wave 9 item 5, second half): the storage refusal at the wire. The
// probe seam rides the adapter's deps, so the route boundary stays the real
// one — staging through BR-4's routes, validation through the real
// validator — and only the volume's answer is the test's to inject.
describe("POST /api/backup/upload/validate — the storage refusal (RV-5b)", () => {
	it("a volume without room answers the named Storage envelope (507) with the reason and the comparison", async () => {
		const archiveBytes = await createBackupBytes();
		const uploadId = await stageThroughRoutes(archiveBytes);

		const refusingAdapter = new BackupAdapter({ stores, dataDir, statFree: async () => 0 });
		const refusingApp = new Hono()
			.onError((error, c) => {
				// The shared DomainError → JSON mapping, exactly as production.
				if (isDomainError(error)) {
					return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
				}
				return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
			})
			.route("/", createBackupRoutes(refusingAdapter));

		const res = await refusingApp.request(VALIDATE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId }),
		});
		expect(res.status).toBe(507);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("Storage");
		expect(payload.error.details?.reason).toBe("insufficient_space");
		expect(typeof payload.error.details?.requiredBytes).toBe("number");
		expect(payload.error.details?.freeBytes).toBe(0);
		// The refused archive's extraction is gone — the upload dir holds only
		// BR-4's staged archive.
		const uploadDir = join(dataDir, "backups", "staging", uploadId);
		expect((await readdir(uploadDir)).sort()).toEqual(["archive.vtbackup"]);
	});
});
