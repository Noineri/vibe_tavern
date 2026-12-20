import { describe, expect, test, afterAll, beforeAll } from "bun:test";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import { createDb, type AppDb } from "../src/db-connection.js";
import { buildJournalCutFolder, REAL_DRIZZLE_DIR } from "./migration-journal-cut.js";
import { RETIRED_FOLDER_COLUMNS } from "./retired-folder-columns.js";

/**
 * SU-14/B — the migration numbers leave this test.
 *
 * Two branches grew in parallel and both generated migrations, and the
 * numbers collided TWICE: first 0146 and 0147 landed on both branches, and
 * after this branch's pair was renumbered behind the owner's, her branch
 * gained a migration of its own carrying the same number as this branch's
 * add — with a LATER `when` stamp. The owner ruled on 2026-12-10 that this
 * branch's two migrations (the three-column add and the retired-columns
 * drop) follow hers. Their numbers are therefore whatever the generator
 * gives them after her migrations at a merge — they were already renumbered
 * once, and the merge renumbers them again — which is why this test names
 * them by NAME (the tail of their tags) and reads the journal it is given.
 * A number or a stamp recorded here would need editing inside every
 * half-merged tree, and a test that reads one journal cannot see the other
 * branch's collision anyway; on a MERGED journal it can.
 *
 * The migrator's rule that makes the order load-bearing: drizzle applies a
 * journal entry only when its `when` is later than the database's
 * high-water mark — the greatest `created_at` in `__drizzle_migrations`. An
 * entry of another branch newer than these two would silently skip both.
 *
 * The three parts pin: (A) the journal carries this branch's migration tail
 * — originally the pair alone; the implicit-cache step-3 store migration
 * (0152_nappy_norman_osborn) grew it to three, and the learned-cache-window
 * pool-key column (0153_fresh_spencer_smythe) to four — by tag tail, as
 * the journal's last entries, each stamped after EVERY entry outside the
 * tail — that is the check that catches a collision on a merged journal;
 * (B) the folder agrees with the journal (every entry has its .sql and its
 * snapshot, and no orphan files); (C) the capability — a database built at
 * the journal entry right before the add, through the real journal cut,
 * then reopened through the REAL migrations folder, gains the three
 * columns, loses the thirteen retired ones, and stamps both migrations
 * exactly once at their journal whens.
 *
 * Why the tail GROWS instead of the new migration re-dating itself below
 * the pair: the migrator applies an entry only above the database's
 * high-water mark, and an install that already applied the drop — this
 * repository's own live data dir does (its watermark is the drop's stamp)
 * — would skip a below-the-pair entry forever, and the stores that read
 * its tables run at every boot. A migration generated on this branch after
 * the merge therefore belongs to the tail, stamped newest; the merge
 * reconciliation renumbers the whole tail above the other branch's
 * entries, as it did on 2026-12-10.
 *
 * Real path per the testing skill: the override folder is the journal cut;
 * the reopen passes the REAL migrations folder on the same file, so
 * migrate() decides exactly the way a user's upgrade does. The template
 * (:memory: clone) is never consulted for either open.
 */

/** The add migration's tag tail: the three-column add (SU-2). */
const ADD_TAG_TAIL = "_youthful_white_tiger";

/** The drop migration's tag tail: the retired-columns drop (SU-7). */
const DROP_TAG_TAIL = "_confused_deathstrike";

/** The implicit-cache store migration's tag tail (the step-3 tables) — the
 *  third member of this branch's tail, generated after the merge, stamped
 *  newest. Named by tag tail like the pair: the number is the generator's. */
const STORE_TAG_TAIL = "_nappy_norman_osborn";

/** The learned-cache-window pool-key column's tag tail — the fourth member
 *  of this branch's tail, generated after the step-3 tables, stamped newest
 *  of all. Named by tag tail like the rest: the number is the generator's. */
const LATEST_TAG_TAIL = "_fresh_spencer_smythe";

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

