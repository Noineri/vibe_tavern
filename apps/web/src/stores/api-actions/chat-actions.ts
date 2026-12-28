import type { ChatBranchId, ChatId, ChatMode, MessageId, MessageVariantId, ObjectiveMode, ObjectiveTaskStatus, SceneTrackerConfig } from "@vibe-tavern/domain";
import { brandId, parseStoredAttachments } from "@vibe-tavern/domain";
import type { SidechatProposalMessageCompanion } from "../../api/agent-thread-proposals-api.js";
import type { AppMode } from "../../components/layout/app-shell-types.js";
import { createMessageVariant, setVariantTtsAnnotation, updateChatDynamicPrompt, type CreateMessageVariantInput, type WireAttachment } from "../../api/chat-api.js";
import type { DiceSendCommitIntent, ExperienceSendCommitIntent, StoryCardSendCommitIntent } from "../../api/types.js";
import { activateBranch, createChat, deleteBranch, renameBranch, deleteChat, clearChat, deleteChatMessage, deleteMessageVariant, editChatMessage, fetchChat, forkBranch, generateReply, generateChatSummary, listChatSummaries, reorderChatSummaries, createChatSummary, updateChatSummary, deleteChatSummary, updateMemorySettings, updateInsightsConfig, generateObjectiveTasks, checkObjectiveCompletion, addObjectiveTask, updateObjectiveTask, reorderObjectiveTasks, deleteObjectiveTask, setObjectiveDescription, setObjectiveMode, updateObjectiveLongTermGoal, addObjectiveShortTermGoal, updateObjectiveShortTermGoal, deleteObjectiveShortTermGoal, selectObjectiveShortTermGoal, updateObjectiveConfig, previewScene, generateScene, editScene, deleteScene, cancelScene, getSceneStatus, startSceneBackfill, getSceneBackfillStatus, cancelSceneBackfill, retrySceneBackfill, saveChatSummary, summarizeChat, regenerateChatMessage, continueChatMessage, continueChatMessageStream, renameChat, setGreetingIndex, setCoauthorContextLinks, setCoauthorModule, selectMessageVariant, sendChatMessage, setChatPersona } from "../../api/chat-api.js";
import { listCoauthorModules, createCoauthorModule, updateCoauthorModule, deleteCoauthorModule } from "../../api/coauthor-module-api.js";
import { countTokens } from "../../utils/tokenizer.js";
import type { AppSnapshot } from "../../api/types.js";
import { forkBranchSidechat } from "../../api/agent-chat-api.js";
import type { AutoSummaryConfig, ChatSummaryRecord, InsightsConfigPatch, ScenePreviewResponse, SceneTargetResponse, SceneStatusResponse, SceneBackfillMode, SceneBackfillStatusResponse } from "../../api/types.js";
import { useSnapshotStore } from "../snapshot-store.js";
import { useMessageAiEditorStore } from "../message-ai-editor-store.js";
import { invalidateActiveContextPreview } from "../context-preview-store.js";
import { useSceneGenerationStore } from "../scene-generation-store.js";
import { useChatStore } from "../chat-store.js";
import { useNavigationStore } from "../navigation-store.js";
import { useChatNotifications } from "../chat-notifications-store.js";
import { extractPersistedCoauthorActivities, useCoauthorTurnStore } from "../coauthor-turn-store.js";
import { fetchBootstrapAction } from "./bootstrap-actions.js";
import { refreshStoryDeckIfLoaded } from "../../hooks/use-story-deck.js";
import { toast } from "sonner";
import { startInsightsCompletionRefreshFromSnapshot } from "./insights-completion-actions.js";

// Single canonical backend snapshot cache.
function syncSnapshot(snapshot: AppSnapshot) {
  useSnapshotStore.getState().ingestSnapshot(snapshot);
  // Drop the cached live preview for the now-active (chatId, branchId) so the
  // lazy hydration refetches after a prompt-affecting mutation (message/variant/
  // summary/objective/memory/persona-switch edits). This is the action-boundary
  // seam, not the canonical store — `ingestSnapshot` itself never guesses
  // derived-query semantics. On branch fork/activate the active branch changed,
  // so this drops the new branch's (likely absent) entry — a harmless no-op; on
  // re-visiting a trace-less branch it may trigger one redundant background
  // refetch, accepted as a minor correct inefficiency.
  invalidateActiveContextPreview();
}

function syncSelectedCharacterFromSnapshot(snapshot: AppSnapshot): void {
  const characterId = snapshot.character?.id ?? snapshot.activeChat?.characterId ?? null;
  if (characterId) {
    useChatStore.getState().setSelectedCharacterId(characterId);
  }
}

/** A background completion must not navigate: returning to its chat refetches it. */
function syncChatSnapshotIfActive(chatId: ChatId, snapshot: AppSnapshot): void {
  // Read after the request settles, since the user may switch while it is in flight.
  if (useChatStore.getState().activeChatId !== chatId) return;
  syncSnapshot(snapshot);
  syncSelectedCharacterFromSnapshot(snapshot);
}

