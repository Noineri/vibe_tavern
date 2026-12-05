import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";

import { createDb, type AppDb } from "../src/db-connection.js";
import { characters as charactersTable } from "../src/db-schema.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { CharacterStore, type Character } from "../src/stores/character-store.js";
import { CharacterFolder } from "../src/stores/character-folder.js";
import { CharacterDirectoryRegistry } from "../src/stores/character-directory-registry.js";
import { VersionStore } from "../src/stores/version-store.js";
import { ChatStore } from "../src/stores/chat-store.js";
import { ChatSummaryStore } from "../src/stores/chat-summary-store.js";
import { mapCharacterRow, toVtfContent, VTF_CONTENT_OVERRIDE_FIELDS } from "../src/stores/character-projection.js";
import type { VtfCharacterContent } from "../src/vtf/index.js";
import { serializeCharacterFolder } from "../src/vtf/index.js";
import {
  isStorageReconcileApplied,
  reconcileStorageIntoDb,
  type StorageReconcileStats,
} from "../src/storage-reconcile.js";

// SU-3/A: the one-shot storage reconcile pass. Fixtures are built through the
// real stores on vt- mkdtemp roots (the storage-divergence-audit test's
// pattern); the pass runs against a raw reopened handle on a delete-mode
// at-rest DB so the byte-identity proof is strict.

const CHARS = STORAGE_FOLDERS.characters;

const FIXED_NOW = "2026-06-15T00:00:00.000Z";
let counter = 0;
const idGen = { next: (prefix: string) => `${prefix}_surec_${++counter}` };
const fixedClock = { now: () => FIXED_NOW };

interface CharacterRowDump {
  id: string;
  name: string;
  description: string | null;
  first_message: string | null;
  st_original_json: string | null;
  status: string;
  updated_at: string;
  content_hash: string | null;
  has_file_on_disk: number;
}

interface VersionRowDump {
  id: string;
  character_id: string;
  title: string;
  is_active: number;
  content_json: string | null;
}

interface SummaryRowDump {
  id: string;
  content: string | null;
}

interface MainFixture {
  root: string;
  stats: StorageReconcileStats;
  preTree: Map<string, string>;
  postTree: Map<string, string>;
  /** character id → on-disk directory name (captured before any deletion). */
  dirs: Record<string, string>;
  ids: {
    eq: string;
    diff: string;
    noFolder: string;
    malformed: string;
    degenerate: string;
    orig: string;
    badOrig: string;
    versions: string;
  };
  versionIds: { base: string; second: string; third: string; fourth: string; fifth: string; sixth: string };
  summaries: { present: string; tampered: string; missing: string; unreadable: string };
  stOriginal: Record<string, unknown>;
  rows: {
    characters: CharacterRowDump[];
    versions: VersionRowDump[];
    summaries: SummaryRowDump[];
    markers: string[];
  };
}

/** Rewrite a character folder with the app's own canonical writer (fixture tampering). */
async function rewriteFolderContent(
  folder: CharacterFolder,
  dirName: string,
  storageId: string,
  base: Character,
  overrides: Partial<VtfCharacterContent>,
): Promise<void> {
  await folder.writeVtfFolder(dirName, { ...toVtfContent(base), ...overrides }, storageId);
}

/** Seed a row-only character (no folder ever exists — the raw-SQL pattern the store tests use). */
function seedCharacterRow(db: AppDb, id: string, name: string, description: string): void {
  db.insert(charactersTable).values({
    id,
    name,
    description,
    firstMessage: "hi",
    alternateGreetingsJson: "[]",
    extensionsJson: "{}",
    tagsJson: "[]",
    status: "active",
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
  }).run();
}

// fork #2 of scripts/storage-divergence-audit.ts removeDirWithRetry — the same
// bounded retry for the transient Windows sharing-violation class (handles are
// released late; a bare rm can silently no-op under Bun's force semantics).
async function removeOrThrow(path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (attempt >= 7 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(code)) throw error;
      await new Promise((resolveSleep) => setTimeout(resolveSleep, 150));
    }
  }
}

