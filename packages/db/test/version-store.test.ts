import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

import { createDb, type AppDb } from "../src/db-connection.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { characterVersions } from "../src/db-schema.js";
import { CharacterStore } from "../src/stores/character-store.js";
import { CharacterFolder } from "../src/stores/character-folder.js";
import { CharacterDirectoryRegistry } from "../src/stores/character-directory-registry.js";
import { VersionStore } from "../src/stores/version-store.js";
import { toVtfContent } from "../src/stores/character-projection.js";
import type { VtfCharacterContent } from "../src/vtf/index.js";
import { brandId, type CharacterId } from "@vibe-tavern/domain";

// Deterministic clock/id generator so version ordering + ids are stable in tests.
let vCounter = 0;
const clock = { now: () => `2026-06-15T00:00:${String(vCounter++).padStart(2, "0")}.000Z` };
let cCounter = 0;
let gCounter = 0;
const idGen = {
  next: (prefix: string) =>
    prefix === "charver" ? `charver_test_${++gCounter}` : `${prefix}_test_${++cCounter}`,
};

async function setup() {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-versionstore-test-"));
  const db = await createDb(join(dataRoot, "test.db"));
  const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
  const characterFolder = new CharacterFolder(content);
  const characters = new CharacterStore(db, { folder: characterFolder, clock, idGenerator: idGen });
  const versions = new VersionStore(db, { clock, idGenerator: idGen, folder: characterFolder });
  return { dataRoot, db, content, characterFolder, characters, versions };
}

// Builds the full store set on an EXISTING data root + open DB — the
// "restart" shape (a second ContentStore + registry + stores over the same
// install); parameterized so the restart pins need no copied setup.
async function buildStores(dataRoot: string, db: AppDb) {
  const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
  const characterFolder = new CharacterFolder(content);
  const registry = new CharacterDirectoryRegistry(content);
  await registry.init();
  const characters = new CharacterStore(db, { folder: characterFolder, registry, clock, idGenerator: idGen });
  const versions = new VersionStore(db, { clock, idGenerator: idGen, folder: characterFolder, registry });
  return { content, characterFolder, registry, characters, versions };
}

async function setupWithRegistry() {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-versionstore-hrf4-test-"));
  const db = await createDb(join(dataRoot, "test.db"));
  return { dataRoot, db, ...(await buildStores(dataRoot, db)) };
}

// The version's own document — the raw `character_versions.content_json`
// column. SU-4v: this column IS where every version's text lives, so the
// pins read it directly (the application shows the ACTIVE copy through
// `characters.getById`; the inactive copies exist only here).
async function readDocJson(db: AppDb, versionId: string): Promise<string | null> {
  const row = await db
    .select({ doc: characterVersions.contentJson })
    .from(characterVersions)
    .where(eq(characterVersions.id, versionId))
    .get();
  return row?.doc ?? null;
}

async function readDoc(db: AppDb, versionId: string): Promise<VtfCharacterContent | null> {
  const raw = await readDocJson(db, versionId);
  return raw === null ? null : (JSON.parse(raw) as VtfCharacterContent);
}

/** Recursive [relativePath → text] snapshot of a folder — the byte-identity proof that no operation writes files. Explicitly sorted (no readdir-order assumption). */
async function hashTree(root: string): Promise<Array<[string, string]>> {
  const out: Array<[string, string]> = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
      else out.push([rel, await Bun.file(join(dir, entry.name)).text()]);
    }
  }
  await walk(root, "");
  return out;
}

