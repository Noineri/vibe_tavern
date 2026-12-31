/**
 * BC-21 — bulk lore mutations on the real store (BULK_CONTENT_ACTIONS_PLAN.md
 * Wave 2), extended by BLR-1's entry role action. Every fixture is a real
 * SQLite DB built through `createDb` (the TS-1 template) with its own unique
 * temp root; the preload's closeAllDbs sweep owns cleanup.
 *
 * The test clock is deliberately MUTABLE: the store stamps applied rows with
 * `clock.now()`, so advancing the clock between seeding (T0) and the bulk
 * call (T1) makes every "nothing else moved" claim observable — an unchanged
 * or untouched row still carries T0, an applied row carries T1.
 *
 * Storage fact (SU-5/B, verified 2026-12-31): lorebooks have NO file mirror —
 * the rows are the whole book — so the reopen test reads the persisted state
 * through a fresh store with no mirror to resync, and no test here may expect
 * or produce a file write.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb, type AppDb } from "../src/db-connection.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
import { LorebookStore } from "../src/stores/lorebook-store.js";
import type { LoreEntry, Lorebook, LorebookLink } from "../src/stores/lorebook-store.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

const T0 = "2026-06-06T00:00:00.000Z";
const T1 = "2026-06-07T00:00:00.000Z";
const T2 = "2026-06-08T00:00:00.000Z";

// Reset per test: no ordering assumption — each test seeds at T0 and advances
// the clock itself only when it needs the stamp contrast.
let clockNow = T0;
const testClock: StoreClock = {
  now(): string {
    return clockNow;
  },
};

let nextId = 0;
const testIdGen: StoreIdGenerator = {
  next(prefix: string): string {
    nextId += 1;
    return `${prefix}_test_${nextId}`;
  },
};

interface Fixture {
  store: LorebookStore;
  db: AppDb;
  dbPath: string;
}

async function mkFixture(): Promise<Fixture> {
  const dir = await mkdtemp(join(tmpdir(), "vt-lore-bulk-"));
  const dbPath = join(dir, "test.db");
  const db = await createDb(dbPath);
  const store = new LorebookStore(db, { clock: testClock, idGenerator: testIdGen, content: null });
  return { store, db, dbPath };
}

interface SeededBook {
  book: Lorebook;
  entries: LoreEntry[];
}

async function seedBook(
  store: LorebookStore,
  name: string,
  specs: ReadonlyArray<{ title: string; enabled?: boolean; role?: string }>,
  enabled = true,
): Promise<SeededBook> {
  const book = await store.createLorebook({ name, scopeType: "global", enabled });
  const entries: LoreEntry[] = [];
  for (const spec of specs) {
    // An undefined role is the store's own default path ('system' via
    // ENTRY_FIELD_SPEC's insertDefault) — kept undefined on purpose so the
    // seeded row proves the default, not a hand-written 'system'.
    entries.push(await store.createEntry(book.id, { title: spec.title, enabled: spec.enabled ?? true, role: spec.role }));
  }
  return { book, entries };
}

/** The observable slice of a stored entry — id, flag, and the write stamp. */
function entryState(entry: LoreEntry): { id: string; enabled: boolean; updatedAt: string } {
  return { id: entry.id, enabled: entry.enabled, updatedAt: entry.updatedAt };
}

/**
 * Everything except the role write's own two columns (BLR-1): the "every
 * other field identical" observable — a role mutation may move ONLY `role` and
 * the ordinary `updatedAt`, so the rest must survive a deep comparison.
 */
function entryInvariant(entry: LoreEntry): Omit<LoreEntry, "role" | "updatedAt"> {
  const { role: _role, updatedAt: _updatedAt, ...rest } = entry;
  return rest;
}

beforeEach(() => {
  clockNow = T0;
});

// ─── LorebookStore.bulkMutateEntries ────────────────────────────────────────

