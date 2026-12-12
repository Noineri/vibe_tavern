/**
 * BR-4 chunked upload — the ROUTE tests (stage 3): start / chunk / complete
 * through the real error mapping over a temp data dir (the backup-api.test.ts
 * construction: real stores, `new Hono()` with the backup routes, the shared
 * DomainError → JSON mapping, `app.request(...)`), plus the plan's runtime
 * limit re-pin on a loopback `Bun.serve({ port: 0 })` — the ONE server a test
 * may start, closed in afterAll.
 *
 * Pinned here, at the wire: start returns ONLY the server-issued id (staging
 * paths stay server-side); a chunk's raw bytes land at its declared offset
 * and the response reports the staged size; a stale offset is a named 409
 * carrying the current size — and the client resumes from exactly there; a
 * checksum or size mismatch at complete is a named 422 that removes the
 * staged upload; a hostile upload id is refused before any path is built;
 * malformed metadata is a named validation error; the per-chunk ceiling is
 * ours, the 128 MB request cap is the RUNTIME's (exactly at the limit the
 * request reaches our route and gets our named ceiling rejection; one byte
 * over is Bun's empty-bodied 413 — the server-wide limit is NOT raised); and
 * the same bytes in chunks upload end-to-end through the real app.
 *
 * The > 128 MB bodies are streamed from generators and the upload bytes exist
 * only as generated 8 MiB pieces (deterministic LCG) — never materialized.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { createBackupRoutes } from "../src/api/routes/backup.js";
import { createApp } from "../src/server/app-factory.js";
import { MAX_UPLOAD_CHUNK_BYTES } from "../src/domain/backup/upload-staging.js";
import { STAGING_SPACE_MARGIN_BYTES } from "../src/domain/backup/storage-errors.js";
import { domainErrorToJson, httpStatusForDomainError, isDomainError } from "../src/shared/errors.js";
import { makeRuntimeApi } from "./routes-test-builders.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Bun's default request-body cap — the limit this file re-pins. */
const BUN_DEFAULT_BODY_LIMIT = 128 * 1024 * 1024;
const CHUNK_PIECE_BYTES = 8 * 1024 * 1024;
const CHUNK_PIECE_COUNT = 17; // 136 MiB total — above the runtime cap

interface ErrorEnvelope {
	error: { kind: string; message: string; resource?: string; details?: Record<string, unknown> };
}

let dataRoot = "";
let dataDir = "";
let stores: StoreContainer;
let app: Hono;
let loopback: Bun.Server<undefined> | null = null;

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Deterministic bytes (standard 32-bit LCG, no Math.random). */
function makeChunkBytes(seed: number, length: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(length);
	let state = seed >>> 0;
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		bytes[i] = state >>> 24;
	}
	return bytes;
}

/** A body stream of `total` zero bytes in bounded pieces — never materialized. */
function zeroBodyStream(total: number, piece: number): ReadableStream<Uint8Array> {
	let sent = 0;
	return new ReadableStream<Uint8Array>({
		pull(controller) {
			if (sent >= total) {
				controller.close();
				return;
			}
			const size = Math.min(piece, total - sent);
			controller.enqueue(new Uint8Array(size));
			sent += size;
		},
	});
}

async function errorEnvelope(res: Response): Promise<ErrorEnvelope> {
	return (await res.json()) as ErrorEnvelope;
}

function expectNoStore(res: Response): void {
	expect(res.headers.get("Cache-Control")).toBe("no-store");
}

function uploadDirOf(uploadId: string): string {
	return join(dataDir, "backups", "staging", uploadId);
}

function archiveOf(uploadId: string): string {
	return join(uploadDirOf(uploadId), "archive.vtbackup");
}

async function exists(path: string): Promise<boolean> {
	return await stat(path).then(() => true, () => false);
}

/** Start one upload through the route; returns its server-issued id. */
async function startUpload(): Promise<string> {
	const res = await app.request("/api/backup/upload", { method: "POST" });
	expect(res.status).toBe(200);
	const payload = (await res.json()) as { uploadId: string };
	expect(payload.uploadId).toMatch(UUID_PATTERN);
	return payload.uploadId;
}

