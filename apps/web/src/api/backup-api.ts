/**
 * The Data section's fetch seam (BR-10, DATA_BACKUP_RESTORE_PLAN): every
 * call the section makes — the create-backup download, the chunked restore
 * upload (start → slices → complete, resumable), the validation preview, the
 * restore staging of an uploaded archive AND of one already in `backups/`,
 * the per-archive delete, the prior-install inventory and its manual removal
 * (RV-16), the restart wait's /health ask, the recorded restore outcome, the
 * storage usage report and the trace-cleanup
 * pair — through THE api seam (client.ts's apiFetch — never a bare fetch).
 *
 * Conventions, per surface:
 *
 * - The RESTORE FLOW returns discriminated RESULTS, never thrown errors
 *   (the recovery seam's law — `recovery-api.ts`, whose refusal-facts shape
 *   this file's `RefusalFacts` mirrors): a refused restore is a state to
 *   draw, with the stable `error.details.reason` code the i18n mapping keys
 *   on. The chunked upload resumes a 409 `offset_mismatch` from the
 *   `currentSize` the conflict carries (the BR-4 wire contract) — a retry of
 *   already-staged bytes is the normal recovery path, not an error, and the
 *   server's staged size naming exactly this chunk's end (RV-13: the reply
 *   was lost, not the bytes) ADVANCES the upload to it without re-sending
 *   or re-hashing. A failing file read and the exhausted bounded retries
 *   answer `refused` with client-synthesized codes (the
 *   `invalid_archive_name` precedent) the i18n mapping words — never a
 *   throw escaping the result union, never the answer-less nulls.
 * - The REPORT surfaces (usage, the cleanup PREVIEW) throw on failure like
 *   the diagnostics client — the section draws one failed line and the user
 *   retries by reopening. The cleanup RUN is the exception since RV-14: its
 *   one named refusal (`preview_stale` — the traced set changed since the
 *   preview) is recoverable by refreshing the preview, so the run answers
 *   the same discriminated RESULT union as the restore flow, never a throw.
 *
 * The wire shapes are TYPE imports from `@vibe-tavern/api` (the ONE
 * declaration — `BackupValidateWireResponse`, `RestorableArchive`,
 * `StorageUsageReport`, `TraceCleanupPreview`, `TraceCleanupResult`) — never
 * redeclared or re-zodded here. The upload hash: SHA-256 is computed
 * INCREMENTALLY while slicing (@noble/hashes — constant memory; WebCrypto's
 * `digest` would need the whole multi-GB file in one buffer), with a hasher
 * snapshot per chunk boundary so a 409 resume rewinds the hash exactly to
 * the server's staged position.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { recoveryRestoreRequestSchema, type StorageTraceCleanupScope } from "@vibe-tavern/api-contracts";
import type {
  BackupRestoreStatus,
  BackupValidateWireResponse,
  PriorInstallEntry,
  RecoveryRestoreResponse,
  RestorableArchive,
  StorageUsageReport,
  TraceCleanupPreview,
  TraceCleanupResult,
  TraceCleanupRunRequest,
} from "@vibe-tavern/api";
import { apiFetch } from "./client.js";

// ─── Shared refusal facts ────────────────────────────────────────────────────

/** What a refused call carries for the UI's plain-sentence mapping: the HTTP
 *  status (null when no answer came), the stable code
 *  (`error.details.reason`), the server's message, and the technical detail
 *  (`error.details.detail`) — each null when the body has none. A sentence's
 *  named fact (BR-12a: the anchor refusal's branch label,
 *  `error.details.branch`) rides beside them, present only when the body
 *  named one. */
export interface RefusalFacts {
  readonly status: number | null;
  readonly code: string | null;
  readonly message: string | null;
  readonly detail: string | null;
  readonly branch?: string | null;
}

interface ErrorBody {
  error?: { message?: unknown; details?: Record<string, unknown> };
}

/** One body read → the refusal's facts PLUS the raw details record (the 409
 *  resume reads `currentSize` from it). Field-by-field, never a blind cast. */
