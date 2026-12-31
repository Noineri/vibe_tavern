import { z } from "zod";

const sidebarPreviewIdSchema = z.string().min(1).max(256).refine((value) => value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value));

export const sidebarChatPreviewRequestSchema = z.object({
  chatIds: z.array(sidebarPreviewIdSchema).min(1).max(64).refine((ids) => new Set(ids).size === ids.length),
  characterId: sidebarPreviewIdSchema.optional(),
}).strict();

export const sidebarChatPreviewSchema = z.object({
  chatId: sidebarPreviewIdSchema,
  branchId: sidebarPreviewIdSchema,
  messageId: sidebarPreviewIdSchema,
  text: z.string(),
}).strict();

export const sidebarChatPreviewResponseSchema = z.object({
  previews: z.array(sidebarChatPreviewSchema).max(64),
}).strict();

export type SidebarChatPreviewRequest = z.infer<typeof sidebarChatPreviewRequestSchema>;
export type SidebarChatPreviewResponse = z.infer<typeof sidebarChatPreviewResponseSchema>;