// fork #1 of storage-divergence-audit.test.ts hashTree — the same walk, reused
// here for the writes-nothing byte-identity proof (a fork lives in its own file).
async function hashTree(root: string, prefix = ""): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(root, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of await hashTree(abs, rel)) hashes.set(k, v);
    } else {
      const bytes = new Uint8Array(await Bun.file(abs).arrayBuffer());
      hashes.set(rel, new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
    }
  }
  return hashes;
}

async function buildMainFixture(): Promise<MainFixture> {
  const root = await mkdtemp(join(tmpdir(), "vt-su3rec-"));
  const dbPath = join(root, "vibe-tavern.db");
  const db = await createDb(dbPath);
  const content = new ContentStore({ fileStore: createFileStore(root) });
  const folder = new CharacterFolder(content);
  const registry = new CharacterDirectoryRegistry(content);
  await registry.init();
  const characters = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });
  const versions = new VersionStore(db, { clock: fixedClock, idGenerator: idGen, folder, registry });
  const chats = new ChatStore(db, { clock: fixedClock, idGenerator: idGen });
  const summaries = new ChatSummaryStore(db, { clock: fixedClock, idGenerator: idGen });

  const dirOf = async (id: string): Promise<string> => (await registry.resolve(id)) as string;

  // SU-4/C: the store no longer writes the folder at create — seed the
  // on-disk copies the pass reconciles, matching each row it was written from.
  const eqChar = await characters.create({ name: "Eq Char", description: "steady", firstMessage: "hello" });
  await rewriteFolderContent(folder, await dirOf(eqChar.id), eqChar.id, eqChar, {});

  const diffChar = await characters.create({ name: "Diff Char", description: "store text", firstMessage: "hi" });
  await rewriteFolderContent(folder, await dirOf(diffChar.id), diffChar.id, diffChar, { description: "folder text" });

  // Row-only character: the row exists, no folder ever did (seeded raw — a
  // store create writes a folder, and a post-create directory delete races
  // late Windows file handles; see removeOrThrow).
  const noFolderId = "char_surec_rowonly";
  seedCharacterRow(db, noFolderId, "Missing Char", "gone");

  // Malformed + degenerate: id-named folders (the audit fixture's shape) whose
  // profile.md cannot yield a usable parse — a present leaf the reader fails
  // on / parses empty, while the registry's legacy-by-name mapping still
  // resolves the folder.
  const malformedId = "char_surec_malformed";
  seedCharacterRow(db, malformedId, "Malformed Char", "junk");
  await mkdir(join(root, CHARS, malformedId, "profile.md"), { recursive: true });

  const degenerateId = "char_surec_degenerate";
  seedCharacterRow(db, degenerateId, "Degenerate Char", "overrides");
  await mkdir(join(root, CHARS, degenerateId), { recursive: true });
  await Bun.write(join(root, CHARS, degenerateId, "profile.md"), "this file is not a VTF profile\n");

  const origChar = await characters.create({ name: "Original Keeper", description: "orig", firstMessage: "hey" });
  await rewriteFolderContent(folder, await dirOf(origChar.id), origChar.id, origChar, {});
  const stOriginal: Record<string, unknown> = {
    spec: "chara_card_v3",
    spec_version: "3.0",
    name: "Original Keeper",
    data: { creator_notes: "an unknown ST field" },
  };
  await content.writeEntity(CHARS, `${await dirOf(origChar.id)}/original`, stOriginal);

  const badOrigChar = await characters.create({ name: "Bad Original", description: "badorig", firstMessage: "hey" });
  await rewriteFolderContent(folder, await dirOf(badOrigChar.id), badOrigChar.id, badOrigChar, {});
  await Bun.write(join(root, CHARS, await dirOf(badOrigChar.id), "original.json"), "{not json");

  // Versioned character: every inactive version folder carries its own
  // distinct text; base/second are broken afterwards.
  const versionsChar = await characters.create({ name: "Versioned", description: "v0", firstMessage: "hey" });
  const versionsDir = await dirOf(versionsChar.id);
  const vBase = await versions.ensureBaseVersion(versionsChar.id);
  const vSecond = await versions.createVersion(versionsChar.id, "Second");
  const vThird = await versions.createVersion(versionsChar.id, "Third");
  const vFourth = await versions.createVersion(versionsChar.id, "Fourth");
  const vFifth = await versions.createVersion(versionsChar.id, "Fifth");
  const vSixth = await versions.createVersion(versionsChar.id, "Sixth"); // active
  // SU-4v: createVersion writes content_json (the DB-only document) and no
  // longer writes version folders. This fixture's boundary is a PRE-reconcile
  // install — every version's text only in its folder, content_json NULL —
  // so null the documents back out and seed each snapshot folder directly
  // with the distinct text the folder-era snapshots carried (the root edited
  // between forks: base=v1, second=v2, third=v3, fourth=v4, fifth=v5).
  db.run(sql`UPDATE character_versions SET content_json = NULL`);
  const seedVersionFolder = async (versionId: string, description: string): Promise<void> => {
    const entries = serializeCharacterFolder({ ...toVtfContent(versionsChar), description }, versionsChar.id);
    for (const entry of entries) {
      await content.writeEntityTextFile(CHARS, versionsDir, `versions/${versionId}/${entry.path}`, entry.content);
    }
  };
  await seedVersionFolder(vBase.id, "root v1");
  await seedVersionFolder(vSecond.id, "root v2");
  await seedVersionFolder(vThird.id, "root v3");
  await seedVersionFolder(vFourth.id, "root v4");
  await seedVersionFolder(vFifth.id, "root v5");
  // The root the folder-era flow left behind: the active (Sixth) content —
  // the reconciled CURRENT text the active version's document comes from.
  await rewriteFolderContent(folder, versionsDir, versionsChar.id, versionsChar, { description: "root v5" });
  await rm(join(root, CHARS, versionsDir, "versions", vBase.id), { recursive: true });
  const secondDir = join(root, CHARS, versionsDir, "versions", vSecond.id);
  await rm(join(secondDir, "profile.md"));
  await rm(join(secondDir, "instructions.json"));
  await rm(join(secondDir, "extensions.json"));
  await rm(join(secondDir, "greetings"), { recursive: true });

  const chat = await chats.createChat({ characterId: versionsChar.id, title: "T", promptPresetId: null });
  const branchId = chat.activeBranchId;
  // SU-6/A: summaries.create no longer writes the .md — seed each file the
  // pass reconciles directly, the exact on-disk/row shape the dual-write
  // era's create produced (hash-stamped row, content NULL — nulled below).
  const sPresent = await summaries.create({ chatId: chat.id, branchId, content: "alpha body", summarizedFrom: 1, summarizedTo: 10 });
  await Bun.write(join(root, STORAGE_FOLDERS.summaries, `${sPresent.id}.md`), "alpha body\n");
  const sTampered = await summaries.create({ chatId: chat.id, branchId, content: "original text", summarizedFrom: 11, summarizedTo: 20 });
  await Bun.write(join(root, STORAGE_FOLDERS.summaries, `${sTampered.id}.md`), "tampered text");
  const sMissing = await summaries.create({ chatId: chat.id, branchId, content: "deleted after this", summarizedFrom: 21, summarizedTo: 30 });
  await rm(join(root, STORAGE_FOLDERS.summaries, `${sMissing.id}.md`), { force: true });
  const sUnreadable = await summaries.create({ chatId: chat.id, branchId, content: "unreadable after this", summarizedFrom: 31, summarizedTo: 40 });
  await rm(join(root, STORAGE_FOLDERS.summaries, `${sUnreadable.id}.md`), { force: true });
  await mkdir(join(root, STORAGE_FOLDERS.summaries, `${sUnreadable.id}.md`));
  // SU-6/A: summaries.create now writes chat_summaries.content — null it back
  // out to restore the pre-reconcile boundary the pass tests (the dual-write
  // era's row shape: content-hash stamped, content NULL), the same way the
  // version fixture above nulls content_json.
  db.run(sql`UPDATE chat_summaries SET content = NULL`);

  // At-rest delete-mode DB (the audit test's strict-hash pattern), then run the
  // pass through a raw reopened handle — the shape runBootDataPasses hands it.
  db.$client.exec("PRAGMA journal_mode = DELETE");
  db.$client.close();

  const preTree = await hashTree(root);
  const passDb = new Database(dbPath);
  passDb.exec("PRAGMA busy_timeout = 5000");
  passDb.exec("PRAGMA foreign_keys = ON");
  let stats: StorageReconcileStats;
  try {
    const run = await reconcileStorageIntoDb({ sqlite: passDb, dataDir: root });
    if (run === null) throw new Error("the reconcile pass refused to run on a fresh fixture");
    stats = run;
  } finally {
    passDb.close();
  }
  const postTree = await hashTree(root);

  const dumpDb = new Database(dbPath);
  const rows = {
    characters: dumpDb.prepare("SELECT * FROM characters ORDER BY id").all() as CharacterRowDump[],
    versions: dumpDb.prepare("SELECT * FROM character_versions ORDER BY character_id, id").all() as VersionRowDump[],
    summaries: dumpDb.prepare("SELECT * FROM chat_summaries ORDER BY id").all() as SummaryRowDump[],
    markers: (dumpDb.prepare("SELECT name FROM app_data_migrations").all() as Array<{ name: string }>).map((r) => r.name),
  };
  dumpDb.close();

  return {
    root,
    stats,
    preTree,
    postTree,
    dirs: {
      [eqChar.id]: await dirOf(eqChar.id),
      [diffChar.id]: await dirOf(diffChar.id),
      [origChar.id]: await dirOf(origChar.id),
      [badOrigChar.id]: await dirOf(badOrigChar.id),
      [versionsChar.id]: versionsDir,
    },
    ids: {
      eq: eqChar.id,
      diff: diffChar.id,
      noFolder: noFolderId,
      malformed: malformedId,
      degenerate: degenerateId,
      orig: origChar.id,
      badOrig: badOrigChar.id,
      versions: versionsChar.id,
    },
    versionIds: { base: vBase.id, second: vSecond.id, third: vThird.id, fourth: vFourth.id, fifth: vFifth.id, sixth: vSixth.id },
    summaries: { present: sPresent.id, tampered: sTampered.id, missing: sMissing.id, unreadable: sUnreadable.id },
    stOriginal,
    rows,
  };
}

