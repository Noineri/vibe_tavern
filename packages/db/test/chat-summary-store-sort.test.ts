import { describe, test, expect } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createDb, type AppDb } from "../src/db-connection.js";
import * as schema from "../src/db-schema.js";
import { ContentStore } from "../src/content-store.js";
import { createFileStore, STORAGE_FOLDERS } from "../src/file-store.js";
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
  const content = new ContentStore({ fileStore: createFileStore(dataRoot) });
  return {
    dataRoot,
    db,
    chatStore: new ChatStore(db, { clock: tickClock, idGenerator: idGen }),
    summaryStore: new ChatSummaryStore(db, { clock: tickClock, idGenerator: idGen, content }),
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

// Storage Unification SU-1 characterization pin: today the summary TEXT lives
// ONLY in data/summaries/<id>.md — the DB row holds metadata + a content hash,
// never the text. getContent returns the file's text verbatim. Green on
// arrival by design (pins existing behavior); Wave 2 moves the text into
// chat_summaries.content and Wave 3 switches the reads — every value asserted
// here must stay identical across that move.
describe("ChatSummaryStore.getContent — storage-unification characterization (pins today's text read)", () => {
  test("pins today's read: getContent returns the summaries/<id>.md file text verbatim — the file is the only text copy", async () => {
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

    // The .md file holds the text (writeText appends the trailing newline).
    const filePath = join(dataRoot, STORAGE_FOLDERS.summaries, `${created.id}.md`);
    const fileText = await Bun.file(filePath).text();
    expect(fileText).toBe("Middle of the chat.\n");
    // getContent IS the file's text, verbatim — the DB row cannot serve it.
    expect(await summaryStore.getContent(created.id)).toBe(fileText);

    // update rewrites the file; getContent follows the file, not the row.
    await summaryStore.update(created.id, { content: "Rewritten body." });
    const afterUpdate = await Bun.file(filePath).text();
    expect(afterUpdate).toBe("Rewritten body.\n");
    expect(await summaryStore.getContent(created.id)).toBe(afterUpdate);
  });
});
