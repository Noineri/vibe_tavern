import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";

import { createDb } from "../src/db-connection.js";
import { characters as charactersTable } from "../src/db-schema.js";
import { runBootDataPasses } from "../src/boot-data-passes.js";
import { reconcileStorageIntoDb } from "../src/storage-reconcile.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { CharacterStore } from "../src/stores/character-store.js";
import { CharacterFolder } from "../src/stores/character-folder.js";
import { CharacterDirectoryRegistry } from "../src/stores/character-directory-registry.js";
import { toVtfContent } from "../src/stores/character-projection.js";

// SU-3/B: the start-up wiring of the storage reconcile pass. runBootDataPasses
// runs the pass ONLY when the caller (the server's restore-point gate) hands it
// the storageReconcile option — plain data, so packages/db never imports
// services/api. Fixtures ride the template-backed createDb on vt- roots.
// SU-8/A: the retired-file move rides the same gated block, after the
// reconcile — the two pins at the bottom hold that wiring (a dropped move
// call or an option-less run both fail them).

const FIXED_NOW = "2026-06-15T00:00:00.000Z";
let counter = 0;
const idGen = { next: (prefix: string) => `${prefix}_su3b_${++counter}` };
const fixedClock = { now: () => FIXED_NOW };

interface Fixture {
  root: string;
  db: Awaited<ReturnType<typeof createDb>>;
  charId: string;
  /** The on-disk directory name (captured before any pass can move the text away). */
  dir: string;
}

async function makeFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "vt-su3b-passes-"));
  const db = await createDb(join(root, "vibe-tavern.db"));
  const content = new ContentStore({ fileStore: createFileStore(root) });
  const folder = new CharacterFolder(content);
  const registry = new CharacterDirectoryRegistry(content);
  await registry.init();
  const characters = new CharacterStore(db, { folder, registry, clock: fixedClock, idGenerator: idGen });
  const char = await characters.create({ name: "Wired Char", description: "store text", firstMessage: "hi" });
  const dir = (await registry.resolve(char.id)) as string;
  await folder.writeVtfFolder(dir, { ...toVtfContent(char), description: "folder text" }, char.id);
  return { root, db, charId: char.id, dir };
}

function reconcileMarkers(db: Awaited<ReturnType<typeof createDb>>): string[] {
  return (db.$client.prepare("SELECT name FROM app_data_migrations").all() as Array<{ name: string }>).map((r) => r.name);
}

