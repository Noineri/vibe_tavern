import { z } from "zod";

// ─── SU-11/B2: the recovery endpoints' request (owner decision 2026-12-07) ───
// The recovery screen's restore button: which archive ALREADY in `backups/`
// to stage for the replace-restore swap while the app cannot start (in
// recovery mode the upload API is not running, so there is no upload id to
// name — the staging is `stageRecoveryRestore`'s, from the backups folder).

/**
 * A file NAME is bounded by the filesystem, not by taste: 255 bytes is the
 * classic filename ceiling, far above any archive name the app writes.
 */
export const RECOVERY_ARCHIVE_NAME_MAX_LENGTH = 255;

/**
 * The request header a recovery ACTION endpoint (restore, retry) demands the
 * recovery token in — spelled here ONCE because two sides read it at runtime:
 * the recovery app's gate (services/api) and the recovery screen's fetch (the
 * web side, a later unit). The token itself is per-process and handed out
 * only through the status endpoint, to a local peer.
 */
export const RECOVERY_TOKEN_HEADER = "X-VT-Recovery-Token";

/**
 * POST the staging of one archive already in `backups/` for the
 * replace-restore swap: the body names WHICH archive by its file NAME,
 * directly in `<dataDir>/backups/` — non-empty and bounded here; the exact
 * name shape (a `.vtbackup` file, no separators, no temp files) is the
 * staging layer's named `invalid_archive_name` gate, the two-layer precedent
 * of the backup restore's mode literal: a wire 400 must not hide the named
 * rejection the recovery screen keys on. Strict per the api-contracts norm.
 *
 * The RESULT carries `restartRequired: true` with the staged archive's name,
 * kind and `createdAt` — the restart notice is the recovery screen's copy.
 * Refusals are `DomainError`s: the staging's `invalid_archive_name` /
 * `archive_not_found` / `staging_in_progress` and the validator's stable
 * reasons, through the shared error mapping.
 */
export const recoveryRestoreRequestSchema = z
  .object({
    name: z.string().min(1).max(RECOVERY_ARCHIVE_NAME_MAX_LENGTH),
  })
  .strict();

/** Parsed restore body: the archive's file name as sent. */
export type RecoveryRestoreRequest = z.infer<typeof recoveryRestoreRequestSchema>;

/**
 * GET /api/recovery/status's `failure` object — the typed `StartupFailure`
 * (`services/api/src/server/startup-failure.ts`) as the wire sees it.
 * Declared here so the wire shape has ONE validation: the store's TRUE state
 * (`storeOpened` — the database FILE was opened in this process;
 * `storeReady` — the whole open completed) and the start's own restore
 * outcome (`restoreAtThisStart` — what the pending-restore hook did THIS
 * start, null when no marker existed) are contract, not convention
 * (SU-12/A1). Strict per the api-contracts norm.
 */
export const recoveryStartupFailureSchema = z
  .object({
    stage: z.enum(["restore-point", "boot"]),
    storageUpdate: z.enum(["not-reached", "refused", "approved", "not-needed"]),
    storeOpened: z.boolean(),
    storeReady: z.boolean(),
    restorePointPath: z.string().nullable(),
    restoreAtThisStart: z
      .object({
        status: z.enum(["applied", "rolled-back", "failed"]),
        reason: z.string().nullable(),
      })
      .strict()
      .nullable(),
    reason: z.string(),
    errorName: z.string(),
    // DS-8's location family (`location_missing` / `location_changed` /
    // `location_unwritable`) mirrors the server's StartupCause union — the
    // wire shape is declared here once, so a refusal the boot names is a
    // value the client can parse the day the server starts sending it.
    cause: z.enum([
      "restore_unresolved",
      "location_missing",
      "location_changed",
      "location_unwritable",
      "disk_full",
      "access_denied",
      "file_locked",
      "database_damaged",
      "unknown",
    ]),
  })
  .strict();

/** Parsed status failure: the recovery screen's facts about the failed start. */
export type RecoveryStartupFailure = z.infer<typeof recoveryStartupFailureSchema>;
