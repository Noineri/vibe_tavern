import { describe, test, expect } from "bun:test";
import { eq } from "drizzle-orm";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb, type AppDb } from "../src/db-connection.js";
import * as schema from "../src/db-schema.js";
import { STORAGE_FOLDERS } from "../src/file-store.js";
import { ChatStore } from "../src/stores/chat-store.js";
import { ChatSummaryStore } from "../src/stores/chat-summary-store.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

// SUM-3a: sortOrder auto-increments past the branch max on create, so a new
// summary lands at the END of the list instead of wedging between existing
// entries (ordering is asc(sortOrder), asc(summarizedFrom), asc(createdAt)).
// The old `?? 0` default put every new full-range draft (summarizedFrom: 1)
// between an existing from=1 summary and the next from>1 one.

const FIXED_NOW = "2026-07-23T00:00:00.000Z";
let n = 0;
const tickClock: StoreClock = {
  now() {
    return new Date(Date.parse(FIXED_NOW) + ++n * 1000).toISOString();
  },
};
const idGen: StoreIdGenerator = { next: (prefix) => `${prefix}_sum3a_${++n}` };

function bootstrapCharacter(db: AppDb) {
  db.insert(schema.characters).values({
    id: "char_1", name: "TestChar", description: "", firstMessage: "hi",
    alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]",
    status: "active", createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  }).run();
}

async function makeStore(): Promise<{
  dataRoot: string;
  db: AppDb;
  summaryStore: ChatSummaryStore;
  chatStore: ChatStore;
}> {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-sum3a-"));
  const db: AppDb = await createDb(join(dataRoot, "test.db"));
  bootstrapCharacter(db);
  return {
    dataRoot,
    db,
    chatStore: new ChatStore(db, { clock: tickClock, idGenerator: idGen }),
    // SU-6/A: the store no longer takes a ContentStore — the text lives in the DB.
    summaryStore: new ChatSummaryStore(db, { clock: tickClock, idGenerator: idGen }),
  };
}

describe("ChatSummaryStore.create sortOrder auto-increment (SUM-3)", () => {
  test("unset sortOrder lands new summaries after the branch max (0, 1, 2)", async () => {
    const { summaryStore, chatStore } = await makeStore();
    const chat = await chatStore.createChat({ characterId: "char_1", title: "T", promptPresetId: null });
    const branchId = chat.activeBranchId;

    const a = await summaryStore.create({ chatId: chat.id, branchId, summarizedFrom: 1, summarizedTo: 50 });
    const b = await summaryStore.create({ chatId: chat.id, branchId, summarizedFrom: 51, summarizedTo: 100 });
    // The user's exact wedge: a new full-range draft created LAST must not
    // sort between the two ranged summaries.
    const c = await summaryStore.create({ chatId: chat.id, branchId, summarizedFrom: 1, summarizedTo: 276 });

    expect(a.sortOrder).toBe(0);
    expect(b.sortOrder).toBe(1);
    expect(c.sortOrder).toBe(2);

    const list = await summaryStore.listByChatBranch(chat.id, branchId);
    expect(list.map((s) => s.id)).toEqual([a.id, b.id, c.id]);
  });

  test("an explicit sortOrder is honored verbatim; the next unset create continues from the MAX", async () => {
    const { summaryStore, chatStore } = await makeStore();
    const chat = await chatStore.createChat({ characterId: "char_1", title: "T", promptPresetId: null });
    const branchId = chat.activeBranchId;

    const a = await summaryStore.create({ chatId: chat.id, branchId, summarizedFrom: 1, summarizedTo: 10 });
    const pinned = await summaryStore.create({ chatId: chat.id, branchId, summarizedFrom: 11, summarizedTo: 20, sortOrder: 42 });
    const next = await summaryStore.create({ chatId: chat.id, branchId, summarizedFrom: 21, summarizedTo: 30 });

    expect(pinned.sortOrder).toBe(42);
    expect(next.sortOrder).toBe(43);
    expect(a.sortOrder).toBe(0);
  });

  test("branches are independent — the other branch's max does not leak", async () => {
    const { db, summaryStore, chatStore } = await makeStore();
    const chat = await chatStore.createChat({ characterId: "char_1", title: "T", promptPresetId: null });
    const other = await chatStore.createChat({ characterId: "char_1", title: "T2", promptPresetId: null });
    // A second branch on the same chat, inserted directly (fork-free fixture).
    const secondBranchId = `brnch_sum3a_${++n}`;
    db.insert(schema.chatBranches).values({
      id: secondBranchId,
      chatId: chat.id,
      label: "Second",
      createdAt: FIXED_NOW,
    }).run();

    await summaryStore.create({ chatId: chat.id, branchId: chat.activeBranchId, summarizedFrom: 1, summarizedTo: 10 });
    await summaryStore.create({ chatId: chat.id, branchId: chat.activeBranchId, summarizedFrom: 11, summarizedTo: 20 });

    const otherBranch = await summaryStore.create({ chatId: chat.id, branchId: secondBranchId, summarizedFrom: 1, summarizedTo: 10 });
    const otherChat = await summaryStore.create({ chatId: other.id, branchId: other.activeBranchId, summarizedFrom: 1, summarizedTo: 10 });

    expect(otherBranch.sortOrder).toBe(0);
    expect(otherChat.sortOrder).toBe(0);
  });
});

