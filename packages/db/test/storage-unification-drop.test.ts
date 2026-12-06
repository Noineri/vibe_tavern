import { describe, expect, test, afterAll, beforeAll } from "bun:test";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";

import { createDb, type AppDb } from "../src/db-connection.js";

/**
 * SU-7/D (STORAGE_UNIFICATION_PLAN wave 4): the six `has_file_on_disk` flags
 * and the seven text `content_hash` columns drop. The references were removed
 * in SU-7/R — nothing reads or writes them — so the drop must move no data:
 * the migration test sits on the REAL path against a database that still has
 * the columns (a journal-cut replay stops right before the drop migration),
 * seeds every affected table with legacy values in the doomed columns, then
 * reopens on the real folder and proves every row and every foreign key
 * intact afterwards.
 *
 * Real path per the testing skill: the override folder is the pre-drop journal
 * cut; the reopen passes the REAL migrations folder on the same file, so
 * migrate() applies the drop exactly the way a user's upgrade does. The
 * template (:memory: clone) is never consulted for either open.
 */

const DRIZZLE_DIR = resolve(import.meta.dir, "..", "drizzle");

/** The seven tables that carried the retired folder-tracking columns. */
const DROP_COLUMNS: Record<string, string[]> = {
  characters: ["content_hash", "has_file_on_disk"],
  personas: ["content_hash", "has_file_on_disk"],
  lorebooks: ["content_hash", "has_file_on_disk"],
  lore_entries: ["content_hash", "has_file_on_disk"],
  scripts: ["content_hash", "has_file_on_disk"],
  prompt_presets: ["content_hash", "has_file_on_disk"],
  chat_summaries: ["content_hash"],
};

/** Spot-checked kept columns — the drop must not disturb the schema around it. */
const KEPT_COLUMNS: Record<string, string[]> = {
  characters: ["id", "name", "description", "first_message", "created_at", "updated_at"],
  personas: ["id", "name", "description", "default_for_new_chats"],
  lorebooks: ["id", "name", "scope_type"],
  lore_entries: ["id", "lorebook_id", "title", "content"],
  scripts: ["id", "name", "scope_type"],
  prompt_presets: ["id", "name", "system_prompt"],
  chat_summaries: ["id", "chat_id", "branch_id", "content", "source"],
};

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

/**
 * Locate the drop migration by content. No committed migration ever rebuilt
 * characters / personas / chat_summaries (grep over `__new_`: earlier rebuilds
 * touched prompt_presets, lorebooks, lore_entries, scripts, message_variants
 * and the trace/provider tables only), and after the drop no
 * `has_file_on_disk` exists anywhere — so exactly one journal entry matches.
 */
function isDropEntry(sql: string): boolean {
  const rebuildShape =
    sql.includes("__new_characters") && sql.includes("__new_personas") && sql.includes("__new_chat_summaries");
  const plainDropShape =
    sql.includes("DROP COLUMN") && sql.includes("has_file_on_disk") && sql.includes("chat_summaries");
  return rebuildShape || plainDropShape;
}

interface ColumnInfo {
  cid: number;
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
  pk: number;
}

function tableColumns(sqlite: Database, table: string): ColumnInfo[] {
  return sqlite.query(`PRAGMA table_info('${table}')`).all() as ColumnInfo[];
}

function foreignKeys(sqlite: Database, table: string): Array<{ table: string; from: string; to: string | null; on_delete: string }> {
  return sqlite.query(`PRAGMA foreign_key_list('${table}')`).all() as Array<{
    table: string;
    from: string;
    to: string | null;
    on_delete: string;
  }>;
}

const FIXTURE_TS = "2026-01-01T00:00:00.000Z";
const FIXTURE_LATER_TS = "2026-01-02T00:00:00.000Z";

