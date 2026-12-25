/**
 * The library database's read-only preview (DS-5 of the data-directory
 * switch plan) — the INSPECTION half of the target preview: what an
 * existing Vibe Tavern library at a candidate target holds, answered
 * through a temp copy in the CALLER's scratch directory, never through
 * the target's own files. The corrections' rule is absolute: opening a
 * WAL-mode database — even read-only — materializes `-wal`/`-shm`
 * sidecars beside it (probed again for this module: a `readonly: true`
 * open of a copied db+wal pair still created both sidecars), so the
 * target's database is never opened at all; its BYTES are copied, and
 * the copy is opened — the same discipline domain/backup/
 * backup-db-inspect.ts applies to extracted snapshots and
 * legacy-wal-reconcile.ts to legacy pairs.
 *
 * Account for committed WAL (the plan's line): the copy carries the
 * database AND its `-wal` sidecar — never `-shm`, the log index's
 * volatile shared memory, which SQLite rebuilds on open — so SQLite's
 * own recovery folds the log's committed frames into the copy and the
 * counts, the journal read and the identity verdict all see the
 * committed state the next boot would see. A torn tail (a frame chain
 * cut mid-copy of a live writer) folds up to its last commit frame,
 * exactly like an aborted transaction — SQLite's own model, the same
 * limit legacy-wal-reconcile documents for its fold. The frames fact
 * rides the FIRST checkpoint's answer (the only one that reports real
 * counts — legacy-wal-reconcile's probe), a PASSIVE checkpoint on the
 * copy: the preview never writes the target, and the copy's own
 * checkpoint lands in the scratch directory.
 *
 * The verdicts, all VALUES (facts and stable reason codes, never a
 * sentence — the boot's refusal precedent, boot-resolution.ts; the
 * interface's texts are agreed with the owner before wave 4):
 *   - `corrupt_db` — the copy could not be opened or queried, or
 *     `PRAGMA integrity_check` did not answer ok, or the migration
 *     journal is broken (a read that throws, a non-numeric `created_at`
 *     — a `Number()` coercion would turn it into NaN, and NaN
 *     comparisons silently bypass the guard). The same vocabulary the
 *     backup validator's inspection answers (backup-db-inspect.ts).
 *   - `not_vt_database` — a file named like the marker that is not a
 *     Vibe Tavern database: no migration journal, or an empty one (every
 *     VT boot runs the migrations, so a real VT database always carries
 *     rows).
 *   - `schema_newer` — the library's schema is newer than this Vibe
 *     Tavern's own (the plan: refuse newer schemas; the running journal
 *     is the adapter's injected seam, ReadRunningMigrationJournal, the
 *     same type the backup validator compares through). The comparison
 *     also refuses when the RUNNING journal cannot answer — the safe
 *     direction, the backup validator's own rule. OLDER or equal is
 *     accepted with the `schemaOlder` fact: the normal safeguarded
 *     startup migrates it, the plan's "require normal safeguarded
 *     startup for older supported ones".
 *
 * OF-1 (owner, 2026-12-13 — the standing decision, the same answer every
 * other staging write gives): a VOLUME failure at the inspection copy's
 * write is the named STORAGE refusal (`insufficient_space` /
 * `storage_failure` through storage-errors.ts's ONE classifier), thrown
 * for the caller to map — a full disk is never the target's fault and
 * never an unnamed 500; the room is asked before the copy's first byte,
 * exactly as the backup validator's inspection asks.
 *
 * The counts and the last-activity instant are facts for wave 4's
 * preview UI ("show chat/character counts and last activity when
 * available" — the plan's line): `chats` and `characters` counts, and
 * the later of the two tables' latest `updated_at` (ISO-8601 UTC
 * strings, the stores' own clock format — lexicographic order is
 * chronological for one fixed format). A missing table counts 0; an
 * empty library has no activity instant. Nothing here writes a library
 * stamp — the stamp is identity, and inspecting never mints one
 * (library-stamp.ts's contract; the composition carries the stamp it
 * READS as a fact).
 */

import { Database } from "bun:sqlite";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	assertStagingRoom,
	STAGING_SPACE_MARGIN_BYTES,
	storageErrorOrOriginal,
	type StatFreeBytes,
} from "../backup/storage-errors.js";
import type { ReadRunningMigrationJournal } from "../backup/backup-validator.js";
import { DomainError } from "../../shared/errors.js";

/** The DB file that marks a directory as an existing VT library — the
 *  same literal the location policy, the standalone resolver and the
 *  first-use resolver derive (location-policy.ts's dbPath,
 *  standalone-paths.ts, first-use.ts: a probe literal, not a second path
 *  derivation). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

/** The WAL sidecar's suffix — the same literal live-db-stamp.ts,
 *  backup-db-inspect.ts and the inventory's exclusion list append. */
const WAL_SUFFIX = "-wal";

// fork #1 of backup-db-inspect.ts's tableExists/countRows (the same two
// sqlite read helpers, quoted identifiers from code-owned constants;
// the third occurrence unifies into a shared leaf).
function tableExists(db: Database, table: string): boolean {
	return db.query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
}

