import { z } from "zod";

/**
 * BR-9 (DATA_BACKUP_RESTORE_PLAN wave 6) — the trace cleanup scope, shared
 * by the two cleanup operations: the dry-run preview
 * (`GET /api/storage/traces/cleanup/preview`, the scope parsed from the
 * query string) and the real run (`POST /api/storage/traces/cleanup`, the
 * scope nested in the JSON body next to the confirmation's token). A
 * discriminated union, strict per the api-contracts norm: "all" is every
 * trace of the install; "olderThan" needs its `olderThanDays` (a whole
 * number of days ≥ 1 — the cutoff is computed server-side from the running
 * clock). RV-14 bounds the range: a day count must keep the cutoff inside
 * the representable instant range (`STORAGE_TRACE_CLEANUP_MAX_DAYS` — 100
 * years of days, far beyond any retention need), so an overflow like one
 * billion days is a validation refusal, never a silent `Invalid Date`.
 *
 * The RESULT of the preview is the freed-space accounting (`traceCount`,
 * `estimatedFreeableBytes`, `deferredChunkBytes` — actual compressed bytes;
 * `deferredChunkBytes` carries the chunk recovery the run must NOT claim
 * while trace-storage v2 is repairing legacy refs) plus the `previewToken`
 * that binds the run's confirmation to exactly the previewed set (RV-14).
 * The run answers the same accounting plus `deletedTraceCount` and the
 * three-way `compaction` status (RV-14: a committed deletion is
 * distinguished from a failed VACUUM). Traces only: no scope here can ever
 * touch a chat or a message.
 */

/** The `olderThanDays` ceiling (100 years of days): the largest day count
 *  whose cutoff instant is always representable — anything beyond is a
 *  validation refusal, not an overflow. */
export const STORAGE_TRACE_CLEANUP_MAX_DAYS = 36_500;

export const storageTraceCleanupScopeSchema = z.discriminatedUnion("scope", [
	z
		.object({
			scope: z.literal("all"),
		})
		.strict(),
	z
		.object({
			scope: z.literal("olderThan"),
			olderThanDays: z.number().int().min(1).max(STORAGE_TRACE_CLEANUP_MAX_DAYS),
		})
		.strict(),
]);

/** Parsed scope: the retention scope the operation addresses, resolved. */
export type StorageTraceCleanupScope = z.infer<typeof storageTraceCleanupScopeSchema>;

/**
 * RV-14 — the real run's body: the scope AND the `previewToken` the preview
 * answered. The server re-resolves the scope, digests the resolved id set,
 * and refuses with the stable reason `preview_stale` unless the digest
 * matches the token — the confirmation deletes exactly the set the user saw
 * (a trace saved between the preview and the confirmation makes the run
 * refuse until the preview is refreshed and reconfirmed).
 */
export const storageTraceCleanupRunSchema = z
	.object({
		scope: storageTraceCleanupScopeSchema,
		previewToken: z.string().min(1),
	})
	.strict();

/** Parsed run request: the confirmed scope plus its preview token. */
export type StorageTraceCleanupRunRequest = z.infer<typeof storageTraceCleanupRunSchema>;
