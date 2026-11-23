import { describe, expect, it } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecordProposal } from "@vibe-tavern/api-contracts";
import { createStoreContainer, ServicePromptProfileStore, type StoreContainer } from "@vibe-tavern/db";
import {
  brandId,
  type ChatBranchId,
  type ChatId,
  type MessageId,
  type StoryDeck,
} from "@vibe-tavern/domain";
import {
  buildSidechatDirectorTools,
  sidechatDeckProposalInputSchema,
  STORY_DECK_RECORD_TYPE,
} from "../src/domain/agent/kinds/sidechat/sidechat-director-tools.js";
import { ChatApplicationService } from "../src/domain/chat/chat-application-service.js";
import { PromptAssemblyService } from "../src/domain/prompt/prompt-assembly-service.js";
import { StaticPromptResolver } from "../src/domain/prompt/prompt-resolver.js";
import { RegexHookService } from "../src/domain/regex/regex-hook-service.js";
import {
  SIDECHAT_RECORD_PROPOSAL_REGISTRY,
  type SidechatRecordProposalDeps,
} from "../src/domain/sidechat/sidechat-objective-proposal.js";
import { buildMessagesWithVariants } from "../src/runtime/session/session-runtime-messages.js";
import { strictTestDouble } from "./strict-test-double.js";

