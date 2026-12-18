import type { AssemblePromptResponse, Message, PromptTrace, ProviderResponseTrace } from "@vibe-tavern/domain";
import { brandId, type ChatBranchId, type ChatId, type MessageId, type PromptPresetId } from "@vibe-tavern/domain";
import type { ChatStore, MessageStore, PromptTraceStore, DiceRollStore, UiSettingsStore, ExperienceStore, StoryDeckStore, StoreContainer } from "@vibe-tavern/db";
import type { ToolSet } from "ai";
import type { ChatApplicationService } from "../../domain/chat/chat-application-service.js";
import type { SendMessageRequest } from "../../domain/chat/chat-application-types.js";
import type {
  SessionSnapshot,
  MessageResponse,
  VariantResponse,
  BranchResponse,
  BranchMetaResponse,
  ChatListResponse,
} from "./session-runtime.js";
import type { IChatOrder } from "./session-runtime-chat-order.js";
import type { PromptTraceDraft } from "../../domain/prompt/prompt-assembly-service.js";
import type { ChatModeAssembleResult } from "../../domain/chat/chat-mode-strategy.js";
import type { SessionPromptAssemblyOptions } from "./session-runtime-prompt-assembly.js";
import { logSendDebug } from "../../shared/send-debug-log.js";
import { notFound } from "../../shared/errors.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { CoauthorReviewService, type CoauthorReviewResult } from "../../domain/chat/coauthor-review-service.js";
import { CoauthorReviewPersistence } from "../../domain/chat/coauthor-review-persistence.js";
import { persistAgentBufferReviewStream } from "../../domain/agent/agent-buffer-review-persistence.js";

export interface PreparedLiveTurn {
  prompt: AssemblePromptResponse;
  /** AI SDK tools resolved by the chat-mode strategy (undefined for RP; co-author's editor tool set). */
  tools?: ToolSet;
  /** Max tool-calling rounds (only meaningful when `tools` is set). */
  maxSteps?: number;
  coauthorModuleId?: string;
  coauthorSkillId?: string | null;
  snapshot: SessionSnapshot;
  userMessage?: {
    id: MessageId;
    content: string;
  };
}

/** Internal append result: wire response plus immutable committed identity. */
export interface AppendedAssistantReply {
  response: MessageResponse;
  branchId: ChatBranchId;
  messageId: MessageId;
  /** P21 (overflowAlert): alert-on books that overflowed this turn
   *  ({ name, dropped }). Computed from the consumed pending prompt trace;
   *  undefined when nothing overflowed or no trace was pending. The finish
   *  SSE event carries it so the client can toast without a refetch. */
  overflowAlerts?: Array<{ name: string; dropped: number }>;
}

interface PendingPromptTraceTurn {
  branchId: ChatBranchId;
  draft: PromptTraceDraft;
  coauthorModuleId?: string | null;
  coauthorSkillId?: string | null;
}

export interface ChatRuntimeDeps {
  persistCoauthorReview?: (chatId: string, results: readonly CoauthorReviewResult[]) => Promise<void>;
  chats: ChatStore;
  messages: MessageStore;
  traces: PromptTraceStore;
  chatApp: ChatApplicationService;
  /** DICE-B11: dice roll store. Used only by `prepareLiveTurn`'s
   * assembly-failure cleanup to release rolls bound to a just-inserted user
   * message (a compensating write — NOT a transaction rollback). */
  diceRolls: DiceRollStore;
  /** Star-prompt counter storage. `prepareLiveTurn` bumps `userMessageCount`
   * once per committed live user turn; nothing else in this runtime reads it. */
  uiSettings: UiSettingsStore;
  /** IR-51: experience attachment store. Used only by `prepareLiveTurn`'s
   * assembly-failure cleanup to release an attachment bound to a just-inserted
   * user message (a compensating write — NOT a transaction rollback). */
  experiences: ExperienceStore;
  /** Wave 5 (DK-21b): story deck store for compensating rollback on assembly failure. */
  storyDecks?: StoryDeckStore;
  assemblePrompt: (
    chatId: ChatId,
    branchId?: ChatBranchId,
    options?: SessionPromptAssemblyOptions,
  ) => Promise<ChatModeAssembleResult>;
  getSnapshot: (chatId: ChatId) => Promise<SessionSnapshot>;
  /** Narrowed message-path response (messages + contextPreview + latest trace; summaries optional). */
  buildMessageResponse: (chatId: ChatId, opts?: { summaries?: boolean }) => Promise<MessageResponse>;
  /** Narrowed variant-path response (messages + contextPreview; activeChat optional). */
  buildVariantResponse: (chatId: ChatId, opts?: { activeChat?: boolean }) => Promise<VariantResponse>;
  /** Narrowed branch-mutation response: fork / activate / delete (conversation text moves). */
  buildBranchResponse: (chatId: ChatId) => Promise<BranchResponse>;
  /** Narrowed branch-meta response: rename-branch only (no text change → no contextPreview). */
  buildBranchMetaResponse: (chatId: ChatId) => Promise<BranchMetaResponse>;
  /** Narrowed chat-list response: rename-chat only (sidebar label changes, nothing else). */
  buildChatListResponse: () => Promise<ChatListResponse>;
  chatOrder: IChatOrder;
}

