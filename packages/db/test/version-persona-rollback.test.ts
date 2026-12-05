import { describe, test, expect } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";

import { createDb, type AppDb } from "../src/db-connection.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { characterVersions } from "../src/db-schema.js";
import { CharacterFolder } from "../src/stores/character-folder.js";
import { CharacterStore } from "../src/stores/character-store.js";
import { VersionStore } from "../src/stores/version-store.js";
import { PersonaStore } from "../src/stores/persona-store.js";
import { toVtfContent } from "../src/stores/character-projection.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

// ASYNC_TRANSACTION_AUDIT fix-step 5 (version + persona single-selection):
// pins the version and persona single-selection writes are truly SYNCHRONOUS
// bun:sqlite transaction callbacks AND carries the validate-before-clear
// change the audit names for persona setDefault (a stale id used to clear
// every default flag then update zero rows without throwing — leaving NO
// persona as default). The SU-4v switch test below pins the same synchronous
// shape for the whole switch transaction: a failure after the first write
// rolls the documents, the row materialization and the flag flip back whole.

// ─── Test harness ────────────────────────────────────────────────────────────

let counter = 0;
const clock: StoreClock = { now: () => `2026-07-22T00:00:${String((counter++ % 60)).padStart(2, "0")}.000Z` };
const idGen: StoreIdGenerator = { next: (prefix) => `${prefix}_arb_${++counter}` };

async function setupVersion() {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-ver-rollback-"));
  const db = await createDb(join(dataRoot, "test.db"));
  const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
  const folder = new CharacterFolder(content);
  const characters = new CharacterStore(db, { folder, clock, idGenerator: idGen });
  const versions = new VersionStore(db, { clock, idGenerator: idGen, folder });
  return { dataRoot, db, folder, characters, versions };
}

/** The version's own document — the raw `character_versions.content_json` column. */
async function readDocJson(db: AppDb, versionId: string): Promise<string | null> {
  const row = await db
    .select({ doc: characterVersions.contentJson })
    .from(characterVersions)
    .where(eq(characterVersions.id, versionId))
    .get();
  return row?.doc ?? null;
}

/** Recursive [relativePath → text] snapshot — the byte-identity proof that no file moved. Explicitly sorted (no readdir-order assumption). */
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

async function setupPersona() {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-pers-rollback-"));
  const db = await createDb(join(dataRoot, "test.db"));
  const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
  const store = new PersonaStore(db, { content, clock, idGenerator: idGen });
  return { db, store };
}

// ─── Version store ───────────────────────────────────────────────────────────

