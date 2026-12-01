import { describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StoryCardBindError,
  createStoreContainer,
  type StoreContainer,
} from "@vibe-tavern/db";
import {
  brandId,
  type AssemblePromptResponse,
  type ChatBranchId,
  type ChatId,
  type MessageId,
  type StoryDeck,
} from "@vibe-tavern/domain";
import { resolveStoryCardCommit } from "../src/api/adapters/chat-send-commit.js";
import { ChatApplicationService } from "../src/domain/chat/chat-application-service.js";
import type { ChatModeAssembleResult } from "../src/domain/chat/chat-mode-strategy.js";
import { createChatRuntime, type ChatRuntime } from "../src/runtime/session/session-runtime-chat.js";
import { makeSessionSnapshot } from "./insights-test-builders.js";
import { strictTestDouble } from "./strict-test-double.js";

const STAGED_DECK: StoryDeck = {
  cards: [
    { id: "ev_1", suit: "threat", title: "Alarms sound", body: "Guards lock the doors." },
    { id: "ev_2", suit: "discovery", title: "Secret key", body: "Hidden behind the portrait." },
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
    { kind: "event", id: "ev_1", suit: "threat", title: "Alarms sound", body: "Guards lock the doors." },
    { kind: "tarot", id: "tarot_major-13-death", catalogKey: "major-13-death", name: "Death" },
  ],
  stagedRevision: 3,
};

async function setupFixture(options?: { failAssemble?: boolean }): Promise<{
  stores: StoreContainer;
  chatApp: ChatApplicationService;
  chatRuntime: ChatRuntime;
  chatId: ChatId;
  branchId: ChatBranchId;
}> {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-story-cards-lc-"));
  const stores = await createStoreContainer(":memory:", dataRoot);
  await Promise.all([
    stores.personas.ensureDefault(),
    stores.presets.ensureDefault(),
    stores.uiSettings.ensureDefaults(),
  ]);
  const character = await stores.characters.create({ name: "DeckHero", firstMessage: "Hello." });
  const persona = await stores.personas.getDefault();
  const chat = await stores.chats.createChat({
    characterId: character.id,
    personaId: persona?.id,
    title: "Story cards lifecycle",
    promptPresetId: null,
    mode: "rp",
  });
  const chatId = brandId<ChatId>(chat.id);
  const branchId = brandId<ChatBranchId>(chat.activeBranchId);
  const chatApp = new ChatApplicationService(
    stores.chats,
    stores.messages,
    stores.diceRolls,
    stores.experiences,
    stores,
  );
  const chatRuntime = createChatRuntime(stores, {
    chatApp,
    assemblePrompt: async (cid, bid) => {
      if (options?.failAssemble) {
        throw new Error("simulated-assembly-failure");
      }
      const prompt: AssemblePromptResponse = {
        layers: [],
        tokenAccounting: {},
        activatedLoreEntries: [],
        scriptInjections: [],
        retrievedMemories: [],
        finalPayload: { messages: [] },
      };
      const result: ChatModeAssembleResult = {
        prompt,
        branchId: bid ?? branchId,
        promptTraceDraft: {
          chatId: cid,
          branchId: bid ?? branchId,
          model: "test-model",
          presetName: "Default",
          assembledLayers: [],
          tokenAccounting: {},
          finalPayload: { messages: [] },
          activatedLoreEntries: [],
          activatedLoreDetail: [],
          scriptInjections: [],
          retrievedMemories: [],
          latencyMs: 0,
          presetId: null,
        },
      };
      return result;
    },
    getSnapshot: async () => makeSessionSnapshot(),
    buildMessageResponse: async () => { throw new Error("unexpected buildMessageResponse"); },
    buildVariantResponse: async () => { throw new Error("unexpected buildVariantResponse"); },
    buildBranchResponse: async () => { throw new Error("unexpected buildBranchResponse"); },
    buildBranchMetaResponse: async () => { throw new Error("unexpected buildBranchMetaResponse"); },
    buildChatListResponse: async () => { throw new Error("unexpected buildChatListResponse"); },
    chatOrder: strictTestDouble({}, "chatOrder"),
  });

  return { stores, chatApp, chatRuntime, chatId, branchId };
}

