import { describe, test, expect } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { createDb } from "../src/db-connection.js";
import { readDbstatTableSizes, tableHasRows } from "../src/storage-usage.js";

/**
 * BR-9 (DATA_BACKUP_RESTORE_PLAN wave 6) — the `dbstat` seam the storage
 * usage report reads through the store's own connection.
 *
 * Bun's SQLite (3.53.4) exposes dbstat in DETAIL mode only: one row per
 * btree (tables AND indexes, keyed by btree name), no `tablename` column and
 * no aggregate call form — probed 2026-12-11. Index bytes are therefore
 * attributed to their table through `sqlite_master`'s (name, tbl_name) map,
 * which is exactly what the pins below exercise.
 */

describe("readDbstatTableSizes — dbstat through the store connection", () => {
  test("answers on a template-backed in-memory database with the schema tables present", async () => {
    const db = await createDb(":memory:");
    const sizes = readDbstatTableSizes(db);
    // Known schema tables answer with real page bytes.
    for (const table of ["characters", "chats", "messages", "prompt_traces", "prompt_trace_chunks"]) {
      const bytes = sizes.get(table);
      expect(bytes).toBeDefined();
      expect(bytes!).toBeGreaterThan(0);
    }
    // SQLite's own schema table is reported under its own name.
    expect(sizes.get("sqlite_schema")).toBeDefined();
    db.$client.close();
  });

  test("attributes an index's bytes to its table via sqlite_master", async () => {
    const db = await createDb(":memory:");
    db.$client.exec("CREATE TABLE vt_usage_probe (id TEXT PRIMARY KEY, payload TEXT)");
    db.$client.exec("CREATE INDEX vt_usage_probe_payload ON vt_usage_probe(payload)");
    const big = "x".repeat(4000);
    const insert = db.$client.query("INSERT INTO vt_usage_probe (id, payload) VALUES (?, ?)");
    insert.run("a", big);
    insert.run("b", big);

    const sizes = readDbstatTableSizes(db);
    // The table's total is the sum of ALL its btrees — the table's own, the
    // named index's, AND the automatic index the TEXT primary key carries —
    // each mapped to the table through sqlite_master's tbl_name. The owner
    // set is read here independently to pin exactly that mapping.
    const ownerBtrees = (
      db.$client
        .query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'vt_usage_probe'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    expect(ownerBtrees.some((name) => name.startsWith("sqlite_autoindex_"))).toBe(true);
    const placeholders = ownerBtrees.map(() => "?").join(", ");
    const btreeSum = (
      db.$client
        .query(
          `SELECT COALESCE(SUM(pgsize), 0) AS b FROM dbstat('main') WHERE name = 'vt_usage_probe' OR name IN (${placeholders})`,
        )
        .get(...ownerBtrees) as { b: number }
    ).b;
    expect(sizes.get("vt_usage_probe")).toBe(btreeSum);
    // The index alone is fat (indexed payloads exceed page size), so the pin
    // really exercises the attribution rather than passing on table bytes alone.
    expect(btreeSum).toBeGreaterThan(2 * 4000);
    // No index btree of the table appears under its own name.
    for (const name of ownerBtrees) expect(sizes.has(name)).toBe(false);
    db.$client.close();
  });

  test("answers on a WAL file-backed database", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-usage-dbstat-"));
    const db = await createDb(join(root, "vibe-tavern.db"));
    const payload = "y".repeat(10_000);
    db.$client.query("INSERT INTO characters (id, name, description, alternate_greetings_json, extensions_json, tags_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      "char_probe", "Probe", payload, "[]", "{}", "[]", "active", "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z",
    );
    const sizes = readDbstatTableSizes(db);
    const characters = sizes.get("characters")!;
    expect(characters).toBeGreaterThanOrEqual(10_000);
    // The group-level consistency pin: no bytes are lost or double-counted by
    // the sqlite_master join — the per-table totals still sum to the whole
    // file image.
    const total = (
      db.$client.query("SELECT SUM(pgsize) AS b FROM dbstat('main')").get() as { b: number }
    ).b;
    expect([...sizes.values()].reduce((sum, value) => sum + value, 0)).toBe(total);
    db.$client.close();
  });

  test("an empty database still answers (sqlite_schema only)", async () => {
    const db = await createDb(":memory:");
    db.$client.exec("CREATE TABLE vt_usage_empty (a)");
    const sizes = readDbstatTableSizes(db);
    expect(sizes.get("vt_usage_empty")).toBeDefined();
    expect([...sizes.keys()].length).toBeGreaterThan(0);
    db.$client.close();
  });

  test("grows when a table gains rows (the number is live, not cached)", async () => {
    const db = await createDb(":memory:");
    // Minimal FK parents for one trace row (prompt_traces cascades from
    // chats/branches/messages).
    db.$client.exec(
      `INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_probe', 'Probe', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
       INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat_probe', 'char_probe', 'brnch_probe', 'T', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
       INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES ('brnch_probe', 'chat_probe', 'root', '2025-01-01T00:00:00.000Z');
       INSERT INTO messages (id, chat_id, branch_id, role, author_type, position, content, state, created_at, updated_at)
         VALUES ('msg_probe', 'chat_probe', 'brnch_probe', 'user', 'user', 0, 'seed', 'active', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');`,
    );
    const before = readDbstatTableSizes(db).get("prompt_traces")!;
    // A FAT payload row: one tiny row fits the table's existing root page and
    // would allocate nothing — the growth pin needs overflow pages.
    const fat = Buffer.alloc(10_000, 0x78);
    db.$client
      .query(
        `INSERT INTO prompt_traces (id, chat_id, branch_id, message_id, model, preset_name,
        assembled_layers_json, token_accounting_json, activated_lore_entries_json,
        retrieved_memories_json, script_injections_json, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("trace_probe", "chat_probe", "brnch_probe", "msg_probe", "m", "p", fat, "{}", "[]", "[]", "[]", 1, "2025-01-01T00:00:00.000Z");
    const after = readDbstatTableSizes(db).get("prompt_traces")!;
    expect(after).toBeGreaterThan(before);
    db.$client.close();
  });
});

// ─── tableHasRows — the EMPTY-FAMILY fact dbstat alone cannot tell (FIX-V1) ──

describe("tableHasRows — the row-existence seam behind the storage report's empty-family rule", () => {
  test("a migrated but never-used table answers false; the same table answers true once a row lands", async () => {
    const db = await createDb(":memory:");
    // A fresh migrated schema: `chats` exists (dbstat even counts its empty
    // pages) but no row has ever been written.
    expect(readDbstatTableSizes(db).get("chats")).toBeGreaterThan(0);
    expect(tableHasRows(db, "chats")).toBe(false);
    db.$client.exec(
      `INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_probe', 'Probe', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
       INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat_probe', 'char_probe', 'brnch_probe', 'T', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');`,
    );
    expect(tableHasRows(db, "chats")).toBe(true);
    db.$client.close();
  });

  test("deleting the last row flips it back to false (the cleaned-out family)", async () => {
    const db = await createDb(":memory:");
    db.$client.exec(
      `INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_probe', 'Probe', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
       INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat_probe', 'char_probe', 'brnch_probe', 'T', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');`,
    );
    expect(tableHasRows(db, "chats")).toBe(true);
    db.$client.exec(`DELETE FROM chats WHERE id = 'chat_probe'`);
    expect(tableHasRows(db, "chats")).toBe(false);
    db.$client.close();
  });
});