describe("VersionStore synchronous-transaction rollback (ASYNC_TRANSACTION_AUDIT step 5)", () => {
  test("createVersion preserves the prior active version when the insert fails after the clear", async () => {
    const { db, characters, versions } = await setupVersion();
    const char = await characters.create({ name: "Aria", description: "mage", firstMessage: "Hi" });
    const v1 = await versions.createVersion(char.id, "Base");
    const v2 = await versions.createVersion(char.id, "v2");
    expect((await versions.getActiveVersion(char.id))?.id).toBe(v2.id);

    // Fail any further INSERT on character_versions — the tx clears the active
    // flag first, THEN inserts; the insert abort must roll the clear back too.
    db.run(sql`CREATE TRIGGER fail_ver_insert BEFORE INSERT ON character_versions BEGIN SELECT RAISE(ABORT, 'injected ver boom'); END`);

    await expect(versions.createVersion(char.id, "v3")).rejects.toThrow("injected ver boom");

    // v2 still active (the clear rolled back); no v3 row landed.
    expect((await versions.getActiveVersion(char.id))?.id).toBe(v2.id);
    const all = await versions.listVersions(char.id);
    expect(all.find((v) => v.title === "v3")).toBeUndefined();
  });

  // STORAGE_UNIFICATION_PLAN SU-4v: the switch is ONE synchronous transaction
  // — outgoing document snapshot, active-character materialization, flag flip
  // — so a failure after the first write changes neither version's text, the
  // row, the flags, nor any file.
  test("a transactional failure in the middle of a switch changes neither version's text, the row, the flags, nor any file", async () => {
    const { dataRoot, db, folder, characters, versions } = await setupVersion();
    const char = await characters.create({ name: "Aria", description: "live", firstMessage: "Hi" });
    const base = await versions.ensureBaseVersion(char.id);
    const other = await versions.createVersion(char.id, "Other");
    await characters.update(char.id, { description: "other-body" });
    // Seed the folder shape a pre-SU-8 install carries so the pin can also
    // prove a failed switch moves no file (the store itself writes none).
    const seeded = (await characters.getById(char.id))!;
    await folder.writeVtfFolder(char.id, toVtfContent(seeded), char.id);

    const rowBefore = await characters.getById(char.id);
    const baseDocBefore = await readDocJson(db, base.id);
    const otherDocBefore = await readDocJson(db, other.id);
    const treeBefore = await hashTree(join(dataRoot, STORAGE_FOLDERS.characters, char.id));
    expect(treeBefore.length).toBeGreaterThan(0);

    // Fail the switch's SECOND write — the active-character materialization
    // (the first write inside the switch transaction is the outgoing
    // version's document snapshot).
    db.run(sql`CREATE TRIGGER fail_switch_materialize BEFORE UPDATE ON characters
      BEGIN SELECT RAISE(ABORT, 'injected switch boom'); END`);

    await expect(versions.setActive(char.id, base.id)).rejects.toThrow("injected switch boom");

    // Atomic: the flag never flipped, no document moved, the row is
    // unchanged, and no file on disk moved.
    expect((await versions.getActiveVersion(char.id))?.id).toBe(other.id);
    expect(await characters.getById(char.id)).toEqual(rowBefore);
    expect(await readDocJson(db, base.id)).toBe(baseDocBefore);
    expect(await readDocJson(db, other.id)).toBe(otherDocBefore);
    expect(await hashTree(join(dataRoot, STORAGE_FOLDERS.characters, char.id))).toEqual(treeBefore);
    // The document lens is real: the failed switch left actual documents in
    // place (not a pair of nulls comparing equal to each other).
    expect(await readDocJson(db, base.id)).not.toBeNull();
  });
});

// ─── Persona store ───────────────────────────────────────────────────────────

describe("PersonaStore synchronous-transaction rollback + validate-before-clear (ASYNC_TRANSACTION_AUDIT step 5)", () => {
  test("setDefault on a stale id throws and preserves the currently-default persona", async () => {
    const { store } = await setupPersona();
    const a = await store.create({ name: "A", description: "" });
    await store.create({ name: "B", description: "" });
    await store.setDefault(a.id);
    expect((await store.getDefault())?.id).toBe(a.id);

    // Stale id: OLD code cleared every default flag first, then updated zero
    // rows on the missing id without throwing → NO persona default. The
    // validate-before-clear makes it throw BEFORE any write, so A stays default.
    await expect(store.setDefault("persona_does_not_exist")).rejects.toThrow(/not found/i);
    expect((await store.getDefault())?.id).toBe(a.id);

    // Control: setDefault on a real id still flips the default.
    const b = (await store.listAll()).find((p) => p.name === "B")!;
    await store.setDefault(b.id);
    expect((await store.getDefault())?.id).toBe(b.id);
  });

  test("setDefault preserves the prior default when the set step fails after the clear", async () => {
    const { db, store } = await setupPersona();
    const a = await store.create({ name: "A", description: "" });
    const b = await store.create({ name: "B", description: "" });
    await store.setDefault(a.id);
    expect((await store.getDefault())?.id).toBe(a.id);

    // Fail any UPDATE that sets default_for_new_chats = 1 (the second stmt).
    db.run(sql`CREATE TRIGGER fail_pers_set BEFORE UPDATE ON personas WHEN NEW.default_for_new_chats = 1 BEGIN SELECT RAISE(ABORT, 'injected pers boom'); END`);

    await expect(store.setDefault(b.id)).rejects.toThrow("injected pers boom");

    // A still default — the clear rolled back together with the failed set.
    expect((await store.getDefault())?.id).toBe(a.id);
  });
});
