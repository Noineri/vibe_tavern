// STORAGE_UNIFICATION_PLAN SU-2 — the three columns the reconcile pass writes
// into: characters.st_original_json, chat_summaries.content,
// character_versions.content_json.
//
// This suite sits on the REAL migration path (override folder): it builds a
// trimmed drizzle folder holding every journal entry except the newest, opens
// a database through it (a genuine pre-change database), inserts rows under
// the OLD column set via raw SQL, then reopens that file through the real
// migrations folder so the newest migration applies. An override-folder call
// is never eligible for the TS-1 template clone, and the second open targets
// a pre-existing file — both opens replay the actual journal (see
// db-template.test.ts for the three real-path entry points).
//
// The trimmed folder copies only what drizzle's runtime migrator reads:
// meta/_journal.json and each entry's <tag>.sql (drizzle-orm/migrator.js
// readMigrationFiles). The meta/*.json snapshots are drizzle-kit-only.

import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdir, readFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { sql } from "drizzle-orm";
import type { Database } from "bun:sqlite";

import { createDb, type AppDb } from "../src/db-connection.js";
import { splitMigrationStatements } from "../src/db-migration-repair.js";

const DRIZZLE_DIR = resolve(import.meta.dir, "..", "drizzle");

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

const FIXTURE_TS = "2026-01-01T00:00:00.000Z";
const FIXTURE_LATER_TS = "2026-01-02T00:00:00.000Z";

/** The column the reconcile pass will write into, per table. */
const NEW_COLUMNS: Record<string, string> = {
  characters: "st_original_json",
  chat_summaries: "content",
  character_versions: "content_json",
};

/** Fixture rows inserted under the OLD column set via raw SQL. */
const FIXTURE_ROWS = {
  character: {
    id: "su2_char",
    name: "Pre Unification",
    description: "Legacy description text",
    first_message: "Legacy first message text",
    created_at: FIXTURE_TS,
    updated_at: FIXTURE_LATER_TS,
  },
  chat: {
    id: "su2_chat",
    character_id: "su2_char",
    active_branch_id: "su2_branch",
    title: "Legacy chat",
    created_at: FIXTURE_TS,
    updated_at: FIXTURE_TS,
  },
  branch: {
    id: "su2_branch",
    chat_id: "su2_chat",
    label: "main",
    created_at: FIXTURE_TS,
  },
  summary: {
    id: "su2_summary",
    chat_id: "su2_chat",
    branch_id: "su2_branch",
    label: "Legacy summary label",
    source: "manual",
    created_at: FIXTURE_TS,
    updated_at: FIXTURE_LATER_TS,
  },
  version: {
    id: "su2_version",
    character_id: "su2_char",
    title: "Legacy version title",
    is_active: 1,
    created_at: FIXTURE_TS,
  },
} as const;

function tableColumns(sqlite: Database, table: string): ColumnInfo[] {
  return sqlite.query(`PRAGMA table_info('${table}')`).all() as ColumnInfo[];
}