function rowOf<T extends { id: string }>(list: T[], id: string): T {
  const row = list.find((r) => r.id === id);
  if (!row) throw new Error(`fixture row '${id}' not found`);
  return row;
}

describe("storage reconcile pass (SU-3)", () => {
  let fixture: MainFixture;

  beforeAll(async () => {
    fixture = await buildMainFixture();
  }, 90_000);

  test("reconciles characters: a parsing folder wins; the row stands when it does not", () => {
    const { stats, rows, ids } = fixture;
    expect(stats.characters.total).toBe(8);
    expect(stats.characters.written).toBe(2); // diffChar + versionsChar (root edited behind the store's back)
    expect(stats.characters.unchanged).toBe(3); // eqChar, origChar, badOrigChar
    expect(stats.characters.noFolder).toBe(1); // noFolderChar — the row stays
    const diff = rowOf(rows.characters, ids.diff);
    expect(diff.description).toBe("folder text");
    expect(diff.first_message).toBe("hi");
    // Exactly the seventeen content fields — no metadata, media or status writes.
    expect(diff.updated_at).toBe(FIXED_NOW);
    expect(diff.status).toBe("active");
    // SU-4/C: nothing stamps the folder-tracking columns anymore (the pass
    // never did; the store stopped at the write stop). The columns themselves
    // stay until SU-7.
    expect(diff.content_hash).toBeNull();
    expect(diff.has_file_on_disk).toBe(0);
    expect(rowOf(rows.characters, ids.eq).description).toBe("steady");
    expect(rowOf(rows.characters, ids.noFolder).description).toBe("gone");
    expect(rowOf(rows.characters, ids.malformed).description).toBe("junk");
    expect(rowOf(rows.characters, ids.degenerate).description).toBe("overrides");
    expect(rows.markers).toContain("storage_reconcile_v1");
  });

  test("moves original.json into st_original_json; an unparseable one is reported and never written", () => {
    const { stats, rows, ids, dirs, stOriginal } = fixture;
    expect(stats.stOriginals.written).toBe(1);
    expect(stats.stOriginals.absent).toBe(6);
    expect(JSON.parse(rowOf(rows.characters, ids.orig).st_original_json as string)).toEqual(stOriginal);
    expect(rowOf(rows.characters, ids.badOrig).st_original_json).toBeNull();
    expect(rowOf(rows.characters, ids.eq).st_original_json).toBeNull();
    // The bad original is its own item: the character's folder content still reconciled.
    expect(rowOf(rows.characters, ids.badOrig).description).toBe("badorig");
    expect(stats.unresolved).toContainEqual({ path: `characters/${dirs[ids.badOrig]}/original.json`, reason: "malformed" });
  });

  test("imports each named version's own document set and never substitutes the active text for a missing one", () => {
    const { stats, rows, ids, dirs, versionIds } = fixture;
    expect(stats.versions.total).toBe(6);
    expect(stats.versions.activeWritten).toBe(1);
    expect(stats.versions.inactiveWritten).toBe(3);
    expect(stats.versions.skipped).toBe(0);
    expect(stats.versions.degenerateWritten).toEqual([]);

    const docOf = (id: string): Record<string, unknown> =>
      JSON.parse(rowOf(rows.versions, id).content_json as string) as Record<string, unknown>;

    // Readable-and-differing: each import is that version's OWN folder text.
    expect(docOf(versionIds.third).description).toBe("root v3");
    expect(docOf(versionIds.fourth).description).toBe("root v4");
    // Readable-and-equal: fifth's folder text equals the reconciled current text.
    expect(docOf(versionIds.fifth).description).toBe("root v5");
    // The active version comes from the reconciled CURRENT content (the edited root).
    expect(rowOf(rows.versions, versionIds.sixth).is_active).toBe(1);
    expect(docOf(versionIds.sixth).description).toBe("root v5");
    expect(rowOf(rows.characters, ids.versions).description).toBe("root v5");
    // Missing + unreadable inactive versions: the columns stay null — never the
    // active text — and both paths are reported.
    expect(rowOf(rows.versions, versionIds.base).is_active).toBe(0);
    expect(rowOf(rows.versions, versionIds.base).content_json).toBeNull();
    expect(rowOf(rows.versions, versionIds.second).content_json).toBeNull();
    expect(stats.unresolved).toContainEqual({ path: `characters/${dirs[ids.versions]}/versions/${versionIds.base}`, reason: "missing" });
    expect(stats.unresolved).toContainEqual({ path: `characters/${dirs[ids.versions]}/versions/${versionIds.second}`, reason: "unreadable" });
    // The document is exactly the versioned text set (profile fields, greetings,
    // instructions, extensions) — nothing else.
    expect(Object.keys(docOf(versionIds.sixth)).sort()).toEqual([...VTF_CONTENT_OVERRIDE_FIELDS].sort());
  });

  test("moves summary .md text into chat_summaries.content; a missing file stays null, an unreadable one is reported", () => {
    const { stats, rows, summaries } = fixture;
    expect(stats.summaries.total).toBe(4);
    expect(stats.summaries.written).toBe(2);
    expect(stats.summaries.missing).toBe(1);
    expect(stats.summaries.skipped).toBe(0);
    expect(rowOf(rows.summaries, summaries.present).content).toBe("alpha body\n"); // verbatim, writeText newline included
    expect(rowOf(rows.summaries, summaries.tampered).content).toBe("tampered text");
    expect(rowOf(rows.summaries, summaries.missing).content).toBeNull();
    expect(rowOf(rows.summaries, summaries.unreadable).content).toBeNull();
    expect(stats.unresolved).toContainEqual({ path: `summaries/${summaries.unreadable}.md`, reason: "malformed" });
  });

  test("reports every unreconcilable file copy as sorted data-dir-relative forward-slash paths", () => {
    const { stats, ids, dirs, versionIds, summaries } = fixture;
    expect(stats.unresolved).toEqual([
      { path: `characters/${dirs[ids.badOrig]}/original.json`, reason: "malformed" },
      { path: `characters/${ids.degenerate}`, reason: "degenerate" },
      { path: `characters/${ids.malformed}`, reason: "malformed" },
      { path: `characters/${dirs[ids.versions]}/versions/${versionIds.base}`, reason: "missing" },
      { path: `characters/${dirs[ids.versions]}/versions/${versionIds.second}`, reason: "unreadable" },
      { path: `summaries/${summaries.unreadable}.md`, reason: "malformed" },
    ]);
    for (const item of stats.unresolved) {
      expect(item.path.includes("\\")).toBe(false);
      expect(item.path.startsWith("/")).toBe(false);
      expect(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(item.path)).toBe(true);
    }
  });

  test("writes the database and nothing else: every data-dir file is byte-identical", () => {
    const { preTree, postTree } = fixture;
    // The database file itself is the pass's one legitimate write.
    expect(postTree.has("vibe-tavern.db")).toBe(true);
    const before = new Map([...preTree].filter(([k]) => k !== "vibe-tavern.db"));
    const after = new Map([...postTree].filter(([k]) => k !== "vibe-tavern.db"));
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [path, hash] of before) {
      expect(after.get(path), `${path} changed`).toBe(hash);
    }
  });

  test("leaves the folder-name registry intact: every folder still resolves after the name columns moved", async () => {
    const { root, ids, dirs } = fixture;
    const registry = new CharacterDirectoryRegistry(new ContentStore({ fileStore: createFileStore(root) }));
    await registry.init();
    for (const [id, dir] of Object.entries(dirs)) {
      expect(await registry.resolve(id), `folder for ${id}`).toBe(dir);
    }
    // The row-only character still has no folder; the id-named broken folders
    // still resolve through the registry's legacy-by-name mapping.
    expect(await registry.resolve(ids.noFolder)).toBeNull();
    expect(await registry.resolve(ids.malformed)).toBe(ids.malformed);
    expect(await registry.resolve(ids.degenerate)).toBe(ids.degenerate);
  });

  test("crash-resume completes the pass without overwriting post-import DB edits", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-su3rec-crash-"));
    const db = await createDb(join(root, "vibe-tavern.db"));
    const content = new ContentStore({ fileStore: createFileStore(root) });
    const folder = new CharacterFolder(content);
    const registry = new CharacterDirectoryRegistry(content);
    await registry.init();
    const characters = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });

    const charA = await characters.create({ name: "Crash Char A", description: "store a", firstMessage: "hi" });
    const dirA = (await registry.resolve(charA.id)) as string;
    await rewriteFolderContent(folder, dirA, charA.id, charA, { description: "folder a" });
    const charBId = "char_surec_crashb";
    seedCharacterRow(db, charBId, "Crash Char B", "store b");
    await mkdir(join(root, CHARS, charBId, "profile.md"), { recursive: true }); // malformed: the first pass cannot reconcile it

    const stats1 = await reconcileStorageIntoDb({ sqlite: db.$client, dataDir: root });
    expect(stats1?.characters.written).toBe(1); // charA only
    expect(stats1?.characters.total).toBe(2);
    expect(stats1?.unresolved.map((u) => u.reason)).toEqual(["malformed"]);
    expect(isStorageReconcileApplied(db.$client)).toBe(true);

    // Simulate a crash BEFORE the completion marker, then the app edits the
    // imported row and the broken folder gets repaired on disk.
    db.$client.exec(`DELETE FROM app_data_migrations WHERE name = 'storage_reconcile_v1'`);
    await db.update(charactersTable).set({ description: "user edit after import" }).where(eq(charactersTable.id, charA.id));
    const charBRow = await db.select().from(charactersTable).where(eq(charactersTable.id, charBId)).get();
    const charB = mapCharacterRow(charBRow!);
    await removeOrThrow(join(root, CHARS, charBId, "profile.md"));
    await rewriteFolderContent(folder, charBId, charBId, charB, { description: "repaired b" });

    const stats2 = await reconcileStorageIntoDb({ sqlite: db.$client, dataDir: root });
    expect(stats2?.characters.written).toBe(1); // only charB — charA is already settled
    expect(stats2?.unresolved).toEqual([]);

    const rowA = await db.select().from(charactersTable).where(eq(charactersTable.id, charA.id)).get();
    expect(rowA?.description).toBe("user edit after import"); // never re-imported over the later edit
    const rowB = await db.select().from(charactersTable).where(eq(charactersTable.id, charBId)).get();
    expect(rowB?.description).toBe("repaired b");
    expect(isStorageReconcileApplied(db.$client)).toBe(true);

    // A third run is a no-op: the completion marker gates everything.
    const stats3 = await reconcileStorageIntoDb({ sqlite: db.$client, dataDir: root });
    expect(stats3).toBeNull();
    const rowA2 = await db.select().from(charactersTable).where(eq(charactersTable.id, charA.id)).get();
    expect(rowA2?.description).toBe("user edit after import");
    db.$client.close();
  }, 60_000);

  test("a real mid-pass interruption leaves no completion marker; the next run completes", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-su3rec-abort-"));
    const db = await createDb(join(root, "vibe-tavern.db"));
    const content = new ContentStore({ fileStore: createFileStore(root) });
    const folder = new CharacterFolder(content);
    const registry = new CharacterDirectoryRegistry(content);
    await registry.init();
    const characters = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });

    const charA = await characters.create({ name: "Abort Char A", description: "store a", firstMessage: "hi" });
    const dirA = (await registry.resolve(charA.id)) as string;
    await rewriteFolderContent(folder, dirA, charA.id, charA, { description: "folder a" });
    const charB = await characters.create({ name: "Abort Char B", description: "store b", firstMessage: "hi" });
    const dirB = (await registry.resolve(charB.id)) as string;
    await rewriteFolderContent(folder, dirB, charB.id, charB, { description: "folder b" });

    // Interrupt exactly as a real crash would: the pass dies after the first
    // committed item (the pass's own interruption seam). Marker-last code — the
    // completion marker written only after every item — leaves NO marker behind;
    // marker-first code would have written it before any item and this pin fails.
    let aborted = false;
    const run1 = reconcileStorageIntoDb({
      sqlite: db.$client,
      dataDir: root,
      crashAfterItemCommit: (itemKey) => {
        if (itemKey === `character:${charA.id}`) {
          aborted = true;
          throw new Error("simulated crash mid-pass");
        }
      },
    });
    await expect(run1).rejects.toThrow("simulated crash mid-pass");
    expect(aborted).toBe(true);
    expect(isStorageReconcileApplied(db.$client)).toBe(false);
    // The interrupted run's committed work survives; the rest is untouched.
    const rowA = await db.select().from(charactersTable).where(eq(charactersTable.id, charA.id)).get();
    expect(rowA?.description).toBe("folder a");
    const rowB = await db.select().from(charactersTable).where(eq(charactersTable.id, charB.id)).get();
    expect(rowB?.description).toBe("store b");

    // The next run completes the pass: charB is imported, charA is already
    // settled (its progress row survived the crash — unchanged stays 0, so it
    // was skipped, not re-imported).
    const stats2 = await reconcileStorageIntoDb({ sqlite: db.$client, dataDir: root });
    expect(stats2?.characters.written).toBe(1);
    expect(stats2?.characters.unchanged).toBe(0);
    expect(stats2?.unresolved).toEqual([]);
    expect(isStorageReconcileApplied(db.$client)).toBe(true);
    const rowA2 = await db.select().from(charactersTable).where(eq(charactersTable.id, charA.id)).get();
    expect(rowA2?.description).toBe("folder a");
    const rowB2 = await db.select().from(charactersTable).where(eq(charactersTable.id, charB.id)).get();
    expect(rowB2?.description).toBe("folder b");
    db.$client.close();
  }, 60_000);

  test("reads around any warm in-memory cache: the DB gets the disk text, not the cached text", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-su3rec-cache-"));
    const db = await createDb(join(root, "vibe-tavern.db"));
    const content = new ContentStore({ fileStore: createFileStore(root) });
    const folder = new CharacterFolder(content);
    const registry = new CharacterDirectoryRegistry(content);
    await registry.init();
    const characters = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });
    const chats = new ChatStore(db, { clock: fixedClock, idGenerator: idGen });
    const summaries = new ChatSummaryStore(db, { clock: fixedClock, idGenerator: idGen });

    const charC = await characters.create({ name: "Cached Char", description: "cached desc", firstMessage: "hi" });
    const dirC = (await registry.resolve(charC.id)) as string;
    // SU-4/C: create writes no folder — seed the disk copy the warm cache traps.
    await rewriteFolderContent(folder, dirC, charC.id, charC, {});
    const chat = await chats.createChat({ characterId: charC.id, title: "T", promptPresetId: null });
    const sC = await summaries.create({ chatId: chat.id, branchId: chat.activeBranchId, content: "cache body", summarizedFrom: 1, summarizedTo: 5 });
    // SU-6/A: create writes chat_summaries.content and no file — restore the
    // pre-reconcile boundary the pass tests by seeding the dual-write era's
    // .md directly and nulling the column back out.
    await Bun.write(join(root, STORAGE_FOLDERS.summaries, `${sC.id}.md`), "cache body\n");
    db.run(sql`UPDATE chat_summaries SET content = NULL`);

    // A warm store holds text that the disk no longer does.
    const warm = new ContentStore({ fileStore: createFileStore(root) });
    const warmFolder = new CharacterFolder(warm);
    expect(await warm.readText(STORAGE_FOLDERS.summaries, sC.id)).toBe("cache body\n");
    expect((await warmFolder.readVtfOverride(dirC))?.description).toBe("cached desc");
    await Bun.write(join(root, STORAGE_FOLDERS.summaries, `${sC.id}.md`), "disk body");
    await rewriteFolderContent(folder, dirC, charC.id, charC, { description: "disk desc" });
    expect(await warm.readText(STORAGE_FOLDERS.summaries, sC.id)).toBe("cache body\n"); // still stale — the trap is real

    const stats = await reconcileStorageIntoDb({ sqlite: db.$client, dataDir: root });
    expect(stats?.summaries.written).toBe(1);
    expect(stats?.characters.written).toBe(1);
    const row = await db.select().from(charactersTable).where(eq(charactersTable.id, charC.id)).get();
    expect(row?.description).toBe("disk desc");
    const summaryRow = db.$client.prepare("SELECT content FROM chat_summaries WHERE id = ?").get(sC.id) as { content: string | null };
    expect(summaryRow.content).toBe("disk body");
    db.$client.close();
  }, 60_000);
});