describe("LorebookStore.bulkMutateEntries", () => {
  test("a wrong-book request refuses the whole batch with zero writes in both books", async () => {
    const { store } = await mkFixture();
    const a = await seedBook(store, "Book A", [{ title: "a1" }, { title: "a2" }]);
    const b = await seedBook(store, "Book B", [{ title: "b1" }, { title: "b2" }], false);
    await store.setLinks(a.book.id, [{ targetType: "character", targetId: "char_owner" }]);
    await store.setLinks(b.book.id, [
      { targetType: "character", targetId: "char_owner" },
      { targetType: "persona", targetId: "persona_owner" },
    ]);
    clockNow = T1;

    // The domestic entry comes FIRST: an implementation that checked
    // ownership lazily, while writing row by row, would already have deleted
    // a1 by the time it reached b1. The scope check must refuse before any
    // write, and both books must come back exactly as seeded.
    const result = await store.bulkMutateEntries(a.book.id, "delete", [a.entries[0].id, b.entries[0].id]);

    expect(result).toEqual({ status: "conflict", conflict: "scope", foreignEntryId: b.entries[0].id });
    expect((await store.listEntries(a.book.id)).map(entryState)).toEqual([a.entries[0], a.entries[1]].map(entryState));
    expect((await store.listEntries(b.book.id)).map(entryState)).toEqual([b.entries[0], b.entries[1]].map(entryState));
    const bookA = await store.getLorebook(a.book.id);
    expect(bookA?.enabled).toBe(true);
    expect(bookA?.updatedAt).toBe(T0);
    const bookB = await store.getLorebook(b.book.id);
    expect(bookB?.enabled).toBe(false);
    expect(bookB?.updatedAt).toBe(T0);
    expect(await store.getLinks(a.book.id)).toEqual([
      { lorebookId: a.book.id, targetType: "character", targetId: "char_owner" },
    ] satisfies LorebookLink[]);
    expect(await store.getLinks(b.book.id)).toEqual([
      { lorebookId: b.book.id, targetType: "character", targetId: "char_owner" },
      { lorebookId: b.book.id, targetType: "persona", targetId: "persona_owner" },
    ] satisfies LorebookLink[]);
  });

  test("reports applied / unchanged / already-absent per ID; an absent ID is an outcome, not a rejection", async () => {
    const { store } = await mkFixture();
    const a = await seedBook(store, "Book A", [
      { title: "e1", enabled: true },
      { title: "e2", enabled: false },
      { title: "e3", enabled: true },
    ]);
    await store.setLinks(a.book.id, [{ targetType: "persona", targetId: "persona_owner" }]);
    clockNow = T1;

    // e1 flips (applied, stamped T1); e2 already holds the requested flag
    // (unchanged — no write at all, so it keeps T0); the ghost names no live
    // row anywhere (already-absent — the request itself still succeeds).
    const result = await store.bulkMutateEntries(a.book.id, "disable", [
      a.entries[0].id,
      a.entries[1].id,
      "no-such-entry",
    ]);

    expect(result).toEqual({
      status: "done",
      result: {
        results: [
          { id: a.entries[0].id, outcome: "applied" },
          { id: a.entries[1].id, outcome: "unchanged" },
          { id: "no-such-entry", outcome: "already-absent" },
        ],
        counts: { applied: 1, unchanged: 1, alreadyAbsent: 1, failed: 0 },
      },
    });

    const listed = await store.listEntries(a.book.id);
    expect(listed.map(entryState)).toEqual([
      { id: a.entries[0].id, enabled: false, updatedAt: T1 },
      { id: a.entries[1].id, enabled: false, updatedAt: T0 },
      { id: a.entries[2].id, enabled: true, updatedAt: T0 },
    ]);
    // An entry action never reaches the parent book's own flag or its links.
    const bookA = await store.getLorebook(a.book.id);
    expect(bookA?.enabled).toBe(true);
    expect(bookA?.updatedAt).toBe(T0);
    expect(await store.getLinks(a.book.id)).toEqual([
      { lorebookId: a.book.id, targetType: "persona", targetId: "persona_owner" },
    ] satisfies LorebookLink[]);
  });

  test("an entry bulk delete leaves unselected entries, the parent book's own flag and its links intact", async () => {
    const { store } = await mkFixture();
    const a = await seedBook(store, "Book A", [{ title: "e1" }, { title: "e2" }, { title: "e3" }]);
    const b = await seedBook(store, "Book B", [{ title: "b1" }]);
    await store.setLinks(a.book.id, [
      { targetType: "character", targetId: "char_owner" },
      { targetType: "persona", targetId: "persona_owner" },
    ]);
    clockNow = T1;

    const result = await store.bulkMutateEntries(a.book.id, "delete", [a.entries[0].id]);
    if (result.status !== "done") throw new Error(`expected done, got ${result.status}`);
    expect(result.result.results).toEqual([{ id: a.entries[0].id, outcome: "applied" }]);
    expect(result.result.counts).toEqual({ applied: 1, unchanged: 0, alreadyAbsent: 0, failed: 0 });

    // Only e1 is gone; the survivors keep their seeded state and stamps.
    expect((await store.listEntries(a.book.id)).map(entryState)).toEqual(
      [a.entries[1], a.entries[2]].map(entryState),
    );
    const bookA = await store.getLorebook(a.book.id);
    expect(bookA?.enabled).toBe(true);
    expect(bookA?.updatedAt).toBe(T0);
    expect(await store.getLinks(a.book.id)).toEqual([
      { lorebookId: a.book.id, targetType: "character", targetId: "char_owner" },
      { lorebookId: a.book.id, targetType: "persona", targetId: "persona_owner" },
    ] satisfies LorebookLink[]);
    // The other book and its entry are not part of this book's action.
    expect((await store.listEntries(b.book.id)).map(entryState)).toEqual([b.entries[0]].map(entryState));
    const bookB = await store.getLorebook(b.book.id);
    expect(bookB?.updatedAt).toBe(T0);
  });

  test("selected deletes and flag writes persist across a DB close/reopen", async () => {
    const { store, db, dbPath } = await mkFixture();
    const a = await seedBook(store, "Book A", [
      { title: "e1" },
      { title: "e2" },
      { title: "e3" },
      { title: "e4" },
    ]);
    const b = await seedBook(store, "Book B", [{ title: "b1" }]);
    clockNow = T1;

    const deletes = await store.bulkMutateEntries(a.book.id, "delete", [a.entries[0].id, a.entries[1].id]);
    expect(deletes.status).toBe("done");
    const disableEntry = await store.bulkMutateEntries(a.book.id, "disable", [a.entries[2].id]);
    expect(disableEntry.status).toBe("done");
    const disableBook = await store.bulkSetLorebooksEnabled([b.book.id], false);
    expect(disableBook.counts.applied).toBe(1);

    // Close and reopen the same file: the rows are the whole book (SU-5/B —
    // there is no mirror to resync), so a fresh store must read the exact
    // persisted state back.
    db.$client.close();
    const reopened = await createDb(dbPath);
    const store2 = new LorebookStore(reopened, { clock: testClock, idGenerator: testIdGen, content: null });

    expect((await store2.listEntries(a.book.id)).map(entryState)).toEqual([
      { id: a.entries[2].id, enabled: false, updatedAt: T1 },
      { id: a.entries[3].id, enabled: true, updatedAt: T0 },
    ]);
    const bookA = await store2.getLorebook(a.book.id);
    expect(bookA?.enabled).toBe(true);
    expect(bookA?.updatedAt).toBe(T0);
    const bookB = await store2.getLorebook(b.book.id);
    expect(bookB?.enabled).toBe(false);
    expect(bookB?.updatedAt).toBe(T1);
    expect((await store2.listEntries(b.book.id)).map(entryState)).toEqual([b.entries[0]].map(entryState));
  });

  test("a 300-entry selection is applied in one call — the store does not chunk (the runner does)", async () => {
    const { store } = await mkFixture();
    const book = await store.createLorebook({ name: "Big book", scopeType: "global" });
    const ids: string[] = [];
    for (let i = 0; i < 300; i++) {
      // Explicit sortOrder: skips the max-sortOrder probe per create.
      const entry = await store.createEntry(book.id, { title: `entry-${i}`, sortOrder: i });
      ids.push(entry.id);
    }
    clockNow = T1;

    const result = await store.bulkMutateEntries(book.id, "delete", ids);
    if (result.status !== "done") throw new Error(`expected done, got ${result.status}`);
    expect(result.result.results).toHaveLength(300);
    expect(result.result.results.every((row) => row.outcome === "applied")).toBe(true);
    expect(result.result.counts).toEqual({ applied: 300, unchanged: 0, alreadyAbsent: 0, failed: 0 });
    expect(await store.listEntries(book.id)).toEqual([]);
  });

  test("a failure part-way through the batch leaves no partial write", async () => {
    const { store, db } = await mkFixture();
    const a = await seedBook(store, "Book A", [{ title: "e1" }, { title: "e2" }, { title: "e3" }]);
    clockNow = T1;

    // Fault injection at the real SQLite boundary: lore_entries has no
    // app-level constraint a plain row delete could violate, so a BEFORE
    // DELETE trigger aborts the SECOND targeted row — after e1's delete
    // statement already ran inside the transaction. The whole transaction
    // must roll back; the trigger dies with the per-test temp root.
    db.$client.exec(
      `CREATE TRIGGER lore_bulk_fault BEFORE DELETE ON lore_entries
       WHEN OLD.id = '${a.entries[1].id}'
       BEGIN SELECT RAISE(ABORT, 'injected fault'); END;`,
    );

    expect(
      store.bulkMutateEntries(a.book.id, "delete", [a.entries[0].id, a.entries[1].id, a.entries[2].id]),
    ).rejects.toThrow();
    // e1's delete was already executed when e2 aborted — the rollback must
    // have restored it together with everything else in the batch.
    expect((await store.listEntries(a.book.id)).map(entryState)).toEqual(
      [a.entries[0], a.entries[1], a.entries[2]].map(entryState),
    );
    const bookA = await store.getLorebook(a.book.id);
    expect(bookA?.updatedAt).toBe(T0);
  });
});

