import type { StoreContainer } from "@vibe-tavern/db";
import type { BackupCreateRequest } from "@vibe-tavern/api-contracts";
import type {
  BackupDownload,
  BackupRuntimeApi,
  BackupUploadChunkInput,
  BackupUploadCompleteInput,
  BackupUploadCompleted,
  BackupUploadProgress,
  BackupUploadStarted,
} from "../contract/backup-api.js";
import { createVtBackup } from "../../domain/backup/backup-service.js";
import {
  appendStagedUploadChunk,
  completeStagedUpload,
  startStagedUpload,
} from "../../domain/backup/upload-staging.js";
import { resolveRuntimeStorePaths } from "../../runtime/session/session-runtime-store.js";
import { getCurrentVersion } from "../../server/updater.js";

/**
 * The backup slice (BR-3 create + BR-4 chunked upload staging): hands the
 * domain modules their runtime inputs and returns what the routes stream or
 * store. Same delegation boundary as the diagnostics adapter — no business
 * logic here.
 *
 * The DB file path comes from `resolveRuntimeStorePaths` — the ONE seam the
 * runtime itself opened the store through (`createRuntimeStore` calls it with
 * the same data dir), honouring `VIBE_TAVERN_DB_PATH`. It is never recomputed
 * as `join(dataDir, "vibe-tavern.db")` here. The VT version comes from the
 * updater seam. The upload methods hand the staging module the data dir —
 * the only runtime input it takes; the upload id and the staged layout are
 * the module's own. The adapter raises no errors of its own: the staging
 * module throws the shared `DomainError`s with their stable reasons
 * (`offset_mismatch`, `checksum_mismatch`, …) and they propagate to the
 * shared error mapping unchanged.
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

    startBackupUpload = async (): Promise<BackupUploadStarted> => {
        return await startStagedUpload(this.deps.dataDir);
    };

    appendBackupUploadChunk = async (input: BackupUploadChunkInput): Promise<BackupUploadProgress> => {
        // The `index` is client progress metadata (BR-4 stage A's named
        // decision): the staged position is keyed on the declared offset
        // alone, which is what makes a stale index harmless and a stale
        // offset the client's resume point.
        return await appendStagedUploadChunk(this.deps.dataDir, input.uploadId, input.offset, input.data);
    };

    completeBackupUpload = async (input: BackupUploadCompleteInput): Promise<BackupUploadCompleted> => {
        return await completeStagedUpload(this.deps.dataDir, input.uploadId, input.size, input.sha256);
    };
}