/** Hydrate proposals that non-streaming responses expose only after commit. */
function syncCommittedCoauthorTurn(chatId: ChatId): void {
  const snapshot = useSnapshotStore.getState();
  if (snapshot.activeChat?.id !== chatId || snapshot.activeChat.mode !== "coauthor") return;
  const messages = snapshot.messageOrder
    .map((id) => snapshot.messagesById[id])
    .filter((message) => message !== undefined);
  const turnStore = useCoauthorTurnStore.getState();
  turnStore.clearTurn(chatId);
  for (const activity of extractPersistedCoauthorActivities(messages)) {
    turnStore.upsertActivity(chatId, activity);
  }
}

const pendingVariantSelectionsByChat = new Map<string, Set<Promise<void>>>();

/** Ordered tail of the per-message variant-selection queue (live defect
 * 2026-09-27: swipes persisted out of order). Key: `${chatId}::${messageId}`. */
const variantSelectionTailsByMessage = new Map<string, Promise<void>>();

export async function waitForPendingVariantSelections(chatId: ChatId): Promise<void> {
  const pending = pendingVariantSelectionsByChat.get(chatId);
  if (!pending || pending.size === 0) return;
  await Promise.allSettled([...pending]);
}

// ---------------------------------------------------------------------------
// Chat Actions
// ---------------------------------------------------------------------------

export async function fetchChatAction(chatId: ChatId): Promise<AppSnapshot> {
  await waitForPendingVariantSelections(chatId);
  const snapshot = await fetchChat(chatId);
  syncChatSnapshotIfActive(chatId, snapshot);
  return snapshot;
}

export async function setChatPersonaAction(chatId: ChatId, personaId: string): Promise<void> {
  const snapshot = await setChatPersona(chatId, personaId);
  syncSnapshot(snapshot);
  void fetchBootstrapAction({ silent: true });
}

export async function createChatAction(characterId: string, mode?: ChatMode): Promise<void> {
  const snapshot = await createChat(characterId, mode);
  // Creating a chat switches the active chat to the new one. Clear the
  // previous chat's messages first so a snapshot that omits `messages`
  // (Phase 3.4.2) cannot leave stale messages visible.
  useSnapshotStore.getState().clearMessages();
  syncSnapshot(snapshot);
  syncSelectedCharacterFromSnapshot(snapshot);
  // Auto-select the new chat
  const newChatId = snapshot.chats?.[0]?.id;
  if (newChatId) {
    useChatStore.getState().setActiveChatId(newChatId);
  }
  void fetchBootstrapAction({ silent: true });
}

export async function deleteChatAction(chatId: ChatId): Promise<void> {
  // The backend returns the refreshed chats list (ChatListResponse) on delete.
  // Sync it directly so the sidebar drops the deleted chat deterministically.
  // Previously the route returned 204 with no body, so the list refresh relied
  // on a fire-and-forget bootstrap that raced against switchChatAction's
  // chats-less ingest and could leave a "ghost" chat until page reload.
  const snapshot = await deleteChat(chatId);
  syncSnapshot(snapshot);
  // Clear deleted chat from active
  const current = useChatStore.getState().activeChatId;
  if (current === chatId) {
    useChatStore.getState().setActiveChatId(null);
  }
  void fetchBootstrapAction({ silent: true });
}

export async function clearChatAction(chatId: ChatId): Promise<AppSnapshot> {
  const snapshot = await clearChat(chatId);
  syncSnapshot(snapshot);
  syncSelectedCharacterFromSnapshot(snapshot);
  void fetchBootstrapAction({ silent: true });
  return snapshot;
}

export async function renameChatAction(chatId: ChatId, title: string): Promise<void> {
  const snapshot = await renameChat(chatId, title);
  // The backend returns { chats } (ChatListResponse). The sidebar renders chat
  // titles from the chats list (Sidebar.tsx / Rail.tsx), so syncing chats alone
  // updates every visible title immediately. A silent bootstrap refresh is
  // kept as a fire-and-forget guard for fields the chats list doesn't carry —
  // notably activeChat.title. Dropping the bootstrap would leave that read
  // stale until the next chat switch; keeping it preserves store consistency
  // at no UX cost. (Chat export filenames now come from the exported chat's
  // server Content-Disposition header.)
  syncSnapshot(snapshot);
  void fetchBootstrapAction({ silent: true });
}

export async function setGreetingIndexAction(chatId: ChatId, greetingIndex: number): Promise<void> {
  const snapshot = await setGreetingIndex(chatId, greetingIndex);
  syncSnapshot(snapshot);
}

export async function setCoauthorContextLinksAction(chatId: ChatId, links: Array<{ targetType: "character" | "persona" | "lorebook" | "script"; targetId: string }>): Promise<void> {
  const snapshot = await setCoauthorContextLinks(chatId, links);
  syncSnapshot(snapshot);
}