/** POST one chunk through the in-process app. */
async function postChunk(uploadId: string, index: number, offset: number, body: Uint8Array): Promise<Response> {
	return await app.request(
		`/api/backup/upload/${uploadId}/chunk?index=${index}&offset=${offset}`,
		{ method: "POST", body },
	);
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-upload-api-"));
	dataDir = join(dataRoot, "data");
	await mkdir(dataDir, { recursive: true });
	// FILE-backed store — the adapter's constructor dep (uploads never touch
	// the DB; no seeds needed).
	stores = await createStoreContainer(join(dataDir, "vibe-tavern.db"), dataDir);

	const adapter = new BackupAdapter({ stores, dataDir });
	app = new Hono()
		.onError((error, c) => {
			// The shared DomainError → JSON mapping, exactly as production
			// (hono's status union vs the helper's plain number — the Response
			// object form, per backup-api.test.ts).
			if (isDomainError(error)) {
				return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
			}
			return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
		})
		.route("/", createBackupRoutes(adapter));
});

afterAll(async () => {
	// The ONE server a test may start — port 0, closed here even if the test
	// failed mid-way.
	if (loopback !== null) loopback.stop(true);
	// No manual rm — the wrapper's TEMP sweep and the closeAllDbs sweep own
	// the `vt-` root.
});

describe("POST /api/backup/upload — start", () => {
	it("issues a server-issued id and creates the staging directory, no-store", async () => {
		const res = await app.request("/api/backup/upload", { method: "POST" });
		expect(res.status).toBe(200);
		expectNoStore(res);
		const payload = (await res.json()) as { uploadId: string };
		expect(payload.uploadId).toMatch(UUID_PATTERN);
		// Only the id is on the wire — staging paths stay server-side.
		expect(Object.keys(payload)).toEqual(["uploadId"]);
		expect(await exists(uploadDirOf(payload.uploadId))).toBe(true);
		expect(await exists(archiveOf(payload.uploadId))).toBe(false);
	});

	it("accepts an explicit empty-JSON body and rejects a wrong-shape one", async () => {
		const ok = await app.request("/api/backup/upload", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: "{}",
		});
		expect(ok.status).toBe(200);

		const bad = await app.request("/api/backup/upload", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uploadId: "client-chosen" }),
		});
		expect(bad.status).toBe(400);
		const payload = await errorEnvelope(bad);
		expect(payload.error.kind).toBe("Validation");
	});
});

