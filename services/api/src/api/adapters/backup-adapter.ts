import type { StoreContainer } from "@vibe-tavern/db";
import type { BackupCreateRequest } from "@vibe-tavern/api-contracts";
import type { BackupDownload, BackupRuntimeApi } from "../contract/backup-api.js";
import { createVtBackup } from "../../domain/backup/backup-service.js";
import { resolveRuntimeStorePaths } from "../../runtime/session/session-runtime-store.js";
import { getCurrentVersion } from "../../server/updater.js";

/**
 * The create-backup slice (BR-3): hands the domain service its runtime
 * inputs and returns what the route streams. Same delegation boundary as the
 * diagnostics adapter — no business logic here.
 *
 * The DB file path comes from `resolveRuntimeStorePaths` — the ONE seam the
 * runtime itself opened the store through (`createRuntimeStore` calls it with
 * the same data dir), honouring `VIBE_TAVERN_DB_PATH`. It is never recomputed
 * as `join(dataDir, "vibe-tavern.db")` here. The VT version comes from the
 * updater seam. The adapter raises no errors of its own: a failing backup
 * (missing DB, unwritable temp path, a data-dir file that vanishes
 * mid-archive) propagates from the service to the shared error mapping
 * unchanged.
 */
export class BackupAdapter implements BackupRuntimeApi {
  constructor(
    private readonly deps: { stores: StoreContainer; dataDir: string },
  ) {}

  createBackup = async (input: BackupCreateRequest): Promise<BackupDownload> => {
    const { dbPath } = resolveRuntimeStorePaths(this.deps.dataDir);
    return await createVtBackup({
      dataDir: this.deps.dataDir,
      dbPath,
      vtVersion: getCurrentVersion(),
      secretsIncluded: input.secretsIncluded,
      tracesIncluded: input.tracesIncluded,
    });
  };
}
