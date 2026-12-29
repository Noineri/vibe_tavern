/**
 * Pure allowlist adapters projecting internal producer events onto the
 * versioned `NotificationStreamEvent` wire union (AD-023).
 *
 * Every event passes through its strict Zod schema before leaving the server,
 * guaranteeing that arbitrary bus payloads, message bodies, prompts, or
 * credentials never reach the unified SSE stream.
 */
import {
  NOTIFICATION_STREAM_VERSION,
  notificationAgentRunEventSchema,
  notificationModelOracleEventSchema,
  notificationOpenRouterQuotaUpdatedEventSchema,
  notificationQueueUpdatedEventSchema,
  notificationQuotaAccountBalanceUpdatedEventSchema,
  notificationQuotaLowRemainingEventSchema,
  notificationQuotaWindowResetEventSchema,
  notificationSummaryCancelledEventSchema,
  notificationSummaryFailedEventSchema,
  notificationSummaryGeneratedEventSchema,
  notificationSummaryStartedEventSchema,
  type ModelOracleNotice,
  type NotificationStreamEvent,
} from "@vibe-tavern/api-contracts";
import {
  PROVIDER_QUOTA_EVENT_NAME,
  type AgentRunNotification,
  type ChatNotification,
  type ProviderQuotaLowRemainingEvent,
  type ProviderQuotaWindowResetEvent,
} from "@vibe-tavern/domain";

export interface AdaptedNotification {
  readonly event: NotificationStreamEvent;
  /** Non-empty only for chat-scoped events that must obey the connection watch set. */
  readonly chatId?: string;
  /** Present only for repeat invalidations that may safely coalesce in place. */
  readonly coalesceKey?: string;
}

function accept<T extends NotificationStreamEvent>(
  parsed: { success: true; data: T } | { success: false },
  extra: Pick<AdaptedNotification, "chatId" | "coalesceKey"> = {},
): AdaptedNotification | null {
  if (!parsed.success) return null;
  return { event: parsed.data, ...extra };
}

export function adaptQuotaLowRemaining(event: ProviderQuotaLowRemainingEvent): AdaptedNotification | null {
  return accept(notificationQuotaLowRemainingEventSchema.safeParse({
    v: NOTIFICATION_STREAM_VERSION,
    type: PROVIDER_QUOTA_EVENT_NAME.lowRemaining,
    kind: event.kind,
    eventId: event.eventId,
    providerProfileId: event.providerProfileId,
    capabilityId: event.capabilityId,
    windowKind: event.windowKind,
    windowLabel: event.windowLabel,
    usedPercent: event.usedPercent,
    remainingPercent: event.remainingPercent,
    thresholdPercent: event.thresholdPercent,
    resetsAt: event.resetsAt,
    crossing: event.crossing,
    observedAt: event.observedAt,
  }));
}

export function adaptQuotaWindowReset(event: ProviderQuotaWindowResetEvent): AdaptedNotification | null {
  return accept(notificationQuotaWindowResetEventSchema.safeParse({
    v: NOTIFICATION_STREAM_VERSION,
    type: PROVIDER_QUOTA_EVENT_NAME.windowReset,
    kind: event.kind,
    eventId: event.eventId,
    providerProfileId: event.providerProfileId,
    capabilityId: event.capabilityId,
    windowKind: event.windowKind,
    windowLabel: event.windowLabel,
    usedPercent: event.usedPercent,
    remainingPercent: event.remainingPercent,
    resetsAt: event.resetsAt,
    detection: event.detection,
    observedAt: event.observedAt,
  }));
}

export function adaptQuotaBalanceUpdated(event: { readonly providerProfileId: string }): AdaptedNotification | null {
  return accept(
    notificationQuotaAccountBalanceUpdatedEventSchema.safeParse({
      v: NOTIFICATION_STREAM_VERSION,
      type: PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated,
      providerProfileId: event.providerProfileId,
    }),
    { coalesceKey: `${PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated}:${event.providerProfileId}` },
  );
}

