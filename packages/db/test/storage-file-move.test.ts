import { describe, expect, test, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";

import { createDb } from "../src/db-connection.js";
import { characters as charactersTable } from "../src/db-schema.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { CharacterStore } from "../src/stores/character-store.js";
import { CharacterFolder } from "../src/stores/character-folder.js";
import { CHARACTER_IDENTITY_FILE, CharacterDirectoryRegistry } from "../src/stores/character-directory-registry.js";
import { VersionStore } from "../src/stores/version-store.js";
import { ChatStore } from "../src/stores/chat-store.js";
import { ChatSummaryStore } from "../src/stores/chat-summary-store.js";
import { PersonaStore } from "../src/stores/persona-store.js";
import { LorebookStore } from "../src/stores/lorebook-store.js";
import { ScriptStore } from "../src/stores/script-store.js";
import { PresetStore } from "../src/stores/preset-store.js";
import { toVtfContent } from "../src/stores/character-projection.js";
import { serializeCharacterFolder } from "../src/vtf/index.js";
import { reconcileStorageIntoDb } from "../src/storage-reconcile.js";
import {
  moveRetiredStorageFiles,
  type StorageFileMoveHeldReason,
  type StorageFileMoveStats,
} from "../src/storage-file-move.js";

// SU-8/A: the one-shot pass that moves the retired text files into
// `<dataDir>/backups/pre-unification-<date>/` (structure kept, rename only,
// nothing deleted, media untouched). Every fixture rides the REAL reconcile
// pass first — the move's gates are the reconcile's own progress rows — and
// runs the move against a raw reopened handle on a delete-mode at-rest DB,
// the shape runBootDataPasses hands both passes.

const CHARS = STORAGE_FOLDERS.characters;
const FIXED_NOW = "2026-06-15T00:00:00.000Z";
const FIXED_DATE = "2026-06-15";
const LATER_NOW = "2026-07-01T00:00:00.000Z";
let counter = 0;
const idGen = { next: (prefix: string) => `${prefix}_su8_${++counter}` };
const fixedClock = { now: () => FIXED_NOW };
const fixedNowFn = () => new Date(FIXED_NOW);

const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3, 4, 5, 6, 7]);
const JPEG_BYTES = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 9, 9, 9, 9]);

/** The VTF content literal for folder seeding (fork #2 of storage-reconcile-gate.test.ts toVtf — the projection's toVtfContent needs a full Character row, which raw-seeded fixture rows do not have). */
function vtfFixture(name: string, description: string, firstMessage: string) {
  return {
    name,
    description,
    personalitySummary: null,
    defaultScenario: null,
    firstMessage,
    mesExample: null,
    mesExampleMode: "always",
    mesExampleDepth: 4,
    alternateGreetings: [] as string[],
    postHistoryInstructions: null,
    creatorNotes: null,
    depthPrompt: null,
    depthPromptDepth: null,
    depthPromptRole: null,
    systemPrompt: null,
    tags: [] as string[],
    extensions: {} as Record<string, unknown>,
  };
}

/** Seed a row-only character (no folder ever exists — the raw-SQL pattern the store tests use). */
function seedCharacterRow(db: Awaited<ReturnType<typeof createDb>>, id: string, name: string, description: string): void {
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

/** fork #3 of storage-divergence-audit.test.ts hashTree — the same walk, reused for the byte-identity proofs (a fork lives in its own file). */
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

function sortedRel(paths: string[]): string[] {
  return [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** True when `key` is the directory item itself or any file inside it. */
function underOrEqual(key: string, dirItem: string): boolean {
  return key === dirItem || key.startsWith(`${dirItem}/`);
}

interface RawRowDump {
  characters: Record<string, unknown>[];
  versions: Record<string, unknown>[];
  summaries: Record<string, unknown>[];
  personas: Record<string, unknown>[];
  lorebooks: Record<string, unknown>[];
  scripts: Record<string, unknown>[];
  presets: Record<string, unknown>[];
}

/** Entity-row dump of the seven touched tables — the pass must change none of them. */
function dumpEntityRows(dbPath: string): RawRowDump {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      characters: db.prepare("SELECT * FROM characters ORDER BY id").all() as Record<string, unknown>[],
      versions: db.prepare("SELECT * FROM character_versions ORDER BY id").all() as Record<string, unknown>[],
      summaries: db.prepare("SELECT * FROM chat_summaries ORDER BY id").all() as Record<string, unknown>[],
      personas: db.prepare("SELECT * FROM personas ORDER BY id").all() as Record<string, unknown>[],
      lorebooks: db.prepare("SELECT * FROM lorebooks ORDER BY id").all() as Record<string, unknown>[],
      scripts: db.prepare("SELECT * FROM scripts ORDER BY id").all() as Record<string, unknown>[],
      presets: db.prepare("SELECT * FROM prompt_presets ORDER BY id").all() as Record<string, unknown>[],
    };
  } finally {
    db.close();
  }
}

function markers(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    return (db.prepare("SELECT name FROM app_data_migrations").all() as Array<{ name: string }>).map((r) => r.name);
  } finally {
    db.close();
  }
}

