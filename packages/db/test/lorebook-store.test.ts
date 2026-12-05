import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb, type AppDb } from "../src/db-connection.js";
import { lorebooks as lorebooksTable } from "../src/db-schema.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { LorebookStore } from "../src/stores/lorebook-store.js";
import type { CreateLoreEntryData, LoreEntry } from "../src/stores/lorebook-store.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";
import { eq, sql } from "drizzle-orm";

const testClock: StoreClock = {
  now() {
    return "2026-06-06T00:00:00.000Z";
  },
};

let nextId = 0;
const testIdGen: StoreIdGenerator = {
  next(prefix: string): string {
    nextId += 1;
    return `${prefix}_test_${nextId}`;
  },
};

async function mkStore(): Promise<LorebookStore> {
  const dir = await mkdtemp(join(tmpdir(), "vibe-tavern-db-test-"));
  const db = await createDb(join(dir, "test.db"));
  return new LorebookStore(db, {
    clock: testClock,
    idGenerator: testIdGen,
    content: null,
  });
}

describe("LorebookStore.listLorebooksByScope", () => {
  test("includes lorebooks linked to a persona via lorebook_links", async () => {
    const store = await mkStore();

    const linked = await store.createLorebook({
      name: "Persona-linked lorebook",
      scopeType: "global",
    });
    const unrelated = await store.createLorebook({
      name: "Unrelated lorebook",
      scopeType: "global",
    });

    await store.setLinks(linked.id, [
      { targetType: "persona", targetId: "persona_active" },
    ]);

    const activePersonaLorebooks = await store.listLorebooksByScope("entity", "persona_active");
    expect(activePersonaLorebooks.map((lb) => lb.id)).toContain(linked.id);
    expect(activePersonaLorebooks.map((lb) => lb.id)).not.toContain(unrelated.id);

    const otherPersonaLorebooks = await store.listLorebooksByScope("entity", "persona_other");
    expect(otherPersonaLorebooks.map((lb) => lb.id)).not.toContain(linked.id);
  });

  test("entity browse (no ownerId) lists every entity-home book regardless of owner kind", async () => {
    // Owner ids referenced by this fixture (links are not FK-enforced, but
    // the chat's character FK is).
    const dir = await mkdtemp(join(tmpdir(), "vibe-tavern-db-test-"));
    const db = await createDb(join(dir, "test.db"));
    const store = new LorebookStore(db, {
      clock: testClock,
      idGenerator: testIdGen,
      content: null,
    });
    await db.run(sql`INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_arachnid', 'C', '2026-01-01', '2026-01-01')`);
    await db.run(sql`INSERT INTO personas (id, name, description, default_for_new_chats, has_file_on_disk, created_at, updated_at) VALUES ('persona_1', 'P', '', 0, 0, '2026-01-01', '2026-01-01')`);
    await db.run(sql`INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES ('chat_1', 'char_arachnid', 'branch_1', 'T', '2026-01-01', '2026-01-01')`);

    // Regression pin (owner-reported 2026-09-09): the sidebar's Bound tab
    // used to resolve an owner from context, so a character-bound book was
    // invisible when a persona context was active. Browse semantics: no
    // ownerId → every entity-home book, both owner link kinds, and nothing else.
    const charBound = await store.createLorebook({
      name: "Silk Lair",
      scopeType: "entity",
      links: [{ targetType: "character", targetId: "char_arachnid" }],
    });
    const personaBound = await store.createLorebook({
      name: "Persona notes",
      scopeType: "entity",
      links: [{ targetType: "persona", targetId: "persona_1" }],
    });
    await store.createLorebook({ name: "Global one", scopeType: "global" });
    await store.createLorebook({ name: "Chat one", scopeType: "chat", chatId: "chat_1" });

    const browsed = await store.listLorebooksByScope("entity");
    expect(browsed.map((lb) => lb.id).sort()).toEqual([charBound.id, personaBound.id].sort());
    expect((await store.listLorebooksByScope("entity", "char_arachnid")).map((lb) => lb.id)).toEqual([charBound.id]);
    expect((await store.listLorebooksByScope("entity", "persona_1")).map((lb) => lb.id)).toEqual([personaBound.id]);
  });
});

describe("LorebookStore.listLorebooksLinkedToTarget", () => {
  test("returns only M:N-linked lorebooks for the target (links-only, excludes FK-owned)", async () => {
    const store = await mkStore();

    // A global lorebook linked to persona_active via lorebook_links.
    const linkedGlobal = await store.createLorebook({
      name: "Linked global lorebook",
      scopeType: "global",
    });
    // An unrelated global lorebook with no links — must not appear.
    const unrelated = await store.createLorebook({
      name: "Unrelated global lorebook",
      scopeType: "global",
    });
    // A lorebook linked to a different persona — must not appear.
    const linkedOther = await store.createLorebook({
      name: "Linked to other persona",
      scopeType: "global",
    });
    await store.setLinks(linkedGlobal.id, [
      { targetType: "persona", targetId: "persona_active" },
    ]);
    await store.setLinks(linkedOther.id, [
      { targetType: "persona", targetId: "persona_other" },
    ]);

    const result = await store.listLorebooksLinkedToTarget("persona", "persona_active");
    const ids = result.map((lb) => lb.id);
    expect(ids).toContain(linkedGlobal.id);
    expect(ids).not.toContain(unrelated.id);
    expect(ids).not.toContain(linkedOther.id);
  });

  test("returns empty array for a target with no links", async () => {
    const store = await mkStore();
    const result = await store.listLorebooksLinkedToTarget("character", "character_orphan");
    expect(result).toEqual([]);
  });

  test("distinguishes character links from persona links for the same lorebook", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "Dual-linked", scopeType: "global" });
    await store.setLinks(lb.id, [
      { targetType: "character", targetId: "char_x" },
      { targetType: "persona", targetId: "persona_y" },
    ]);

    const forChar = await store.listLorebooksLinkedToTarget("character", "char_x");
    expect(forChar.map((l) => l.id)).toContain(lb.id);
    const forPersona = await store.listLorebooksLinkedToTarget("persona", "persona_y");
    expect(forPersona.map((l) => l.id)).toContain(lb.id);
    // Cross-type leakage check: persona target must not pick up the character link.
    const forPersonaWrongChar = await store.listLorebooksLinkedToTarget("persona", "char_x");
    expect(forPersonaWrongChar.map((l) => l.id)).not.toContain(lb.id);
  });
});

