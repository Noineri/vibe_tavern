/**
 * The Data section's client tests (BR-10): the seam's discriminated
 * results against what the backup routes actually serve. Harness: the
 * recovery-api.test.ts mockFetch pattern (fetch restored after each test and
 * after the file — R3), no DB, no env mutation.
 *
 * Pinned here: the chunked upload's wire behavior — start → slices with
 * `?index=&offset=`, the whole-file SHA-256 computed incrementally (the
 * complete body carries the SAME hex the server's CryptoHasher would), the
 * 409 `offset_mismatch` resume rewinding to the server's `currentSize` with
 * the hash staying exact, the bounded 5xx retry — plus (RV-13) the lost
 * reply after a successful append advancing to the server's staged size
 * without re-sending, re-reading or re-hashing, the bounded retries
 * answering a retryable refusal of their own, a failing file read landing
 * in the result union instead of a throw, and a cancel sending nothing
 * further — plus the preview's refusal
 * facts (`error.details.reason`), the staged answers, the archives list's
 * shape guard (a hostile item is `refused`, never half-painted rows), the
 * local-only archive actions, the cleanup pair's query/body shapes, and the
 * RV-0b restart wait — `/health`'s classification (serving / recovery /
 * failed / waiting) and the changed-record comparison that decides the
 * reload. RV-16 adds the prior-install surface's own pair: the inventory
 * list's shape guard (the removable/blockedReason pair must hold together)
 * and the delete's named refusals with the answer-less facts of a dead
 * connection.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { sha256 } from "@noble/hashes/sha2.js";
import type { PriorInstallEntry, RestorableArchive } from "@vibe-tavern/api";

const { useDomEnv } = await import("../../test/dom-env.js");
useDomEnv();

let backupApi: typeof import("./backup-api.js");
let refusalKey: typeof import("./backup-refusal-key.js");

beforeAll(async () => {
	backupApi = await import("./backup-api.js");
	refusalKey = await import("./backup-refusal-key.js");
});

const originalFetch = globalThis.fetch;

type FetchImplementation = (
	input: Parameters<typeof fetch>[0],
	init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>;

function mockFetch(implementation: FetchImplementation): typeof fetch {
	return Object.assign(mock<FetchImplementation>(implementation), {
		preconnect: originalFetch.preconnect,
	});
}

interface Recorded {
	readonly url: string;
	readonly method: string;
	readonly body: unknown;
}

let calls: Recorded[];

function record(url: string, method: string, body: unknown): void {
	calls.push({ url, method, body });
}

function jsonOk(payload: unknown): Response {
	return Response.json(payload, { headers: { "Cache-Control": "no-store" } });
}

function errorBody(status: number, reason: string, extra: Record<string, unknown> = {}): Response {
	return Response.json({ error: { kind: "X", message: `boom ${reason}`, details: { reason, ...extra } } }, { status });
}

/** A /health answer with the endpoint's own content type and no-store — the
 *  shape every server process answers this path with. */
function healthJson(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
	});
}

/** A deterministic byte blob of the given size (LCG — never Math.random).
 *  The GENERIC annotation is the BR-4 lesson: TS 5.7's bare `Uint8Array`
 *  means `Uint8Array<ArrayBufferLike>`, which is not a BlobPart — the
 *  ArrayBuffer-backed type is, so every File/Response below takes it
 *  directly, no cast. */
function bytes(size: number): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(size) as Uint8Array<ArrayBuffer>;
	let state = 0x2a;
	for (let i = 0; i < size; i++) {
		state = (state * 1103515245 + 12345) & 0x7fffffff;
		out[i] = state & 0xff;
	}
	return out;
}