/**
 * Manages the live turn flow for a chat: prepare a prompt, stream/execute AI generation,
 * and append the result as an assistant message or variant.
 *
 * Stores pending prompt traces between {@link prepareLiveTurn} and
 * {@link appendAssistantReply} / {@link appendMessageVariant} so the trace is saved atomically with the reply.
 */
export class ChatRuntime {
  private readonly deps: ChatRuntimeDeps;
  private readonly idlePromptTraces = new Map<ChatId, PendingPromptTraceTurn>();
  private readonly generationScope = new AsyncLocalStorage<{
    chatId: ChatId; branchId: ChatBranchId; traces: Map<ChatId, PendingPromptTraceTurn>; collectReview: boolean;
  }>();

  private get pendingPromptTraceByChat() {
    return this.generationScope.getStore()?.traces ?? this.idlePromptTraces;
  }

  /** The branch bound to the server-owned turn, independent of later navigation. */
  generationBranch(chatId: ChatId): ChatBranchId | undefined {
    const scope = this.generationScope.getStore();
    return scope?.chatId === chatId ? scope.branchId : undefined;
  }

  /** Bind EVERY iterator pull, not just generator creation: lazy bodies execute
   * on next(). Navigation/preview requests keep their own idle trace state and
   * cannot erase or retarget a detached producer's prompt/partial/final reply. */
  withGenerationScope<T extends { event: string; data: string }>(chatId: ChatId, branchId: ChatBranchId, events: AsyncIterable<T>, collectReview = true): AsyncIterable<T> {
    const scope = { chatId, branchId, traces: new Map<ChatId, PendingPromptTraceTurn>(), collectReview };
    const stream = collectReview && this.deps.persistCoauthorReview
      ? persistAgentBufferReviewStream(events, new CoauthorReviewPersistence(chatId, this.deps.persistCoauthorReview)) : events;
    const iterator = this.generationScope.run(scope, () => stream[Symbol.asyncIterator]());
    return {
      [Symbol.asyncIterator]: () => ({
        next: () => this.generationScope.run(scope, () => iterator.next()),
        return: () => this.generationScope.run(scope, () => iterator.return?.() ?? Promise.resolve({ done: true, value: undefined })),
      }),
    };
  }

  constructor(deps: ChatRuntimeDeps) {
    this.deps = deps;
  }