// ─── LorebookStore.bulkSetEntriesRole (BLR-1) ────────────────────────────────

describe("LorebookStore.bulkSetEntriesRole", () => {
  test("a mixed-role selection (default, explicit system, user, disabled assistant) ends at the target role; every other field identical", async () => {
    const { store } = await mkFixture();
    // e1 carries the DEFAULT role (no role at create → 'system' via the field
    // spec's insertDefault) and e2 states 'system' explicitly — both must
    // behave identically. e3 already sits at the target role (unchanged — NO
    // write at all, not even an updatedAt bump); e4 is DISABLED and still
    // accepts the role (its enabled flag must not move); e5 is a second
    // already-at-target row.
    const a = await seedBook(store, "Book A", [
      { title: "e1" },
      { title: "e2", role: "system" },
      { title: "e3", role: "user" },
      { title: "e4", role: "assistant", enabled: false },
      { title: "e5", role: "user" },
    ]);
    const b = await seedBook(store, "Book B", [{ title: "b1", role: "assistant" }]);
    await store.setLinks(a.book.id, [{ targetType: "character", targetId: "char_owner" }]);
    clockNow = T1;

    const result = await store.bulkSetEntriesRole(a.book.id, "user", [
      a.entries[0].id,
      a.entries[1].id,
      a.entries[2].id,
      a.entries[3].id,
      a.entries[4].id,
      "no-such-entry",
    ]);

    expect(result).toEqual({
      status: "done",
      result: {
        results: [
          { id: a.entries[0].id, outcome: "applied" },
          { id: a.entries[1].id, outcome: "applied" },
          { id: a.entries[2].id, outcome: "unchanged" },
          { id: a.entries[3].id, outcome: "applied" },
          { id: a.entries[4].id, outcome: "unchanged" },
          { id: "no-such-entry", outcome: "already-absent" },
        ],
        counts: { applied: 3, unchanged: 2, alreadyAbsent: 1, failed: 0 },
      },
    });

    const after = await store.listEntries(a.book.id);
    // Applied rows: role moved, stamped T1, and NOTHING else did.
    expect(entryInvariant(after[0]!)).toEqual(entryInvariant(a.entries[0]!));
    expect(after[0]?.role).toBe("user");
    expect(after[0]?.updatedAt).toBe(T1);
    expect(entryInvariant(after[1]!)).toEqual(entryInvariant(a.entries[1]!));
    expect(after[1]?.role).toBe("user");
    expect(after[1]?.updatedAt).toBe(T1);
    // Unchanged rows: no write at all — byte-identical, still stamped T0.
    expect(after[2]).toEqual(a.entries[2]!);
    expect(after[4]).toEqual(a.entries[4]!);
    // The DISABLED entry took the role and stayed disabled.
    expect(entryInvariant(after[3]!)).toEqual(entryInvariant(a.entries[3]!));
    expect(after[3]?.role).toBe("user");
    expect(after[3]?.enabled).toBe(false);
    expect(after[3]?.updatedAt).toBe(T1);
    // The parent book's own flag/stamp and its links are untouched, and the
    // other book's entry is not part of this action.
    const bookA = await store.getLorebook(a.book.id);
    expect(bookA?.enabled).toBe(true);
    expect(bookA?.updatedAt).toBe(T0);
    expect(await store.getLinks(a.book.id)).toEqual([
      { lorebookId: a.book.id, targetType: "character", targetId: "char_owner" },
    ] satisfies LorebookLink[]);
    expect((await store.listEntries(b.book.id))[0]?.role).toBe("assistant");
    expect((await store.listEntries(b.book.id)).map(entryState)).toEqual([b.entries[0]].map(entryState));
  });

  test("a wrong-book request refuses the whole batch with zero writes in both books", async () => {
    const { store } = await mkFixture();
    const a = await seedBook(store, "Book A", [{ title: "a1" }, { title: "a2", role: "assistant" }]);
    const b = await seedBook(store, "Book B", [{ title: "b1", role: "assistant" }], false);
    await store.setLinks(a.book.id, [{ targetType: "persona", targetId: "persona_owner" }]);
    clockNow = T1;

    // The domestic entry comes FIRST: an implementation that checked
    // ownership lazily, while writing row by row, would already have
    // re-rolled a1 by the time it reached b1. The scope check must refuse
    // before any write, and both books must come back exactly as seeded.
    const result = await store.bulkSetEntriesRole(a.book.id, "user", [a.entries[0].id, b.entries[0].id]);

    expect(result).toEqual({ status: "conflict", conflict: "scope", foreignEntryId: b.entries[0].id });
    expect((await store.listEntries(a.book.id)).map(entryState)).toEqual([a.entries[0], a.entries[1]].map(entryState));
    expect((await store.listEntries(a.book.id)).map((entry) => entry.role)).toEqual(["system", "assistant"]);
    expect((await store.listEntries(b.book.id)).map(entryState)).toEqual([b.entries[0]].map(entryState));
    const bookA = await store.getLorebook(a.book.id);
    expect(bookA?.enabled).toBe(true);
    expect(bookA?.updatedAt).toBe(T0);
    const bookB = await store.getLorebook(b.book.id);
    expect(bookB?.enabled).toBe(false);
    expect(bookB?.updatedAt).toBe(T0);
    expect(await store.getLinks(a.book.id)).toEqual([
      { lorebookId: a.book.id, targetType: "persona", targetId: "persona_owner" },
    ] satisfies LorebookLink[]);
  });

  test("a role write persists across a DB close/reopen — the rows are the whole book (SU-5/B), no mirror to resync", async () => {
    const { store, db, dbPath } = await mkFixture();
    const a = await seedBook(store, "Book A", [{ title: "e1" }, { title: "e2", role: "assistant" }]);
    clockNow = T1;
    const result = await store.bulkSetEntriesRole(a.book.id, "user", [a.entries[0].id, a.entries[1].id]);
    expect(result.status).toBe("done");

    // Close and reopen the same file: a fresh store must read the exact
    // persisted roles back with nothing to resync.
    db.$client.close();
    const reopened = await createDb(dbPath);
    const store2 = new LorebookStore(reopened, { clock: testClock, idGenerator: testIdGen, content: null });

    const entries = await store2.listEntries(a.book.id);
    expect(entries.map((entry) => ({ id: entry.id, role: entry.role, updatedAt: entry.updatedAt }))).toEqual([
      { id: a.entries[0].id, role: "user", updatedAt: T1 },
      { id: a.entries[1].id, role: "user", updatedAt: T1 },
    ]);
    expect(entryInvariant(entries[1]!)).toEqual(entryInvariant(a.entries[1]!));
    const bookA = await store2.getLorebook(a.book.id);
    expect(bookA?.enabled).toBe(true);
    expect(bookA?.updatedAt).toBe(T0);
  });
});