async function readErrorBody(response: Response): Promise<{ facts: RefusalFacts; details: Record<string, unknown> | null }> {
  let body: ErrorBody | null = null;
  try {
    body = (await response.json()) as ErrorBody;
  } catch {
    // Not JSON at all — the status still says who answered, nothing else.
    return { facts: { status: response.status, code: null, message: null, detail: null }, details: null };
  }
  const error = body?.error;
  const details = typeof error?.details === "object" && error.details !== null ? error.details : null;
  const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  return {
    facts: {
      status: response.status,
      code: text(details?.["reason"]),
      message: text(error?.message),
      detail: text(details?.["detail"]),
      branch: text(details?.["branch"]),
    },
    details,
  };
}

/** One body read → the refusal's facts. */
async function refusalFacts(response: Response): Promise<RefusalFacts> {
  return (await readErrorBody(response)).facts;
}

const REFUSED_NO_ANSWER: RefusalFacts = { status: null, code: null, message: null, detail: null };

// ─── Create backup ───────────────────────────────────────────────────────────

export interface CreateBackupOptions {
  readonly secretsIncluded: boolean;
  readonly tracesIncluded: boolean;
}

export interface BackupDownload {
  readonly blob: Blob;
  /** The server's `Content-Disposition` filename, or the mechanical default. */
  readonly filename: string;
}

function attachmentFilename(response: Response): string {
  const disposition = response.headers.get("Content-Disposition") ?? "";
  const match = disposition.match(/filename="([^"]+)"/);
  if (match?.[1]) return match[1];
  // The server names archives `vibe-tavern-<timestamp>.vtbackup`; a lost
  // header still lands a working name (the date, not the machine's clock
  // format — same vocabulary as the server's stamp).
  return `vibe-tavern-${new Date().toISOString().replace(/[:.]/g, "-")}.vtbackup`;
}

/**
 * `POST /api/backup` — the whole-install `.vtbackup`, streamed as one
 * response body. Throws on failure (the click's toast draws it); the caller
 * turns the blob into the browser download.
 */
export async function createBackupDownload(options: CreateBackupOptions): Promise<BackupDownload> {
  const response = await apiFetch("/api/backup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(options),
  });
  if (!response.ok) throw new Error(`backup download: HTTP ${response.status}`);
  return { blob: await response.blob(), filename: attachmentFilename(response) };
}

// ─── Chunked restore upload ──────────────────────────────────────────────────

/**
 * The client's slice size — BELOW the server's per-chunk ceiling
 * (MAX_UPLOAD_CHUNK_BYTES = 16 MiB, `services/api/src/domain/backup/
 * upload-staging.ts`, the ONE ceiling constant this client must stay under)
 * with headroom for the request's own overhead. The ceiling itself lives
 * server-side; this client slices smaller on purpose.
 */
export const RESTORE_UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

export interface UploadProgress {
  readonly uploadedBytes: number;
  readonly totalBytes: number;
}

export type BackupUploadOutcome =
  | { readonly kind: "uploaded"; readonly uploadId: string }
  | { readonly kind: "refused"; readonly facts: RefusalFacts }
  /** The user's abort — not a server refusal; the staged upload dies in the
   *  start-up sweep (the documented abandoned-upload contract). */
  | { readonly kind: "aborted" };

const UPLOAD_ATTEMPTS_PER_CHUNK = 3;

/**
 * Client-synthesized refusal codes (the `invalid_archive_name` precedent at
 * the archive seam): no server answer carried them — the client names the
 * failure it saw so the i18n mapping (`backup-refusal-key.ts`, whose table
 * matches these literals) can word a retryable sentence. RV-13: a lost
 * connection after the bounded retries, and a picked file that could not be
 * read.
 */
const CONNECTION_LOST_CODE = "upload_connection_lost";
const FILE_READ_FAILED_CODE = "upload_file_read_failed";