export async function listCoauthorModulesAction(): Promise<import("@vibe-tavern/api-contracts").CoauthorModule[]> {
  return listCoauthorModules();
}

export async function createCoauthorModuleAction(
  input: import("@vibe-tavern/api-contracts").CoauthorModuleCreate,
): Promise<import("@vibe-tavern/api-contracts").CoauthorModule> {
  return createCoauthorModule(input);
}

export async function updateCoauthorModuleAction(
  moduleId: string,
  input: import("@vibe-tavern/api-contracts").CoauthorModuleUpdate,
): Promise<import("@vibe-tavern/api-contracts").CoauthorModule> {
  return updateCoauthorModule(moduleId, input);
}

export async function deleteCoauthorModuleAction(moduleId: string): Promise<void> {
  await deleteCoauthorModule(moduleId);
}

export async function setCoauthorModuleAction(chatId: ChatId, moduleId: string | null): Promise<void> {
  const snapshot = await setCoauthorModule(chatId, moduleId);
  syncSnapshot(snapshot);
}

export async function sendChatMessageAction(chatId: ChatId, content: string, attachments?: WireAttachment[], diceCommit?: DiceSendCommitIntent, signal?: AbortSignal, experienceCommit?: ExperienceSendCommitIntent, prefill?: string, storyCardCommit?: StoryCardSendCommitIntent): Promise<void> {
  useCoauthorTurnStore.getState().clearTurn(chatId);
  // Spread the optional commit intents into the wire body; absent ⇒ a plain
  // send, byte-identical to before. DICE-F3 (dice) + IR-51 (experience) +
  // Wave 5 DK-22a (story cards).
  const snapshot = await sendChatMessage(chatId, { content, attachments, ...diceCommit, ...experienceCommit, ...storyCardCommit, ...(prefill !== undefined ? { prefill } : {}) }, { signal });
  syncChatSnapshotIfActive(chatId, snapshot);
  syncCommittedCoauthorTurn(chatId);
  startInsightsCompletionRefreshFromSnapshot(chatId, snapshot);
  const activeBranchId = snapshot.activeChat?.activeBranchId ?? useSnapshotStore.getState().activeChat?.activeBranchId;
  if (activeBranchId) {
    refreshStoryDeckIfLoaded(chatId, activeBranchId);
  }
}

export async function continueMessageAction(chatId: ChatId, messageId: string, signal?: AbortSignal): Promise<void> {
  const snapshot = await continueChatMessage(chatId, messageId, { signal });
  syncChatSnapshotIfActive(chatId, snapshot);
  syncCommittedCoauthorTurn(chatId);
}

export async function regenerateMessageAction(chatId: ChatId, messageId: string, signal?: AbortSignal, override?: { model?: string; promptPresetId?: string }): Promise<void> {
  const snapshot = await regenerateChatMessage(chatId, messageId, { signal, override });
  syncChatSnapshotIfActive(chatId, snapshot);
  syncCommittedCoauthorTurn(chatId);
}

export async function editMessageAction(
  chatId: ChatId,
  messageId: string,
  content: string,
  expectedVariantId?: MessageVariantId,
): Promise<void> {
  const snapshot = await editChatMessage(chatId, messageId, content, expectedVariantId);
  syncSnapshot(snapshot);
}

export async function createMessageVariantAction(
  chatId: ChatId,
  messageId: string,
  input: CreateMessageVariantInput,
): Promise<void> {
  const snapshot = await createMessageVariant(chatId, messageId, input);
  syncSnapshot(snapshot);
}

export async function deleteMessageAction(chatId: ChatId, messageId: string): Promise<void> {
  const snapshot = await deleteChatMessage(chatId, messageId);
  syncSnapshot(snapshot);
  useMessageAiEditorStore.getState().clearStars(brandId<MessageId>(messageId));
  const activeBranchId = snapshot.activeChat?.activeBranchId ?? useSnapshotStore.getState().activeChat?.activeBranchId;
  if (activeBranchId) {
    refreshStoryDeckIfLoaded(chatId, activeBranchId);
  }
}

export async function deleteVariantAction(chatId: ChatId, messageId: string, variantIndex: number): Promise<void> {
  const snapshot = await deleteMessageVariant(chatId, messageId, variantIndex);
  syncSnapshot(snapshot);
  // Stars key on immutable variant IDs — prune so compaction can never retarget a star.
  const surviving = useSnapshotStore.getState().messagesById[messageId]?.variants.map((v) => v.id) ?? [];
  useMessageAiEditorStore.getState().pruneStaleStars(brandId<MessageId>(messageId), surviving);
}

/** TPE-2 (AN-1): write the AI-annotated narration copy to the variant's side
 *  field. The message content is never touched — narration prefers the
 *  annotated variant (TPE-1 wiring). The response is a VariantResponse-shaped
 *  partial snapshot (messages), same as createMessageVariantAction. */