  /**
   * Prepares a live turn: appends user message (if content is non-empty),
   * assembles the prompt, and stores a pending prompt trace.
   *
   * If `content` is empty AND there are no attachments, skips user message
   * insertion (the continue/regenerate path). An attachment-only send (no prose
   * but with attachments) DOES insert — the message carries its attachments and,
   * when `diceCommit` is present, binds Dice exactly like a prose send (DICE-B11).
   */
  async prepareLiveTurn(chatId: ChatId, content: string, model: string, responseReserve?: number, attachments?: import("@vibe-tavern/domain").Attachment[], diceCommit?: SendMessageRequest["diceCommit"], experienceCommit?: SendMessageRequest["experienceCommit"], coauthorEditorState?: import("@vibe-tavern/api-contracts").CoauthorEditorState, storyCardCommit?: SendMessageRequest["storyCardCommit"]): Promise<PreparedLiveTurn> {
    const { chatApp, assemblePrompt, getSnapshot } = this.deps;
    const trimmed = content.trim();
    const hasAttachments = !!(attachments && attachments.length > 0);
    if (!trimmed && !hasAttachments) {
      const assembled = await assemblePrompt(chatId, this.generationBranch(chatId), { model, responseReserve, coauthorEditorState });
      return {
        prompt: assembled.prompt,
        tools: assembled.tools,
        maxSteps: assembled.maxSteps,
        snapshot: await getSnapshot(chatId),
      };
    }

    const userMessage = await chatApp.appendUserMessage(chatId, {
      content: trimmed,
      mode: "reply",
      attachments,
      diceCommit,
      experienceCommit,
      storyCardCommit,
    }, this.generationBranch(chatId));

    let assembled;
    try {
      assembled = await assemblePrompt(chatId, this.generationBranch(chatId), { model, responseReserve, coauthorEditorState });
    } catch (err) {
      try {
        // DICE-B11 / IR-51 / Wave 5 (DK-21b): release any Dice rolls, experience
        // attachment, and story cards the atomic bind just attached to this user
        // message, THEN delete the message. Runs ONLY on assembly failure,
        // BEFORE the provider call.
        await this.deps.diceRolls.rollbackRelease(userMessage.id);
        await this.deps.experiences.rollbackReleaseAttachment(userMessage.id);
        await this.deps.storyDecks?.rollbackRelease(userMessage.id);
        await this.deps.chatApp.deleteMessage(userMessage.id);
      } catch { /* best-effort rollback of the just-inserted user message; the original assemble error is rethrown below */ }
      throw err;
    }
    // Star-prompt counter — bumped once per committed live user turn, AFTER the
    // assembly-failure window above: that path deletes the user message it just
    // inserted, and a count for a deleted message would drift the nag schedule.
    // Server-side because it must survive a frontend that reloads mid-turn.
    // Read-then-write is not transactional; the worst case is a nag prompt
    // arriving one message early, which does not warrant a transaction.
    const settings = await this.deps.uiSettings.get();
    await this.deps.uiSettings.update({ userMessageCount: settings.userMessageCount + 1 });

    this.pendingPromptTraceByChat.set(chatId, {
      branchId: assembled.branchId,
      draft: assembled.promptTraceDraft,
      coauthorModuleId: assembled.coauthorModuleId,
      coauthorSkillId: assembled.coauthorSkillId,
    });

    return {
      prompt: assembled.prompt,
      tools: assembled.tools,
      maxSteps: assembled.maxSteps,
      coauthorModuleId: assembled.coauthorModuleId,
      coauthorSkillId: assembled.coauthorSkillId,
      snapshot: await getSnapshot(chatId),
      userMessage: {
        id: userMessage.id,
        content: trimmed,
      },
    };
  }

  discardPendingPromptTrace(chatId: ChatId): void {
    this.pendingPromptTraceByChat.delete(chatId);
  }

  /** Patch the pending prompt trace with executor-level request/response data.
   *  `prefill` (LS-4a) records what actually rode as the pushed assistant
   *  message — the Continue path's continuation text replaces the draft's
   *  preset prefill so the trace stays honest about the prompt that was sent.
   *  Passing `null` CLEARS it (CPF-2b fallback: no prefill rode, so a stale
   *  preset prefill must not claim it did). */
  patchPendingTrace(chatId: ChatId, patch: {
    sentConfig?: AssemblePromptResponse["sentConfig"];
    providerResponse?: ProviderResponseTrace;
    prefill?: string | null;
  }): void {
    const pending = this.pendingPromptTraceByChat.get(chatId);
    if (!pending) return;
    if (patch.sentConfig) pending.draft.sentConfig = patch.sentConfig;
    if (patch.providerResponse) pending.draft.providerResponse = patch.providerResponse;
    if (patch.prefill !== undefined) pending.draft.prefill = patch.prefill;
  }

