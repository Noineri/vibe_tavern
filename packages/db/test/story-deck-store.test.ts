import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { StoryDeck } from "@vibe-tavern/domain";
import { createDb } from "../src/db-connection.js";
import * as schema from "../src/db-schema.js";
import { StoryCardBindError, StoryDeckStore } from "../src/stores/story-deck-store.js";
import type { StoreClock, StoreIdGenerator } from "../src/persistence.js";

// DIRECTOR_DECK_CALENDAR_PLAN DK-3 — the per-branch story deck store. Mirrors
// agent-plan-chat-owner.test.ts (SC-0h): the same character → chat → branches
// bootstrap (the owner columns carry real FKs, so the parent rows must exist
// and cascade deletes are testable) and the same advancing-clock/id fixtures.

const FIXED_NOW = "2026-11-07T00:00:00.000Z";
let clockBase = Date.parse(FIXED_NOW);
let clockStep = 0;
function makeClock(): StoreClock {
  return { now: () => new Date(clockBase + clockStep++ * 1_000).toISOString() };
}
let idCounter = 0;
const idGen: StoreIdGenerator = { next: (prefix) => `${prefix}_dk3_${++idCounter}` };

const PAIR = { chatId: "chat_1", branchId: "brnch_1" };
const OTHER_PAIR = { chatId: "chat_1", branchId: "brnch_2" };
const DECK: StoryDeck = {
  cards: [
    { id: "card_1", suit: "threat", title: "The door won't hold", body: "Something pushes back." },
    { id: "card_2", suit: "discovery", title: "A hidden ledger", body: "" },
  ],
};
const EMPTY_DECK: StoryDeck = { cards: [] };

/** character → chat → branches. createDb(":memory:") runs the real migrations,
 *  so story_branch_decks (migration 0137) is present. */
function bootstrap(db: Awaited<ReturnType<typeof createDb>>, chatId: string, branchIds: string[]) {
  db.insert(schema.characters).values({
    id: "char_1", name: "TestChar", description: "",
    alternateGreetingsJson: "[]", extensionsJson: "{}", tagsJson: "[]",
    status: "active", createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  }).run();
  db.insert(schema.chats).values({
    id: chatId, characterId: "char_1", personaId: null,
    activeBranchId: branchIds[0]!, promptPresetId: null,
    title: "Test chat", summary: "", messageHistoryLimit: 0,
    status: "active", createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
  }).run();
  for (const [i, branchId] of branchIds.entries()) {
    db.insert(schema.chatBranches).values({
      id: branchId, chatId, parentBranchId: null,
      forkedFromMessageId: null, label: i === 0 ? "main" : "fork", createdAt: FIXED_NOW,
    }).run();
  }
}

async function setup(chatId = "chat_1", branchIds = ["brnch_1", "brnch_2"]) {
  clockStep = 0;
  const db = await createDb(":memory:");
  bootstrap(db, chatId, branchIds);
  const store = new StoryDeckStore(db, { clock: makeClock(), idGenerator: idGen });
  return { db, store };
}

