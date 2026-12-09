import { describe, expect, test, afterAll, beforeAll } from "bun:test";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import { createDb, type AppDb } from "../src/db-connection.js";
import { buildJournalCutFolder, REAL_DRIZZLE_DIR } from "./migration-journal-cut.js";
import { RETIRED_FOLDER_COLUMNS } from "./retired-folder-columns.js";

/**
 * SU-14/A_migration_numbers — the migration-order defect behind the 2026-12-10
 * renumbering.
 *
 * Two branches generated migrations with the same numbers: this branch carries
 * the three-column add and the retired-columns drop as 0146/0147, while the
 * owner's branch `feat/data-backup-restore` — where she plays and runs her
 * server — owns 0146–0148. The owner ruled on 2026-12-10 that THIS branch's
 * two migrations move after hers (renumbered to 0149/0150; content unchanged).
 *
 * The defect the ruling fixes: drizzle's migrator reads the database's single
 * high-water mark (the greatest `created_at` in `__drizzle_migrations`) and
 * applies a journal entry only when its `when` is strictly later. This
 * branch's two entries carried OLDER stamps than the owner's last migration,
 * so on a database that stands at her branch the migrator skips both: the
 * additive repair pass re-adds the three columns by itself, and the thirteen
 * retired columns stay forever.
 *
 * The test stands on a database built at `0145_certain_bushwacker` (the
 * schema before this branch's two migrations) whose watermark is the owner
 * branch's last stamp — exactly the shape her database has — and pins that a
 * reopen through the real migrations folder applies and stamps BOTH
 * migrations.
 *
 * Real path per the testing skill: the override folder is the journal cut;
 * the reopen passes the REAL migrations folder on the same file, so migrate()
 * decides exactly the way a user's upgrade does. The template (:memory:
 * clone) is never consulted for either open.
 */

/**
 * The `when` of `0148_fluffy_devos` on `feat/data-backup-restore` — the
 * owner branch's last migration, recorded on the day of the owner's ruling
 * (2026-12-10). A database that stands at that branch carries this as its
 * watermark; both of this branch's migrations must stamp strictly above it
 * to ever run there.
 */
const OWNER_BRANCH_LAST_STAMP = 1_796_776_653_486;

/** The journal cut tag: the schema before this branch's two migrations. */
const CUT_TAG = "0145_certain_bushwacker";

/** The three columns the add migration brings in (SU-2's reconcile targets). */
const ADDED_COLUMNS: Array<{ table: string; column: string }> = [
  { table: "character_versions", column: "content_json" },
  { table: "characters", column: "st_original_json" },
  { table: "chat_summaries", column: "content" },
];

interface JournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}
interface JournalFile {
  version: string;
  dialect: string;
  entries: JournalEntry[];
}

interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function columnNames(sqlite: Database, table: string): string[] {
  return (sqlite.query(`PRAGMA table_info('${table}')`).all() as ColumnInfo[]).map((c) => c.name);
}