export async function setVariantTtsAnnotationAction(
  chatId: ChatId,
  messageId: string,
  variantIndex: number,
  text: string | null,
): Promise<void> {
  const snapshot = await setVariantTtsAnnotation(chatId, messageId, variantIndex, text);
  syncSnapshot(snapshot);
}

/**
 * DMT-33: ingest the apply/reject resolution's TARGET-SCOPED message companion
 * (`SidechatProposalMessageCompanion` — the affected message row + its full
 * variant list post-write, scoped by chat/branch) into the canonical snapshot
 * cache. ONE message of the already-loaded set is patched — never an unscoped
 * full snapshot (the store's snapshot `messages` path REPLACES the map
 * wholesale, so a one-message snapshot would wipe the chat).
 *
 * Scope guards, both read fresh (`getState()` — the caller runs after an
 * await): the companion is merged only when its named conversation IS the open
 * one (active chat + active branch) and the message row is already loaded.
 * Otherwise this is a no-op — the write is persisted server-side and the RP
 * view refetches wholesale on the next chat/branch switch, so skipping can
 * never lose the accepted result.
 *
 * The per-variant merge preserves the loaded row's variant-level extras the
 * narrowed companion does not carry (attachmentsJson / sceneTracker /
 * finishReason / tokenCount) for every surviving variant id, then mirrors the
 * selected variant onto the message (the server DTO's projection rule —
 * content / modelId / sceneTracker / attachments), exactly like
 * `mapMessageDto` does server-side.
 */
export function ingestMessageCompanionAction(companion: SidechatProposalMessageCompanion): void {
  const snapshot = useSnapshotStore.getState();
  if (snapshot.activeChat?.id !== companion.chatId || snapshot.activeBranch?.id !== companion.branchId) return;
  const existing = snapshot.messagesById[companion.message.id];
  if (existing === undefined) return;
  // The companion's variant views are NARROWED (no messageId / finishReason /
  // createdAt / tokenCount / attachmentsJson / sceneTracker): survivors keep
  // those fields from the loaded row by id; a NEW variant (a Save's appended,
  // now-selected swipe) is completed the way the server DTO builds one — no
  // provenance (a Director save persists none), the row's updatedAt as its
  // creation fact. tokenCount is recomputed for EVERY merged variant through
  // the client tokenizer's own layers (the TC-5 server-known map in front, an
  // LRU behind) — a rewritten variant's stale count would show a wrong badge.
  const mergedVariants = companion.variants.map((variant) => {
    const prev = existing.variants.find((candidate) => candidate.id === variant.id);
    const merged = prev === undefined
      ? {
          ...variant,
          id: brandId<MessageVariantId>(variant.id),
          messageId: existing.id,
          finishReason: null,
          createdAt: companion.message.updatedAt,
          // A Director-authored save attaches neither a Scene record nor
          // image attachments — null is the truthful value, and the
          // attachment projection below falls through to the row set.
          sceneTracker: null,
          attachmentsJson: null,
        }
      : { ...prev, ...variant, id: brandId<MessageVariantId>(variant.id) };
    return { ...merged, tokenCount: countTokens(merged.content) };
  });
  const selectedIndex = mergedVariants.findIndex((variant) => variant.isSelected);
  const selected = selectedIndex === -1 ? undefined : mergedVariants[selectedIndex];
  snapshot.updateMessage(brandId<MessageId>(companion.message.id), {
    content: companion.message.content,
    updatedAt: companion.message.updatedAt,
    variants: mergedVariants,
    selectedVariantIndex: selectedIndex === -1 ? existing.selectedVariantIndex : selectedIndex,
    modelId: selected?.modelId ?? null,
    sceneTracker: selected?.sceneTracker ?? null,
    // The DTO projection (IG-CF10/IG-18a): the selected variant's own set
    // wins; without one the row set (the client shadow, else the projected
    // set) shows.
    attachments: selected?.attachmentsJson != null
      ? parseStoredAttachments(selected.attachmentsJson)
      : existing.messageLevelAttachments ?? existing.attachments,
  });
  // A prompt-affecting mutation happened (message text or variant set) — the
  // same action-boundary duty every mutating action here carries.
  invalidateActiveContextPreview();
}

export async function switchChatAction(chatId: ChatId): Promise<void> {
  await waitForPendingVariantSelections(chatId);
  // Switching chats must clear the previous chat's messages explicitly.
  // ingestSnapshot preserves absent fields, so without this a snapshot that
  // omits `messages` would leave the old chat's messages visible.
  useSnapshotStore.getState().clearMessages();
  const snapshot = await fetchChat(chatId);
  syncSnapshot(snapshot);
  syncSelectedCharacterFromSnapshot(snapshot);
}