describe("POST /api/backup/upload/:id/chunk", () => {
	it("appends raw bytes at the declared offset and reports the staged size", async () => {
		const uploadId = await startUpload();
		const first = makeChunkBytes(11, 100);
		const res = await postChunk(uploadId, 0, 0, first);
		expect(res.status).toBe(200);
		expectNoStore(res);
		expect((await res.json()) as { stagedBytes: number }).toEqual({ stagedBytes: 100 });
		expect(new Uint8Array(await readFile(archiveOf(uploadId)))).toEqual(first);

		const second = makeChunkBytes(12, 50);
		const secondRes = await postChunk(uploadId, 1, 100, second);
		expect(secondRes.status).toBe(200);
		expect((await secondRes.json()) as { stagedBytes: number }).toEqual({ stagedBytes: 150 });
		const onDisk = new Uint8Array(await readFile(archiveOf(uploadId)));
		expect(onDisk.byteLength).toBe(150);
		expect(onDisk.slice(0, 100)).toEqual(first);
		expect(onDisk.slice(100)).toEqual(second);
	});

	it("a stale offset is a named Conflict carrying the current size — and the client resumes from there", async () => {
		const uploadId = await startUpload();
		const first = makeChunkBytes(21, 100);
		await postChunk(uploadId, 0, 0, first);
		const second = makeChunkBytes(22, 80);

		const stale = await postChunk(uploadId, 7, 0, second);
		expect(stale.status).toBe(409);
		const payload = await errorEnvelope(stale);
		expect(payload.error.kind).toBe("Conflict");
		expect(payload.error.details?.reason).toBe("offset_mismatch");
		expect(payload.error.details?.currentSize).toBe(100);
		expect(payload.error.details?.declaredOffset).toBe(0);
		// Nothing was appended by the stale attempt.
		expect(new Uint8Array(await readFile(archiveOf(uploadId)))).toEqual(first);

		// Resume exactly at the reported size — the stale index is harmless.
		const resumed = await postChunk(uploadId, 1, 100, second);
		expect(resumed.status).toBe(200);
		const completed = await app.request(`/api/backup/upload/${uploadId}/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ size: 180, sha256: sha256Hex(new Uint8Array([...first, ...second])) }),
		});
		expect(completed.status).toBe(200);
	});

	it("malformed metadata is a named validation error with schema issues", async () => {
		const uploadId = await startUpload();
		const missing = await app.request(`/api/backup/upload/${uploadId}/chunk`, {
			method: "POST",
			body: makeChunkBytes(31, 10),
		});
		expect(missing.status).toBe(400);
		const missingPayload = await errorEnvelope(missing);
		expect(missingPayload.error.kind).toBe("Validation");
		expect(Array.isArray(missingPayload.error.details?.issues)).toBe(true);

		const garbage = await app.request(`/api/backup/upload/${uploadId}/chunk?index=0&offset=abc`, {
			method: "POST",
			body: makeChunkBytes(32, 10),
		});
		expect(garbage.status).toBe(400);
		// The refusal happened before the body was read — nothing staged.
		expect(await exists(archiveOf(uploadId))).toBe(false);
	});

	it("an oversized chunk is refused with the per-chunk ceiling named", async () => {
		const uploadId = await startUpload();
		const oversized = makeChunkBytes(41, MAX_UPLOAD_CHUNK_BYTES + 1);
		const res = await postChunk(uploadId, 0, 0, oversized);
		expect(res.status).toBe(400);
		const payload = await errorEnvelope(res);
		expect(payload.error.details?.reason).toBe("chunk_too_large");
		expect(payload.error.details?.maxChunkBytes).toBe(MAX_UPLOAD_CHUNK_BYTES);
		expect(await exists(archiveOf(uploadId))).toBe(false);
	});

	it("a hostile upload id is refused before any path is built", async () => {
		const hostile = encodeURIComponent("../x");
		const chunkRes = await app.request(`/api/backup/upload/${hostile}/chunk?index=0&offset=0`, {
			method: "POST",
			body: makeChunkBytes(51, 10),
		});
		expect(chunkRes.status).toBe(400);
		const chunkPayload = await errorEnvelope(chunkRes);
		expect(chunkPayload.error.details?.reason).toBe("invalid_upload_id");
		// The escape would have materialized <dataDir>/backups/x (or worse) —
		// neither exists.
		expect(await exists(join(dataDir, "backups", "x"))).toBe(false);
		expect(await exists(join(dataDir, "x"))).toBe(false);

		const completeRes = await app.request(`/api/backup/upload/${hostile}/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ size: 10, sha256: "a".repeat(64) }),
		});
		expect(completeRes.status).toBe(400);
		const completePayload = await errorEnvelope(completeRes);
		expect(completePayload.error.details?.reason).toBe("invalid_upload_id");
	});

	it("an unknown upload is a named NotFound", async () => {
		const res = await postChunk(crypto.randomUUID(), 0, 0, makeChunkBytes(61, 10));
		expect(res.status).toBe(404);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("NotFound");
		expect(payload.error.resource).toBe("Backup upload");
		expect(payload.error.details?.reason).toBe("unknown_upload");
	});

	// RV-5b (wave 9 item 5, second half): the chunk append asks the volume
	// for its room before the write; not enough is the named refusal at the
	// wire — never a raw 500, never an offset lie.
	it("a chunk on a volume without room is the named Storage refusal (507) — nothing staged", async () => {
		const refusingAdapter = new BackupAdapter({ stores, dataDir, statFree: async () => 0 });
		const refusingApp = new Hono()
			.onError((error, c) => {
				if (isDomainError(error)) {
					return c.json(domainErrorToJson(error), new Response(null, { status: httpStatusForDomainError(error) }));
				}
				return c.json({ error: { kind: "Internal", message: String(error) } }, 500);
			})
			.route("/", createBackupRoutes(refusingAdapter));
		const startRes = await refusingApp.request("/api/backup/upload", { method: "POST" });
		expect(startRes.status).toBe(200);
		const { uploadId } = (await startRes.json()) as { uploadId: string };
		const bytes = makeChunkBytes(71, 64);

		const res = await refusingApp.request(`/api/backup/upload/${uploadId}/chunk?index=0&offset=0`, {
			method: "POST",
			body: bytes,
		});
		expect(res.status).toBe(507);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("Storage");
		expect(payload.error.details?.reason).toBe("insufficient_space");
		expect(payload.error.details?.requiredBytes).toBe(bytes.byteLength + STAGING_SPACE_MARGIN_BYTES);
		expect(payload.error.details?.freeBytes).toBe(0);
		expect(await exists(archiveOf(uploadId))).toBe(false);
	});
});