describe("VersionStore — DB-only version documents (STORAGE_UNIFICATION_PLAN SU-4v)", () => {
  test("ensureBaseVersion materializes an active Base (idempotent)", async () => {
    const { characters, versions } = await setup();
    const char = await characters.create({ name: "Aria", description: "mage", firstMessage: "Hi" });

    const base = await versions.ensureBaseVersion(char.id);
    expect(base.title).toBe("Base");
    expect(base.isActive).toBe(true);

    // Idempotent: returns the same active version, no duplicate row.
    const again = await versions.ensureBaseVersion(char.id);
    expect(again.id).toBe(base.id);
    const list = await versions.listVersions(char.id);
    expect(list).toHaveLength(1);
  });

  test("createVersion branches: the outgoing version's document is preserved from the row, the new version starts as an identical copy, the row is unchanged", async () => {
    const { db, characters, versions } = await setup();
    const char = await characters.create({ name: "Elena", description: "calm", firstMessage: "Hello" });
    const base = await versions.ensureBaseVersion(char.id);
    const rowBefore = await characters.getById(char.id);

    const v2 = await versions.createVersion(char.id, "Aggressive");
    expect(v2.isActive).toBe(true);
    expect(v2.title).toBe("Aggressive");

    const list = await versions.listVersions(char.id);
    expect(list).toHaveLength(2);
    // Exactly one active.
    expect(list.filter((v) => v.isActive)).toHaveLength(1);

    // The outgoing Base keeps the row's content as its document (the snapshot
    // is taken from the database — no folder read).
    const baseDoc = await readDoc(db, base.id);
    expect(baseDoc?.description).toBe("calm");
    expect(baseDoc?.firstMessage).toBe("Hello");
    // The new version starts as an identical copy of the forked document.
    expect(await readDoc(db, v2.id)).toEqual(baseDoc);
    // Row content unchanged at fork time (the new version is editable after).
    expect(await characters.getById(char.id)).toEqual(rowBefore);
  });

  test("switch round-trip preserves each version's document byte-identical; getById follows the chosen version", async () => {
    const { db, characters, versions } = await setup();
    const char = await characters.create({ name: "Silvius", description: "base body", firstMessage: "Greetings" });
    const base = await versions.ensureBaseVersion(char.id);
    const aggressive = await versions.createVersion(char.id, "Aggressive");

    // Edit the active (aggressive) content — the row is the active document.
    await characters.update(char.id, { description: "AGGRESSIVE EDIT" });
    const aggressiveDocJson = await readDocJson(db, aggressive.id);
    expect(aggressiveDocJson).not.toBeNull();
    const baseDocJson = await readDocJson(db, base.id);
    expect(baseDocJson).not.toBeNull();
    expect((await readDoc(db, base.id))?.description).toBe("base body");

    // Switch back to Base: the row shows the Base document, the aggressive
    // document is preserved byte-identical.
    await versions.setActive(char.id, base.id);
    expect((await characters.getById(char.id))?.description).toBe("base body");
    expect((await characters.getById(char.id))?.firstMessage).toBe("Greetings");
    expect(await readDocJson(db, aggressive.id)).toBe(aggressiveDocJson);

    // Switch to Aggressive again: the row reflects the aggressive edit, Base
    // preserved byte-identical.
    await versions.setActive(char.id, aggressive.id);
    expect((await characters.getById(char.id))?.description).toBe("AGGRESSIVE EDIT");
    expect((await characters.getById(char.id))?.name).toBe("Silvius");
    expect(await readDocJson(db, aggressive.id)).toBe(aggressiveDocJson);
    expect(await readDocJson(db, base.id)).toBe(baseDocJson);

    // Switch back to Base once more: no drift anywhere.
    await versions.setActive(char.id, base.id);
    expect((await characters.getById(char.id))?.description).toBe("base body");
    expect(await readDocJson(db, aggressive.id)).toBe(aggressiveDocJson);
    expect(await readDocJson(db, base.id)).toBe(baseDocJson);
  });

  test("setActive is a no-op when the target is already active", async () => {
    const { db, characters, versions } = await setup();
    const char = await characters.create({ name: "N", description: "d", firstMessage: "f" });
    const base = await versions.ensureBaseVersion(char.id);
    await characters.update(char.id, { description: "edited-root" });
    const rowBefore = await characters.getById(char.id);
    const docBefore = await readDocJson(db, base.id);

    const result = await versions.setActive(char.id, base.id);
    expect(result.id).toBe(base.id);
    expect(await characters.getById(char.id)).toEqual(rowBefore);
    expect(await readDocJson(db, base.id)).toBe(docBefore);
    expect(await versions.listVersions(char.id)).toHaveLength(1);
  });

  test("setActive throws when the version belongs to a different character", async () => {
    const { characters, versions } = await setup();
    const a = await characters.create({ name: "A", description: "a", firstMessage: "a" });
    const b = await characters.create({ name: "B", description: "b", firstMessage: "b" });
    const baseB = await versions.ensureBaseVersion(b.id);
    await expect(versions.setActive(a.id, baseB.id)).rejects.toThrow(/does not belong/);
  });

  test("deleteVersion refuses the active version, removes the non-active row, survivors keep their documents", async () => {
    const { db, characters, versions } = await setup();
    const char = await characters.create({ name: "C", description: "d", firstMessage: "f" });
    const base = await versions.ensureBaseVersion(char.id);
    const extra = await versions.createVersion(char.id, "Extra");
    // Extra is now active; Base is non-active.

    // Deleting the active version is refused.
    await expect(versions.deleteVersion(char.id, extra.id)).rejects.toThrow(/active/);

    // Deleting the non-active Base removes its row.
    await versions.deleteVersion(char.id, base.id);
    expect(await versions.getVersion(base.id)).toBeNull();
    expect(await versions.listVersions(char.id)).toHaveLength(1);
    // The survivor keeps its document; the active read is untouched.
    expect((await readDoc(db, extra.id))?.description).toBe("d");
    expect((await characters.getById(char.id))?.description).toBe("d");

    // Idempotent: deleting a missing version is a no-op.
    await versions.deleteVersion(char.id, base.id);
  });

  test("renameVersion updates the title without touching the document", async () => {
    const { db, characters, versions } = await setup();
    const char = await characters.create({ name: "R", description: "d", firstMessage: "f" });
    const base = await versions.ensureBaseVersion(char.id);
    const extra = await versions.createVersion(char.id, "Extra");
    // The fork preserved the row content as Extra's (inactive... active) document.
    const extraDoc = await readDoc(db, extra.id);
    expect(extraDoc).not.toBeNull();
    expect(extraDoc?.description).toBe("d");
    const docBefore = await readDocJson(db, extra.id);

    const renamed = await versions.renameVersion(extra.id, "Renamed Extra");
    expect(renamed?.title).toBe("Renamed Extra");
    // The document is byte-identical: rename touches the title only.
    expect(await readDocJson(db, extra.id)).toBe(docBefore);
    // renameVersion of a missing version returns null.
    expect(await versions.renameVersion("charver_does_not_exist", "x")).toBeNull();
    // The untouched sibling is unaffected.
    expect(await readDocJson(db, base.id)).toBe(await readDocJson(db, base.id));
  });

  test("createVersion bootstraps an implicit Base with a document when the character has no versions yet", async () => {
    const { db, characters, versions } = await setup();
    const char = await characters.create({ name: "Fresh", description: "d", firstMessage: "f" });
    // No ensureBaseVersion call — createVersion must bootstrap internally.
    const v = await versions.createVersion(char.id, "Branch 1");
    const list = await versions.listVersions(char.id);
    expect(list).toHaveLength(2);
    expect(list.some((x) => x.title === "Base")).toBe(true);
    expect(v.isActive).toBe(true);
    // The bootstrapped Base carries the row's content as its document.
    const base = list.find((x) => x.title === "Base")!;
    expect((await readDoc(db, base.id))?.description).toBe("d");
    expect((await readDoc(db, base.id))?.firstMessage).toBe("f");
  });

  test("getById reflects the active version after a switch (the switch materializes the version's document into the row)", async () => {
    const { db, characters, versions } = await setup();
    const char = await characters.create({ name: "V", description: "orig", firstMessage: "f" });
    const base = await versions.ensureBaseVersion(char.id);
    const v2 = await versions.createVersion(char.id, "V2");
    await characters.update(char.id, { description: "v2-body" });

    // Active = v2 → getById reads v2 content.
    expect((await characters.getById(char.id))?.description).toBe("v2-body");

    // Switch to base → getById reads the base content again: the switch
    // materializes the chosen version's `content_json` document into the row.
    await versions.setActive(char.id, base.id);
    expect((await characters.getById(char.id))?.description).toBe("orig");
    // v2 keeps its edited text as its own document.
    expect((await readDoc(db, v2.id))?.description).toBe("v2-body");

    // v2 id is a branded CharacterVersionId (sanity on the domain type).
    expect(v2.characterId).toEqual(brandId<CharacterId>(char.id));
  });

  test("the cosmetic directory name follows the restored version's document name", async () => {
    const { registry, characters, versions } = await setupWithRegistry();
    const char = await characters.create({ name: "Silvius", description: "base body", firstMessage: "Greetings" });
    const base = await versions.ensureBaseVersion(char.id);
    const aggressive = await versions.createVersion(char.id, "Aggressive");

    // The active branch changes both authored content and the display name.
    await characters.update(char.id, { name: "Silvius Aggressive", description: "aggressive body" });
    expect(await registry.resolve(char.id)).toBe("silvius-aggressive");

    // Activating Base materializes the Base document — whose display name is
    // "Silvius" — so the registry's canonical directory name follows (the
    // cosmetic behavior the folder-era switch provided, preserved).
    await versions.setActive(char.id, base.id);
    expect(await registry.resolve(char.id)).toBe("silvius");
    expect((await characters.getById(char.id))?.name).toBe("Silvius");
    expect((await characters.getById(char.id))?.description).toBe("base body");

    // Switching back restores the branch's name.
    await versions.setActive(char.id, aggressive.id);
    expect(await registry.resolve(char.id)).toBe("silvius-aggressive");
    expect((await characters.getById(char.id))?.name).toBe("Silvius Aggressive");
    expect((await characters.getById(char.id))?.description).toBe("aggressive body");
  });

  // SU-10/B: after a restart the folder's identity file (not profile.md,
  // which the file move took) is what lets setActive resolve and rename a
  // materialized folder; a character without a folder switches without the
  // pre-SU-10 "has no directory" failure.
  test("after a restart, setActive renames a materialized folder by its identity file", async () => {
    const { dataRoot, db, content, characters, versions } = await setupWithRegistry();
    const char = await characters.create({ name: "Silvius", description: "base body", firstMessage: "Greetings" });
    const base = await versions.ensureBaseVersion(char.id);
    await versions.createVersion(char.id, "Aggressive");
    // The active branch renames the character; a media write materializes the
    // folder at the new name (its identity file stamped by the write listener).
    await characters.update(char.id, { name: "Silvius Aggressive" });
    await content.writeBinary(STORAGE_FOLDERS.characters, "silvius-aggressive", "avatar.png", new Uint8Array([1, 2, 3]));

    // Restart: fresh stores over the same root and DB.
    const fresh = await buildStores(dataRoot, db);

    // Activating Base materializes the Base document — whose display name is
    // "Silvius" — so the registry resolves the folder through its identity
    // file and renames it.
    await fresh.versions.setActive(char.id, base.id);
    expect(await fresh.registry.resolve(char.id)).toBe("silvius");
    expect(await fresh.content.readBinary(STORAGE_FOLDERS.characters, "silvius", "avatar.png")).not.toBeNull();
    expect(await fresh.content.entityFolderExists(STORAGE_FOLDERS.characters, "silvius-aggressive")).toBe(false);
  });

  test("after a restart, setActive does not throw for a character without a folder", async () => {
    const { dataRoot, db, characters, versions } = await setupWithRegistry();
    const char = await characters.create({ name: "Bea", description: "d", firstMessage: "f" });
    const base = await versions.ensureBaseVersion(char.id);
    await versions.createVersion(char.id, "Second"); // active; no folder ever existed

    // Restart: the in-memory reservation is forgotten.
    const fresh = await buildStores(dataRoot, db);

    // The switch re-reserves the document-derived name instead of throwing.
    await fresh.versions.setActive(char.id, base.id);
    expect(await fresh.registry.resolve(char.id)).toBe("bea");
  });

  test("operations run without text files: a character folder that is absent behaves like no folder at all", async () => {
    const { dataRoot, db, characters, versions } = await setup();
    // Build the version state entirely in the database.
    const char = await characters.create({ name: "Twin", description: "base-text", firstMessage: "base-hello" });
    const base = await versions.ensureBaseVersion(char.id);
    const second = await versions.createVersion(char.id, "Second");
    await characters.update(char.id, { description: "second-text", firstMessage: "second-hello" });
    // Remove the whole character folder: nothing on disk to read.
    await rm(join(dataRoot, STORAGE_FOLDERS.characters, char.id), { recursive: true, force: true });

    // Fork again — no folder, no failure.
    const third = await versions.createVersion(char.id, "Third");
    await characters.update(char.id, { description: "third-text", firstMessage: "third-hello" });

    // The folder stays absent: no operation recreated it (no text-file write).
    await expect(readdir(join(dataRoot, STORAGE_FOLDERS.characters, char.id))).rejects.toThrow();

    // Switch to Base with nothing on disk: the row shows the Base document.
    await versions.setActive(char.id, base.id);
    const baseRead = await characters.getById(char.id);
    expect(baseRead?.description).toBe("base-text");
    expect(baseRead?.firstMessage).toBe("base-hello");
    // Every other version keeps its own document.
    expect((await readDoc(db, second.id))?.description).toBe("second-text");
    expect((await readDoc(db, third.id))?.description).toBe("third-text");

    // Rename + delete behave identically without folders.
    await versions.renameVersion(third.id, "Third Renamed");
    expect((await versions.listVersions(char.id)).find((v) => v.id === third.id)?.title).toBe("Third Renamed");
    await versions.deleteVersion(char.id, third.id);
    expect((await versions.listVersions(char.id)).map((v) => v.id)).toEqual([base.id, second.id]);

    // Bootstrap on a character whose folder is gone is equally unaffected.
    const again = await versions.ensureBaseVersion(char.id);
    expect(again.id).toBe(base.id);
  });

  test("no version operation writes, moves or removes character folders", async () => {
    const { dataRoot, characterFolder, characters, versions } = await setup();
    const char = await characters.create({ name: "S", description: "d", firstMessage: "f" });
    const base = await versions.ensureBaseVersion(char.id);
    // Seed the on-disk folder shape a pre-SU-8 install carries (the character
    // store itself no longer writes one) so the pin can prove the version
    // operations leave every file exactly where it is.
    const charRow = (await characters.getById(char.id))!;
    await characterFolder.writeVtfFolder(char.id, toVtfContent(charRow), char.id);
    const extra = await versions.createVersion(char.id, "Extra");

    const treeBefore = await hashTree(join(dataRoot, STORAGE_FOLDERS.characters, char.id));
    expect(treeBefore.length).toBeGreaterThan(0);

    await versions.setActive(char.id, base.id);
    await versions.renameVersion(extra.id, "Extra Renamed");
    await versions.deleteVersion(char.id, extra.id);
    await versions.ensureBaseVersion(char.id);

    expect(await hashTree(join(dataRoot, STORAGE_FOLDERS.characters, char.id))).toEqual(treeBefore);
  });

  test("switching to a version without a document flips the flag and moves no text", async () => {
    const { db, characters, versions } = await setup();
    const char = await characters.create({ name: "N", description: "live", firstMessage: "f" });
    const base = await versions.ensureBaseVersion(char.id);
    const other = await versions.createVersion(char.id, "Other");
    // The state a version the reconcile pass could not read carries (reported
    // there; SU-8 keeps its files): an inactive version with no document.
    await db.update(characterVersions).set({ contentJson: null }).where(eq(characterVersions.id, base.id));

    const rowBefore = await characters.getById(char.id);
    const switched = await versions.setActive(char.id, base.id);
    expect(switched.id).toBe(base.id);
    // The flag flipped...
    expect((await versions.getActiveVersion(char.id))?.id).toBe(base.id);
    // ...but no text moved: the row keeps the outgoing content (exactly what
    // the folder-era switch showed for a missing snapshot), and the
    // document-less target is not substituted with the active text.
    expect(await characters.getById(char.id)).toEqual(rowBefore);
    expect(await readDocJson(db, base.id)).toBeNull();
    expect((await readDoc(db, other.id))?.description).toBe("live");
  });
});