/**
 * User-initiated editing-mode switch. navMode (AppMode) carries only the
 * play/build editing axis — the rp/coauthor split lives on the chat itself
 * (chatMode = activeChat.mode), read directly by the shell registry hook. So
 * this function never inspects or sets a "coauthor" navMode.
 *
 * Two cases, keyed on the ACTIVE CHAT's mode (not navMode):
 * - Active chat is RP (or absent): a plain play↔build flip, active chat untouched.
 * - Active chat is coauthor: the user is leaving coauthor for the RP editor
 *   (sole caller: CoauthorTopBar "back to editor" → newMode "build"). Reselect
 *   an RP chat for the same character first so the RP surface never mounts the
 *   coauthor chat (F-5 fix, preserved). When no RP chat exists for the
 *   character, clears activeChatId to the placeholder.
 *
 * Anchors the reselection on the active chat's characterId (falling back to
 * selectedCharacterId) for robustness against a stale selection.
 */
export async function switchModeAction(
  newMode: AppMode,
  deps: { switchChat?: (chatId: ChatId) => Promise<void> } = {},
): Promise<void> {
  const switchChat = deps.switchChat ?? switchChatAction;
  const nav = useNavigationStore.getState();
  const snap = useSnapshotStore.getState();
  const activeChat = snap.activeChat;

  // RP bucket (active chat is RP or absent): plain play↔build flip. navMode has
  // no "coauthor" value anymore; the registry reads chatMode for rp/coauthor.
  if (!activeChat || activeChat.mode !== "coauthor") {
    if (nav.mode !== newMode) nav.setMode(newMode);
    return;
  }

  // Active chat is coauthor but the user wants the RP editor. Reselect an RP
  // chat for the same character before flipping mode, so the RP surface never
  // mounts the coauthor chat (F-5).
  const characterId = activeChat.characterId ?? useChatStore.getState().selectedCharacterId;
  if (nav.mode !== newMode) nav.setMode(newMode);
  if (!characterId) return;

  const candidate = snap.chatIds
    .map((id) => snap.chatsById[id])
    .filter((c): c is NonNullable<typeof c> => Boolean(c))
    .find((c) => c.characterId === characterId && c.mode !== "coauthor");

  const chat = useChatStore.getState();
  if (!candidate) {
    // No RP chat for this character → placeholder.
    if (chat.activeChatId) chat.setActiveChatId(null);
    return;
  }
  if (candidate.id === chat.activeChatId) return;
  // Load the target RP chat's snapshot; the registry renders its RP surface.
  await switchChat(candidate.id);
  chat.setActiveChatId(candidate.id);
  // Pin the user's exact requested mode (e.g. 'build' from "back to editor").
  if (useNavigationStore.getState().mode !== newMode) {
    useNavigationStore.getState().setMode(newMode);
  }
}

export async function selectVariantAction(chatId: ChatId, messageId: string, variantIndex: number): Promise<void> {
  // No syncSnapshot — handleSelectMessageVariant already did the optimistic update.
  // syncSnapshot would replace the entire messagesById with fresh JSON objects,
  // breaking reselect memoization and causing all MessageBlocks to re-render.
  //
  // ORDERED PERSIST (live defect 2026-09-27): a swipe persists through a
  // fire-and-forget POST, and rapid back-and-forth swiping used to fire
  // those POSTs in PARALLEL — the browser's connection pool does not
  // guarantee arrival order, so the server could land on an EARLIER swipe
  // than the last one the user saw. After a reload/restart the slot then
  // flipped to the wrong variant (owner hit this live on an image slot:
  // swiped 0↔1, restarted the server, reopened — the slot showed the
  // previous variant's image). Serialize per message: each POST starts
  // only after the previous one settles, so the LAST swipe is the last
  // write. A failed request toasts and does NOT poison the chain (later
  // swipes still run); the chain tail stays in pendingVariantSelectionsByChat
  // until the whole queue settles, so a concurrent fetchChatAction waits
  // for queued-but-not-yet-started selections too (the stale-snapshot flip
  // guard covers the queue, not just the in-flight request).
  const queueKey = `${chatId}::${messageId}`;
  const previous = variantSelectionTailsByMessage.get(queueKey) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(() => selectMessageVariant(chatId, messageId, variantIndex))
    .then(() => undefined)
    .catch((err: unknown) => {
      toast.error(err instanceof Error ? err.message : "Failed to save the selected variant");
    });
  const tail = run.finally(() => {
    if (variantSelectionTailsByMessage.get(queueKey) === tail) {
      variantSelectionTailsByMessage.delete(queueKey);
    }
  });
  variantSelectionTailsByMessage.set(queueKey, tail);

  let pending = pendingVariantSelectionsByChat.get(chatId);
  if (!pending) {
    pending = new Set();
    pendingVariantSelectionsByChat.set(chatId, pending);
  }
  pending.add(tail);
  try {
    await tail;
  } finally {
    pending.delete(tail);
    if (pending.size === 0) pendingVariantSelectionsByChat.delete(chatId);
  }
}

const pendingForks = new Map<string, Promise<void>>();

