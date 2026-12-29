/**
 * Versioned wire contracts for the unified notification SSE channel
 * (`GET /api/events`) and connection-scoped watch replacement
 * (`PUT /api/events/watches`).
 *
 * Shared by backend producers/routes and web consumers (AD-023). Every variant
 * is a strict allowlist of lifecycle metadata — never arbitrary EventBus
 * payloads, message bodies, prompts, or credentials.
 */
import { z } from "zod";
import {
  CHAT_MODE,
  PROVIDER_QUOTA_EVENT_KIND,
  PROVIDER_QUOTA_EVENT_NAME,
  QUOTA_LOW_REMAINING_CROSSING,
  QUOTA_RESET_DETECTION,
} from "@vibe-tavern/domain";
import { modelOracleNoticeSchema } from "./schemas/model-oracle-schema.js";
import { canonicalUtcInstantSchema, providerQuotaWindowKindSchema } from "./schemas/provider-quota-schema.js";
import { chatSummarySourceSchema } from "./schemas/summarize-schema.js";

export const NOTIFICATION_STREAM_VERSION = 1 as const;
export const NOTIFICATION_MAX_WATCHED_CHATS = 512 as const;

const nonEmptyIdSchema = z.string().min(1);
const versionSchema = z.literal(NOTIFICATION_STREAM_VERSION);
const positiveSeqSchema = z.number().int().positive();

export const agentRunStateSchema = z.enum(["started", "finished", "asking", "failed", "stopped"]);

export const agentRunOwnerWireSchema = z.union([
  z.strictObject({
    kind: z.literal("script"),
    scriptId: nonEmptyIdSchema,
  }),
  z.strictObject({
    kind: z.literal("chat"),
    chatId: nonEmptyIdSchema,
    branchId: nonEmptyIdSchema,
    agentKind: nonEmptyIdSchema,
  }),
  z.strictObject({
    kind: z.literal("chat"),
    chatId: nonEmptyIdSchema,
    mode: z.nativeEnum(CHAT_MODE),
  }),
  z.strictObject({
    kind: z.literal("draft"),
    draftSessionId: z.string().nullable(),
  }),
]);

export const notificationReadyEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("ready"),
  connectionId: nonEmptyIdSchema,
});

export const notificationQuotaLowRemainingEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal(PROVIDER_QUOTA_EVENT_NAME.lowRemaining),
  kind: z.literal(PROVIDER_QUOTA_EVENT_KIND.lowRemaining),
  eventId: nonEmptyIdSchema,
  providerProfileId: nonEmptyIdSchema,
  capabilityId: nonEmptyIdSchema,
  windowKind: providerQuotaWindowKindSchema,
  windowLabel: z.string(),
  usedPercent: z.number().min(0).max(100),
  remainingPercent: z.number().min(0).max(100),
  thresholdPercent: z.number().min(0).max(100),
  resetsAt: canonicalUtcInstantSchema.nullable(),
  crossing: z.nativeEnum(QUOTA_LOW_REMAINING_CROSSING),
  observedAt: canonicalUtcInstantSchema,
});

export const notificationQuotaWindowResetEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal(PROVIDER_QUOTA_EVENT_NAME.windowReset),
  kind: z.literal(PROVIDER_QUOTA_EVENT_KIND.windowReset),
  eventId: nonEmptyIdSchema,
  providerProfileId: nonEmptyIdSchema,
  capabilityId: nonEmptyIdSchema,
  windowKind: providerQuotaWindowKindSchema,
  windowLabel: z.string(),
  usedPercent: z.number().min(0).max(100),
  remainingPercent: z.number().min(0).max(100),
  resetsAt: canonicalUtcInstantSchema.nullable(),
  detection: z.nativeEnum(QUOTA_RESET_DETECTION),
  observedAt: canonicalUtcInstantSchema,
});

export const notificationQuotaAccountBalanceUpdatedEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal(PROVIDER_QUOTA_EVENT_NAME.accountBalanceUpdated),
  providerProfileId: nonEmptyIdSchema,
});

export const notificationAgentRunEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("agent.run"),
  threadId: nonEmptyIdSchema,
  owner: agentRunOwnerWireSchema,
  kind: nonEmptyIdSchema,
  title: z.string(),
  state: agentRunStateSchema,
});