function countRows(db: Database, table: string): number {
	const row = db.query(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number };
	return Number(row.count);
}

/** The later of two ISO-8601 instants, null when both are absent — one
 *  fixed format compares chronologically as text. */
function laterIso(left: string | null, right: string | null): string | null {
	if (left === null) return right;
	if (right === null) return left;
	return left >= right ? left : right;
}

/** The copy's write shape — the OF-1 test seam at the real copy boundary,
 *  the same seam backup-db-inspect.ts exposes: defaults to the ONE copy
 *  write; a test throws the system's volume error here to pin the named
 *  storage refusal through the real reader. */
export type WriteInspectionCopy = (destinationPath: string, sourcePath: string) => Promise<void>;

const defaultWriteInspectionCopy: WriteInspectionCopy = async (destinationPath, sourcePath) => {
	await Bun.write(destinationPath, Bun.file(sourcePath));
};

export interface LibraryDbPreviewInput {
	/** The target library's directory — the REAL resolved path (the
	 *  composition's walk answer). Its `vibe-tavern.db` is inspected. */
	readonly targetDir: string;
	/** The caller-owned scratch directory the `.tmp-` inspection copy and
	 *  every sidecar it materializes live in — created when absent, and
	 *  empty again when the answer returns. Never inside the target. */
	readonly inspectionScratchDir: string;
	/** The running install's journal — the schema comparison's other
	 *  side, supplied by the caller (the adapter's seam, the same type
	 *  the backup validator reads). */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** RV-5b: the free-space probe seam the copy's room ask goes through.
	 *  Defaults to the ONE real probe; a test injects its own answer. */
	readonly statFree?: StatFreeBytes;
	/** OF-1 test seam at the real copy boundary — see the type. */
	readonly writeInspectionCopy?: WriteInspectionCopy;
}

/** Why a library's database was refused — stable codes; wave 4 maps each
 *  to the owner-agreed sentence. */
export type LibraryDbRejectionReason = "corrupt_db" | "not_vt_database" | "schema_newer";

export type LibraryDbPreview =
	| {
			readonly status: "ok";
			readonly chatCount: number;
			readonly characterCount: number;
			/** The later of the chats' and the messages' latest `updated_at`
			 *  — null for an empty library ("when available"). */
			readonly lastActivityAt: string | null;
			/** The library's own last-applied migration `created_at` — the
			 *  number Drizzle compares. */
			readonly lastMigrationCreatedAt: number;
			/** The library's schema is older than the running install's: the
			 *  normal safeguarded startup migrates it on first open (the
			 *  plan's line) — a fact, not a refusal. */
			readonly schemaOlder: boolean;
			/** The source WAL sidecar's bytes — the committed changes the
			 *  copy folded in. 0 for a checkpointed library. */
			readonly walBytes: number;
			/** Committed frames the copy's first (PASSIVE) checkpoint
			 *  reported folding. */
			readonly walFoldedFrames: number;
	  }
	| {
			readonly status: "rejected";
			readonly reason: LibraryDbRejectionReason;
			readonly detail: string;
			/** The library's own journal high when it was readable, else
			 *  null (schema_newer always carries it). */
			readonly lastMigrationCreatedAt: number | null;
			readonly walBytes: number;
	  };

interface WalCheckpointRow {
	readonly busy: number;
	readonly log: number;
	readonly checkpointed: number;
}

/**
 * Preview the library's database through a temp copy — see the module
 * header. The answer is always a value; the only throws are the named
 * STORAGE refusals (OF-1) — the caller (target-inspection.ts) owns the
 * input validations.
 */
