/**
 * The extracted backup database's read-only inspection (DATA_BACKUP_RESTORE_PLAN
 * BR-5 checks 6–7 — moved VERBATIM out of backup-validator.ts when OF-1's
 * additions pushed that file over its 800-line arch-gate cap; the inspection
 * is one cohesive concern and OF-1's copy-write classification lives here).
 *
 * The inspection runs on a byte-identical temp copy INSIDE the upload dir,
 * never on the extracted file itself: opening a WAL-mode DB — even
 * read-only — makes SQLite create `-wal`/`-shm` sidecars NEXT TO the file,
 * and those excluded files would linger in the extracted set handed to BR-6
 * (Bun 1.4.4 exposes no `immutable` open and no URI filenames — probed). The
 * copy carries a `.tmp-` name, lives outside `extracted/`, and is removed
 * with its own sidecars when the inspection ends; the extracted DB is never
 * opened at all.
 *
 * The answers: per-root row counts over the ONE entity list (a missing table
 * counts 0), and the snapshot's schema version — the highest `created_at`
 * from its own `__drizzle_migrations` (the number Drizzle compares), which
 * the caller compares against the running install's journal. The schema
 * comparison itself (newer → refused) stays with the inspection: it is the
 * read's last gate, and its refusal rides the same stable reasons.
 *
 * Stable refusal reasons in `details.reason` (BR-10's i18n keys):
 * `db_missing` — the archive carries no database snapshot;
 * `corrupt_db` — the copy could not be opened, `PRAGMA integrity_check` did
 * not answer ok, or the snapshot's migration journal is broken (a read that
 * throws, a missing or non-numeric `created_at` — a `Number()` coercion
 * would turn it into NaN, and NaN comparisons silently bypass the guard);
 * `schema_newer` — the snapshot's schema is newer than this Vibe Tavern's.
 * OF-1 (owner, 2026-12-13): a VOLUME failure at the inspection copy's write
 * is the named STORAGE refusal (`insufficient_space` / `storage_failure`)
 * — the same answer every other staging write gives; a full disk is never
 * the archive's fault and never an unnamed 500. The ONE classifier lives in
 * storage-errors.ts.
 */

import { Database } from "bun:sqlite";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { unprocessable } from "../../shared/errors.js";
import { STAGING_SPACE_MARGIN_BYTES, assertStagingRoom, storageErrorOrOriginal, type StatFreeBytes } from "./storage-errors.js";
import { ROOT_ENTITIES } from "./backup-inventory.js";

// ─── The running install's journal (the adapter's seam) ──────────────────────

/** The running install's own migration journal, supplied by the adapter. */
export interface RunningMigrationJournal {
	/** `created_at` of the last applied migration, ms epoch; null when absent. */
	readonly lastCreatedAt: number | null;
	readonly appliedMigrationCount: number;
}

export type ReadRunningMigrationJournal = () => Promise<RunningMigrationJournal>;

// ─── The inspection copy's write (OF-1's seam) ───────────────────────────────

/** The inspection copy's write shape: destination path, source path — the
 *  ONE call the copy is. */
export type WriteInspectionCopy = (destinationPath: string, sourcePath: string) => Promise<void>;

/** The ONE inspection copy write: the snapshot's bytes to the `.tmp-` copy
 *  beside the extraction dir (never a member of the extracted set). */
const defaultWriteInspectionCopy: WriteInspectionCopy = async (destinationPath, sourcePath) => {
	await Bun.write(destinationPath, Bun.file(sourcePath));
};

// ─── Small SQL helpers ───────────────────────────────────────────────────────

function tableExists(db: Database, table: string): boolean {
	return db.query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
}

function countRows(db: Database, table: string): number {
	// Identifiers come from ROOT_ENTITIES — code-owned constants the BR-2
	// guard proves to exist; parameterization does not apply to identifiers.
	const row = db.query(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number };
	return Number(row.count);
}

// ─── The inspection ──────────────────────────────────────────────────────────

export interface InspectExtractedDbInput {
	readonly inspectSnapshot?: (db: Database) => void;
	/** The extracted DB snapshot's absolute path (inside the extraction dir). */
	readonly dbFile: string;
	/** The staged upload dir — hosts the `.tmp-` inspection copy, never a
	 *  member of the extracted set. */
	readonly uploadDir: string;
	/** The snapshot's data-dir-relative path (the `db_missing` detail). */
	readonly dbRelativePath: string;
	/** The running install's journal reader (the adapter's seam). */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** RV-5b: the free-space probe seam the copy's room ask goes through.
	 *  Defaults to the ONE real probe; a test injects its own answer. */
	readonly statFree?: StatFreeBytes;
	/** OF-1 test seam at the real copy boundary: defaults to the ONE copy
	 *  write ({@link defaultWriteInspectionCopy}); a test throws the system's
	 *  volume error here to pin the named storage refusal through the real
	 *  validator. */
	readonly writeInspectionCopy?: WriteInspectionCopy;
}

export interface InspectExtractedDbResult {
	/** Rows per ROOT_ENTITIES root table in the extracted DB. */
	readonly entityCounts: Record<string, number>;
	/** The snapshot's own last-applied migration `created_at`; null when the
	 *  snapshot carries no comparable journal (a pre-drizzle DB, an empty or
	 *  absent journal table) — no schema comparison runs for it. */
	readonly backupLastMigrationCreatedAt: number | null;
}

/**
 * Inspect the extracted backup database read-only, on a temp copy: the room
 * ask, the copy (volume failures answer the named storage refusal), the
 * integrity check, the snapshot's schema version against the running
 * install's journal, and the per-root row counts. Every refusal here is a
 * named DomainError — the caller's catch removes the extraction dir as for
 * every refusal.
 */
