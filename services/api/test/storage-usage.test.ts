import { describe, test, expect, beforeAll } from "bun:test";
import { mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreContainer, readDbstatTableSizes, type StoreContainer } from "@vibe-tavern/db";
import { ROOT_ENTITIES } from "../src/domain/backup/backup-inventory.js";
import { computeStorageUsage, type StorageUsageReport } from "../src/domain/storage/storage-usage.js";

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
  test("groups the dbstat page sums through the inventory families", async () => {
    const report: StorageUsageReport = await computeStorageUsage({ db: stores.db, dbPath, dataDir });
    const expected = expectedGroups(readDbstatTableSizes(stores.db));
    expect(report.database.groups.chats).toBe(expected.chats);
    expect(report.database.groups.traces).toBe(expected.traces);
    expect(report.database.groups.other).toBe(expected.other);
    // Every known table landed in exactly one group: the three groups sum to
    // the whole dbstat image.
    const total = [...readDbstatTableSizes(stores.db).values()].reduce((sum, value) => sum + value, 0);
    expect(expected.chats + expected.traces + expected.other).toBe(total);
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
