/**
 * The portable clone's credential policy (DS-6 of the data-directory switch
 * plan) — WHAT the copy's database carries and what it never carries, in
 * two halves the plan states explicitly:
 *
 *  - "Preserve VT API keys ... explicitly" — the five SECRET_COLUMNS
 *    (domain/backup/backup-inventory.ts) ride the clone untouched: where an
 *    optional backup checkbox may null them, no copy mode ever does, and
 *    nothing in this module touches them.
 *  - "disconnect copied OAuth bindings" — the SIWC helper pairings are
 *    install-local authorization, never content. The vault boundary is
 *    already declared where the columns are (backup-inventory.ts's
 *    NON_ENTITY_ID_COLUMNS reasons: "install-local SIWC account pairing
 *    (vault boundary — never transferred)"), and the credential bytes
 *    themselves never enter SQLite at all — the schema's own header: "Only
 *    verified registration metadata belongs here. Tokens and current
 *    credential state live outside SQLite", in `local-provider-auth/`,
 *    which the copy inventory excludes at every depth (copy-inventory.ts).
 *    What rides IN the database is the pairing state: the two registration
 *    and link tables and the provider profile's two pairing columns. The
 *    portable clone's snapshot copy clears the tables and nulls the
 *    columns, so the clone boots with no helper pairing while its chats,
 *    keys and settings ride whole. The SAME-PC copy never calls this
 *    module: it is the same machine, and its machine-local access state
 *    travels with everything else (the plan's "machine-local access state"
 *    rides a same-PC copy).
 *
 * The apply function is the mechanism DS-7 composes onto the `VACUUM INTO`
 * snapshot (update-db-snapshot.ts's core, the same shape the backup
 * service scrubs its own snapshot copy with — scrubSnapshotCopy): a raw
 * connection on the COPY's own path, never `createDb` (running the whole
 *    migration stack against a copy is actively wrong here), then, in the
 * backup service's byte-erasure discipline: a DELETE or a nulling UPDATE
 * leaves the old cell bytes in the page's free space, so ONE VACUUM
 * rebuild runs after both statements — the pairing rows are registration
 * metadata rather than secrets, but the rebuild is applied for the same
 * uniform reason, and it leaves the copy a compact self-contained single
 * file in `journal_mode = DELETE`, so no consumer of the clone ever looks
 * for a `-wal` sidecar next to it (scrubSnapshotCopy's own rule).
 *
 * The LIVE database is never opened by this module: the function receives
 * the snapshot path DS-7 produced from it, and every statement runs on the
 * copy. The counts it returns are the facts a preview can show and the
 * tests pin (how many pairings were disconnected).
 */

import { stat } from "node:fs/promises";
import { Database } from "bun:sqlite";
import { validation } from "../../shared/errors.js";

/**
 * The helper-pairing tables the portable clone clears — the `local`-class
 * rows whose whole content is install-local authorization
 * (BACKUP_TABLE_CLASSES). The names are the schema's own (db-schema.ts);
 * a table this build does not know is a red test the moment the scrub
 * runs, never a silent skip.
 */
export const PORTABLE_DISCONNECT_TABLES = ["provider_oauth_registrations", "provider_oauth_links"] as const;

/**
 * The provider profile columns that point at the pairing tables — nulled,
 * so no profile of the clone claims a pairing that no longer exists. Both
 * are nullable by design ("signed-out, revoked, or foreign/restored
 * bindings must keep their exact target" — the nulling is the signed-out
 * state, not a schema violation).
 */
export const PORTABLE_DISCONNECT_PROFILE_COLUMNS = [
	{ table: "provider_profiles", column: "oauth_account_id" },
	{ table: "provider_profiles", column: "oauth_link_id" },
] as const;

/** What the disconnect did — the facts a preview shows and the tests pin. */
export interface PortableDisconnectCounts {
	readonly clearedRegistrations: number;
	readonly clearedLinks: number;
	readonly nulledProfileBindings: number;
}

/**
 * Disconnect the OAuth helper pairings on a portable clone's SNAPSHOT COPY
 * (never the live database): clear the two pairing tables, null the
 * provider profile's pairing columns, rebuild once. The SECRET_COLUMNS are
 * not on any statement this function runs — the clone's API keys ride
 * exactly as the source held them. A missing snapshot path is refused
 * loudly BEFORE any handle opens: bun:sqlite would otherwise CREATE an
 * empty database there and the "scrub" would silently no-op.
 */
export async function disconnectPortableSnapshotBindings(snapshotPath: string): Promise<PortableDisconnectCounts> {
	const exists = await stat(snapshotPath).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
	if (!exists) {
		throw validation("the portable snapshot copy to disconnect does not exist", {
			reason: "snapshot_missing",
			path: snapshotPath,
		});
	}
	const db = new Database(snapshotPath);
	try {
		// Self-contained single file — no consumer of the clone looks for a
		// -wal sidecar next to its database (scrubSnapshotCopy's rule).
		db.run("PRAGMA journal_mode = DELETE");
		// Identifiers come from this module's own policy constants, never
		// user input; both tables exist in the schema the snapshot carries.
		const clearedRegistrations = db.run(`DELETE FROM "provider_oauth_registrations"`).changes;
		const clearedLinks = db.run(`DELETE FROM "provider_oauth_links"`).changes;
		// One statement over the policy's own column constants — its change
		// count is the rows a binding actually left (a profile that never
		// paired is not a disconnected binding; the count is the fact a
		// preview shows).
		const setColumns = PORTABLE_DISCONNECT_PROFILE_COLUMNS.map(({ column }) => `"${column}" = NULL`).join(", ");
		const hadAnyBinding = PORTABLE_DISCONNECT_PROFILE_COLUMNS.map(({ column }) => `"${column}" IS NOT NULL`).join(" OR ");
		const { table } = PORTABLE_DISCONNECT_PROFILE_COLUMNS[0];
		const nulledProfileBindings = db.run(`UPDATE "${table}" SET ${setColumns} WHERE ${hadAnyBinding}`).changes;
		// One rebuild after the statements — the byte-erasure discipline
		// (the module header): the freed pairing rows leave no recoverable
		// bytes in the clone's image, and the file stays compact.
		db.run("VACUUM");
		return { clearedRegistrations, clearedLinks, nulledProfileBindings };
	} finally {
		db.close();
	}
}