function toHex(digest: Uint8Array): string {
	return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function shaHex(data: Uint8Array): string {
	return toHex(sha256(data));
}

beforeEach(() => {
	calls = [];
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

afterAll(() => {
	globalThis.fetch = originalFetch;
});

describe("createBackupDownload", () => {
	it("POSTs the two checkboxes and returns the blob with the server's filename", async () => {
		const archive = bytes(1024);
		globalThis.fetch = mockFetch(async (input, init) => {
			record(String(input), init?.method ?? "GET", init?.body);
			return new Response(archive, {
				status: 200,
				headers: { "Content-Type": "application/zip", "Content-Disposition": 'attachment; filename="vibe-tavern-123.vtbackup"' },
			});
		});
		const download = await backupApi.createBackupDownload({ secretsIncluded: true, tracesIncluded: false });
		expect(download.filename).toBe("vibe-tavern-123.vtbackup");
		expect(download.blob.size).toBe(1024);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.url).toBe("/api/backup");
		expect(calls[0]?.body).toBe(JSON.stringify({ secretsIncluded: true, tracesIncluded: false }));
	});

	it("throws on a failure status", async () => {
		globalThis.fetch = mockFetch(async () => new Response("no", { status: 500 }));
		await expect(backupApi.createBackupDownload({ secretsIncluded: false, tracesIncluded: false })).rejects.toBeInstanceOf(Error);
	});
});

describe("uploadRestoreArchive — the chunked upload", () => {
	it("slices, hashes, completes: one chunk for a small file, progress on every boundary", async () => {
		const content = bytes(1024);
		const file = new File([content], "small.vtbackup");
		const progress: number[] = [];
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") {
				record(url, method, init?.body);
				return jsonOk({ uploadId: "upload-1" });
			}
			if (method === "POST" && url.includes("/api/backup/upload/upload-1/chunk")) {
				const body = new Uint8Array(await (init?.body as ArrayBuffer).slice(0));
				record(url, method, body);
				return jsonOk({ stagedBytes: 1024 });
			}
			if (method === "POST" && url.endsWith("/complete")) {
				record(url, method, init?.body);
				return jsonOk({ uploadId: "upload-1", size: 1024, sha256: shaHex(content) });
			}
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(file, { onProgress: (p) => progress.push(p.uploadedBytes) });
		expect(outcome).toEqual({ kind: "uploaded", uploadId: "upload-1" });
		// start, one chunk (metadata on the query string), complete.
		expect(calls.map((call) => call.method + " " + call.url.split("?")[0])).toEqual([
			"POST /api/backup/upload",
			"POST /api/backup/upload/upload-1/chunk",
			"POST /api/backup/upload/upload-1/complete",
		]);
		expect(calls[1]?.url).toContain("index=0");
		expect(calls[1]?.url).toContain("offset=0");
		// The chunk body is the file's exact bytes.
		expect(new Uint8Array(calls[1]?.body as ArrayBuffer)).toEqual(content);
		// The complete body declares the whole size and the whole-file hash.
		expect(calls[2]?.body).toBe(JSON.stringify({ size: 1024, sha256: shaHex(content) }));
		// Progress reached the full size.
		expect(progress[progress.length - 1]).toBe(1024);
	});

	it("resumes a 409 offset_mismatch from the server's currentSize with the hash rewound", async () => {
		// Two chunks: 2 × 8 MiB — the smallest file that exercises the boundary
		// adoption (the server loses the FIRST chunk while the second is in
		// flight, so the client rewinds PAST a delivered boundary).
		const content = bytes(2 * 8 * 1024 * 1024);
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") return jsonOk({ uploadId: "upload-2" });
			if (method === "POST" && url.includes("/chunk")) {
				const offset = Number(new URL(url, "http://localhost").searchParams.get("offset"));
				record(url, method, offset);
				// The SECOND chunk (offset 8 MiB) is refused once: the server lost
				// the first chunk (currentSize 0) — the resume contract.
				if (offset > 0 && calls.filter((call) => call.url.includes("chunk")).length === 2) {
					return errorBody(409, "offset_mismatch", { declaredOffset: offset, currentSize: 0 });
				}
				return jsonOk({ stagedBytes: offset + content.length / 2 });
			}
			if (method === "POST" && url.endsWith("/complete")) {
				record(url, method, init?.body);
				return jsonOk({ uploadId: "upload-2", size: content.length, sha256: shaHex(content) });
			}
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(new File([content], "resume.vtbackup"));
		expect(outcome).toEqual({ kind: "uploaded", uploadId: "upload-2" });
		// The chunk offsets: 0, 8 MiB (refused), 0 again (resume), 8 MiB.
		const chunkOffsets = calls.filter((call) => call.url.includes("chunk")).map((call) => call.body);
		expect(chunkOffsets).toEqual([0, 1024 * 1024 * 8, 0, 1024 * 1024 * 8]);
		// The hash STAYED exact across the rewind — the complete body matches.
		expect(calls[calls.length - 1]?.body).toBe(JSON.stringify({ size: content.length, sha256: shaHex(content) }));
	}, 20_000);

	it("retries a 5xx chunk a bounded number of times, then succeeds", async () => {
		const content = bytes(128);
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") return jsonOk({ uploadId: "upload-3" });
			if (method === "POST" && url.includes("/chunk")) {
				record(url, method, null);
				const attempts = calls.filter((call) => call.url.includes("chunk")).length;
				return attempts < 3 ? new Response("no", { status: 503 }) : jsonOk({ stagedBytes: 128 });
			}
			if (method === "POST" && url.endsWith("/complete")) {
				return jsonOk({ uploadId: "upload-3", size: 128, sha256: shaHex(content) });
			}
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(new File([content], "retry.vtbackup"));
		expect(outcome.kind).toBe("uploaded");
		expect(calls.filter((call) => call.url.includes("chunk"))).toHaveLength(3);
	});

	it("surfaces a verification refusal with its facts", async () => {
		const content = bytes(64);
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") return jsonOk({ uploadId: "upload-4" });
			if (method === "POST" && url.includes("/chunk")) return jsonOk({ stagedBytes: 64 });
			if (method === "POST" && url.endsWith("/complete")) return errorBody(422, "checksum_mismatch");
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(new File([content], "bad.vtbackup"));
		expect(outcome).toEqual({
			kind: "refused",
			facts: { status: 422, code: "checksum_mismatch", message: "boom checksum_mismatch", detail: null, branch: null },
		});
	});

	it("answers aborted when the signal fires mid-upload", async () => {
		const content = bytes(64);
		const abort = new AbortController();
		abort.abort();
		globalThis.fetch = mockFetch(async () => {
			throw new Error("must not be called after an aborted start");
		});
		const outcome = await backupApi.uploadRestoreArchive(new File([content], "x.vtbackup"), {
			signal: abort.signal,
		});
		expect(outcome).toEqual({ kind: "aborted" });
	});

	// RV-13: a lost reply AFTER a successful append — the review's repro. The
	// server's staged size is the truth: when the 409 names exactly this
	// chunk's end, the append landed and only the answer was lost — the
	// client advances to it without re-sending the bytes (nothing appended
	// twice) and without re-reading or re-hashing them (the working hasher
	// already absorbed the chunk), the last chunk included, so the loop falls
	// straight into the complete with the whole-file digest intact.
	it("recovers a lost acknowledgement after a successful append — the last chunk included — without re-reading or re-sending", async () => {
		const CHUNK = backupApi.RESTORE_UPLOAD_CHUNK_BYTES;
		const content = bytes(2 * CHUNK + 123);
		const file = new File([content], "lost-ack.vtbackup");
		const sliceSpy = spyOn(file, "slice");
		// The simulated server: one staged buffer, appended by the route.
		let stagedSize = 0;
		const appended: number[] = [];
		let chunkPosts = 0;
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") {
				record(url, method, null);
				return jsonOk({ uploadId: "upload-la" });
			}
			if (method === "POST" && url.includes("/api/backup/upload/upload-la/chunk")) {
				const offset = Number(new URL(url, "http://localhost").searchParams.get("offset"));
				const body = new Uint8Array(await (init?.body as ArrayBuffer).slice(0));
				chunkPosts += 1;
				// Posts 2 and 4: the second and third chunks' first attempts —
				// each append lands server-side, then the reply is lost.
				if (chunkPosts === 2 || chunkPosts === 4) {
					stagedSize += body.byteLength;
					appended.push(body.byteLength);
					throw new TypeError("connection lost after the append");
				}
				// Posts 3 and 5: the retry the real server answers — its staged
				// size says the append landed; the client must advance to it.
				if (chunkPosts === 3 || chunkPosts === 5) {
					return errorBody(409, "offset_mismatch", { declaredOffset: offset, currentSize: stagedSize });
				}
				// Post 1: the first chunk, an ordinary delivery.
				stagedSize += body.byteLength;
				appended.push(body.byteLength);
				return jsonOk({ stagedBytes: stagedSize });
			}
			if (method === "POST" && url.endsWith("/complete")) {
				record(url, method, init?.body);
				if (stagedSize !== content.length) throw new Error(`complete over a broken staging: ${stagedSize}`);
				return jsonOk({ uploadId: "upload-la", size: stagedSize, sha256: shaHex(content) });
			}
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(file);
		expect(outcome).toEqual({ kind: "uploaded", uploadId: "upload-la" });
		// Five posts: chunk 1 once; chunks 2 and 3 twice each (the lost reply,
		// then the 409 that reveals the landed append). Nothing appended twice:
		// every chunk's bytes reached the simulated buffer exactly once.
		expect(chunkPosts).toBe(5);
		expect(appended).toEqual([CHUNK, CHUNK, 123]);
		expect(stagedSize).toBe(content.length);
		// The digest still matches — no double hashing on the recovered path.
		expect(calls[calls.length - 1]?.body).toBe(
			JSON.stringify({ size: content.length, sha256: shaHex(content) }),
		);
		// The file was read once per chunk: three slices, advancing ranges —
		// the recovered chunks' ranges were never sliced again. (The slice
		// END argument overshoots on the short last chunk by construction —
		// offset + CHUNK — the blob itself is size-capped, which the exact
		// digest above already proves.)
		expect(sliceSpy.mock.calls).toEqual([[0, CHUNK], [CHUNK, 2 * CHUNK], [2 * CHUNK, 3 * CHUNK]]);
	}, 20_000);

	// RV-13: the bounded retries end in a state the interface can word and
	// the user can retry — no answer came from any attempt, and the code
	// says so instead of the answer-less nulls that fell to the generic
	// technical sentence.
	it("bounds the retries on a lost connection, then answers a retryable refusal with its own code", async () => {
		const content = bytes(128);
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") {
				record(url, method, null);
				return jsonOk({ uploadId: "upload-conn" });
			}
			if (method === "POST" && url.includes("/chunk")) {
				record(url, method, null);
				throw new TypeError("the connection is down");
			}
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(new File([content], "down.vtbackup"));
		expect(outcome).toEqual({
			kind: "refused",
			facts: { status: null, code: "upload_connection_lost", message: null, detail: null },
		});
		// Exactly the bounded attempts, and no complete was ever requested.
		expect(calls.filter((call) => call.url.includes("chunk"))).toHaveLength(3);
		expect(calls.some((call) => call.url.endsWith("/complete"))).toBe(false);
	});

	it("bounds the retries on server failures too, then answers the same retryable refusal", async () => {
		const content = bytes(128);
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") {
				record(url, method, null);
				return jsonOk({ uploadId: "upload-5xx" });
			}
			if (method === "POST" && url.includes("/chunk")) {
				record(url, method, null);
				return new Response("no", { status: 503 });
			}
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(new File([content], "5xx.vtbackup"));
		expect(outcome).toEqual({
			kind: "refused",
			facts: { status: null, code: "upload_connection_lost", message: null, detail: null },
		});
		expect(calls.filter((call) => call.url.includes("chunk"))).toHaveLength(3);
	});

	// RV-13: the review's second repro — a failing file read must not escape
	// the result union. It lands in a retryable refusal of its own, and
	// nothing further is sent (the abandoned staging dies in the server's
	// documented start-up sweep).
	it("turns a failing file read into a retryable refusal instead of a throw, and sends nothing further", async () => {
		const CHUNK = backupApi.RESTORE_UPLOAD_CHUNK_BYTES;
		const content = bytes(2 * CHUNK);
		const file = new HalfReadableFile([content], "gone.vtbackup");
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") {
				record(url, method, null);
				return jsonOk({ uploadId: "upload-read" });
			}
			if (method === "POST" && url.includes("/chunk")) {
				record(url, method, null);
				return jsonOk({ stagedBytes: CHUNK });
			}
			if (method === "POST" && url.endsWith("/complete")) {
				record(url, method, null);
				return jsonOk({ uploadId: "upload-read", size: content.length, sha256: shaHex(content) });
			}
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(file);
		expect(outcome).toEqual({
			kind: "refused",
			facts: { status: null, code: "upload_file_read_failed", message: null, detail: null },
		});
		// The first chunk delivered; the second's read failed — the complete
		// is never requested.
		expect(calls.filter((call) => call.url.includes("chunk"))).toHaveLength(1);
		expect(calls.some((call) => call.url.endsWith("/complete"))).toBe(false);
	}, 20_000);

	// RV-13: a cancel mid-stream is terminal — the in-flight chunk's failure
	// is the abort, no retry of it goes out, and the complete is never asked.
	it("sends nothing further after a cancel mid-stream", async () => {
		const CHUNK = backupApi.RESTORE_UPLOAD_CHUNK_BYTES;
		const content = bytes(2 * CHUNK);
		const controller = new AbortController();
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			const method = init?.method ?? "GET";
			if (method === "POST" && url === "/api/backup/upload") return jsonOk({ uploadId: "upload-abort" });
			if (method === "POST" && url.includes("/chunk")) {
				const offset = Number(new URL(url, "http://localhost").searchParams.get("offset"));
				record(url, method, offset);
				if (offset > 0) {
					// The user's cancel lands the moment the second chunk goes out;
					// the transport tears the request down.
					controller.abort();
					throw new DOMException("The request was aborted.", "AbortError");
				}
				return jsonOk({ stagedBytes: CHUNK });
			}
			throw new Error(`unexpected ${method} ${url}`);
		});
		const outcome = await backupApi.uploadRestoreArchive(new File([content], "x.vtbackup"), {
			signal: controller.signal,
		});
		expect(outcome).toEqual({ kind: "aborted" });
		const chunkOffsets = calls.filter((call) => call.url.includes("chunk")).map((call) => call.body);
		expect(chunkOffsets).toEqual([0, CHUNK]);
		expect(calls.some((call) => call.url.endsWith("/complete"))).toBe(false);
	});
});

