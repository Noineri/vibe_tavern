/**
 * Field-baseline Apply (owner decision 2026-12-23) — the per-field behavior of
 * `LorebookStore.applyCoauthorLoreDraft` for nodes that carry `fieldBaselines`
 * (the fields a co-author changed after importing a saved entity). Every case
 * is written against a row changed BEHIND the draft's back — the merge or
 * lorebook-editor edit the field-baseline Apply exists to protect.
 *
 * The whole-write path (nodes without `fieldBaselines`) stays pinned where it
 * has always lived: `lorebook-store.test.ts`, block "LorebookStore.
 * applyCoauthorLoreDraft (CTX-L2)" — that file is above the 800-line cap, so
 * these NEW cases live in their own file beside it.
 *
 * The boolean-fields block (the acceptance fix of 2026-12-23) guards the
 * comparison's lorebook READ end to end: the module's boolean set is derived
 * from the encoder, so a lorebook boolean that stops being decoded (`=== 1`)
 * would argue with the draft's `true` — the cases below fail here, before the
 * false conflict reaches a user.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb, type AppDb } from "../src/db-connection.js";
import { LorebookStore } from "../src/stores/lorebook-store.js";
import {
  CoauthorLoreConflictError,
  checkCoauthorLoreDraft,
  readLorebookLive,
  type CoauthorLoreConflict,
  type CoauthorLoreDraftBundle,
} from "../src/stores/coauthor-lore-apply.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";
import { sql } from "drizzle-orm";

/**
 * An ADVANCING clock: every stamp is a distinct instant, so a write that
 * touches `updatedAt` is observable against one that does not (the
 * "updatedAt stays" pins below would be vacuous under a frozen clock).
 */
let clockTicks = 0;
const advancingClock: StoreClock = {
  now() {
    clockTicks += 1;
    return new Date(Date.UTC(2026, 5, 6, 0, 0, 0, clockTicks)).toISOString();
  },
};

let nextId = 0;
const testIdGen: StoreIdGenerator = {
  next(prefix: string): string {
    nextId += 1;
    return `${prefix}_test_${nextId}`;
  },
};

async function mkStore(): Promise<{ store: LorebookStore; db: AppDb }> {
  const dir = await mkdtemp(join(tmpdir(), "vt-lore-fields-apply-"));
  const db = await createDb(join(dir, "test.db"));
  const store = new LorebookStore(db, {
    clock: advancingClock,
    idGenerator: testIdGen,
    content: null,
  });
  await db.run(sql`INSERT INTO characters (id, name, created_at, updated_at) VALUES ('char_1', 'C', '2026-01-01', '2026-01-01')`);
  return { store, db };
}