  async appendAssistantReply(
    chatId: ChatId,
    content: string,
    latencyMs: number,
    reasoningData?: {
      reasoning?: string;
      reasoningDurationMs?: number;
      toolCalls?: import("../../infrastructure/ai/provider-execution-types.js").ExtractedToolCall[];
      toolResults?: import("../../infrastructure/ai/provider-execution-types.js").ExtractedToolResult[];
    },
  ): Promise<AppendedAssistantReply> {
    const { chats, messages, traces, buildMessageResponse } = this.deps;
    const chat = (await chats.getById(chatId))!;
    const branchId = this.generationBranch(chatId) ?? chat.activeBranchId as ChatBranchId;

    const pending = this.consumePendingPromptTrace(chatId, branchId);

    let assistantMessage: import("@vibe-tavern/db").Message;

    if (reasoningData?.toolCalls && reasoningData.toolCalls.length > 0) {
      await messages.addMessage({
        chatId,
        branchId,
        role: "assistant",
        authorType: "assistant",
        content: "",
        modelId: pending?.draft.model ?? null,
        presetName: pending?.draft.presetName ?? null,
        reasoning: reasoningData.reasoning,
        reasoningDurationMs: reasoningData.reasoningDurationMs,
        toolCallsJson: JSON.stringify(reasoningData.toolCalls.map(tc => ({
          id: tc.toolCallId,
          name: tc.toolName,
          args: tc.args,
          ...(tc.providerOptions ? { providerOptions: tc.providerOptions } : {}),
        }))),
      });

      if (reasoningData.toolResults) {
        for (const tr of reasoningData.toolResults) {
          await messages.addMessage({
            chatId,
            branchId,
            role: "tool",
            authorType: "tool",
            content: typeof tr.result === "string" ? tr.result : JSON.stringify(tr.result),
            toolCallId: tr.toolCallId,
          });
        }
      }

      assistantMessage = await messages.addMessage({
        chatId,
        branchId,
        role: "assistant",
        authorType: "assistant",
        content,
        modelId: pending?.draft.model ?? null,
        presetName: pending?.draft.presetName ?? null,
        coauthorModuleId: pending?.coauthorModuleId ?? null,
        coauthorSkillId: pending?.coauthorSkillId ?? null,
      });
    } else {
      assistantMessage = await messages.addMessage({
        chatId,
        branchId,
        role: "assistant",
        authorType: "assistant",
        content,
        modelId: pending?.draft.model ?? null,
        presetName: pending?.draft.presetName ?? null,
        coauthorModuleId: pending?.coauthorModuleId ?? null,
        coauthorSkillId: pending?.coauthorSkillId ?? null,
        reasoning: reasoningData?.reasoning,
        reasoningDurationMs: reasoningData?.reasoningDurationMs,
      });
    }

    if (pending) {
      // SC-23b: link the trace to the swipe it produced — the reply's selected
      // variant (addMessage creates exactly one selected variant for the
      // appended reply; a defensive miss leaves the link null).
      const selectedVariant = await messages.getSelectedVariant(assistantMessage.id);
      await traces.saveTrace({
        chatId,
        branchId: pending.branchId,
        messageId: assistantMessage.id,
        variantId: selectedVariant?.id ?? null,
        model: pending.draft.model,
        presetName: pending.draft.presetName ?? "(none)",
        assembledLayers: pending.draft.assembledLayers,
        tokenAccounting: pending.draft.tokenAccounting,
        finalPayload: pending.draft.finalPayload,
        activatedLoreEntries: pending.draft.activatedLoreEntries,
        activatedLoreDetail: pending.draft.activatedLoreDetail,
        overflowedLorebooks: pending.draft.overflowedLorebooks,
        retrievedMemories: pending.draft.retrievedMemories ?? [],
        scriptInjections: pending.draft.scriptInjections ?? [],
        latencyMs,
        prefill: pending.draft.prefill,
        compactionSummary: pending.draft.compactionSummary,
        sentConfig: pending.draft.sentConfig,
        providerResponse: pending.draft.providerResponse,
      });
    }

    // Narrowed response: messages + contextPreview + latest trace + summaries.
    // The full history is NOT shipped (lazy-loaded — see TRACE_LAZY_LOADING).
    const response = await buildMessageResponse(chatId, { summaries: true });
    logSendDebug("prompt.trace.afterAppend", {
      chatId,
      messageId: assistantMessage.id,
      latestTraceId: response.promptTrace?.id ?? null,
      latestTraceCreatedAt: response.promptTrace?.createdAt ?? null,
      latestTraceLayers: response.promptTrace?.layers?.length ?? 0,
      personaLayerSourceId: response.promptTrace?.layers?.find((l: { sourceType: string }) => l.sourceType === "persona")?.sourceId ?? null,
    });
    // P21: the alert-on overflow subset rides on the internal append result →
    // the orchestrator's finish SSE event (server-side filter — the flag
    // lives in the DB; the chat page has no lorebook list loaded).
    const overflowAlerts = (pending?.draft.overflowedLorebooks ?? [])
      .filter(o => o.alert)
      .map(o => ({ name: o.name, dropped: o.dropped }));

    await this.persistUnscopedReview(chatId, reasoningData?.toolResults ?? []);
    return {
      response,
      branchId,
      messageId: assistantMessage.id as MessageId,
      ...(overflowAlerts.length > 0 ? { overflowAlerts } : {}),
    };
  }

