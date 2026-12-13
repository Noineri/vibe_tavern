import type { StorageTraceCleanupRunRequest, StorageTraceCleanupScope } from "@vibe-tavern/api-contracts";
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
 * query string and the run body's nested scope), and the run request adds
 * the preview's `previewToken` (RV-14): the run re-resolves the scope and
 * refuses with the stable reason `preview_stale` unless its digest matches,
 * so the confirmation deletes exactly the set the user saw. The run follows
 * the documented order (verify the confirmation → capture ids → measure →
 * delete rows → reclaimChunksForTraces → the explicit user-requested
 * VACUUM, reported as the three-way `compaction` status — RV-14's
 * committed-deletion/failed-compaction distinction); the preview claims no
 * immediate chunk recovery while trace-storage v2 is repairing legacy refs
 * (`deferredChunkBytes` carries those instead).
 */
export type { StorageUsageReport, TraceCleanupPreview, TraceCleanupResult };
export type TraceCleanupScopeRequest = StorageTraceCleanupScope;
export type TraceCleanupRunRequest = StorageTraceCleanupRunRequest;

export interface StorageRuntimeApi {
	/** The install's storage: the database's page bytes grouped
	 *  chats/traces/other through `dbstat`, the data dir's folders recursively
	 *  sized (`backups/` like every other folder), and the re-downloadable
	 *  model caches listed separately with the exclusion list's reasons.
	 *  ONE folder that cannot be read answers a PARTIAL report naming it in
	 *  `unreadableFolders`, with the database section intact (OF-3); only a
	 *  database that cannot be measured refuses the whole report — by name,
	 *  the `Storage` kind with the stable reason `storage_failure`. */
	readStorageUsage: () => Promise<StorageUsageReport>;
	/**
	 * The dry run: resolve the retention scope ("all" / "olderThan" with
	 * `olderThanDays`), measure the compressed bytes it would free, change
	 * nothing; answer the `previewToken` that binds the run's confirmation to
	 * exactly this set. While trace-storage v2 is repairing legacy refs the
	 * chunk recovery is reported as `deferredChunkBytes` instead of
	 * freeable-now bytes.
	 */
	previewTraceCleanup: (input: TraceCleanupScopeRequest) => Promise<TraceCleanupPreview>;
	/**
	 * The real run, on the user's explicit request: verify the
	 * `previewToken` against the scope's current resolution (a mismatch is
	 * the named `preview_stale` refusal — nothing deleted), then capture the
	 * scope's trace ids, delete those rows only, reclaim their solely-owned
	 * chunks, then run the explicit VACUUM (with a truncating checkpoint),
	 * whose outcome the three-way `compaction` status reports truthfully.
	 * The freed number is what the run actually released (OF-2): a
	 * reclamation that lost a part is not counted as freed — the answer
	 * marks it with `chunkReclaimFailed` and the boot sweep reclaims the
	 * remainder. Chats and messages are never touched. An empty scope runs
	 * nothing and answers zeros with `compaction: skipped`.
	 */
	runTraceCleanup: (input: TraceCleanupRunRequest) => Promise<TraceCleanupResult>;
}