describe("SU-2: the storage reconcile columns exist after the real migration", () => {
  let root = "";
  let migrated: AppDb;
  /** Pre-reopen column lists, captured from the genuinely pre-change database. */
  let legacyColumns: Record<string, ColumnInfo[]> = {};

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "vt-su2cols-"));

    // Build the trimmed pre-change folder: every journal entry BEFORE this
    // unit's own migration, located by content (st_original_json names no
    // earlier migration and no later one — positional trimming would cut a
    // newer migration instead the moment one lands, as SU-7's drop migration did).
    const journal = JSON.parse(
      await readFile(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8"),
    ) as JournalFile;
    expect(journal.entries.length).toBeGreaterThan(1);
    const su2Idx = (
      await Promise.all(
        journal.entries.map(async (entry) => ({
          entry,
          sql: await readFile(join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8"),
        })),
      )
    ).findIndex(({ sql }) => sql.includes("st_original_json"));
    expect(su2Idx).toBeGreaterThan(0);
    const preEntries = journal.entries.slice(0, su2Idx);
    const preFolder = join(root, "drizzle-pre");
    await mkdir(join(preFolder, "meta"), { recursive: true });
    for (const entry of preEntries) {
      const sqlText = await readFile(join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8");
      await Bun.write(join(preFolder, `${entry.tag}.sql`), sqlText);
    }
    await Bun.write(
      join(preFolder, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries: preEntries }),
    );

    // Open through the trimmed folder — a real replay up to the pre-change
    // state — then insert the fixture rows with raw SQL under the OLD column
    // set, proving the rows exist before the new columns do.
    const dbPath = join(root, "pre-unification.db");
    const legacy = await createDb(dbPath, preFolder);
    const legacySqlite = legacy.$client;
    for (const [table, column] of Object.entries(NEW_COLUMNS)) {
      const columns = tableColumns(legacySqlite, table);
      expect(columns.some((c) => c.name === column)).toBe(false);
      legacyColumns[table] = columns;
    }
    legacySqlite.run(
      `INSERT INTO characters (id, name, description, first_message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [FIXTURE_ROWS.character.id, FIXTURE_ROWS.character.name, FIXTURE_ROWS.character.description, FIXTURE_ROWS.character.first_message, FIXTURE_ROWS.character.created_at, FIXTURE_ROWS.character.updated_at],
    );
    legacySqlite.run(
      `INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [FIXTURE_ROWS.chat.id, FIXTURE_ROWS.chat.character_id, FIXTURE_ROWS.chat.active_branch_id, FIXTURE_ROWS.chat.title, FIXTURE_ROWS.chat.created_at, FIXTURE_ROWS.chat.updated_at],
    );
    legacySqlite.run(
      `INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES (?, ?, ?, ?)`,
      [FIXTURE_ROWS.branch.id, FIXTURE_ROWS.branch.chat_id, FIXTURE_ROWS.branch.label, FIXTURE_ROWS.branch.created_at],
    );
    legacySqlite.run(
      `INSERT INTO chat_summaries (id, chat_id, branch_id, label, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [FIXTURE_ROWS.summary.id, FIXTURE_ROWS.summary.chat_id, FIXTURE_ROWS.summary.branch_id, FIXTURE_ROWS.summary.label, FIXTURE_ROWS.summary.source, FIXTURE_ROWS.summary.created_at, FIXTURE_ROWS.summary.updated_at],
    );
    legacySqlite.run(
      `INSERT INTO character_versions (id, character_id, title, is_active, created_at) VALUES (?, ?, ?, ?, ?)`,
      [FIXTURE_ROWS.version.id, FIXTURE_ROWS.version.character_id, FIXTURE_ROWS.version.title, FIXTURE_ROWS.version.is_active, FIXTURE_ROWS.version.created_at],
    );
    legacySqlite.close();

    // Reopen the same file through the REAL migrations folder (override →
    // never a template clone; the file already exists). The pending newest
    // migration applies now.
    migrated = await createDb(dbPath, DRIZZLE_DIR);
  }, 30_000);

  afterAll(() => {
    // Handles are registered with closeAllDbs' sweep (openedDatabases in
    // db-connection.ts); the vt- root is swept after the DBs close.
    migrated?.$client.close();
  });

  test("the fixture database really predates the three columns", () => {
    for (const [table, column] of Object.entries(NEW_COLUMNS)) {
      const columns = legacyColumns[table]!;
      expect(columns.some((c) => c.name === column)).toBe(false);
      // And the table itself exists pre-change — the fixture inserted into it.
      expect(columns.length).toBeGreaterThan(0);
    }
  });

  test("reopening adds characters.st_original_json as nullable text", () => {
    const columns = tableColumns(migrated.$client, "characters");
    const column = columns.find((c) => c.name === "st_original_json");
    expect(column).toBeDefined();
    expect(column!.type.toLowerCase()).toBe("text");
    expect(column!.notnull).toBe(0);
  });

  test("reopening adds chat_summaries.content as nullable text", () => {
    const columns = tableColumns(migrated.$client, "chat_summaries");
    const column = columns.find((c) => c.name === "content");
    expect(column).toBeDefined();
    expect(column!.type.toLowerCase()).toBe("text");
    expect(column!.notnull).toBe(0);
  });

  test("reopening adds character_versions.content_json as nullable text", () => {
    const columns = tableColumns(migrated.$client, "character_versions");
    const column = columns.find((c) => c.name === "content_json");
    expect(column).toBeDefined();
    expect(column!.type.toLowerCase()).toBe("text");
    expect(column!.notnull).toBe(0);
  });

  test("every pre-existing row and value survives the migration", async () => {
    const character = migrated.all<{
      id: string;
      name: string;
      description: string;
      first_message: string;
      created_at: string;
      updated_at: string;
    }>(sql`SELECT id, name, description, first_message, created_at, updated_at FROM characters WHERE id = ${FIXTURE_ROWS.character.id}`);
    expect(character).toEqual([{ ...FIXTURE_ROWS.character }]);

    const chat = migrated.all<{
      id: string;
      character_id: string;
      active_branch_id: string;
      title: string;
      created_at: string;
      updated_at: string;
    }>(sql`SELECT id, character_id, active_branch_id, title, created_at, updated_at FROM chats WHERE id = ${FIXTURE_ROWS.chat.id}`);
    expect(chat).toEqual([{ ...FIXTURE_ROWS.chat }]);

    const branch = migrated.all<{
      id: string;
      chat_id: string;
      label: string;
      created_at: string;
    }>(sql`SELECT id, chat_id, label, created_at FROM chat_branches WHERE id = ${FIXTURE_ROWS.branch.id}`);
    expect(branch).toEqual([{ ...FIXTURE_ROWS.branch }]);

    const summary = migrated.all<{
      id: string;
      chat_id: string;
      branch_id: string;
      label: string;
      source: string;
      created_at: string;
      updated_at: string;
    }>(sql`SELECT id, chat_id, branch_id, label, source, created_at, updated_at FROM chat_summaries WHERE id = ${FIXTURE_ROWS.summary.id}`);
    expect(summary).toEqual([{ ...FIXTURE_ROWS.summary }]);

    const version = migrated.all<{
      id: string;
      character_id: string;
      title: string;
      is_active: number;
      created_at: string;
    }>(sql`SELECT id, character_id, title, is_active, created_at FROM character_versions WHERE id = ${FIXTURE_ROWS.version.id}`);
    expect(version).toEqual([{ ...FIXTURE_ROWS.version }]);
  });

  test("the migration writes nothing into the new columns on pre-existing rows", async () => {
    const character = migrated.all<{ st_original_json: string | null }>(
      sql`SELECT st_original_json FROM characters WHERE id = ${FIXTURE_ROWS.character.id}`,
    );
    expect(character).toEqual([{ st_original_json: null }]);

    const summary = migrated.all<{ content: string | null }>(
      sql`SELECT content FROM chat_summaries WHERE id = ${FIXTURE_ROWS.summary.id}`,
    );
    expect(summary).toEqual([{ content: null }]);

    const version = migrated.all<{ content_json: string | null }>(
      sql`SELECT content_json FROM character_versions WHERE id = ${FIXTURE_ROWS.version.id}`,
    );
    expect(version).toEqual([{ content_json: null }]);
  });

  test("exactly one journal migration adds the three columns, dropping nothing, after its predecessor", async () => {
    const journal = JSON.parse(
      await readFile(join(DRIZZLE_DIR, "meta", "_journal.json"), "utf8"),
    ) as JournalFile;

    const candidates: { entry: JournalEntry; migrationSql: string }[] = [];
    for (const entry of journal.entries) {
      const migrationSql = await readFile(join(DRIZZLE_DIR, `${entry.tag}.sql`), "utf8");
      if (migrationSql.includes("st_original_json")) {
        candidates.push({ entry, migrationSql });
      }
    }
    expect(candidates).toHaveLength(1);
    const { entry, migrationSql } = candidates[0]!;

    expect(migrationSql).toMatch(/ALTER\s+TABLE\s+`?characters`?\s+ADD\s+(?:COLUMN\s+)?`?st_original_json`?\s+text/i);
    expect(migrationSql).toMatch(/ALTER\s+TABLE\s+`?chat_summaries`?\s+ADD\s+(?:COLUMN\s+)?`?content`?\s+text/i);
    expect(migrationSql).toMatch(/ALTER\s+TABLE\s+`?character_versions`?\s+ADD\s+(?:COLUMN\s+)?`?content_json`?\s+text/i);
    // Purely additive: no table rebuild, no drop — a pre-existing row needs no
    // rewrite (the unit's constraint).
    expect(migrationSql).not.toMatch(/DROP\s+(?:TABLE|COLUMN)/i);
    expect(migrationSql).not.toMatch(/CREATE\s+TABLE/i);
    // The three additions are the file's whole content: an extra statement
    // (another ADD, an index, a data rewrite) cannot ride along unnoticed.
    expect(splitMigrationStatements(migrationSql).map((statement) => statement.trim())).toEqual([
      "ALTER TABLE `character_versions` ADD `content_json` text",
      "ALTER TABLE `characters` ADD `st_original_json` text",
      "ALTER TABLE `chat_summaries` ADD `content` text",
    ]);

    const idx = journal.entries.findIndex((candidate) => candidate.tag === entry.tag);
    expect(idx).toBeGreaterThan(0);
    // The journal's `when` stays greater than the previous entry's.
    expect(entry.when).toBeGreaterThan(journal.entries[idx - 1]!.when);
  });
});
