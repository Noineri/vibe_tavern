import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb } from "../src/db-connection.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { CharacterStore } from "../src/stores/character-store.js";
import { CharacterFolder } from "../src/stores/character-folder.js";
import { CharacterDirectoryRegistry } from "../src/stores/character-directory-registry.js";
import { VersionStore } from "../src/stores/version-store.js";
import { toVtfContent } from "../src/stores/character-projection.js";
import { brandId, type CharacterId } from "@vibe-tavern/domain";

const CHARS = STORAGE_FOLDERS.characters;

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

async function setupWithRegistry() {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-versionstore-hrf4-test-"));
  const db = await createDb(join(dataRoot, "test.db"));
  const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
  const characterFolder = new CharacterFolder(content);
  const registry = new CharacterDirectoryRegistry(content);
  await registry.init();
  const characters = new CharacterStore(db, { folder: characterFolder, registry, clock, idGenerator: idGen });
  const versions = new VersionStore(db, { clock, idGenerator: idGen, folder: characterFolder, registry });
  return { dataRoot, db, content, characterFolder, registry, characters, versions };
}

// SU-4/C: the character store no longer writes the character's root folder —
// seed it (the on-disk shape the version snapshot/swap still moves until
// SU-4v) from the character's current row.
async function seedRoot(
  folder: CharacterFolder,
  characters: CharacterStore,
  charId: string,
): Promise<void> {
  const char = (await characters.getById(charId))!;
  await folder.writeVtfFolder(await characters.resolveFolderName(charId), toVtfContent(char), charId);
}

async function readProfile(dataRoot: string, charId: string, versionId?: string): Promise<string> {
  const rel = versionId ? join(charId, "versions", versionId, "profile.md") : join(charId, "profile.md");
  return Bun.file(join(dataRoot, CHARS, rel)).text();
}

async function readInstructions(dataRoot: string, charId: string, versionId?: string): Promise<string> {
  const rel = versionId
    ? join(charId, "versions", versionId, "instructions.json")
    : join(charId, "instructions.json");
  return Bun.file(join(dataRoot, CHARS, rel)).text();
}

/** The primary greeting (`g_0000.md`) holds the former FIRST MESSAGE verbatim. */
async function readGreeting(dataRoot: string, charId: string): Promise<string> {
  return Bun.file(join(dataRoot, CHARS, charId, "greetings", "g_0000.md")).text();
}

async function folderExists(_dataRoot: string, _charId: string, _versionId: string): Promise<boolean> {
  try {
    const dir = await readdir(join(_dataRoot, CHARS, _charId, "versions", _versionId));
    return dir.length > 0;
  } catch {
    return false;
  }
}