export const notificationModelOracleEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("model.oracle"),
  notice: modelOracleNoticeSchema,
});

export const notificationSummaryStartedEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("summary.started"),
  chatId: nonEmptyIdSchema,
  source: chatSummarySourceSchema.optional(),
  attemptId: nonEmptyIdSchema.optional(),
  seq: positiveSeqSchema.optional(),
});

export const notificationSummaryGeneratedEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("summary.generated"),
  chatId: nonEmptyIdSchema,
  summaryId: nonEmptyIdSchema,
  label: z.string(),
  source: chatSummarySourceSchema.optional(),
  attemptId: nonEmptyIdSchema.optional(),
  seq: positiveSeqSchema.optional(),
});

export const notificationSummaryFailedEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("summary.failed"),
  chatId: nonEmptyIdSchema,
  source: chatSummarySourceSchema.optional(),
  attemptId: nonEmptyIdSchema.optional(),
  seq: positiveSeqSchema.optional(),
});

export const notificationSummaryCancelledEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("summary.cancelled"),
  chatId: nonEmptyIdSchema,
  source: z.literal("manual"),
  attemptId: nonEmptyIdSchema.optional(),
  seq: positiveSeqSchema.optional(),
});

export const notificationQueueUpdatedEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("queue.updated"),
  chatId: nonEmptyIdSchema,
});

export const notificationOpenRouterQuotaUpdatedEventSchema = z.strictObject({
  v: versionSchema,
  type: z.literal("openrouter.quota.updated"),
  chatId: nonEmptyIdSchema,
  providerProfileId: nonEmptyIdSchema.optional(),
  branchId: nonEmptyIdSchema.nullable().optional(),
  purpose: nonEmptyIdSchema.optional(),
});

export const notificationStreamEventSchema = z.discriminatedUnion("type", [
  notificationReadyEventSchema,
  notificationQuotaLowRemainingEventSchema,
  notificationQuotaWindowResetEventSchema,
  notificationQuotaAccountBalanceUpdatedEventSchema,
  notificationAgentRunEventSchema,
  notificationModelOracleEventSchema,
  notificationSummaryStartedEventSchema,
  notificationSummaryGeneratedEventSchema,
  notificationSummaryFailedEventSchema,
  notificationSummaryCancelledEventSchema,
  notificationQueueUpdatedEventSchema,
  notificationOpenRouterQuotaUpdatedEventSchema,
]);

export type NotificationStreamEvent = z.infer<typeof notificationStreamEventSchema>;
export type NotificationStreamEventType = NotificationStreamEvent["type"];

export const activeSummaryAttemptSchema = z.strictObject({
  chatId: nonEmptyIdSchema,
  attemptId: nonEmptyIdSchema,
  source: chatSummarySourceSchema,
  startedAt: z.number().int().nonnegative(),
  from: z.number().int().min(1),
  to: z.number().int().min(1),
  label: z.string(),
});

export const activeSummarySnapshotSchema = z.strictObject({
  watermark: z.number().int().nonnegative(),
  active: z.array(activeSummaryAttemptSchema),
});

export const notificationWatchRequestSchema = z.strictObject({
  v: versionSchema,
  connectionId: nonEmptyIdSchema,
  revision: z.number().int().positive(),
  chatIds: z.array(nonEmptyIdSchema).max(NOTIFICATION_MAX_WATCHED_CHATS).refine(
    (ids) => new Set(ids).size === ids.length,
    { message: "chatIds must be deduplicated" },
  ),
});

export const notificationWatchResponseSchema = z.strictObject({
  v: versionSchema,
  connectionId: nonEmptyIdSchema,
  revision: z.number().int().positive(),
  chatIds: z.array(nonEmptyIdSchema),
  summaries: activeSummarySnapshotSchema,
});

export type ActiveSummaryAttemptDto = z.infer<typeof activeSummaryAttemptSchema>;
export type ActiveSummarySnapshotDto = z.infer<typeof activeSummarySnapshotSchema>;
export type NotificationWatchRequest = z.infer<typeof notificationWatchRequestSchema>;
export type NotificationWatchResponse = z.infer<typeof notificationWatchResponseSchema>;