async function setupChat(): Promise<{
  stores: StoreContainer;
  chatApp: ChatApplicationService;
  promptService: PromptAssemblyService;
  chatId: ChatId;
  branchId: ChatBranchId;
}> {
  const dataRoot = await mkdtemp(join(tmpdir(), "vt-story-cards-pp-"));
  const stores = await createStoreContainer(":memory:", dataRoot);
  await Promise.all([
    stores.personas.ensureDefault(),
    stores.presets.ensureDefault(),
    stores.uiSettings.ensureDefaults(),
  ]);
  const character = await stores.characters.create({
    name: "Aria",
    description: "A tavern keeper.",
    firstMessage: "Welcome in.",
  });
  const persona = await stores.personas.getDefault();
  const chat = await stores.chats.createChat({
    characterId: character.id,
    personaId: persona?.id,
    title: "Story cards prompt & proposal",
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
  const promptService = new PromptAssemblyService(
    stores,
    new StaticPromptResolver(stores, new RegexHookService(stores)),
    stores.content.fileStore,
  );
  return { stores, chatApp, promptService, chatId, branchId };
}

describe("Story Cards prompt hydration & DTO projection (Wave 5 DK-21c)", () => {
  it("hydrates story_cards layer on trailing user turn, reuses on regenerate/queue excludeMessageIds, and does not leak to next turn", async () => {
    const { stores, chatApp, promptService, chatId, branchId } = await setupChat();
    const deck: StoryDeck = {
      cards: [{ id: "ev_1", suit: "mystery", title: "Hidden key", body: "A brass key slides under the door." }],
      activeMode: "tarot",
      tarot: {
        initialized: true,
        preset: "major22",
        drawCount: 3,
        cards: [{ id: "tarot_major-13-death", catalogKey: "major-13-death", name: "Death" }],
      },
      staged: [
        { kind: "event", id: "ev_1", suit: "mystery", title: "Hidden key", body: "A brass key slides under the door." },
        { kind: "tarot", id: "tarot_major-13-death", catalogKey: "major-13-death", name: "Death" },
      ],
      stagedRevision: 1,
    };
    await stores.storyDecks.save(chatId, branchId, deck);

    const userMsg = await chatApp.appendUserMessage(
      chatId,
      { content: "I check the threshold.", mode: "reply", storyCardCommit: { stagedRevision: 1 } },
      branchId,
    );

    // 1. Live turn assembly emits `story_cards` layer with event + names-only Tarot.
    const liveAssembled = await promptService.assembleForChat({ chatId, branchId, model: "test-model" });
    const liveLayer = liveAssembled.prompt.layers.find((l) => l.id === "story_cards");
    expect(liveLayer).toBeDefined();
    expect(liveLayer!.text).toContain("Hidden key: A brass key slides under the door.");
    expect(liveLayer!.text).toContain("Death");

    // 2. Assistant reply arrives → next turn does NOT leak `story_cards`.
    const assistantMsg = await stores.messages.addMessage({
      chatId,
      branchId,
      role: "assistant",
      authorType: "character",
      content: "A brass key glints on the stone.",
    });

    // 3. Regenerate / generation-queue excludes target assistant message →
    // trailing message is again `userMsg`, so bound cards are automatically reused!
    const regenAssembled = await promptService.assembleForChat({
      chatId,
      branchId,
      model: "test-model",
      excludeMessageIds: [brandId<MessageId>(assistantMsg.id)],
    });
    const regenLayer = regenAssembled.prompt.layers.find((l) => l.id === "story_cards");
    expect(regenLayer).toBeDefined();
    expect(regenLayer!.sourceId).toBe(userMsg.id);
    expect(regenLayer!.text).toContain("Hidden key: A brass key slides under the door.");

    // 4. Subsequent plain user message → no `story_cards` layer emitted.
    const nextUserMsg = await chatApp.appendUserMessage(
      chatId,
      { content: "I pocket it and stand up.", mode: "reply" },
      branchId,
    );
    const nextTurnAssembled = await promptService.assembleForChat({ chatId, branchId, model: "test-model" });
    expect(nextTurnAssembled.prompt.layers.find((l) => l.id === "story_cards")).toBeUndefined();

    // 5. DTO hydration attaches `storyCards` ONLY on user messages carrying bound cards.
    const allMsgs = await stores.messages.getMessages(branchId);
    const dtos = await buildMessagesWithVariants(stores, allMsgs, branchId);
    const dtoWithCards = dtos.find((m) => m.id === userMsg.id);
    const dtoAssistant = dtos.find((m) => m.id === assistantMsg.id);
    const dtoPlainUser = dtos.find((m) => m.id === nextUserMsg.id);
    expect(dtoWithCards?.storyCards).toEqual(deck.staged!);
    expect(dtoAssistant?.storyCards).toBeUndefined();
    expect(dtoPlainUser?.storyCards).toBeUndefined();
  });
});

describe("Director propose_deck Tarot mode (Wave 5 DK-21c)", () => {
  it("proposes Tarot cards and applies them without mutating event cards while enabling storyPlanEnabled", async () => {
    const { stores, chatId, branchId } = await setupChat();
    const existingEventCard = { id: "ev_keep", suit: "change" as const, title: "Storm", body: "Rain pours." };
    await stores.storyDecks.save(chatId, branchId, { cards: [existingEventCard] });

    // Schema validation rejects empty/mismatched payloads.
    expect(sidechatDeckProposalInputSchema.safeParse({ mode: "tarot" }).success).toBe(false);
    expect(sidechatDeckProposalInputSchema.safeParse({ mode: "tarot", cards: [existingEventCard] }).success).toBe(false);
    expect(
      sidechatDeckProposalInputSchema.safeParse({
        mode: "tarot",
        tarotCards: [{ id: "tmp_1", name: "Velvet Curtain" }],
      }).success,
    ).toBe(true);

    const tools = buildSidechatDirectorTools({
      toolSet: { propose_deck: true },
      owner: { chatId, branchId },
      loadCharacterProfileMd: async () => "",
      loadBranchPlan: async () => null,
      loadTrackerGrounding: async () => null,
    });

    const execute = tools.propose_deck!.execute as (
      args: unknown,
      ctx: { toolCallId: string; messages: unknown[] },
    ) => Promise<RecordProposal>;
    const proposal = await execute(
      {
        mode: "tarot",
        tarotCards: [
          { id: "tmp_1", name: "Velvet Curtain" },
          { id: "tmp_2", catalogKey: "suit-cups", name: "Broken Chalice" },
        ],
        summary: "Club-themed Tarot motifs",
      },
      { toolCallId: "tc_tarot_1", messages: [] },
    );

    expect(proposal.recordType).toBe(STORY_DECK_RECORD_TYPE);
    const entry = SIDECHAT_RECORD_PROPOSAL_REGISTRY[STORY_DECK_RECORD_TYPE]!;
    expect(entry.matches(proposal)).toBe(true);

    const applyDeps = strictTestDouble<SidechatRecordProposalDeps>(
      {
        chats: stores.chats,
        agentPlans: stores.agentPlans,
        storyDecks: stores.storyDecks,
      },
      "SidechatRecordProposalDeps (story-deck)",
    );

    await entry.apply({
      deps: applyDeps,
      chatId,
      branchId,
      proposal,
      body: {},
    });

    const saved = await stores.storyDecks.get(chatId, branchId);
    // Event cards stayed completely untouched.
    expect(saved?.cards).toEqual([existingEventCard]);
    // Tarot deck initialized with fresh minted ids.
    expect(saved?.tarot?.initialized).toBe(true);
    expect(saved?.tarot?.cards).toHaveLength(2);
    expect(saved?.tarot?.cards[0]!.id.startsWith("tarot_")).toBe(true);
    expect(saved?.tarot?.cards[0]!.id).not.toBe("tmp_1");
    expect(saved?.tarot?.cards[0]!.name).toBe("Velvet Curtain");
    expect(saved?.tarot?.cards[1]!.catalogKey).toBe("suit-cups");
    // Auto-enabled storyPlanEnabled.
    const chatAfter = await stores.chats.getById(chatId);
    expect(chatAfter?.insightsConfig.storyPlanEnabled).toBe(true);

    // Accepting an events proposal later preserves the Tarot collection untouched!
    const eventProposal = await execute(
      {
        cards: [{ id: "tmp_ev", suit: "encounter", title: "Stranger", body: "Enters quietly." }],
      },
      { toolCallId: "tc_ev_1", messages: [] },
    );

    await entry.apply({ deps: applyDeps, chatId, branchId, proposal: eventProposal, body: {} });
    const afterBoth = await stores.storyDecks.get(chatId, branchId);
    expect(afterBoth?.cards).toHaveLength(2);
    expect(afterBoth?.tarot?.cards).toHaveLength(2);
  });

  it("applies active Service Prompt Profile overrides for story_event_cards and story_tarot while keeping fixed headers intact", async () => {
    const { stores, chatApp, promptService, chatId, branchId } = await setupChat();
    const profileStore = new ServicePromptProfileStore(stores.db);
    await profileStore.ensureDefaultServicePromptProfile();
    const customProfile = await profileStore.createServicePromptProfile({
      name: "Dramatic Deck",
      overrides: {
        story_event_cards: "Escalate this event immediately with visible consequences.",
        story_tarot: "Let the drawn Tarot motifs strongly color the scene's emotional turn.",
      },
    });
    await stores.uiSettings.update({ activeServicePromptProfileId: customProfile.id });

    const deck: StoryDeck = {
      cards: [{ id: "ev_1", suit: "threat", title: "Shattered lantern", body: "Oil pools across the floorboards." }],
      activeMode: "tarot",
      tarot: {
        initialized: true,
        preset: "major22",
        drawCount: 3,
        cards: [
          { id: "tarot_major-16-tower", catalogKey: "major-16-tower", name: "The Tower" },
          { id: "tarot_major-06-lovers", catalogKey: "major-06-lovers", name: "The Lovers" },
        ],
      },
      staged: [
        { kind: "event", id: "ev_1", suit: "threat", title: "Shattered lantern", body: "Oil pools across the floorboards." },
        { kind: "tarot", id: "tarot_major-16-tower", catalogKey: "major-16-tower", name: "The Tower" },
        { kind: "tarot", id: "tarot_major-06-lovers", catalogKey: "major-06-lovers", name: "The Lovers" },
      ],
      stagedRevision: 1,
    };
    await stores.storyDecks.save(chatId, branchId, deck);

    await chatApp.appendUserMessage(
      chatId,
      { content: "I reach for the lamp.", mode: "reply", storyCardCommit: { stagedRevision: 1 } },
      branchId,
    );

    const assembled = await promptService.assembleForChat({ chatId, branchId, model: "test-model" });
    const layer = assembled.prompt.layers.find((l) => l.id === "story_cards");
    expect(layer).toBeDefined();
    expect(layer!.text).toContain("[Story Event Cards]\n- Shattered lantern: Oil pools across the floorboards.\nEscalate this event immediately with visible consequences.");
    expect(layer!.text).toContain("[Story Tarot]\nDrawn cards: The Tower, The Lovers.\nLet the drawn Tarot motifs strongly color the scene's emotional turn.");
  });

  it("injects canonical English catalog Tarot names into the assembled prompt while preserving localized display names in message DTOs", async () => {
    const { stores, chatApp, promptService, chatId, branchId } = await setupChat();
    const deck: StoryDeck = {
      cards: [],
      activeMode: "tarot",
      tarot: {
        initialized: true,
        preset: "full78",
        drawCount: 3,
        cards: [
          { id: "tarot_major-16-tower", catalogKey: "major-16-tower", name: "La Tour" },
          { id: "tarot_minor-cups-01-ace", catalogKey: "minor-cups-01-ace", name: "As de Coupes" },
          { id: "tarot_custom_1", name: "Velvet Curtain" },
        ],
      },
      staged: [
        { kind: "tarot", id: "tarot_major-16-tower", catalogKey: "major-16-tower", name: "La Tour" },
        { kind: "tarot", id: "tarot_minor-cups-01-ace", catalogKey: "minor-cups-01-ace", name: "As de Coupes" },
        { kind: "tarot", id: "tarot_custom_1", name: "Velvet Curtain" },
      ],
      stagedRevision: 1,
    };
    await stores.storyDecks.save(chatId, branchId, deck);

    const userMsg = await chatApp.appendUserMessage(
      chatId,
      { content: "I draw the cards.", mode: "reply", storyCardCommit: { stagedRevision: 1 } },
      branchId,
    );

    const assembled = await promptService.assembleForChat({ chatId, branchId, model: "test-model" });
    const layer = assembled.prompt.layers.find((l) => l.id === "story_cards");
    expect(layer).toBeDefined();
    expect(layer!.text).toContain("Drawn cards: The Tower, Ace of Cups, Velvet Curtain.");
    expect(layer!.text).not.toContain("La Tour");
    expect(layer!.text).not.toContain("As de Coupes");

    const allMsgs = await stores.messages.getMessages(branchId);
    const dtos = await buildMessagesWithVariants(stores, allMsgs, branchId);
    const dto = dtos.find((m) => m.id === userMsg.id);
    expect(dto?.storyCards?.map((c) => (c.kind === "tarot" ? c.name : ""))).toEqual([
      "La Tour",
      "As de Coupes",
      "Velvet Curtain",
    ]);
  });
});