describe("LorebookStore.updateLorebook", () => {
  test("persists name and description changes", async () => {
    const store = await mkStore();
    const created = await store.createLorebook({
      name: "Original name",
      description: "Original description",
      scopeType: "global",
    });

    await store.updateLorebook(created.id, {
      name: "Renamed",
      description: "New description",
    });

    const updated = await store.getLorebook(created.id);
    expect(updated?.name).toBe("Renamed");
    expect(updated?.description).toBe("New description");
  });

  test("does not drop other fields when only name changes", async () => {
    const store = await mkStore();
    const created = await store.createLorebook({
      name: "Original",
      description: "Keep me",
      scopeType: "global",
      scanDepth: 30,
    });

    await store.updateLorebook(created.id, { name: "Renamed" });

    const updated = await store.getLorebook(created.id);
    expect(updated?.name).toBe("Renamed");
    expect(updated?.description).toBe("Keep me");
    expect(updated?.scanDepth).toBe(30);
  });
});

describe("LorebookStore entry group field naming", () => {
  // Characterization test for the `group` vs `groupName` field-naming bug.
  // The DB column is `group_name` (camelCase `groupName`), the Zod contract
  // and the frontend `LoreEntryRecord` type both use `groupName`, but the
  // store return type + mapEntryRow historically aliased it to `group`. The
  // GET /entries route returned the store object as-is, so the frontend
  // reading `entry.groupName` got `undefined` — the group silently vanished
  // on every reload. This test pins the canonical name `groupName` on the
  // store output so the API boundary matches the contract.
  test("listEntries returns the group under `groupName`, not the `group` alias", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });

    await store.createEntry(lb.id, {
      title: "Grouped entry",
      content: "weather rain",
      keys: ["rain"],
      groupName: "weather",
    });

    const entries = await store.listEntries(lb.id);
    expect(entries).toHaveLength(1);
    expect(entries[0].groupName).toBe("weather");
    // The legacy `group` alias must NOT be present on the store output —
    // callers (frontend, Zod contract) read `groupName` exclusively.
    expect("group" in entries[0]).toBe(false);
  });
});

// ─── Entry field-map characterization ──────────────────────────────────────────
// Safety net for the field-map consolidation: pins the ~33-field entry contract
// across all four mapping sites (createEntry `.values`, updateEntry patch,
// duplicateLorebook's LoreEntry→CreateLoreEntryData projection, mapEntryRow).
// The failure mode to prevent is the avatar `avatarFullExt` bug — a field
// silently dropped across one hand-maintained map. Every field below is set to
// a distinguishing non-default value so a drop/default is detectable.

const FULL_ENTRY: CreateLoreEntryData = {
  title: "Full Title",
  content: "Full content body",
  keys: ["alpha", "beta"],
  secondaryKeys: ["gamma"],
  logic: "not_all",
  position: "at_depth",
  depth: 9,
  priority: 42,
  stickyWindow: 3,
  cooldownWindow: 5,
  minChatMessages: 2,
  constant: true,
  probability: 77,
  ignoreBudget: true,
  role: "assistant",
  groupName: "squad",
  groupWeight: 55,
  prioritizeInclusion: true,
  useGroupScoring: true,
  excludeRecursion: true,
  preventRecursion: true,
  delayUntilRecursion: true,
  recursionLevel: 4,
  scanDepthOverride: 9,
  caseSensitive: true,
  matchWholeWords: true,
  characterFilter: [{ id: null, name: "Alice" }, { id: "char_1", name: "Bob" }],
  characterFilterExclude: true,
  matchSources: ["title", "content"],
  enabled: false,
  sortOrder: 7,
  automationId: "auto-x",
  metadata: { custom: "val", nested: { n: 1 } },
};

/** Assert every field on `expected` (a CreateLoreEntryData subset) matches `entry`. */
function expectEntryFields(entry: LoreEntry, expected: CreateLoreEntryData): void {
  for (const key of Object.keys(expected) as Array<keyof CreateLoreEntryData>) {
    expect(entry[key]).toEqual(expected[key]);
  }
}