// ─── LorebookStore.bulkSetLorebooksEnabled ───────────────────────────────────

describe("LorebookStore.bulkSetLorebooksEnabled", () => {
  test("sets only each book's enabled flag — entries and links untouched; unchanged books get no write", async () => {
    const { store } = await mkFixture();
    const a = await seedBook(store, "Book A", [{ title: "a1" }, { title: "a2" }]);
    const b = await seedBook(store, "Book B", [{ title: "b1" }], false);
    await store.setLinks(a.book.id, [{ targetType: "character", targetId: "char_owner" }]);
    clockNow = T1;

    // A flips (applied, stamped T1); B already holds the flag (unchanged —
    // keeps T0); the ghost names no live book (already-absent).
    const first = await store.bulkSetLorebooksEnabled([a.book.id, b.book.id, "no-such-book"], false);
    expect(first).toEqual({
      results: [
        { id: a.book.id, outcome: "applied" },
        { id: b.book.id, outcome: "unchanged" },
        { id: "no-such-book", outcome: "already-absent" },
      ],
      counts: { applied: 1, unchanged: 1, alreadyAbsent: 1, failed: 0 },
    });

    const bookA = await store.getLorebook(a.book.id);
    expect(bookA?.enabled).toBe(false);
    expect(bookA?.updatedAt).toBe(T1);
    const bookB = await store.getLorebook(b.book.id);
    expect(bookB?.enabled).toBe(false);
    expect(bookB?.updatedAt).toBe(T0);
    // A book flag action reaches neither entries nor links.
    expect((await store.listEntries(a.book.id)).map(entryState)).toEqual(a.entries.map(entryState));
    expect((await store.listEntries(b.book.id)).map(entryState)).toEqual(b.entries.map(entryState));
    expect(await store.getLinks(a.book.id)).toEqual([
      { lorebookId: a.book.id, targetType: "character", targetId: "char_owner" },
    ] satisfies LorebookLink[]);

    clockNow = T2;
    const second = await store.bulkSetLorebooksEnabled([a.book.id, b.book.id], true);
    expect(second).toEqual({
      results: [
        { id: a.book.id, outcome: "applied" },
        { id: b.book.id, outcome: "applied" },
      ],
      counts: { applied: 2, unchanged: 0, alreadyAbsent: 0, failed: 0 },
    });
    expect((await store.getLorebook(a.book.id))?.enabled).toBe(true);
    expect((await store.getLorebook(b.book.id))?.enabled).toBe(true);
    // Still untouched after the second call.
    expect((await store.listEntries(a.book.id)).map(entryState)).toEqual(a.entries.map(entryState));
    expect(await store.getLinks(a.book.id)).toEqual([
      { lorebookId: a.book.id, targetType: "character", targetId: "char_owner" },
    ] satisfies LorebookLink[]);
  });

  test("a bulk-disabled book keeps gating its entries — the activation read drops it, the entries survive", async () => {
    const { store } = await mkFixture();
    const a = await seedBook(store, "Global book", [{ title: "g1" }]);
    // Global-pool binding: the resolver picks a global book up for any chat,
    // and lorebook_links carries no FK, so synthetic owner/chat IDs suffice.
    const before = await store.listAllActiveForChat("char_any", null, "chat_any");
    expect(before.map((set) => set.lorebook.id)).toEqual([a.book.id]);
    expect(before[0]?.entries.map((entry) => entry.id)).toEqual([a.entries[0].id]);

    clockNow = T1;
    const result = await store.bulkSetLorebooksEnabled([a.book.id], false);
    expect(result.counts.applied).toBe(1);

    // The SAME activation read now drops the book — it filters on the very
    // column the bulk write flipped, so no activation code changed — and
    // disabling deleted nothing: the entry rows survive untouched.
    const after = await store.listAllActiveForChat("char_any", null, "chat_any");
    expect(after).toEqual([]);
    expect((await store.listEntries(a.book.id)).map(entryState)).toEqual(a.entries.map(entryState));
  });
});

