import type {
  CreateBranchRequest,
  CreateBranchResponse,
  CreateChatRequest,
  CreateChatResponse,
  DeleteBranchResponse,
  SendMessageRequest,
  SleepBranchRequest,
  SleepBranchResponse,
} from "./chat-application-types.js";
import { applyAttachmentPatch, brandId, parseStoredAttachments, ensureActiveObjectiveTarget, log } from "@vibe-tavern/domain";
import type {
  Attachment,
  AttachmentPatch,
  ChatBranchId,
  ChatId,
  Message,
  MessageId,
  ObjectiveState,
  SummaryMemorySnapshot,
} from "@vibe-tavern/domain";
import type { ChatStore, MessageStore, DiceRollStore, ExperienceStore, DbTransaction, Message as DbMessage, MessageVariant as DbMessageVariant, StoreContainer } from "@vibe-tavern/db";
import { buildPromptVariableContext, createFullMacroEngine, VOLATILE_MACRO_NAMES } from "@vibe-tavern/prompt-pipeline";
import { conflict, notFound } from "../../shared/errors.js";

/**
 * Apply the objective "exactly one active target" display invariant to a chat
 * before it leaves the service layer as part of a snapshot/activeChat. The
 * effective injected goal (first `active`, else first `pending`) is promoted to
 * `active` so the existing UI marks it as current; the DB keeps the stored
 * statuses (display-only / on-read — the invariant mirrors what
 * `selectActiveTask` injects into the prompt, applied here at the wire boundary).
 * See `ensureActiveObjectiveTarget` in @vibe-tavern/domain.
 */
function withActiveObjectiveTarget<T extends { insightsObjectiveState: ObjectiveState }>(chat: T): T {
  const state = chat.insightsObjectiveState;
  return {
    ...chat,
    insightsObjectiveState: {
      ...state,
      tasks: ensureActiveObjectiveTarget(state.tasks),
      shortTermGoals: ensureActiveObjectiveTarget(state.shortTermGoals),
    },
  };
}

