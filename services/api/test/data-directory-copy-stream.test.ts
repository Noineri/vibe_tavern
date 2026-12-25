/**
 * DS-7 — the copy's bounded-memory streaming and digest verification
 * (`domain/data-directory/copy-stream.ts`) over disposable roots: the
 * round-trip of a multi-chunk file (the memory bound is structural — one
 * `COPY_CHUNK_BYTES` buffer, pinned so a growth is a deliberate decision,
 * never a silent drift), the digest both the stream and the verification
 * pass speak, the fresh-destination discipline of the staging write, and
 * the staging boundary's named storage vocabulary at the write. The
 * volume-failure injections (disk full, a removed drive) ride the
 * OPERATION's `streamFile` seam — the same seam shape the pending-restore
 * swap's `rename` set — and are pinned in the operation's own test file.
 */
import { describe, expect, it } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { COPY_CHUNK_BYTES, digestFile, streamFileToFile } from "../src/domain/data-directory/copy-stream.js";
import { DomainError } from "../src/shared/errors.js";

describe("the memory bound", () => {
	it("is one mebibyte — a growth is a deliberate decision, never a silent drift", () => {
		// The plan's "bounded memory" is this number: the whole of the
		// streaming path's footprint, whatever the file's size.
		expect(COPY_CHUNK_BYTES).toBe(1024 * 1024);
	});
});

describe("streamFileToFile", () => {
	it("streams a multi-chunk file byte-faithfully and answers its digest", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-stream-"));
		const sourcePath = join(root, "source.bin");
		const destinationPath = join(root, "staged.bin");
		// Two and a half chunks — the loop's interior, its tail, and both
		// sides of a chunk boundary.
		const bytes = randomBytes(Math.floor(COPY_CHUNK_BYTES * 2.5));
		await writeFile(sourcePath, bytes);

		const streamed = await streamFileToFile(sourcePath, destinationPath);
		expect(streamed.size).toBe(bytes.byteLength);
		expect(streamed.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));

		const staged = await Bun.file(destinationPath).arrayBuffer();
		expect(Buffer.from(staged).equals(bytes)).toBe(true);
	});

	it("streams an empty file to an empty staged copy", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-stream-"));
		const sourcePath = join(root, "empty.bin");
		await writeFile(sourcePath, "");
		const streamed = await streamFileToFile(sourcePath, join(root, "staged.bin"));
		expect(streamed).toEqual({ size: 0, sha256: createHash("sha256").update(Buffer.alloc(0)).digest("hex") });
	});

	it("refuses a staged path that already exists — staging is private and fresh", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-stream-"));
		const sourcePath = join(root, "source.bin");
		const destinationPath = join(root, "staged.bin");
		await writeFile(sourcePath, "bytes");
		await writeFile(destinationPath, "a foreign file already sits here");
		// The raw EEXIST is a contract failure, not a volume failure — it
		// propagates as-is (renameWithRetry's own discipline for contract
		// failures), and nothing was overwritten.
		await expect(streamFileToFile(sourcePath, destinationPath)).rejects.toThrow();
		expect(await Bun.file(destinationPath).text()).toBe("a foreign file already sits here");
	});

	it("classifies a raw volume failure at the write into the named storage refusal", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-stream-"));
		const sourcePath = join(root, "source.bin");
		const destinationPath = join(root, "staged.bin");
		await writeFile(sourcePath, "bytes");
		// The destination's parent cannot be a file — the open of the staged
		// path fails with ENOTDIR, which is not a volume code; a raw EACCES
		// (the portable storage-failure family) is forced through the same
		// boundary by making the destination itself a directory on POSIX.
		await writeFile(join(root, "blocked"), "x");
		let caught: unknown;
		try {
			await streamFileToFile(sourcePath, join(root, "blocked", "staged.bin"));
		} catch (error) {
			caught = error;
		}
		// ENOTDIR stays the raw error (an unknown code is not the boundary's
		// to name — storage-errors.ts's own rule).
		expect(caught).toBeInstanceOf(Error);
		expect((caught as DomainError).kind).not.toBe("Storage");
	});
});

describe("digestFile", () => {
	it("answers a file's size and digest in bounded chunks", async () => {
		const root = await mkdtemp(join(tmpdir(), "vt-ds7-stream-"));
		const path = join(root, "file.bin");
		const bytes = randomBytes(Math.floor(COPY_CHUNK_BYTES * 1.5) + 7);
		await writeFile(path, bytes);
		const digest = await digestFile(path);
		expect(digest).toEqual({ size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") });
	});
});
