import { z } from "zod";

/**
 * BR-3 (DATA_BACKUP_RESTORE_PLAN) — the create-backup request body.
 *
 * The two checkboxes, both DEFAULTING TO FALSE — the owner's decision: a
 * backup never carries API keys or prompt traces unless explicitly asked.
 * With the keys option on, the produced archive holds secrets; the UI owns
 * the warning copy, the wire only carries the choice.
 *
 * Strict per the api-contracts norm (the closing review's finding): a body
 * key beyond the two checkboxes is a client bug — the route's named refusal
 * must carry the `unrecognized_keys` issue, never accept the request with
 * the unknown field silently stripped off. The empty-body default is the
 * route's concern (an absent body means both off), not the schema's.
 */
export const backupCreateRequestSchema = z
  .object({
    secretsIncluded: z.boolean().default(false),
    tracesIncluded: z.boolean().default(false),
  })
  .strict();

/** Parsed body: both booleans resolved (the defaults are applied here, so the
 * adapter and the service always receive explicit booleans). */
export type BackupCreateRequest = z.infer<typeof backupCreateRequestSchema>;

// ─── BR-4: the chunked restore-upload requests ───────────────────────────────
// DATA_BACKUP_RESTORE_PLAN wave 3.1. The browser slices the backup file —
// Bun's server-wide `maxRequestBodySize` (default 128 MB) also caps streamed
// bodies and VT deliberately sets no override — so a restore upload is one
// start, N chunk appends, and one complete.

/**
 * POST the upload start: there is NO client input — the SERVER generates the
 * upload id (`crypto.randomUUID()`), so a request never supplies a path
 * fragment. Strict: any body key is a client bug.
 */
export const backupUploadStartRequestSchema = z.object({}).strict();

/** Parsed start body: empty — the id comes from the response, never here. */
export type BackupUploadStartRequest = z.infer<typeof backupUploadStartRequestSchema>;

/**
 * One chunk's metadata. The chunk BYTES travel as the request body (raw, so
 * the route never holds two copies of a slice); this shape is the declared
 * position: `offset` must equal the staged file's current size (a mismatch is
 * a named rejection carrying the current size — how a client resumes), and
 * `index` is client progress metadata the server does not key on. Strict per
 * the api-contracts norm.
 */
export const backupUploadChunkRequestSchema = z
  .object({
    index: z.number().int().nonnegative(),
    offset: z.number().int().nonnegative(),
  })
  .strict();

/** Parsed chunk metadata: both positions resolved as non-negative integers. */
export type BackupUploadChunkRequest = z.infer<typeof backupUploadChunkRequestSchema>;

/**
 * The upload completion declaration: the total size and SHA-256 the client
 * computed over the WHOLE file. `sha256` is deliberately a plain `z.string()`
 * — the format gate (64 lowercase hex) and its named, i18n-keyed rejection
 * (`invalid_checksum`) live in the staging module; a generic schema 400 here
 * would hide that reason. Strict per the api-contracts norm.
 */
export const backupUploadCompleteRequestSchema = z
  .object({
    size: z.number().int().nonnegative(),
    sha256: z.string(),
  })
  .strict();

/** Parsed completion declaration: size and declared checksum as sent. */
export type BackupUploadCompleteRequest = z.infer<typeof backupUploadCompleteRequestSchema>;

// ─── BR-5: the validation request ────────────────────────────────────────────
// DATA_BACKUP_RESTORE_PLAN wave 3.2. After `complete` verified the staged
// bytes, validation extracts and checks the archive IN FULL before anything
// else happens to it, and returns the restore preview.

/**
 * POST the validation of one completed staged upload: the body names WHICH
 * upload (the server-issued id from start — never a client-chosen path
 * fragment; the id is handed to the validator as-is, whose staging-layout
 * guard is the gate that refuses a hostile value with a named rejection).
 * Everything else the checks need (the staging layout, the running install's
 * migration journal) is server-side. Strict per the api-contracts norm: any
 * body key beyond `uploadId` is a client bug.
 *
 * The RESULT is the restore preview — VT version and date (null for a legacy
 * data-dir zip, which carries no manifest), counts per ROOT_ENTITIES root
 * table, the merge analysis's per-root new/identical/conflict counts (BR-7),
 * `secretsIncluded`, `tracesIncluded`, and the dropped-entries list
 * the exclusion rule reports. Every refusal is a `DomainError` whose
 * `details.reason` is one of the stable codes documented on the contract
 * slice's validate operation (BR-10's i18n keys).
 */
export const backupValidateRequestSchema = z
  .object({
    uploadId: z.string(),
  })
  .strict();

/** Parsed validate body: the upload id as sent. */
export type BackupValidateRequest = z.infer<typeof backupValidateRequestSchema>;

// ─── BR-6: the replace-restore staging request ───────────────────────────────
// DATA_BACKUP_RESTORE_PLAN wave 4. Staging happens while the server runs and
// writes nothing live: the restore point, the marker and the staged set all
// live under the excluded backups/ tree; the swap itself is the NEXT start's
// hook, before any DB connection opens.

/**
 * POST the staging of one VALIDATED upload for the restore swap: the body
 * names WHICH validated upload, the mode the user chose, and — for the
 * "merge with current" mode (BR-8, widened additively from the original
 * `replace` literal) — the ONE conflict choice for all conflicts. The domain
 * re-gates the mode and the choice behind the schema (two-layer precedent: a
 * wire 400 would hide the named `unsupported_restore_mode` /
 * `missing_conflict_policy` rejections BR-10 keys on). Strict per the
 * api-contracts norm.
 *
 * The RESULT carries `restartRequired: true` — the non-dismissable restart
 * notice is the UI's (BR-10); the route answers what the staging produced.
 * Refusals are `DomainError`s with the stable validator reasons documented
 * on the contract slice's validate operation, plus the staging layer's own
 * `unsupported_restore_mode`, `missing_conflict_policy` and
 * `staging_in_progress` (a second concurrent staging is refused, never
 * interleaved).
 */
export const backupRestoreRequestSchema = z
  .object({
    uploadId: z.string(),
    mode: z.enum(["replace", "merge"]),
    conflictPolicy: z.enum(["keep-current", "take-backup", "keep-both"]).optional(),
  })
  .strict();

/** Parsed restore body: the validated upload id, the chosen mode, and the
 *  merge's conflict choice when the mode is `merge`. */
export type BackupRestoreRequest = z.infer<typeof backupRestoreRequestSchema>;