describe("SU-14/B: all of this branch's tail migrations apply above every other journal entry", () => {
  let root = "";
  /** The REAL journal, read as a file — parts A and B pin its shape. */
  let journal: JournalFile;
  /** The add, the drop, the step-3 store migration and the pool-key column
   *  migration, found by tag tail (never by number). */
  let add: JournalEntry;
  let drop: JournalEntry;
  let store: JournalEntry;
  let latest: JournalEntry;
  /** The database reopened through the REAL migrations folder (part C). */
  let reopened: AppDb;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "vt-su14order-"));

    // Part A/B input: the committed journal, as a file, from the real folder.
    journal = JSON.parse(await readFile(join(REAL_DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as JournalFile;

    // The tail's members, by NAME — the tags' tails, never the numbers.
    const addIdx = journal.entries.findIndex((entry) => entry.tag.endsWith(ADD_TAG_TAIL));
    const dropIdx = journal.entries.findIndex((entry) => entry.tag.endsWith(DROP_TAG_TAIL));
    const storeIdx = journal.entries.findIndex((entry) => entry.tag.endsWith(STORE_TAG_TAIL));
    const latestIdx = journal.entries.findIndex((entry) => entry.tag.endsWith(LATEST_TAG_TAIL));
    if (addIdx < 0 || dropIdx < 0 || storeIdx < 0 || latestIdx < 0) {
      throw new Error(
        `journal has no ${ADD_TAG_TAIL} / ${DROP_TAG_TAIL} / ${STORE_TAG_TAIL} / ${LATEST_TAG_TAIL} tail — this test locates the tail migrations by these tag tails`,
      );
    }
    add = journal.entries[addIdx];
    drop = journal.entries[dropIdx];
    store = journal.entries[storeIdx];
    latest = journal.entries[latestIdx];

    // Part C: a database at the journal entry right BEFORE the add — its tag
    // is read from the journal at run time, so the cut follows a merge without
    // an edit here (it is the owner's last migration once the branches are
    // merged). No synthetic watermark
    // row: the database's own last stamp is that entry's, and the migrator
    // must still apply both migrations above it. Checkpoint and close, then
    // reopen the same file through the REAL folder so migrate() decides the
    // way a user's upgrade does.
    if (addIdx < 1) {
      throw new Error("the add entry has no predecessor — nothing to cut the journal at");
    }
    const cutFolder = await buildJournalCutFolder(journal.entries[addIdx - 1].tag);
    const dbPath = join(root, "staged.db");
    const staged = await createDb(dbPath, cutFolder);
    const stagedSqlite = staged.$client;

    // Fixture guard, while the staged database is still open: it must still
    // NEED these migrations — the thirteen retired columns present, the
    // three added ones absent — or everything below would prove nothing.
    for (const [table, dropped] of Object.entries(RETIRED_FOLDER_COLUMNS)) {
      const columns = columnNames(stagedSqlite, table);
      for (const column of dropped) {
        expect(columns, `${table}.${column} exists before the drop`).toContain(column);
      }
    }
    for (const { table, column } of ADDED_COLUMNS) {
      expect(columnNames(stagedSqlite, table), `${table}.${column} absent before the add`).not.toContain(column);
    }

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

  test("exactly one add, one drop, one store migration and one pool-key migration, as the journal's tail, stamped after every entry outside the tail", () => {
    const entries = journal.entries;
    const adds = entries.filter((entry) => entry.tag.endsWith(ADD_TAG_TAIL));
    const drops = entries.filter((entry) => entry.tag.endsWith(DROP_TAG_TAIL));
    const storeEntries = entries.filter((entry) => entry.tag.endsWith(STORE_TAG_TAIL));
    const latestEntries = entries.filter((entry) => entry.tag.endsWith(LATEST_TAG_TAIL));
    expect(adds.length, "exactly one *_youthful_white_tiger entry (the add)").toBe(1);
    expect(drops.length, "exactly one *_confused_deathstrike entry (the drop)").toBe(1);
    expect(storeEntries.length, "exactly one *_nappy_norman_osborn entry (the step-3 store)").toBe(1);
    expect(latestEntries.length, "exactly one *_fresh_spencer_smythe entry (the pool-key column)").toBe(1);
    // The branch's tail, contiguous at the journal's end in journal order:
    // the pair first (the drop's SQL assumes the add ran), the newest member
    // last. A foreign entry merged in above the tail breaks the contiguity
    // and the stamp rules below — the collision this part exists to catch.
    expect(entries.slice(-4), "the tail is the journal's last four entries").toEqual([add, drop, store, latest]);
    const newestOutside = Math.max(
      ...entries.filter((entry) => entry !== add && entry !== drop && entry !== store && entry !== latest).map((entry) => entry.when),
    );
    expect(add.when, "the add is newer than every journal entry outside the tail").toBeGreaterThan(newestOutside);
    expect(drop.when, "the drop is newer than every journal entry outside the tail").toBeGreaterThan(newestOutside);
    expect(store.when, "the store migration is newer than every journal entry outside the tail").toBeGreaterThan(newestOutside);
    expect(latest.when, "the pool-key migration is newer than every journal entry outside the tail").toBeGreaterThan(newestOutside);
    expect(drop.when, "the drop stamps after the add").toBeGreaterThan(add.when);
    expect(store.when, "the store migration stamps after the drop").toBeGreaterThan(drop.when);
    expect(latest.when, "the pool-key migration stamps after the store migration").toBeGreaterThan(store.when);
  });

  // ─── Part B — the folder agrees with the journal ─────────────────────────
  // Green before and after any renumbering: the guard against a half-done rename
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
    for (const entry of [add, drop]) {
      const rows = sqlite.query("SELECT id FROM __drizzle_migrations WHERE created_at = ?").all(entry.when);
      expect(rows.length, `exactly one stamp at ${entry.tag}'s journal when`).toBe(1);
    }
  });
});