/** A blob whose read always fails — the review's file-read repro at the
 *  read seam, without touching any real path. */
class UnreadableBlob extends Blob {
	override arrayBuffer(): Promise<ArrayBuffer> {
		return Promise.reject(new Error("the read failed"));
	}
}

/** A file whose FIRST slice reads fine and every later one fails — the
 *  mid-upload read failure, the stronger terminal. */
class HalfReadableFile extends File {
	override slice(start?: number, end?: number): Blob {
		if ((start ?? 0) > 0) return new UnreadableBlob();
		return super.slice(start, end);
	}
}

describe("validateBackupUpload / restoreBackupUpload", () => {
	it("reads the preview and the refusal code", async () => {
		const preview = {
			vtVersion: "1.5.1",
			createdAt: "2026-12-01T00:00:00.000Z",
			entityCounts: { characters: 2 },
			mergeAnalysis: { characters: { new: 1, identical: 1, conflict: 0 } },
			secretsIncluded: false,
			tracesIncluded: false,
			droppedEntries: [],
			directLocal: true,
		};
		globalThis.fetch = mockFetch(async (input, init) => {
			record(String(input), init?.method ?? "GET", init?.body);
			return jsonOk(preview);
		});
		const outcome = await backupApi.validateBackupUpload("upload-9");
		expect(outcome).toEqual({ kind: "preview", preview });
		expect(calls[0]?.body).toBe(JSON.stringify({ uploadId: "upload-9" }));

		globalThis.fetch = mockFetch(async () => errorBody(422, "schema_newer"));
		const refused = await backupApi.validateBackupUpload("upload-9");
		expect(refused).toEqual({
			kind: "refused",
			facts: { status: 422, code: "schema_newer", message: "boom schema_newer", detail: null, branch: null },
		});
	});

	it("stages a replace, applies a merge, refuses an untrustworthy body, and carries a refusal's facts", async () => {
		globalThis.fetch = mockFetch(async (input, init) => {
			record(String(input), init?.method ?? "GET", init?.body);
			return jsonOk({ restartRequired: true });
		});
		const staged = await backupApi.restoreBackupUpload({ uploadId: "u", mode: "replace" });
		expect(staged).toEqual({ kind: "staged" });
		expect(calls[0]?.body).toBe(JSON.stringify({ uploadId: "u", mode: "replace" }));

		// BR-13: a merge's 200 carries `restartRequired: false` — the live
		// apply landed BEFORE the answer; the body's one fact is the read.
		globalThis.fetch = mockFetch(async () => jsonOk({ restartRequired: false }));
		const applied = await backupApi.restoreBackupUpload({ uploadId: "u", mode: "merge", conflictPolicy: "keep-current" });
		expect(applied).toEqual({ kind: "applied" });

		// A 200 without the truth-telling field (or a non-JSON 200) is
		// refused as untrustworthy — the caller must never guess the flow.
		globalThis.fetch = mockFetch(async () => jsonOk({}));
		const noFact = await backupApi.restoreBackupUpload({ uploadId: "u", mode: "merge" });
		expect(noFact).toEqual({ kind: "refused", facts: { status: 200, code: null, message: null, detail: null } });

		globalThis.fetch = mockFetch(async () => new Response("<html>gateway</html>", { status: 200 }));
		const notJson = await backupApi.restoreBackupUpload({ uploadId: "u", mode: "replace" });
		expect(notJson).toEqual({ kind: "refused", facts: { status: 200, code: null, message: null, detail: null } });

		globalThis.fetch = mockFetch(async () => errorBody(409, "staging_in_progress"));
		const refused = await backupApi.restoreBackupUpload({ uploadId: "u", mode: "merge", conflictPolicy: "keep-both" });
		expect(refused).toEqual({
			kind: "refused",
			facts: { status: 409, code: "staging_in_progress", message: "boom staging_in_progress", detail: null, branch: null },
		});
	});
});