/** Map a DB message row to a domain {@link Message} (brands IDs, narrows enum strings). */
function mapDbMessage(m: DbMessage): Message {
  return {
    id: brandId<MessageId>(m.id),
    chatId: brandId<ChatId>(m.chatId),
    branchId: brandId<ChatBranchId>(m.branchId),
    role: m.role as Message["role"],
    authorType: m.authorType as Message["authorType"],
    position: m.position,
    content: m.content,
    state: m.state as Message["state"],
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

type AddEditorVariantInput = {
  readonly content: string;
  readonly sourceVariantIds: readonly string[];
  readonly modelId?: string;
  /** Baked preset name (immutable text, no FK to a preset row) — sourced from
   *  the resolved pending prompt-trace draft by the chat-runtime wrapper. */
  readonly presetName?: string | null;
  readonly finishReason?: string;
};

const logger = log.tag("chat-application-service");

/**
 * DR-3b (DIRECTOR_MODE_PLAN R2): the story-plan reconcile that runs after
 * every ACTIVE-branch change — the tracker (one per chat) re-fills from the
 * ACTIVE branch's plan. Registered late via
 * {@link ChatApplicationService.registerActiveBranchReconciler} because this
 * service is born inside SessionRuntime's constructor, one construction step
 * before ObjectiveService (and therefore StoryPlanSync) can exist — a
 * constructor param would force a construction cycle.
 */
export type ActiveBranchReconciler = (chatId: ChatId) => Promise<void>;

export class ChatApplicationService {
  constructor(
    private readonly chatStore: ChatStore,
    private readonly messageStore: MessageStore,
    private readonly diceRollStore: DiceRollStore,
    private readonly experienceStore: ExperienceStore,
    private readonly macroStores: Pick<StoreContainer, "characters" | "personas"> & Partial<Pick<StoreContainer, "storyDecks">>,
  ) {}

  private activeBranchReconciler: ActiveBranchReconciler | null = null;

  /**
   * DR-3b: bind the post-commit story-plan reconcile — server-runtime
   * registers `storyPlanSync.reconcileActiveBranch` right after constructing
   * StoryPlanSync. Every branch path below that can change the chat's ACTIVE
   * branch calls it once the change has committed (one call site per path:
   * activateBranch, createBranch's activation, deleteBranch, and the two
   * load-time dangling-branch fallbacks in getChatState).
   */
  registerActiveBranchReconciler(reconciler: ActiveBranchReconciler): void {
    this.activeBranchReconciler = reconciler;
  }

  /**
   * The ONE wrapper for the registered reconcile — a repair, never a gate:
   * a reconcile failure is logged and swallowed (the ObjectiveService state
   * observer's failure policy) so activation/creation/deletion/load never
   * fails because of it. Without a registered reconciler (tests,
   * lifecycle-only harnesses) this is a no-op — branch behavior stays
   * byte-identical to pre-DR-3b.
   */
  private async reconcileStoryPlan(chatId: ChatId): Promise<void> {
    if (!this.activeBranchReconciler) return;
    try {
      await this.activeBranchReconciler(chatId);
    } catch (error) {
      logger.warn(
        "active-branch story-plan reconcile failed for chat %s: %s",
        chatId as string,
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async createChat(input: CreateChatRequest): Promise<CreateChatResponse> {
    const chat = await this.chatStore.createChat({
      characterId: input.characterId,
      personaId: input.personaId,
      title: input.title,
      promptPresetId: input.promptPresetId,
      mode: input.mode,
      insightsConfig: input.insightsConfig,
      insightsObjectiveState: input.insightsObjectiveState,
    });

    return {
      id: chat.id as ChatId,
      activeBranchId: chat.activeBranchId,
    };
  }

  async getChatState(chatId: ChatId, branchId?: ChatBranchId): Promise<{
    chat: import("@vibe-tavern/db").Chat;
    branch: import("@vibe-tavern/db").ChatBranch;
    messages: import("@vibe-tavern/db").Message[];
    summaries: SummaryMemorySnapshot[];
  }> {
    const chat = await this.requireChat(chatId);
    let resolvedBranchId = branchId ?? chat.activeBranchId;
    const branches = await this.chatStore.getBranches(chat.id);
    let branch = branches.find((b) => b.id === resolvedBranchId);
    // Defensive fallback: if activeBranchId is dangling, fall back to the root branch
    if (!branch && branches.length > 0) {
      branch = branches.find((b) => b.parentBranchId === null) ?? branches[0];
      resolvedBranchId = branch.id;
      await this.chatStore.activateBranch(chat.id, branch.id as ChatBranchId);
      await this.reconcileStoryPlan(chatId);
    }
    // Defensive: chat with zero branches — auto-create a root branch
    if (!branch && branches.length === 0) {
      const { chatBranches } = await import("@vibe-tavern/db");
      const branchId = this.chatStore["idGen"].next("brnch");
      const now = new Date().toISOString();
      await this.chatStore["db"].insert(chatBranches).values({
        id: branchId, chatId: chat.id, parentBranchId: null, forkedFromMessageId: null, label: "Root", createdAt: now,
      }).run();
      await this.chatStore.activateBranch(chat.id, branchId as ChatBranchId);
      await this.reconcileStoryPlan(chatId);
      branch = { id: branchId, chatId: chat.id, parentBranchId: null, forkedFromMessageId: null, label: "Root", loreActivationState: {}, createdAt: now };
      resolvedBranchId = branchId;
    }
    if (!branch) {
      throw notFound("Branch", `Branch '${resolvedBranchId}' was not found for chat '${chat.id}'.`);
    }
    const messages = await this.messageStore.getMessages(branch.id);

    return {
      chat: withActiveObjectiveTarget(chat),
      branch,
      messages,
      summaries: [], // Phase 2: summary snapshots
    };
  }



  async appendUserMessage(
    chatId: ChatId,
    input: SendMessageRequest,
    branchId?: ChatBranchId,
  ): Promise<Message> {
    const chat = await this.requireChat(chatId);
    const targetBranchId = branchId ?? chat.activeBranchId;

    const baseData = {
      chatId,
      branchId: targetBranchId,
      role: "user" as const,
      authorType: "user" as const,
      content: await this.freezeVolatileMacros(chat, input.content),
      attachmentsJson: input.attachments?.length ? JSON.stringify(input.attachments) : null,
    };

    // DICE-B10 / IR-51: when a send carries an optional Dice commit intent
    // and/or an experience attachment commit intent, the user-message insert and
    // ALL the binds run in ONE atomic transaction
    // (MessageStore.addMessageWithBind). Each bind verifies its own preconditions
    // FIRST and throws synchronously on stale/illegal state, so the whole turn
    // rolls back — no ghost message, no partial bind. Absent intents ⇒ the
    // unchanged addMessage path (no Dice/experience query, no bind).
    const bindHooks: Array<(tx: DbTransaction, messageId: string) => void> = [];
    if (input.diceCommit) {
      const { mode, pendingRevision } = input.diceCommit;
      bindHooks.push((tx, messageId) =>
        this.diceRollStore.bindActiveAndResetInTx(tx, chat.id, targetBranchId, mode, pendingRevision, messageId),
      );
    }
    if (input.experienceCommit) {
      const { attachmentId, queueRevision, sessionRevision } = input.experienceCommit;
      bindHooks.push((tx, messageId) =>
        this.experienceStore.verifyAndBindAttachmentInTx(tx, attachmentId, queueRevision, sessionRevision, messageId),
      );
    }
    if (input.storyCardCommit && this.macroStores.storyDecks) {
      const { stagedRevision } = input.storyCardCommit;
      const storyDeckStore = this.macroStores.storyDecks;
      bindHooks.push((tx, messageId) =>
        storyDeckStore.bindStagedAndConsumeInTx(tx, chat.id, targetBranchId, stagedRevision, messageId),
      );
    }
    if (bindHooks.length > 0) {
      const { message } = this.messageStore.addMessageWithBind(baseData, bindHooks);
      return mapDbMessage(message);
    }

    const message = await this.messageStore.addMessage(baseData);
    return mapDbMessage(message);
  }

  /** MR-4 (IG-18a write-path gap): the row that OWNS an attachment id —
   *  the message row's set or one of its variant rows' sets.
   *  regenerate-as-variant stores slot attachments on VARIANT rows while the
   *  read path merges (session-runtime-dto: selected variant's set overrides
   *  the message's) — the write path must resolve the same way. Search order:
   *  selected variant first (the wire-visible set), then the message row,
   *  then the remaining variants — attachment ids are unique UUIDs, so the
   *  order is a deterministic tiebreak, not a correctness rule. */
  private async resolveAttachmentOwner(
    messageId: string,
    attachmentId: string,
  ): Promise<
    | { kind: "message"; attachments: Attachment[]; index: number }
    | { kind: "variant"; variantId: string; attachments: Attachment[]; index: number }
    | null
  > {
    const variants = await this.messageStore.getVariants(messageId);
    const selected = variants.find((variant) => variant.isSelected);
    if (selected) {
      const list = parseStoredAttachments(selected.attachmentsJson) ?? [];
      const index = list.findIndex((att) => att.id === attachmentId);
      if (index !== -1) return { kind: "variant", variantId: selected.id, attachments: list, index };
    }
    const message = await this.messageStore.getMessageById(messageId);
    if (message) {
      const rowAttachments = parseStoredAttachments(message.attachmentsJson) ?? [];
      const index = rowAttachments.findIndex((att) => att.id === attachmentId);
      if (index !== -1) return { kind: "message", attachments: rowAttachments, index };
    }
    for (const variant of variants) {
      if (variant.id === selected?.id) continue;
      const list = parseStoredAttachments(variant.attachmentsJson) ?? [];
      const index = list.findIndex((att) => att.id === attachmentId);
      if (index !== -1) return { kind: "variant", variantId: variant.id, attachments: list, index };
    }
    return null;
  }

  /** MR-4: merged-set attachment lookup (the write-path twin of the DTO
   *  merge) — used by the adapter's route gates so an attachment living on
   *  a variant row validates exactly like a message-row one. */
  async findAttachment(messageId: string, attachmentId: string): Promise<Attachment | null> {
    const owner = await this.resolveAttachmentOwner(messageId, attachmentId);
    return owner === null ? null : owner.attachments[owner.index];
  }

  /** Patch action-owned fields on the owning message/variant row, re-reading
   * the set after generation so unrelated attachment edits are preserved. */
  async updateSingleAttachment(messageId: string, attachmentId: string, patch: AttachmentPatch): Promise<Attachment> {
    const owner = await this.resolveAttachmentOwner(messageId, attachmentId);
    if (!owner) throw notFound("Attachment");
    const updated = applyAttachmentPatch(owner.attachments[owner.index], patch);
    const attachments = owner.attachments.map((att, index) => index === owner.index ? updated : att);
    await this.persistAttachmentSet(messageId, { ...owner, attachments });
    return updated;
  }

  /** Persist an attachment-set edit onto the row that owns it (MR-4). */
  private async persistAttachmentSet(
    messageId: string,
    owner: { kind: "message"; attachments: Attachment[] } | { kind: "variant"; variantId: string; attachments: Attachment[] },
  ): Promise<void> {
    if (owner.kind === "variant") {
      await this.messageStore.updateVariantAttachments(owner.variantId, owner.attachments.length > 0 ? JSON.stringify(owner.attachments) : null);
      return;
    }
    await this.messageStore.updateMessageAttachments(messageId, owner.attachments.length > 0 ? JSON.stringify(owner.attachments) : null);
  }

  async updateAttachmentDescriptions(messageId: string, currentAttachments: Attachment[], descriptions: Array<{ attachmentId: string; description: string }>): Promise<void> {
    const descMap = new Map(descriptions.map(d => [d.attachmentId, d.description]));
    const updated = currentAttachments.map(att => {
      const desc = descMap.get(att.id);
      return desc !== undefined ? { ...att, description: desc } : att;
    });
    await this.messageStore.updateMessageAttachments(messageId, JSON.stringify(updated));
  }

  async updateSingleAttachmentDescription(messageId: string, attachmentIdOrAttachments: string | Attachment[], descriptionOrAttachmentId?: string, description?: string): Promise<void> {
    // Overload: (messageId, attachmentId, description) — resolves the OWNING
    // row (MR-4: variant rows included; regenerate-as-variant describes land
    // where the attachment lives, not on the message row).
    if (typeof attachmentIdOrAttachments === 'string') {
      const owner = await this.resolveAttachmentOwner(messageId, attachmentIdOrAttachments);
      if (!owner) return;
      const updated = owner.attachments.map((att, index) =>
        index === owner.index ? { ...att, description: descriptionOrAttachmentId ?? '' } : att,
      );
      await this.persistAttachmentSet(messageId, { ...owner, attachments: updated });
      return;
    }
    // Overload: (messageId, currentAttachments, attachmentId, description)
    await this.updateAttachmentDescriptions(messageId, attachmentIdOrAttachments, [{ attachmentId: descriptionOrAttachmentId!, description: description! }]);
  }

  /**
   * Set the per-image "include in prompt" flag on a generated-image slot
   * attachment (IMAGE_GENERATION_PLAN IG-18). Persistence only — the caller
   * (ChatAdapter) validates the slot semantics. Absent flag = OFF.
   */
  async updateSingleAttachmentIncludeInPrompt(messageId: string, attachmentId: string, includeInPrompt: boolean): Promise<void> {
    // MR-4: variant-aware — the flag lands on the row that owns the
    // attachment (message row OR variant row; regenerate-as-variant slots).
    const owner = await this.resolveAttachmentOwner(messageId, attachmentId);
    if (!owner) return;
    const updated = owner.attachments.map((att, index) =>
      index === owner.index ? { ...att, includeInPrompt } : att,
    );
    await this.persistAttachmentSet(messageId, { ...owner, attachments: updated });
  }

  /**
   * Rewrite a generated-image slot's generation prompt (MR-9, owner
   * ruling 2026-09-18, verbatim in the plan repo — the accordion editor's
   * save). The prompt is the CF6-stamped provenance field the caption shows
   * and the CF9 include gate reads (`description ?? provenance.prompt`).
   * MR-4: variant-aware — the write lands on the row that owns the
   * attachment; plain attachments in the same set are untouched.
   */
  async updateSingleAttachmentPrompt(messageId: string, attachmentId: string, prompt: string): Promise<void> {
    const owner = await this.resolveAttachmentOwner(messageId, attachmentId);
    if (!owner) return;
    const updated = owner.attachments.map((att, index) => {
      if (index !== owner.index || att.imageGen === undefined) return att;
      return { ...att, imageGen: { ...att.imageGen, prompt } };
    });
    await this.persistAttachmentSet(messageId, { ...owner, attachments: updated });
  }

  /**
   * Remove a single attachment from a message by its id. Persists the remaining
   * attachments (or null when none are left so the column stays empty) and
   * returns the removed attachment so the caller can clean up its stored asset
   * file. Idempotent: returns null if the message or the attachment id is not
   * found (so optimistic UI retries are safe and DELETE is idempotent).
   */
  async removeAttachment(messageId: string, attachmentId: string): Promise<Attachment | null> {
    // MR-4: variant-aware — the removal lands on the owning row (message OR
    // variant); idempotent null when the id is nowhere on the message.
    const owner = await this.resolveAttachmentOwner(messageId, attachmentId);
    if (!owner) return null;
    const removed = owner.attachments[owner.index];
    const remaining = owner.attachments.filter((_att, index) => index !== owner.index);
    await this.persistAttachmentSet(messageId, { ...owner, attachments: remaining });
    return removed;
  }

  /**
   * The ordinary guarded edit (volatile macros frozen on the candidate,
   * selected-variant guard). DMT-22 adds the optional `expectedBaseContent`
   * guard: the proposal apply passes the reviewed diff base so the store's
   * transactional check refuses (409) when the selected variant's content
   * changed since — a newer edit to the same variant id is never overwritten.
   * Callers without the extra guard keep today's behavior byte-identical.
   */
  async editMessage(
    messageId: string,
    content: string,
    expectedVariantId?: string,
    expectedBaseContent?: string,
  ): Promise<Message> {
    try {
      const existing = await this.messageStore.getMessageById(messageId);
      if (!existing) throw notFound("Message", `Message '${messageId}' was not found.`);
      const chat = await this.requireChat(existing.chatId as ChatId);
      const message = await this.messageStore.editMessage(
        messageId,
        await this.freezeVolatileMacros(chat, content),
        expectedVariantId,
        expectedBaseContent,
      );
      return mapDbMessage(message);
    } catch (error) {
      if (error instanceof Error && error.name === "SelectedVariantMismatchError") {
        throw conflict("The selected message variant changed before this edit could be applied.");
      }
      if (error instanceof Error && error.name === "SelectedVariantContentMismatchError") {
        throw conflict("The selected message variant's content changed before this edit could be applied.");
      }
      throw error;
    }
  }

  async addEditorVariant(messageId: string, input: AddEditorVariantInput): Promise<DbMessageVariant> {
    const variants = await this.messageStore.getVariants(messageId);
    const variantIds = new Set(variants.map((variant) => variant.id));
    const missingSourceVariantId = input.sourceVariantIds.find((variantId) => !variantIds.has(variantId));
    if (missingSourceVariantId) {
      throw notFound("Message variant", `Variant '${missingSourceVariantId}' was not found on message '${messageId}'.`);
    }

    return this.messageStore.addVariant(
      messageId,
      input.content,
      input.finishReason,
      undefined,
      undefined,
      input.modelId,
      input.presetName,
    );
  }

  /**
   * Persist an RP greeting's main and alternate variants after freezing only
   * volatile macros. Identity and variable macros remain raw so later prompt
   * assembly observes the chat's current character/persona context.
   */
  async addGreetingMessage(chatId: ChatId, branchId: string, greetingVariants: readonly string[]): Promise<DbMessage | null> {
    if (greetingVariants.length === 0) return null;
    const chat = await this.requireChat(chatId);
    const frozenVariants = await Promise.all(greetingVariants.map((content) => this.freezeVolatileMacros(chat, content)));
    return this.messageStore.addMessage({
      chatId,
      branchId,
      role: "assistant",
      authorType: "assistant",
      content: frozenVariants[0],
      variants: frozenVariants,
    });
  }

  async deleteMessage(messageId: string): Promise<void> {
    // DICE-B12 + Wave 5 (DK-21b): run compensating pre-delete hooks BEFORE
    // removing the message row — Dice rolls have onDelete:set-null, and bound
    // story event cards must return to the branch event deck before the
    // message cascade removes `message_story_cards`.
    await this.diceRollStore.deleteRollsWithMessage(messageId);
    await this.macroStores.storyDecks?.restoreEventCardsFromMessage(messageId);
    await this.messageStore.deleteMessage(messageId);
  }

  async createBranch(chatId: ChatId, input: CreateBranchRequest): Promise<CreateBranchResponse> {
    // DICE-B12 + IR-53 + Wave 5 (DK-21b): clone bound Dice rolls, experience
    // attachments, and story-card snapshots onto the new forked messages inside
    // the fork transaction (atomic + synchronous — all roll back with the fork).
    const branch = await this.chatStore.forkBranch(
      chatId,
      input.forkedFromMessageId ?? "",
      input.label,
      (tx, msgIdMap) => this.diceRollStore.forkCopyRollsInTx(tx, msgIdMap),
      (tx, msgIdMap, newBranchId) => {
        this.experienceStore.forkCopyAttachmentsInTx(tx, msgIdMap, newBranchId);
        this.macroStores.storyDecks?.forkCopyMessageCardsInTx(tx, msgIdMap, newBranchId);
      },
    );

    if (input.activateFork !== false) {
      await this.chatStore.activateBranch(chatId, branch.id as ChatBranchId);
      await this.reconcileStoryPlan(chatId);
    }

    // Count messages in the new branch for the response
    const messages = await this.messageStore.getMessages(branch.id);
    return {
      branchId: branch.id as ChatBranchId,
      copiedMessageCount: messages.length,
    };
  }

  async activateBranch(chatId: ChatId, branchId: ChatBranchId): Promise<import("@vibe-tavern/db").Chat> {
    const chat = await this.chatStore.activateBranch(chatId, branchId);
    await this.reconcileStoryPlan(chatId);
    return chat;
  }

  async sleepBranch(_chatId: ChatId, _input: SleepBranchRequest): Promise<SleepBranchResponse> {
    // Phase 2: summary snapshots
    throw new Error("Not implemented: summary snapshots are phase 2");
  }

  async deleteBranch(chatId: ChatId, branchId: ChatBranchId): Promise<DeleteBranchResponse> {
    await this.chatStore.deleteBranch(branchId);
    // The store re-points activeBranchId at a surviving branch when the ACTIVE
    // one was deleted — the reconcile runs after that re-point (DR-3b).
    await this.reconcileStoryPlan(chatId);
    const chat = await this.requireChat(chatId);
    return {
      chatId,
      activeBranchId: chat.activeBranchId as ChatBranchId,
      deletedBranchId: branchId,
    };
  }

  private async requireChat(chatId: ChatId): Promise<import("@vibe-tavern/db").Chat> {
    const chat = await this.chatStore.getById(chatId);
    if (!chat) {
      throw notFound("Chat", `Chat '${chatId}' was not found.`);
    }
    return chat;
  }

  private async freezeVolatileMacros(chat: import("@vibe-tavern/db").Chat, content: string): Promise<string> {
    const [character, persona] = await Promise.all([
      this.macroStores.characters.getById(chat.characterId),
      chat.personaId ? this.macroStores.personas.getById(chat.personaId) : null,
    ]);
    if (!character) return content;
    const context = buildPromptVariableContext({
      chat: { id: chat.id },
      character: {
        name: character.name,
        description: character.description,
        personality: character.personalitySummary,
        scenario: character.defaultScenario,
        firstMessage: character.firstMessage,
        alternateGreetings: character.alternateGreetings,
        mesExample: character.mesExample,
        postHistoryInstructions: character.postHistoryInstructions,
        creatorNotes: character.creatorNotes,
        depthPrompt: character.depthPrompt,
        depthPromptDepth: character.depthPromptDepth,
        depthPromptRole: character.depthPromptRole,
        systemPrompt: character.systemPrompt,
      },
      persona: persona ? {
        name: persona.name,
        description: persona.description,
        pronouns: persona.pronouns,
        pronounForms: persona.pronounForms,
      } : undefined,
    });
    return createFullMacroEngine().resolveSelected(content, context, VOLATILE_MACRO_NAMES);
  }
}

function mapSleepResponse(snapshot: SummaryMemorySnapshot): SleepBranchResponse {
  return {
    snapshotId: snapshot.id,
    branchId: snapshot.branchId,
    kind: snapshot.kind,
  };
}
