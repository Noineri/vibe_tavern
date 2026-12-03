import type { BackupCreateRequest } from "@vibe-tavern/api-contracts";
import type { CreatedVtBackup } from "../../domain/backup/backup-service.js";

/**
 * The create-backup slice (BR-3, DATA_BACKUP_RESTORE_PLAN).
 *
 * The input is the parsed `POST /api/backup` body: the two checkboxes, both
 * resolved to explicit booleans by `backupCreateRequestSchema` (each defaults
 * to false — the owner's decision). What comes back is what the route
 * streams: the archive bytes as a pull-driven stream (bounded memory on a
 * ~900 MB install), the content type, and the mechanical download name.
 */
export type BackupDownload = CreatedVtBackup;

export interface BackupRuntimeApi {
  createBackup: (input: BackupCreateRequest) => Promise<BackupDownload>;
}
