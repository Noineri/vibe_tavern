/**
 * The merge analysis's temp-copy removal (FIX-V1). Extracted VERBATIM from
 * backup-merge-analysis.ts (which re-exports both symbols so every importer
 * keeps its path) when BR-12c's counting pushed that file over its 800-line
 * arch-gate cap — the same extraction-only remedy as every phase helper
 * before. The removal is shared with the legacy WAL reconcile
 * (legacy-wal-reconcile.ts), which removes its own temp database through the
 * same budgeted backoff.
 */

import { rm } from "node:fs/promises";

/**
 * The temp copy's removal budget (FIX-V1): bun:sqlite releases the file
 * handles ASYNCHRONOUSLY after sqlite.close() — measured 400 ms idle, 0.7–1.5
 * s under load, and BEYOND the old 0/0.5/1/2 s window on the live install's
 * first validation (the ~700 MB copy then waited for BR-4's start-up sweep).
 * The attempts back off over TENS OF SECONDS (0 + 1 + 2 + 4 + 8 + 16 = 31 s):
 * a prompt removal when the handle releases, a window the release always
 * fits — and only the locked attempts pay the wait, so a clean close still
 * removes on the first try. A failure that survives the whole budget stays a
 * warning, never a failed analysis: the copy is `.tmp-`-named inside BR-4's
 * staging tree, whose start-up sweep removes leftovers.
 */
export const TEMP_COPY_REMOVAL_DELAYS_MS: readonly number[] = [0, 1000, 2000, 4000, 8000, 16000];

/**
 * Remove the analysis's temp-copy paths (the `-wal`/`-shm` sidecars first,
 * then the copy itself — the caller owns the order), retrying each through
 * {@link TEMP_COPY_REMOVAL_DELAYS_MS} for the OS's asynchronous handle
 * release, and logging a warning when a path survives the whole budget.
 * Non-fatal by contract. The io seams exist for the tests; production uses
 * the defaults (node's `rm`, the wall clock, `console.warn`).
 */
export async function removeTempCopyPaths(
	paths: readonly string[],
	io: {
		readonly rm?: (path: string) => Promise<void>;
		readonly delay?: (ms: number) => Promise<void>;
		readonly warn?: (message: string) => void;
	} = {},
): Promise<void> {
	const doRemove = io.rm ?? ((path: string) => rm(path, { force: true }));
	const delay = io.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const warn = io.warn ?? ((message: string) => console.warn(message));
	for (const path of paths) {
		let removed = false;
		let lastError: unknown = null;
		for (const delayMs of TEMP_COPY_REMOVAL_DELAYS_MS) {
			if (delayMs > 0) await delay(delayMs);
			try {
				await doRemove(path);
				removed = true;
				break;
			} catch (error) {
				lastError = error;
			}
		}
		if (!removed) {
			warn(`[backup] merge analysis: the temp copy could not be removed and is left for the staging sweep — ${path} (${lastError instanceof Error ? lastError.message : String(lastError)})`);
		}
	}
}