describe("boot data passes: the storage reconcile wiring (SU-3/B)", () => {
  test("without the option the reconcile pass never runs", async () => {
    const fixture = await makeFixture();
    await runBootDataPasses(fixture.db.$client);
    expect(reconcileMarkers(fixture.db)).not.toContain("storage_reconcile_v1");
    const row = await fixture.db.select().from(charactersTable).where(eq(charactersTable.id, fixture.charId)).get();
    expect(row?.description).toBe("store text"); // the folder's text was NOT imported
  });

  test("with storageReconcile the pass runs and lands the completion marker", async () => {
    const fixture = await makeFixture();
    await runBootDataPasses(fixture.db.$client, { storageReconcile: { dataDir: fixture.root } });
    expect(reconcileMarkers(fixture.db)).toContain("storage_reconcile_v1");
    const row = await fixture.db.select().from(charactersTable).where(eq(charactersTable.id, fixture.charId)).get();
    expect(row?.description).toBe("folder text"); // the folder's text was imported
  });

  test("a wired run after an interrupted reconcile completes it without overwriting settled items", async () => {
    const fixture = await makeFixture();
    // A start that crashes mid-pass: the first committed item survives, the
    // completion marker does not exist.
    const interrupted = reconcileStorageIntoDb({
      sqlite: fixture.db.$client,
      dataDir: fixture.root,
      crashAfterItemCommit: (itemKey) => {
        if (itemKey === `character:${fixture.charId}`) throw new Error("simulated crash mid-pass");
      },
    });
    await expect(interrupted).rejects.toThrow("simulated crash mid-pass");
    expect(reconcileMarkers(fixture.db)).not.toContain("storage_reconcile_v1");
    // The app edits the imported row between the crash and the next start.
    await fixture.db
      .update(charactersTable)
      .set({ description: "user edit after import" })
      .where(eq(charactersTable.id, fixture.charId))
      .run();
    // The next start's wired run completes the pass; the settled item is never
    // re-imported over the later edit.
    await runBootDataPasses(fixture.db.$client, { storageReconcile: { dataDir: fixture.root } });
    expect(reconcileMarkers(fixture.db)).toContain("storage_reconcile_v1");
    const row = await fixture.db.select().from(charactersTable).where(eq(charactersTable.id, fixture.charId)).get();
    expect(row?.description).toBe("user edit after import");
  });

  test("a second wired run changes nothing", async () => {
    const fixture = await makeFixture();
    await runBootDataPasses(fixture.db.$client, { storageReconcile: { dataDir: fixture.root } });
    const before = fixture.db.$client.prepare("SELECT * FROM characters ORDER BY id").all();
    await runBootDataPasses(fixture.db.$client, { storageReconcile: { dataDir: fixture.root } });
    const after = fixture.db.$client.prepare("SELECT * FROM characters ORDER BY id").all();
    expect(after).toEqual(before);
    expect(reconcileMarkers(fixture.db)).toContain("storage_reconcile_v1");
  });

  test("the wired run reports unresolved copies through the boot log without file text", async () => {
    // The malformed shape needs the id-named folder (the audit fixture's
    // form): an HRF-named folder with a broken profile.md is unreachable for
    // the registry and counts as no-folder, not malformed.
    const root = await mkdtemp(join(tmpdir(), "vt-su3b-malformed-"));
    const db = await createDb(join(root, "vibe-tavern.db"));
    db.insert(charactersTable).values({
      id: "char_su3b_malformed",
      name: "Malformed Char",
      description: "junk",
      firstMessage: "hi",
      alternateGreetingsJson: "[]",
      extensionsJson: "{}",
      tagsJson: "[]",
      status: "active",
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    }).run();
    await mkdir(join(root, STORAGE_FOLDERS.characters, "char_su3b_malformed", "profile.md"), { recursive: true });
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (message: unknown) => {
      logs.push(String(message));
    };
    try {
      await runBootDataPasses(db.$client, { storageReconcile: { dataDir: root } });
    } finally {
      console.log = originalLog;
    }
    expect(reconcileMarkers(db)).toContain("storage_reconcile_v1"); // the marker lands despite the unresolved copy
    expect(logs.some((line) => line.includes("not reconciled") && line.includes("characters/char_su3b_malformed"))).toBe(true);
    expect(logs.some((line) => line.includes(root))).toBe(false); // relative paths only
    expect(logs.some((line) => line.includes("junk") || line.includes("Malformed Char"))).toBe(false);
  });

  test("the wired run moves the retired files after the reconcile completes (SU-8)", async () => {
    const fixture = await makeFixture();
    await runBootDataPasses(fixture.db.$client, { storageReconcile: { dataDir: fixture.root } });
    expect(reconcileMarkers(fixture.db)).toContain("storage_file_move_v1");
    // The reconciled folder's text moved into a dated pre-unification backup
    // folder (the pass dates it from the wall clock — the folder name is
    // read from disk, not assumed from the test's clock).
    const dir = fixture.dir;
    expect(await Bun.file(join(fixture.root, STORAGE_FOLDERS.characters, dir, "profile.md")).exists()).toBe(false);
    const backupsDir = join(fixture.root, "backups");
    const entries = await readdir(backupsDir);
    const moveFolders = entries.filter((name) => name.startsWith("pre-unification-"));
    expect(moveFolders).toHaveLength(1);
    expect(await Bun.file(join(backupsDir, moveFolders[0], STORAGE_FOLDERS.characters, dir, "profile.md")).exists()).toBe(true);
  });

  test("without the option the file move never runs and creates no backup folder (SU-8)", async () => {
    const fixture = await makeFixture();
    // The exposure state: a database whose reconcile COMPLETED, opened by a
    // caller that passes no option (a script or diagnostic store open). The
    // reconcile marker is seeded raw (the journal-cut helper's seeding form);
    // under a broken option gate the move pass would run on it and land its
    // own marker — which is exactly what this pin refuses.
    fixture.db.$client
      .prepare("INSERT INTO app_data_migrations (name, applied_at) VALUES ('storage_reconcile_v1', ?)")
      .run(FIXED_NOW);
    await runBootDataPasses(fixture.db.$client);
    expect(reconcileMarkers(fixture.db)).not.toContain("storage_file_move_v1");
    const backupsDir = join(fixture.root, "backups");
    expect(await readdir(backupsDir).catch(() => [] as string[])).toEqual([]);
    expect(await Bun.file(join(fixture.root, STORAGE_FOLDERS.characters, fixture.dir, "profile.md")).exists()).toBe(true);
  });
});
