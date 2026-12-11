import type {
  BackupCreateRequest,
  BackupRestoreRequest,
  BackupUploadChunkRequest,
  BackupUploadCompleteRequest,
  BackupValidateRequest,
} from "@vibe-tavern/api-contracts";
import type { CreatedVtBackup } from "../../domain/backup/backup-service.js";
import type { CompletedStagedUpload, StagedUploadProgress, StagedUploadStart } from "../../domain/backup/upload-staging.js";
import type { ValidatedBackup } from "../../domain/backup/backup-validator.js";
import type { StagedMergeRestore } from "../../domain/backup/merge-restore-staging.js";
import type { StagedReplaceRestore } from "../../domain/backup/restore-service.js";
import type { PendingRestoreResult } from "../../server/pending-restore.js";

/**
 * The backup slice of the runtime API: the create-backup download (BR-3,
 * DATA_BACKUP_RESTORE_PLAN), the chunked restore-upload staging (BR-4,
 * wave 3.1), and the staged-archive validation with its restore preview
 * (BR-5, wave 3.2).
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

/**
 * The validated staged backup (BR-5): the preview the restore flow shows —
 * VT version and date (null for a legacy data-dir zip, which carries no
 * manifest), counts per ROOT_ENTITIES root table, `secretsIncluded`,
 * `tracesIncluded`, the dropped-entries list the exclusion rule reports, and
 * (BR-7 — the adapter always supplies the runtime-seam db path) the merge
 * analysis's per-root new/identical/conflict counts — ALIASED from the
 * validator's own export (one source per shape). The value also carries the
 * server-side staging facts (`extractionDir`, `dbFile`, `rootPrefix`, the
 * parsed `manifest`) BR-6's swap reads; the WIRE response exposes only the
 * preview fields and the dropped list — the staging paths stay server-side,
 * exactly as the upload start keeps its paths off the wire.
 */
export type BackupValidated = ValidatedBackup;

/**
 * The validate call: WHICH completed upload to validate. The wire body IS the
 * input — `backupValidateRequestSchema` carries the upload id (`uploadId` in
 * the JSON body, per the route's contract; the id is handed to the validator
 * as-is and the validator's staging-layout guard is what refuses a hostile
 * value with a named rejection) — so the runtime input aliases the parsed
 * body type.
 */
export type BackupValidateInput = BackupValidateRequest;

/**
 * The restore staging (BR-6 wave 4 + BR-8): WHICH validated upload to stage,
 * the mode the user chose, and — for `merge` — the ONE conflict choice for
 * all conflicts. The domain re-gates behind the schema, so a hostile value
 * reaches its named `unsupported_restore_mode` (or a merge without a choice
 * its named `missing_conflict_policy`) rejection instead of a generic 400.
 * Staging writes nothing live: the restore point, the marker and the staged
 * set all land under the excluded backups/ tree, and the swap itself is the
 * NEXT start's hook.
 */
export type BackupRestoreInput = BackupRestoreRequest;

/**
 * What the staging answers: `restartRequired: true` (the non-dismissable
 * restart notice is BR-10's), the mode, the restore point's file name, the
 * staging nonce, and the restore points retention removed — ALIASED from the
 * staging modules' own exports (one source per shape; a merge answer also
 * echoes the conflict choice and its media-op count). The route may expose
 * the subset it answers with; the shape is this union.
 */
export type BackupRestoreStaged = StagedReplaceRestore | StagedMergeRestore;

/**
 * The last swap's recorded outcome (BR-6): what the start-up hook wrote to
 * `backups/restore-result.json` — ok, or failed with its stable reason code
 * (`swap_failed`, `recovery_incomplete`, or a gate refusal such as
 * `corrupt_marker` / `unsupported_marker_version`) plus the human `detail` —
 * ALIASED from the hook module's own export (one source per shape). Null when
 * no outcome is recorded: no swap has ever run, or the file is unreadable
 * (the next swap rewrites it) — the safe reading for a status display.
 */
export type BackupRestoreStatus = PendingRestoreResult | null;

export interface BackupRuntimeApi {
  createBackup: (input: BackupCreateRequest) => Promise<BackupDownload>;
  /** Begin one staged upload; the id is generated server-side. */
  startBackupUpload: () => Promise<BackupUploadStarted>;
  /** Append one chunk at its declared offset (the resume point on mismatch). */
  appendBackupUploadChunk: (input: BackupUploadChunkInput) => Promise<BackupUploadProgress>;
  /** Verify size + SHA-256; any mismatch removes the staged upload. */
  completeBackupUpload: (input: BackupUploadCompleteInput) => Promise<BackupUploadCompleted>;
  /**
   * Validate one completed staged upload: extract, check in the wave's order
   * (safe unzip → manifest-or-legacy shape → exclusion drop → checksums →
   * `PRAGMA integrity_check` → schema-version comparison → BR-7's merge
   * analysis), and return the preview or refuse. The adapter supplies the
   * running install's migration journal through the stores seam (routes
   * never run SQL; the validator never opens the live DB) and the runtime
   * db path the merge analysis reads the current install through (opened
   * read-only there). A newer schema or formatVersion is refused as needing
   * a newer Vibe Tavern.
   *
   * The preview carries the merge analysis (BR-7): per ROOT_ENTITIES root,
   * how many backup entities are new (only in the backup), identical (on
   * both sides with no differing row) and in conflict (on both sides with
   * at least one differing row). Never-analysed roots — the traces family,
   * the `assets` pseudo-root — carry zeros: the current install wins there.
   *
   * Stable refusal reasons in `details.reason` (BR-10's i18n keys):
   * `invalid_staging_path`, `unknown_upload`, `unsafe_entry`,
   * `duplicate_entry`, `corrupt_archive`, `invalid_manifest`,
   * `newer_format_version`, `not_a_backup`, `unlisted_entry`,
   * `missing_entry`, `checksum_mismatch`, `db_missing`, `corrupt_db`,
   * `schema_newer`, `db_upgrade_failed` (the backup's database cannot be
   * brought to this VT's shape).
   */
  validateBackupUpload: (input: BackupValidateInput) => Promise<BackupValidated>;
  /**
   * Stage one validated upload for the restore swap: validate the staged
   * archive IN FULL again (a refused archive never costs the user a restore
   * point), write and verify the COMPLETE restore point of the current state
   * (secrets and traces included — it exists to lose nothing), apply its
   * retention (the newest `RESTORE_POINT_KEEP_COUNT`), and write the
   * pending-restore marker LAST. Nothing live is written; the live DB is
   * opened read-only at most. `mode: "replace"` runs BR-6's replace staging;
   * `mode: "merge"` (BR-8) runs the merge staging: validate with the kept
   * upgraded snapshot copy, merge into a `VACUUM INTO` copy of the current
   * database under the ONE conflict choice, turn the media plan into staged
   * folder/file operations (a re-id'd character's media lands under a folder
   * carrying its NEW identity), then restore point, retention, marker — as
   * replace does. Refusals carry the stable reasons documented on
   * `validateBackupUpload` plus `unsupported_restore_mode`,
   * `missing_conflict_policy`, `merge_apply_failed` and `staging_in_progress`
   * (BR-10's i18n keys).
   */
  restoreBackup: (input: BackupRestoreInput) => Promise<BackupRestoreStaged>;
  /** Read the last swap's recorded outcome (see {@link BackupRestoreStatus}). */
  readRestoreStatus: () => Promise<BackupRestoreStatus>;
}
