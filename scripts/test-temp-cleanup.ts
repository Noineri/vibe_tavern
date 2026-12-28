/**
 * The temp-root contract shared by BOTH test wrappers (SU-12/A2, the owner's
 * decision of 2026-12-08): every `vibe-tavern-test-run-*` (the runner,
 * scripts/test.ts) and `vibe-tavern-spot-*` (the spot wrapper,
 * scripts/test-file.ts) root DIRECTLY under the temp base is ours. Both
 * wrappers sweep stale roots at start through THIS one derivation —
 * whichever runs next heals the other's leftovers — and remove their own
 * root at the end through the ONE bounded retry
 * (scripts/remove-with-retry.ts). BY HAND, because Bun's `fs.promises.rm`
 * ignores `maxRetries`/`retryDelay` (measured on bun 1.4.4: one attempt,
 * EBUSY at once), and a held folder is exactly what a fresh git repository
 * under the sanctioned temp is for about a second (the owner's editor runs
 * its Git extension on every new repository it sees).
 */

import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { removeDirectoryWithRetry } from "./remove-with-retry.js";

/** The official runner's per-run roots. */
export const RUN_ROOT_PREFIX = "vibe-tavern-test-run-";

/** The spot wrapper's per-invocation roots. */
export const SPOT_ROOT_PREFIX = "vibe-tavern-spot-";

/** A crashed invocation's root is garbage after an hour; a LIVE concurrent
 *  root is minutes old and never matches (a whole run takes minutes — the
 *  slowest observed full run is ~15 minutes). The spot wrapper's original
 *  24 h window kept crashed roots alive for a day while they piled up INSIDE
 *  the stale window: nine overnight leftovers (~8 GiB; a DS-wave run's
 *  fixtures reach ~2 GiB) on a drive with ~3 GiB free collapsed the api
 *  suite's free-space preflights — six red tests at the DS-15.1 gate
 *  (2026-12-28). The backstop now reclaims within the hour: a 4x margin over
 *  the slowest run, and the next invocation heals whatever an exit sweep
 *  could not. */
export const TEST_ROOT_STALE_MS = 60 * 60 * 1000;

/** The seams the sweep and the final removal run through — injected so a pin
 *  can force EBUSY, a fake clock and a recording log without a real holder. */
export interface TempCleanupDeps {
	/** The remover — removeDirectoryWithRetry's injected seam. */
	readonly remove: (target: string) => Promise<void>;
	/** The wait between attempts — injectable so the pin runs instantly. */
	readonly sleep: (ms: number) => Promise<void>;
	/** The clock the deadline is read against. */
	readonly now: () => number;
	/** The loud line: which folder stayed, which sweep entry refused. */
	readonly log: (message: string) => void;
	/** The retry budget for ONE removal (default: removeDirectoryWithRetry's 10 000 ms). */
	readonly deadlineMs?: number;
}

/** The real dependencies: node's `rm` (recursive, force), the real sleep and
 *  clock, and the caller's logger. */
export function realTempCleanupDeps(log: (message: string) => void): TempCleanupDeps {
	return {
		remove: (target) => rm(target, { recursive: true, force: true }),
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now(),
		log,
	};
}

/**
 * Remove one test root through the ONE bounded hand-rolled retry. When the
 * deadline passes it does NOT throw: one loud line names the folder and says
 * that the next run sweeps it. Why not throw: a leftover folder is not a
 * test verdict, and a throwing cleanup used to abort out of the runner's
 * `finally` — hiding the run's report and forcing exit code 1 whatever the
 * tests said.
 */
export async function removeTestRunRoot(target: string, deps: TempCleanupDeps): Promise<void> {
	try {
		await removeDirectoryWithRetry(target, {
			remove: deps.remove,
			sleep: deps.sleep,
			now: deps.now,
			deadlineMs: deps.deadlineMs,
		});
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code ?? "unknown error";
		deps.log(`[test-cleanup] the temp root ${target} could not be removed (${code}) — the next run sweeps it.`);
	}
}

/**
 * Sweep stale roots at start, before the wrapper creates its own root — ONE
 * derivation for BOTH wrappers: every `vibe-tavern-test-run-*` and
 * `vibe-tavern-spot-*` entry DIRECTLY in the temp base whose last write is
 * older than {@link TEST_ROOT_STALE_MS} is removed through the bounded
 * retry. A younger entry is never touched (a live run's root is minutes
 * old; a whole run takes minutes); nothing else in the base is touched, and
 * the base itself never. A removal that fails is logged — which entry, the
 * error's code — and the sweep goes on; it is never fatal. A missing temp
 * base is not an error.
 */
export async function sweepStaleTestRunRoots(tempBase: string, deps: TempCleanupDeps): Promise<void> {
	let entries: readonly string[];
	try {
		entries = await readdir(tempBase);
	} catch {
		// A missing temp base is not an error — the caller creates its own root.
		return;
	}
	for (const entry of entries) {
		if (!entry.startsWith(RUN_ROOT_PREFIX) && !entry.startsWith(SPOT_ROOT_PREFIX)) continue;
		const path = join(tempBase, entry);
		try {
			const info = await stat(path);
			if (!(deps.now() - info.mtimeMs > TEST_ROOT_STALE_MS)) continue;
		} catch (error) {
			// Missing mid-scan or unreadable — nothing to do for THIS entry,
			// and the sweep goes on. A vanished entry is not worth a line.
			const code = (error as NodeJS.ErrnoException)?.code ?? "";
			if (code !== "ENOENT") {
				deps.log(`[test-cleanup] could not read ${entry} (${code || "unknown error"}) — skipped.`);
			}
			continue;
		}
		try {
			await removeDirectoryWithRetry(path, {
				remove: deps.remove,
				sleep: deps.sleep,
				now: deps.now,
				deadlineMs: deps.deadlineMs,
			});
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code ?? "unknown error";
			deps.log(`[test-cleanup] could not remove ${entry} (${code}) — the next run sweeps it again.`);
		}
	}
}