describe("the archives already in backups/", () => {
	const ARCHIVE: RestorableArchive = {
		name: "auto-1.vtbackup",
		size: 12,
		modifiedAt: "2026-12-01T00:00:00.000Z",
		archivedAt: "2026-12-01T00:00:00.000Z",
		kind: "auto-backup",
		manifestKind: null,
	};

	it("lists a valid body and refuses a hostile item", async () => {
		globalThis.fetch = mockFetch(async (input) => {
			record(String(input), "GET", null);
			return jsonOk({ archives: [ARCHIVE], directLocal: true });
		});
		const listed = await backupApi.listBackupArchives();
		// RV-0: the list carries the server's ONE direct-local derivation —
		// the section's remote-restore warning reads it.
		expect(listed).toEqual({ kind: "list", archives: [ARCHIVE], directLocal: true });
		expect(calls[0]?.url).toBe("/api/backup/archives");

		globalThis.fetch = mockFetch(async () => jsonOk({ archives: [{ ...ARCHIVE, kind: "mysterious" }], directLocal: true }));
		expect(await backupApi.listBackupArchives()).toEqual({ kind: "refused" });

		globalThis.fetch = mockFetch(async () => jsonOk({ archives: [{ ...ARCHIVE, size: "12" }], directLocal: true }));
		expect(await backupApi.listBackupArchives()).toEqual({ kind: "refused" });

		// A list without the direct-local fact is a body this build cannot
		// trust — the warning would silently never show.
		globalThis.fetch = mockFetch(async () => jsonOk({ archives: [ARCHIVE] }));
		expect(await backupApi.listBackupArchives()).toEqual({ kind: "refused" });
	});

	// OF-7: the rows' content sentences read the per-row manifest fact — a
	// list without it would say the database alone for every copy again, the
	// defect OF-7 fixed, and a value the server never writes is a list this
	// build cannot trust.
	it("refuses a row without a trustworthy manifestKind, and accepts every kind the server writes", async () => {
		globalThis.fetch = mockFetch(async () => jsonOk({ archives: [{ ...ARCHIVE, manifestKind: undefined }], directLocal: true }));
		expect(await backupApi.listBackupArchives()).toEqual({ kind: "refused" });

		globalThis.fetch = mockFetch(async () => jsonOk({ archives: [{ ...ARCHIVE, manifestKind: "mysterious" }], directLocal: true }));
		expect(await backupApi.listBackupArchives()).toEqual({ kind: "refused" });

		for (const manifestKind of ["full", "db-only", "db-and-files", null] as const) {
			globalThis.fetch = mockFetch(async () => jsonOk({ archives: [{ ...ARCHIVE, manifestKind }], directLocal: true }));
			expect(await backupApi.listBackupArchives()).toEqual({ kind: "list", archives: [{ ...ARCHIVE, manifestKind }], directLocal: true });
		}
	});

	// FIX-V1 (finding 4): the section renders `archivedAt` — the name's own
	// stamp the server derives — so a row without it is a list this build
	// cannot trust: the failed line, never rows dated by a copy's mtime.
	it("refuses a row missing archivedAt", async () => {
		globalThis.fetch = mockFetch(async () =>
			jsonOk({ archives: [{ name: "auto-1.vtbackup", size: 12, modifiedAt: "2026-12-01T00:00:00.000Z", kind: "auto-backup" }], directLocal: false }),
		);
		expect(await backupApi.listBackupArchives()).toEqual({ kind: "refused" });
	});

	it("stages one archive; a refusal carries its facts", async () => {
		for (const kind of ["full", "db-only", "db-and-files", undefined] as const) {
			const answer = { restartRequired: true, name: "auto-1.vtbackup", kind, createdAt: null } as const;
			globalThis.fetch = mockFetch(async (input, init) => {
				record(String(input), init?.method ?? "GET", init?.body);
				return jsonOk(answer);
			});
			const staged = await backupApi.restoreBackupArchive(answer.name);
			// The staged facts are the ONE declared wire shape (RecoveryRestoreResponse).
			expect(staged).toEqual({ kind: "staged", staged: { ...answer, kind: kind ?? "full" } });
			expect(calls.at(-1)?.body).toBe(JSON.stringify({ name: answer.name }));
		}

		globalThis.fetch = mockFetch(async () => Response.json({ error: { kind: "Forbidden", message: "local" } }, { status: 403 }));
		const refused = await backupApi.restoreBackupArchive("auto-1.vtbackup");
		expect(refused).toEqual({
			kind: "refused",
			facts: { status: 403, code: null, message: "local", detail: null, branch: null },
		});
	});

	it("refuses an over-long name before any fetch; a traversal name reaches the server's gate", async () => {
		// The wire schema is length-only (the NAME SHAPE gate is the domain's,
		// the two-layer precedent): an over-long name never leaves the client.
		let called = false;
		globalThis.fetch = mockFetch(async () => {
			called = true;
			return jsonOk({});
		});
		const long = await backupApi.restoreBackupArchive(`${"x".repeat(300)}.vtbackup`);
		expect(long).toEqual({
			kind: "refused",
			facts: { status: null, code: "invalid_archive_name", message: null, detail: null },
		});
		expect(called).toBe(false);
		// A traversal name PASSES the length schema — the server's domain gate
		// is what refuses it, and the refusal maps through with its code.
		globalThis.fetch = mockFetch(async () => errorBody(400, "invalid_archive_name"));
		const traversal = await backupApi.restoreBackupArchive("../escape.vtbackup");
		expect(traversal).toEqual({
			kind: "refused",
			facts: { status: 400, code: "invalid_archive_name", message: "boom invalid_archive_name", detail: null, branch: null },
		});
	});

	it("deletes one archive and reads a named refusal", async () => {
		globalThis.fetch = mockFetch(async (input, init) => {
			record(String(input), init?.method ?? "GET", init?.body);
			return jsonOk({ deleted: true });
		});
		const deleted = await backupApi.deleteBackupArchive("auto-1.vtbackup");
		expect(deleted).toEqual({ kind: "deleted" });
		expect(calls[0]?.url).toBe("/api/backup/archives/auto-1.vtbackup");

		globalThis.fetch = mockFetch(async () => errorBody(404, "archive_not_found"));
		const refused = await backupApi.deleteBackupArchive("gone.vtbackup");
		expect(refused).toEqual({
			kind: "refused",
			facts: { status: 404, code: "archive_not_found", message: "boom archive_not_found", detail: null, branch: null },
		});
	});
});