// ─── Storage contract (SU-5/B — the rows are the whole book) ────────────────

describe("LorebookStore bulk actions — storage-unification SU-5/B (no mirror writes)", () => {
  test("bulk entry and book actions write no mirror file", async () => {
    // Store wired to a REAL ContentStore on its own mkdtemp root — the
    // lorebook-store.test.ts mirror-pin fixture shape: if any bulk path still
    // believed in the file mirror, lorebooks/<id>.json would appear here.
    const dir = await mkdtemp(join(tmpdir(), "vt-lore-bulk-mirror-"));
    const db = await createDb(join(dir, "test.db"));
    const store = new LorebookStore(db, {
      clock: testClock,
      idGenerator: testIdGen,
      content: new ContentStore({ fileStore: createFileStore(dir) }),
    });
    const a = await seedBook(store, "Book A", [{ title: "e1" }, { title: "e2" }]);
    const mirrorPath = join(dir, STORAGE_FOLDERS.lorebooks, `${a.book.id}.json`);

    const del = await store.bulkMutateEntries(a.book.id, "delete", [a.entries[0].id]);
    expect(del.status).toBe("done");
    const dis = await store.bulkMutateEntries(a.book.id, "disable", [a.entries[1].id]);
    expect(dis.status).toBe("done");
    // BLR-1's role action rides the same storage contract: rows only.
    const role = await store.bulkSetEntriesRole(a.book.id, "user", [a.entries[1].id]);
    expect(role.status).toBe("done");
    const flag = await store.bulkSetLorebooksEnabled([a.book.id], false);
    expect(flag.counts.applied).toBe(1);

    expect(await Bun.file(mirrorPath).exists()).toBe(false);
    // The writes themselves landed — the DB rows are the whole book.
    expect((await store.listEntries(a.book.id)).map(entryState)).toEqual([
      { id: a.entries[1].id, enabled: false, updatedAt: T0 },
    ]);
    expect((await store.listEntries(a.book.id))[0]?.role).toBe("user");
    expect((await store.getLorebook(a.book.id))?.enabled).toBe(false);
  });
});