  async appendMessageVariant(
    chatId: ChatId,
    messageId: MessageId,
    input: {
      content: string;
      finishReason?: string | null;
      latencyMs: number;
      reasoning?: string;
      reasoningDurationMs?: number;
      toolCalls?: import("../../infrastructure/ai/provider-execution-types.js").ExtractedToolCall[];
      toolResults?: import("../../infrastructure/ai/provider-execution-types.js").ExtractedToolResult[];
    },
  ): Promise<MessageResponse & { overflowAlerts?: Array<{ name: string; dropped: number }> }> {
    const { chats, messages, traces, buildMessageResponse } = this.deps;
    const trimmed = input.content.trim();
    if (!trimmed) {
      await this.persistUnscopedReview(chatId, input.toolResults ?? []);
      return await buildMessageResponse(chatId);
    }

    const chat = (await chats.getById(chatId))!;
    const pending = this.consumePendingPromptTrace(chatId, this.generationBranch(chatId) ?? chat.activeBranchId as ChatBranchId);

    const newVariant = await messages.addVariant(
      messageId,
      trimmed,
      input.finishReason ?? undefined,
      input.reasoning,
      input.reasoningDurationMs,
      pending?.draft.model ?? null,
      // Preset is baked as a NAME snapshot (no FK) — sourced from the resolved
      // draft, which already reflects the override/chat/default cascade used
      // for THIS turn (see buildPipelineContext). Null when no preset resolved
      // or there is no pending trace.
      pending?.draft?.presetName ?? null,
      input.toolCalls && input.toolCalls.length > 0 ? JSON.stringify(input.toolCalls.map(tc => ({ id: tc.toolCallId, name: tc.toolName, args: tc.args }))) : null,
      null,
      pending?.coauthorModuleId ?? null,
      pending?.coauthorSkillId ?? null,
    );

    if (pending) {
      // SC-23b: link the trace to the swipe it just produced — the newly
      // added variant (selected by addVariant).
      await traces.saveTrace({
        chatId,
        branchId: pending.branchId,
        messageId,
        variantId: newVariant.id,
        model: pending.draft.model,
        presetName: pending.draft.presetName ?? "(none)",
        assembledLayers: pending.draft.assembledLayers,
        tokenAccounting: pending.draft.tokenAccounting,
        finalPayload: pending.draft.finalPayload,
        activatedLoreEntries: pending.draft.activatedLoreEntries,
        activatedLoreDetail: pending.draft.activatedLoreDetail,
        overflowedLorebooks: pending.draft.overflowedLorebooks,
        retrievedMemories: pending.draft.retrievedMemories ?? [],
        scriptInjections: pending.draft.scriptInjections ?? [],
        latencyMs: input.latencyMs,
        prefill: pending.draft.prefill,
        compactionSummary: pending.draft.compactionSummary,
        sentConfig: pending.draft.sentConfig,
        providerResponse: pending.draft.providerResponse,
      });
    }
    // P21: same alert-on overflow channel as appendAssistantReply — variant
    // turns (regenerate/continue) are turns too. The intersection type keeps
    // every existing `snapshot.messages` consumer unchanged.
    const overflowAlerts = (pending?.draft.overflowedLorebooks ?? [])
      .filter(o => o.alert)
      .map(o => ({ name: o.name, dropped: o.dropped }));
    const response = await buildMessageResponse(chatId);
    await this.persistUnscopedReview(chatId, input.toolResults ?? []);
    return overflowAlerts.length > 0 ? { ...response, overflowAlerts } : response;
  }

