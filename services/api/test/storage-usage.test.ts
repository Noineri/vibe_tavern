import { describe, test, expect, beforeAll } from "bun:test";
import { mkdir, mkdtemp, readdir as fsReaddir, stat, stat as fsStat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, openedDatabases, readDbstatTableSizes, tableHasRows, type AppDb, type StoreContainer } from "@vibe-tavern/db";
import { ROOT_ENTITIES } from "../src/domain/backup/backup-inventory.js";
import { computeStorageUsage, type ReadDataDirEntries, type StatPathBytes, type StorageUsageReport } from "../src/domain/storage/storage-usage.js";
import { DomainError, isDomainError } from "../src/shared/errors.js";

/**
 * BR-9 (DATA_BACKUP_RESTORE_PLAN wave 6) — the storage usage report's domain
 * layer: the dbstat page sums grouped chats/traces/other through the ONE
 * inventory classification (ROOT_ENTITIES' chats and prompt_traces rules),
 * and the data-dir walk that counts `backups/` like every other folder (the
 * plan's explicit rule — since the storage change it is the largest folder
 * of an install that went through it) while listing the re-downloadable
 * model caches separately from the bars.
 */

// ─── The inventory families, derived independently for the expectations ──────

function familyTables(rootName: string): string[] {
  const rule = ROOT_ENTITIES.find((rule) => rule.root === rootName);
  if (!rule) throw new Error(`fixture: no ROOT_ENTITIES rule for ${rootName}`);
  return [rule.root, ...rule.owns];
}

const CHATS_FAMILY = familyTables("chats");
const TRACES_FAMILY = familyTables("prompt_traces");

function expectedGroups(sizes: Map<string, number>): { chats: number; traces: number; other: number } {
  let chats = 0;
  let traces = 0;
  let other = 0;
  for (const [table, bytes] of sizes) {
    if (CHATS_FAMILY.includes(table)) chats += bytes;
    else if (TRACES_FAMILY.includes(table)) traces += bytes;
    else other += bytes;
  }
  return { chats, traces, other };
}

/**
 * The report's EMPTY-FAMILY rule (FIX-V2): an empty family reports 0 in ITS
 * group — no rows is no content — while its tables and indexes still occupy
 * their pages, which are attributed to `other`, the explicit bucket for what
 * no content family owns. The three groups then cover the whole dbstat image
 * again. Derived here independently so the expectation follows the rule, not
 * the implementation.
 */
function expectedGroupsWithEmptyFamilies(sizes: Map<string, number>, db: AppDb): { chats: number; traces: number; other: number } {
  const raw = expectedGroups(sizes);
  const chatsEmpty = !tableHasRows(db, "chats");
  const tracesEmpty = !tableHasRows(db, "prompt_traces");
  return {
    chats: chatsEmpty ? 0 : raw.chats,
    traces: tracesEmpty ? 0 : raw.traces,
    other: raw.other + (chatsEmpty ? raw.chats : 0) + (tracesEmpty ? raw.traces : 0),
  };
}

/** The three groups' total, for the coverage pin. */
function groupsTotal(groups: { chats: number; traces: number; other: number }): number {
  return groups.chats + groups.traces + groups.other;
}

// ─── Fixtures ───────────────────────────────────────────────────────────────

let dataRoot = "";
let dataDir = "";
let stores: StoreContainer;
let dbPath: string;

