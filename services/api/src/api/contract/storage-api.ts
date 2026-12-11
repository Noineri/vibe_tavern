import type { StorageTraceCleanupScope } from "@vibe-tavern/api-contracts";
import type { StorageUsageReport } from "../../domain/storage/storage-usage.js";
import type { TraceCleanupPreview, TraceCleanupResult } from "../../domain/storage/trace-cleanup.js";

/**
 * The storage slice of the runtime API (DATA_BACKUP_RESTORE_PLAN wave 6,
 * BR-9): the usage report the Data section's bars render, and the trace
 * cleanup pair — a dry-run preview of the space to be freed, then the real,
 * explicitly user-requested delete. Trace cleanup only: no operation in
 * this slice can ever delete a chat or a message.
 *
 * Result types are the domain modules' own exports re-exported under their
 * canonical names — one source per shape. The scope request aliases the
 * api-contracts schema type (the SAME parsed shape drives the preview's
 * query string and the run's JSON body). The run follows the documented
 * order (capture ids → measure → delete rows → reclaimChunksForTraces →
 * the explicit user-requested VACUUM); the preview claims no immediate
 * chunk recovery while trace-storage v2 is repairing legacy refs
 * (`deferredChunkBytes` carries those instead).
 */
export type { StorageUsageReport, TraceCleanupPreview, TraceCleanupResult };
export type TraceCleanupScopeRequest = StorageTraceCleanupScope;

export interface StorageRuntimeApi {
  /** The install's storage: the database's page bytes grouped
   *  chats/traces/other through `dbstat`, the data dir's folders recursively
   *  sized (`backups/` like every other folder), and the re-downloadable
   *  model caches listed separately with the exclusion list's reasons. */
  readStorageUsage: () => Promise<StorageUsageReport>;
  /**
   * The dry run: resolve the retention scope ("all" / "olderThan" with
   * `olderThanDays`), measure the compressed bytes it would free, change
   * nothing. While trace-storage v2 is repairing legacy refs the chunk
   * recovery is reported as `deferredChunkBytes` instead of freeable-now
   * bytes.
   */
  previewTraceCleanup: (input: TraceCleanupScopeRequest) => Promise<TraceCleanupPreview>;
  /**
   * The real run, on the user's explicit request: capture the scope's trace
   * ids, delete those rows only, reclaim their solely-owned chunks, then run
   * the explicit VACUUM (with a truncating checkpoint). Chats and messages
   * are never touched. An empty scope runs nothing and answers zeros with
   * `vacuumed: false`.
   */
  runTraceCleanup: (input: TraceCleanupScopeRequest) => Promise<TraceCleanupResult>;
}
