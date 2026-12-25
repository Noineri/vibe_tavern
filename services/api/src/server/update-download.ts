/**
 * The updater's streaming download — extracted from server/updater.ts (DS-4
 * of the data-directory switch plan) when the protected-name wiring and the
 * rollback listing's refusal handling needed room in that file, which sits
 * over the architecture gate's line cap on the baseline. Moved VERBATIM,
 * comments included; updater.ts re-exports it so importers keep their path.
 */

import { createHash } from "node:crypto";

/** What a completed download produced, so nothing has to re-read the file. */
export interface DownloadOutcome {
	/** Lowercase hex SHA-256 of everything written, computed during the download. */
	readonly sha256: string;
	readonly bytes: number;
}

/**
 * Download a URL to a local file path with optional progress reporting,
 * hashing the bytes in the same pass.
 *
 * Each chunk goes straight to a FileSink and into the digest, so peak memory
 * is one chunk regardless of archive size. The previous implementation
 * accumulated every chunk in an array, allocated a second full-size copy to
 * concatenate them for `Bun.write`, and then `verifyChecksum` read the whole
 * file back a third time — roughly 3× a 63–76 MB artifact resident at once.
 *
 * Throws on non-2xx or network error.
 */
export async function downloadToPathWithProgress(
	url: string,
	destPath: string,
	onProgress?: (receivedBytes: number | undefined, totalBytes: number | undefined) => void,
): Promise<DownloadOutcome> {
	const response = await fetch(url, {
		headers: { "User-Agent": "vibe-tavern-updater" },
		signal: AbortSignal.timeout(300_000),
	});
	if (!response.ok || !response.body) {
		throw new Error(`Download failed: HTTP ${response.status} ${response.statusText}`);
	}
	// Absent on chunked responses, and not guaranteed to be a number when
	// present — a NaN here would reach the UI's progress bar as a NaN width.
	const contentLengthHeader = response.headers.get("content-length");
	const parsedLength = contentLengthHeader === null ? Number.NaN : Number.parseInt(contentLengthHeader, 10);
	const total = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : undefined;

	const hash = createHash("sha256");
	const sink = Bun.file(destPath).writer();
	const reader = response.body.getReader();
	let received = 0;

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value || value.byteLength === 0) continue;
			hash.update(value);
			sink.write(value);
			// Await the flush so the sink's buffer cannot grow without bound if
			// the network outruns the disk.
			await sink.flush();
			received += value.byteLength;
			onProgress?.(received, total);
		}
		await sink.end();
	} catch (err) {
		// Discard whatever landed; the caller nukes the staging dir anyway, but
		// leaving the sink open would keep the fd around until GC. FileSink.end()
		// returns number | Promise<number>, so normalize before catching.
		await Promise.resolve(sink.end()).catch((endErr: unknown) => {
			console.error(
				"[updater] closing the partial download failed:",
				endErr instanceof Error ? endErr.message : String(endErr),
			);
		});
		throw err;
	}

	return { sha256: hash.digest("hex").toLowerCase(), bytes: received };
}