/** Seed one entity-scoped book + one entry through the apply path itself (whole nodes). */
async function seedBookAndEntry(store: LorebookStore): Promise<void> {
  await store.applyCoauthorLoreDraft("char_1", {
    lorebooks: [
      { id: "lb_1", name: "Book", description: "", scopeType: "entity", enabled: true },
    ],
    entries: [
      { id: "le_1", lorebookId: "lb_1", title: "Castle", content: "v1", keys: ["anvil"], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
    ],
  });
}

/** The imported-state entry node with ONE drafted change: content v1 → v2. */
function contentEditNode(extra?: Partial<CoauthorLoreDraftBundle["entries"][number]>): CoauthorLoreDraftBundle["entries"][number] {
  return {
    id: "le_1", lorebookId: "lb_1", title: "Castle", content: "v2", keys: ["anvil"], secondaryKeys: [],
    constant: false, position: "before_char", depth: 4, enabled: true,
    fieldBaselines: { content: "v1" },
    ...extra,
  };
}

describe("applyCoauthorLoreDraft — field-baseline Apply (owner decision 2026-12-23)", () => {
  test("the draft's content is written; a field changed behind the draft's back keeps its new value", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    // The saved row's `enabled` flipped after the import — the draft never touched it.
    await store.updateEntry("le_1", { enabled: false });

    const res = await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode()],
    });

    expect(res.entryIds).toEqual(["le_1"]);
    const e = (await store.getEntry("le_1"))!;
    expect(e.content).toBe("v2");     // the drafted field is written
    expect(e.enabled).toBe(false);    // the behind-the-back change survives
    expect(e.title).toBe("Castle");   // untouched fields keep their values
  });

  test("a field changed on BOTH sides throws CoauthorLoreConflictError naming the entry and the field — NOTHING is written, the bundle's other nodes included", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    await store.updateEntry("le_1", { content: "changed behind the back" });

    const err: unknown = await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [
        // A fresh book + entry the transaction WOULD have inserted — they must not land either.
        { id: "lb_new", name: "New Book", description: "", scopeType: "entity", enabled: true },
      ],
      entries: [
        contentEditNode({ content: "draft prose" }),
        { id: "le_new", lorebookId: "lb_new", title: "Fresh", content: "fresh", keys: [], secondaryKeys: [], constant: false, position: "before_char", depth: 4, enabled: true },
      ],
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CoauthorLoreConflictError);
    const conflicts = (err as CoauthorLoreConflictError).conflicts;
    expect(conflicts).toEqual([{ kind: "entry", id: "le_1", title: "Castle", field: "content" } satisfies CoauthorLoreConflict]);

    // The transaction aborted before its first write: no new rows, no edits.
    expect(await store.getLorebook("lb_new")).toBeNull();
    expect(await store.getEntry("le_new")).toBeNull();
    expect((await store.getEntry("le_1"))!.content).toBe("changed behind the back");
  });

  test("a saved value already equal to the draft's writes nothing for the field and updatedAt stays", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    // The row's content moved to EXACTLY the draft's proposal behind the draft's back.
    await store.updateEntry("le_1", { content: "v2" });
    const updatedAtBefore = (await store.getEntry("le_1"))!.updatedAt;

    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode()],
    });

    const e = (await store.getEntry("le_1"))!;
    expect(e.content).toBe("v2");
    // Nothing was written — not even the updatedAt stamp.
    expect(e.updatedAt).toBe(updatedAtBefore);
  });

  test("an imported node left as it was (empty fieldBaselines) writes nothing and updatedAt stays", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    // Any behind-the-back change — an empty baseline must not revert it.
    await store.updateEntry("le_1", { title: "Renamed behind the back" });
    const updatedAtBefore = (await store.getEntry("le_1"))!.updatedAt;

    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode({ fieldBaselines: {} })],
    });

    const e = (await store.getEntry("le_1"))!;
    expect(e.title).toBe("Renamed behind the back");
    expect(e.updatedAt).toBe(updatedAtBefore);
  });

  test("a node WITHOUT fieldBaselines writes every defined field, as today", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    await store.updateEntry("le_1", { enabled: false });

    const { fieldBaselines: _omitted, ...wholeNode } = contentEditNode();
    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [{ ...wholeNode, title: "New title", enabled: true }],
    });

    const e = (await store.getEntry("le_1"))!;
    // Every DEFINED field of the node is written — including the revert of the
    // behind-the-back change (the pre-decision behavior, unchanged).
    expect(e.content).toBe("v2");
    expect(e.title).toBe("New title");
    expect(e.enabled).toBe(true);
  });

  test("a row deleted behind the draft's back is inserted WHOLE — no conflict is claimed over a gone row", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    await store.deleteEntry("le_1");

    const res = await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode()],
    });

    expect(res.entryIds).toEqual(["le_1"]);
    const e = (await store.getEntry("le_1"))!;
    expect(e.content).toBe("v2");
    expect(e.title).toBe("Castle");
    expect(e.keys).toEqual(["anvil"]);
  });

  test("a lorebook node: its decided fields are written, its behind-the-back rename survives, and the character link is still written", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    await store.updateLorebook("lb_1", { name: "Renamed behind the back" });

    const res = await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [
        { id: "lb_1", name: "Book", description: "new desc", scopeType: "entity", enabled: true, fieldBaselines: { description: "" } },
      ],
      entries: [],
    });

    expect(res.lorebookIds).toEqual(["lb_1"]);
    const lb = (await store.getLorebook("lb_1"))!;
    expect(lb.description).toBe("new desc");            // the decided field is written
    expect(lb.name).toBe("Renamed behind the back");    // the untouched field keeps its new value
    expect((await store.getLinks("lb_1")).map((l) => `${l.targetType}:${l.targetId}`))
      .toContain("character:char_1");                   // the link is still written
  });

  test("a lorebook field changed on both sides refuses: the conflict names the lorebook", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    await store.updateLorebook("lb_1", { name: "Renamed behind the back" });

    const err: unknown = await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [
        { id: "lb_1", name: "Different rename", description: "", scopeType: "entity", enabled: true, fieldBaselines: { name: "Book" } },
      ],
      entries: [],
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CoauthorLoreConflictError);
    expect((err as CoauthorLoreConflictError).conflicts).toEqual([
      { kind: "lorebook", id: "lb_1", title: "Different rename", field: "name" },
    ]);
    expect((await store.getLorebook("lb_1"))!.name).toBe("Renamed behind the back");
  });

  // ── Value comparison, not stored-text comparison ────────────────────────────

  test("characterFilter compares by VALUE — object keys unordered, so an equal filter is never a conflict", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    await store.updateEntry("le_1", { characterFilter: [{ id: null, name: "Alice" }] });

    // The draft proposes the same filter with the object's keys in the OPPOSITE
    // order, against a baseline the row has moved away from: live == draft →
    // skip, no conflict (a text-shape comparison would refuse).
    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode({
        characterFilter: [{ name: "Alice", id: null }],
        fieldBaselines: { characterFilter: [{ id: null, name: "Bob" }] },
      })],
    });

    expect((await store.getEntry("le_1"))!.characterFilter).toEqual([{ id: null, name: "Alice" }]);
  });

  test("keys compare by value as an ORDERED array — the same list is a skip, a reordered list is a conflict", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    await store.updateEntry("le_1", { keys: ["a", "b"] });

    // Same value: live == draft → skip, no conflict (the stored text's shape plays no part).
    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode({ keys: ["a", "b"], fieldBaselines: { keys: ["old"] } })],
    });
    expect((await store.getEntry("le_1"))!.keys).toEqual(["a", "b"]);

    // A reordered array is a DIFFERENT value: live ["a","b"] vs draft ["b","a"],
    // neither equal to the baseline → the transaction refuses.
    const err: unknown = await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode({ keys: ["b", "a"], fieldBaselines: { keys: ["old"] } })],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CoauthorLoreConflictError);
    expect((await store.getEntry("le_1"))!.keys).toEqual(["a", "b"]);
  });

  test("useGroupScoring's tri-state null is a VALUE: null → true is written, and null kept is a skip", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    // The seeded entry's useGroupScoring is the stored null (inherit-the-book default).

    // The draft changed null → true; the live row still holds null == the baseline → written.
    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode({ useGroupScoring: true, fieldBaselines: { useGroupScoring: null } })],
    });
    expect((await store.getEntry("le_1"))!.useGroupScoring).toBe(true);

    // The live row already holds the draft's null (an explicit override written
    // behind the back) → skip, no conflict.
    await store.updateEntry("le_1", { useGroupScoring: null });
    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode({ useGroupScoring: null, fieldBaselines: { useGroupScoring: true } })],
    });
    expect((await store.getEntry("le_1"))!.useGroupScoring).toBeNull();
  });

  test("caseFormsKeys rides the metadata merge: an absent flag baselines as [], a written list lands, an emptied list prunes", async () => {
    const { store } = await mkStore();
    await seedBookAndEntry(store);
    // The seeded metadata has NO caseFormsKeys flag — the imported node's
    // baseline for it is the decoded [].

    // The draft changed [] → ["дракон"]; the live row still has no flag == the baseline → written through the metadata merge.
    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode({ caseFormsKeys: ["дракон"], fieldBaselines: { caseFormsKeys: [] } })],
    });
    expect((await store.getEntry("le_1"))!.caseFormsKeys).toEqual(["дракон"]);

    // The draft emptied the list against the stored ["дракон"]: live == baseline → written → the merge PRUNES the flag.
    await store.applyCoauthorLoreDraft("char_1", {
      lorebooks: [],
      entries: [contentEditNode({ caseFormsKeys: [], fieldBaselines: { caseFormsKeys: ["дракон"] } })],
    });
    expect((await store.getEntry("le_1"))!.caseFormsKeys).toEqual([]);
  });
});

