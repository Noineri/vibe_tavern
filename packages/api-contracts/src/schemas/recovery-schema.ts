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