function forkRequestKey(chatId: ChatId, fromMessageId?: string): string {
  return `${chatId}::${fromMessageId ?? "head"}`;
}

/** Options for {@link forkBranchAction}. */
export interface ForkBranchOptions {
  /**
   * Copy the source branch's ACTIVE sidechat sessions into the new branch
   * after the fork (SC-21). Runs INSIDE the deduped fork request, so two
   * rapid fork clicks still fork once and copy once; the copy is
   * best-effort — a failed POST toasts and the fork itself stands.
   */
  copySidechat?: boolean;
}

export async function forkBranchAction(chatId: ChatId, fromMessageId?: string, opts?: ForkBranchOptions): Promise<void> {
  const key = forkRequestKey(chatId, fromMessageId);
  const pending = pendingForks.get(key);
  if (pending) return pending;

  const request = (async () => {
    // The copy source is whatever branch is active when the fork executes.
    // The fork makes the new branch a child of exactly that branch, so the
    // fork-sidechat child-of-source contract holds by construction.
    const sourceBranchId = opts?.copySidechat ? useSnapshotStore.getState().activeBranch?.id ?? null : null;
    const snapshot = await forkBranch(chatId, fromMessageId);
    syncSnapshot(snapshot);
    if (opts?.copySidechat && sourceBranchId) {
      // Read the target back from the store: the fork activates the new
      // branch, and syncSnapshot just ingested it (sync read, fresh value).
      const targetBranchId = useSnapshotStore.getState().activeBranch?.id ?? null;
      if (targetBranchId) {
        try {
          await forkBranchSidechat(chatId, sourceBranchId, targetBranchId);
        } catch (error) {
          toast.error(error instanceof Error ? error.message : "Failed to copy the sidechat into the new branch");
        }
      }
    }
  })();
  pendingForks.set(key, request);

  try {
    await request;
  } finally {
    if (pendingForks.get(key) === request) pendingForks.delete(key);
  }
}

export async function activateBranchAction(chatId: ChatId, branchId: ChatBranchId): Promise<void> {
  const snapshot = await activateBranch(chatId, branchId);
  syncSnapshot(snapshot);
}

export async function deleteBranchAction(chatId: ChatId, branchId: ChatBranchId): Promise<void> {
  const snapshot = await deleteBranch(chatId, branchId);
  syncSnapshot(snapshot);
}

export async function renameBranchAction(chatId: ChatId, branchId: ChatBranchId, label: string): Promise<void> {
  const snapshot = await renameBranch(chatId, branchId, label);
  syncSnapshot(snapshot);
}

export async function generateReplyAction(chatId: ChatId, signal?: AbortSignal): Promise<void> {
  useCoauthorTurnStore.getState().clearTurn(chatId);
  const snapshot = await generateReply(chatId, { signal });
  syncChatSnapshotIfActive(chatId, snapshot);
  syncCommittedCoauthorTurn(chatId);
  startInsightsCompletionRefreshFromSnapshot(chatId, snapshot);
}

export async function summarizeChatAction(chatId: ChatId, input: Parameters<typeof summarizeChat>[1]): Promise<{ summary: string }> {
  const result = await summarizeChat(chatId, input);
  syncSnapshot(result.snapshot);
  return { summary: result.summary };
}

export async function saveChatSummaryAction(chatId: ChatId, summary: string): Promise<{ summary: string }> {
  const result = await saveChatSummary(chatId, summary);
  syncSnapshot(result.snapshot);
  return { summary: result.summary };
}

export async function listChatSummariesAction(chatId: ChatId): Promise<ChatSummaryRecord[]> {
  return listChatSummaries(chatId);
}

// SUM-3b: manual reorder — returns the fresh (server-ordered) list.
export async function reorderChatSummariesAction(chatId: ChatId, orderedIds: string[]): Promise<ChatSummaryRecord[]> {
  return reorderChatSummaries(chatId, orderedIds);
}

export async function createChatSummaryAction(chatId: ChatId, input: Parameters<typeof createChatSummary>[1]): Promise<ChatSummaryRecord> {
  const result = await createChatSummary(chatId, input);
  syncSnapshot(result.snapshot);
  return result.summary;
}

export async function updateChatSummaryAction(chatId: ChatId, summaryId: string, input: Parameters<typeof updateChatSummary>[2]): Promise<ChatSummaryRecord> {
  const result = await updateChatSummary(chatId, summaryId, input);
  syncSnapshot(result.snapshot);
  return result.summary;
}

export async function deleteChatSummaryAction(chatId: ChatId, summaryId: string): Promise<void> {
  const result = await deleteChatSummary(chatId, summaryId);
  syncSnapshot(result.snapshot);
}

