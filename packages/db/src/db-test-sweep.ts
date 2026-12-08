/**
 * The test-only SQLite handle registry and the temp-dir sweep — moved
 * VERBATIM from db-connection.ts (SU-12/A1: the `onOpened` callback and the
 * failed-open close pushed that file over its 800-line arch-gate cap; this
 * registry-and-sweep cluster is one cohesive concern, and createDb keeps only
 * the registry — handles register on open, a failed open closes and
 * deregisters its own). `closeAllDbs` keeps its public path: db-connection.ts
 * re-exports it, so `@vibe-tavern/db`'s barrel and the test preloads are
 * untouched.
 */

import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'bun:sqlite';

// ─── Test-only handle registry + temp-dir sweep ─────────────────────────
//
// createDb() registers its raw bun:sqlite handle here, and the test suites
// (services/api + packages/db — each a single bun:test process spanning many
// files) release EVERY handle in one process-global afterAll, then sweep the
// temp dirs. Two reasons it's needed:
//  1. Without closing, bun:sqlite keeps WAL/SHM handles open and `rm` of the
//     temp dir fails with EBUSY/EPERM on Windows.
//  2. Temp dirs are created all over the tests (mkdtemp for file stores, DB
//     roots, scratch) — only a sweep of os.tmpdir() catches them all; tracking
//     dbPath alone misses the `createDb(":memory:")` + separate-mkdtemp cases.
// At peak 12,000+ orphaned dirs had accumulated under %TEMP% before this.
// closeAllDbs() is wired in via a `bunfig.toml [test] preload` in each suite.
export const openedDatabases = new Set<Database>();

/** Basenames a test temp root is allowed to have. The sweep only touches
 *  os.tmpdir() children whose name matches one of these prefixes, so a real
 *  data dir (or an unrelated temp file) is never removed. */
const TEST_TEMP_PREFIX = /^(vt-|coauthor-|vibe-tavern-)/i;

async function rmWithRetry(target: string): Promise<boolean> {
  // Two quick retries only. The grace delay in closeAllDbs already lets Windows
  // release WAL/SHM handles after sqlite.close(); a long per-dir backoff here
  // would multiply across hundreds of dirs and blow the afterAll hook timeout.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await rm(target, { recursive: true, force: true });
      return true;
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'ENOTEMPTY') && attempt < 2) {
        await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
        continue;
      }
      return false;
    }
  }
  return false;
}

/** Remove os.tmpdir() children that match a test prefix AND were created/touched
 * during this run (mtime >= since). The mtime bound + prefix guard make this
 * safe: it never touches dirs from before the run or with non-test names.
 *
 * Returns how many matched dirs were LEFT BEHIND (rm failed or the deadline
 * had already passed), so the caller can stop early instead of grinding more
 * passes after the work is done or hopeless. */
async function sweepTestTempDirs(since: number, deadline: number): Promise<number> {
  const tmp = String(tmpdir());
  let entries: string[];
  try {
    entries = await readdir(tmp);
  } catch {
    return 0;
  }
  let leftover = 0;
  await Promise.all(
    entries
      .filter((name) => TEST_TEMP_PREFIX.test(name))
      .map(async (name) => {
        const full = join(tmp, name);
        try {
          if (Date.now() >= deadline) {
            leftover += 1;
            return;
          }
          const st = await stat(full);
          if (st.isDirectory() && st.mtimeMs >= since) {
            const removed = await rmWithRetry(full);
            if (!removed) leftover += 1;
          }
        } catch {
          /* skip unreadable entries */
        }
      }),
  );
  return leftover;
}

/** Close every opened SQLite handle and sweep the run's temp dirs. Called once
 * from a global afterAll registered via a `bunfig.toml [test] preload`. Pass
 * `sweepSince` = the timestamp the preload captured at import (before tests) so
 * only dirs created during THIS run are removed. Safe when empty; never throws.
 *
 * The sweep is DEADLINE-BOUNDED (`sweepDeadlineMs`, default 25s): on a loaded
 * windows runner — several suites sweeping %TEMP% concurrently, WAL/SHM handle
 * release lagging, Defender re-scanning every removed file — an unbounded
 * multi-pass sweep ran past its own 60s afterAll hook budget (CI run
 * 34748163545: a phantom `(unnamed)` hook timeout at 73s). A bounded sweep
 * that gives up and warns cannot blow the hook; leftover dirs on ephemeral CI
 * runners die with the VM, and on dev machines the next run sweeps them. */
export async function closeAllDbs(options?: { sweepSince?: number; sweepDeadlineMs?: number }): Promise<void> {
  for (const sqlite of openedDatabases) {
    try {
      sqlite.close();
    } catch (err: unknown) {
      console.warn('[db] test cleanup: close failed:', err);
    }
  }
  openedDatabases.clear();
  if (options?.sweepSince !== undefined) {
    // Windows releases bun:sqlite's WAL/SHM file handles ASYNCHRONOUSLY after
    // sqlite.close() returns — measured ~700-1200ms before the OS lets rm
    // through. One grace covering the measured window up front beats a short
    // pre-pass sleep whose first sweep then mostly eats EBUSY retries.
    const deadline = Date.now() + (options.sweepDeadlineMs ?? 25_000);
    await new Promise((r) => setTimeout(r, 700));
    // Retries stay bounded: a couple of short-grace passes catch stragglers
    // (Bun's rm ignores Node's maxRetries, so the retry has to be manual and
    // bounded). Clean early-exit keeps healthy runs at a single sweep.
    for (let pass = 0; pass < 4; pass++) {
      const leftover = await sweepTestTempDirs(options.sweepSince, deadline);
      if (leftover === 0) return;
      if (Date.now() >= deadline) {
        console.warn(`[db] test cleanup: sweep deadline hit with ${leftover} temp dir(s) left behind`);
        return;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}