/** One pass call on a raw reopened handle — the shape runBootDataPasses hands it. */
async function runMove(
  dbPath: string,
  root: string,
  options: { now?: () => Date; crashAfterItem?: (itemPath: string) => void } = {},
): Promise<StorageFileMoveStats | null> {
  const db = new Database(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  try {
    return await moveRetiredStorageFiles({ sqlite: db, dataDir: root, ...options });
  } finally {
    db.close();
  }
}

/** Reconcile a fresh fixture through the real pass on a raw handle. */
async function runReconcile(dbPath: string, root: string): Promise<void> {
  const db = new Database(dbPath);
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec("PRAGMA foreign_keys = ON");
  try {
    const run = await reconcileStorageIntoDb({ sqlite: db, dataDir: root });
    if (run === null) throw new Error("the reconcile pass refused to run on a fresh fixture");
  } finally {
    db.close();
  }
}

/** The store collaborators every fixture needs (the reconcile test's pattern). */
async function makeStores(root: string, db: Awaited<ReturnType<typeof createDb>>) {
  const content = new ContentStore({ fileStore: createFileStore(root) });
  const folder = new CharacterFolder(content);
  const registry = new CharacterDirectoryRegistry(content);
  await registry.init();
  return {
    content,
    folder,
    registry,
    characters: new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen }),
    versions: new VersionStore(db, { clock: fixedClock, idGenerator: idGen, folder, registry }),
    chats: new ChatStore(db, { clock: fixedClock, idGenerator: idGen }),
    summaries: new ChatSummaryStore(db, { clock: fixedClock, idGenerator: idGen }),
    personas: new PersonaStore(db, { clock: fixedClock, idGenerator: idGen, content }),
    lorebooks: new LorebookStore(db, { clock: fixedClock, idGenerator: idGen, content }),
    scripts: new ScriptStore(db, { clock: fixedClock, idGenerator: idGen, content }),
    presets: new PresetStore(db, { clock: fixedClock, idGenerator: idGen, content }),
  };
}

interface MainFixture {
  root: string;
  dbPath: string;
  dirs: { full: string; held: string; ver: string; badOrig: string };
  /** The character id each fixture folder belongs to (identity-file content pins). */
  ids: { full: string; held: string; ver: string; badOrig: string };
  versionIds: { heldBase: string; verBase: string; verSecond: string };
  summaries: { moved: string; unreadable: string; storeOnly: string };
  mirrorIds: { persona: string; lorebook: string; script: string; preset: string };
  /** SU-13: the pre-pass `versions/` layout per fixture folder (null = no versions/ directory), sorted entry names. */
  versionsBefore: { full: string[] | null; held: string[] | null; ver: string[] | null; badOrig: string[] | null };
  beforeTree: Map<string, string>;
  beforeRows: RawRowDump;
}