  async addEditorVariant(
    chatId: ChatId,
    messageId: MessageId,
    input: {
      readonly content: string;
      readonly sourceVariantIds: readonly string[];
      readonly modelId?: string;
      readonly promptPresetId?: string;
      readonly finishReason?: string;
    },
  ): Promise<MessageResponse> {
    const targetMessage = await this.deps.messages.getMessageById(messageId);
    if (!targetMessage || targetMessage.chatId !== chatId) {
      throw notFound("Message", `Message '${messageId}' was not found in chat '${chatId}'.`);
    }

    // Bake the preset NAME from the resolved pending draft (set by the
    // assemblePromptPreview that precedes every editor commit). The draft
    // already reflects the override/chat/default cascade, so this is the
    // preset the editor turn actually used. Peek (not consume) — a subsequent
    // generated variant on the same trace still needs the draft.
    const presetName = this.peekPendingPresetName(chatId);
    await this.deps.chatApp.addEditorVariant(messageId, {
      content: input.content,
      sourceVariantIds: input.sourceVariantIds,
      modelId: input.modelId,
      presetName,
      finishReason: input.finishReason,
    });
    return await this.deps.buildMessageResponse(chatId);
  }

  async selectMessageVariant(chatId: ChatId, messageId: MessageId, variantIndex: number): Promise<VariantResponse> {
    await this.deps.messages.selectVariant(messageId, variantIndex);
    return await this.deps.buildVariantResponse(chatId);
  }

  /** TPE-1 (AN-1): set/clear the per-variant TTS narration annotation. The
   *  route addresses the variant by display index (same as select/delete);
   *  the write itself is id-keyed on the immutable variant row (same
   *  ownership rule as the Scene record). VariantResponse: a variant-field
   *  change, exactly like selection. */
  async setVariantTtsAnnotation(
    chatId: ChatId,
    messageId: MessageId,
    variantIndex: number,
    text: string | null,
  ): Promise<VariantResponse> {
    const variants = await this.deps.messages.getVariants(messageId);
    const variant = variants.find((v) => v.variantIndex === variantIndex) ?? null;
    if (variant === null) {
      // TH-2: a stale variant index is client-addressing staleness (variant
      // deleted in another window), not a server fault — a plain Error here
      // surfaced as an anonymous 500 through the generic onError path. The
      // strict reject stays (no silent write to a sibling — pinned by the
      // TPE-1 test); the shape becomes a structured 404 the editor can react
      // to, same vocabulary as the other DomainError mappings.
      throw notFound("variant", `Variant ${variantIndex} not found on message ${messageId}`);
    }
    await this.deps.messages.setTtsAnnotation(variant.id, text);
    return await this.deps.buildVariantResponse(chatId);
  }

  async deleteMessageVariant(chatId: ChatId, messageId: MessageId, variantIndex: number): Promise<MessageResponse> {
    await this.deps.messages.deleteVariant(messageId, variantIndex);
    return await this.deps.buildMessageResponse(chatId);
  }

  async editMessage(chatId: ChatId, messageId: string, content: string, expectedVariantId?: string): Promise<MessageResponse> {
    await this.deps.chatApp.editMessage(messageId, content, expectedVariantId);
    return await this.deps.buildMessageResponse(chatId);
  }

  async renameBranch(chatId: ChatId, branchId: string, label: string): Promise<BranchMetaResponse> {
    await this.deps.chats.renameBranch(branchId, label);
    // Text unchanged → no contextPreview needed (only the branches list moves).
    return await this.deps.buildBranchMetaResponse(chatId);
  }

