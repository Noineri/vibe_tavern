/**
 * Shared summary lifecycle settlement used by both the unified notification
 * client (`useChatEvents`) and the manual summary POST action
 * (`generateChatSummaryAction`).
 *
 * Ensures every manual or automatic attempt settles once across whichever
 * arrives first (POST result or SSE event), avoiding duplicate toasts,
 * duplicate archive reloads, or stranded local holds.
 */
import { brandId, type ChatId, type ChatSummarySource } from "@vibe-tavern/domain";
import { toast } from "sonner";
import { chatQuotaModel } from "../hooks/chat-quota-model.js";
import { getT } from "../i18n/locale-helpers.js";
import { publishChatSummaryEvent } from "./chat-summary-events.js";
import { useChatNotifications } from "../stores/chat-notifications-store.js";
import { useChatStore } from "../stores/chat-store.js";
import { useModalStore } from "../stores/modal-store.js";

type OpenReviewChat = (chatId: ChatId) => Promise<void>;

let openReviewChatImpl: OpenReviewChat | null = null;

/** Registered by `chat-actions.ts` to avoid a static circular import. */
export function registerSummaryReviewOpener(opener: OpenReviewChat): void {
  openReviewChatImpl = opener;
}

export function markSummaryStarted(input: {
  chatId: string;
  source?: ChatSummarySource;
  attemptId?: string;
  seq?: number;
}): boolean {
  const applied = useChatNotifications.getState().setGenerating(input.chatId, {
    source: input.source,
    attemptId: input.attemptId,
    seq: input.seq,
  });
  if (!applied) return false;
  publishChatSummaryEvent({
    chatId: input.chatId,
    kind: "summary.started",
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
  });
  return true;
}

export function settleSummaryGenerated(
  input: {
    chatId: string;
    summaryId: string;
    label: string;
    source?: ChatSummarySource;
    attemptId?: string;
    seq?: number;
  },
  translate = getT(),
): boolean {
  const settled = useChatNotifications.getState().setReady(input.chatId, input.summaryId, input.label, {
    source: input.source,
    attemptId: input.attemptId,
    seq: input.seq,
  });
  if (!settled) return false;

  // A landed summary is a prompt input the warm action's authority reads (owner
  // ruling 2026-12-18): refresh the shared chat quota model beside the events that
  // already do, so the warm button shows its rotated action without reopening.
  void chatQuotaModel.invalidate(input.chatId);
  publishChatSummaryEvent({
    chatId: input.chatId,
    kind: "summary.generated",
    summaryId: input.summaryId,
    label: input.label,
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
  });
  if (
    input.source === "manual"
    && useChatStore.getState().activeChatId === input.chatId
    && useModalStore.getState().isContextMemoryOpen
  ) {
    return true;
  }
  toast.success(translate("summary_generated_toast", { label: input.label }), {
    action: {
      label: translate("summary_review"),
      onClick: async () => {
        try {
          if (useChatStore.getState().activeChatId !== input.chatId && openReviewChatImpl) {
            await openReviewChatImpl(brandId<ChatId>(input.chatId));
            useChatStore.getState().setActiveChatId(brandId<ChatId>(input.chatId));
          }
          useModalStore.getState().setContextMemoryOpen(true);
        } catch (error) {
          toast.error(error instanceof Error ? error.message : translate("request_failed"));
        }
      },
    },
  });
  return true;
}

export function settleSummaryFailed(
  input: {
    chatId: string;
    source?: ChatSummarySource;
    attemptId?: string;
    seq?: number;
  },
  translate = getT(),
): boolean {
  const settled = useChatNotifications.getState().settle(input.chatId, {
    source: input.source,
    attemptId: input.attemptId,
    seq: input.seq,
  });
  if (!settled) return false;
  publishChatSummaryEvent({
    chatId: input.chatId,
    kind: "summary.failed",
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
  });
  toast.error(translate("summary_failed_toast"));
  return true;
}

export function settleSummaryCancelled(input: {
  chatId: string;
  attemptId?: string;
  seq?: number;
}): boolean {
  const settled = useChatNotifications.getState().settle(input.chatId, {
    source: "manual",
    attemptId: input.attemptId,
    seq: input.seq,
  });
  if (!settled) return false;
  publishChatSummaryEvent({
    chatId: input.chatId,
    kind: "summary.cancelled",
    source: "manual",
    ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
    ...(input.seq !== undefined ? { seq: input.seq } : {}),
  });
  return true;
}