// ── The lorebook boolean fields the comparison reads (acceptance fix 2026-12-23) ──

/**
 * The lorebook fields the comparison decodes as booleans — the test's OWN
 * hand list, the membership pin for the set the module DERIVES from the
 * encoder (`LOREBOOK_BOOL_FIELDS` in `coauthor-lore-apply.ts`): a name
 * dropped from the derivation reds the flip case below (the stored 1 would
 * argue with the draft's `true`), a name wrongly added reds the read-back
 * pin above it.
 */
const LOREBOOK_BOOLEAN_FIELDS = [
  "recursiveScanning", "useGroupScoring", "caseSensitive", "matchWholeWords",
  "includeNames", "overflowAlert", "enabled",
] as const;

/**
 * A whole-node lorebook carrying a DISTINCTIVE value in EVERY mutable field —
 * both boolean polarities, so a field left stored raw (1/0) mismatches its
 * node value in whichever polarity the derivation could miss.
 */
function boolProbeBook(id: string): CoauthorLoreDraftBundle["lorebooks"][number] {
  return {
    id,
    name: "Bool probe book",
    description: "every mutable field carries its own value",
    scopeType: "entity",
    enabled: true,
    scanDepth: 7,
    tokenBudget: 777,
    tokenBudgetPercent: 55,
    tokenBudgetCap: 7777,
    recursiveScanning: true,
    useGroupScoring: false,
    caseSensitive: true,
    matchWholeWords: false,
    maxRecursionSteps: 5,
    includeNames: true,
    minActivations: 3,
    minActivationsDepthMax: 9,
    overflowAlert: false,
    characterStrategy: 2,
  };
}