describe("SU-7/D: the retired folder-tracking columns drop with every row and FK intact", () => {
  let root = "";
  let migrated: AppDb;
  let fresh: AppDb;
  /** The journal entry carrying the drop (its SQL locates it in the journal). */
  let dropEntry: JournalEntry;
  /** The drop migration's SQL text, as the runtime stamps it. */
  let dropSql = "";
  /** Kept-column row snapshots captured from the genuinely pre-drop database. */
  let preRows: Record<string, string> = {};
  /** Pre-drop column lists, captured from the genuinely pre-drop database. */
  let legacyColumns: Record<string, ColumnInfo[]> = {};

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "vt-su7drop-"));

    const journal = JSON.parse(await readFile(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8")) as JournalFile;
    const dropIdx = (
      await Promise.all(
        journal.entries.map(async (entry) => ({
          entry,
          sql: await readFile(join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"),
        })),
      )
    ).find(({ sql }) => isDropEntry(sql));
    if (!dropIdx) {
      throw new Error(
        "no drop migration in the journal — bun run db:generate has not produced it yet (looked for an entry rebuilding characters+personas+chat_summaries or plainly dropping has_file_on_disk)",
      );
    }
    dropEntry = dropIdx.entry;
    dropSql = dropIdx.sql;

    // The pre-drop folder: every journal entry BEFORE the drop — a real replay
    // stopping at the schema this unit drops from.
    const preEntries = journal.entries.slice(0, journal.entries.findIndex((e) => e.tag === dropEntry.tag));
    const preFolder = join(root, "drizzle-pre");
    await mkdir(join(preFolder, "meta"), { recursive: true });
    for (const entry of preEntries) {
      const sqlText = await readFile(join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8");
      await Bun.write(join(preFolder, `${entry.tag}.sql`), sqlText);
    }
    await Bun.write(join(preFolder, "meta", "_journal.json"), JSON.stringify({ ...journal, entries: preEntries }));

    // Phase A — the pre-drop database, then rows in every affected table with
    // LEGACY values in the doomed columns (has_file_on_disk=1, a stale hash):
    // values the drop must not need and must not rewrite.
    const dbPath = join(root, "pre-drop.db");
    const legacy = await createDb(dbPath, preFolder);
    const legacySqlite = legacy.$client;
    for (const [table, columns] of Object.entries(DROP_COLUMNS)) {
      const info = tableColumns(legacySqlite, table);
      legacyColumns[table] = info;
      for (const column of columns) {
        expect(info.some((c) => c.name === column), `${table}.${column} exists pre-drop`).toBe(true);
      }
    }
    legacySqlite.run(
      `INSERT INTO characters (id, name, description, first_message, has_file_on_disk, content_hash, created_at, updated_at)
       VALUES ('su7_char', 'Drop Survivor', 'kept body', 'kept opener', 1, 'legacy-char', ?, ?)`,
      [FIXTURE_TS, FIXTURE_LATER_TS],
    );
    legacySqlite.run(
      `INSERT INTO character_versions (id, character_id, title, is_active, content_json, created_at)
       VALUES ('su7_version', 'su7_char', 'Base', 1, '{"name":"Drop Survivor"}', ?)`,
      [FIXTURE_TS],
    );
    legacySqlite.run(
      `INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at)
       VALUES ('su7_chat', 'su7_char', 'su7_branch', 'Drop chat', ?, ?)`,
      [FIXTURE_TS, FIXTURE_TS],
    );
    legacySqlite.run(
      `INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES ('su7_branch', 'su7_chat', 'main', ?)`,
      [FIXTURE_TS],
    );
    legacySqlite.run(
      `INSERT INTO personas (id, name, description, has_file_on_disk, content_hash, created_at, updated_at)
       VALUES ('su7_persona', 'Player', 'kept persona', 1, 'legacy-persona', ?, ?)`,
      [FIXTURE_TS, FIXTURE_TS],
    );
    legacySqlite.run(
      `INSERT INTO lorebooks (id, name, scope_type, has_file_on_disk, content_hash, created_at, updated_at)
       VALUES ('su7_lb', 'World Lore', 'global', 1, 'legacy-lb', ?, ?)`,
      [FIXTURE_TS, FIXTURE_TS],
    );
    legacySqlite.run(
      `INSERT INTO lore_entries (id, lorebook_id, title, content, has_file_on_disk, content_hash, created_at, updated_at)
       VALUES ('su7_entry', 'su7_lb', 'Castle', 'Anvil keep.', 1, 'legacy-entry', ?, ?)`,
      [FIXTURE_TS, FIXTURE_TS],
    );
    legacySqlite.run(
      `INSERT INTO scripts (id, name, has_file_on_disk, content_hash, created_at, updated_at)
       VALUES ('su7_script', 'Fate', 1, 'legacy-script', ?, ?)`,
      [FIXTURE_TS, FIXTURE_TS],
    );
    legacySqlite.run(
      `INSERT INTO prompt_presets (id, name, has_file_on_disk, content_hash, created_at, updated_at)
       VALUES ('su7_preset', 'Steady', 1, 'legacy-preset', ?, ?)`,
      [FIXTURE_TS, FIXTURE_TS],
    );
    legacySqlite.run(
      `INSERT INTO chat_summaries (id, chat_id, branch_id, label, content, source, content_hash, created_at, updated_at)
       VALUES ('su7_summary', 'su7_chat', 'su7_branch', 'Chapter 1', 'kept summary body\n', 'manual', 'legacy-summary', ?, ?)`,
      [FIXTURE_TS, FIXTURE_LATER_TS],
    );
    // Snapshot the kept columns of every seeded row — the exact bytes that
    // must survive the drop.
    for (const table of Object.keys(DROP_COLUMNS)) {
      const cols = KEPT_COLUMNS[table].map((c) => `"${c}"`).join(", ");
      const rows = legacySqlite.query(`SELECT ${cols} FROM "${table}" ORDER BY id`).all();
      preRows[table] = JSON.stringify(rows);
    }
    legacySqlite.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    legacySqlite.close();

    // Phase B — reopen the same file through the REAL migrations folder: the
    // pending drop migration applies now, exactly as on a user's upgrade.
    migrated = await createDb(dbPath, DRIZZLE_DIR);

    // Phase C — a fresh install replays the whole real chain on a real path
    // (never the template clone): born without the columns.
    fresh = await createDb(join(root, "fresh.db"), undefined, { realMigrations: true });
  }, 60_000);

  afterAll(() => {
    // Handles are registered with closeAllDbs' sweep; the vt- root is swept
    // after the DBs close.
    migrated?.$client.close();
    fresh?.$client.close();
  });

  test("the fixture database really predates the drop", () => {
    // Guard asserted during the build (every dropped column present) and the
    // drop entry was located by content:
    expect(dropEntry.tag).toBeTruthy();
    expect(preRows["characters"]).toContain("Drop Survivor");
  });

  test("reopening drops all thirteen columns from the seven tables and keeps the columns around them", () => {
    const sqlite = migrated.$client;
    for (const [table, dropped] of Object.entries(DROP_COLUMNS)) {
      const info = tableColumns(sqlite, table).map((c) => c.name);
      for (const column of dropped) {
        expect(info, `${table}.${column} gone after the drop`).not.toContain(column);
      }
      for (const kept of KEPT_COLUMNS[table]) {
        expect(info, `${table}.${kept} still present`).toContain(kept);
      }
    }
  });

  test("every seeded row survives byte-identical", () => {
    const sqlite = migrated.$client;
    for (const [table, cols] of Object.entries(KEPT_COLUMNS)) {
      const select = cols.map((c) => `"${c}"`).join(", ");
      const rows = sqlite.query(`SELECT ${select} FROM "${table}" ORDER BY id`).all();
      expect(JSON.stringify(rows), `${table} rows unchanged`).toBe(preRows[table]);
    }
    // And the doomed columns' legacy values left nothing behind: the character
    // row's kept content is the fixture's, not a rewrite of it.
    const char = sqlite.query(`SELECT name, description FROM characters WHERE id = 'su7_char'`).get() as {
      name: string;
      description: string;
    };
    expect(char).toEqual({ name: "Drop Survivor", description: "kept body" });
  });

  test("foreign keys survive the drop: definitions, integrity, and live enforcement", () => {
    const sqlite = migrated.$client;
    // Definitions: the rebuilt (or altered) tables keep their FK clauses.
    const loreFks = foreignKeys(sqlite, "lore_entries");
    expect(loreFks).toContainEqual(expect.objectContaining({ table: "lorebooks", from: "lorebook_id", on_delete: "CASCADE" }));
    const summaryFks = foreignKeys(sqlite, "chat_summaries");
    expect(summaryFks).toContainEqual(expect.objectContaining({ table: "chats", from: "chat_id", on_delete: "CASCADE" }));
    expect(summaryFks).toContainEqual(expect.objectContaining({ table: "chat_branches", from: "branch_id", on_delete: "CASCADE" }));
    const versionFks = foreignKeys(sqlite, "character_versions");
    expect(versionFks).toContainEqual(expect.objectContaining({ table: "characters", from: "character_id", on_delete: "CASCADE" }));
    const chatFks = foreignKeys(sqlite, "chats");
    expect(chatFks).toContainEqual(expect.objectContaining({ table: "characters", from: "character_id", on_delete: "CASCADE" }));
    expect(chatFks).toContainEqual(expect.objectContaining({ table: "personas", from: "persona_id", on_delete: "SET NULL" }));
    expect(chatFks).toContainEqual(expect.objectContaining({ table: "prompt_presets", from: "prompt_preset_id", on_delete: "SET NULL" }));

    // Integrity: no violation anywhere after the drop ran with FK disarmed.
    const violations = sqlite.query("PRAGMA foreign_key_check").all();
    expect(violations).toEqual([]);

    // Enforcement: with FKs on, an orphan row is still refused.
    sqlite.exec("PRAGMA foreign_keys = ON");
    expect(() =>
      sqlite.run(
        `INSERT INTO lore_entries (id, lorebook_id, title, created_at, updated_at)
         VALUES ('su7_orphan', 'no_such_book', 'Orphan', ?, ?)`,
        [FIXTURE_TS, FIXTURE_TS],
      ),
    ).toThrow();
  });

  test("migrate() applied and stamped the drop migration exactly once", () => {
    const sqlite = migrated.$client;
    // The runtime stamps the migration's SQL content — hash the same text.
    const stamped = sqlite
      .query("SELECT COUNT(*) as n FROM __drizzle_migrations WHERE hash = ?")
      .get(new Bun.CryptoHasher("sha256").update(new TextEncoder().encode(dropSql)).digest("hex")) as { n: number };
    expect(stamped.n).toBe(1);
  });

  test("a fresh install replays the whole chain to the dropped schema", () => {
    const sqlite = fresh.$client;
    for (const [table, dropped] of Object.entries(DROP_COLUMNS)) {
      const info = tableColumns(sqlite, table).map((c) => c.name);
      for (const column of dropped) {
        expect(info, `fresh ${table}.${column} never exists`).not.toContain(column);
      }
      expect(info.length, `fresh ${table} exists`).toBeGreaterThan(0);
    }
  });
});