export async function generateChatSummaryAction(chatId: ChatId, input: Parameters<typeof generateChatSummary>[1], signal?: AbortSignal): Promise<ChatSummaryRecord> {
  const release = useChatNotifications.getState().retain(chatId);
  let completedSummaryId: string | undefined;
  try {
    const result = await generateChatSummary(chatId, input, { signal });
    completedSummaryId = result.chatSummary.id;
    syncChatSnapshotIfActive(chatId, result.snapshot);
    return result.chatSummary;
  } finally {
    release(completedSummaryId);
  }
}

export async function updateMemorySettingsAction(chatId: ChatId, input: { messageHistoryLimit?: number; autoSummaryConfig?: Partial<AutoSummaryConfig> }): Promise<void> {
  const snapshot = await updateMemorySettings(chatId, input);
  syncSnapshot(snapshot);
}

export async function updateInsightsConfigAction(chatId: ChatId, input: { insightsConfig?: InsightsConfigPatch }): Promise<void> {
  const snapshot = await updateInsightsConfig(chatId, input);
  syncSnapshot(snapshot);
}

// ─── Scene Tracker (SCN-11) ─────────────────────────────────────────────
// A non-persisting trial-run: run the generate pipeline with a DRAFT config
// against the target variant and return the would-be scene state WITHOUT
// committing. The caller owns cancellation (AbortController) + last-valid
// preservation — preview data is never ingested into the snapshot.

export async function previewSceneAction(
  chatId: ChatId,
  target: { branchId: string; messageId: string; variantId: string },
  config: SceneTrackerConfig,
  signal?: AbortSignal,
): Promise<ScenePreviewResponse> {
  return previewScene(chatId, { target, config }, { signal });
}

// ─── Scene Tracker header actions (SCN-12) ──────────────────────────────
// Generate/Update/Edit/Delete/Cancel key off the immutable variant id and apply
// the server's scoped message patch (never a whole snapshot). The generation
// cache is marked optimistically on generate and cleared on settle/cancel so the
// header shows a loading/Cancel affordance immediately; the server coordinator
// remains authoritative (hydrated via getSceneStatusAction on mount/reload).

/** Generate (missing record) or Update (regenerate in place) the Scene record
 *  for the target variant. Overwrites the prior record ONLY on success, so a
 *  failure/cancel preserves the last valid record. Marks the variant generating
 *  optimistically and clears it on settle. Throws on failure (caller toasts). */
export async function generateSceneAction(
  chatId: ChatId,
  target: { branchId: string; messageId: string; variantId: string },
  signal?: AbortSignal,
): Promise<SceneTargetResponse> {
  useSceneGenerationStore.getState().markGenerating(target.variantId);
  try {
    const res = await generateScene(chatId, { target }, { signal });
    useSnapshotStore.getState().applySceneTargetPatch(res);
    return res;
  } finally {
    useSceneGenerationStore.getState().clearGenerating(target.variantId);
  }
}

/** Manually edit the target variant's scene state (no LLM). The server validates
 *  strictly against the current DSL and throws path-specific errors on mismatch
 *  — nothing persists on validation failure. Throws on failure (caller toasts). */
export async function editSceneAction(
  chatId: ChatId,
  target: { branchId: string; messageId: string; variantId: string },
  sceneState: Record<string, unknown>,
): Promise<SceneTargetResponse> {
  const res = await editScene(chatId, { target, sceneState });
  useSnapshotStore.getState().applySceneTargetPatch(res);
  return res;
}

/** Delete the target variant's Scene record. Clears the record in the header. */
export async function deleteSceneAction(
  chatId: ChatId,
  target: { branchId: string; messageId: string; variantId: string },
): Promise<SceneTargetResponse> {
  const res = await deleteScene(chatId, { target });
  useSnapshotStore.getState().applySceneTargetPatch(res);
  return res;
}

/** Explicitly cancel the active Scene generation for the target variant. Sync
 *  ack — output discarded, coordinator slot freed, prior record preserved. */
export async function cancelSceneAction(
  chatId: ChatId,
  target: { branchId: string; messageId: string; variantId: string },
): Promise<void> {
  await cancelScene(chatId, { target });
  useSceneGenerationStore.getState().clearGenerating(target.variantId);
}

/** Server-authoritative Scene status for the target variant. Drives reload /
 *  multi-tab hydration of the header loading state: a `generating` result marks
 *  the variant in the cache so the header reflects an in-flight job started in
 *  another tab or before the reload. */
export async function getSceneStatusAction(
  chatId: ChatId,
  target: { branchId: string; messageId: string; variantId: string },
): Promise<SceneStatusResponse> {
  const res = await getSceneStatus(chatId, { target });
  const store = useSceneGenerationStore.getState();
  if (res.generating) store.markGenerating(target.variantId);
  else store.clearGenerating(target.variantId);
  return res;
}

/** Start a Scene history backfill run for the active branch (SCN-15).
 *  Idempotent — reattaches to an active run instead of starting a duplicate.
 *  The run is server-authoritative; per-item generation lands Scene records on
 *  the variants, so the CALLER refreshes the snapshot when the run goes terminal
 *  (the status response carries run state only, not the generated records). */