  async deleteMessage(chatId: ChatId, messageId: string): Promise<MessageResponse> {
    // Step 8: capture the traces that die with this message (FK cascade on
    // prompt_traces.message_id) BEFORE the delete — their ids are gone after.
    const dyingTraceIds = await this.deps.traces.listTraceIds({ chatId, messageId });
    await this.deps.chatApp.deleteMessage(messageId);
    // Traces died with the message (FK cascade) — reclaim chunks they alone
    // referenced (scoped; the global sweep lives at boot now).
    await this.deps.traces.reclaimChunksForTraces(dyingTraceIds);
    return await this.deps.buildMessageResponse(chatId, { summaries: true });
  }

  async forkBranch(chatId: ChatId, fromMessageId?: string): Promise<BranchResponse> {
    const { chatApp, chats, buildBranchResponse } = this.deps;
    const chatState = await chatApp.getChatState(chatId);
    let forkedFromId: string;
    if (fromMessageId) {
      forkedFromId = fromMessageId;
    } else {
      const lastMessage = chatState.messages[chatState.messages.length - 1];
      forkedFromId = lastMessage?.id ?? "";
    }

    const branches = await chats.getBranches(chatId);
    await chatApp.createBranch(chatId, {
      sourceBranchId: chatState.branch.id as ChatBranchId,
      forkedFromMessageId: forkedFromId as MessageId,
      label: `branch ${branches.length + 1}`,
      activateFork: true,
    });

    this.pendingPromptTraceByChat.delete(chatId);
    return await buildBranchResponse(chatId);
  }

  async activateBranch(chatId: ChatId, branchId: ChatBranchId): Promise<BranchResponse> {
    await this.deps.chatApp.activateBranch(chatId, branchId);
    this.pendingPromptTraceByChat.delete(chatId);
    return await this.deps.buildBranchResponse(chatId);
  }

  async deleteBranch(chatId: string, branchId: string): Promise<BranchResponse> {
    const typedChatId = brandId<ChatId>(chatId);
    const typedBranchId = brandId<ChatBranchId>(branchId);
    // Step 8: capture the branch's traces BEFORE the delete (FK cascades on
    // prompt_traces.branch_id and message_id remove them with the branch).
    const dyingTraceIds = await this.deps.traces.listTraceIds({ chatId: typedChatId, branchId: typedBranchId });
    await this.deps.chatApp.deleteBranch(typedChatId, typedBranchId);
    await this.deps.traces.reclaimChunksForTraces(dyingTraceIds);
    this.pendingPromptTraceByChat.delete(typedChatId);
    return await this.deps.buildBranchResponse(typedChatId);
  }

  async renameChat(chatId: string, title: string): Promise<ChatListResponse> {
    await this.deps.chats.updateTitle(chatId, title);
    // Only the sidebar label moved → return the refreshed chats list. No
    // contextPreview (conversation text unchanged), no messages/branches.
    // The UI renders chat titles from the chats list (Sidebar.tsx / Rail.tsx),
    // not from activeChat.title, so a chats-only refresh updates every title.
    return this.deps.buildChatListResponse();
  }

  async cloneChat(chatId: string): Promise<SessionSnapshot> {
    // Phase 1: clone not supported via ChatStore — B-DM6 will handle via session-runtime
    throw new Error("Not implemented: cloneChat will be handled in B-DM6");
  }

  async deleteChat(chatId: string): Promise<ChatListResponse> {
    const typedChatId = brandId<ChatId>(chatId);
    // Step 8: capture the chat's traces BEFORE the delete (FK cascade on
    // prompt_traces.chat_id removes them with the chat).
    const dyingTraceIds = await this.deps.traces.listTraceIds({ chatId: typedChatId });
    this.deps.chatOrder.remove(typedChatId);
    this.pendingPromptTraceByChat.delete(typedChatId);
    await this.deps.chats.delete(typedChatId);
    await this.deps.traces.reclaimChunksForTraces(dyingTraceIds);
    // Return the refreshed chats list so the sidebar deterministically drops
    // the deleted chat. Previously the route returned 204 with no body, so the
    // frontend relied on a racy fire-and-forget bootstrap to refresh the list
    // — and a switchChat ingest (whose snapshot omits `chats`) could land last
    // and preserve the stale list, leaving a "ghost" chat until page reload.
    return this.deps.buildChatListResponse();
  }