export async function previewLibraryDb(input: LibraryDbPreviewInput): Promise<LibraryDbPreview> {
	const dbPath = join(input.targetDir, LIBRARY_DB_FILENAME);
	const writeInspectionCopy = input.writeInspectionCopy ?? defaultWriteInspectionCopy;

	const dbStat = await stat(dbPath);
	const walStat = await stat(`${dbPath}${WAL_SUFFIX}`).catch(() => null);
	const walBytes = walStat === null ? 0 : walStat.size;

	// The caller's scratch root: the copy and every sidecar it materializes
	// live here, never beside the target.
	await mkdir(input.inspectionScratchDir, { recursive: true });

	// OF-1's room ask before the copy's first byte — the same answer every
	// heavy staging write gives. A volume failure at the write itself is
	// classified at the same boundary (the ONE classifier).
	await assertStagingRoom({
		path: input.inspectionScratchDir,
		requiredBytes: dbStat.size + walBytes + STAGING_SPACE_MARGIN_BYTES,
		statFree: input.statFree,
	});

	const inspectionDbPath = join(input.inspectionScratchDir, `.tmp-db-preview-${crypto.randomUUID()}.db`);
	let db: Database | null = null;
	try {
		try {
			await writeInspectionCopy(inspectionDbPath, dbPath);
			// The log's committed frames travel with the database — never
			// the volatile shared-memory index, which SQLite rebuilds.
			if (walStat !== null) {
				await writeInspectionCopy(`${inspectionDbPath}${WAL_SUFFIX}`, `${dbPath}${WAL_SUFFIX}`);
			}
		} catch (error) {
			throw storageErrorOrOriginal(error, inspectionDbPath);
		}

		try {
			// Read-write on purpose: a WAL-mode copy needs write access for
			// its own recovery, and everything a read-write open touches is
			// already in the scratch directory. bun:sqlite answers the
			// "file is not a database" verdict at QUERY time (probed), so
			// the open and the whole read block share one catch.
			db = new Database(inspectionDbPath);
			const walFoldedFrames = (db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as WalCheckpointRow).log;

			const integrityRow = db.query("PRAGMA integrity_check").get() as Record<string, unknown> | null;
			if (integrityRow === null || integrityRow["integrity_check"] !== "ok") {
				return {
					status: "rejected",
					reason: "corrupt_db",
					detail: `integrity_check answered ${integrityRow === null ? "no result" : String(integrityRow["integrity_check"])}`,
					lastMigrationCreatedAt: null,
					walBytes,
				};
			}

			// VT identity: the migration journal every VT boot writes. An
			// absent or empty journal is not a Vibe Tavern database; a
			// present-but-broken one is the corrupt_db refusal (a
			// non-numeric `created_at` is caught by the typeof gate below —
			// a Number() coercion would turn it into NaN, and NaN
			// comparisons silently bypass the schema guard).
			if (!tableExists(db, "__drizzle_migrations")) {
				return {
					status: "rejected",
					reason: "not_vt_database",
					detail: "the database carries no migration journal",
					lastMigrationCreatedAt: null,
					walBytes,
				};
			}
			const journalRow = db.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1").get() as {
				created_at: unknown;
			} | null;
			if (journalRow === null) {
				return {
					status: "rejected",
					reason: "not_vt_database",
					detail: "the migration journal is empty",
					lastMigrationCreatedAt: null,
					walBytes,
				};
			}
			const journalValue = journalRow.created_at;
			if (typeof journalValue !== "number" || !Number.isFinite(journalValue)) {
				return {
					status: "rejected",
					reason: "corrupt_db",
					detail: `non-numeric created_at in __drizzle_migrations: ${String(journalValue)}`,
					lastMigrationCreatedAt: null,
					walBytes,
				};
			}

			// Schema compatibility: the library's journal high against the
			// running install's (the number Drizzle compares). Newer is
			// refused; an unreadable RUNNING journal refuses the same way
			// (the safe direction — the backup validator's own rule);
			// older or equal is accepted, `schemaOlder` as the fact.
			const running = await input.readRunningMigrationJournal();
			if (running.lastCreatedAt === null || journalValue > running.lastCreatedAt) {
				return {
					status: "rejected",
					reason: "schema_newer",
					detail: `the library's schema (${journalValue}) is not one this Vibe Tavern opens (running: ${running.lastCreatedAt})`,
					lastMigrationCreatedAt: journalValue,
					walBytes,
				};
			}

			// The preview facts: the plan's "chat/character counts and last
			// activity when available". A missing table counts 0 — the same
			// discipline the backup inspection counts with.
			const chatCount = tableExists(db, "chats") ? countRows(db, "chats") : 0;
			const characterCount = tableExists(db, "characters") ? countRows(db, "characters") : 0;
			let lastActivityAt: string | null = null;
			if (tableExists(db, "chats")) {
				const row = db.query("SELECT MAX(updated_at) AS m FROM chats").get() as { m: string | null } | null;
				lastActivityAt = laterIso(lastActivityAt, row === null ? null : row.m);
			}
			if (tableExists(db, "messages")) {
				const row = db.query("SELECT MAX(updated_at) AS m FROM messages").get() as { m: string | null } | null;
				lastActivityAt = laterIso(lastActivityAt, row === null ? null : row.m);
			}

			return {
				status: "ok",
				chatCount,
				characterCount,
				lastActivityAt,
				lastMigrationCreatedAt: journalValue,
				schemaOlder: journalValue < running.lastCreatedAt,
				walBytes,
				walFoldedFrames,
			};
		} catch (error) {
			// The read block's own catch: everything SQLite itself refused
			// (the open of a garbage file answers here too — bun:sqlite
			// raises the "file is not a database" verdict at first query,
			// probed). An already-named DomainError keeps itself.
			if (error instanceof DomainError) throw error;
			return {
				status: "rejected",
				reason: "corrupt_db",
				detail: error instanceof Error ? error.message : String(error),
				lastMigrationCreatedAt: null,
				walBytes,
			};
		}
	} finally {
		// The copy and any sidecar SQLite materialized next to it — the
		// scratch directory is empty again when the answer returns.
		try {
			db?.close();
		} finally {
			await rm(inspectionDbPath, { force: true });
			await rm(`${inspectionDbPath}${WAL_SUFFIX}`, { force: true });
			await rm(`${inspectionDbPath}-shm`, { force: true });
		}
	}
}
