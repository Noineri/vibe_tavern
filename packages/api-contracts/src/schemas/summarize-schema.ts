import { z } from "zod";

export const chatSummarySourceSchema = z.enum(["manual", "auto"]);

/** BR-1d: GET /chats/:chatId/summaries/generate; null means no active manual run. */
export const manualSummaryRunStateSchema = z.object({
  from: z.number().int().min(1),
  to: z.number().int().min(1),
  label: z.string(),
  startedAt: z.number().int().nonnegative(),
  attemptId: z.string().min(1).optional(),
}).nullable();
export type ManualSummaryRunState = z.infer<typeof manualSummaryRunStateSchema>;

/** Stop signals the server-owned job; its cancellation event follows settlement. */
export const manualSummaryStopResponseSchema = z.object({ stopped: z.boolean() });
export type ManualSummaryStopResponse = z.infer<typeof manualSummaryStopResponseSchema>;

const priorSummaryCountSchema = z.number().int().min(0).max(100);

export const autoSummaryConfigSchema = z.object({
  enabled: z.boolean().default(false),
  everyN: z.number().int().min(1).max(500).default(20),
  useChatModel: z.boolean().default(true),
  excludeSummarized: z.boolean().default(true),
  // SUMMARY_PRIOR_CONTEXT_PLAN (SPC-3): feed preceding chat-summaries
  // (summarizedFrom < from) into the summary prompt as read-only continuity.
  // Default ON — ranged/auto summaries are continuity-aware out of the box.
  includePriorSummaries: z.boolean().default(true),
  // How many of the most-recent preceding summaries to include (0 = none,
  // equivalent to includePriorSummaries=false). User-facing count — not a
  // token fraction — so continuity depth is direct and predictable.
  maxPriorSummaries: priorSummaryCountSchema.default(10),
  providerProfileId: z.string().trim().optional(),
  model: z.string().trim().optional(),
});

export const createChatSummarySchema = z.object({
  label: z.string().trim().optional().default(""),
  content: z.string().optional().default(""),
  summarizedFrom: z.number().int().min(1),
  summarizedTo: z.number().int().min(0),
  includeInContext: z.boolean().optional().default(true),
  excludeSummarized: z.boolean().optional().default(true),
  source: chatSummarySourceSchema.optional().default("manual"),
  sortOrder: z.number().int().optional(),
});

export const updateChatSummarySchema = z.object({
  label: z.string().trim().optional(),
  content: z.string().optional(),
  summarizedFrom: z.number().int().min(1).optional(),
  summarizedTo: z.number().int().min(0).optional(),
  includeInContext: z.boolean().optional(),
  excludeSummarized: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

const summaryInputBudgetSchema = z.number().int().min(1);
const rangedSummarySourceSchema = z.object({
  providerProfileId: z.string().min(1),
  model: z.string().trim().optional(),
  summarizedFrom: z.number().int().min(1),
  summarizedTo: z.number().int().min(1),
  includePriorSummaries: z.boolean().default(true),
  maxPriorSummaries: priorSummaryCountSchema.optional(),
});

export const generateChatSummarySchema = rangedSummarySourceSchema.extend({
  targetSummaryId: z.string().trim().optional(),
  label: z.string().trim().optional(),
  includeInContext: z.boolean().optional().default(true),
  excludeSummarized: z.boolean().optional().default(true),
  // SUM-2: per-call sampler overrides for ranged-summary generation. Absent =
  // inherit from the provider profile, so summaries match RP temperature by
  // default but can be cooled down (thinking models at high temperature drift
  // on long structured summary prompts). temperature/maxOutputTokens reach the
  // executor as overrides; contextBudget caps how much chat history the
  // assembler admits (replaces effectiveProfile.contextBudget when set).
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().min(1).optional(),
  contextBudget: summaryInputBudgetSchema.optional(),
});

/** Read-only preflight measures the same source, before history compaction. */
export const estimateChatSummaryBudgetSchema = rangedSummarySourceSchema.extend({
  branchId: z.string().min(1),
  contextBudget: summaryInputBudgetSchema,
});
export type EstimateChatSummaryBudgetInput = z.input<typeof estimateChatSummaryBudgetSchema>;

export const chatSummaryBudgetSchema = z.object({
  branchId: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  contextBudget: summaryInputBudgetSchema,
});
export type ChatSummaryBudget = z.infer<typeof chatSummaryBudgetSchema>;

export const updateMemorySettingsSchema = z.object({
  messageHistoryLimit: z.number().int().min(0).optional(),
  autoSummaryConfig: autoSummaryConfigSchema.partial().optional(),
});

// Legacy endpoint schemas retained for backward compatibility during the Memory 1.0 migration.
export const summarizeChatSchema = z.object({
  providerProfileId: z.string().min(1),
  model: z.string().trim().optional(),
  maxMessages: z.number().int().min(1),
});

export const saveChatSummarySchema = z.object({
  summary: z.string(),
});

// SUM-3b: manual reorder of the chat's summary list (the store already owns
// the transactional rewrite; ordering is asc(sortOrder), …).
export const reorderChatSummariesSchema = z.object({
  orderedIds: z.array(z.string().trim().min(1)).min(1),
}).refine(({ orderedIds }) => new Set(orderedIds).size === orderedIds.length, {
  message: "Summary ids must be unique.",
  path: ["orderedIds"],
});