describe("LorebookStore entry field round-trip (characterization)", () => {
  test("createEntry → getEntry round-trips every field with distinguishing values", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });

    const created = await store.createEntry(lb.id, FULL_ENTRY);
    const read = await store.getEntry(created.id);

    expect(read).not.toBeNull();
    // `at_depth` is a canonical lorebook position: mapEntryRow's
    // normalizeImportedEntryPosition passes it through unchanged, so the
    // read-back equals the written value (chosen deliberately so this test
    // pins the raw field map, not the normalization post-process).
    expectEntryFields(read!, FULL_ENTRY);
  });

  test("createEntry applies documented defaults when fields are omitted", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    expect(lb.characterStrategy).toBe(1);

    const created = await store.createEntry(lb.id, {
      title: "T",
      content: "C",
      keys: ["k"],
    });
    const read = await store.getEntry(created.id)!;

    // String/array defaults
    expect(read.title).toBe("T");
    expect(read.content).toBe("C");
    expect(read.secondaryKeys).toEqual([]);
    expect(read.role).toBe("system");
    expect(read.groupName).toBe("");
    expect(read.automationId).toBe("");
    expect(read.matchSources).toEqual(["chat_messages"]);
    expect(read.characterFilter).toEqual([]);
    expect(read.metadata).toEqual({});
    // Numeric defaults
    expect(read.depth).toBe(4);
    expect(read.priority).toBe(100);
    expect(read.stickyWindow).toBe(0);
    expect(read.cooldownWindow).toBe(0);
    expect(read.minChatMessages).toBe(0);
    expect(read.probability).toBe(100);
    expect(read.groupWeight).toBe(100);
    expect(read.recursionLevel).toBe(0);
    expect(read.sortOrder).toBe(0);
    // Boolean defaults (stored as 0/1)
    expect(read.constant).toBe(false);
    expect(read.ignoreBudget).toBe(false);
    expect(read.prioritizeInclusion).toBe(false);
    // Tri-state (LG-4): default is null = inherit the book default, not false.
    expect(read.useGroupScoring).toBe(null);
    expect(read.excludeRecursion).toBe(false);
    expect(read.preventRecursion).toBe(false);
    expect(read.delayUntilRecursion).toBe(false);
    // Tri-state (D2): matching flags default to null = inherit the book-level
    // default, not false (was false before the book-level default existed).
    expect(read.caseSensitive).toBe(null);
    expect(read.matchWholeWords).toBe(null);
    expect(read.characterFilterExclude).toBe(false);
    expect(read.enabled).toBe(true);
    // Nullable
    expect(read.scanDepthOverride).toBeNull();
    // logic default 'and_any'
    expect(read.logic).toBe("and_any");
    // position: createEntry writes 'in_prompt' when omitted; mapEntryRow's
    // normalizeImportedEntryPosition maps canonical prompt-layer positions to
    // lorebook-UI positions ('in_prompt' → 'after_char'). So the read-back
    // default is 'after_char'. Pinned so the field-map refactor keeps the
    // normalization as a mapEntryRow post-process.
    expect(read.position).toBe("after_char");
  });

  // LG-4: the entry flag is tri-state — null (inherit the book default) and
  // false (explicitly exempt from scoring) must survive the store separately.
  test("LG-4: entry useGroupScoring tri-state round-trips (null vs false are distinct)", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    const e = await store.createEntry(lb.id, { title: "inherit" });
    expect((await store.getEntry(e.id))!.useGroupScoring).toBe(null);
    await store.updateEntry(e.id, { useGroupScoring: false });
    expect((await store.getEntry(e.id))!.useGroupScoring).toBe(false);
    await store.updateEntry(e.id, { useGroupScoring: null });
    expect((await store.getEntry(e.id))!.useGroupScoring).toBe(null);
    await store.updateEntry(e.id, { useGroupScoring: true });
    expect((await store.getEntry(e.id))!.useGroupScoring).toBe(true);
  });

  // D2: the matching flags are tri-state exactly like useGroupScoring — null
  // (inherit the book default) and false (explicitly off) must survive the
  // store separately, and the book-level defaults must round-trip too.
  test("caseFormsKeys round-trips through metadata and replaces only its own value", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    const entry = await store.createEntry(lb.id, {
      keys: ["dragon"],
      caseFormsKeys: ["dragon"],
      metadata: { stUid: 7 },
    });
    expect(entry.caseFormsKeys).toEqual(["dragon"]);
    expect(entry.metadata).toEqual({ stUid: 7, caseFormsKeys: ["dragon"] });

    const updated = await store.updateEntry(entry.id, { caseFormsKeys: [] });
    // Empty list = chip toggled off → the metadata key PRUNES (supervisor
    // ruling) so a flagless entry's metadata stays byte-identical — the
    // duplicateLorebook characterization pin above depends on that cleanliness.
    expect(updated.caseFormsKeys).toEqual([]);
    expect(updated.metadata).toEqual({ stUid: 7 });
  });

  test("D2: entry caseSensitive / matchWholeWords tri-state round-trips (null vs false are distinct)", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    const e = await store.createEntry(lb.id, { title: "inherit" });
    expect((await store.getEntry(e.id))!.caseSensitive).toBe(null);
    expect((await store.getEntry(e.id))!.matchWholeWords).toBe(null);
    await store.updateEntry(e.id, { caseSensitive: false, matchWholeWords: false });
    expect((await store.getEntry(e.id))!.caseSensitive).toBe(false);
    expect((await store.getEntry(e.id))!.matchWholeWords).toBe(false);
    await store.updateEntry(e.id, { caseSensitive: null, matchWholeWords: null });
    expect((await store.getEntry(e.id))!.caseSensitive).toBe(null);
    expect((await store.getEntry(e.id))!.matchWholeWords).toBe(null);
    await store.updateEntry(e.id, { caseSensitive: true, matchWholeWords: true });
    expect((await store.getEntry(e.id))!.caseSensitive).toBe(true);
    expect((await store.getEntry(e.id))!.matchWholeWords).toBe(true);
  });

  test("N5: book tokenBudgetCap round-trips (default 0 = no cap, update persists)", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    expect(lb.tokenBudgetCap).toBe(0);
    await store.updateLorebook(lb.id, { tokenBudgetCap: 250 });
    expect((await store.getLorebook(lb.id))!.tokenBudgetCap).toBe(250);
    // Clone carries the cap too (a cloned book must keep its budget model).
    const cloned = await store.duplicateLorebook(lb.id, { name: "LB copy" });
    expect(cloned.lorebook.tokenBudgetCap).toBe(250);
  });

  test("N10: maxRecursionSteps defaults to 0 = unlimited (ST default, world-info.js:82), update persists", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    expect(lb.maxRecursionSteps).toBe(0);
    await store.updateLorebook(lb.id, { maxRecursionSteps: 3 });
    expect((await store.getLorebook(lb.id))!.maxRecursionSteps).toBe(3);
    const cloned = await store.duplicateLorebook(lb.id, { name: "LB copy" });
    expect(cloned.lorebook.maxRecursionSteps).toBe(3);
  });

  test("N1: includeNames defaults to on and round-trips", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    expect(lb.includeNames).toBe(true);
    expect((await store.getLorebook(lb.id))!.includeNames).toBe(true);
    await store.updateLorebook(lb.id, { includeNames: false });
    expect((await store.getLorebook(lb.id))!.includeNames).toBe(false);
  });

  test("D2: book-level caseSensitive / matchWholeWords defaults round-trip (default false, update flips)", async () => {
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    expect(lb.caseSensitive).toBe(false);
    expect(lb.matchWholeWords).toBe(false);
    await store.updateLorebook(lb.id, { caseSensitive: true, matchWholeWords: true });
    const read = (await store.getLorebook(lb.id))!;
    expect(read.caseSensitive).toBe(true);
    expect(read.matchWholeWords).toBe(true);
  });

  test("duplicateLorebook preserves every entry field (LoreEntry→CreateLoreEntryData projection)", async () => {
    // This is the avatar-bug parallel: if the projection drops a field,
    // duplicate silently loses it. Pins the 3rd mapping site.
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "Original", scopeType: "global" });
    await store.createEntry(lb.id, FULL_ENTRY);

    const { lorebook: dup } = await store.duplicateLorebook(lb.id, { name: "Copy" });
    const dupEntries = await store.listEntries(dup.id);

    expect(dupEntries).toHaveLength(1);
    expectEntryFields(dupEntries[0], FULL_ENTRY);
  });

  test("updateEntry patches every field individually", async () => {
    // Pins the updateEntry map site — the existing update tests only cover
    // the LOREBOOK (not entry) update path.
    const store = await mkStore();
    const lb = await store.createLorebook({ name: "LB", scopeType: "global" });
    const created = await store.createEntry(lb.id, { title: "seed", content: "x", keys: ["k"] });

    await store.updateEntry(created.id, FULL_ENTRY);
    const read = await store.getEntry(created.id)!;

    expectEntryFields(read, FULL_ENTRY);
  });
});

