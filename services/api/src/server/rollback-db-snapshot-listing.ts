/**
 * The rollback CLI's pre-update database snapshot listing — extracted from
 * server/updater.ts at DS-8 of the data-directory switch plan, when the
 * listing's refusal handling grew past that file's arch-gate baseline
 * (the ratchet's one remedy: extract the part being changed, never trim).
 * The listing is the rollback's informational tail: the database is never
 * rolled back automatically (a newer schema may have migrated it), and the
 * user is told where the pre-update snapshots stand.
 */

import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DataLocationRefusedError, DataRootUnresolvedError } from "./data-directory/boot-resolution.js";

/** Newest-first pre-update database snapshots, or [] if none/unreadable.
 *  The data root comes from resolveStandalonePaths — the ONE resolution the
 *  boot and the update snapshot use (DS-4), so the rollback lists the library
 *  the install actually works in. A REFUSED resolution (an explicit
 *  first-use choice owed, a location record this build refuses, or — DS-8 —
 *  a typed location refusal: the library missing, a location that cannot be
 *  written) must not turn a succeeded rollback into a crash: the listing is
 *  informational, so the refusal is logged as the fact it is and nothing is
 *  listed. */
export async function listDbSnapshots(): Promise<string[]> {
	const { resolveStandalonePaths } = await import("./standalone-paths.js");
	let paths: Awaited<ReturnType<typeof resolveStandalonePaths>>;
	try {
		paths = await resolveStandalonePaths();
	} catch (err) {
		if (err instanceof DataRootUnresolvedError || err instanceof DataLocationRefusedError) {
			console.warn(`[updater] could not list the pre-update database snapshots: ${err.message}`);
			return [];
		}
		throw err;
	}
	const backupsDir = join(paths.dataDir, "backups");
	const entries = await readdir(backupsDir).catch(() => []);
	return entries
		.filter((n) => n.startsWith("pre-update-") && n.endsWith(".db"))
		.sort()
		.reverse()
		.map((n) => join(backupsDir, n));
}