describe("StoryDeckStore (DK-3)", () => {
  test("save/get round-trips a branch deck; no row reads null", async () => {
    const { store } = await setup();

    expect(await store.get(PAIR.chatId, PAIR.branchId)).toBeNull();
    await store.save(PAIR.chatId, PAIR.branchId, DECK);
    expect(await store.get(PAIR.chatId, PAIR.branchId)).toEqual(DECK);
  });

  test("pairs are isolated — the neighbor branch never collides", async () => {
    const { store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, DECK);
    const otherDeck: StoryDeck = { cards: [{ ...DECK.cards[0]!, title: "Neighbor card" }] };
    await store.save(OTHER_PAIR.chatId, OTHER_PAIR.branchId, otherDeck);

    expect((await store.get(OTHER_PAIR.chatId, OTHER_PAIR.branchId))?.cards[0]?.title).toBe("Neighbor card");
    expect((await store.get(PAIR.chatId, PAIR.branchId))?.cards[0]?.title).toBe("The door won't hold");
  });

  test("upsert rewrites content, bumps updated_at, and keeps one row per pair", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, DECK);
    const before = await db
      .select()
      .from(schema.storyBranchDecks)
      .where(eq(schema.storyBranchDecks.branchId, "brnch_1"))
      .get();
    const replacement: StoryDeck = { cards: [{ ...DECK.cards[0]!, title: "Revised card" }] };

    await store.save(PAIR.chatId, PAIR.branchId, replacement);

    const rows = await db.select().from(schema.storyBranchDecks).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(before?.id);
    expect(rows[0]!.updatedAt > before!.updatedAt).toBe(true);
    expect(await store.get(PAIR.chatId, PAIR.branchId)).toEqual(replacement);
  });

  test("an EMPTY deck save keeps the row with empty content; GET reads the empty deck back", async () => {
    const { db, store } = await setup();

    await store.save(PAIR.chatId, PAIR.branchId, EMPTY_DECK);

    // Named representation (DK-3): the row is KEPT — no special empty case,
    // the plan store's convention. Only a missing row reads null.
    const rows = await db.select().from(schema.storyBranchDecks).all();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.contentJson)).toEqual({ cards: [] });
    expect(await store.get(PAIR.chatId, PAIR.branchId)).toEqual(EMPTY_DECK);
  });

  test("DB layer: the unique (chat_id, branch_id) index rejects a second row for a pair", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, DECK);

    expect(() => {
      db.insert(schema.storyBranchDecks).values({
        id: "story_deck_dup", chatId: "chat_1", branchId: "brnch_1",
        contentJson: JSON.stringify(DECK),
        createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
      }).run();
    }).toThrow();
  });

  test("deleting the branch cascades its deck — the neighbor branch's deck survives", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, DECK);
    await store.save(OTHER_PAIR.chatId, OTHER_PAIR.branchId, { cards: [{ ...DECK.cards[0]!, title: "Survivor" }] });

    db.delete(schema.chatBranches).where(eq(schema.chatBranches.id, "brnch_1")).run();

    expect(await store.get(PAIR.chatId, PAIR.branchId)).toBeNull();
    expect((await store.get(OTHER_PAIR.chatId, OTHER_PAIR.branchId))?.cards[0]?.title).toBe("Survivor");
    // The chat row itself survives a branch delete.
    expect(
      await db.select().from(schema.chats).where(eq(schema.chats.id, "chat_1")).all(),
    ).toHaveLength(1);
  });

  test("deleting the chat cascades every branch deck it owns", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, DECK);
    await store.save(OTHER_PAIR.chatId, OTHER_PAIR.branchId, DECK);

    db.delete(schema.chats).where(eq(schema.chats.id, "chat_1")).run();

    expect(await db.select().from(schema.storyBranchDecks).all()).toEqual([]);
    expect(await store.get(PAIR.chatId, PAIR.branchId)).toBeNull();
    expect(await store.get(OTHER_PAIR.chatId, OTHER_PAIR.branchId)).toBeNull();
  });

  test("returns null without throwing for malformed content_json", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, DECK);
    await db
      .update(schema.storyBranchDecks)
      .set({ contentJson: "not json" })
      .where(eq(schema.storyBranchDecks.branchId, "brnch_1"))
      .run();

    expect(await store.get(PAIR.chatId, PAIR.branchId)).toBeNull();
  });
});

function insertUserMessage(
  db: Awaited<ReturnType<typeof createDb>>,
  id: string,
  chatId: string,
  branchId: string,
  position: number,
) {
  db.insert(schema.messages)
    .values({
      id,
      chatId,
      branchId,
      role: "user",
      authorType: "user",
      content: `msg ${id}`,
      state: "final",
      position,
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
    })
    .run();
}

