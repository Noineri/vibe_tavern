/**
 * The copy's file streaming and digest verification (DS-7 of the
 * data-directory switch plan) — the ONE bounded-memory path a regular
 * file takes from the source library into the operation's private staging
 * directory on the destination volume, and the ONE digest reading both
 * sides of a staged file are compared through. "Stream regular files with
 * bounded memory" (the plan's line) is this module's whole contract: one
 * fixed-size buffer, a read→write→hash loop, never a whole file in
 * memory — a multi-gigabyte model cache rides exactly like a small
 * portrait.
 *
 * The stream hashes the bytes WHILE it moves them — the stream-time digest
 * is the reference the operation's verification pass re-reads both sides
 * against: the staged file re-read at its destination must still hash to
 * it (a write that landed torn, or a disk that flipped a byte after the
 * write, refuses the publication), and the source re-read must hash to it
 * too (a write that landed in the SOURCE after the operation drained its
 * writers refuses the publication as the late write it is — the plan's
 * "only a verified target can be published").
 *
 * Volume failures at the write boundary follow the staging boundary's ONE
 * discipline (storage-errors.ts, the OF-1 owner ruling): a raw error whose
 * system code names a volume failure leaves as the named `Storage`
 * refusal (`insufficient_space` / `storage_failure`), thrown for the
 * caller to map — a full disk is never the archive's fault and never an
 * unnamed 500. Everything else stays exactly what it was.
 */

import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { storageErrorOrOriginal } from "../backup/storage-errors.js";

/** The memory bound — one buffer of this many bytes is the whole of the
 *  streaming path's footprint, whatever the file's size. Small enough to
 *  sit in any cache, large enough that a gigabyte rides in a thousand
 *  waits rather than a million. */
export const COPY_CHUNK_BYTES = 1024 * 1024;

/** One file's content facts — the digest is lowercase hex, the shape the
 *  manifest and the verification comparisons already speak. */
export interface FileDigest {
	readonly size: number;
	readonly sha256: string;
}

/**
 * Stream one regular file into a fresh destination path, hashing the
 * bytes as they move — bounded memory (one `COPY_CHUNK_BYTES` buffer),
 * never a whole file loaded. The destination is created with `"wx"`:
 * a staged path that already exists is a bug at the call site (staging
 * is private and per-operation), refused loudly instead of silently
 * overwritten. Volume failures at the boundary leave as the named
 * `Storage` refusal; everything else propagates as-is.
 */
export async function streamFileToFile(sourcePath: string, destinationPath: string): Promise<FileDigest> {
	const hash = createHash("sha256");
	let bytesStreamed = 0;
	try {
		const source = await open(sourcePath, "r");
		let destination;
		try {
			destination = await open(destinationPath, "wx");
			const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
			for (;;) {
				const { bytesRead } = await source.read(buffer, 0, COPY_CHUNK_BYTES, null);
				if (bytesRead === 0) break;
				const chunk = buffer.subarray(0, bytesRead);
				hash.update(chunk);
				await destination.write(chunk);
				bytesStreamed += bytesRead;
			}
		} finally {
			await source.close();
			await destination?.close();
		}
	} catch (error) {
		throw storageErrorOrOriginal(error, destinationPath);
	}
	return { size: bytesStreamed, sha256: hash.digest("hex") };
}

/**
 * One file's digest and size, read in bounded chunks — the verification
 * pass's reader for BOTH sides of every staged file. Never a whole file
 * in memory; the hash is the plan's "digests" comparison, the size its
 * "sizes".
 */
export async function digestFile(path: string): Promise<FileDigest> {
	const hash = createHash("sha256");
	const source = await open(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
		let size = 0;
		for (;;) {
			const { bytesRead } = await source.read(buffer, 0, COPY_CHUNK_BYTES, null);
			if (bytesRead === 0) break;
			hash.update(buffer.subarray(0, bytesRead));
			size += bytesRead;
		}
		return { size, sha256: hash.digest("hex") };
	} finally {
		await source.close();
	}
}
