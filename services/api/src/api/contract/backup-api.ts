import type {
  BackupCreateRequest,
  BackupUploadChunkRequest,
  BackupUploadCompleteRequest,
} from "@vibe-tavern/api-contracts";
import type { CreatedVtBackup } from "../../domain/backup/backup-service.js";
import type { CompletedStagedUpload, StagedUploadProgress, StagedUploadStart } from "../../domain/backup/upload-staging.js";

/**
 * The backup slice of the runtime API: the create-backup download (BR-3,
 * DATA_BACKUP_RESTORE_PLAN) and the chunked restore-upload staging (BR-4,
 * wave 3.1).
 *
 * The create input is the parsed `POST /api/backup` body: the two checkboxes,
 * both resolved to explicit booleans by `backupCreateRequestSchema` (each
 * defaults to false — the owner's decision). What comes back is what the
 * route streams: the archive bytes as a pull-driven stream (bounded memory on
 * a ~900 MB install), the content type, and the mechanical download name.
 *
 * The upload operations are the wave text's three routes as one slice —
 * start (the SERVER issues the upload id), chunk (index + offset, bytes
 * separate), complete (size + SHA-256 check). Result types alias the staging
 * module's own exports — one source per shape; a named rejection is thrown by
 * the staging module as a `DomainError` with a stable reason in `details`
 * (BR-10's i18n key) and reaches the route through the shared error mapping.
 */
export type BackupDownload = CreatedVtBackup;

/** A staged upload's start result: the server-issued id plus its paths. */
export type BackupUploadStarted = StagedUploadStart;

/** The staged file's size after one accepted chunk — the client's next offset. */
export type BackupUploadProgress = StagedUploadProgress;

/** The verified staged archive, left in place for BR-5's validation. */
export type BackupUploadCompleted = CompletedStagedUpload;

/**
 * One chunk append: WHO (the server-issued `uploadId`), WHERE (the declared
 * `offset` — accepted only when it equals the staged file's current size),
 * the progress metadata (`index` — carried for the wire contract; the staged
 * position is keyed on the offset alone), and the raw BYTES (`data`, never
 * base64 — the route reads the body once and hands the slice over).
 */
export type BackupUploadChunkInput = BackupUploadChunkRequest & {
  readonly uploadId: string;
  readonly data: Uint8Array;
};

/** The completion call: WHICH upload, the declared total `size` and `sha256`. */
export type BackupUploadCompleteInput = BackupUploadCompleteRequest & {
  readonly uploadId: string;
};

export interface BackupRuntimeApi {
  createBackup: (input: BackupCreateRequest) => Promise<BackupDownload>;
  /** Begin one staged upload; the id is generated server-side. */
  startBackupUpload: () => Promise<BackupUploadStarted>;
  /** Append one chunk at its declared offset (the resume point on mismatch). */
  appendBackupUploadChunk: (input: BackupUploadChunkInput) => Promise<BackupUploadProgress>;
  /** Verify size + SHA-256; any mismatch removes the staged upload. */
  completeBackupUpload: (input: BackupUploadCompleteInput) => Promise<BackupUploadCompleted>;
}