describe("StoryDeckStore message-bound lifecycle (Wave 5 DK-20b)", () => {
  const TWO_MODE_STAGED_DECK: StoryDeck = {
    cards: [
      { id: "card_1", suit: "threat", title: "The door won't hold", body: "Something pushes back." },
      { id: "card_2", suit: "discovery", title: "A hidden ledger", body: "Tucked behind the hearth." },
    ],
    activeMode: "tarot",
    tarot: {
      initialized: true,
      preset: "major22",
      drawCount: 3,
      cards: [
        { id: "tarot_major-13-death", catalogKey: "major-13-death", name: "Death" },
        { id: "tarot_major-08-strength", catalogKey: "major-08-strength", name: "Strength" },
      ],
    },
    staged: [
      { kind: "event", id: "card_1", suit: "threat", title: "The door won't hold", body: "Something pushes back." },
      { kind: "tarot", id: "tarot_major-13-death", catalogKey: "major-13-death", name: "Death" },
    ],
    stagedRevision: 2,
  };

  test("bindStagedAndConsumeInTx atomically binds stacked cards, consumes event cards, and keeps tarot cards", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, TWO_MODE_STAGED_DECK);
    insertUserMessage(db, "msg_u1", PAIR.chatId, PAIR.branchId, 0);

    const boundCount = db.transaction((tx) =>
      store.bindStagedAndConsumeInTx(tx, PAIR.chatId, PAIR.branchId, 2, "msg_u1"),
    );

    expect(boundCount).toBe(2);
    expect(await store.getCardsForMessage("msg_u1")).toEqual(TWO_MODE_STAGED_DECK.staged!);

    const after = await store.get(PAIR.chatId, PAIR.branchId);
    expect(after?.cards.map((c) => c.id)).toEqual(["card_2"]);
    expect(after?.tarot?.cards.map((c) => c.id)).toEqual([
      "tarot_major-13-death",
      "tarot_major-08-strength",
    ]);
    expect(after?.staged).toEqual([]);
    expect(after?.stagedRevision).toBe(3);
  });

  test("bindStagedAndConsumeInTx throws StoryCardBindError on stale stagedRevision without mutating DB", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, TWO_MODE_STAGED_DECK);
    insertUserMessage(db, "msg_u1", PAIR.chatId, PAIR.branchId, 0);

    expect(() =>
      db.transaction((tx) =>
        store.bindStagedAndConsumeInTx(tx, PAIR.chatId, PAIR.branchId, 1, "msg_u1"),
      ),
    ).toThrow(StoryCardBindError);

    expect(await store.getCardsForMessage("msg_u1")).toEqual([]);
    expect(await store.get(PAIR.chatId, PAIR.branchId)).toEqual(TWO_MODE_STAGED_DECK);
  });

  test("bindStagedAndConsumeInTx returns 0 when staged is empty", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, { cards: DECK.cards, staged: [], stagedRevision: 1 });
    insertUserMessage(db, "msg_u1", PAIR.chatId, PAIR.branchId, 0);

    const boundCount = db.transaction((tx) =>
      store.bindStagedAndConsumeInTx(tx, PAIR.chatId, PAIR.branchId, 1, "msg_u1"),
    );

    expect(boundCount).toBe(0);
    expect(await db.select().from(schema.messageStoryCards).all()).toEqual([]);
  });

  test("rollbackRelease removes binding, restores consumed event cards, and re-stages rolled-back cards", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, TWO_MODE_STAGED_DECK);
    insertUserMessage(db, "msg_u1", PAIR.chatId, PAIR.branchId, 0);
    db.transaction((tx) =>
      store.bindStagedAndConsumeInTx(tx, PAIR.chatId, PAIR.branchId, 2, "msg_u1"),
    );

    await store.rollbackRelease("msg_u1");

    expect(await store.getCardsForMessage("msg_u1")).toEqual([]);
    const after = await store.get(PAIR.chatId, PAIR.branchId);
    expect(after?.cards.map((c) => c.id)).toEqual(["card_2", "card_1"]);
    expect(after?.staged).toEqual(TWO_MODE_STAGED_DECK.staged);
    expect(after?.stagedRevision).toBe(4);
  });

  test("restoreEventCardsFromMessage restores event cards idempotently without duplicating or touching tarot/staged", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, TWO_MODE_STAGED_DECK);
    insertUserMessage(db, "msg_u1", PAIR.chatId, PAIR.branchId, 0);
    db.transaction((tx) =>
      store.bindStagedAndConsumeInTx(tx, PAIR.chatId, PAIR.branchId, 2, "msg_u1"),
    );

    expect(await store.restoreEventCardsFromMessage("msg_u1")).toBe(1);
    expect(await store.restoreEventCardsFromMessage("msg_u1")).toBe(0);

    const after = await store.get(PAIR.chatId, PAIR.branchId);
    expect(after?.cards.map((c) => c.id)).toEqual(["card_2", "card_1"]);
    expect(after?.staged).toEqual([]);
    expect(after?.tarot?.cards).toHaveLength(2);

    // Deleting the message cascades message_story_cards.
    db.delete(schema.messages).where(eq(schema.messages.id, "msg_u1")).run();
    expect(await store.getCardsForMessage("msg_u1")).toEqual([]);
  });

  test("getCardsForMessages batches reads and forkCopyMessageCardsInTx clones rows onto new branch", async () => {
    const { db, store } = await setup();
    await store.save(PAIR.chatId, PAIR.branchId, TWO_MODE_STAGED_DECK);
    insertUserMessage(db, "msg_u1", PAIR.chatId, PAIR.branchId, 0);
    insertUserMessage(db, "msg_u2", PAIR.chatId, PAIR.branchId, 1);
    db.transaction((tx) =>
      store.bindStagedAndConsumeInTx(tx, PAIR.chatId, PAIR.branchId, 2, "msg_u1"),
    );

    const batch = await store.getCardsForMessages(["msg_u1", "msg_u2"]);
    expect(batch.get("msg_u1")).toEqual(TWO_MODE_STAGED_DECK.staged!);
    expect(batch.has("msg_u2")).toBe(false);

    insertUserMessage(db, "msg_fork_u1", PAIR.chatId, OTHER_PAIR.branchId, 0);
    const copied = db.transaction((tx) =>
      store.forkCopyMessageCardsInTx(tx, new Map([["msg_u1", "msg_fork_u1"], ["msg_u2", "msg_fork_u2"]]), OTHER_PAIR.branchId),
    );
    expect(copied).toBe(1);

    // Deleting source branch leaves forked message cards intact on target branch.
    db.delete(schema.chatBranches).where(eq(schema.chatBranches.id, PAIR.branchId)).run();
    expect(await store.getCardsForMessage("msg_fork_u1")).toEqual(TWO_MODE_STAGED_DECK.staged!);
  });
});