async function buildMainFixture(): Promise<MainFixture> {
  const root = await mkdtemp(join(tmpdir(), "vt-su8move-"));
  const dbPath = join(root, "vibe-tavern.db");
  const db = await createDb(dbPath);
  const stores = await makeStores(root, db);
  const { content, folder, registry, characters, versions, chats, summaries, personas, lorebooks, scripts, presets } = stores;

  const dirOf = async (id: string): Promise<string> => (await registry.resolve(id)) as string;

  // ── full: a reconciled character whose folder holds the whole retired text set + media ──
  const fullChar = await characters.create({ name: "Full Char", description: "full", firstMessage: "hey" });
  const fullDir = await dirOf(fullChar.id);
  await folder.writeVtfFolder(fullDir, { ...toVtfContent(fullChar), alternateGreetings: ["hello there"] }, fullChar.id);
  await Bun.write(join(root, CHARS, fullDir, "card.json"), JSON.stringify({ name: "Full Char", legacy: true }));
  const stOriginal = { spec: "chara_card_v3", spec_version: "3.0", name: "Full Char", data: { creator_notes: "an unknown ST field" } };
  await content.writeEntity(CHARS, `${fullDir}/original`, stOriginal);
  await content.writeBinary(CHARS, fullDir, "avatar.png", PNG_BYTES);
  await content.writeBinary(CHARS, fullDir, "gallery/shot.png", JPEG_BYTES);

  // ── badOrig: reconciled folder, but original.json never parsed (its own gate fails) ──
  const badOrigChar = await characters.create({ name: "Bad Original", description: "badorig", firstMessage: "hey" });
  const badOrigDir = await dirOf(badOrigChar.id);
  await folder.writeVtfFolder(badOrigDir, toVtfContent(badOrigChar), badOrigChar.id);
  await Bun.write(join(root, CHARS, badOrigDir, "original.json"), "{not json");

  // ── held: a character whose folder does not parse (profile.md is a directory) —
  //    its root text stays; its OWN reconciled inactive version folder still moves ──
  const heldId = "char_su8_held";
  seedCharacterRow(db, heldId, "Held Char", "junk");
  // The id-named folder shape (the audit fixture's): a raw-seeded row has no
  // registry reservation, and the folder is created at the id's name so the
  // registry's legacy-by-name mapping resolves it when the passes run.
  const heldDir = heldId;
  await mkdir(join(root, CHARS, heldDir, "profile.md"), { recursive: true });
  await Bun.write(join(root, CHARS, heldDir, "card.json"), JSON.stringify({ name: "Held Char" }));
  await content.writeBinary(CHARS, heldDir, "avatar.png", PNG_BYTES);
  const heldBase = await versions.ensureBaseVersion(heldId);
  await versions.createVersion(heldId, "Held Second"); // active; no folder
  const heldEntries = serializeCharacterFolder(vtfFixture("Held Char", "held version text", "hi"), heldId);
  for (const entry of heldEntries) {
    await content.writeEntityTextFile(CHARS, heldDir, `versions/${heldBase.id}/${entry.path}`, entry.content);
  }

  // ── ver: reconciled root; one readable inactive version (moves), one unreadable
  //    one (held), one active without a folder; plus a deleteVersion leftover no row knows ──
  const verChar = await characters.create({ name: "Versioned", description: "ver", firstMessage: "hey" });
  const verDir = await dirOf(verChar.id);
  await folder.writeVtfFolder(verDir, toVtfContent(verChar), verChar.id);
  const verBase = await versions.ensureBaseVersion(verChar.id);
  const verSecond = await versions.createVersion(verChar.id, "Second");
  await versions.createVersion(verChar.id, "Third"); // active; no folder
  const verEntries = serializeCharacterFolder(vtfFixture("Versioned", "base version text", "hi"), verChar.id);
  for (const entry of verEntries) {
    await content.writeEntityTextFile(CHARS, verDir, `versions/${verBase.id}/${entry.path}`, entry.content);
  }
  await mkdir(join(root, CHARS, verDir, "versions", verSecond.id, "profile.md"), { recursive: true });
  const orphanVid = "vid-su8-orphan";
  await Bun.write(join(root, CHARS, verDir, "versions", orphanVid, "profile.md"), "a deleted version's leftover");

  // ── row-only: no folder at all — nothing resolvable, nothing reported ──
  seedCharacterRow(db, "char_su8_rowonly", "Row Only", "gone");

  // SU-4v: createVersion writes the DB documents; null them back out so the
  // fixture is a PRE-reconcile install (every version's text only in its folder).
  db.run(sql`UPDATE character_versions SET content_json = NULL`);

  // ── summaries: the dual-write-era row shape (content NULL, text only in the .md) ──
  const chat = await chats.createChat({ characterId: fullChar.id, title: "T", promptPresetId: null });
  const branchId = chat.activeBranchId;
  const sMoved = await summaries.create({ chatId: chat.id, branchId, content: "alpha body", summarizedFrom: 1, summarizedTo: 10 });
  await Bun.write(join(root, STORAGE_FOLDERS.summaries, `${sMoved.id}.md`), "alpha body\n");
  const sUnreadable = await summaries.create({ chatId: chat.id, branchId, content: "unreadable after this", summarizedFrom: 11, summarizedTo: 20 });
  await mkdir(join(root, STORAGE_FOLDERS.summaries, `${sUnreadable.id}.md`));
  db.run(sql`UPDATE chat_summaries SET content = NULL`);
  // A post-SU-6 row: the store wrote the content, no file ever existed.
  const sStoreOnly = await summaries.create({ chatId: chat.id, branchId, content: "db text", summarizedFrom: 21, summarizedTo: 30 });
  // A leftover .md of a row already deleted (SU-6/A keeps it until this pass).
  await Bun.write(join(root, STORAGE_FOLDERS.summaries, "orphan-su8-left.md"), "a deleted summary's text\n");

  // ── the four mirror stores: one mirror each + persona avatar media + a stray orphan ──
  const persona = await personas.create({ name: "Move Persona" });
  await content.writeEntityFile(STORAGE_FOLDERS.personas, persona.id, "persona", { name: "Move Persona" });
  await content.writeBinary(STORAGE_FOLDERS.personas, persona.id, "avatar.png", PNG_BYTES);
  const lorebook = await lorebooks.createLorebook({ name: "Move Lorebook", scopeType: "global" });
  await content.writeEntity(STORAGE_FOLDERS.lorebooks, lorebook.id, { name: "Move Lorebook", entries: [] });
  await Bun.write(join(root, STORAGE_FOLDERS.lorebooks, "stray-su8.json"), JSON.stringify({ orphan: true }));
  const script = await scripts.create({ name: "Move Script", code: "" });
  await content.writeEntity(STORAGE_FOLDERS.scripts, script.id, { name: "Move Script" });
  const preset = await presets.create({ name: "Move Preset", systemPrompt: "x" });
  await content.writeEntity(STORAGE_FOLDERS.promptPresets, preset.id, { name: "Move Preset" });

  // The reconcile pass runs first — the move's gates are its progress rows.
  db.$client.exec("PRAGMA journal_mode = DELETE");
  db.$client.close();
  await runReconcile(dbPath, root);

  // SU-13: the pre-pass versions/ layout, recorded before the move pass runs
  // (the reconcile pass only reads files, never removes or writes one).
  const versionsLayout = async (charDir: string): Promise<string[] | null> => {
    try {
      const entries = await readdir(join(root, CHARS, charDir, "versions"), { withFileTypes: true });
      return entries.map((entry) => entry.name).sort();
    } catch {
      return null; // no versions/ directory at all
    }
  };

  return {
    root,
    dbPath,
    dirs: { full: fullDir, held: heldDir, ver: verDir, badOrig: badOrigDir },
    ids: { full: fullChar.id, held: heldId, ver: verChar.id, badOrig: badOrigChar.id },
    versionIds: { heldBase: heldBase.id, verBase: verBase.id, verSecond: verSecond.id },
    summaries: { moved: sMoved.id, unreadable: sUnreadable.id, storeOnly: sStoreOnly.id },
    mirrorIds: { persona: persona.id, lorebook: lorebook.id, script: script.id, preset: preset.id },
    versionsBefore: {
      full: await versionsLayout(fullDir),
      held: await versionsLayout(heldDir),
      ver: await versionsLayout(verDir),
      badOrig: await versionsLayout(badOrigDir),
    },
    beforeTree: await hashTree(root),
    beforeRows: dumpEntityRows(dbPath),
  };
}

