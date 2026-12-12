import type { AppDb } from './db-connection.js';
import { quoteSqlIdentifier } from './db-migration-repair.js';

/**
 * BR-9 (DATA_BACKUP_RESTORE_PLAN wave 6) — the `dbstat` seam behind the
 * storage usage report (GET /api/storage/usage). Reads ACTUAL page bytes
 * through the store's own connection — never text lengths, never file-size
 * heuristics.
 *
 * Bun's SQLite (3.53.4) exposes dbstat in DETAIL mode only: one row per
 * btree, keyed by btree name (tables by table name, indexes by index name),
 * with no `tablename` column and no aggregate call form (probed 2026-12-11).
 * Index bytes are attributed back to their table through `sqlite_master`'s
 * (name, tbl_name) map, so each entry is the table's whole footprint — data
 * btree plus every index that serves it. SQLite internal tables
 * (`sqlite_schema`, `sqlite_autoindex_*` of WITHOUT ROWID tables) are mapped
 * the same way when `sqlite_master` lists them, otherwise they stay under
 * their own btree name; the consumer's "other" group absorbs them.
 */
export function readDbstatTableSizes(db: AppDb): Map<string, number> {
  const client = db.$client;
  const rows = client
    .query<{ name: string; bytes: number }, []>("SELECT name, SUM(pgsize) AS bytes FROM dbstat('main') GROUP BY name")
    .all();
  const indexOwners = client
    .query<{ name: string; tbl_name: string }, []>("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'")
    .all();
  const ownerByIndex = new Map(indexOwners.map((row) => [row.name, row.tbl_name]));
  const byTable = new Map<string, number>();
  for (const row of rows) {
    const table = ownerByIndex.get(row.name) ?? row.name;
    byTable.set(table, (byTable.get(table) ?? 0) + Number(row.bytes));
  }
  return byTable;
}

/**
 * Whether the named table holds at least one row — read through the store's
 * own connection, like {@link readDbstatTableSizes}. The storage usage
 * report's EMPTY-FAMILY rule (FIX-V1) needs this fact because dbstat alone
 * cannot tell it: dbstat counts the pages of EMPTY tables and their indexes
 * as content, so a fresh install's `chats` read 268 KB with no chat in it.
 * The table must EXIST — a missing table throws (schema drift is loud, never
 * a silent "no rows"); the identifier is quoted through the ONE SQL quoting
 * helper, so the callers' names (the inventory's root tables) are safe.
 */
export function tableHasRows(db: AppDb, table: string): boolean {
  const row = db.$client
    .query<unknown, []>(`SELECT 1 FROM ${quoteSqlIdentifier(table)} LIMIT 1`)
    .get();
  // bun:sqlite answers null (not undefined) for a missing row — the
  // validator's lesson (backup-validator.ts's journal read).
  return row !== null && row !== undefined;
}
