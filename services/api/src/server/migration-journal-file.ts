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
import { join } from "node:path";

import { resolveMigrationsFolder } from "@vibe-tavern/db";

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

/**
 * The application's OWN migration journal — `meta/_journal.json` in the
 * migrations folder `resolveMigrationsFolder` resolves (SU-12/A1, the owner's
 * decision of 2026-12-08): when the running database file cannot give its
 * journal — a damaged file is exactly what recovery mode is for — the
 * recovery staging compares the copy with THIS. `lastCreatedAt` is the newest
 * entry's `when`, `appliedMigrationCount` the entry count: the same two facts
 * {@link readJournalFromFile} reads from a database. A missing or malformed
 * journal file throws — the staging's `running_journal_unreadable` refusal
 * stays for that case.
 */
export function readApplicationMigrationJournal(): ReadRunningMigrationJournal {
	return async (): Promise<RunningMigrationJournal> => {
		const folder = await resolveMigrationsFolder();
		const raw = await Bun.file(join(folder, "meta", "_journal.json")).text();
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (error) {
			throw new Error(
				`the application migration journal is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("the application migration journal is not an object");
		}
		const entries = (parsed as Record<string, unknown>)["entries"];
		if (!Array.isArray(entries)) {
			throw new Error("the application migration journal carries no entries array");
		}
		const whens: number[] = [];
		for (const entry of entries) {
			const when = (entry as Record<string, unknown> | null)?.["when"];
			if (typeof when === "number" && Number.isFinite(when)) whens.push(when);
		}
		return {
			lastCreatedAt: whens.length === 0 ? null : Math.max(...whens),
			appliedMigrationCount: entries.length,
		};
	};
}