export async function inspectExtractedDb(input: InspectExtractedDbInput): Promise<InspectExtractedDbResult> {
	const { dbFile, uploadDir, dbRelativePath, readRunningMigrationJournal, statFree, writeInspectionCopy } = input;
	const dbStat = await stat(dbFile).catch(() => null);
	if (dbStat === null || !dbStat.isFile()) {
		throw unprocessable("The backup does not carry a database snapshot.", { reason: "db_missing", path: dbRelativePath });
	}
	const inspectionDbPath = join(uploadDir, `.tmp-db-inspect-${crypto.randomUUID()}.db`);
	let entityCounts: Record<string, number>;
	let backupLastMigrationCreatedAt: number | null = null;
	try {
		// RV-5b: the inspection copy costs the snapshot's own size on this
		// volume — asked before its first byte, like every heavy staging
		// step. Not enough room is the named storage refusal (the caller's
		// catch removes the extraction dir as for every refusal).
		await assertStagingRoom({ path: uploadDir, requiredBytes: dbStat.size + STAGING_SPACE_MARGIN_BYTES, statFree });
		try {
			await (writeInspectionCopy ?? defaultWriteInspectionCopy)(inspectionDbPath, dbFile);
		} catch (error) {
			// OF-1 (owner, 2026-12-13): a VOLUME failure at the inspection
			// copy's write is the named storage refusal — the same answer the
			// extraction's volume failures already get; a full disk is never
			// the archive's fault and never an unnamed 500. Everything that is
			// not a volume failure stays exactly what it was (the classifier's
			// own contract).
			throw storageErrorOrOriginal(error, inspectionDbPath);
		}
		let db: Database;
		try {
			db = new Database(inspectionDbPath, { readonly: true });
		} catch (error) {
			throw unprocessable("The backup's database failed the integrity check.", {
				reason: "corrupt_db",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
		try {
			let integrityRow: unknown;
			try {
				integrityRow = db.query("PRAGMA integrity_check").get();
			} catch (error) {
				throw unprocessable("The backup's database failed the integrity check.", {
					reason: "corrupt_db",
					detail: error instanceof Error ? error.message : String(error),
				});
			}
			const integrity = integrityRow as Record<string, unknown> | undefined;
			if (integrity === undefined || integrity["integrity_check"] !== "ok") {
				throw unprocessable("The backup's database failed the integrity check.", {
					reason: "corrupt_db",
					detail: String(integrity === undefined ? "no result" : integrity["integrity_check"]),
				});
			}
			input.inspectSnapshot?.(db);

			// (7) schema version — the snapshot's own journal against the running
			// install's (the number Drizzle compares). Older or equal is accepted:
			// the normal migration run upgrades it at restore.
			if (tableExists(db, "__drizzle_migrations")) {
				// The journal's HIGHEST created_at, read the way the migration
				// repair reads it (`ORDER BY created_at DESC LIMIT 1`) — not
				// merely the last-inserted row. SQLite's type ordering puts text
				// above numbers, so a junk text row IS the max and is caught by
				// the numeric gate below; a Number() coercion would turn it into
				// NaN, and NaN comparisons silently bypass this guard. The read
				// has its own refusal: a journal table WITHOUT the created_at
				// column makes the query throw a raw SQLiteError, and a broken
				// journal is this validator's named corrupt_db refusal
				// (BR-6b/C) — never an unnamed 500.
				let row: unknown;
				try {
					row = db.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1").get();
				} catch (error) {
					throw unprocessable("The backup's database migration journal is corrupt.", {
						reason: "corrupt_db",
						detail: error instanceof Error ? error.message : String(error),
					});
				}
				// bun:sqlite answers null (not undefined) for a missing row: an
				// EMPTY journal table carries no comparable version, exactly like
				// an absent table, and is accepted the same way — the plan refuses
				// only a NEWER schema.
				const value = row !== null && typeof row === "object" ? (row as Record<string, unknown>)["created_at"] : undefined;
				if (value !== undefined) {
					if (typeof value !== "number" || !Number.isFinite(value)) {
						throw unprocessable("The backup's database migration journal is corrupt.", {
							reason: "corrupt_db",
							detail: `non-numeric created_at in __drizzle_migrations: ${String(value)}`,
						});
					}
					backupLastMigrationCreatedAt = value;
				}
			}
			if (backupLastMigrationCreatedAt !== null) {
				const running = await readRunningMigrationJournal();
				if (running.lastCreatedAt === null || backupLastMigrationCreatedAt > running.lastCreatedAt) {
					throw unprocessable("This backup's database schema is newer than this Vibe Tavern — update Vibe Tavern to restore it.", {
						reason: "schema_newer",
						backupLastMigrationCreatedAt,
						runningLastMigrationCreatedAt: running.lastCreatedAt,
					});
				}
			}

			entityCounts = {};
			for (const rule of ROOT_ENTITIES) {
				entityCounts[rule.root] = tableExists(db, rule.root) ? countRows(db, rule.root) : 0;
			}
		} finally {
			db.close();
		}
	} finally {
		// The inspection copy and any sidecars SQLite materialized next to it —
		// never a member of the extracted set.
		await rm(inspectionDbPath, { force: true });
		await rm(`${inspectionDbPath}-wal`, { force: true });
		await rm(`${inspectionDbPath}-shm`, { force: true });
	}
	return { entityCounts, backupLastMigrationCreatedAt };
}