describe("the prior installs (RV-16)", () => {
	const ENTRY: PriorInstallEntry = {
		name: "replaced-2026-12-02T00-00-00-000Z",
		kind: "install",
		replacedAt: "2026-12-02T00:00:00.000Z",
		bytes: 7340032,
		removable: true,
		blockedReason: null,
	};
	// The merge's own kind of row — the files a live merge overwrote, under
	// the merge's own folder name (the owner's decision of 2026-12-23).
	const MERGE_ENTRY: PriorInstallEntry = {
		name: "replaced-by-merge-2026-12-03T00-00-00-000Z",
		kind: "merge",
		replacedAt: "2026-12-03T00:00:00.000Z",
		bytes: 1048576,
		removable: true,
		blockedReason: null,
	};

	it("lists a valid body and refuses a hostile item", async () => {
		globalThis.fetch = mockFetch(async (input) => {
			record(String(input), "GET", null);
			return jsonOk({ priorInstalls: [ENTRY, MERGE_ENTRY] });
		});
		const listed = await backupApi.listPriorInstalls();
		expect(listed).toEqual({ kind: "list", priorInstalls: [ENTRY, MERGE_ENTRY] });
		expect(calls[0]?.url).toBe("/api/backup/prior-installs");

		// A blocked reason this build does not know is a body it cannot trust.
		globalThis.fetch = mockFetch(async () =>
			jsonOk({ priorInstalls: [{ ...ENTRY, removable: false, blockedReason: "mysterious" }] }),
		);
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });

		// The row's `kind` is the row's own identity of what its name carries:
		// a missing or foreign one is a body this build cannot trust.
		const { kind: _missing, ...withoutKind } = ENTRY;
		globalThis.fetch = mockFetch(async () => jsonOk({ priorInstalls: [withoutKind] }));
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });
		globalThis.fetch = mockFetch(async () => jsonOk({ priorInstalls: [{ ...ENTRY, kind: "prior" }] }));
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });

		// The server's classifier derives removable and blockedReason together —
		// a body splitting the pair is foreign state the rows must not render.
		globalThis.fetch = mockFetch(async () => jsonOk({ priorInstalls: [{ ...ENTRY, blockedReason: "protected_by_pending_restore" }] }));
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });
		globalThis.fetch = mockFetch(async () =>
			jsonOk({ priorInstalls: [{ ...ENTRY, removable: false, blockedReason: null }] }),
		);
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });

		globalThis.fetch = mockFetch(async () => jsonOk({ priorInstalls: [{ ...ENTRY, bytes: "12" }] }));
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });
		globalThis.fetch = mockFetch(async () => jsonOk({ priorInstalls: [{ ...ENTRY, replacedAt: undefined }] }));
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });
		globalThis.fetch = mockFetch(async () => jsonOk({ priorInstalls: [{ ...ENTRY, removable: "yes" }] }));
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });
		globalThis.fetch = mockFetch(async () => jsonOk({}));
		expect(await backupApi.listPriorInstalls()).toEqual({ kind: "refused" });
	});

	it("deletes one prior install and reads a named refusal", async () => {
		globalThis.fetch = mockFetch(async (input, init) => {
			record(String(input), init?.method ?? "GET", init?.body);
			return jsonOk({ deleted: true });
		});
		const deleted = await backupApi.deletePriorInstall(ENTRY.name);
		expect(deleted).toEqual({ kind: "deleted" });
		expect(calls[0]?.url).toBe(`/api/backup/prior-installs/${ENTRY.name}`);

		globalThis.fetch = mockFetch(async () => errorBody(404, "prior_install_not_found"));
		const gone = await backupApi.deletePriorInstall(ENTRY.name);
		expect(gone).toEqual({
			kind: "refused",
			facts: { status: 404, code: "prior_install_not_found", message: "boom prior_install_not_found", detail: null, branch: null },
		});

		globalThis.fetch = mockFetch(async () => errorBody(409, "protected_by_pending_restore"));
		const protectedRefusal = await backupApi.deletePriorInstall(ENTRY.name);
		expect(protectedRefusal).toEqual({
			kind: "refused",
			facts: { status: 409, code: "protected_by_pending_restore", message: "boom protected_by_pending_restore", detail: null, branch: null },
		});

		// No answer at all (the connection died) is a refused state with the
		// answer-less facts — the retryable sentence, never a throw.
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("the connection is down");
		});
		const dead = await backupApi.deletePriorInstall(ENTRY.name);
		expect(dead).toEqual({ kind: "refused", facts: { status: null, code: null, message: null, detail: null } });
	});
});