describe("VersionStore (VTF Phase 3)", () => {
  test("ensureBaseVersion materializes an active Base from the root (idempotent)", async () => {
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

  test("createVersion branches: current root is preserved, new version is active, root unchanged", async () => {
    const { characterFolder, characters, versions, dataRoot } = await setup();
    const char = await characters.create({ name: "Elena", description: "calm", firstMessage: "Hello" });
    await versions.ensureBaseVersion(char.id);
    // SU-4/C: the store writes no root folder — seed the branch root.
    await seedRoot(characterFolder, characters, char.id);

    const beforeBranch = await readProfile(dataRoot, char.id);

    const v2 = await versions.createVersion(char.id, "Aggressive");
    expect(v2.isActive).toBe(true);
    expect(v2.title).toBe("Aggressive");

    const list = await versions.listVersions(char.id);
    expect(list).toHaveLength(2);
    // Exactly one active.
    expect(list.filter((v) => v.isActive)).toHaveLength(1);

    // Root content unchanged at branch time (new version = identical copy).
    expect(await readProfile(dataRoot, char.id)).toBe(beforeBranch);
    // The old active (Base) is preserved as a snapshot folder.
    const base = list.find((v) => v.title === "Base")!;
    expect(await folderExists(dataRoot, char.id, base.id)).toBe(true);
    expect(await readProfile(dataRoot, char.id, base.id)).toBe(beforeBranch);
  });

  test("setActive swaps folders round-trip: edit active → switch → switch back preserves snapshot byte-identical", async () => {
    const { characterFolder, characters, versions, dataRoot } = await setup();
    const char = await characters.create({
      name: "Silvius",
      description: "base body",
      firstMessage: "Greetings",
    });
    await versions.ensureBaseVersion(char.id);
    await seedRoot(characterFolder, characters, char.id);
    const baseList = await versions.listVersions(char.id);
    const baseId = baseList[0].id;

    const aggressive = await versions.createVersion(char.id, "Aggressive");
    // Root now reflects the new (aggressive) active version. Edit it.
    await characters.update(char.id, { description: "AGGRESSIVE EDIT" });
    // SU-4/C: the row edit no longer rewrites the root — re-seed it so the
    // snapshot below carries the edit.
    await seedRoot(characterFolder, characters, char.id);
    const editedProfile = await readProfile(dataRoot, char.id);
    expect(editedProfile).toContain("AGGRESSIVE EDIT");
    const editedInstructions = await readInstructions(dataRoot, char.id);

    // Switch back to Base: aggressive edits must be snapshotted, base restored.
    await versions.setActive(char.id, baseId);
    expect(await readProfile(dataRoot, char.id)).toContain("base body");
    // Aggressive snapshot preserved byte-identical at versions/{aggressive}/.
    expect(await readProfile(dataRoot, char.id, aggressive.id)).toBe(editedProfile);
    expect(await readInstructions(dataRoot, char.id, aggressive.id)).toBe(editedInstructions);

    // Switch to Aggressive again: root reflects aggressive edits, base preserved.
    await versions.setActive(char.id, aggressive.id);
    expect(await readProfile(dataRoot, char.id)).toBe(editedProfile);

    // Switch back to Base once more: base still byte-identical (no drift).
    await versions.setActive(char.id, baseId);
    expect(await readProfile(dataRoot, char.id)).toContain("base body");
    const baseSnapshotAfter = await readProfile(dataRoot, char.id, baseId);
    // After switching to base, root == base; and aggressive snapshot intact.
    expect(await readProfile(dataRoot, char.id, aggressive.id)).toBe(editedProfile);
    expect(baseSnapshotAfter).toContain("base body");
  });

  test("setActive is a no-op when the target is already active", async () => {
    const { dataRoot, characterFolder, characters, versions } = await setup();
    const char = await characters.create({ name: "N", description: "d", firstMessage: "f" });
    await seedRoot(characterFolder, characters, char.id);
    const base = await versions.ensureBaseVersion(char.id);
    await characters.update(char.id, { description: "edited-root" });
    // SU-4/C: re-seed so the root carries the row edit the snapshot guards.
    await seedRoot(characterFolder, characters, char.id);
    const profileBefore = await readProfile(dataRoot, char.id);

    const snapshotSpy = spyOn(characterFolder, "snapshotToVersion");
    const restoreSpy = spyOn(characterFolder, "restoreFromVersion");
    try {
      const result = await versions.setActive(char.id, base.id);
      expect(result.id).toBe(base.id);
      expect(snapshotSpy).not.toHaveBeenCalled();
      expect(restoreSpy).not.toHaveBeenCalled();
      expect(await folderExists(dataRoot, char.id, base.id)).toBe(false);
      expect(await readProfile(dataRoot, char.id)).toBe(profileBefore);
      expect((await versions.listVersions(char.id))).toHaveLength(1);
    } finally {
      snapshotSpy.mockRestore();
      restoreSpy.mockRestore();
    }
  });

  test("setActive throws when the version belongs to a different character", async () => {
    const { characters, versions } = await setup();
    const a = await characters.create({ name: "A", description: "a", firstMessage: "a" });
    const b = await characters.create({ name: "B", description: "b", firstMessage: "b" });
    const baseB = await versions.ensureBaseVersion(b.id);
    await expect(versions.setActive(a.id, baseB.id)).rejects.toThrow(/does not belong/);
  });

  test("deleteVersion refuses the active version, removes non-active folder + row", async () => {
    const { characterFolder, characters, versions, dataRoot } = await setup();
    const char = await characters.create({ name: "C", description: "d", firstMessage: "f" });
    await versions.ensureBaseVersion(char.id);
    // SU-4/C: seed the root so the branch below snapshots a real Base folder.
    await seedRoot(characterFolder, characters, char.id);
    const extra = await versions.createVersion(char.id, "Extra");
    // Extra is now active; Base is non-active.
    const list = await versions.listVersions(char.id);
    const base = list.find((v) => v.title === "Base")!;

    // Deleting the active version is refused.
    await expect(versions.deleteVersion(char.id, extra.id)).rejects.toThrow(/active/);

    // Deleting the non-active Base removes its folder + row.
    expect(await folderExists(dataRoot, char.id, base.id)).toBe(true);
    await versions.deleteVersion(char.id, base.id);
    expect(await folderExists(dataRoot, char.id, base.id)).toBe(false);
    expect((await versions.listVersions(char.id))).toHaveLength(1);

    // Idempotent: deleting a missing version is a no-op.
    await versions.deleteVersion(char.id, base.id);
  });

  test("renameVersion updates the title without touching content", async () => {
    const { characterFolder, characters, versions, dataRoot } = await setup();
    const char = await characters.create({ name: "R", description: "d", firstMessage: "f" });
    const base = await versions.ensureBaseVersion(char.id);
    await seedRoot(characterFolder, characters, char.id);
    const profileBefore = await readProfile(dataRoot, char.id);
    const instructionsBefore = await readInstructions(dataRoot, char.id);

    const renamed = await versions.renameVersion(base.id, "Renamed Base");
    expect(renamed?.title).toBe("Renamed Base");
    // Full profile and instructions files stay byte-identical.
    expect(await readProfile(dataRoot, char.id)).toBe(profileBefore);
    expect(await readInstructions(dataRoot, char.id)).toBe(instructionsBefore);
    // renameVersion of a missing version returns null.
    expect(await versions.renameVersion("charver_does_not_exist", "x")).toBeNull();
  });

  test("createVersion bootstraps an implicit Base when the character has no versions yet", async () => {
    const { characters, versions } = await setup();
    const char = await characters.create({ name: "Fresh", description: "d", firstMessage: "f" });
    // No ensureBaseVersion call — createVersion must bootstrap internally.
    const v = await versions.createVersion(char.id, "Branch 1");
    const list = await versions.listVersions(char.id);
    expect(list).toHaveLength(2);
    expect(list.some((x) => x.title === "Base")).toBe(true);
    expect(v.isActive).toBe(true);
  });

  test("getById reflects the active version after a switch (the switch materializes the restored document set into the row)", async () => {
    const { characterFolder, dataRoot, characters, versions } = await setup();
    const char = await characters.create({ name: "V", description: "orig", firstMessage: "f" });
    await versions.ensureBaseVersion(char.id);
    await seedRoot(characterFolder, characters, char.id);
    const v2 = await versions.createVersion(char.id, "V2");
    await characters.update(char.id, { description: "v2-body" });
    // SU-4/C: re-seed so the root carries the row edit the switch snapshots.
    await seedRoot(characterFolder, characters, char.id);

    const baseList = await versions.listVersions(char.id);
    const baseId = baseList.find((v) => v.title === "Base")!.id;

    // Active = v2 → getById reads v2 content, and the root folder holds it too.
    const activeV2 = await characters.getById(char.id);
    expect(activeV2?.description).toBe("v2-body");
    expect(await readProfile(dataRoot, char.id)).toContain("v2-body");

    // Switch to base → getById reads base content again (SU-4/A: the row is the
    // display source, so setActive materializes the restored document set into
    // it — transitionally from the restored root folder; SU-4v re-sources that
    // from character_versions.content_json). The v2 snapshot keeps its edited
    // text at the folder lens.
    await versions.setActive(char.id, baseId);
    const activeBase = await characters.getById(char.id);
    expect(activeBase?.description).toBe("orig");
    expect(await readProfile(dataRoot, char.id)).toContain("orig");
    expect(await readProfile(dataRoot, char.id, v2.id)).toContain("v2-body");

    // v2 id is a branded CharacterVersionId (sanity on the domain type).
    expect(v2.characterId).toEqual(brandId<CharacterId>(char.id));
  });

  test("version snapshots remain reachable and basename follows the restored version name", async () => {
    const { dataRoot, characterFolder, content, registry, characters, versions } = await setupWithRegistry();
    const char = await characters.create({
      name: "Silvius",
      description: "base body",
      firstMessage: "Greetings",
    });
    const base = await versions.ensureBaseVersion(char.id);
    await seedRoot(characterFolder, characters, char.id);
    const aggressive = await versions.createVersion(char.id, "Aggressive");

    // The active branch changes both authored content and the display name.
    await characters.update(char.id, {
      name: "Silvius Aggressive",
      description: "aggressive body",
    });
    // SU-4/C: re-seed the (renamed) root so it carries the branch's content.
    await seedRoot(characterFolder, characters, char.id);
    expect(await registry.resolve(char.id)).toBe("silvius-aggressive");

    // Activating Base restores profile.name="Silvius", so VersionStore must
    // move the ENTIRE directory (including the aggressive snapshot) accordingly.
    await versions.setActive(char.id, base.id);
    expect(await registry.resolve(char.id)).toBe("silvius");
    expect(await content.entityFolderExists(CHARS, "silvius-aggressive")).toBe(false);
    // The restored Base content is what the character read shows AND what sits
    // at the root of the renamed directory (both lenses).
    expect((await characters.getById(char.id))?.name).toBe("Silvius");
    expect((await characters.getById(char.id))?.description).toBe("base body");
    const baseRoot = await readProfile(dataRoot, "silvius");
    expect(baseRoot).toContain("name: Silvius");
    expect(baseRoot).toContain("base body");
    expect(await readProfile(dataRoot, "silvius", aggressive.id)).toContain("aggressive body");

    // Switching back restores the branch's changed name, renames the directory
    // again, and preserves the Base snapshot under the moved tree.
    await versions.setActive(char.id, aggressive.id);
    expect(await registry.resolve(char.id)).toBe("silvius-aggressive");
    expect(await content.entityFolderExists(CHARS, "silvius")).toBe(false);
    expect((await characters.getById(char.id))?.name).toBe("Silvius Aggressive");
    expect((await characters.getById(char.id))?.description).toBe("aggressive body");
    const aggressiveRoot = await readProfile(dataRoot, "silvius-aggressive");
    expect(aggressiveRoot).toContain("Silvius Aggressive");
    expect(aggressiveRoot).toContain("aggressive body");
    expect(await readProfile(dataRoot, "silvius-aggressive", base.id)).toContain("base body");
  });
});

// Storage Unification SU-1 characterization pins for the named-version
// lifecycle (bootstrap → create → switch → rename → delete). Each pin is
// green on arrival by design — it pins what VersionStore + getById SHOW
// today, so Waves 3–4 can prove nothing visible changed when version text
// moves into the DB. Inactive-version text is asserted where it lives today:
// data/characters/<id>/versions/<vid>/.
describe("VersionStore — storage-unification characterization (pins today's named-version operations)", () => {
  /** Bootstrap a 3-version character: Base (base-text) → Second (second-text) → Third (third-text). */
  async function makeThreeVersions() {
    const s = await setup();
    const char = await s.characters.create({ name: "Twin", description: "base-text", firstMessage: "base-hello" });
    // SU-4/C: seed the root folder the version snapshots/swap still move.
    await seedRoot(s.characterFolder, s.characters, char.id);
    const base = await s.versions.ensureBaseVersion(char.id);
    expect(base.title).toBe("Base");

    const second = await s.versions.createVersion(char.id, "Second");
    // Fork: root still shows the base text; Base's text is preserved under versions/<baseId>/.
    expect((await s.characters.getById(char.id))?.description).toBe("base-text");
    expect(await readProfile(s.dataRoot, char.id, base.id)).toContain("base-text");

    // Edit the active (Second) content at the root; Base stays inactive with its own text.
    await s.characters.update(char.id, { description: "second-text", firstMessage: "second-hello" });
    await seedRoot(s.characterFolder, s.characters, char.id); // the row edit no longer rewrites the root
    expect((await s.characters.getById(char.id))?.description).toBe("second-text");
    let list = await s.versions.listVersions(char.id);
    expect(list.find((v) => v.id === base.id)?.isActive).toBe(false);
    expect(list.find((v) => v.id === second.id)?.isActive).toBe(true);
    expect(await readProfile(s.dataRoot, char.id, base.id)).toContain("base-text");

    const third = await s.versions.createVersion(char.id, "Third");
    // Fork snapshots the current (second) text into versions/<secondId>/; the root is unchanged at fork time.
    expect(await readProfile(s.dataRoot, char.id, second.id)).toContain("second-text");
    expect((await s.characters.getById(char.id))?.description).toBe("second-text");
    await s.characters.update(char.id, { description: "third-text", firstMessage: "third-hello" });
    await seedRoot(s.characterFolder, s.characters, char.id); // the row edit no longer rewrites the root

    // The active (Third) shows its own text; the two inactive folders hold theirs.
    expect((await s.characters.getById(char.id))?.description).toBe("third-text");
    expect(await readProfile(s.dataRoot, char.id)).toContain("third-text");
    expect(await readProfile(s.dataRoot, char.id, base.id)).toContain("base-text");
    expect(await readProfile(s.dataRoot, char.id, second.id)).toContain("second-text");
    return { ...s, char, base, second, third };
  }

  test("pins today's bootstrap + create: each inactive version keeps its own distinct text under data/characters/<id>/versions/<vid>/", async () => {
    const { char, base, second, third, versions, dataRoot } = await makeThreeVersions();

    // Exactly one active at any time; three rows in creation order.
    const list = await versions.listVersions(char.id);
    expect(list.map((v) => v.id)).toEqual([base.id, second.id, third.id]);
    expect(list.filter((v) => v.isActive)).toHaveLength(1);
    expect(list.find((v) => v.id === third.id)?.isActive).toBe(true);

    // The two inactive snapshots hold their own distinct text on disk.
    expect(await readProfile(dataRoot, char.id, base.id)).toContain("base-text");
    expect(await readProfile(dataRoot, char.id, base.id)).not.toContain("second-text");
    expect(await readProfile(dataRoot, char.id, second.id)).toContain("second-text");
    expect(await readProfile(dataRoot, char.id, second.id)).not.toContain("base-text");
  });

  test("pins the switch: setActive shows the chosen version's text (materialized into the row) and nothing of the other's, and each inactive folder keeps its own text after the switch", async () => {
    const { char, base, second, third, characters, versions, dataRoot } = await makeThreeVersions();

    // Switch to Base: getById shows base text + base first message, nothing of
    // the others. SU-4/A: the row is the display source, so the switch
    // materializes the restored document set into it (transitionally from the
    // restored root folder; SU-4v re-sources it from content_json).
    await versions.setActive(char.id, base.id);
    const baseRead = await characters.getById(char.id);
    expect(baseRead?.description).toBe("base-text");
    expect(baseRead?.firstMessage).toBe("base-hello");
    expect(baseRead?.description).not.toContain("second-text");
    expect(baseRead?.description).not.toContain("third-text");
    // The same document set sits at the root (the folder lens).
    const baseRoot = await readProfile(dataRoot, char.id);
    expect(baseRoot).toContain("base-text");
    expect(baseRoot).not.toContain("second-text");
    expect(baseRoot).not.toContain("third-text");
    expect(await readGreeting(dataRoot, char.id)).toContain("base-hello");
    // The switch snapshotted the outgoing root (third-text) into its slot, and
    // every inactive folder keeps its own text afterwards.
    expect(await readProfile(dataRoot, char.id, second.id)).toContain("second-text");
    expect(await readProfile(dataRoot, char.id, third.id)).toContain("third-text");

    // Switch to Second: getById shows exactly second's text; base + third folders untouched.
    await versions.setActive(char.id, second.id);
    const secondRead = await characters.getById(char.id);
    expect(secondRead?.description).toBe("second-text");
    expect(secondRead?.firstMessage).toBe("second-hello");
    expect(secondRead?.description).not.toContain("base-text");
    expect(secondRead?.description).not.toContain("third-text");
    const secondRoot = await readProfile(dataRoot, char.id);
    expect(secondRoot).toContain("second-text");
    expect(secondRoot).not.toContain("base-text");
    expect(secondRoot).not.toContain("third-text");
    expect(await readGreeting(dataRoot, char.id)).toContain("second-hello");
    expect(await readProfile(dataRoot, char.id, base.id)).toContain("base-text");
    expect(await readProfile(dataRoot, char.id, third.id)).toContain("third-text");
  });

  test("pins today's rename + delete: renaming an inactive version touches only the title; deleting it removes its folder and row while the others keep their text", async () => {
    const { char, base, second, third, characters, versions, dataRoot } = await makeThreeVersions();
    // Make Base active again so Second and Third are both inactive; the switch
    // materializes base's content into the row (pinned in the test above).
    await versions.setActive(char.id, base.id);
    expect((await characters.getById(char.id))?.description).toBe("base-text");
    expect(await readProfile(dataRoot, char.id)).toContain("base-text");

    const renamed = await versions.renameVersion(third.id, "Third Renamed");
    expect(renamed?.title).toBe("Third Renamed");
    expect((await versions.listVersions(char.id)).find((v) => v.id === third.id)?.title).toBe("Third Renamed");
    // Rename is title-only: the snapshot text is byte-untouched.
    expect(await readProfile(dataRoot, char.id, third.id)).toContain("third-text");

    await versions.deleteVersion(char.id, third.id);
    expect(await folderExists(dataRoot, char.id, third.id)).toBe(false);
    expect((await versions.listVersions(char.id)).map((v) => v.id)).toEqual([base.id, second.id]);
    // The active read still shows base (row + root lenses); the surviving
    // inactive folder keeps its text.
    expect((await characters.getById(char.id))?.description).toBe("base-text");
    expect(await readProfile(dataRoot, char.id)).toContain("base-text");
    expect(await readProfile(dataRoot, char.id, second.id)).toContain("second-text");

    // Deleting a missing version is a no-op (idempotent).
    await versions.deleteVersion(char.id, third.id);
  });
});