beforeAll(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "vt-storage-usage-"));
  dataDir = join(dataRoot, "data");
  await mkdir(dataDir, { recursive: true });
  // FILE-backed DB at the resolved default path, so fileSizeBytes can be
  // pinned against the real stat.
  dbPath = join(dataDir, "vibe-tavern.db");
  stores = await createStoreContainer(dbPath, dataDir);
  // The data dir the report walks: content folders, the largest-expectation
  // backups/ folder, the two re-downloadable caches, logs. The live DB trio
  // is the container's own file + WAL sidecars — never touched by the
  // fixture (overwriting a live WAL corrupts the database state).
  await mkdir(join(dataDir, "backups"), { recursive: true });
  await writeFile(join(dataDir, "backups", "auto-1.vtbackup"), "b".repeat(300));
  await mkdir(join(dataDir, "characters", "char_1"), { recursive: true });
  await writeFile(join(dataDir, "characters", "char_1", "avatar.png"), "c".repeat(500));
  await mkdir(join(dataDir, "kokoro-model-cache"), { recursive: true });
  await writeFile(join(dataDir, "kokoro-model-cache", "model.bin"), "k".repeat(700));
  await mkdir(join(dataDir, "whisper-model-cache"), { recursive: true });
  await writeFile(join(dataDir, "whisper-model-cache", "model.bin"), "w".repeat(900));
  await mkdir(join(dataDir, "logs"), { recursive: true });
  await writeFile(join(dataDir, "logs", "server.log"), "l".repeat(200));
});

// ─── Tests ─────────────────────────────────────────────────────────────────

