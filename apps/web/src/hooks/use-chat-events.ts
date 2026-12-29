import { useEffect, useRef } from "react";
import { useT } from "../i18n/context.js";
import { useChatNotifications } from "../stores/index.js";
import { useGenerationQueueStore } from "../stores/generation-queue-store.js";
import { refreshGenerationQueue } from "../lib/chat-generation-queue-client.js";
import { publishChatSummaryEvent } from "../lib/chat-summary-events.js";
import {
  markSummaryStarted,
  settleSummaryCancelled,
  settleSummaryFailed,
  settleSummaryGenerated,
} from "../lib/chat-summary-settlement.js";
import {
  notificationStreamClient,
  type NotificationChatEvent,
} from "../lib/notification-stream-client.js";
import { chatQuotaModel } from "./chat-quota-model.js";

// ────────────────────────────────────────────────────────────────────────────
// useChatEvents — chat watch adapter on the unified notification channel
// ────────────────────────────────────────────────────────────────────────────
// Registers the union of watched chat IDs (active chat + chats with pending or
// running queue jobs, active summaries, or pre-flight manual holds) with the
// single `notificationStreamClient`. Never opens a per-chat EventSource.
//
// Watch acknowledgements return an atomic active-summary snapshot paired with
// a monotonic watermark. Buffered summary transitions with `seq > watermark`
// are preserved and replayed; vanished attempts trigger a quiet archive refresh
// (`summary.gap`) without fabricating a completion toast.
// ────────────────────────────────────────────────────────────────────────────

function applyChatEvent(
  event: NotificationChatEvent,
  translate: ReturnType<typeof useT>["t"],
): void {
  switch (event.type) {
    case "summary.started":
      markSummaryStarted({
        chatId: event.chatId,
        source: event.source,
        attemptId: event.attemptId,
        seq: event.seq,
      });
      return;
    case "summary.generated":
      settleSummaryGenerated(
        {
          chatId: event.chatId,
          summaryId: event.summaryId,
          label: event.label,
          source: event.source,
          attemptId: event.attemptId,
          seq: event.seq,
        },
        translate,
      );
      return;
    case "summary.failed":
      settleSummaryFailed(
        {
          chatId: event.chatId,
          source: event.source,
          attemptId: event.attemptId,
          seq: event.seq,
        },
        translate,
      );
      return;
    case "summary.cancelled":
      settleSummaryCancelled({
        chatId: event.chatId,
        attemptId: event.attemptId,
        seq: event.seq,
      });
      return;
    case "queue.updated":
      void refreshGenerationQueue(event.chatId).catch((error: unknown) =>
        console.warn("[chat-queue] refresh failed", error),
      );
      return;
    case "openrouter.quota.updated":
      void chatQuotaModel.invalidate(event.chatId);
      return;
  }
}

export function useChatEvents(activeChatId: string | null): void {
  const { t } = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const watchOwnerRef = useRef<symbol | null>(null);
  if (watchOwnerRef.current === null) watchOwnerRef.current = Symbol("useChatEvents");
  const watchedRef = useRef<Set<string>>(new Set());
  const ackedChatsRef = useRef<Set<string>>(new Set());

  const byChat = useChatNotifications((state) => state.byChat);
  const holdsByChat = useChatNotifications((state) => state.holdsByChat);
  const jobsByChat = useGenerationQueueStore((state) => state.jobsByChat);

  useEffect(() => {
    const owner = watchOwnerRef.current!;
    const refreshChat = (chatId: string) => {
      void refreshGenerationQueue(chatId).catch((error: unknown) =>
        console.warn("[chat-queue] refresh failed", error),
      );
      void chatQuotaModel.invalidate(chatId);
    };

    const unsubscribe = notificationStreamClient.subscribe({
      onReady: () => {
        ackedChatsRef.current = new Set();
      },
      onChatEvent: (event) => {
        if (!watchedRef.current.has(event.chatId)) return;
        applyChatEvent(event, tRef.current);
      },
      onWatchAcknowledged: ({ response, bufferedSummaryEvents, afterReconnect }) => {
        const { chatIds, summaries } = response;
        const preserveAttemptIds = new Set<string>();
        for (const buffered of bufferedSummaryEvents) {
          if (
            buffered.type === "summary.started"
            && buffered.attemptId
            && (buffered.seq === undefined || buffered.seq > summaries.watermark)
          ) {
            preserveAttemptIds.add(buffered.attemptId);
          }
        }
        useChatNotifications.getState().reconcileSnapshot(
          chatIds,
          summaries,
          preserveAttemptIds,
        );
        // A panel can recover a run independently before this watch is installed.
        // Its start and terminal may both be absent from the notification store,
        // so every acknowledgement is also a quiet truth-refresh opportunity.
        // Publish before replay so a newer buffered transition wins over the reads.
        for (const chatId of chatIds) {
          publishChatSummaryEvent({ chatId, kind: "summary.gap" });
        }
        for (const buffered of bufferedSummaryEvents) {
          if (buffered.seq !== undefined && buffered.seq <= summaries.watermark) continue;
          if (!chatIds.includes(buffered.chatId)) continue;
          applyChatEvent(buffered, tRef.current);
        }
        const previous = ackedChatsRef.current;
        const nextAcked = new Set(chatIds);
        ackedChatsRef.current = nextAcked;
        for (const chatId of chatIds) {
          if (afterReconnect || !previous.has(chatId)) refreshChat(chatId);
        }
      },
    });

    return () => {
      unsubscribe();
      notificationStreamClient.clearChatWatches(owner);
      ackedChatsRef.current = new Set();
    };
  }, []);

  useEffect(() => {
    const owner = watchOwnerRef.current!;
    const watched = new Set<string>();
    if (activeChatId) watched.add(activeChatId);
    for (const [chatId, jobs] of Object.entries(jobsByChat)) {
      if (jobs.some((job) => job.status === "running" || job.status === "pending")) watched.add(chatId);
    }
    for (const [chatId, state] of Object.entries(byChat)) {
      if (state.pending > 0) watched.add(chatId);
    }
    for (const [chatId, holds] of Object.entries(holdsByChat)) {
      if (holds > 0) watched.add(chatId);
    }
    watchedRef.current = watched;
    notificationStreamClient.setChatWatches(owner, [...watched]);
  }, [activeChatId, byChat, holdsByChat, jobsByChat]);
}
