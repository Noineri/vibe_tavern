/**
 * BR-4 upload-staging tests (DATA_BACKUP_RESTORE_PLAN wave 3.1): the staging
 * module — start / chunk / complete / the start-up sweep — as plain functions
 * over a data dir, with NO database and NO Hono (the route layer is stage C).
 * Every test runs over a root the test itself creates (mkdtemp
 * `vt-upload-staging-`; no manual rm — no handle stays open across tests and
 * the test:file wrapper's private TEMP root is swept on exit).
 *
 * fork #2 of services/api/test/backup-create.test.ts (sha256Hex) — the tiny
 * digest helper; this file's other helpers are its own (a fixed-list file pin
 * instead of a recursive walk, an LCG chunk generator after backup-create's
 * fixture idiom, an expectDomainError unwrapper).
 *
 * The cases pin the wave contract: a > 128 MB total stream written as
 * generated-on-the-fly bytes in chunks assembles with matching size and
 * SHA-256; a wrong offset is refused with the current size and appends
 * nothing; a bad checksum or size at complete removes the staged upload and
 * is a named rejection; an id carrying a path fragment is refused BEFORE any
 * path is built; the sweep removes every child no live marker references and
 * this process never began (OF-2: the process's own uploads survive it), and
 * every foreign file survives; and the data-safety envelope — the live DB
 * stand-in and every pre-existing data-dir file stay byte-identical through
 * a full flow.
 */

// fork #2 of services/api/test/backup-create.test.ts (sha256Hex)
import { describe, it, expect } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAX_UPLOAD_CHUNK_BYTES,
	STAGED_ARCHIVE_NAME,
	appendStagedUploadChunk,
	backupStagingRoot,
	completeStagedUpload,
	sweepStagedUploads,
	startStagedUpload,
	stagedUploadArchivePath,
} from "../src/domain/backup/upload-staging.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/pending-restore-marker-live.js";
import { isExcludedDataDirPath } from "../src/domain/backup/backup-service.js";
import { STAGING_SPACE_MARGIN_BYTES } from "../src/domain/backup/storage-errors.js";
import { DomainError, isDomainError } from "../src/shared/errors.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Deterministic bytes of a given length (standard 32-bit LCG, no
 *  Math.random) — the same fixture idiom backup-create.test.ts uses. The
 *  precise `Uint8Array<ArrayBuffer>` return type keeps `toEqual` comparisons
 *  against freshly-read file bytes type-exact (TS 5.7's buffer generics). */
function makeChunkBytes(seed: number, length: number): Uint8Array<ArrayBuffer> {
	const bytes = new Uint8Array(length);
	let state = seed >>> 0;
	for (let i = 0; i < length; i++) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		bytes[i] = state >>> 24;
	}
	return bytes;
}

/**
 * The data-safety pin: hash a FIXED list of pre-existing files (read whole —
 * every file here is tiny) and list a fixed set of directories, so a full
 * staging flow can be asserted to have left every path outside
 * `backups/staging/` untouched.
 */
