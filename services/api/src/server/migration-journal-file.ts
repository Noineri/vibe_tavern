/**
 * The running install's migration journal, read from the database FILE —
 * readonly, before any connection exists (SU-11/B2: ONE export for every
 * pre-store consumer). The storage-reconcile restore-point gate reads it while
 * deciding whether the start may proceed, and the recovery wiring passes it to
 * the restore staging as the validator's journal seam — in recovery mode there
 * is no store to read the journal from, only the file the refused start could
 * not open.
 */

import { Database } from "bun:sqlite";

import type { ReadRunningMigrationJournal, RunningMigrationJournal } from "../domain/backup/backup-validator.js";

/**
 * The validator's journal seam, pre-store: the running install's journal read
 * from the DB FILE readonly (no store connection exists yet). An unreadable
 * file propagates — each caller owns its named refusal (the gate's "denied"
 * outcome, the recovery staging's `running_journal_unreadable`).
 *
 * fork #1 of BackupAdapter.readRunningMigrationJournal
 * (services/api/src/api/adapters/backup-adapter.ts) — the same two facts
 * (highest created_at + applied count) from the file the store will open,
 * because both consumers run before any connection exists.
 */
export function readJournalFromFile(dbPath: string): ReadRunningMigrationJournal {
	return async (): Promise<RunningMigrationJournal> => {
		const db = new Database(dbPath, { readonly: true });
		try {
			const last = db.prepare("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1").get() as { created_at: unknown } | undefined;
			const count = db.prepare("SELECT COUNT(*) AS count FROM __drizzle_migrations").get() as { count: number };
			const value = last === undefined ? undefined : last.created_at;
			return {
				lastCreatedAt: typeof value === "number" && Number.isFinite(value) ? value : null,
				appliedMigrationCount: Number(count.count),
			};
		} finally {
			db.close();
		}
	};
}