describe("computeStorageUsage — database groups", () => {
  test("groups the dbstat page sums through the inventory families; an empty family reports 0 and its pages ride other", async () => {
    const report: StorageUsageReport = await computeStorageUsage({ db: stores.db, dbPath, dataDir });
    const sizes = readDbstatTableSizes(stores.db);
    const raw = expectedGroups(sizes);
    // The groups follow the empty-family rule, not the raw dbstat sums.
    const expected = expectedGroupsWithEmptyFamilies(sizes, stores.db);
    expect(report.database.groups.chats).toBe(expected.chats);
    expect(report.database.groups.traces).toBe(expected.traces);
    expect(report.database.groups.other).toBe(expected.other);
    // The fixture container holds no chats and no traces: both groups MUST be
    // 0 here even though dbstat counts their empty tables' pages as content —
    // the live defect read 268 KB of "chats" on an install with no chats.
    expect(tableHasRows(stores.db, "chats")).toBe(false);
    expect(tableHasRows(stores.db, "prompt_traces")).toBe(false);
    expect(report.database.groups.chats).toBe(0);
    expect(report.database.groups.traces).toBe(0);
    expect(raw.chats).toBeGreaterThan(0);
    expect(raw.traces).toBeGreaterThan(0);
    // FIX-V2: the empty families' pages are attributed to `other` — the one
    // explicit bucket for what no content family owns — so no byte vanishes.
    expect(expected.other).toBe(raw.other + raw.chats + raw.traces);
    // Every known table landed in exactly one group: the three groups sum to
    // the whole dbstat image — the original coverage pin, restored (FIX-V2).
    const total = [...sizes.values()].reduce((sum, value) => sum + value, 0);
    expect(groupsTotal(expected)).toBe(total);
    // The chat family (root + owned) is non-trivial and counted as chats —
    // a mapping regression to "other" would zero this.
    expect(CHATS_FAMILY.length).toBeGreaterThan(5);
    expect(TRACES_FAMILY).toEqual(["prompt_traces", "prompt_trace_chunks", "prompt_trace_chunk_refs"]);
  });

  test("a chat-family write lands in the chats group, not other", async () => {
    const before = (await computeStorageUsage({ db: stores.db, dbPath, dataDir })).database.groups.chats;
    // A FAT message body: small rows fit the migrated tables' existing pages
    // and would allocate nothing — the growth pin needs overflow pages.
    const fatBody = "m".repeat(10_000);
    stores.db.$client.exec(
      `INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_usage_probe', 'Probe', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
       INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat_usage_probe', 'char_usage_probe', 'brnch_usage_probe', 'T', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
       INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES ('brnch_usage_probe', 'chat_usage_probe', 'root', '2025-01-01T00:00:00.000Z');`,
    );
    stores.db.$client
      .query(
        `INSERT INTO messages (id, chat_id, branch_id, role, author_type, position, content, state, created_at, updated_at)
         VALUES (?, ?, ?, 'user', 'user', 0, ?, 'active', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')`,
      )
      .run("msg_usage_probe", "chat_usage_probe", "brnch_usage_probe", fatBody);
    const after = (await computeStorageUsage({ db: stores.db, dbPath, dataDir })).database.groups.chats;
    expect(after).toBeGreaterThan(before);
  });

  test("fileSizeBytes is the real database trio's on-disk total", async () => {
    const report = await computeStorageUsage({ db: stores.db, dbPath, dataDir });
    // The trio total — WAL mode parks committed writes in the sidecar, so
    // the main file alone can read near-empty.
    let expected = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      expected += await stat(dbPath + suffix).then((s) => s.size, () => 0);
    }
    expect(report.database.fileSizeBytes).toBe(expected);
    expect(report.database.fileSizeBytes).toBeGreaterThan(0);
  });

  // FIX-V1 (finding 3, live defect): after the trace cleanup removed the last
  // trace, the traces group still read 32 KB while the cleanup preview
  // reported 0 freeable bytes — dbstat keeps counting the emptied tables'
  // pages. After: no rows in the family's root table → the group is 0.
  test("a family whose last rows were deleted reports 0 while its tables still occupy pages", async () => {
    // Seed one chat family and one trace row (the parents the trace cascades
    // from), confirm the group carries the trace's pages, then remove the
    // whole family the way a cleanup does and pin the zero.
    stores.db.$client.exec(
      `INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_zero_probe', 'Probe', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
       INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat_zero_probe', 'char_zero_probe', 'brnch_zero_probe', 'T', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');
       INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES ('brnch_zero_probe', 'chat_zero_probe', 'root', '2025-01-01T00:00:00.000Z');
       INSERT INTO messages (id, chat_id, branch_id, role, author_type, position, content, state, created_at, updated_at)
         VALUES ('msg_zero_probe', 'chat_zero_probe', 'brnch_zero_probe', 'user', 'user', 0, 'seed', 'active', '2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z');`,
    );
    const fat = Buffer.alloc(10_000, 0x78);
    stores.db.$client
      .query(
        `INSERT INTO prompt_traces (id, chat_id, branch_id, message_id, model, preset_name,
        assembled_layers_json, token_accounting_json, activated_lore_entries_json,
        retrieved_memories_json, script_injections_json, latency_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("trace_zero_probe", "chat_zero_probe", "brnch_zero_probe", "msg_zero_probe", "m", "p", fat, "{}", "[]", "[]", "[]", 1, "2025-01-01T00:00:00.000Z");
    const withRows = await computeStorageUsage({ db: stores.db, dbPath, dataDir });
    expect(withRows.database.groups.traces).toBeGreaterThan(0);

    stores.db.$client.exec(
      `DELETE FROM prompt_traces WHERE id = 'trace_zero_probe';
       DELETE FROM messages WHERE id = 'msg_zero_probe';
       DELETE FROM chat_branches WHERE id = 'brnch_zero_probe';
       DELETE FROM chats WHERE id = 'chat_zero_probe';
       DELETE FROM characters WHERE id = 'char_zero_probe';`,
    );
    const emptied = await computeStorageUsage({ db: stores.db, dbPath, dataDir });
    expect(tableHasRows(stores.db, "prompt_traces")).toBe(false);
    expect(readDbstatTableSizes(stores.db).get("prompt_traces")).toBeGreaterThan(0);
    expect(emptied.database.groups.traces).toBe(0);
    // FIX-V2: the emptied family's pages ride `other` — the three groups still
    // cover the whole dbstat image, nothing disappears between the bars.
    const emptiedSizes = readDbstatTableSizes(stores.db);
    const total = [...emptiedSizes.values()].reduce((sum, value) => sum + value, 0);
    expect(groupsTotal(emptied.database.groups)).toBe(total);
    expect(groupsTotal(expectedGroupsWithEmptyFamilies(emptiedSizes, stores.db))).toBe(total);
  });
});

describe("computeStorageUsage — data-dir folders and caches", () => {
  test("counts backups/ like every other folder; lists caches separately with reasons", async () => {
    const report = await computeStorageUsage({ db: stores.db, dbPath, dataDir });

    const byName = new Map(report.dataDir.folders.map((folder) => [folder.name, folder.sizeBytes]));
    // THE plan pin: backups/ is counted like every other folder.
    expect(byName.get("backups")).toBe(300);
    expect(byName.get("characters")).toBe(500);
    // logs/ is install-local but not a cache — a folder bar.
    expect(byName.get("logs")).toBe(200);
    // The caches are NOT in the bars (no double-counted bytes)...
    expect(byName.has("kokoro-model-cache")).toBe(false);
    expect(byName.has("whisper-model-cache")).toBe(false);
    // ...they are the separate list, carrying the ONE inventory list's reason.
    const caches = report.dataDir.excludedCaches;
    expect(caches.map((cache) => cache.name).sort()).toEqual(["kokoro-model-cache", "whisper-model-cache"]);
    const kokoro = caches.find((cache) => cache.name === "kokoro-model-cache")!;
    expect(kokoro.sizeBytes).toBe(700);
    expect(kokoro.reason).toContain("re-downloadable");

    // Nested content sums recursively (characters/char_1/avatar.png).
    expect(byName.get("characters")).toBe(500);
  });

  test("the live DB and its sidecars never enter the folder bars or the cache list", async () => {
    // The walk counts directories only, so the live database file and its
    // WAL sidecars (real files, with real bytes once the container wrote
    // the template) never appear as bars — the database section owns them.
    const report = await computeStorageUsage({ db: stores.db, dbPath, dataDir });
    const names = [...report.dataDir.folders.map((folder) => folder.name), ...report.dataDir.excludedCaches.map((cache) => cache.name)];
    expect(names).not.toContain("vibe-tavern.db");
    expect(names).not.toContain("vibe-tavern.db-wal");
    expect(names).not.toContain("vibe-tavern.db-shm");
    // The walk really produced the fixture's bars: 3 folder entries
    // (backups, characters, logs) + 2 caches — not an empty walk.
    expect(report.dataDir.folders.length).toBe(3);
    expect(report.dataDir.excludedCaches.length).toBe(2);
  });

  test("folder listings are deterministically sorted", async () => {
    const report = await computeStorageUsage({ db: stores.db, dbPath, dataDir });
    const names = report.dataDir.folders.map((folder) => folder.name);
    expect(names).toEqual([...names].sort());
    const cacheNames = report.dataDir.excludedCaches.map((cache) => cache.name);
    expect(cacheNames).toEqual([...cacheNames].sort());
  });
});

// ─── The partial report (OF-3, owner decision 2026-12-13) ────────────────────
//
// One folder of the data dir that cannot be read, or that vanishes while the
// walk holds its listing, no longer loses the whole report: it is named in
// `unreadableFolders`, its unknown bytes enter no bar, and everything else —
// the rest of the walk AND the database section — answers. Only the database
// that cannot be measured is a refusal (the report has no answer without its
// core section), and it is a NAMED one, never an unnamed 500.

/** A readdir double that fails exactly the named path with the named system
 *  code and delegates every other path to the real probe — the fault seam a
 *  denied or vanishing folder needs, without touching a real volume's
 *  permissions (which Windows cannot grant a test deterministically). */
function readdirFaultingAt(faultPath: string, code: string): ReadDataDirEntries {
  return async (path) => {
    if (path === faultPath) {
      const error = new Error(`${code}: faulted scandir '${path}'`) as NodeJS.ErrnoException;
      error.code = code;
      throw error;
    }
    return fsReaddir(path, { withFileTypes: true });
  };
}

/** A stat double failing exactly the named path with the named system code. */
function statFaultingAt(faultPath: string, code: string): StatPathBytes {
  return async (path) => {
    if (path === faultPath) {
      const error = new Error(`${code}: faulted stat '${path}'`) as NodeJS.ErrnoException;
      error.code = code;
      throw error;
    }
    return fsStat(path);
  };
}

describe("computeStorageUsage — the partial report (OF-3)", () => {
  test("a top-level folder that cannot be read is named; the rest of the walk and the database section answer", async () => {
    // The same report without the fault pins what "intact" means.
    const complete = await computeStorageUsage({ db: stores.db, dbPath, dataDir });
    const report = await computeStorageUsage({
      db: stores.db,
      dbPath,
      dataDir,
      readdir: readdirFaultingAt(join(dataDir, "characters"), "EACCES"),
    });
    expect(report.dataDir.unreadableFolders).toEqual(["characters"]);
    // Its unknown bytes enter no bar...
    const byName = new Map(report.dataDir.folders.map((folder) => [folder.name, folder.sizeBytes]));
    expect(byName.has("characters")).toBe(false);
    // ...the rest of the walk continues...
    expect(byName.get("backups")).toBe(300);
    expect(byName.get("logs")).toBe(200);
    expect(report.dataDir.excludedCaches.map((cache) => cache.name)).toEqual(["kokoro-model-cache", "whisper-model-cache"]);
    // ...and the database section stays exactly what a complete walk reads.
    expect(report.database.groups).toEqual(complete.database.groups);
    expect(report.database.fileSizeBytes).toBe(complete.database.fileSizeBytes);
  });

  test("a folder that vanishes mid-walk is named, never a lost report", async () => {
    // The vanish sits INSIDE the tree the walk is already descending —
    // characters/ is readable, char_1/ is gone by the time the walk reaches
    // it — exactly what a real deletion during the walk produces.
    const report = await computeStorageUsage({
      db: stores.db,
      dbPath,
      dataDir,
      readdir: readdirFaultingAt(join(dataDir, "characters", "char_1"), "ENOENT"),
    });
    expect(report.dataDir.unreadableFolders).toEqual(["characters"]);
    expect(report.dataDir.folders.map((folder) => folder.name)).toEqual(["backups", "logs"]);
    expect(report.database.fileSizeBytes).toBeGreaterThan(0);
  });

  test("a vanished FILE still contributes 0 and names nothing — the snapshot rule stays", async () => {
    const report = await computeStorageUsage({
      db: stores.db,
      dbPath,
      dataDir,
      stat: statFaultingAt(join(dataDir, "logs", "server.log"), "ENOENT"),
    });
    expect(report.dataDir.unreadableFolders).toEqual([]);
    const byName = new Map(report.dataDir.folders.map((folder) => [folder.name, folder.sizeBytes]));
    expect(byName.get("logs")).toBe(0);
  });

  test("an unreadable CACHE folder is named unreadable, never listed with false bytes", async () => {
    const report = await computeStorageUsage({
      db: stores.db,
      dbPath,
      dataDir,
      readdir: readdirFaultingAt(join(dataDir, "kokoro-model-cache"), "EACCES"),
    });
    expect(report.dataDir.unreadableFolders).toEqual(["kokoro-model-cache"]);
    expect(report.dataDir.excludedCaches.map((cache) => cache.name)).toEqual(["whisper-model-cache"]);
    expect(report.dataDir.folders.map((folder) => folder.name)).toEqual(["backups", "characters", "logs"]);
  });

  test("a database that cannot be measured is a named Storage refusal, never an unnamed throw", async () => {
    const probeDir = await mkdtemp(join(tmpdir(), "vt-storage-usage-db-"));
    const probe = await createStoreContainer(join(probeDir, "probe.db"), probeDir);
    // Close ONLY the probe's raw handle (and deregister it — the suite's
    // sweep must never meet a closed handle): a closed store cannot answer
    // tableHasRows or dbstat, which is exactly "the database cannot be
    // measured".
    probe.db.$client.close();
    openedDatabases.delete(probe.db.$client);
    let caught: unknown = null;
    try {
      await computeStorageUsage({ db: probe.db, dbPath: join(probeDir, "probe.db"), dataDir });
    } catch (error) {
      caught = error;
    }
    if (!isDomainError(caught)) throw new Error(`expected a named DomainError, got ${String(caught)}`);
    expect(caught.kind).toBe("Storage");
    expect(caught.details?.["reason"]).toBe("storage_failure");
    expect(typeof caught.details?.["cause"]).toBe("string");
  });
});