export function adaptAgentRun(event: AgentRunNotification): AdaptedNotification | null {
  return accept(notificationAgentRunEventSchema.safeParse({
    v: NOTIFICATION_STREAM_VERSION,
    type: "agent.run",
    threadId: event.threadId,
    owner: event.owner,
    kind: event.kind,
    title: event.title,
    state: event.state,
  }));
}

export function adaptModelOracleNotice(notice: ModelOracleNotice): AdaptedNotification | null {
  const coalesceKey = notice.kind === "status" ? "model.oracle:status" : undefined;
  return accept(
    notificationModelOracleEventSchema.safeParse({
      v: NOTIFICATION_STREAM_VERSION,
      type: "model.oracle",
      notice,
    }),
    coalesceKey ? { coalesceKey } : {},
  );
}

export function adaptChatNotification(notification: ChatNotification): AdaptedNotification | null {
  switch (notification.kind) {
    case "summary.started":
      return accept(
        notificationSummaryStartedEventSchema.safeParse({
          v: NOTIFICATION_STREAM_VERSION,
          type: "summary.started",
          chatId: notification.chatId,
          ...(notification.source !== undefined ? { source: notification.source } : {}),
          ...(notification.attemptId !== undefined ? { attemptId: notification.attemptId } : {}),
          ...(notification.seq !== undefined ? { seq: notification.seq } : {}),
        }),
        { chatId: notification.chatId },
      );
    case "summary.generated":
      return accept(
        notificationSummaryGeneratedEventSchema.safeParse({
          v: NOTIFICATION_STREAM_VERSION,
          type: "summary.generated",
          chatId: notification.chatId,
          summaryId: notification.summaryId,
          label: notification.label,
          ...(notification.source !== undefined ? { source: notification.source } : {}),
          ...(notification.attemptId !== undefined ? { attemptId: notification.attemptId } : {}),
          ...(notification.seq !== undefined ? { seq: notification.seq } : {}),
        }),
        { chatId: notification.chatId },
      );
    case "summary.failed":
      return accept(
        notificationSummaryFailedEventSchema.safeParse({
          v: NOTIFICATION_STREAM_VERSION,
          type: "summary.failed",
          chatId: notification.chatId,
          ...(notification.source !== undefined ? { source: notification.source } : {}),
          ...(notification.attemptId !== undefined ? { attemptId: notification.attemptId } : {}),
          ...(notification.seq !== undefined ? { seq: notification.seq } : {}),
        }),
        { chatId: notification.chatId },
      );
    case "summary.cancelled":
      return accept(
        notificationSummaryCancelledEventSchema.safeParse({
          v: NOTIFICATION_STREAM_VERSION,
          type: "summary.cancelled",
          chatId: notification.chatId,
          source: "manual",
          ...(notification.attemptId !== undefined ? { attemptId: notification.attemptId } : {}),
          ...(notification.seq !== undefined ? { seq: notification.seq } : {}),
        }),
        { chatId: notification.chatId },
      );
    case "queue.updated":
      return accept(
        notificationQueueUpdatedEventSchema.safeParse({
          v: NOTIFICATION_STREAM_VERSION,
          type: "queue.updated",
          chatId: notification.chatId,
        }),
        { chatId: notification.chatId, coalesceKey: `queue.updated:${notification.chatId}` },
      );
    case "openrouter.quota.updated":
      return accept(
        notificationOpenRouterQuotaUpdatedEventSchema.safeParse({
          v: NOTIFICATION_STREAM_VERSION,
          type: "openrouter.quota.updated",
          chatId: notification.chatId,
          ...(notification.providerProfileId !== undefined ? { providerProfileId: notification.providerProfileId } : {}),
          ...(notification.branchId !== undefined ? { branchId: notification.branchId } : {}),
          ...(notification.purpose !== undefined ? { purpose: notification.purpose } : {}),
        }),
        {
          chatId: notification.chatId,
          coalesceKey: `openrouter.quota.updated:${notification.chatId}:${notification.providerProfileId ?? ""}:${notification.branchId ?? ""}:${notification.purpose ?? ""}`,
        },
      );
  }
}