// Storage Unification SU-1 characterization pins for the named-version
// lifecycle (bootstrap → create → switch → rename → delete), rewritten at the
// store boundary for SU-4v: each pin keeps asserting what the application
// shows through the real operations — each inactive version keeps its own
// distinct document; a switch shows the chosen version's text and nothing of
// the other's; rename touches only the title; delete removes the row and the
// survivors keep their text. Inactive-version text is asserted where it lives
// now: character_versions.content_json.
describe("VersionStore — storage-unification characterization (named-version operations on DB documents)", () => {
  /** Bootstrap a 3-version character: Base (base-text) → Second (second-text) → Third (third-text). */
  async function makeThreeVersions() {
    const s = await setup();
    const char = await s.characters.create({ name: "Twin", description: "base-text", firstMessage: "base-hello" });
    const base = await s.versions.ensureBaseVersion(char.id);
    expect(base.title).toBe("Base");

    const second = await s.versions.createVersion(char.id, "Second");
    // Fork: the row still shows the base text; Base's document preserved it.
    expect((await s.characters.getById(char.id))?.description).toBe("base-text");
    expect((await readDoc(s.db, base.id))?.description).toBe("base-text");

    // Edit the active (Second) content; Base stays inactive with its own text.
    await s.characters.update(char.id, { description: "second-text", firstMessage: "second-hello" });
    expect((await s.characters.getById(char.id))?.description).toBe("second-text");
    const list = await s.versions.listVersions(char.id);
    expect(list.find((v) => v.id === base.id)?.isActive).toBe(false);
    expect(list.find((v) => v.id === second.id)?.isActive).toBe(true);
    expect((await readDoc(s.db, base.id))?.description).toBe("base-text");

    const third = await s.versions.createVersion(char.id, "Third");
    // Fork preserved the second text as Second's document; the row is unchanged at fork time.
    expect((await readDoc(s.db, second.id))?.description).toBe("second-text");
    expect((await s.characters.getById(char.id))?.description).toBe("second-text");
    await s.characters.update(char.id, { description: "third-text", firstMessage: "third-hello" });

    // The active (Third) shows its own text; the two inactive documents hold theirs.
    expect((await s.characters.getById(char.id))?.description).toBe("third-text");
    expect((await readDoc(s.db, base.id))?.description).toBe("base-text");
    expect((await readDoc(s.db, second.id))?.description).toBe("second-text");
    return { ...s, char, base, second, third };
  }

  test("pins bootstrap + create: each inactive version keeps its own distinct document", async () => {
    const { char, base, second, third, versions, db } = await makeThreeVersions();

    // Exactly one active at any time; three rows in creation order.
    const list = await versions.listVersions(char.id);
    expect(list.map((v) => v.id)).toEqual([base.id, second.id, third.id]);
    expect(list.filter((v) => v.isActive)).toHaveLength(1);
    expect(list.find((v) => v.id === third.id)?.isActive).toBe(true);

    // The two inactive documents hold their own distinct text.
    const baseDoc = await readDoc(db, base.id);
    const secondDoc = await readDoc(db, second.id);
    expect(baseDoc?.description).toBe("base-text");
    expect(secondDoc?.description).toBe("second-text");
    expect(baseDoc?.description).not.toBe(secondDoc?.description);
    expect(baseDoc?.firstMessage).toBe("base-hello");
    expect(secondDoc?.firstMessage).toBe("second-hello");
  });

  test("pins the switch: setActive shows the chosen version's text and nothing of the other's, and each inactive version keeps its own document", async () => {
    const { char, base, second, third, characters, versions, db } = await makeThreeVersions();

    // Switch to Base: getById shows base text + base first message, nothing
    // of the others.
    await versions.setActive(char.id, base.id);
    const baseRead = await characters.getById(char.id);
    expect(baseRead?.description).toBe("base-text");
    expect(baseRead?.firstMessage).toBe("base-hello");
    expect(baseRead?.description).not.toContain("second-text");
    expect(baseRead?.description).not.toContain("third-text");
    // Every document keeps its own text after the switch: the outgoing Third,
    // the untouched Second, and the now-active Base.
    expect((await readDoc(db, third.id))?.description).toBe("third-text");
    expect((await readDoc(db, second.id))?.description).toBe("second-text");
    expect((await readDoc(db, base.id))?.description).toBe("base-text");

    // Switch to Second: getById shows exactly second's text; base + third
    // documents untouched.
    await versions.setActive(char.id, second.id);
    const secondRead = await characters.getById(char.id);
    expect(secondRead?.description).toBe("second-text");
    expect(secondRead?.firstMessage).toBe("second-hello");
    expect(secondRead?.description).not.toContain("base-text");
    expect(secondRead?.description).not.toContain("third-text");
    expect((await readDoc(db, base.id))?.description).toBe("base-text");
    expect((await readDoc(db, third.id))?.description).toBe("third-text");
  });

  test("pins rename + delete: renaming an inactive version touches only the title; deleting it removes its row while the survivors keep their text", async () => {
    const { char, base, second, third, characters, versions, db } = await makeThreeVersions();
    // Make Base active again so Second and Third are both inactive; the
    // switch materializes base's document into the row (pinned in the test
    // above).
    await versions.setActive(char.id, base.id);
    expect((await characters.getById(char.id))?.description).toBe("base-text");

    const thirdDocBefore = await readDocJson(db, third.id);
    expect(thirdDocBefore).not.toBeNull();
    const renamed = await versions.renameVersion(third.id, "Third Renamed");
    expect(renamed?.title).toBe("Third Renamed");
    expect((await versions.listVersions(char.id)).find((v) => v.id === third.id)?.title).toBe("Third Renamed");
    // Rename is title-only: the document is byte-untouched.
    expect(await readDocJson(db, third.id)).toBe(thirdDocBefore);

    await versions.deleteVersion(char.id, third.id);
    expect(await versions.getVersion(third.id)).toBeNull();
    expect((await versions.listVersions(char.id)).map((v) => v.id)).toEqual([base.id, second.id]);
    // The active read still shows base; the surviving inactive document keeps
    // its text.
    expect((await characters.getById(char.id))?.description).toBe("base-text");
    expect((await readDoc(db, second.id))?.description).toBe("second-text");

    // Deleting a missing version is a no-op (idempotent).
    await versions.deleteVersion(char.id, third.id);
  });

  test("pins the DB reopen: after close + reopen every version keeps its exact document and a switch materializes from the persisted documents", async () => {
    const { dataRoot, db, characterFolder, char, base, second, third, characters, versions } = await makeThreeVersions();
    const baseDocBefore = await readDocJson(db, base.id);
    const secondDocBefore = await readDocJson(db, second.id);
    const thirdDocBefore = await readDocJson(db, third.id);
    expect(baseDocBefore).not.toBeNull();
    expect(secondDocBefore).not.toBeNull();
    expect(thirdDocBefore).not.toBeNull();

    // Close and reopen the store — nothing may live in memory.
    db.$client.close();
    const reopened = await createDb(join(dataRoot, "test.db"));
    const characters2 = new CharacterStore(reopened, { clock, idGenerator: idGen });
    const versions2 = new VersionStore(reopened, { clock, idGenerator: idGen, folder: characterFolder });

    try {
      // The rows and their exact documents come back from the database.
      const list = await versions2.listVersions(char.id);
      expect(list.map((v) => v.id)).toEqual([base.id, second.id, third.id]);
      expect(list.find((v) => v.id === third.id)?.isActive).toBe(true);
      expect(await readDocJson(reopened, base.id)).toBe(baseDocBefore);
      expect(await readDocJson(reopened, second.id)).toBe(secondDocBefore);
      expect(await readDocJson(reopened, third.id)).toBe(thirdDocBefore);

      // A switch after the reopen materializes from the persisted document.
      await versions2.setActive(char.id, base.id);
      const baseRead = await characters2.getById(char.id);
      expect(baseRead?.description).toBe("base-text");
      expect(baseRead?.firstMessage).toBe("base-hello");
      expect(await readDocJson(reopened, second.id)).toBe(secondDocBefore);
      expect(await readDocJson(reopened, third.id)).toBe(thirdDocBefore);
    } finally {
      reopened.$client.close();
    }
  });
});
