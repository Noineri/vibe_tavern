/**
 * Send-conflict & pre-send binding helpers (DICE-F3 / IR-70H / Wave 5 DK-22c)
 * — extracted from use-chat-controller.ts (SM-8 file-size ratchet; the
 * controller keeps its budget by owning only orchestration).
 *
 * Subtractive-only by design: when Dice is disabled, no experience attachment
 * is queued, and no story cards are staged, every helper collapses to a no-op
 * so a plain send stays byte-identical to before.
 */
import {
  resolveStoryDeckStaged,
  resolveStoryDeckStagedRevision,
  type Attachment,
  type ChatId,
} from "@vibe-tavern/domain";
import { toast } from "sonner";
import { getT } from "../i18n/locale-helpers.js";
import { restoreDraftAfterSendError } from "../lib/failed-send-draft.js";
import { useDiceStore } from "../stores/dice-store.js";
import { useExperienceStore } from "../stores/experience-store.js";
import { useSnapshotStore } from "../stores/snapshot-store.js";
import type { DiceSendCommitIntent, StoryCardSendCommitIntent } from "../api/types.js";
import {
  diceConflictCode,
  experienceConflictCode,
  storyCardConflictCode,
} from "./chat-controller-error-codes.js";
import { diceSendBlockReason, type DiceSendBlock } from "./dice-send-gate.js";
import { readCachedStoryDeck, refreshStoryDeckIfLoaded } from "./use-story-deck.js";

/** Imperative read (at send time) of the dice commit intent + any block, for the
 *  CURRENT `{chatId, branchId}` and the chat's configured `diceMode`. */
export function readDiceSendState(): { commitIntent: DiceSendCommitIntent | undefined; blockReason: DiceSendBlock | null } {
  const snapshot = useSnapshotStore.getState();
  const chatId = snapshot.activeChat?.id ?? null;
  const branchId = snapshot.activeBranch?.id ?? null;
  const insights = snapshot.activeChat?.insightsConfig;
  if (!insights?.diceEnabled || !chatId || !branchId) return { commitIntent: undefined, blockReason: null };
  const diceMode = insights.diceMode;
  const lane = useDiceStore.getState().byScope[`${chatId}|${branchId}`]?.lanes?.[diceMode] ?? null;
  const blockReason = diceSendBlockReason(lane, snapshot.persona?.id ?? null, snapshot.activeChat?.characterId ?? null);
  if (blockReason) return { commitIntent: undefined, blockReason };
  const hasBindable = lane !== null && lane.rolls.some((roll) => roll.included);
  const commitIntent = lane && hasBindable ? { diceMode, pendingRevision: lane.revision } : undefined;
  return { commitIntent, blockReason: null };
}

export interface StoryCardSendState {
  commitIntent: StoryCardSendCommitIntent | undefined;
  scope: { chatId: ChatId; branchId: string } | null;
}

/** Imperative read (at send time) of the staged story-cards commit intent
 *  (Wave 5, DK-22c). Subtractive: absent when the deck cache is unloaded or
 *  `staged` is empty, so plain sends never gain extra fields or GETs. */
export function readStoryCardSendState(targetChatId: ChatId): StoryCardSendState {
  const snapshot = useSnapshotStore.getState();
  if (snapshot.activeChat?.id !== targetChatId) return { commitIntent: undefined, scope: null };
  const branchId = snapshot.activeBranch?.id ?? snapshot.activeChat?.activeBranchId ?? null;
  if (!branchId) return { commitIntent: undefined, scope: null };
  const deck = readCachedStoryDeck(targetChatId, branchId);
  if (!deck) return { commitIntent: undefined, scope: null };
  if (resolveStoryDeckStaged(deck).length === 0) return { commitIntent: undefined, scope: null };
  return {
    commitIntent: { storyCardCommit: { stagedRevision: resolveStoryDeckStagedRevision(deck) } },
    scope: { chatId: targetChatId, branchId },
  };
}

