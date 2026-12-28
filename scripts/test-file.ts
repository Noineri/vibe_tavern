/**
 * Spot-test wrapper — `bun run test:file -- <test-file> [extra bun-test args]`.
 *
 * WHY THIS EXISTS (owner ruling 2026-09-21: per-file test runs were
 * littering the C: drive — see plans/FINE_TUNING_CHIP_REBUILD_PLAN.md): the
 * official
 * runner (`scripts/test.ts`) redirects TEMP/TMP/TMPDIR into a per-suite
 * disposable root and sweeps it at the end, but the skill-mandated per-file
 * verification runs (`bun test <file>`) bypass all of that — every SQLite
 * store, mkdtemp dir and WAL file lands directly in the system TEMP on C:.
 * A killed/crashed run leaves them behind forever (48 000+ `vt-*` dirs and
 * ~700 `vibe-tavern-*` dirs had accumulated to ~30 GB by 2026-09-21).
 *
 * This wrapper gives spot runs the SAME contract as the runner:
 * - a PRIVATE mkdtemp root (under `VIBE_TAVERN_TEST_TEMP_BASE ?? tmpdir()`)
 *   is created per invocation and handed to the child as TEMP/TMP/TMPDIR —
 *   everything the test writes lands there, never in the system TEMP;
 * - the root is swept on exit, red or green, with bounded Windows retries
 *   (bun:sqlite releases WAL/SHM handles asynchronously — the same measured
 *   ~700-1200ms window `closeAllDbs` handles in-process);
 * - STALE self-healing: roots older than TEST_ROOT_STALE_MS (an hour) from
 *   crashed past invocations are swept at startup - through the ONE shared
 *   derivation (scripts/test-temp-cleanup.ts), which sweeps the runner's
 *   `vibe-tavern-test-run-*` leftovers too, and vice versa; a concurrent
 *   run's fresh root is never touched.
 *
 * Usage notes:
 * - pass paths exactly as `bun test` takes them (repo-relative or absolute);
 *   `--`-separated extras ride through verbatim (`-t "name"`, `--timeout …`);
 * - the desktop proxy variables are stripped exactly like the runner's
 *   `suiteSpawnEnv` (proxy-env incident 2026-09-14: in-file env mutation is
 *   too late — the values are captured before any test file's code runs);
 * - exit code is the child's exit code.
 */

import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { realTempCleanupDeps, removeTestRunRoot, SPOT_ROOT_PREFIX, sweepStaleTestRunRoots } from "./test-temp-cleanup.js";

const HOST_PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
	// ALL_PROXY joined the desktop proxy set 2026-11-06 — the local proxy
	// answers loopback fetches 503, breaking every socket-based test through
	// the spot wrapper too (see scripts/test.ts for the full incident note).
	"ALL_PROXY",
	"all_proxy",
] as const;

function childEnv(tempRoot: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(Bun.env)) {
		if (value === undefined) continue;
		if ((HOST_PROXY_ENV_KEYS as readonly string[]).includes(key)) continue;
		env[key] = value;
	}
	env.TEMP = tempRoot;
	env.TMP = tempRoot;
	env.TMPDIR = tempRoot;
	return env;
}

async function main(): Promise<number> {
	const args = process.argv.slice(2);
	if (args.length === 0) {
		console.error("Usage: bun run test:file -- <test-file> [extra bun-test args, e.g. -t \"name\"]");
		return 2;
	}
	const tempBase = resolve(Bun.env.VIBE_TAVERN_TEST_TEMP_BASE ?? tmpdir());
	// SU-12/A2 (Item 11): the sweep and the removal are the ONE shared
	// derivation (scripts/test-temp-cleanup.ts) — this wrapper sweeps stale
	// `vibe-tavern-spot-*` and `vibe-tavern-test-run-*` roots at start (a
	// crashed runner's leftovers heal here too) and removes its own root at
	// the end through the ONE bounded hand-rolled retry, never throwing: a
	// loud line names a folder that stayed, and the exit code stays the
	// child's.
	const cleanup = realTempCleanupDeps(console.error);
	await sweepStaleTestRunRoots(tempBase, cleanup);
	const tempRoot = await mkdtemp(join(tempBase, SPOT_ROOT_PREFIX));
	const child = Bun.spawn(["bun", "test", ...args], {
		cwd: process.cwd(),
		stdout: "inherit",
		stderr: "inherit",
		env: childEnv(tempRoot),
	});
	const exitCode = await child.exited;
	await removeTestRunRoot(tempRoot, cleanup);
	return exitCode;
}

process.exitCode = await main();