describe("storage file move pass (SU-8)", () => {
  let fixture: MainFixture;

  beforeAll(async () => {
    fixture = await buildMainFixture();
  }, 120_000);

  test("does nothing before the reconcile pass completed", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-su8move-pre-"));
    const dbPath = join(root, "vibe-tavern.db");
    const db = await createDb(dbPath);
    const stores = await makeStores(root, db);
    const char = await stores.characters.create({ name: "Too Early", description: "early", firstMessage: "hey" });
    const dir = (await stores.registry.resolve(char.id)) as string;
    await stores.folder.writeVtfFolder(dir, toVtfContent(char), char.id);
    db.$client.close();

    const stats = await runMove(dbPath, root);
    expect(stats).toBeNull(); // the reconcile marker is absent — nothing may move yet
    expect(markers(dbPath)).not.toContain("storage_file_move_v1");
    const tree = await hashTree(root);
    expect(tree.has(`${CHARS}/${dir}/profile.md`)).toBe(true); // the text stayed
    expect([...tree.keys()].filter((key) => key.startsWith("backups/"))).toEqual([]);
  });

  test("moves every reconciled retired text file under the dated backup folder; media stays byte-identical", async () => {
    const { root, dbPath, dirs, ids, versionIds, summaries, mirrorIds, versionsBefore, beforeTree } = fixture;
    const stats = await runMove(dbPath, root, { now: fixedNowFn });
    if (stats === null) throw new Error("the move pass refused to run after a completed reconcile");

    // The destination is dated and the report is counts + relative paths.
    expect(stats.destination).toBe(`pre-unification-${FIXED_DATE}`);
    const dirItems = [
      `${CHARS}/${dirs.full}/greetings`,
      `${CHARS}/${dirs.badOrig}/greetings`,
      `${CHARS}/${dirs.ver}/greetings`,
      `${CHARS}/${dirs.held}/versions/${versionIds.heldBase}`,
      `${CHARS}/${dirs.ver}/versions/${versionIds.verBase}`,
      `${CHARS}/${dirs.ver}/versions/vid-su8-orphan`,
    ];
    const fileItems = [
      `${CHARS}/${dirs.full}/card.json`,
      `${CHARS}/${dirs.full}/extensions.json`,
      `${CHARS}/${dirs.full}/instructions.json`,
      `${CHARS}/${dirs.full}/original.json`,
      `${CHARS}/${dirs.full}/profile.md`,
      `${CHARS}/${dirs.ver}/extensions.json`,
      `${CHARS}/${dirs.ver}/instructions.json`,
      `${CHARS}/${dirs.ver}/profile.md`,
      `${CHARS}/${dirs.badOrig}/extensions.json`,
      `${CHARS}/${dirs.badOrig}/instructions.json`,
      `${CHARS}/${dirs.badOrig}/profile.md`,
      `${STORAGE_FOLDERS.summaries}/${summaries.moved}.md`,
      `${STORAGE_FOLDERS.summaries}/orphan-su8-left.md`,
      `${STORAGE_FOLDERS.personas}/${mirrorIds.persona}/persona.json`,
      `${STORAGE_FOLDERS.lorebooks}/${mirrorIds.lorebook}.json`,
      `${STORAGE_FOLDERS.scripts}/${mirrorIds.script}.json`,
      `${STORAGE_FOLDERS.promptPresets}/${mirrorIds.preset}.json`,
    ];
    const moved = [...dirItems, ...fileItems];
    expect(sortedRel(stats.moved)).toEqual(sortedRel(moved));

    // Held back: everything the reconcile pass could not reconcile, named.
    const expectedHeld = new Map<string, StorageFileMoveHeldReason>([
      [`${CHARS}/${dirs.badOrig}/original.json`, "not-reconciled"],
      [`${CHARS}/${dirs.held}`, "not-reconciled"],
      [`${CHARS}/${dirs.ver}/versions/${versionIds.verSecond}`, "not-reconciled"],
      [`${STORAGE_FOLDERS.summaries}/${summaries.unreadable}.md`, "not-reconciled"],
    ]);
    expect(sortedRel(stats.heldBack.map((item) => item.path))).toEqual(sortedRel([...expectedHeld.keys()]));
    for (const [path, reason] of expectedHeld) {
      expect(stats.heldBack.find((item) => item.path === path)?.reason, path).toBe(reason);
    }

    const afterTree = await hashTree(root);
    const backupPrefix = `backups/pre-unification-${FIXED_DATE}/`;

    // Structure kept: every moved path is gone from the data dir and sits in
    // the backup under the same relative path, byte-identical. (The tree walk
    // records files only, so a directory item "existed before" when any of
    // its files did.)
    for (const rel of moved) {
      const existedBefore = beforeTree.has(rel) || [...beforeTree.keys()].some((key) => key.startsWith(`${rel}/`));
      expect(existedBefore, `${rel} existed before`).toBe(true);
      expect([...afterTree.keys()].some((key) => underOrEqual(key, rel)), `${rel} left the data dir`).toBe(false);
    }
    // A directory item takes every file that lived inside it (nothing dropped).
    const backupKeys = [...afterTree.keys()].filter((key) => key.startsWith(backupPrefix)).map((key) => key.slice(backupPrefix.length));
    const movedLeaves = [...fileItems];
    for (const dirItem of dirItems) {
      for (const [key, hash] of beforeTree) {
        if (underOrEqual(key, dirItem) && key !== dirItem) {
          movedLeaves.push(key);
          expect(afterTree.get(backupPrefix + key), `${key} moved byte-identical`).toBe(hash);
        }
      }
    }
    for (const rel of fileItems) {
      expect(afterTree.get(backupPrefix + rel), `${rel} moved byte-identical`).toBe(beforeTree.get(rel));
    }
    // The backup holds EXACTLY the moved set — nothing else was taken.
    expect(sortedRel(backupKeys)).toEqual(sortedRel(movedLeaves));

    // Media and every other held file stayed: byte-identical, same path.
    const untouchedPaths = [
      `${CHARS}/${dirs.full}/avatar.png`,
      `${CHARS}/${dirs.full}/gallery/shot.png`,
      `${CHARS}/${dirs.held}/card.json`,
      `${CHARS}/${dirs.held}/avatar.png`,
      `${CHARS}/${dirs.held}/profile.md`, // a directory named profile.md — the held folder's marker, untouched
      `${CHARS}/${dirs.ver}/versions/${versionIds.verSecond}/profile.md`,
      `${STORAGE_FOLDERS.summaries}/${summaries.unreadable}.md`,
      `${STORAGE_FOLDERS.summaries}/${summaries.storeOnly}.md`, // never existed, still absent
      `${STORAGE_FOLDERS.personas}/${mirrorIds.persona}/avatar.png`,
      `${STORAGE_FOLDERS.lorebooks}/stray-su8.json`,
    ];
    for (const rel of untouchedPaths) {
      expect(afterTree.has(rel), `${rel} stayed in place`).toBe(beforeTree.has(rel));
      if (beforeTree.has(rel)) expect(afterTree.get(rel), `${rel} is byte-identical`).toBe(beforeTree.get(rel));
    }

    // SU-13: a versions/ directory the move emptied is removed (owner decision
    // 2026-12-07 — an empty directory holds nothing, so nothing can be lost);
    // one that still contains anything stays. The fixture recorded the pre-pass
    // layout: held's versions/ held only the reconciled folder the move took;
    // ver's still holds the held-back verSecond folder (its profile.md is a
    // directory, so the version never reconciled).
    expect(versionsBefore.full, "full never had a versions/ directory").toBeNull();
    expect(versionsBefore.badOrig, "badOrig never had a versions/ directory").toBeNull();
    expect(versionsBefore.held, "held's versions/ held only the moving folder").toEqual([versionIds.heldBase]);
    expect(versionsBefore.ver, "ver's versions/ held two moving folders + the held-back one").toEqual(
      sortedRel([versionIds.verBase, versionIds.verSecond, "vid-su8-orphan"]),
    );
    const heldVersionsAbs = join(root, CHARS, dirs.held, "versions");
    const verVersionsAbs = join(root, CHARS, dirs.ver, "versions");
    expect(existsSync(heldVersionsAbs), `${CHARS}/${dirs.held}/versions left empty by the move is removed`).toBe(false);
    expect(existsSync(verVersionsAbs), `${CHARS}/${dirs.ver}/versions with a held-back folder stays`).toBe(true);
    expect(statSync(verVersionsAbs).isDirectory(), `${CHARS}/${dirs.ver}/versions stays a directory`).toBe(true);
    expect(
      existsSync(join(verVersionsAbs, versionIds.verSecond, "profile.md")),
      "the held-back version folder inside it is untouched",
    ).toBe(true);
    expect(stats.emptyVersionDirsRemoved, "exactly the emptied versions/ directory was removed").toBe(1);

    // SU-10/B: after the pass the identity file exists in each of the four
    // fixture folders that hold a character, each naming its owner — the
    // folders the pass can resolve get it in the enumeration phase, held-back
    // ones included. (The seeding writes already stamped the three folders
    // the listener had an owner for, so exactly the identity files absent
    // before the pass are new.)
    const markerRel = (dir: string) => `${CHARS}/${dir}/${CHARACTER_IDENTITY_FILE}`;
    const markerOwners: Array<[string, string]> = [
      [dirs.full, ids.full],
      [dirs.badOrig, ids.badOrig],
      [dirs.ver, ids.ver],
      [dirs.held, ids.held],
    ];
    const newMarkers: string[] = [];
    for (const [dir, id] of markerOwners) {
      expect(await Bun.file(join(root, markerRel(dir))).exists(), `${markerRel(dir)} exists`).toBe(true);
      expect(await Bun.file(join(root, markerRel(dir))).text(), `identity of ${dir}`).toBe(`${id}\n`);
      if (!beforeTree.has(markerRel(dir))) newMarkers.push(markerRel(dir));
    }

    // Nothing else appeared in the data dir except the backup subtree and the
    // identity files the pass wrote; the DB file's bytes may change (the
    // pass's own marker + destination state are the expected writes — entity
    // rows are pinned separately below).
    const isDbFile = (key: string) => key === "vibe-tavern.db" || key.endsWith("-wal") || key.endsWith("-shm");
    const beforeData = sortedRel([...beforeTree.keys()].filter((key) => !isDbFile(key)));
    const afterData = sortedRel([...afterTree.keys()].filter((key) => !isDbFile(key)));
    const consumed = [...movedLeaves];
    const expectedAfterData = sortedRel([
      ...beforeData.filter((key) => !consumed.includes(key)),
      ...sortedRel(backupKeys).map((key) => backupPrefix + key),
      ...newMarkers,
    ]);
    expect(afterData).toEqual(expectedAfterData);

    // The pass changes no database content: the seven entity tables are identical.
    expect(dumpEntityRows(dbPath)).toEqual(fixture.beforeRows);
    expect(markers(dbPath)).toContain("storage_file_move_v1");
  }, 120_000);

  test("is idempotent — a second run moves nothing and changes nothing", async () => {
    const { root, dbPath } = fixture;
    const before = await hashTree(root);
    const stats = await runMove(dbPath, root, { now: fixedNowFn });
    expect(stats).toBeNull(); // the completion marker makes the pass a no-op
    const after = await hashTree(root);
    const isDbFile = (key: string) => key === "vibe-tavern.db" || key.endsWith("-wal") || key.endsWith("-shm");
    expect(sortedRel([...after.keys()].filter((key) => !isDbFile(key)))).toEqual(
      sortedRel([...before.keys()].filter((key) => !isDbFile(key))),
    );
    for (const [key, hash] of before) {
      if (isDbFile(key)) continue;
      expect(after.get(key), `${key} changed`).toBe(hash);
    }
  });

  test("a crash mid-move resumes into the same dated folder and completes", async () => {
    // A fresh small fixture: one reconciled character + one mirror file.
    const root = await mkdtemp(join(tmpdir(), "vt-su8move-crash-"));
    const dbPath = join(root, "vibe-tavern.db");
    const db = await createDb(dbPath);
    const stores = await makeStores(root, db);
    const char = await stores.characters.create({ name: "Crash Char", description: "crash", firstMessage: "hey" });
    const dir = (await stores.registry.resolve(char.id)) as string;
    await stores.folder.writeVtfFolder(dir, toVtfContent(char), char.id);
    const lorebook = await stores.lorebooks.createLorebook({ name: "Crash Lorebook", scopeType: "global" });
    await stores.content.writeEntity(STORAGE_FOLDERS.lorebooks, lorebook.id, { name: "Crash Lorebook" });
    db.$client.exec("PRAGMA journal_mode = DELETE");
    db.$client.close();
    await runReconcile(dbPath, root);

    // Run 1 dies after the first committed move (the test-only seam).
    const firstRun = runMove(dbPath, root, {
      now: fixedNowFn,
      crashAfterItem: (itemPath) => {
        if (itemPath === `${CHARS}/${dir}/extensions.json`) {
          // SU-10/B: the identity file was written in the enumeration phase —
          // before the first move — so it already exists at the crash seam.
          if (!existsSync(join(root, CHARS, dir, CHARACTER_IDENTITY_FILE))) {
            throw new Error("identity file missing at the crash seam — it must precede the first move");
          }
          throw new Error("simulated crash mid-move");
        }
      },
    });
    await expect(firstRun).rejects.toThrow("simulated crash mid-move");
    expect(markers(dbPath)).not.toContain("storage_file_move_v1"); // the marker lands only at the very end
    const afterCrashTree = await hashTree(root);
    expect(afterCrashTree.has(`${CHARS}/${dir}/profile.md`)).toBe(true); // later items untouched
    const backupRoot = join(root, "backups", `pre-unification-${FIXED_DATE}`);
    expect(await Bun.file(join(backupRoot, CHARS, dir, "extensions.json")).exists()).toBe(true); // the settled move kept

    // Run 2 resumes — a different calendar day, the SAME destination folder.
    const resumed = await runMove(dbPath, root, { now: () => new Date(LATER_NOW) });
    if (resumed === null) throw new Error("the resumed move pass saw a marker that should be absent");
    expect(resumed.destination).toBe(`pre-unification-${FIXED_DATE}`); // fixed per install at the first run
    const remaining = [
      `${CHARS}/${dir}/instructions.json`,
      `${CHARS}/${dir}/profile.md`,
      `${CHARS}/${dir}/greetings`,
      `${STORAGE_FOLDERS.lorebooks}/${lorebook.id}.json`,
    ];
    expect(sortedRel(resumed.moved)).toEqual(sortedRel(remaining));
    expect(resumed.heldBack).toEqual([]);
    for (const rel of [...remaining, `${CHARS}/${dir}/extensions.json`]) {
      expect(await Bun.file(join(root, rel)).exists()).toBe(false); // every source gone (directories: Bun.file is false)
      // The destination is present — a file item as itself, the greetings
      // directory as its manifest (Bun.file cannot stat a directory).
      const destProbe = rel.endsWith("/greetings") ? join(backupRoot, rel, "_index.yaml") : join(backupRoot, rel);
      expect(await Bun.file(destProbe).exists()).toBe(true); // every destination present
    }
    expect(markers(dbPath)).toContain("storage_file_move_v1");

    // A third run is a no-op.
    const third = await runMove(dbPath, root, { now: () => new Date(LATER_NOW) });
    expect(third).toBeNull();
  }, 120_000);

  test("a versions/ directory holding a stray user file stays in place, byte-identical", async () => {
    // A fresh fixture: one reconciled character whose versions/ holds a moving
    // leftover version folder AND a file a user dropped into it (notes.txt).
    const root = await mkdtemp(join(tmpdir(), "vt-su8move-stray-"));
    const dbPath = join(root, "vibe-tavern.db");
    const db = await createDb(dbPath);
    const stores = await makeStores(root, db);
    const char = await stores.characters.create({ name: "Stray Char", description: "stray", firstMessage: "hey" });
    const dir = (await stores.registry.resolve(char.id)) as string;
    await stores.folder.writeVtfFolder(dir, toVtfContent(char), char.id);
    const leftoverId = "vid-su8-stray";
    await Bun.write(join(root, CHARS, dir, "versions", leftoverId, "profile.md"), "a leftover version's text");
    const strayRel = `${CHARS}/${dir}/versions/notes.txt`;
    const strayAbs = join(root, CHARS, dir, "versions", "notes.txt");
    const strayText = "a user dropped this file into versions/";
    await Bun.write(strayAbs, strayText);
    db.$client.exec("PRAGMA journal_mode = DELETE");
    db.$client.close();
    await runReconcile(dbPath, root);

    const stats = await runMove(dbPath, root, { now: fixedNowFn });
    if (stats === null) throw new Error("the move pass refused to run after a completed reconcile");

    // The leftover version folder moved; the stray file was never named.
    expect(sortedRel(stats.moved)).toContain(`${CHARS}/${dir}/versions/${leftoverId}`);
    expect(stats.moved).not.toContain(strayRel);
    expect(stats.heldBack).toEqual([]);
    // The stray file keeps its directory in place, byte-identical — a directory
    // that contains anything is never removed.
    expect(existsSync(strayAbs), `${strayRel} stays in place`).toBe(true);
    expect(await Bun.file(strayAbs).text(), `${strayRel} is byte-identical`).toBe(strayText);
    expect(existsSync(join(root, CHARS, dir, "versions")), `${CHARS}/${dir}/versions stays`).toBe(true);
    expect(stats.emptyVersionDirsRemoved, "nothing was counted — the directory was never empty").toBe(0);
    expect(markers(dbPath)).toContain("storage_file_move_v1"); // held file aside, the pass still completes
  }, 120_000);

  test("a crash-resumed run removes the versions/ directory emptied by the completing run", async () => {
    // The crash fixture shape: one reconciled character whose versions/ holds
    // one leftover version folder. Run 1 dies mid-move — before the version
    // folder moved, so versions/ is not empty yet and must stay. Run 2
    // completes the pass: the folder moves, versions/ is left empty, and THIS
    // run removes it.
    const root = await mkdtemp(join(tmpdir(), "vt-su8move-crashdir-"));
    const dbPath = join(root, "vibe-tavern.db");
    const db = await createDb(dbPath);
    const stores = await makeStores(root, db);
    const char = await stores.characters.create({ name: "Crash Dir Char", description: "crashdir", firstMessage: "hey" });
    const dir = (await stores.registry.resolve(char.id)) as string;
    await stores.folder.writeVtfFolder(dir, toVtfContent(char), char.id);
    const leftoverId = "vid-su8-crashdir";
    await Bun.write(join(root, CHARS, dir, "versions", leftoverId, "profile.md"), "a leftover version's text");
    const versionsAbs = join(root, CHARS, dir, "versions");
    db.$client.exec("PRAGMA journal_mode = DELETE");
    db.$client.close();
    await runReconcile(dbPath, root);

    // Run 1 dies after the extensions.json move — the versions/ folder has not
    // moved yet (it sorts after profile.md), so versions/ keeps its content.
    const firstRun = runMove(dbPath, root, {
      now: fixedNowFn,
      crashAfterItem: (itemPath) => {
        if (itemPath === `${CHARS}/${dir}/extensions.json`) throw new Error("simulated crash mid-move");
      },
    });
    await expect(firstRun).rejects.toThrow("simulated crash mid-move");
    expect(markers(dbPath)).not.toContain("storage_file_move_v1"); // the marker lands only at the very end
    expect(existsSync(versionsAbs), "versions/ survives the crashed run").toBe(true);
    expect(existsSync(join(versionsAbs, leftoverId, "profile.md")), "the version folder has not moved yet").toBe(true);

    // Run 2 completes the pass and removes the emptied directory itself.
    const resumed = await runMove(dbPath, root, { now: () => new Date(LATER_NOW) });
    if (resumed === null) throw new Error("the resumed move pass saw a marker that should be absent");
    expect(resumed.moved).toContain(`${CHARS}/${dir}/versions/${leftoverId}`);
    expect(resumed.emptyVersionDirsRemoved, "the completing run removed the emptied directory").toBe(1);
    expect(existsSync(versionsAbs), `${CHARS}/${dir}/versions is gone after the completing run`).toBe(false);
    expect(markers(dbPath)).toContain("storage_file_move_v1");
  }, 120_000);

  test("an install-shape folder (profile.md identity, no identity file) ends owned: the pass stamps the marker before profile.md leaves", async () => {
    // The shape an install has BEFORE SU-10/B: profile.md carries the folder's
    // identity, media lives beside it, and no identity file exists.
    const root = await mkdtemp(join(tmpdir(), "vt-su8move-idfile-"));
    const dbPath = join(root, "vibe-tavern.db");
    const db = await createDb(dbPath);
    const stores = await makeStores(root, db);
    const char = await stores.characters.create({ name: "Andrea", description: "pre-su10", firstMessage: "hey" });
    const dir = (await stores.registry.resolve(char.id)) as string;
    await stores.folder.writeVtfFolder(dir, toVtfContent(char), char.id);
    await stores.content.writeBinary(CHARS, dir, "avatar.png", PNG_BYTES);
    // Delete the identity file out-of-band: the folder-write listener stamped
    // it during the seeding writes above, but no install BEFORE this unit had
    // one — this deletion is what puts the fixture in that pre-unit shape.
    const markerPath = join(root, CHARS, dir, CHARACTER_IDENTITY_FILE);
    expect(await Bun.file(markerPath).exists()).toBe(true);
    await rm(markerPath);
    db.$client.exec("PRAGMA journal_mode = DELETE");
    db.$client.close();
    await runReconcile(dbPath, root);

    const stats = await runMove(dbPath, root, { now: fixedNowFn });
    if (stats === null) throw new Error("the move pass refused to run after a completed reconcile");

    // The pass wrote the identity file (holding the character's id) before
    // the first move; profile.md left for the backup.
    expect(await Bun.file(markerPath).text()).toBe(`${char.id}\n`);
    expect(await Bun.file(join(root, CHARS, dir, "profile.md")).exists()).toBe(false);
    expect(stats.moved).toContain(`${CHARS}/${dir}/profile.md`);

    // A FRESH registry on the same data root resolves the character to its
    // original folder through the identity file — the supervisor's rehearsal
    // defect (0 of 71 characters resolvable after the move), fixed — and the
    // avatar is readable there.
    const freshRegistry = new CharacterDirectoryRegistry(new ContentStore({ fileStore: createFileStore(root) }));
    await freshRegistry.init();
    expect(await freshRegistry.resolve(char.id)).toBe(dir);
    expect(await stores.content.readBinary(CHARS, dir, "avatar.png")).not.toBeNull();
  }, 120_000);

  test("a destination collision never overwrites the backup — the file is held back and named", async () => {
    const root = await mkdtemp(join(tmpdir(), "vt-su8move-dest-"));
    const dbPath = join(root, "vibe-tavern.db");
    const db = await createDb(dbPath);
    const stores = await makeStores(root, db);
    const char = await stores.characters.create({ name: "Collision Char", description: "coll", firstMessage: "hey" });
    const dir = (await stores.registry.resolve(char.id)) as string;
    await stores.folder.writeVtfFolder(dir, toVtfContent(char), char.id);
    db.$client.exec("PRAGMA journal_mode = DELETE");
    db.$client.close();
    await runReconcile(dbPath, root);
    const sentinel = "an earlier backup's bytes";
    const destFile = join(root, "backups", `pre-unification-${FIXED_DATE}`, CHARS, dir, "profile.md");
    await Bun.write(destFile, sentinel);

    const stats = await runMove(dbPath, root, { now: fixedNowFn });
    if (stats === null) throw new Error("the move pass refused to run after a completed reconcile");
    expect(stats.heldBack).toEqual([{ path: `${CHARS}/${dir}/profile.md`, reason: "destination-exists" }]);
    expect(await Bun.file(destFile).text()).toBe(sentinel); // the backup was never overwritten
    expect(await Bun.file(join(root, CHARS, dir, "profile.md")).exists()).toBe(true); // the source kept its file
    expect(sortedRel(stats.moved)).toEqual(sortedRel([
      `${CHARS}/${dir}/extensions.json`,
      `${CHARS}/${dir}/greetings`,
      `${CHARS}/${dir}/instructions.json`,
    ]));
    expect(markers(dbPath)).toContain("storage_file_move_v1"); // held-back items are processed, not pending
  }, 120_000);
});