describe("storage usage + trace cleanup", () => {
	it("fetches the usage report and the preview, and POSTs the run bound to the preview's token", async () => {
		const usage = {
			database: { fileSizeBytes: 10, groups: { chats: 1, traces: 2, other: 3 } },
			dataDir: { folders: [], excludedCaches: [], unreadableFolders: [] },
		};
		const preview = { scope: "all" as const, traceCount: 3, estimatedFreeableBytes: 30, deferredChunkBytes: 0, previewToken: "tok-1" };
		const result = { ...preview, deletedTraceCount: 3, compaction: { status: "vacuumed" as const } };
		globalThis.fetch = mockFetch(async (input, init) => {
			const url = String(input);
			record(url, init?.method ?? "GET", init?.body);
			if (url.includes("/api/storage/usage")) return jsonOk(usage);
			if (url.includes("/api/storage/traces/cleanup/preview")) return jsonOk(preview);
			if (url === "/api/storage/traces/cleanup") return jsonOk(result);
			throw new Error(`unexpected ${url}`);
		});
		expect(await backupApi.fetchStorageUsage()).toEqual(usage);
		const previewOutcome = await backupApi.previewTraceCleanup({ scope: "all" });
		expect(previewOutcome).toEqual(preview);
		expect(calls[1]?.url).toBe("/api/storage/traces/cleanup/preview?scope=all");
		const older = await backupApi.previewTraceCleanup({ scope: "olderThan", olderThanDays: 30 });
		expect(older).toEqual(preview);
		expect(calls[2]?.url).toBe("/api/storage/traces/cleanup/preview?scope=olderThan&olderThanDays=30");
		// RV-14: the run carries the scope AND the preview's token — the
		// confirmation binds to the previewed set.
		const run = await backupApi.runTraceCleanup({ scope: { scope: "all" }, previewToken: "tok-1" });
		expect(run.kind).toBe("done");
		if (run.kind !== "done") throw new Error("unreachable");
		expect(run.result.deletedTraceCount).toBe(3);
		expect(run.result.compaction).toEqual({ status: "vacuumed" });
		expect(calls[3]?.body).toBe(JSON.stringify({ scope: { scope: "all" }, previewToken: "tok-1" }));
	});

	it("answers the run's named refusal as a refused state, never a throw (RV-14)", async () => {
		globalThis.fetch = mockFetch(async () => errorBody(409, "preview_stale"));
		const refused = await backupApi.runTraceCleanup({ scope: { scope: "all" }, previewToken: "stale" });
		expect(refused).toEqual({
			kind: "refused",
			facts: { status: 409, code: "preview_stale", message: "boom preview_stale", detail: null, branch: null },
		});
	});
});