/** A send that failed with a dice commit conflict (stale lane revision /
 * unresolved choose) is NOT a provider error — the lane moved under us. */
export function tryHandleDiceSendConflict(
  error: unknown,
  chatId: ChatId,
  pendingUserContent: string | null | undefined,
  pendingAttachments: Attachment[] | undefined,
): boolean {
  if (diceConflictCode(error) === undefined) return false;
  restoreDraftAfterSendError(pendingUserContent, pendingAttachments);
  const branchId = useSnapshotStore.getState().activeBranch?.id ?? null;
  if (branchId) void useDiceStore.getState().refreshPending(chatId, branchId);
  return true;
}

/** A send that failed with an experience bind conflict (IR-70H) is NOT a
 * provider error — restore the draft; post-settlement refreshes the scope. */
export function tryHandleExperienceSendConflict(
  error: unknown,
  pendingUserContent: string | null | undefined,
  pendingAttachments: Attachment[] | undefined,
): boolean {
  if (experienceConflictCode(error) === undefined) return false;
  restoreDraftAfterSendError(pendingUserContent, pendingAttachments);
  return true;
}

/** A send that failed with a story-card bind conflict (`stale_revision` /
 * `cards_not_found`, Wave 5 DK-22c) restores the draft, resyncs the branch
 * deck cache, and toasts `story_cards_pending_conflict`. */
export function tryHandleStoryCardSendConflict(
  error: unknown,
  chatId: ChatId,
  pendingUserContent: string | null | undefined,
  pendingAttachments: Attachment[] | undefined,
): boolean {
  const code = storyCardConflictCode(error);
  if (code === undefined) return false;
  const snapshot = useSnapshotStore.getState();
  const branchId = snapshot.activeChat?.id === chatId
    ? (snapshot.activeBranch?.id ?? snapshot.activeChat?.activeBranchId ?? null)
    : null;
  const cachedDeck = branchId ? readCachedStoryDeck(chatId, branchId) : null;
  const hasStagedStoryCards = cachedDeck !== null && resolveStoryDeckStaged(cachedDeck).length > 0;
  // `stale_revision` is shared with Dice — only claim it here when story cards
  // are actually staged (or when the server returned `cards_not_found`).
  if (code !== "cards_not_found" && !hasStagedStoryCards) return false;
  restoreDraftAfterSendError(pendingUserContent, pendingAttachments);
  if (branchId) {
    refreshStoryDeckIfLoaded(chatId, branchId);
    if (snapshot.activeChat?.insightsConfig.diceEnabled) {
      void useDiceStore.getState().refreshPending(chatId, branchId);
    }
  }
  toast.info(getT()("story_cards_pending_conflict"));
  return true;
}

/** Unified conflict check across Story Cards, Dice, and Experience bindings. */
export function tryHandleSendConflicts(
  error: unknown,
  chatId: ChatId,
  pendingUserContent: string | null | undefined,
  pendingAttachments: Attachment[] | undefined,
): boolean {
  return (
    tryHandleStoryCardSendConflict(error, chatId, pendingUserContent, pendingAttachments) ||
    tryHandleDiceSendConflict(error, chatId, pendingUserContent, pendingAttachments) ||
    tryHandleExperienceSendConflict(error, pendingUserContent, pendingAttachments)
  );
}

/** Authoritative post-settlement refresh for Experience and Story Cards
 *  attachments captured at send start (runs after success, conflict, error, or
 *  abort; no-op when neither intent was captured). */
export async function refreshPostSendBindings(
  exp: { commitIntent?: unknown; scope: { chatId: string; branchId: string } | null },
  storyCards: StoryCardSendState,
): Promise<void> {
  if (storyCards.commitIntent && storyCards.scope) {
    refreshStoryDeckIfLoaded(storyCards.scope.chatId, storyCards.scope.branchId);
  }
  if (exp.commitIntent && exp.scope) {
    await useExperienceStore.getState().refreshAttachment(exp.scope.chatId, exp.scope.branchId);
  }
}
