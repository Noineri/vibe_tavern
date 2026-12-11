import { z } from "zod";

/**
 * BR-9 (DATA_BACKUP_RESTORE_PLAN wave 6) — the trace cleanup scope, shared
 * by the two cleanup operations: the dry-run preview
 * (`GET /api/storage/traces/cleanup/preview`, the scope parsed from the
 * query string) and the real run (`POST /api/storage/traces/cleanup`, the
 * scope in the JSON body). A discriminated union, strict per the
 * api-contracts norm: "all" is every trace of the install; "olderThan"
 * needs its `olderThanDays` (a whole number of days ≥ 1 — the cutoff is
 * computed server-side from the running clock; there is deliberately no
 * upper bound, any day count is a legal instant).
 *
 * The RESULT of the preview is the freed-space accounting (`traceCount`,
 * `estimatedFreeableBytes`, `deferredChunkBytes` — actual compressed bytes;
 * `deferredChunkBytes` carries the chunk recovery the run must NOT claim
 * while trace-storage v2 is repairing legacy refs); the run answers the
 * same accounting plus `deletedTraceCount` and `vacuumed`. Traces only:
 * no scope here can ever touch a chat or a message.
 */
export const storageTraceCleanupScopeSchema = z.discriminatedUnion("scope", [
	z
		.object({
			scope: z.literal("all"),
		})
		.strict(),
	z
		.object({
			scope: z.literal("olderThan"),
			olderThanDays: z.number().int().min(1),
		})
		.strict(),
]);

/** Parsed scope: the retention scope the operation addresses, resolved. */
export type StorageTraceCleanupScope = z.infer<typeof storageTraceCleanupScopeSchema>;