describe("backupRefusalKey", () => {
	it("a 403 is no special sentence any more — the local gate is gone (RV-0)", () => {
		expect(refusalKey.backupRefusalKey({ status: 403, code: null })).toBe("settings_data_restore_fail_generic");
	});
});

// ─── RV-0b: the restart wait's health classification + the changed-record
// derivation. The shapes answered here are the server's real ones: the
// serving 200 (`app-factory.ts`), the placeholder's plain starting 503, the
// recovery screen's 503 with the `recovery` object (`recovery-app.ts`), and
// SU-12/A2's 500 error page.
describe("askServerHealth — the restart wait's classification (RV-0b)", () => {
	const OUTCOME = {
		resultVersion: 1 as const,
		status: "applied" as const,
		mode: "replace" as const,
		nonce: "nonce-seam",
		restorePoint: "pre-restore-2026-12-13T00-00-00-000Z.vtbackup",
		reason: null,
		detail: null,
		movedAsideDir: "replaced-2026-12-13T00-00-00-000Z",
		appliedCount: 4,
		finishedAt: "2026-12-13T00:10:00.000Z",
	};

	it("an ok answer is serving and carries the record the status route answers", async () => {
		globalThis.fetch = mockFetch(async (input) => {
			const url = String(input);
			record(url, "GET", null);
			if (url === "/health") {
				return jsonOk({ ok: true, service: "vibe-tavern-api", time: "2026-12-13T00:00:00.000Z" });
			}
			if (url === "/api/backup/restore/status") return jsonOk(OUTCOME);
			throw new Error(`unexpected ${url}`);
		});
		expect(await backupApi.askServerHealth()).toEqual({ kind: "serving", record: OUTCOME });
		// The serving answer reads the record in the SAME ask — the caller
		// compares against one snapshot, never a second derivation.
		expect(calls.map((call) => call.url)).toEqual(["/health", "/api/backup/restore/status"]);
	});

	it("an ok answer whose record read fails is still serving, with a null record", async () => {
		globalThis.fetch = mockFetch(async (input) => {
			const url = String(input);
			if (url === "/health") return jsonOk({ ok: true, service: "vibe-tavern-api", time: "2026-12-13T00:00:00.000Z" });
			if (url === "/api/backup/restore/status") return new Response("down", { status: 500 });
			throw new Error(`unexpected ${url}`);
		});
		expect(await backupApi.askServerHealth()).toEqual({ kind: "serving", record: null });
	});

	it("a plain starting 503 keeps waiting", async () => {
		globalThis.fetch = mockFetch(async () =>
			healthJson(503, { ok: false, service: "vibe-tavern-api", error: "Server is still starting up" }),
		);
		expect(await backupApi.askServerHealth()).toEqual({ kind: "waiting" });
	});

	it("a 503 whose body carries a recovery object is the return", async () => {
		globalThis.fetch = mockFetch(async () =>
			healthJson(503, {
				ok: false,
				service: "vibe-tavern-api",
				error: "Server could not start — recovery mode",
				recovery: { stage: "database", storageUpdate: null, storeOpened: false },
			}),
		);
		expect(await backupApi.askServerHealth()).toEqual({ kind: "recovery" });
	});

	it("a 500 of any content type is failed (SU-12/A2 — the error page tells the person what to do)", async () => {
		globalThis.fetch = mockFetch(async () => new Response("<html>recover by hand</html>", { status: 500 }));
		expect(await backupApi.askServerHealth()).toEqual({ kind: "failed" });
	});

	it("a network error keeps waiting", async () => {
		globalThis.fetch = mockFetch(async () => {
			throw new TypeError("the process is down");
		});
		expect(await backupApi.askServerHealth()).toEqual({ kind: "waiting" });
	});

	it("a 503 whose body is not JSON keeps waiting", async () => {
		globalThis.fetch = mockFetch(async () => new Response("not json", { status: 503 }));
		expect(await backupApi.askServerHealth()).toEqual({ kind: "waiting" });
	});
});

