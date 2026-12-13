import type { StoreContainer } from "@vibe-tavern/db";
import type { StorageTraceCleanupRunRequest, StorageTraceCleanupScope } from "@vibe-tavern/api-contracts";
import type { StorageRuntimeApi, StorageUsageReport, TraceCleanupPreview, TraceCleanupResult } from "../contract/storage-api.js";
import { computeStorageUsage, type StorageUsageFs } from "../../domain/storage/storage-usage.js";
import { previewTraceCleanup, runTraceCleanup } from "../../domain/storage/trace-cleanup.js";
import { resolveRuntimeStorePaths } from "../../runtime/session/session-runtime-store.js";

/**
 * The storage slice (BR-9): hands the usage and trace-cleanup domain
 * modules their runtime inputs and returns their reports. Same delegation
 * boundary as the backup adapter — no business logic here.
 *
 * The DB path comes from `resolveRuntimeStorePaths` — the ONE seam the
 * runtime itself opened the store through, honouring `VIBE_TAVERN_DB_PATH` —
 * so the usage report stats (and skips) the SAME database file the server
 * runs on, and the trace cleanup's VACUUM compacts that same connection
 * through the stores seam. The adapter raises no errors of its own: the
 * domain modules' failures propagate to the shared error mapping unchanged
 * (a database that cannot be measured is the domain's named Storage
 * refusal, OF-3). `usageFs` is the usage walk's probe seam, production
 * always omits it — the domain module defaults to node:fs/promises.
 */
export class StorageAdapter implements StorageRuntimeApi {
  constructor(
    private readonly deps: { stores: StoreContainer; dataDir: string; usageFs?: StorageUsageFs },
  ) {}

  readStorageUsage = async (): Promise<StorageUsageReport> => {
    const { dbPath } = resolveRuntimeStorePaths(this.deps.dataDir);
    return await computeStorageUsage({ db: this.deps.stores.db, dbPath, dataDir: this.deps.dataDir, ...this.deps.usageFs });
  };

  previewTraceCleanup = async (input: StorageTraceCleanupScope): Promise<TraceCleanupPreview> => {
    return await previewTraceCleanup(this.deps, input);
  };

  runTraceCleanup = async (input: StorageTraceCleanupRunRequest): Promise<TraceCleanupResult> => {
    return await runTraceCleanup(this.deps, input);
  };
}