describe("SU-14/A: both of this branch's migrations apply above the owner branch's watermark", () => {
  let root = "";
  /** The REAL journal, read as a file — parts A and B pin its shape. */
  let journal: JournalFile;
  /** The database reopened through the REAL migrations folder (part C). */
  let reopened: AppDb;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "vt-su14order-"));

    // Part A/B input: the committed journal, as a file, from the real folder.
    journal = JSON.parse(await readFile(join(REAL_DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as JournalFile;

    // Part C: a database at the schema BEFORE this branch's two migrations,
    // then the one row that says "the owner branch's three migrations were
    // applied here" — only the watermark matters, not their tables. Checkpoint
    // and close, then reopen the same file through the REAL folder so
    // migrate() sees the watermark her database has.
    const cutFolder = await buildJournalCutFolder(CUT_TAG);
    const dbPath = join(root, "owner-watermark.db");
    const staged = await createDb(dbPath, cutFolder);
    const stagedSqlite = staged.$client;
    stagedSqlite.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [
      "owner-branch-0148",
      OWNER_BRANCH_LAST_STAMP,
    ]);
    stagedSqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    stagedSqlite.close();

    reopened = await createDb(dbPath, REAL_DRIZZLE_DIR);
  }, 60_000);

  afterAll(() => {
    // Handles are registered with closeAllDbs' sweep; the vt- root is swept
    // after the DBs close.
    reopened?.$client.close();
  });

  // ─── Part A — the journal, as a file ────────────────────────────────────

  test("the journal's last two entries are the renumbered pair, stamped after the owner branch's last", () => {
    const entries = journal.entries;
    const add = entries[entries.length - 2];
    const drop = entries[entries.length - 1];
    expect(add.idx).toBe(149);
    expect(add.tag).toBe("0149_youthful_white_tiger");
    expect(drop.idx).toBe(150);
    expect(drop.tag).toBe("0150_confused_deathstrike");
    expect(add.when).toBeGreaterThan(OWNER_BRANCH_LAST_STAMP);
    expect(drop.when).toBeGreaterThan(OWNER_BRANCH_LAST_STAMP);
    expect(drop.when).toBeGreaterThan(add.when);
  });

  // ─── Part B — the folder agrees with the journal ─────────────────────────
  // Green before AND after the renumber: the guard against a half-done rename
  // (an old file left behind, a journal pointing at a missing file).

  test("every journal entry has its .sql and its snapshot; every file belongs to an entry", async () => {
    for (const entry of journal.entries) {
      const snapshot = `${String(entry.idx).padStart(4, "0")}_snapshot.json`;
      expect(
        await Bun.file(join(REAL_DRIZZLE_DIR, `${entry.tag}.sql`)).exists(),
        `${entry.tag}.sql present`,
      ).toBe(true);
      expect(
        await Bun.file(join(REAL_DRIZZLE_DIR, "meta", snapshot)).exists(),
        `meta/${snapshot} present`,
      ).toBe(true);
    }
    const sqlFiles = (await readdir(REAL_DRIZZLE_DIR)).filter((name) => name.endsWith(".sql")).sort();
    expect(sqlFiles, "every *.sql belongs to a journal entry").toEqual(
      journal.entries.map((entry) => `${entry.tag}.sql`).sort(),
    );
    const snapshotFiles = (await readdir(join(REAL_DRIZZLE_DIR, "meta")))
      .filter((name) => name.endsWith("_snapshot.json"))
      .sort();
    expect(snapshotFiles, "every *_snapshot.json belongs to a journal entry").toEqual(
      journal.entries.map((entry) => `${String(entry.idx).padStart(4, "0")}_snapshot.json`).sort(),
    );
  });

  // ─── Part C — the real path: the capability ─────────────────────────────

  test("the three added columns exist after the reopen", () => {
    const sqlite = reopened.$client;
    for (const { table, column } of ADDED_COLUMNS) {
      expect(columnNames(sqlite, table), `${table}.${column} added`).toContain(column);
    }
  });

  test("the thirteen retired columns are gone from the seven tables", () => {
    const sqlite = reopened.$client;
    for (const [table, dropped] of Object.entries(RETIRED_FOLDER_COLUMNS)) {
      const columns = columnNames(sqlite, table);
      for (const column of dropped) {
        expect(columns, `${table}.${column} dropped by the real migration`).not.toContain(column);
      }
    }
  });

  test("both migrations are stamped exactly once, at their journal whens", () => {
    const sqlite = reopened.$client;
    const lastTwo = journal.entries.slice(-2);
    expect(lastTwo.length).toBe(2);
    for (const entry of lastTwo) {
      const rows = sqlite.query("SELECT id FROM __drizzle_migrations WHERE created_at = ?").all(entry.when);
      expect(rows.length, `exactly one stamp at ${entry.tag}'s journal when`).toBe(1);
    }
  });
});