describe("restoreRecordChanged — the changed-record derivation (RV-0b)", () => {
	const OUTCOME = {
		resultVersion: 1 as const,
		status: "applied" as const,
		mode: "merge" as const,
		nonce: "nonce-seam",
		restorePoint: null,
		reason: null,
		detail: null,
		movedAsideDir: null,
		appliedCount: 2,
		finishedAt: "2026-12-13T00:10:00.000Z",
	};

	it("a record absent after staging and present now is a change", () => {
		expect(backupApi.restoreRecordChanged(null, OUTCOME)).toBe(true);
	});

	it("a failed or empty read (null) is never a change", () => {
		expect(backupApi.restoreRecordChanged(OUTCOME, null)).toBe(false);
		expect(backupApi.restoreRecordChanged(null, null)).toBe(false);
	});

	it("the same finishedAt and nonce is the record the page already read", () => {
		expect(backupApi.restoreRecordChanged(OUTCOME, { ...OUTCOME })).toBe(false);
	});

	it("a differing finishedAt or nonce is a change", () => {
		expect(backupApi.restoreRecordChanged(OUTCOME, { ...OUTCOME, finishedAt: "2026-12-13T00:20:00.000Z" })).toBe(true);
		expect(backupApi.restoreRecordChanged(OUTCOME, { ...OUTCOME, nonce: "nonce-returned" })).toBe(true);
	});
});