describe("the lorebook boolean fields the comparison reads (acceptance fix 2026-12-23)", () => {
  test("the comparison's live read hands back the node's own value in EVERY mutable field — a boolean left stored as 1 fails here", async () => {
    const { store, db } = await mkStore();
    const node = boolProbeBook("lb_boolprobe");
    await store.applyCoauthorLoreDraft("char_1", { lorebooks: [node], entries: [] });

    // THE read `checkCoauthorLoreDraft` runs its comparison over: every field
    // must come back as the node's own value — a boolean stored 1/0 but read
    // raw (the derivation missing it) would mismatch here, naming the field.
    const live = readLorebookLive(db, node.id);
    expect(live).not.toBeNull();
    for (const [field, expected] of Object.entries(node)) {
      if (field === "id") continue; // readLorebookLive answers mutable fields only
      expect([field, live![field]]).toEqual([field, expected]);
    }
  });

  for (const field of LOREBOOK_BOOLEAN_FIELDS) {
    test(`checkCoauthorLoreDraft, ${field}: live == baseline and the draft flips it — no conflict; the opposite — a conflict`, async () => {
      const { store, db } = await mkStore();
      const node = boolProbeBook("lb_boolprobe");
      await store.applyCoauthorLoreDraft("char_1", { lorebooks: [node], entries: [] });

      // The draft carries the OPPOSITE value; the baseline is the node's own
      // (= the live value, pinned by the read-back test above): the field
      // simply writes, no conflict — a boolean read raw would refuse here.
      const draftNode: CoauthorLoreDraftBundle["lorebooks"][number] = { ...node };
      Object.assign(draftNode, { [field]: !(node[field] ?? false) });
      const noConflict = checkCoauthorLoreDraft(db, {
        lorebooks: [{ ...draftNode, fieldBaselines: { [field]: node[field] } }],
        entries: [],
      });
      expect(noConflict).toEqual([]);

      // The opposite: the baseline names the flipped value (= the draft's),
      // so the live value equals NEITHER — one conflict, naming the field.
      const flipped = !(node[field] ?? false);
      const conflict = checkCoauthorLoreDraft(db, {
        lorebooks: [{ ...draftNode, fieldBaselines: { [field]: flipped } }],
        entries: [],
      });
      expect(conflict).toEqual([
        { kind: "lorebook", id: node.id, title: node.name, field },
      ]);
    });
  }
});
