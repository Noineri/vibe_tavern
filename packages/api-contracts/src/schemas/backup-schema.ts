import { z } from "zod";

/**
 * BR-3 (DATA_BACKUP_RESTORE_PLAN) — the create-backup request body.
 *
 * The two checkboxes, both DEFAULTING TO FALSE — the owner's decision: a
 * backup never carries API keys or prompt traces unless explicitly asked.
 * With the keys option on, the produced archive holds secrets; the UI owns
 * the warning copy, the wire only carries the choice.
 */
export const backupCreateRequestSchema = z.object({
  secretsIncluded: z.boolean().default(false),
  tracesIncluded: z.boolean().default(false),
});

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