describe("POST /api/backup/upload/:id/complete", () => {
	it("verifies size and SHA-256, reports them, and leaves the archive for validation", async () => {
		const uploadId = await startUpload();
		const first = makeChunkBytes(71, 200);
		const second = makeChunkBytes(72, 100);
		await postChunk(uploadId, 0, 0, first);
		await postChunk(uploadId, 1, 200, second);
		const bytes = new Uint8Array(300);
		bytes.set(first, 0);
		bytes.set(second, 200);

		const res = await app.request(`/api/backup/upload/${uploadId}/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ size: 300, sha256: sha256Hex(bytes) }),
		});
		expect(res.status).toBe(200);
		expectNoStore(res);
		const payload = (await res.json()) as { uploadId: string; size: number; sha256: string };
		expect(payload.uploadId).toBe(uploadId);
		expect(payload.size).toBe(300);
		expect(payload.sha256).toBe(sha256Hex(bytes));
		// The verified archive stays for BR-5's validation.
		expect(new Uint8Array(await readFile(archiveOf(uploadId)))).toEqual(bytes);
	});

	it("a checksum mismatch is a named 422 and removes the staged upload", async () => {
		const uploadId = await startUpload();
		await postChunk(uploadId, 0, 0, makeChunkBytes(81, 64));
		const wrong = sha256Hex(makeChunkBytes(82, 64));
		const res = await app.request(`/api/backup/upload/${uploadId}/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ size: 64, sha256: wrong }),
		});
		expect(res.status).toBe(422);
		const payload = await errorEnvelope(res);
		expect(payload.error.kind).toBe("Unprocessable");
		expect(payload.error.details?.reason).toBe("checksum_mismatch");
		expect(await exists(uploadDirOf(uploadId))).toBe(false);
	});

	it("a size mismatch is a named 422 and removes the staged upload", async () => {
		const uploadId = await startUpload();
		const bytes = makeChunkBytes(91, 64);
		await postChunk(uploadId, 0, 0, bytes);
		const res = await app.request(`/api/backup/upload/${uploadId}/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ size: 65, sha256: sha256Hex(bytes) }),
		});
		expect(res.status).toBe(422);
		const payload = await errorEnvelope(res);
		expect(payload.error.details?.reason).toBe("size_mismatch");
		expect(await exists(uploadDirOf(uploadId))).toBe(false);
	});

	it("a malformed completion body is a named validation error that keeps the staged upload", async () => {
		const uploadId = await startUpload();
		const bytes = makeChunkBytes(101, 64);
		await postChunk(uploadId, 0, 0, bytes);
		const wrongShape = await app.request(`/api/backup/upload/${uploadId}/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ size: "sixty-four", sha256: sha256Hex(bytes) }),
		});
		expect(wrongShape.status).toBe(400);
		const shapePayload = await errorEnvelope(wrongShape);
		expect(shapePayload.error.kind).toBe("Validation");
		expect(Array.isArray(shapePayload.error.details?.issues)).toBe(true);

		const notJson = await app.request(`/api/backup/upload/${uploadId}/complete`, {
			method: "POST",
			body: "{nope",
		});
		expect(notJson.status).toBe(400);
		expect((await errorEnvelope(notJson)).error.message).toContain("must be JSON");
		// Client-bug input never destroys the staged bytes.
		expect(new Uint8Array(await readFile(archiveOf(uploadId)))).toEqual(bytes);
	});
});