async function pinnedFileHashes(root: string, files: readonly string[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	for (const relative of files) {
		out.set(relative, sha256Hex(await readFile(join(root, ...relative.split("/")))));
	}
	return out;
}

async function sortedDirents(dir: string): Promise<string[]> {
	return (await readdir(dir)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Unwrap a caught rejection into its DomainError or fail the test. */
function expectDomainError(caught: unknown): DomainError {
	expect(caught).not.toBeNull();
	if (!isDomainError(caught)) throw new Error(`expected a DomainError, got: ${String(caught)}`);
	return caught;
}

/** Run an async call, resolve it into either its rejection or null. */
async function caughtRejection(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
	} catch (error) {
		return error;
	}
	return null;
}

/** The foreign classes the sweep must NEVER touch: the updater's pre-update
 *  snapshot, an automatic backup, a temp snapshot, a loose file directly in
 *  backups/, a data-dir content file, and a live-DB stand-in. */
const FOREIGN_FILES = [
	"vibe-tavern.db",
	"characters/test-character.txt",
	"backups/auto-2026-01-01T00-00-00-000Z.vtbackup",
	"backups/pre-update-1.5.1.db",
	"backups/.tmp-vtbackup-2026-01-01T00-00-00-000Z-abc12345.db",
	"backups/loose-file.txt",
] as const;

async function makeDataDir(): Promise<string> {
	return await mkdtemp(join(tmpdir(), "vt-upload-staging-"));
}

/** Seed one file of every foreign class, each with distinctive bytes. */
async function seedForeignFiles(dataDir: string): Promise<void> {
	await mkdir(join(dataDir, "characters"), { recursive: true });
	await mkdir(join(dataDir, "backups"), { recursive: true });
	for (const [index, relative] of FOREIGN_FILES.entries()) {
		await writeFile(join(dataDir, ...relative.split("/")), makeChunkBytes(1000 + index, 64 + index));
	}
}

/** A small three-chunk upload through the real module; returns the ids and
 *  the exact byte sequence the assembled archive must carry. */
async function seedThreeChunkUpload(dataDir: string, seed: number): Promise<{ uploadId: string; bytes: Uint8Array<ArrayBuffer> }> {
	const started = await startStagedUpload(dataDir);
	const chunks = [makeChunkBytes(seed, 512), makeChunkBytes(seed + 1, 300), makeChunkBytes(seed + 2, 76)];
	const bytes = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		const progress = await appendStagedUploadChunk(dataDir, started.uploadId, offset, chunk);
		expect(progress.stagedBytes).toBe(offset + chunk.byteLength);
		offset += chunk.byteLength;
	}
	return { uploadId: started.uploadId, bytes };
}

describe("startStagedUpload", () => {
	it("issues a server-generated UUID and creates its staging directory", async () => {
		const dataDir = await makeDataDir();
		const started = await startStagedUpload(dataDir);
		expect(started.uploadId).toMatch(UUID_PATTERN);
		expect(started.stagingDir).toBe(join(backupStagingRoot(dataDir), started.uploadId));
		expect(started.archivePath).toBe(stagedUploadArchivePath(dataDir, started.uploadId));
		const stagingChildren = await readdir(backupStagingRoot(dataDir));
		expect(stagingChildren).toEqual([started.uploadId]);
		// No chunk has arrived yet — no archive file exists.
		expect(await stat(started.archivePath).then(() => true, () => false)).toBe(false);
	});

	it("issues distinct ids to distinct uploads", async () => {
		const dataDir = await makeDataDir();
		const first = await startStagedUpload(dataDir);
		const second = await startStagedUpload(dataDir);
		expect(second.uploadId).not.toBe(first.uploadId);
		expect((await readdir(backupStagingRoot(dataDir))).sort()).toEqual([first.uploadId, second.uploadId].sort());
	});
});

describe("appendStagedUploadChunk", () => {
	it("accepts a chunk at the current end and reports the new staged size", async () => {
		const dataDir = await makeDataDir();
		const started = await startStagedUpload(dataDir);
		const first = makeChunkBytes(11, 100);
		const progress = await appendStagedUploadChunk(dataDir, started.uploadId, 0, first);
		expect(progress.stagedBytes).toBe(first.byteLength);
		expect(new Uint8Array(await readFile(started.archivePath))).toEqual(first);
		const second = makeChunkBytes(12, 50);
		const afterSecond = await appendStagedUploadChunk(dataDir, started.uploadId, first.byteLength, second);
		expect(afterSecond.stagedBytes).toBe(first.byteLength + second.byteLength);
		const onDisk = new Uint8Array(await readFile(started.archivePath));
		expect(onDisk.byteLength).toBe(first.byteLength + second.byteLength);
		expect(onDisk.slice(0, first.byteLength)).toEqual(first);
		expect(onDisk.slice(first.byteLength)).toEqual(second);
	});

	it("refuses a wrong offset with the current size and appends nothing", async () => {
		const dataDir = await makeDataDir();
		const started = await startStagedUpload(dataDir);
		const first = makeChunkBytes(21, 100);
		await appendStagedUploadChunk(dataDir, started.uploadId, 0, first);
		const late = makeChunkBytes(22, 40);
		const caught = expectDomainError(
			await caughtRejection(() => appendStagedUploadChunk(dataDir, started.uploadId, first.byteLength + 100, late)),
		);
		expect(caught.kind).toBe("Conflict");
		expect(caught.details?.reason).toBe("offset_mismatch");
		expect(caught.details?.currentSize).toBe(first.byteLength);
		expect(caught.details?.declaredOffset).toBe(first.byteLength + 100);
		// Nothing was appended: the staged bytes are still exactly the first chunk.
		expect(new Uint8Array(await readFile(started.archivePath))).toEqual(first);
	});

	it("refuses a chunk larger than the per-chunk ceiling and stores nothing", async () => {
		const dataDir = await makeDataDir();
		const started = await startStagedUpload(dataDir);
		const oversized = makeChunkBytes(31, MAX_UPLOAD_CHUNK_BYTES + 1);
		const caught = expectDomainError(
			await caughtRejection(() => appendStagedUploadChunk(dataDir, started.uploadId, 0, oversized)),
		);
		expect(caught.kind).toBe("Validation");
		expect(caught.details?.reason).toBe("chunk_too_large");
		expect(caught.details?.maxChunkBytes).toBe(MAX_UPLOAD_CHUNK_BYTES);
		// The rejection never created the archive file.
		expect(await stat(started.archivePath).then(() => true, () => false)).toBe(false);
	});

	it("refuses an id carrying a path fragment before any path is built", async () => {
		const dataDir = await makeDataDir();
		const bytes = makeChunkBytes(41, 10);
		for (const hostile of ["../x", "a/b", ""]) {
			const caught = expectDomainError(await caughtRejection(() => appendStagedUploadChunk(dataDir, hostile, 0, bytes)));
			expect(caught.kind).toBe("Validation");
			expect(caught.details?.reason).toBe("invalid_upload_id");
		}
		// Refused BEFORE any path was built: not even backups/ exists.
		expect(await stat(join(dataDir, "backups")).then(() => true, () => false)).toBe(false);
		expect((await readdir(dataDir)).length).toBe(0);
	});

	it("reports an unknown upload as NotFound", async () => {
		const dataDir = await makeDataDir();
		const ghostId = crypto.randomUUID();
		const caught = expectDomainError(
			await caughtRejection(() => appendStagedUploadChunk(dataDir, ghostId, 0, makeChunkBytes(51, 10))),
		);
		expect(caught.kind).toBe("NotFound");
		expect(caught.details?.reason).toBe("unknown_upload");
		expect(caught.resource).toBe("Backup upload");
	});
});

describe("completeStagedUpload", () => {
	it("verifies size and SHA-256 and keeps the staged archive", async () => {
		const dataDir = await makeDataDir();
		const { uploadId, bytes } = await seedThreeChunkUpload(dataDir, 61);
		const archivePath = stagedUploadArchivePath(dataDir, uploadId);
		const completed = await completeStagedUpload(dataDir, uploadId, bytes.byteLength, sha256Hex(bytes));
		expect(completed.uploadId).toBe(uploadId);
		expect(completed.archivePath).toBe(archivePath);
		expect(completed.size).toBe(bytes.byteLength);
		expect(completed.sha256).toBe(sha256Hex(bytes));
		// The assembled archive stays for validation (BR-5) — byte-exact.
		expect((await stat(archivePath)).size).toBe(bytes.byteLength);
		expect(new Uint8Array(await readFile(archivePath))).toEqual(bytes);
		expect(await stat(join(backupStagingRoot(dataDir), uploadId)).then(
			() => true,
			() => false,
		)).toBe(true);
	});

	it("removes the staged upload when the checksum does not match", async () => {
		const dataDir = await makeDataDir();
		const { uploadId, bytes } = await seedThreeChunkUpload(dataDir, 71);
		const wrongHex = sha256Hex(makeChunkBytes(72, bytes.byteLength));
		expect(wrongHex).not.toBe(sha256Hex(bytes));
		const caught = expectDomainError(
			await caughtRejection(() => completeStagedUpload(dataDir, uploadId, bytes.byteLength, wrongHex)),
		);
		expect(caught.kind).toBe("Unprocessable");
		expect(caught.details?.reason).toBe("checksum_mismatch");
		// A failed verification never leaves a staged upload behind.
		expect(await stat(join(backupStagingRoot(dataDir), uploadId)).then(() => true, () => false)).toBe(false);
	});

	it("removes the staged upload when the size does not match", async () => {
		const dataDir = await makeDataDir();
		const { uploadId, bytes } = await seedThreeChunkUpload(dataDir, 81);
		const caught = expectDomainError(
			await caughtRejection(() => completeStagedUpload(dataDir, uploadId, bytes.byteLength + 1, sha256Hex(bytes))),
		);
		expect(caught.kind).toBe("Unprocessable");
		expect(caught.details?.reason).toBe("size_mismatch");
		expect(caught.details?.stagedSize).toBe(bytes.byteLength);
		expect(caught.details?.declaredSize).toBe(bytes.byteLength + 1);
		expect(await stat(join(backupStagingRoot(dataDir), uploadId)).then(() => true, () => false)).toBe(false);
	});

	it("refuses malformed declared values without removing the staged upload", async () => {
		const dataDir = await makeDataDir();
		const { uploadId, bytes } = await seedThreeChunkUpload(dataDir, 91);
		const badChecksum = expectDomainError(
			await caughtRejection(() => completeStagedUpload(dataDir, uploadId, bytes.byteLength, "NOT-A-HASH")),
		);
		expect(badChecksum.kind).toBe("Validation");
		expect(badChecksum.details?.reason).toBe("invalid_checksum");
		const badSize = expectDomainError(
			await caughtRejection(() => completeStagedUpload(dataDir, uploadId, -1, sha256Hex(bytes))),
		);
		expect(badSize.kind).toBe("Validation");
		expect(badSize.details?.reason).toBe("invalid_declared_size");
		// Malformed input is a client bug — the staged upload itself is fine.
		expect(await stat(stagedUploadArchivePath(dataDir, uploadId)).then(() => true, () => false)).toBe(true);
	});

	it("reports an unknown upload as NotFound", async () => {
		const dataDir = await makeDataDir();
		const ghostId = crypto.randomUUID();
		const caught = expectDomainError(
			await caughtRejection(() => completeStagedUpload(dataDir, ghostId, 10, sha256Hex(makeChunkBytes(101, 10)))),
		);
		expect(caught.kind).toBe("NotFound");
		expect(caught.details?.reason).toBe("unknown_upload");
	});

	it("refuses an id carrying a path fragment before any path is built", async () => {
		const dataDir = await makeDataDir();
		const caught = expectDomainError(
			await caughtRejection(() => completeStagedUpload(dataDir, "../x", 10, sha256Hex(makeChunkBytes(111, 10)))),
		);
		expect(caught.details?.reason).toBe("invalid_upload_id");
		expect(await stat(join(dataDir, "backups")).then(() => true, () => false)).toBe(false);
	});
});

describe("resume", () => {
	it("a client resumes from the byte offset the server reports", async () => {
		const dataDir = await makeDataDir();
		const started = await startStagedUpload(dataDir);
		const chunks = [makeChunkBytes(121, 200), makeChunkBytes(122, 150), makeChunkBytes(123, 250), makeChunkBytes(124, 100)];
		const expected = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
		let offset = 0;
		// Two chunks land; then the client's view is STALE — it retries chunk
		// three from the wrong offset (as after a reconnect).
		for (const chunk of chunks.slice(0, 2)) {
			expected.set(chunk, offset);
			await appendStagedUploadChunk(dataDir, started.uploadId, offset, chunk);
			offset += chunk.byteLength;
		}
		const stale = expectDomainError(
			await caughtRejection(() => appendStagedUploadChunk(dataDir, started.uploadId, 0, chunks[2] as Uint8Array)),
		);
		expect(stale.details?.reason).toBe("offset_mismatch");
		// The mismatch carries the current size — the resume point.
		expect(stale.details?.currentSize).toBe(offset);
		// Resume exactly there; the remaining chunks complete the upload.
		for (const chunk of chunks.slice(2)) {
			expected.set(chunk, offset);
			const progress = await appendStagedUploadChunk(dataDir, started.uploadId, offset, chunk);
			expect(progress.stagedBytes).toBe(offset + chunk.byteLength);
			offset += chunk.byteLength;
		}
		const completed = await completeStagedUpload(dataDir, started.uploadId, offset, sha256Hex(expected));
		expect(completed.size).toBe(expected.byteLength);
		expect(completed.sha256).toBe(sha256Hex(expected));
	});
});

describe("a > 128 MB total stream in chunks", () => {
	it("assembles a 136 MiB chunked stream with matching size and SHA-256", async () => {
		const dataDir = await makeDataDir();
		const started = await startStagedUpload(dataDir);
		const chunkBytes = 8 * 1024 * 1024;
		const chunkCount = 17; // 136 MiB — above Bun's 128 MB default request cap
		const hasher = new Bun.CryptoHasher("sha256");
		let offset = 0;
		for (let index = 0; index < chunkCount; index++) {
			// Generated on the fly, one chunk at a time — never the whole
			// stream in memory.
			const chunk = makeChunkBytes(0xb40000 + index, chunkBytes);
			hasher.update(chunk);
			const progress = await appendStagedUploadChunk(dataDir, started.uploadId, offset, chunk);
			expect(progress.stagedBytes).toBe(offset + chunkBytes);
			offset += chunkBytes;
		}
		const expectedSha256 = hasher.digest("hex");
		const completed = await completeStagedUpload(dataDir, started.uploadId, offset, expectedSha256);
		expect(completed.size).toBe(chunkCount * chunkBytes);
		expect(completed.sha256).toBe(expectedSha256);
		expect((await stat(completed.archivePath)).size).toBe(chunkCount * chunkBytes);
	}, 120_000);
});

/** A pending-restore marker file written directly (raw JSON — the sweep's
 *  reader trusts nothing beyond the shape), naming `extractionDir` under the
 *  staging root as a live swap's referenced material. */
async function writeSweepMarker(dataDir: string, fields: Record<string, unknown>): Promise<void> {
	await mkdir(join(dataDir, "backups"), { recursive: true });
	await writeFile(pendingRestoreMarkerPath(dataDir), `${JSON.stringify({ markerVersion: 1, mode: "replace", ...fields })}\n`, "utf-8");
}

describe("sweepStagedUploads", () => {
	it("removes every direct child of staging/ and nothing else", async () => {
		const dataDir = await makeDataDir();
		await seedForeignFiles(dataDir);
		// Two staged upload DIRECTORIES (one with nested content) and a stray
		// FILE directly in staging/ — all three are the sweep's own domain.
		const firstId = crypto.randomUUID();
		const secondId = crypto.randomUUID();
		await mkdir(join(backupStagingRoot(dataDir), firstId), { recursive: true });
		await writeFile(stagedUploadArchivePath(dataDir, firstId), makeChunkBytes(131, 128));
		await mkdir(join(backupStagingRoot(dataDir), secondId, "nested"), { recursive: true });
		await writeFile(join(backupStagingRoot(dataDir), secondId, "nested", "piece.bin"), makeChunkBytes(132, 32));
		const strayName = "stray-not-a-uuid.bin";
		await writeFile(join(backupStagingRoot(dataDir), strayName), makeChunkBytes(133, 16));

		const before = await pinnedFileHashes(dataDir, FOREIGN_FILES);
		const swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([firstId, secondId, strayName].sort());
		expect(await readdir(backupStagingRoot(dataDir))).toEqual([]);
		// Every foreign file survives byte-identical; the directories that hold
		// them are untouched.
		expect(await pinnedFileHashes(dataDir, FOREIGN_FILES)).toEqual(before);
		expect(await sortedDirents(join(dataDir, "backups"))).toEqual(
			["auto-2026-01-01T00-00-00-000Z.vtbackup", "pre-update-1.5.1.db", ".tmp-vtbackup-2026-01-01T00-00-00-000Z-abc12345.db", "loose-file.txt", "staging"].sort(),
		);
	});

	it("RV-3: a live marker's referenced upload dir survives — only the unreferenced children are removed", async () => {
		const dataDir = await makeDataDir();
		const keptId = crypto.randomUUID();
		const abandonedId = crypto.randomUUID();
		await mkdir(join(backupStagingRoot(dataDir), keptId), { recursive: true });
		await writeFile(stagedUploadArchivePath(dataDir, keptId), makeChunkBytes(151, 128));
		await mkdir(join(backupStagingRoot(dataDir), keptId, "extracted", "characters"), { recursive: true });
		await writeFile(join(backupStagingRoot(dataDir), keptId, "extracted", "characters", "mira.json"), makeChunkBytes(152, 64));
		await mkdir(join(backupStagingRoot(dataDir), abandonedId), { recursive: true });
		await writeFile(stagedUploadArchivePath(dataDir, abandonedId), makeChunkBytes(153, 32));
		// The live swap's extraction lives INSIDE the kept upload dir — the
		// marker's extractionDir is the validator's `extracted/` layout, three
		// segments under backups/.
		await writeSweepMarker(dataDir, {
			extractionDir: `backups/staging/${keptId}/extracted`,
			restorePoint: "pre-restore-2026-12-04T12-00-00-000Z.vtbackup",
			nonce: "nonce-sweep-live",
		});
		// The bytes the spared dir must still carry after the sweep (read back
		// before it — read-to-read compares, the file's own idiom).
		const keptArchiveBytes = await readFile(stagedUploadArchivePath(dataDir, keptId));
		const keptExtractionBytes = await readFile(join(backupStagingRoot(dataDir), keptId, "extracted", "characters", "mira.json"));

		const swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([abandonedId]);
		// The referenced dir survives WHOLE — the staged archive and the
		// extraction the next start's swap consumes, byte-identical.
		expect(await readFile(stagedUploadArchivePath(dataDir, keptId))).toEqual(keptArchiveBytes);
		expect(await readFile(join(backupStagingRoot(dataDir), keptId, "extracted", "characters", "mira.json"))).toEqual(keptExtractionBytes);
	});

	it("RV-3: the spared child is derived from any depth under the upload dir, never from a foreign prefix", async () => {
		const dataDir = await makeDataDir();
		const keptId = crypto.randomUUID();
		const foreignId = crypto.randomUUID();
		await mkdir(join(backupStagingRoot(dataDir), keptId, "a", "b", "c"), { recursive: true });
		await mkdir(join(backupStagingRoot(dataDir), foreignId), { recursive: true });
		// A deep extraction under the kept dir is still that dir's reference…
		await writeSweepMarker(dataDir, { extractionDir: `backups/staging/${keptId}/a/b/c/leaf` });
		let swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([foreignId]);
		expect(await readdir(backupStagingRoot(dataDir))).toEqual([keptId]);

		// …while a marker naming material OUTSIDE staging/ references nothing
		// in it — everything is abandoned, exactly as with no marker.
		await rm(pendingRestoreMarkerPath(dataDir));
		await writeSweepMarker(dataDir, { extractionDir: "characters/mira" });
		swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([keptId]);
		expect(await readdir(backupStagingRoot(dataDir))).toEqual([]);
	});

	it("RV-3: a resolved marker (a finished-outcome record) spares nothing — the sweep is its cleanup", async () => {
		const dataDir = await makeDataDir();
		const id = crypto.randomUUID();
		await mkdir(join(backupStagingRoot(dataDir), id, "extracted"), { recursive: true });
		await writeSweepMarker(dataDir, { extractionDir: `backups/staging/${id}/extracted`, swapCompleted: true });

		const swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([id]);
		expect(await readdir(backupStagingRoot(dataDir))).toEqual([]);
	});

	it("RV-3: a live but unreadable marker sweeps NOTHING — the need is unknown, never proven absent", async () => {
		const dataDir = await makeDataDir();
		const id = crypto.randomUUID();
		await mkdir(join(backupStagingRoot(dataDir), id), { recursive: true });
		await writeFile(stagedUploadArchivePath(dataDir, id), makeChunkBytes(154, 32));
		await mkdir(join(dataDir, "backups"), { recursive: true });
		await writeFile(pendingRestoreMarkerPath(dataDir), "{ this is not json", "utf-8");

		const swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([]);
		expect(await readdir(backupStagingRoot(dataDir))).toEqual([id]);
	});

	it("is a no-op when staging/ does not exist and creates nothing", async () => {
		const dataDir = await makeDataDir();
		await seedForeignFiles(dataDir);
		const before = await pinnedFileHashes(dataDir, FOREIGN_FILES);
		const swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([]);
		// The sweep never CREATES staging/ — only a first upload start does.
		expect(await stat(backupStagingRoot(dataDir)).then(() => true, () => false)).toBe(false);
		expect(await pinnedFileHashes(dataDir, FOREIGN_FILES)).toEqual(before);
	});

	it("OF-2: an upload begun in this process survives the sweep mid-chunks and completes", async () => {
		const dataDir = await makeDataDir();
		// This process accepted the upload (readiness precedes the sweep): its
		// id is live, whatever stage the flow stands in.
		const started = await startStagedUpload(dataDir);
		const first = makeChunkBytes(301, 200);
		await appendStagedUploadChunk(dataDir, started.uploadId, 0, first);
		// The abandoned class stays the abandoned class: a staging child this
		// process never began (an earlier process's leftover) is still removed.
		const abandonedId = crypto.randomUUID();
		await mkdir(join(backupStagingRoot(dataDir), abandonedId), { recursive: true });
		await writeFile(stagedUploadArchivePath(dataDir, abandonedId), makeChunkBytes(302, 32));

		const swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([abandonedId]);
		// The active upload's staged bytes survive the sweep whole.
		expect(new Uint8Array(await readFile(stagedUploadArchivePath(dataDir, started.uploadId)))).toEqual(first);

		// The upload continues after the sweep and completes: the sweep never
		// cost it a byte.
		const second = makeChunkBytes(303, 100);
		const progress = await appendStagedUploadChunk(dataDir, started.uploadId, first.byteLength, second);
		expect(progress.stagedBytes).toBe(first.byteLength + second.byteLength);
		const expected = new Uint8Array(first.byteLength + second.byteLength);
		expected.set(first, 0);
		expected.set(second, first.byteLength);
		const completed = await completeStagedUpload(dataDir, started.uploadId, expected.byteLength, sha256Hex(expected));
		expect(completed.size).toBe(expected.byteLength);
		expect(completed.sha256).toBe(sha256Hex(expected));
	});

	it("OF-2: a completed upload this process verified still survives the sweep — the validator may consume it next", async () => {
		const dataDir = await makeDataDir();
		const { uploadId, bytes } = await seedThreeChunkUpload(dataDir, 311);
		await completeStagedUpload(dataDir, uploadId, bytes.byteLength, sha256Hex(bytes));

		const swept = await sweepStagedUploads(dataDir);
		expect(swept.removedUploadIds).toEqual([]);
		// The verified archive stays byte-exact in staging for BR-5's
		// validation; the next process's sweep is what reclaims a client
		// that vanished after completing.
		expect((await stat(stagedUploadArchivePath(dataDir, uploadId))).size).toBe(bytes.byteLength);
	});
});

describe("data-safety envelope", () => {
	it("leaves every file outside backups/staging/ byte-identical through a full flow", async () => {
		const dataDir = await makeDataDir();
		await seedForeignFiles(dataDir);
		const filesBefore = await pinnedFileHashes(dataDir, FOREIGN_FILES);
		const dataDirListingBefore = await sortedDirents(dataDir);
		const charactersListingBefore = await sortedDirents(join(dataDir, "characters"));
		const backupsListingBefore = await sortedDirents(join(dataDir, "backups"));

		// A complete successful upload, a FAILED verification, and the sweep —
		// the whole staging lifecycle in one flow.
		const { uploadId, bytes } = await seedThreeChunkUpload(dataDir, 141);
		await completeStagedUpload(dataDir, uploadId, bytes.byteLength, sha256Hex(bytes));
		const failed = await startStagedUpload(dataDir);
		await appendStagedUploadChunk(dataDir, failed.uploadId, 0, makeChunkBytes(142, 64));
		await caughtRejection(() => completeStagedUpload(dataDir, failed.uploadId, 64, sha256Hex(makeChunkBytes(143, 64))));
		await sweepStagedUploads(dataDir);

		expect(await pinnedFileHashes(dataDir, FOREIGN_FILES)).toEqual(filesBefore);
		expect(await sortedDirents(dataDir)).toEqual(dataDirListingBefore);
		expect(await sortedDirents(join(dataDir, "characters"))).toEqual(charactersListingBefore);
		// backups/ gained only the staging folder — every pre-existing entry
		// is still there.
		expect(await sortedDirents(join(dataDir, "backups"))).toEqual([...backupsListingBefore, "staging"].sort());
		// The sweep left staging/ itself in place, holding the one upload this
		// process began and verified (OF-2: its liveness entry spares it — the
		// validator may consume it next); the failed verification's dir was
		// already removed by the complete call itself.
		expect(await readdir(backupStagingRoot(dataDir))).toEqual([uploadId]);
	});

	it("staged paths are excluded from backups by the one exclusion list", () => {
		const uploadId = crypto.randomUUID();
		expect(isExcludedDataDirPath(`backups/staging/${uploadId}/${STAGED_ARCHIVE_NAME}`)).toBe(true);
		expect(isExcludedDataDirPath("backups/staging")).toBe(true);
	});
});

// RV-5b (wave 9 item 5, second half): the upload's own storage boundary. The
// numbers are the tests' to inject — the probe seam answers "not enough",
// the write seam throws the system's no-space error at the real append
// boundary, and the REAL module function above the seams is what runs.
describe("appendStagedUploadChunk — the storage boundary (RV-5b)", () => {
	it("asks the volume for the chunk's room before the write; not enough is the named refusal, nothing written", async () => {
		const dataDir = await makeDataDir();
		const started = await startStagedUpload(dataDir);
		const chunk = makeChunkBytes(201, 64);
		let writes = 0;
		const caught = await caughtRejection(() =>
			appendStagedUploadChunk(dataDir, started.uploadId, 0, chunk, {
				statFree: async () => 0,
				write: async () => {
					writes += 1;
				},
			}),
		);
		const error = expectDomainError(caught);
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.requiredBytes).toBe(chunk.byteLength + STAGING_SPACE_MARGIN_BYTES);
		expect(error.details?.freeBytes).toBe(0);
		// The refusal fired BEFORE the append — the write seam was never called.
		expect(writes).toBe(0);
		expect(
			await stat(join(backupStagingRoot(dataDir), started.uploadId, STAGED_ARCHIVE_NAME)).then(
				() => true,
				() => false,
			),
		).toBe(false);
	});

	it("a no-space failure of the write itself is the named storage error carrying the system code", async () => {
		const dataDir = await makeDataDir();
		const started = await startStagedUpload(dataDir);
		const caught = await caughtRejection(() =>
			appendStagedUploadChunk(dataDir, started.uploadId, 0, makeChunkBytes(202, 64), {
				// No statFree override: the real probe answers this machine's
				// volume, the chunk fits, and the WRITE is what fails — the
				// system's own ENOSPC, thrown at the append boundary.
				write: async () => {
					throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
				},
			}),
		);
		const error = expectDomainError(caught);
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.code).toBe("ENOSPC");
	});
});