export async function startSceneBackfillAction(chatId: ChatId, mode?: SceneBackfillMode): Promise<SceneBackfillStatusResponse> {
  return startSceneBackfill(chatId, mode);
}

/** Poll a backfill run's typed status (SCN-15). */
export async function getSceneBackfillStatusAction(chatId: ChatId, runId: string): Promise<SceneBackfillStatusResponse> {
  return getSceneBackfillStatus(chatId, runId);
}

/** Request cancellation (SCN-15): durable flag + aborts the active item; the
 *  active item is never persisted, completed records are preserved. */
export async function cancelSceneBackfillAction(chatId: ChatId, runId: string): Promise<SceneBackfillStatusResponse> {
  return cancelSceneBackfill(chatId, runId);
}

/** Retry failed + unprocessed items (SCN-15); succeeded items are never
 *  regenerated. No-op on a fully-succeeded run. */
export async function retrySceneBackfillAction(chatId: ChatId, runId: string): Promise<SceneBackfillStatusResponse> {
  return retrySceneBackfill(chatId, runId);
}

// ─── Objective Tracker (INS-5) ──────────────────────────────────────────
// Each action round-trips the snapshot (the backend returns ConfigPatchResponse
// with activeChat updated). The caller toasts on throw.

export async function generateObjectiveTasksAction(chatId: ChatId, signal?: AbortSignal): Promise<void> {
  const snapshot = await generateObjectiveTasks(chatId, {}, { signal });
  if (signal?.aborted) return;
  syncSnapshot(snapshot);
}

export async function checkObjectiveCompletionAction(chatId: ChatId, signal?: AbortSignal): Promise<void> {
  const snapshot = await checkObjectiveCompletion(chatId, {}, { signal });
  if (signal?.aborted) return;
  syncSnapshot(snapshot);
}

export async function addObjectiveTaskAction(chatId: ChatId, description: string): Promise<void> {
  const snapshot = await addObjectiveTask(chatId, description);
  syncSnapshot(snapshot);
}

export async function updateObjectiveTaskAction(chatId: ChatId, taskId: string, input: { description?: string; status?: ObjectiveTaskStatus }): Promise<void> {
  const snapshot = await updateObjectiveTask(chatId, taskId, input);
  syncSnapshot(snapshot);
}

export async function reorderObjectiveTasksAction(chatId: ChatId, taskIds: string[]): Promise<void> {
  const snapshot = await reorderObjectiveTasks(chatId, taskIds);
  syncSnapshot(snapshot);
}

export async function deleteObjectiveTaskAction(chatId: ChatId, taskId: string): Promise<void> {
  const snapshot = await deleteObjectiveTask(chatId, taskId);
  syncSnapshot(snapshot);
}

export async function setObjectiveDescriptionAction(chatId: ChatId, objectiveDescription: string): Promise<void> {
  const snapshot = await setObjectiveDescription(chatId, objectiveDescription);
  syncSnapshot(snapshot);
}

export async function setObjectiveModeAction(chatId: ChatId, mode: ObjectiveMode): Promise<void> {
  const snapshot = await setObjectiveMode(chatId, mode);
  syncSnapshot(snapshot);
}

export async function updateObjectiveLongTermGoalAction(chatId: ChatId, input: { description?: string; status?: ObjectiveTaskStatus }): Promise<void> {
  const snapshot = await updateObjectiveLongTermGoal(chatId, input);
  syncSnapshot(snapshot);
}

export async function addObjectiveShortTermGoalAction(chatId: ChatId, description: string): Promise<void> {
  const snapshot = await addObjectiveShortTermGoal(chatId, description);
  syncSnapshot(snapshot);
}

export async function updateObjectiveShortTermGoalAction(chatId: ChatId, goalId: string, input: { description?: string; status?: ObjectiveTaskStatus }): Promise<void> {
  const snapshot = await updateObjectiveShortTermGoal(chatId, goalId, input);
  syncSnapshot(snapshot);
}

export async function deleteObjectiveShortTermGoalAction(chatId: ChatId, goalId: string): Promise<void> {
  const snapshot = await deleteObjectiveShortTermGoal(chatId, goalId);
  syncSnapshot(snapshot);
}

export async function selectObjectiveShortTermGoalAction(chatId: ChatId, goalId: string): Promise<void> {
  const snapshot = await selectObjectiveShortTermGoal(chatId, goalId);
  syncSnapshot(snapshot);
}

export async function updateChatDynamicPromptAction(chatId: ChatId, content: string): Promise<void> {
  const snapshot = await updateChatDynamicPrompt(chatId, content);
  syncSnapshot(snapshot);
}

export async function updateObjectiveConfigAction(chatId: ChatId, input: Parameters<typeof updateObjectiveConfig>[1]): Promise<void> {
  const snapshot = await updateObjectiveConfig(chatId, input);
  syncSnapshot(snapshot);
}
