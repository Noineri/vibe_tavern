/**
 * Bounded, HAND-ROLLED retry for removing a test scratch directory — the
 * cleanup `scripts/start.test.ts` and `scripts/bump-version.test.ts` run over
 * their throwaway git repositories under `tmpdir()`.
 *
 * WHY BY HAND: `fs.promises.rm`'s `maxRetries`/`retryDelay` are DEAD in Bun —
 * measured on bun 1.4.4: against a directory held by a running process,
 * `rm(dir, { recursive: true, force: true, maxRetries: 25, retryDelay: 100 })`
 * failed after 0 ms with EBUSY (the repository's own db-test sweep comment
 * says the same: "Bun's rm ignores Node's maxRetries, so the retry has to be
 * manual and bounded").
 *
 * WHY RETRY AT ALL: the sanctioned temp root (`agent-work/pi-tmp`, owner
 * ruling 2026-12-08) sits inside the owner's editor workspace, and the
 * editor's built-in Git extension detects every git repository that appears
 * there — measured: ~0.7–0.9 s after a fresh repository is created it starts
 * ~10 `git.exe` processes with it as their working directory and holds the
 * folder for about a second. A cleanup that runs right after a suite's last
 * git call loses that race one attempt in; on `C:` nothing watched the
 * folder, which is why the dead `maxRetries` never showed before.
 *
 * The retry is BOUNDED with a rethrow: retried are `EBUSY`, `EPERM` and
 * `ENOTEMPTY` — on Windows a held folder surfaces as any of them — and when
 * the deadline passes the LAST error is rethrown; everything else (`EACCES`,
 * `ENOENT`, …) rethrows at once. A leftover that truly cannot be removed
 * must fail loudly, never leak silently onto the disk.
 */

export interface RemoveDirectoryRetryDeps {
	/** The remover — injectable so a test can force EBUSY/EPERM/ENOTEMPTY. */
	readonly remove: (target: string) => Promise<void>;
	/** The wait between attempts — injectable so the pin runs instantly. */
	readonly sleep: (ms: number) => Promise<void>;
	/** The clock the deadline is read against — injectable for the pin. */
	readonly now: () => number;
	/** The retry budget in ms (default 10 000 — measured holds last ~1 s). */
	readonly deadlineMs?: number;
}

/** A held directory surfaces as one of these on Windows and Linux. */
const RETRYABLE_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

/** The wait between attempts — short, so the budget buys many attempts. */
const RETRY_INTERVAL_MS = 100;

export async function removeDirectoryWithRetry(target: string, deps: RemoveDirectoryRetryDeps): Promise<void> {
	const deadline = deps.now() + (deps.deadlineMs ?? 10_000);
	for (;;) {
		try {
			await deps.remove(target);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code ?? "";
			// Outside the retryable codes — or the budget spent: rethrow the
			// LAST error, loudly. Nothing here ever swallows.
			if (!RETRYABLE_CODES.has(code) || deps.now() >= deadline) {
				throw error;
			}
			await deps.sleep(RETRY_INTERVAL_MS);
		}
	}
}