  async assemblePromptPreview(
    chatId: ChatId,
    options: { excludeMessageId?: MessageId; model: string; contextBudget?: number | null; responseReserve?: number; presetId?: PromptPresetId;
      /** DMT-13: the one-shot request instruction for a SINGLE directed
       *  regeneration (director message tools). Forwarded into the assembly
       *  options → pure pipeline, which builds its budgeted `user` in_chat
       *  depth-1 layer; the assembled draft (this pending trace) therefore
       *  records the exact layer the provider payload rode. Absent/null/blank
       *  = unchanged behavior; request-local — never persisted as chat state,
       *  and the pending trace is consumed at append (or discarded on
       *  failure), so no later generation inherits it. */
      requestInstruction?: string | null;
      /** CPF-2b: create the pending prompt trace even without
       *  `excludeMessageId`. The continue-fallback assembly keeps the target
       *  message IN the history, so it passes no exclusion — yet that request
       *  must still be traced (its finalPayload is what actually rode on the
       *  wire) and the appended variant must keep its model/preset
       *  attribution via the normal consume-at-append path. Only the continue
       *  fallback paths pass this. */
      setPendingTrace?: boolean;
      /** Assemble a regeneration without leaving generation trace state behind. */
      readOnly?: boolean },
  ): Promise<AssemblePromptResponse & { tools?: ToolSet; maxSteps?: number; coauthorModuleId?: string; coauthorSkillId?: string | null }> {
    const { assemblePrompt } = this.deps;
    const assembled = await assemblePrompt(chatId, this.generationBranch(chatId), {
      excludeMessageIds: options.excludeMessageId ? [options.excludeMessageId] : [],
      model: options.model,
      contextBudget: options.contextBudget,
      responseReserve: options.responseReserve,
      presetId: options.presetId,
      requestInstruction: options.requestInstruction,
      dryRun: options.readOnly,
    });
    if (!options.readOnly && (options.excludeMessageId || options.setPendingTrace)) {
      this.pendingPromptTraceByChat.set(chatId, {
        branchId: assembled.branchId,
        draft: assembled.promptTraceDraft,
      });
    }
    return { ...assembled.prompt, tools: assembled.tools, maxSteps: assembled.maxSteps, coauthorModuleId: assembled.coauthorModuleId, coauthorSkillId: assembled.coauthorSkillId };
  }

  /** Removes and returns the pending prompt trace for a chat/branch. Returns null if the branch doesn't match. */
  private consumePendingPromptTrace(
    chatId: ChatId,
    branchId: ChatBranchId,
  ): PendingPromptTraceTurn | null {
    const pending = this.pendingPromptTraceByChat.get(chatId);
    if (!pending || pending.branchId !== branchId) {
      return null;
    }

    this.pendingPromptTraceByChat.delete(chatId);
    return pending;
  }

  /** Peek (read without consuming) the resolved preset NAME on the pending
   *  draft for a chat. Used by the editor-variant path, which must NOT consume
   *  the draft — a subsequent generated variant on the same trace still needs
   *  it. Null when there is no pending trace or no preset was resolved. */
  peekPendingPresetName(chatId: ChatId): string | null {
    return this.pendingPromptTraceByChat.get(chatId)?.draft.presetName ?? null;
  }

  private async persistUnscopedReview(chatId: ChatId, results: readonly CoauthorReviewResult[]) {
    // Detached streams flush their collector once, after exhaustion. Native
    // non-streaming/raw callers commit from the exact append input instead.
    if (!this.generationScope.getStore()?.collectReview) await this.deps.persistCoauthorReview?.(chatId, results);
  }
}

/** Core composition extracted so SessionRuntime does not grow beyond its ratchet. */
export function createChatRuntime(stores: StoreContainer, deps: Omit<ChatRuntimeDeps,
  "chats" | "messages" | "traces" | "diceRolls" | "uiSettings" | "experiences" | "storyDecks" | "persistCoauthorReview">): ChatRuntime {
  const reviews = new CoauthorReviewService(stores);
  return new ChatRuntime({ ...deps,
    chats: stores.chats, messages: stores.messages, traces: stores.traces,
    diceRolls: stores.diceRolls, uiSettings: stores.uiSettings, experiences: stores.experiences, storyDecks: stores.storyDecks,
    persistCoauthorReview: (chatId, results) => reviews.persistResults(chatId, results),
  });
}