describe("LorebookStore.applyCoauthorLoreDraft (CTX-L2)", () => {
  /** Store + DB handle with real character 'char_1' for transaction probes. */
  async function mkStoreWithCharAndDb() {
    const dir = await mkdtemp(join(tmpdir(), "vt-lore-apply-test-"));
    const db = await createDb(join(dir, "test.db"));
    const store = new LorebookStore(db, { clock: testClock, idGenerator: testIdGen, content: null });
    await db.run(sql`INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_1', 'C', '2026-01-01', '2026-01-01')`);
    return { store, db };
  }

  async function mkStoreWithChar(): Promise<LorebookStore> {
    return (await mkStoreWithCharAndDb()).store;
  }

  /** A minimal character-scoped bundle: one book + one entry under it. */
  function sampleBundle() {
    return {
      lorebooks: [
        { id: "lorebook_draft1", name: "World Lore", description: "d", scopeType: "entity" as const, enabled: true },
      ],
      entries: [
        { id: "lore_entry_draft1", lorebookId: "lorebook_draft1", title: "Castle", content: "Anvil keep.", keys: ["anvil"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
      ],
    };
  }

  test("before Apply is invoked, constructing a draft bundle leaves lorebook/entry tables untouched", async () => {
    const store = await mkStoreWithChar();
    const unappliedDraft = sampleBundle();
    expect(unappliedDraft.lorebooks).toHaveLength(1);
    expect(await store.listAllLorebooks()).toEqual([]);
    expect(await store.getLorebook("lorebook_draft1")).toBeNull();
    expect(await store.getEntry("lore_entry_draft1")).toBeNull();
  });

  test("Apply commits the accepted graph once with the preallocated ids", async () => {
    const store = await mkStoreWithChar();
    const res = await store.applyCoauthorLoreDraft("char_1", sampleBundle());
    expect(res).toEqual({ lorebookIds: ["lorebook_draft1"], entryIds: ["lore_entry_draft1"] });

    const lb = await store.getLorebook("lorebook_draft1");
    expect(lb).not.toBeNull();
    expect(lb!.name).toBe("World Lore");
    // Entity-scoped draft book is bound to its character via lorebook_links
    // (CE-A1; since migration 0107 links are the ONLY owner source — the
    // characterId field itself is always null now).
    expect(lb!.characterId).toBeNull();
    expect((await store.getLinks("lorebook_draft1")).map((l) => `${l.targetType}:${l.targetId}`)).toEqual(["character:char_1"]);

    const entry = await store.getEntry("lore_entry_draft1");
    expect(entry).not.toBeNull();
    expect(entry!.title).toBe("Castle");
    expect(entry!.content).toBe("Anvil keep.");
    expect(await store.listEntries("lorebook_draft1")).toHaveLength(1);
  });

  test("repeated Apply is idempotent — same ids upsert, no duplicate rows", async () => {
    const store = await mkStoreWithChar();
    await store.applyCoauthorLoreDraft("char_1", sampleBundle());
    // Apply the SAME bundle again (re-Apply scenario).
    await store.applyCoauthorLoreDraft("char_1", sampleBundle());

    expect(await store.listAllLorebooks()).toHaveLength(1);
    expect(await store.listEntries("lorebook_draft1")).toHaveLength(1);
    // An updated field on re-Apply is written (upsert), not a new row.
    const updated = {
      ...sampleBundle(),
      lorebooks: [{ id: "lorebook_draft1", name: "World Lore v2", description: "d", scopeType: "entity" as const, enabled: true }],
    };
    await store.applyCoauthorLoreDraft("char_1", updated);
    const lb = await store.getLorebook("lorebook_draft1");
    expect(lb!.name).toBe("World Lore v2");
    expect(await store.listAllLorebooks()).toHaveLength(1);
  });

  test("dependency validation: an orphan entry rejects the WHOLE bundle atomically (no partial write)", async () => {
    const store = await mkStoreWithChar();
    const bad = {
      lorebooks: [
        // A valid book alongside the orphan entry — it must NOT be persisted
        // either; the bundle is rejected as a whole, not partially applied.
        { id: "lb_valid", name: "Valid", description: "", scopeType: "entity" as const, enabled: true },
      ],
      entries: [
        { id: "lore_entry_orphan", lorebookId: "ghost_book", title: "x", content: "y", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
      ],
    };
    await expect(store.applyCoauthorLoreDraft("char_1", bad)).rejects.toThrow(/unknown parent lorebook 'ghost_book'/);
    // Nothing was written — not even the valid book (atomic rejection).
    expect(await store.listAllLorebooks()).toEqual([]);
    expect(await store.getLorebook("lb_valid")).toBeNull();
    expect(await store.getEntry("lore_entry_orphan")).toBeNull();
  });

  // ─── COAUTHOR_LORE_FULL_SETTINGS step 3: full-field round trips ──────────

  /** A bundle with EVERY book + entry settings field set to a distinct value. */
  function fullSettingsBundle() {
    return {
      lorebooks: [
        {
          id: "lb_full", name: "Tuned Book", description: "d", scopeType: "entity" as const, enabled: true,
          scanDepth: 12, tokenBudget: 777, tokenBudgetPercent: 25, tokenBudgetCap: 3000,
          recursiveScanning: true, useGroupScoring: true, caseSensitive: true, matchWholeWords: true,
          maxRecursionSteps: 4, includeNames: true, minActivations: 2, minActivationsDepthMax: 30,
          overflowAlert: true, characterStrategy: 2,
        },
      ],
      entries: [
        {
          id: "le_full", lorebookId: "lb_full", title: "T", content: "c", keys: ["k"], secondaryKeys: ["s"],
          constant: true, position: "at_depth", depth: 9, logic: "not_all", enabled: true,
          priority: 42, probability: 77, ignoreBudget: true, role: "assistant",
          groupName: "squad", groupWeight: 55, prioritizeInclusion: true, useGroupScoring: true,
          excludeRecursion: true, preventRecursion: true, delayUntilRecursion: true, recursionLevel: 4,
          scanDepthOverride: 9, caseSensitive: true, matchWholeWords: true,
          caseFormsKeys: ["Векс"], characterFilter: [{ id: null, name: "Alice" }], characterFilterExclude: true,
          matchSources: ["chat_messages", "scenario"], stickyWindow: 3, cooldownWindow: 5, minChatMessages: 2,
        },
      ],
    };
  }

  test("full settings round-trip: every book + entry field survives draft → Apply → store", async () => {
    const store = await mkStoreWithChar();
    await store.applyCoauthorLoreDraft("char_1", fullSettingsBundle());

    const lb = (await store.getLorebook("lb_full"))!;
    expect(lb).toMatchObject({
      scanDepth: 12, tokenBudget: 777, tokenBudgetPercent: 25, tokenBudgetCap: 3000,
      recursiveScanning: true, useGroupScoring: true, caseSensitive: true, matchWholeWords: true,
      maxRecursionSteps: 4, includeNames: true, minActivations: 2, minActivationsDepthMax: 30,
      overflowAlert: true, characterStrategy: 2,
    });

    const e = (await store.getEntry("le_full"))!;
    expect(e).toMatchObject({
      constant: true, position: "at_depth", depth: 9, logic: "not_all", enabled: true,
      priority: 42, probability: 77, ignoreBudget: true, role: "assistant",
      groupName: "squad", groupWeight: 55, prioritizeInclusion: true, useGroupScoring: true,
      excludeRecursion: true, preventRecursion: true, delayUntilRecursion: true, recursionLevel: 4,
      scanDepthOverride: 9, caseSensitive: true, matchWholeWords: true,
      caseFormsKeys: ["Векс"], characterFilter: [{ id: null, name: "Alice" }], characterFilterExclude: true,
      matchSources: ["chat_messages", "scenario"], stickyWindow: 3, cooldownWindow: 5, minChatMessages: 2,
    });
  });

  test("re-Apply with changed settings UPDATES every field (edit path across turns)", async () => {
    const store = await mkStoreWithChar();
    await store.applyCoauthorLoreDraft("char_1", fullSettingsBundle());
    const edited = {
      lorebooks: [
        {
          id: "lb_full",
          name: "Tuned Book v2",
          description: "d2",
          scopeType: "entity" as const,
          enabled: false,
          scanDepth: 33,
          tokenBudget: 999,
          tokenBudgetPercent: 80,
          tokenBudgetCap: 1500,
          recursiveScanning: false,
          useGroupScoring: false,
          caseSensitive: false,
          matchWholeWords: false,
          maxRecursionSteps: 9,
          includeNames: false,
          minActivations: 5,
          minActivationsDepthMax: 60,
          overflowAlert: false,
          characterStrategy: 0,
        },
      ],
      entries: [
        {
          id: "le_full",
          lorebookId: "lb_full",
          title: "T v2",
          content: "c v2",
          keys: ["k2"],
          secondaryKeys: ["s2"],
          constant: false,
          position: "before_char",
          depth: 2,
          logic: "and_all",
          enabled: false,
          priority: 99,
          probability: 10,
          ignoreBudget: false,
          role: "user",
          groupName: "alpha",
          groupWeight: 12,
          prioritizeInclusion: false,
          useGroupScoring: null,
          excludeRecursion: false,
          preventRecursion: false,
          delayUntilRecursion: false,
          recursionLevel: 1,
          scanDepthOverride: 3,
          caseSensitive: false,
          matchWholeWords: false,
          caseFormsKeys: [] as string[], // pruned
          characterFilter: [{ id: "char_2", name: "Bob" }],
          characterFilterExclude: false,
          matchSources: ["persona_description"],
          stickyWindow: 6,
          cooldownWindow: 2,
          minChatMessages: 4,
        },
      ],
    };
    await store.applyCoauthorLoreDraft("char_1", edited);

    const lb = (await store.getLorebook("lb_full"))!;
    expect(lb).toMatchObject({
      name: "Tuned Book v2",
      description: "d2",
      enabled: false,
      scanDepth: 33,
      tokenBudget: 999,
      tokenBudgetPercent: 80,
      tokenBudgetCap: 1500,
      recursiveScanning: false,
      useGroupScoring: false,
      caseSensitive: false,
      matchWholeWords: false,
      maxRecursionSteps: 9,
      includeNames: false,
      minActivations: 5,
      minActivationsDepthMax: 60,
      overflowAlert: false,
      characterStrategy: 0,
    });
    const e = (await store.getEntry("le_full"))!;
    expect(e).toMatchObject({
      title: "T v2",
      content: "c v2",
      keys: ["k2"],
      secondaryKeys: ["s2"],
      constant: false,
      position: "before_char",
      depth: 2,
      logic: "and_all",
      enabled: false,
      priority: 99,
      probability: 10,
      ignoreBudget: false,
      role: "user",
      groupName: "alpha",
      groupWeight: 12,
      prioritizeInclusion: false,
      useGroupScoring: null,
      excludeRecursion: false,
      preventRecursion: false,
      delayUntilRecursion: false,
      recursionLevel: 1,
      scanDepthOverride: 3,
      caseSensitive: false,
      matchWholeWords: false,
      // An empty caseFormsKeys list prunes the stored flag list (updateEntry merge rule).
      caseFormsKeys: [],
      characterFilter: [{ id: "char_2", name: "Bob" }],
      characterFilterExclude: false,
      matchSources: ["persona_description"],
      stickyWindow: 6,
      cooldownWindow: 2,
      minChatMessages: 4,
    });
  });

  test("absent book settings fall back to the store create defaults (incl. includeNames=true)", async () => {
    const store = await mkStoreWithChar();
    await store.applyCoauthorLoreDraft("char_1", sampleBundle());
    const lb = (await store.getLorebook("lorebook_draft1"))!;
    // Mirrors createLorebook's defaults: an ST-on includeNames, everything else neutral.
    expect(lb.includeNames).toBe(true);
    expect(lb.maxRecursionSteps).toBe(0);
    expect(lb.minActivations).toBe(0);
    expect(lb.overflowAlert).toBe(false);
    expect(lb.characterStrategy).toBe(1);
    expect(lb.tokenBudgetPercent).toBeNull();
    expect(lb.tokenBudgetCap).toBe(0);
  });

  test("multiple books + entries apply in one transaction and compose", async () => {
    const { store, db } = await mkStoreWithCharAndDb();

    // Inject a failure on the second entry AFTER books + first entry + links
    // have already been inserted inside the same transaction.
    await db.run(sql.raw(`
      CREATE TRIGGER inject_lore_apply_fail
      BEFORE INSERT ON lore_entries
      WHEN NEW.id = 'le_fail'
      BEGIN
        SELECT RAISE(ABORT, 'inject_lore_apply_fail');
      END
    `));
    try {
      await expect(
        store.applyCoauthorLoreDraft("char_1", {
          lorebooks: [
            { id: "lb_a", name: "A", description: "", scopeType: "entity" as const, enabled: true },
            { id: "lb_b", name: "B", description: "", scopeType: "entity" as const, enabled: true },
          ],
          entries: [
            { id: "le_a1", lorebookId: "lb_a", title: "a1", content: "c", keys: ["k"], secondaryKeys: [], constant: true, position: "before_char", depth: 4, enabled: true },
            { id: "le_fail", lorebookId: "lb_b", title: "fail", content: "c", keys: [], secondaryKeys: [], constant: false, position: "at_depth", depth: 2, enabled: true },
          ],
        }),
      ).rejects.toThrow("inject_lore_apply_fail");
      expect(await store.listAllLorebooks()).toEqual([]);
      expect(await store.getLinks("lb_a")).toEqual([]);
      expect(await store.getEntry("le_a1")).toBeNull();
    } finally {
      await db.run(sql.raw("DROP TRIGGER IF EXISTS inject_lore_apply_fail"));
    }

    const bundle = {
      lorebooks: [
        { id: "lb_a", name: "A", description: "", scopeType: "entity" as const, enabled: true },
        { id: "lb_b", name: "B", description: "", scopeType: "entity" as const, enabled: true },
      ],
      entries: [
        { id: "le_a1", lorebookId: "lb_a", title: "a1", content: "c", keys: ["k"], secondaryKeys: [], constant: true, position: "before_char", depth: 4, enabled: true },
        { id: "le_b1", lorebookId: "lb_b", title: "b1", content: "c", keys: [], secondaryKeys: [], constant: false, position: "at_depth", depth: 2, enabled: true },
      ],
    };
    await store.applyCoauthorLoreDraft("char_1", bundle);
    expect(await store.listAllLorebooks()).toHaveLength(2);
    expect(await store.listEntries("lb_a")).toHaveLength(1);
    expect(await store.listEntries("lb_b")).toHaveLength(1);
    expect((await store.getEntry("le_a1"))!.constant).toBe(true);
    expect((await store.getEntry("le_b1"))!.depth).toBe(2);
  });

  test("CE-A1: activation params (scanDepth/tokenBudget/recursiveScanning) are honored, not hardcoded", async () => {
    const store = await mkStoreWithChar();
    const bundle = {
      lorebooks: [
        { id: "lb_params", name: "Tuned", description: "", scopeType: "entity" as const, enabled: true, scanDepth: 25, tokenBudget: 2048, recursiveScanning: true },
      ],
      entries: [],
    };
    await store.applyCoauthorLoreDraft("char_1", bundle);
    const lb = await store.getLorebook("lb_params");
    expect(lb!.scanDepth).toBe(25);
    expect(lb!.tokenBudget).toBe(2048);
    expect(lb!.recursiveScanning).toBe(true);
  });

  test("CE-A1: activation params fall back to LOREBOOK_DEFAULTS when the bundle omits them", async () => {
    const store = await mkStoreWithChar();
    await store.applyCoauthorLoreDraft("char_1", sampleBundle());
    const lb = await store.getLorebook("lorebook_draft1");
    expect(lb!.scanDepth).toBe(10);
    expect(lb!.tokenBudget).toBe(1000);
    expect(lb!.recursiveScanning).toBe(false);
    expect(lb!.useGroupScoring).toBe(false);
  });

  // LG-2: the book-level group-scoring default round-trips through create +
  // update + read (integer column <-> boolean domain). D1 in the parity map.
  test("LG-2: useGroupScoring round-trips through the store (default false, update flips it)", async () => {
    const store = await mkStoreWithChar();
    const bundle = {
      lorebooks: [
        { id: "lb_gs", name: "Scoring book", description: "", scopeType: "entity" as const, enabled: true, useGroupScoring: true },
      ],
      entries: [],
    };
    await store.applyCoauthorLoreDraft("char_1", bundle);
    expect((await store.getLorebook("lb_gs"))!.useGroupScoring).toBe(true);

    // Update path flips it back off.
    await store.updateLorebook("lb_gs", { useGroupScoring: false });
    expect((await store.getLorebook("lb_gs"))!.useGroupScoring).toBe(false);
  });

  test("CE-A1: a character-scoped lorebook is bound to its character via lorebook_links (no manual binding)", async () => {
    const store = await mkStoreWithChar();
    await store.applyCoauthorLoreDraft("char_1", sampleBundle());
    const links = await store.getLinks("lorebook_draft1");
    expect(links).toContainEqual({ lorebookId: "lorebook_draft1", targetType: "character", targetId: "char_1" });
    // Idempotent: re-Apply does not duplicate the link (composite PK).
    await store.applyCoauthorLoreDraft("char_1", sampleBundle());
    expect(await store.getLinks("lorebook_draft1")).toHaveLength(1);
  });

  test("CE-A1: a non-character-scoped lorebook does NOT get a character link", async () => {
    const store = await mkStoreWithChar();
    const bundle = {
      lorebooks: [
        { id: "lb_global", name: "Global", description: "", scopeType: "global" as const, enabled: true },
      ],
      entries: [],
    };
    await store.applyCoauthorLoreDraft("char_1", bundle);
    expect(await store.getLinks("lb_global")).toEqual([]);
  });

  test("CE-B2: an entry may reference a persisted parent lorebook NOT in the bundle (edit/add to an existing book)", async () => {
    const store = await mkStoreWithChar();
    // A pre-existing lorebook (created outside this draft) — the bundle will
    // reference it by id WITHOUT including the lorebook node.
    const persisted = await store.createLorebook({ name: "Existing Book", scopeType: "global" });
    const bundle = {
      lorebooks: [],
      entries: [
        { id: "le_added", lorebookId: persisted.id, title: "New entry", content: "c", keys: ["k"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
      ],
    };
    const res = await store.applyCoauthorLoreDraft("char_1", bundle);
    expect(res.entryIds).toEqual(["le_added"]);
    const entry = await store.getEntry("le_added");
    expect(entry).not.toBeNull();
    expect(entry!.lorebookId).toBe(persisted.id);
    expect(await store.listEntries(persisted.id)).toHaveLength(1);
  });

  test("CE-B2: an entry referencing a parent that is neither in the bundle nor in the DB is still rejected", async () => {
    const store = await mkStoreWithChar();
    const bad = {
      lorebooks: [],
      entries: [
        { id: "le_x", lorebookId: "totally_ghost", title: "t", content: "c", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
      ],
    };
    await expect(store.applyCoauthorLoreDraft("char_1", bad)).rejects.toThrow(/unknown parent lorebook 'totally_ghost'/);
    expect(await store.getEntry("le_x")).toBeNull();
  });

  test("CE-B2: logic survives a re-Apply via the conflict-patch (was INSERT-only)", async () => {
    const store = await mkStoreWithChar();
    const bundle = (logic: string, editing = false) => ({
      lorebooks: [
        { id: "lb_logic", name: "L", description: "", scopeType: "entity" as const, enabled: true, ...(editing ? { mode: "edit" as const } : {}) },
      ],
      entries: [
        { id: "le_logic", lorebookId: "lb_logic", title: "t", content: "c", keys: ["k"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, logic, enabled: true, ...(editing ? { mode: "edit" as const } : {}) },
      ],
    });
    // First Apply INSERTs with logic "and_all".
    await store.applyCoauthorLoreDraft("char_1", bundle("and_all"));
    expect((await store.getEntry("le_logic"))!.logic).toBe("and_all");
    // Re-Apply with a changed logic hits the conflict path — logic is now in
    // the patch set, so the change is written (pre-CE-B2 it was dropped).
    await store.applyCoauthorLoreDraft("char_1", bundle("not_any", true));
    expect((await store.getEntry("le_logic"))!.logic).toBe("not_any");
    // mode:"edit" is review metadata; the existing PK upsert updates the same
    // rows rather than inserting duplicates.
    expect(await store.listAllLorebooks()).toHaveLength(1);
    expect(await store.listEntries("lb_logic")).toHaveLength(1);
  });
});

// LORE_SCRIPT_OWNERS_AS_LINKS step 2: the create API takes an explicit owner
// list (link rows); empty allowed. Nothing derives an owner from context —
// the deprecated characterId/personaId create inputs are gone.
describe("LorebookStore.createLorebook owner links (step 2)", () => {
  test("create with an explicit owner list writes exactly those link rows", async () => {
    const store = await mkStore();
    const created = await store.createLorebook({
      name: "owned",
      scopeType: "entity",
      links: [
        { targetType: "character", targetId: "char_a" },
        { targetType: "persona", targetId: "persona_b" },
      ],
    });
    expect((await store.getLinks(created.id)).map((l) => `${l.targetType}:${l.targetId}`))
      .toEqual(["character:char_a", "persona:persona_b"]);
  });

  test("create without links leaves the book unbound (no context-derived owner)", async () => {
    const store = await mkStore();
    const created = await store.createLorebook({ name: "unbound", scopeType: "entity" });
    expect(await store.getLinks(created.id)).toEqual([]);
    // Payload home-owner fields stay null (kept on the shape until the
    // units-16–17 contract redesign).
    expect(created.characterId).toBeNull();
    expect(created.personaId).toBeNull();
  });

  test("duplicate tuples in the owner list are deduplicated (junction composite PK)", async () => {
    const store = await mkStore();
    const created = await store.createLorebook({
      name: "dedup",
      scopeType: "entity",
      links: [
        { targetType: "character", targetId: "char_a" },
        { targetType: "character", targetId: "char_a" },
      ],
    });
    expect(await store.getLinks(created.id)).toEqual([
      { lorebookId: created.id, targetType: "character", targetId: "char_a" },
    ]);
  });

  test("deleteLinksForTarget removes only the target's rows; other links survive", async () => {
    const store = await mkStore();
    const created = await store.createLorebook({
      name: "both",
      scopeType: "entity",
      links: [
        { targetType: "character", targetId: "char_a" },
        { targetType: "persona", targetId: "persona_b" },
      ],
    });
    await store.deleteLinksForTarget("character", "char_a");
    expect((await store.getLinks(created.id)).map((l) => `${l.targetType}:${l.targetId}`))
      .toEqual(["persona:persona_b"]);
    // The BOOK itself survives owner deletion (no cascade).
    expect((await store.getLorebook(created.id))?.name).toBe("both");
  });
});

// Storage Unification SU-1 characterization pin: lorebooks READ from the DB;
// the DB row wins over any file on disk. Green on arrival by design (pins
// existing behavior).
describe("LorebookStore — storage-unification characterization (pins today's read)", () => {
  test("pins today's read: rewriting the lorebooks/<id>.json mirror behind the store's back does not move getLorebook (the DB row wins)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vt-lorebook-mirror-"));
    const db = await createDb(join(dir, "test.db"));
    const store = new LorebookStore(db, {
      clock: testClock,
      idGenerator: testIdGen,
      content: new ContentStore({ fileStore: createFileStore(dir) }),
    });
    const created = await store.createLorebook({ name: "DB Name", description: "db description", scopeType: "global" });

    // A leftover mirror bundle written behind the store's back (SU-5/B: the
    // store itself no longer writes one — the file is here to prove the read
    // never consults it).
    const mirrorPath = join(dir, STORAGE_FOLDERS.lorebooks, `${created.id}.json`);
    await Bun.write(mirrorPath, JSON.stringify({ name: "Mirror Name", description: "mirror description" }));

    const fetched = await store.getLorebook(created.id);
    expect(fetched?.name).toBe("DB Name");
    expect(fetched?.description).toBe("db description");
  });
});

// Storage Unification SU-5/B (STORAGE_UNIFICATION_PLAN wave 3): the DB is the
// only store for lorebook text — every syncFile regeneration is gone. Book
// writes, entry writes, reads, and the co-author Apply write NO
// lorebooks/<id>.json, and the hash/flag stamps that tracked the mirror write
// stay unset (the columns themselves drop in SU-7). Reads do not change.
describe("LorebookStore — storage-unification SU-5/B (no mirror writes)", () => {
  /** Store wired to a real ContentStore on its own mkdtemp root — the fixture
   *  shape for the mirror-write pins (the bundle regeneration was the thing
   *  under test; these pins prove it is gone). */
  async function mkMirrorStore() {
    const dir = await mkdtemp(join(tmpdir(), "vt-lorebook-mirror-"));
    const db = await createDb(join(dir, "test.db"));
    const store = new LorebookStore(db, {
      clock: testClock,
      idGenerator: testIdGen,
      content: new ContentStore({ fileStore: createFileStore(dir) }),
    });
    return { dir, db, store };
  }

  /** Raw-seed a book row so a write-path pin is isolated from
   *  createLorebook's own red (has_file_on_disk defaults 0, content_hash NULL). */
  async function seedBook(db: AppDb, id: string): Promise<void> {
    await db.run(sql`INSERT INTO lorebooks (id, name, scope_type, created_at, updated_at)
      VALUES (${id}, 'Seeded', 'global', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
  }

  async function rowStamps(db: AppDb, id: string) {
    return db
      .select({ h: lorebooksTable.hasFileOnDisk, ch: lorebooksTable.contentHash })
      .from(lorebooksTable)
      .where(eq(lorebooksTable.id, id))
      .get();
  }

  test("createLorebook writes no mirror file and stamps nothing", async () => {
    const { dir, db, store } = await mkMirrorStore();
    const created = await store.createLorebook({ name: "Solo", scopeType: "global" });

    expect(await Bun.file(join(dir, STORAGE_FOLDERS.lorebooks, `${created.id}.json`)).exists()).toBe(false);
    const stamps = await rowStamps(db, created.id);
    expect(stamps?.h).toBe(0);
    expect(stamps?.ch).toBeNull();
  });

  test("updateLorebook writes no mirror file", async () => {
    const { dir, db, store } = await mkMirrorStore();
    const id = "lorebook_seed_upd";
    await seedBook(db, id);

    await store.updateLorebook(id, { name: "Renamed" });
    expect((await store.getLorebook(id))?.name).toBe("Renamed");

    expect(await Bun.file(join(dir, STORAGE_FOLDERS.lorebooks, `${id}.json`)).exists()).toBe(false);
    const stamps = await rowStamps(db, id);
    expect(stamps?.h).toBe(0);
    expect(stamps?.ch).toBeNull();
  });

  test("entry writes and deletes write no mirror file", async () => {
    const { dir, db, store } = await mkMirrorStore();
    const id = "lorebook_seed_entries";
    await seedBook(db, id);
    const mirrorPath = join(dir, STORAGE_FOLDERS.lorebooks, `${id}.json`);

    const entry = await store.createEntry(id, { title: "Castle", content: "Anvil keep." });
    expect(await Bun.file(mirrorPath).exists()).toBe(false);

    await store.updateEntry(entry.id, { content: "Anvil keep, rebuilt." });
    expect(await Bun.file(mirrorPath).exists()).toBe(false);

    await store.deleteEntry(entry.id);
    expect(await Bun.file(mirrorPath).exists()).toBe(false);

    await store.createEntry(id, { title: "Harbor", content: "Salt and rope." });
    await store.deleteAllEntries(id);
    expect(await Bun.file(mirrorPath).exists()).toBe(false);

    const stamps = await rowStamps(db, id);
    expect(stamps?.h).toBe(0);
    expect(stamps?.ch).toBeNull();
  });

  test("getLorebook on a row with has_file_on_disk=0 writes nothing", async () => {
    const { dir, db, store } = await mkMirrorStore();
    const id = "lorebook_seed_lazy";
    await seedBook(db, id);

    const fetched = await store.getLorebook(id);
    expect(fetched?.name).toBe("Seeded");

    expect(await Bun.file(join(dir, STORAGE_FOLDERS.lorebooks, `${id}.json`)).exists()).toBe(false);
    const stamps = await rowStamps(db, id);
    expect(stamps?.h).toBe(0);
    expect(stamps?.ch).toBeNull();
  });

  test("applyCoauthorLoreDraft writes no mirror file", async () => {
    const { dir, db, store } = await mkMirrorStore();
    await db.run(sql`INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_1', 'C', '2026-01-01', '2026-01-01')`);
    const bundle = {
      lorebooks: [
        { id: "lorebook_draft1", name: "World Lore", description: "d", scopeType: "entity" as const, enabled: true },
      ],
      entries: [
        { id: "lore_entry_draft1", lorebookId: "lorebook_draft1", title: "Castle", content: "Anvil keep.", keys: ["anvil"], secondaryKeys: [], constant: false, position: "before_char" as const, depth: 4, enabled: true },
      ],
    };

    const res = await store.applyCoauthorLoreDraft("char_1", bundle);
    expect(res).toEqual({ lorebookIds: ["lorebook_draft1"], entryIds: ["lore_entry_draft1"] });
    expect((await store.getLorebook("lorebook_draft1"))?.name).toBe("World Lore");

    expect(await Bun.file(join(dir, STORAGE_FOLDERS.lorebooks, "lorebook_draft1.json")).exists()).toBe(false);
    const stamps = await rowStamps(db, "lorebook_draft1");
    expect(stamps?.h).toBe(0);
    expect(stamps?.ch).toBeNull();
  });
});