describe("Story Cards lifecycle (Wave 5 DK-21b)", () => {
  it("resolveStoryCardCommit maps optional wire commit cleanly", () => {
    expect(resolveStoryCardCommit({})).toBeUndefined();
    expect(resolveStoryCardCommit({ storyCardCommit: { stagedRevision: 5 } })).toEqual({ stagedRevision: 5 });
  });

  it("prepareLiveTurn atomically binds stacked cards, consumes event cards, retains Tarot cards, and clears staged", async () => {
    const { stores, chatRuntime, chatId, branchId } = await setupFixture();
    await stores.storyDecks.save(chatId, branchId, STAGED_DECK);

    const prepared = await chatRuntime.prepareLiveTurn(
      chatId,
      "I open the gate.",
      "test-model",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { stagedRevision: 3 },
    );

    expect(prepared.userMessage).toBeDefined();
    const userMessageId = prepared.userMessage!.id;

    // Bound immutable snapshot persists on the saved user message (reused by
    // resend, regenerate/swipe, and generation queue).
    expect(await stores.storyDecks.getCardsForMessage(userMessageId)).toEqual(STAGED_DECK.staged!);

    const after = await stores.storyDecks.get(chatId, branchId);
    expect(after?.cards.map((c) => c.id)).toEqual(["ev_2"]);
    expect(after?.tarot?.cards.map((c) => c.id)).toEqual([
      "tarot_major-13-death",
      "tarot_major-08-strength",
    ]);
    expect(after?.staged).toEqual([]);
    expect(after?.stagedRevision).toBe(4);
  });

  it("stale stagedRevision throws StoryCardBindError before persisting any user message", async () => {
    const { stores, chatRuntime, chatId, branchId } = await setupFixture();
    await stores.storyDecks.save(chatId, branchId, STAGED_DECK);

    await expect(
      chatRuntime.prepareLiveTurn(
        chatId,
        "Stale send.",
        "test-model",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { stagedRevision: 2 },
      ),
    ).rejects.toThrow(StoryCardBindError);

    const messages = await stores.messages.getMessages(branchId);
    expect(messages.filter((m) => m.role === "user")).toHaveLength(0);
    expect(await stores.storyDecks.get(chatId, branchId)).toEqual(STAGED_DECK);
  });

  it("assembly failure rolls back bound cards, restores event deck & staged list, and removes ghost user message", async () => {
    const { stores, chatRuntime, chatId, branchId } = await setupFixture({ failAssemble: true });
    await stores.storyDecks.save(chatId, branchId, STAGED_DECK);

    await expect(
      chatRuntime.prepareLiveTurn(
        chatId,
        "Fails during prompt assembly.",
        "test-model",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { stagedRevision: 3 },
      ),
    ).rejects.toThrow("simulated-assembly-failure");

    const messages = await stores.messages.getMessages(branchId);
    expect(messages.filter((m) => m.role === "user")).toHaveLength(0);

    const after = await stores.storyDecks.get(chatId, branchId);
    expect(after?.cards.map((c) => c.id)).toEqual(["ev_2", "ev_1"]);
    expect(after?.staged).toEqual(STAGED_DECK.staged);
    expect(after?.stagedRevision).toBe(5);
  });

  it("deleteMessage restores bound event cards idempotently and drops bound Tarot snapshot without duplicating Tarot", async () => {
    const { stores, chatApp, chatRuntime, chatId, branchId } = await setupFixture();
    await stores.storyDecks.save(chatId, branchId, STAGED_DECK);

    const prepared = await chatRuntime.prepareLiveTurn(
      chatId,
      "Play cards then delete me.",
      "test-model",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { stagedRevision: 3 },
    );
    const userMessageId = prepared.userMessage!.id;

    await chatApp.deleteMessage(userMessageId);

    // Event card returned to the branch deck; Tarot deck untouched; binding row gone.
    expect(await stores.storyDecks.getCardsForMessage(userMessageId)).toEqual([]);
    const after = await stores.storyDecks.get(chatId, branchId);
    expect(after?.cards.map((c) => c.id)).toEqual(["ev_2", "ev_1"]);
    expect(after?.tarot?.cards).toHaveLength(2);
    expect(after?.staged).toEqual([]);
  });

  it("createBranch clones message_story_cards onto forked user messages inside forkBranch", async () => {
    const { stores, chatApp, chatRuntime, chatId, branchId } = await setupFixture();
    await stores.storyDecks.save(chatId, branchId, STAGED_DECK);

    const prepared = await chatRuntime.prepareLiveTurn(
      chatId,
      "Fork point with cards.",
      "test-model",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { stagedRevision: 3 },
    );
    const sourceMsgId = prepared.userMessage!.id;

    const forked = await chatApp.createBranch(chatId, {
      sourceBranchId: branchId,
      forkedFromMessageId: brandId<MessageId>(sourceMsgId),
      label: "alt-timeline",
      activateFork: false,
    });

    const forkedMessages = await stores.messages.getMessages(forked.branchId);
    const forkedUserMsg = forkedMessages.find((m) => m.role === "user" && m.content === "Fork point with cards.");
    expect(forkedUserMsg).toBeDefined();
    expect(forkedUserMsg!.id).not.toBe(sourceMsgId);
    expect(await stores.storyDecks.getCardsForMessage(forkedUserMsg!.id)).toEqual(STAGED_DECK.staged!);
  });
});
