/**
 * Storage divergence audit CLI (SU-1) — one JSON document on stdout.
 *
 * Two modes:
 *   bun scripts/storage-divergence-audit.ts --data <dataDir>
 *       Audit an EXISTING data dir (a copy — never the owner's live dir).
 *
 *   bun scripts/storage-divergence-audit.ts --snapshot-of <liveDataDir> --copy-root <copyRoot>
 *       Copy <liveDataDir> through `snapshotData` (scripts/test-instance.ts —
 *       a read-only `VACUUM INTO` plus a file copy that skips model caches
 *       and local-provider-auth/) into a NEW directory under <copyRoot>,
 *       audit the COPY, delete the copy, print the report.
 *
 * Safety rules:
 *   - The live directory is only ever READ (by `snapshotData`); the audit
 *     itself runs on the copy, never on the live dir.
 *   - A copy root equal to or inside the live dir is refused outright.
 *   - The snapshot target must not already exist.
 *   - The copy is removed in a `finally`, and only after re-verifying that
 *     the resolved target lies under the resolved copy root — the script
 *     deletes ONLY the directory it created in this run.
 *
 * The report carries counts and data-dir-relative paths only (no file text,
 * no column values) — it is shown to the owner and partly written into the
 * plan. See packages/db/src/storage-divergence-audit.ts for the class
 * definitions.
 */

import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

import { auditStorageDivergence, type StorageDivergenceReport } from "../packages/db/src/index.js";
import { snapshotData } from "./test-instance.js";

/** The app's database filename inside a data dir (same constant as test-instance.ts). */
export const DB_FILE = "vibe-tavern.db";

/** rm -rf with bounded retries: `auditStorageDivergence` wraps its read-only
 *  connection in drizzle, whose cached prepared statements defer bun:sqlite's
 *  actual file-handle close past `client.close()` until GC finalizes them
 *  (the same deferred-close mechanism as testing rule R16). An idle retry loop
 *  alone may never trigger GC within the deadline, so force a collection on
 *  EBUSY/EPERM/ENOTEMPTY while keeping the bounded deadline for transient
 *  Windows sharing violations. */
async function removeDirWithRetry(path: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		try {
			await rm(path, { recursive: true, force: true });
			return;
		} catch (err: unknown) {
			const code = (err as NodeJS.ErrnoException).code;
			if (Date.now() >= deadline || (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY")) throw err;
			Bun.gc(true);
			await new Promise((done) => setTimeout(done, 250));
		}
	}
}

const USAGE =
	"Usage: bun scripts/storage-divergence-audit.ts --data <dataDir>\n" +
	"       bun scripts/storage-divergence-audit.ts --snapshot-of <liveDataDir> --copy-root <copyRoot>";

// ─── Deletion-safety helpers (exported for the script's tests) ────────────────

/** Case-insensitive portable path identity + containment (Windows is case-insensitive; all platforms use the stricter rule — same choice as CharacterDirectoryRegistry). */
function normalizedPath(path: string): string {
	return resolve(path).replaceAll(sep, "/").replace(/\/+$/, "").toLowerCase();
}

function isSamePath(a: string, b: string): boolean {
	return normalizedPath(a) === normalizedPath(b);
}

function isInside(child: string, parent: string): boolean {
	return normalizedPath(child).startsWith(`${normalizedPath(parent)}/`);
}

/** True when `copyRoot` sits inside the live dir (or IS the live dir) — the script must never create or delete anything there. */
export function isCopyRootInsideLiveDir(liveDir: string, copyRoot: string): boolean {
	return isSamePath(liveDir, copyRoot) || isInside(copyRoot, liveDir);
}

/** Refuse any copy root that equals or lies inside the live data dir. */
export function assertCopyRootOutsideLiveDir(liveDir: string, copyRoot: string): void {
	if (isCopyRootInsideLiveDir(liveDir, copyRoot)) {
		throw new Error(
			`Refusing to run: the copy root '${resolve(copyRoot)}' is equal to or inside the live data dir '${resolve(liveDir)}'. The script never creates or deletes anything inside the live dir.`,
		);
	}
}

/**
 * Choose the snapshot target directory under `copyRoot`. Refuses an existing
 * target (the script deletes only what it created in this run, so it must own
 * the name from the start).
 */
export function chooseSnapshotTarget(
	copyRoot: string,
	exists: (path: string) => boolean,
	nonce: string = `${Date.now().toString(36)}-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
): string {
	const target = join(copyRoot, `divergence-audit-${nonce}`);
	if (exists(target)) {
		throw new Error(`Refusing to snapshot: the target directory '${target}' already exists.`);
	}
	return target;
}

/** Belt-and-suspenders before `rm`: the target must lie strictly under the copy root. */
export function ensureInsideCopyRoot(target: string, copyRoot: string): void {
	if (!isInside(target, copyRoot)) {
		throw new Error(`Deletion safety: refusing to remove '${resolve(target)}' — it does not lie under the copy root '${resolve(copyRoot)}'.`);
	}
}

// ─── Modes ────────────────────────────────────────────────────────────────────

async function auditDataDir(dataDir: string): Promise<StorageDivergenceReport> {
	return auditStorageDivergence({ dataDir, dbPath: join(dataDir, DB_FILE) });
}

/** Snapshot mode: copy → audit the copy → delete the copy (in `finally`) → return the report. */
async function auditSnapshotOf(liveDir: string, copyRoot: string): Promise<StorageDivergenceReport> {
	assertCopyRootOutsideLiveDir(liveDir, copyRoot);
	const target = chooseSnapshotTarget(copyRoot, (path) => existsSync(path));
	try {
		await snapshotData(liveDir, target);
		return await auditDataDir(target);
	} finally {
		ensureInsideCopyRoot(target, copyRoot);
		await removeDirWithRetry(target);
	}
}

async function main(argv: string[]): Promise<number> {
	const { values } = parseArgs({
		argv,
		options: {
			"data": { type: "string" },
			"snapshot-of": { type: "string" },
			"copy-root": { type: "string" },
		},
		strict: true,
	});
	const data = values.data;
	const snapshotOf = values["snapshot-of"];
	const copyRoot = values["copy-root"];

	if (!data && !snapshotOf) {
		console.error(`storage-divergence-audit: no mode given.\n${USAGE}`);
		return 1;
	}
	if (data && snapshotOf) {
		console.error(`storage-divergence-audit: --data and --snapshot-of are mutually exclusive.\n${USAGE}`);
		return 1;
	}
	if (data) {
		if (copyRoot) {
			console.error(`storage-divergence-audit: --copy-root only applies to --snapshot-of.\n${USAGE}`);
			return 1;
		}
		const report = await auditDataDir(resolve(data));
		console.log(JSON.stringify(report));
		return 0;
	}
	if (!copyRoot) {
		console.error(`storage-divergence-audit: --snapshot-of needs --copy-root.\n${USAGE}`);
		return 1;
	}
	const report = await auditSnapshotOf(resolve(snapshotOf!), resolve(copyRoot));
	console.log(JSON.stringify(report));
	return 0;
}

if (import.meta.main) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (err: unknown) {
		console.error(`storage-divergence-audit: ${err instanceof Error ? err.message : String(err)}`);
		process.exitCode = 1;
	}
}