// Storage Unification SU-6/A: the summary TEXT lives in chat_summaries.content
// (the SU-3 reconcile pass put the file-era text there verbatim). The store is
// the only reader/writer of that text and touches no file. The newline the
// file-era writeText appended now lives IN the column: the store stores text
// verbatim with a trailing newline appended when missing, so every value the
// user saw before the move is byte-identical after it. `content` NULL (a legacy
// row the pass has not filled) reads as '' — the old missing-file read.
describe("ChatSummaryStore text — storage-unification pin (text lives in chat_summaries.content)", () => {
  const summaryPath = (dataRoot: string, id: string) => join(dataRoot, STORAGE_FOLDERS.summaries, `${id}.md`);

  test("pins the moved read: getContent returns the content column verbatim — byte-identical to the file-era text, trailing newline included", async () => {
    const { dataRoot, db, summaryStore, chatStore } = await makeStore();
    const chat = await chatStore.createChat({ characterId: "char_1", title: "T", promptPresetId: null });
    const branchId = chat.activeBranchId;

    const created = await summaryStore.create({
      chatId: chat.id,
      branchId,
      content: "Middle of the chat.",
      summarizedFrom: 1,
      summarizedTo: 50,
    });

    // The column holds the exact bytes the file-era .md carried (writeText's
    // trailing newline included) — the text the user saw is unchanged.
    const column = db.select({ content: schema.chatSummaries.content }).from(schema.chatSummaries).where(eq(schema.chatSummaries.id, created.id)).get();
    expect(column?.content).toBe("Middle of the chat.\n");
    // getContent serves the column verbatim.
    expect(await summaryStore.getContent(created.id)).toBe("Middle of the chat.\n");
    expect(await summaryStore.getById(created.id)).toMatchObject({ content: "Middle of the chat.\n" });

    // The store writes no file — the data dir gets nothing.
    expect(await Bun.file(summaryPath(dataRoot, created.id)).exists()).toBe(false);
  });

  test("update stores the rewritten text in the column; getContent follows the column, not a file", async () => {
    const { dataRoot, db, summaryStore, chatStore } = await makeStore();
    const chat = await chatStore.createChat({ characterId: "char_1", title: "T", promptPresetId: null });
    const branchId = chat.activeBranchId;

    const created = await summaryStore.create({
      chatId: chat.id,
      branchId,
      content: "Middle of the chat.",
      summarizedFrom: 1,
      summarizedTo: 50,
    });

    await summaryStore.update(created.id, { content: "Rewritten body." });
    const column = db.select({ content: schema.chatSummaries.content }).from(schema.chatSummaries).where(eq(schema.chatSummaries.id, created.id)).get();
    expect(column?.content).toBe("Rewritten body.\n");
    expect(await summaryStore.getContent(created.id)).toBe("Rewritten body.\n");
    expect(await Bun.file(summaryPath(dataRoot, created.id)).exists()).toBe(false);
  });

  test("updateContent stores the text in the column too", async () => {
    const { db, summaryStore, chatStore } = await makeStore();
    const chat = await chatStore.createChat({ characterId: "char_1", title: "T", promptPresetId: null });
    const branchId = chat.activeBranchId;

    const created = await summaryStore.create({
      chatId: chat.id,
      branchId,
      content: "Middle of the chat.",
      summarizedFrom: 1,
      summarizedTo: 50,
    });

    await summaryStore.updateContent(created.id, "Updated via updateContent.");
    const column = db.select({ content: schema.chatSummaries.content }).from(schema.chatSummaries).where(eq(schema.chatSummaries.id, created.id)).get();
    expect(column?.content).toBe("Updated via updateContent.\n");
    expect(await summaryStore.getContent(created.id)).toBe("Updated via updateContent.\n");
  });

  test("delete removes only the DB row — a summary .md already on disk survives the delete", async () => {
    const { dataRoot, summaryStore, chatStore } = await makeStore();
    const chat = await chatStore.createChat({ characterId: "char_1", title: "T", promptPresetId: null });
    const branchId = chat.activeBranchId;

    const created = await summaryStore.create({
      chatId: chat.id,
      branchId,
      content: "Middle of the chat.",
      summarizedFrom: 1,
      summarizedTo: 50,
    });
    // A legacy file from the dual-write era sits on disk (seeded verbatim — the
    // new store must leave every already-existing file alone; SU-8 moves them).
    const legacyPath = summaryPath(dataRoot, created.id);
    await Bun.write(legacyPath, "Middle of the chat.\n");

    await summaryStore.delete(created.id);

    expect(await summaryStore.getById(created.id)).toBeNull();
    expect(await Bun.file(legacyPath).exists()).toBe(true);
  });

  test("a legacy row the reconcile pass has not filled (content NULL) reads as ''", async () => {
    const { db, summaryStore, chatStore } = await makeStore();
    const chat = await chatStore.createChat({ characterId: "char_1", title: "T", promptPresetId: null });
    const branchId = chat.activeBranchId;

    db.insert(schema.chatSummaries).values({
      id: "chat_summary_surec_unfilled",
      chatId: chat.id,
      branchId,
      label: "",
      summarizedFrom: 1,
      summarizedTo: 10,
      includeInContext: 1,
      excludeSummarized: 1,
      source: "manual",
      sortOrder: 0,
      contentHash: null,
      content: null,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    }).run();

    expect(await summaryStore.getContent("chat_summary_surec_unfilled")).toBe("");
  });

  test("getContent on a missing id returns ''", async () => {
    const { summaryStore } = await makeStore();
    expect(await summaryStore.getContent("chat_summary_never_created")).toBe("");
  });
});