describe("the runtime request-body limit, re-pinned", () => {
	it("exactly at Bun's default limit the body reaches our route (our ceiling names it); one byte over is the runtime's empty 413; the same bytes in chunks upload", async () => {
		// The ONE loopback server: the REAL app pipeline, real adapter.
		const productionApp = await createApp({
			runtime: makeRuntimeApi({ backup: new BackupAdapter({ stores, dataDir }) }),
		});
		loopback = Bun.serve({ port: 0, fetch: (req) => productionApp.fetch(req) });
		const base = `http://127.0.0.1:${loopback.port}`;

		const startRes = await fetch(`${base}/api/backup/upload`, { method: "POST" });
		expect(startRes.status).toBe(200);
		const { uploadId } = (await startRes.json()) as { uploadId: string };
		const chunkUrl = `${base}/api/backup/upload/${uploadId}/chunk?index=0&offset=0`;

		// Pin A — EXACTLY the limit: the runtime accepts the body and OUR
		// route names the ceiling violation (400 envelope, not a bare 413).
		const atLimit = await fetch(chunkUrl, {
			method: "POST",
			headers: { "Content-Type": "application/octet-stream" },
			body: zeroBodyStream(BUN_DEFAULT_BODY_LIMIT, CHUNK_PIECE_BYTES),
			duplex: "half",
		});
		expect(atLimit.status).toBe(400);
		const atLimitPayload = (await atLimit.json()) as ErrorEnvelope;
		expect(atLimitPayload.error.kind).toBe("Validation");
		expect(atLimitPayload.error.details?.reason).toBe("chunk_too_large");
		expect(await exists(archiveOf(uploadId))).toBe(false);

		// Pin B — one byte over: refused BY THE RUNTIME — empty-bodied 413,
		// never our JSON envelope, and the handler never saw the bytes.
		const overLimit = await fetch(chunkUrl, {
			method: "POST",
			headers: { "Content-Type": "application/octet-stream" },
			body: zeroBodyStream(BUN_DEFAULT_BODY_LIMIT + 1, CHUNK_PIECE_BYTES),
			duplex: "half",
		});
		expect(overLimit.status).toBe(413);
		expect(await overLimit.text()).toBe("");
		expect(await exists(archiveOf(uploadId))).toBe(false);

		// The same total bytes, sliced: 17 × 8 MiB LCG pieces through the same
		// listener, then complete verifies size + SHA-256 over 136 MiB.
		const hasher = new Bun.CryptoHasher("sha256");
		let offset = 0;
		for (let index = 0; index < CHUNK_PIECE_COUNT; index++) {
			const piece = makeChunkBytes(0xc40000 + index, CHUNK_PIECE_BYTES);
			hasher.update(piece);
			const res = await fetch(
				`${base}/api/backup/upload/${uploadId}/chunk?index=${index}&offset=${offset}`,
				{ method: "POST", body: piece },
			);
			expect(res.status).toBe(200);
			expect((await res.json()) as { stagedBytes: number }).toEqual({ stagedBytes: offset + piece.byteLength });
			offset += piece.byteLength;
		}
		const total = CHUNK_PIECE_COUNT * CHUNK_PIECE_BYTES;
		const completed = await fetch(`${base}/api/backup/upload/${uploadId}/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ size: total, sha256: hasher.digest("hex") }),
		});
		expect(completed.status).toBe(200);
		const donePayload = (await completed.json()) as { size: number; sha256: string };
		expect(donePayload.size).toBe(total);
		expect((await stat(archiveOf(uploadId))).size).toBe(total);
	}, 120_000);
});