/**
 * Start → slices → complete for one restore archive: each chunk POSTs raw
 * bytes with `?index=&offset=` metadata, and the WHOLE-file SHA-256 grows
 * incrementally while slicing (a hasher snapshot per chunk boundary makes a
 * 409 resume rewind the hash to the server's exact staged position). A 409
 * `offset_mismatch` is read against the `currentSize` the conflict carries
 * — the BR-4 resume contract: a size BELOW a known boundary rewinds the
 * offset AND the hash to it and re-slices from there; a size naming exactly
 * this chunk's end means the append landed and only the acknowledgement was
 * lost (RV-13) — the upload advances to it with the already-updated hasher,
 * appending nothing twice and hashing nothing twice, the last chunk
 * included, so the loop falls straight into the complete. Network failures
 * and 5xx retry the chunk a bounded number of times; exhausted retries and
 * a failing file read answer `refused` with their own retryable codes; any
 * other refusal surfaces as `refused` with its facts (the i18n mapping's
 * key material). Progress rides `onProgress` (uploaded / total bytes) and
 * `signal` aborts the wait.
 */
export async function uploadRestoreArchive(
  file: File,
  hooks: { onProgress?: (progress: UploadProgress) => void; signal?: AbortSignal } = {},
): Promise<BackupUploadOutcome> {
  const { onProgress, signal } = hooks;
  const report = (uploadedBytes: number): void => onProgress?.({ uploadedBytes, totalBytes: file.size });

  let startResponse: Response;
  try {
    startResponse = await apiFetch("/api/backup/upload", { method: "POST", signal });
  } catch {
    return signal?.aborted
      ? { kind: "aborted" }
      : { kind: "refused", facts: { status: null, code: CONNECTION_LOST_CODE, message: null, detail: null } };
  }
  if (!startResponse.ok) return { kind: "refused", facts: await refusalFacts(startResponse) };
  let startBody: unknown;
  try {
    startBody = await startResponse.json();
  } catch {
    return { kind: "refused", facts: { status: startResponse.status, code: null, message: null, detail: null } };
  }
  const uploadId = (startBody as { uploadId?: unknown } | null)?.uploadId;
  if (typeof uploadId !== "string" || uploadId === "") {
    return { kind: "refused", facts: { status: startResponse.status, code: null, message: null, detail: null } };
  }

  let hasher: ReturnType<typeof sha256.create> = sha256.create();
  /**
   * The hasher state AT each chunk boundary (`boundaries[i].hash` = the state
   * after exactly `offsets[i]` bytes) — a 409 resume ADOPTS the stored clone
   * as the working hasher, so the whole-file digest stays exact without
   * re-reading the staged prefix. Truncated on every rewind: snapshots past
   * the resumed position were cloned from the abandoned chain.
   */
  const boundaries: Array<{ readonly offset: number; readonly hash: ReturnType<typeof sha256.create> }> = [];
  let offset = 0;
  let index = 0;

  while (offset < file.size) {
    if (signal?.aborted) return { kind: "aborted" };
    // RV-13: a read that fails (the file vanished, the volume refused) is a
    // terminal the interface can word and the user can retry — never a
    // throw escaping the result union.
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      const slice = file.slice(offset, offset + RESTORE_UPLOAD_CHUNK_BYTES);
      bytes = new Uint8Array(await slice.arrayBuffer());
    } catch {
      return { kind: "refused", facts: { status: null, code: FILE_READ_FAILED_CODE, message: null, detail: null } };
    }
    if (bytes.byteLength === 0) break; // The file shrank under the pick — complete what is staged.
    boundaries.length = index; // A rewind invalidated every later snapshot.
    boundaries.push({ offset, hash: hasher.clone() });
    hasher.update(bytes);

    let delivered = false;
    let resumed = false;
    for (let attempt = 0; attempt < UPLOAD_ATTEMPTS_PER_CHUNK && !delivered; attempt++) {
      let response: Response;
      try {
        response = await apiFetch(
          `/api/backup/upload/${encodeURIComponent(uploadId)}/chunk?index=${index}&offset=${offset}`,
          { method: "POST", body: bytes, signal },
        );
      } catch {
        if (signal?.aborted) return { kind: "aborted" };
        continue; // A transient network error — the bounded retry.
      }
      if (response.ok) {
        delivered = true;
        break;
      }
      const { facts, details } = await readErrorBody(response);
      // The BR-4 resume contract: the server's staged position is the truth;
      // rewind the offset AND the hash to it and re-slice from there — the
      // current slice's bytes are re-read and re-hashed (the snapshot keeps
      // the digest exact).
      if (response.status === 409 && facts.code === "offset_mismatch") {
        const currentSize = details?.["currentSize"];
        const rewindTo = typeof currentSize === "number" && Number.isFinite(currentSize) ? currentSize : null;
        // RV-13: the server's staged size naming exactly THIS chunk's end
        // means the append landed and only the acknowledgement was lost.
        // The working hasher already absorbed the chunk (update precedes the
        // send), so the delivered tail below advances offset/index without
        // re-sending the bytes (nothing appended twice) and without
        // re-reading or re-hashing them — the last chunk included, so the
        // loop falls straight into the complete.
        if (rewindTo !== null && rewindTo === offset + bytes.byteLength) {
          delivered = true;
          break;
        }
        const rewind = rewindTo === null ? -1 : boundaries.findIndex((boundary) => boundary.offset === rewindTo);
        if (rewindTo !== null && rewind >= 0) {
          hasher = boundaries[rewind].hash; // The snapshot IS the state at that offset.
          offset = rewindTo;
          index = rewind;
          report(offset);
          resumed = true;
          break;
        }
        return { kind: "refused", facts };
      }
      if (response.status >= 500) continue; // Server-side — the bounded retry.
      return { kind: "refused", facts };
    }
    if (resumed) continue; // The outer loop re-slices from the restored position.
    if (!delivered) {
      // RV-13: every bounded attempt went unanswered — the retryable
      // connection-lost terminal, never the answer-less nulls.
      return signal?.aborted
        ? { kind: "aborted" }
        : { kind: "refused", facts: { status: null, code: CONNECTION_LOST_CODE, message: null, detail: null } };
    }
    offset += bytes.byteLength;
    index += 1;
    report(offset);
  }

  // Complete: the declared size + the whole-file SHA-256 the increments built.
  let completeResponse: Response;
  try {
    completeResponse = await apiFetch(`/api/backup/upload/${encodeURIComponent(uploadId)}/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ size: file.size, sha256: toHex(hasher.digest()) }),
      signal,
    });
  } catch {
    return signal?.aborted
      ? { kind: "aborted" }
      : { kind: "refused", facts: { status: null, code: CONNECTION_LOST_CODE, message: null, detail: null } };
  }
  if (!completeResponse.ok) return { kind: "refused", facts: await refusalFacts(completeResponse) };
  return { kind: "uploaded", uploadId };
}

function toHex(digest: Uint8Array): string {
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ─── Validate ────────────────────────────────────────────────────────────────

export type BackupValidateOutcome =
  | { readonly kind: "preview"; readonly preview: BackupValidateWireResponse }
  | { readonly kind: "refused"; readonly facts: RefusalFacts }
  | { readonly kind: "aborted" };

/** `POST /api/backup/upload/validate` — the full check + the preview. */
export async function validateBackupUpload(uploadId: string, signal?: AbortSignal): Promise<BackupValidateOutcome> {
  let response: Response;
  try {
    response = await apiFetch("/api/backup/upload/validate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uploadId }),
      signal,
    });
  } catch {
    return signal?.aborted ? { kind: "aborted" as const } : { kind: "refused", facts: REFUSED_NO_ANSWER };
  }
  if (!response.ok) return { kind: "refused", facts: await refusalFacts(response) };
  return { kind: "preview", preview: (await response.json()) as BackupValidateWireResponse };
}

// ─── Restore staging (uploaded archive) ──────────────────────────────────────

export type MergeConflictPolicy = "keep-current" | "take-backup" | "keep-both";

export type BackupRestoreOutcome =
  | { readonly kind: "staged" }
  /** BR-13: the live merge applied before the answer — nothing is staged and
   *  nothing exits; the page reloads itself onto the recorded outcome. */
  | { readonly kind: "applied" }
  | { readonly kind: "refused"; readonly facts: RefusalFacts }
  | { readonly kind: "aborted" };

/**
 * `POST /api/backup/restore` — run the confirmed restore. The 200 body's
 * `restartRequired` is the ONE fact that tells the two paths apart (BR-13):
 * `false` — a live merge, already applied to the working installation before
 * the answer (the page reloads itself onto the outcome); `true` — a replace,
 * staged and exiting for the swap (the non-dismissable restart notice). A
 * body without a truth-telling `restartRequired` is refused as
 * untrustworthy — the caller must never guess which flow it is in.
 */
export async function restoreBackupUpload(
  input: { uploadId: string; mode: "replace" | "merge"; conflictPolicy?: MergeConflictPolicy },
  signal?: AbortSignal,
): Promise<BackupRestoreOutcome> {
  let response: Response;
  try {
    response = await apiFetch("/api/backup/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      signal,
    });
  } catch {
    return signal?.aborted ? { kind: "aborted" as const } : { kind: "refused", facts: REFUSED_NO_ANSWER };
  }
  if (!response.ok) return { kind: "refused", facts: await refusalFacts(response) };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "refused", facts: { status: response.status, code: null, message: null, detail: null } };
  }
  // Field-by-field over the one wire fact — never a blind cast, never a
  // truthy/falsy read (only the literals decide).
  const candidate = body as { restartRequired?: unknown } | null;
  if (candidate?.restartRequired === false) return { kind: "applied" };
  if (candidate?.restartRequired === true) return { kind: "staged" };
  return { kind: "refused", facts: { status: response.status, code: null, message: null, detail: null } };
}

// ─── Archives already in backups/ ────────────────────────────────────────────

export type BackupArchivesOutcome =
  | {
      readonly kind: "list";
      readonly archives: readonly RestorableArchive[];
      /** The server's ONE direct-local derivation, answered for THIS request
       *  (RV-0): the section's archive-restore confirm warns from it when the
       *  restore was confirmed from another device. */
      readonly directLocal: boolean;
    }
  | { readonly kind: "refused" };

/** `GET /api/backup/archives` — the list, newest first, not validated here. */
export async function listBackupArchives(): Promise<BackupArchivesOutcome> {
  let response: Response;
  try {
    response = await apiFetch("/api/backup/archives");
  } catch {
    return { kind: "refused" };
  }
  if (!response.ok) return { kind: "refused" };
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { kind: "refused" };
  }
  const body = parsed as { archives?: unknown; directLocal?: unknown } | null;
  const archives = body?.archives;
  // The direct-local fact rides every list answer (RV-0) — a body without it
  // is one this build cannot trust: the warning would silently never show.
  if (typeof body?.directLocal !== "boolean") return { kind: "refused" };
  if (!Array.isArray(archives)) return { kind: "refused" };
  for (const item of archives) {
    // Field-by-field over exactly the fields the rows read — a list this
    // build cannot trust is the failed-list line, never half-usable rows.
    // `archivedAt` (FIX-V1) is the server-derived stamp-in-name date the
    // rows render; a list without it would date rows by a copy's mtime.
    if (typeof item !== "object" || item === null) return { kind: "refused" };
    const archive = item as Record<string, unknown>;
    if (typeof archive["name"] !== "string" || archive["name"] === "") return { kind: "refused" };
    if (typeof archive["size"] !== "number" || !Number.isFinite(archive["size"])) return { kind: "refused" };
    if (typeof archive["modifiedAt"] !== "string") return { kind: "refused" };
    if (typeof archive["archivedAt"] !== "string") return { kind: "refused" };
    if (archive["kind"] !== "auto-backup" && archive["kind"] !== "pre-restore" && archive["kind"] !== "other") {
      return { kind: "refused" };
    }
    // OF-7: what the copy carries — the row's content sentence reads it. A
    // row without the fact is a list this build cannot trust: the rows would
    // silently all say the database alone again, the defect OF-7 fixed.
    if (archive["manifestKind"] !== null && !isBackupManifestKind(archive["manifestKind"])) {
      return { kind: "refused" };
    }
  }
  return { kind: "list", archives: archives as RestorableArchive[], directLocal: body.directLocal };
}

/**
 * What the archive restore answers on the wire — the ONE declared shape, the
 * recovery contract's `RecoveryRestoreResponse` (exported through the barrel;
 * the recovery screen's dialog renders the same answer). The section shows
 * its facts in the restart notice. */
export type BackupArchiveStaged = RecoveryRestoreResponse;

function isBackupManifestKind(value: unknown): value is BackupArchiveStaged["kind"] {
  return value === "full" || value === "db-only" || value === "db-and-files" || value === "db-files-and-avatars";
}

export type BackupArchiveRestoreOutcome =
  | { readonly kind: "staged"; readonly staged: BackupArchiveStaged }
  | { readonly kind: "refused"; readonly facts: RefusalFacts };

/** `POST /api/backup/archives/restore` — stage one archive already in
 *  `backups/`. Every authorized device may confirm it since RV-0 (the
 *  direct-local gate is gone; the section's confirm warns, from the list's
 *  `directLocal` fact, that a remote confirmation closes Vibe Tavern on the
 *  device it runs on). No abort: the action is quick, and the staging's
 *  outcome is exactly what the restart notice is about. */
export async function restoreBackupArchive(name: string): Promise<BackupArchiveRestoreOutcome> {
  // A name the schema refuses never leaves the client (the recovery seam's
  // order); a listed archive's name always passes it.
  const parsed = recoveryRestoreRequestSchema.safeParse({ name });
  if (!parsed.success) {
    return { kind: "refused", facts: { status: null, code: "invalid_archive_name", message: null, detail: null } };
  }
  let response: Response;
  try {
    response = await apiFetch("/api/backup/archives/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(parsed.data),
    });
  } catch {
    return { kind: "refused", facts: REFUSED_NO_ANSWER };
  }
  if (!response.ok) return { kind: "refused", facts: await refusalFacts(response) };
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { kind: "refused", facts: { status: response.status, code: null, message: null, detail: null } };
  }
  const candidate = body as { restartRequired?: unknown; name?: unknown; kind?: unknown; createdAt?: unknown } | null;
  if (candidate?.restartRequired !== true || typeof candidate.name !== "string") {
    return { kind: "refused", facts: { status: response.status, code: null, message: null, detail: null } };
  }
  return {
    kind: "staged",
    staged: {
      restartRequired: true,
      name: candidate.name,
      kind: isBackupManifestKind(candidate.kind) ? candidate.kind : "full",
      createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : null,
    },
  };
}

export type BackupArchiveDeleteOutcome =
  | { readonly kind: "deleted" }
  | { readonly kind: "refused"; readonly facts: RefusalFacts };

/** `DELETE /api/backup/archives/:name` — every authorized device since RV-0. */
export async function deleteBackupArchive(name: string): Promise<BackupArchiveDeleteOutcome> {
  const parsed = recoveryRestoreRequestSchema.safeParse({ name });
  if (!parsed.success) {
    return { kind: "refused", facts: { status: null, code: "invalid_archive_name", message: null, detail: null } };
  }
  let response: Response;
  try {
    response = await apiFetch(`/api/backup/archives/${encodeURIComponent(parsed.data.name)}`, {
      method: "DELETE",
    });
  } catch {
    return { kind: "refused", facts: REFUSED_NO_ANSWER };
  }
  if (!response.ok) return { kind: "refused", facts: await refusalFacts(response) };
  return { kind: "deleted" };
}

// ─── Prior installs (RV-16) ──────────────────────────────────────────────────

export type PriorInstallsOutcome =
  | { readonly kind: "list"; readonly priorInstalls: readonly PriorInstallEntry[] }
  | { readonly kind: "refused" };

/**
 * `GET /api/backup/prior-installs` — the inventory of the folders completed
 * restores moved aside, in `backups/replaced-<timestamp>/` and
 * `backups/replaced-by-merge-<timestamp>/` (RV-15): name, the row's `kind`
 * ("install" — the copy a replace's swap set aside; "merge" — the files a
 * live merge overwrote), the name's moment, recursive size, and the
 * per-entry removability the server's ONE classifier derived (a live
 * pending-restore marker protects everything; the delete rechecks it at
 * deletion time). Field-by-field over exactly the fields the rows read — a
 * list this build cannot trust is the failed-list line, never half-usable
 * rows; `kind` is the row's own identity of what its name carries, so an
 * entry without it or with a foreign one is refused; `removable` and
 * `blockedReason` are the classifier's pair and must hold together, so a
 * body splitting them is refused too.
 */
export async function listPriorInstalls(): Promise<PriorInstallsOutcome> {
  let response: Response;
  try {
    response = await apiFetch("/api/backup/prior-installs");
  } catch {
    return { kind: "refused" };
  }
  if (!response.ok) return { kind: "refused" };
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { kind: "refused" };
  }
  const body = parsed as { priorInstalls?: unknown } | null;
  const entries = body?.priorInstalls;
  if (!Array.isArray(entries)) return { kind: "refused" };
  for (const item of entries) {
    if (typeof item !== "object" || item === null) return { kind: "refused" };
    const entry = item as Record<string, unknown>;
    if (typeof entry["name"] !== "string" || entry["name"] === "") return { kind: "refused" };
    // `kind` is the row's two kinds — a missing or foreign one is a body
    // this build cannot trust (the failed-list line, never a guessed row).
    if (entry["kind"] !== "install" && entry["kind"] !== "merge") return { kind: "refused" };
    // `replacedAt` is the stamp the folder's name encodes — the rows render
    // it through the ONE archive date formatter (FIX-V1), never a
    // component-side re-derivation.
    if (typeof entry["replacedAt"] !== "string") return { kind: "refused" };
    if (typeof entry["bytes"] !== "number" || !Number.isFinite(entry["bytes"])) return { kind: "refused" };
    if (typeof entry["removable"] !== "boolean") return { kind: "refused" };
    const reason = entry["blockedReason"];
    if (reason !== null && reason !== "protected_by_pending_restore" && reason !== "unsafe_prior_install_path") {
      return { kind: "refused" };
    }
    if (entry["removable"] !== (reason === null)) return { kind: "refused" };
  }
  return { kind: "list", priorInstalls: entries as PriorInstallEntry[] };
}

export type PriorInstallDeleteOutcome =
  | { readonly kind: "deleted" }
  | { readonly kind: "refused"; readonly facts: RefusalFacts };

/**
 * `DELETE /api/backup/prior-installs/:name` — one named copy, removed by the
 * user's explicit confirmed choice (the confirm dialog is the block's). No
 * client-side name gate: the server's ONE pattern gate refuses anything that
 * is not the whole `replaced-<timestamp>` or `replaced-by-merge-<timestamp>`
 * name before any path is built, and its deletion-time recheck re-reads the
 * pending-restore marker — the named refusals (`prior_install_not_found`,
 * `unsafe_prior_install_path`, `protected_by_pending_restore`) map to the
 * section's sentences. A failed removal (the connection died) answers the
 * answer-less facts — a retryable state, never a throw.
 */
export async function deletePriorInstall(name: string): Promise<PriorInstallDeleteOutcome> {
  let response: Response;
  try {
    response = await apiFetch(`/api/backup/prior-installs/${encodeURIComponent(name)}`, {
      method: "DELETE",
    });
  } catch {
    return { kind: "refused", facts: REFUSED_NO_ANSWER };
  }
  if (!response.ok) return { kind: "refused", facts: await refusalFacts(response) };
  return { kind: "deleted" };
}

// ─── The restart wait + the recorded outcome (RV-0, RV-0b) ───────────────────

/**
 * How one `/health` answer classifies — the loading placeholder's own poll
 * rules (the script at the end of
 * `services/api/src/server/loading-placeholder.ts`) plus the one distinction
 * the placeholder can never have: a placeholder is only ever served by a NEW
 * process, so any ok there is the return, while the staged page is served by
 * the OLD one, which answers ok through its whole exit grace.
 *
 * - `serving` — HTTP 200: a Vibe Tavern process answers. `record` is the
 *   recorded outcome the status route serves at that same moment (null on
 *   any failed read) — the caller compares it against the post-staging
 *   record (`restoreRecordChanged`) to tell the OLD server's ok from the
 *   swap's.
 * - `recovery` — a non-ok answer whose JSON body carries a truthy
 *   `recovery` object: the start is over, the recovery screen is served
 *   (503 forever) — reload into it instead of polling forever.
 * - `failed` — HTTP 500 of any content type (SU-12/A2): when the recovery
 *   app itself failed to build, every path answers the static error page as
 *   a 500, and that page tells the person what to do; polling it forever
 *   spins in place.
 * - `waiting` — a network error (the process is down) or the start's plain
 *   503: not back yet.
 */
export type ServerHealthAnswer =
  | { readonly kind: "serving"; readonly record: BackupRestoreStatus }
  | { readonly kind: "recovery" }
  | { readonly kind: "failed" }
  | { readonly kind: "waiting" };

export async function askServerHealth(): Promise<ServerHealthAnswer> {
  let response: Response;
  try {
    response = await apiFetch("/health", { cache: "no-store" });
  } catch {
    return { kind: "waiting" };
  }
  if (response.ok) return { kind: "serving", record: await fetchRestoreStatus() };
  if (response.status === 500) return { kind: "failed" };
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && (body as Record<string, unknown>).recovery) {
      return { kind: "recovery" };
    }
  } catch {
    // A body that is not JSON — the starting 503's own shape never hits
    // this, but a foreign answer must not throw into the poll; the
    // placeholder's own `.catch` keeps polling too.
  }
  return { kind: "waiting" };
}

/**
 * Whether a serving answer's recorded outcome differs from the one the page
 * read right after staging (RV-0b). The swap's record is written before the
 * returned server answers, so a change means THIS page's restore applied:
 * a record that was null after staging and is present now is one, and
 * `finishedAt` or `nonce` differing is one. A failed or empty read (null)
 * never is — the next poll reads again; the same finishedAt and nonce is
 * exactly the record the page already read (the re-run tail can leave it so,
 * `recordOutcomeForRerun`).
 */
export function restoreRecordChanged(baseline: BackupRestoreStatus, current: BackupRestoreStatus): boolean {
  if (current === null) return false;
  if (baseline === null) return true;
  return baseline.finishedAt !== current.finishedAt || baseline.nonce !== current.nonce;
}

/**
 * `GET /api/backup/restore/status` — the last swap's recorded outcome
 * (`backups/restore-result.json`, parsed server-side), or null when none is
 * recorded. The section reads it on mount: after the restart's reload this is
 * how the swap went — applied, rolled back, or failed with its reason. Any
 * failure or foreign body answers null — a status display, never an error
 * surface (the swap's own facts live in the server's log and on the record).
 */
export async function fetchRestoreStatus(): Promise<BackupRestoreStatus> {
  let response: Response;
  try {
    response = await apiFetch("/api/backup/restore/status");
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const status = record["status"];
  // The one structural pin over the display's fields: the status literal the
  // notice keys on. Everything else rides the server's own parse.
  if (status !== "applied" && status !== "rolled-back" && status !== "failed") return null;
  return parsed as BackupRestoreStatus;
}

// ─── Storage usage + trace cleanup ───────────────────────────────────────────

/** `GET /api/storage/usage` — throws on failure (the section draws one failed line). */
export async function fetchStorageUsage(): Promise<StorageUsageReport> {
  const response = await apiFetch("/api/storage/usage");
  if (!response.ok) throw new Error(`storage usage: HTTP ${response.status}`);
  return (await response.json()) as StorageUsageReport;
}

/** `GET /api/storage/traces/cleanup/preview` — the dry run (throws on failure). */
export async function previewTraceCleanup(scope: StorageTraceCleanupScope): Promise<TraceCleanupPreview> {
  const query =
    scope.scope === "olderThan" ? `?scope=olderThan&olderThanDays=${scope.olderThanDays}` : "?scope=all";
  const response = await apiFetch(`/api/storage/traces/cleanup/preview${query}`);
  if (!response.ok) throw new Error(`trace cleanup preview: HTTP ${response.status}`);
  return (await response.json()) as TraceCleanupPreview;
}

/**
 * `POST /api/storage/traces/cleanup` — the real run (RV-14): the body
 * carries the confirmed scope AND the preview's `previewToken`, so the
 * server deletes exactly the set the user saw. The run has one named,
 * recoverable refusal — `preview_stale`, the set changed since the preview
 * — so unlike the preview it answers the restore flow's discriminated
 * RESULT union (`{ kind: "done" } | { kind: "refused" }`, the RefusalFacts
 * shape), never a throw: a refused run is a state the block acts on
 * (refresh the preview), not an error line.
 */
export async function runTraceCleanup(
  request: TraceCleanupRunRequest,
): Promise<{ kind: "done"; result: TraceCleanupResult } | { kind: "refused"; facts: RefusalFacts }> {
  const response = await apiFetch("/api/storage/traces/cleanup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!response.ok) return { kind: "refused", facts: await refusalFacts(response) };
  return { kind: "done", result: (await response.json()) as TraceCleanupResult };
}
