/**
 * The staged snapshot's health checks (extracted from copy-operation.ts at
 * DS-10 part 2, unchanged in their semantics — the size ratchet's remedy and
 * the DRY rule's demand: the portable package composition's data movement
 * (portable-package-data.ts) admits its own staged snapshot through the SAME
 * checks the copy operation publishes a library by, so the checks live here,
 * once, and both consumers read this module — a second hand-rolled check
 * beside this one would be copy #2 of a shared derivation).
 *
 * All statements run on the COPY's own file in the caller's staging (its
 * sidecars land beside it, in staging): integrity, relationships and the VT
 * migration journal. The LIVE database is never opened here. A named check
 * failure is a typed fact, never a raw throw; the caller maps it into its own
 * refusal (`db_check_failed`).
 */

import { rm } from "node:fs/promises";
import { Database } from "bun:sqlite";

/**
 * The staged snapshot's health checks — integrity, relationships and VT
 * identity, all on the COPY's own file in the caller's staging (its
 * sidecars land beside it, in staging). A named check failure is a typed
 * fact, never a raw throw.
 */
export async function checkStagedDatabase(stagedDbPath: string): Promise<{ detail: string } | null> {
	let db: Database;
	try {
		db = new Database(stagedDbPath);
	} catch (error) {
		return { detail: `the staged snapshot cannot be opened (${error instanceof Error ? error.message : String(error)})` };
	}
	try {
		const integrityRow = db.query("PRAGMA integrity_check").get() as Record<string, unknown> | null;
		if (integrityRow === null || integrityRow["integrity_check"] !== "ok") {
			return { detail: `integrity_check answered ${integrityRow === null ? "no result" : String(integrityRow["integrity_check"])}` };
		}
		const foreignKeyRows = db.query("PRAGMA foreign_key_check").all();
		if (foreignKeyRows.length > 0) {
			return { detail: `foreign_key_check reported ${foreignKeyRows.length} violation(s)` };
		}
		const journalRow = db.query("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'").get() as { count: number };
		if (journalRow.count !== 1) {
			return { detail: "the staged snapshot carries no migration journal — not a Vibe Tavern database" };
		}
		return null;
	} catch (error) {
		return { detail: `the staged snapshot failed its checks (${error instanceof Error ? error.message : String(error)})` };
	} finally {
		db.close();
		// The checks' own sidecars, in staging only — the staged snapshot
		// travels as the single self-contained file VACUUM INTO wrote.
		await rm(`${stagedDbPath}-wal`, { force: true });
		await rm(`${stagedDbPath}-shm`, { force: true });
	}
}
