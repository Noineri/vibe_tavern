import { z } from "zod";

/**
 * BR-3 (DATA_BACKUP_RESTORE_PLAN) — the create-backup request body.
 *
 * The two checkboxes, both DEFAULTING TO FALSE — the owner's decision: a
 * backup never carries API keys or prompt traces unless explicitly asked.
 * With the keys option on, the produced archive holds secrets; the UI owns
 * the warning copy, the wire only carries the choice.
 */
export const backupCreateRequestSchema = z.object({
  secretsIncluded: z.boolean().default(false),
  tracesIncluded: z.boolean().default(false),
});

/** Parsed body: both booleans resolved (the defaults are applied here, so the
 * adapter and the service always receive explicit booleans). */
export type BackupCreateRequest = z.infer<typeof backupCreateRequestSchema>;
