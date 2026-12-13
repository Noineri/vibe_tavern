/**
 * Chunked upload staging (DATA_BACKUP_RESTORE_PLAN BR-4, wave 3.1).
 *
 * A restore upload is bigger than one request may carry: Bun's
 * `maxRequestBodySize` (default 128 MB, server-wide) also caps streamed
 * bodies and VT deliberately sets no override. So the client slices the
 * backup file, each request stays under the limit, and this module appends
 * the slices into `<dataDir>/backups/staging/<uploadId>/` — plain functions
 * over a data dir, no Hono and no database (the routes are stage C of the
 * unit; BR-5 validates what lands here).
 *
 * The flow, per the wave text:
 *   start    — the SERVER generates the upload id (`crypto.randomUUID()`) and
 *              creates the staging directory;
 *   chunk    — the request declares its offset; it is accepted only when the
 *              offset equals the staged file's current size, so a mismatch is
 *              a named rejection CARRYING the current size — that is how a
 *              client resumes from the last received byte;
 *   complete — the declared size and SHA-256 are verified against the
 *              assembled file; ANY verification failure removes the staged
 *              upload and is a named rejection, never a silent leftover;
 *   sweep    — start-up maintenance (stage C wires it): delete every DIRECT
 *              child of `backups/staging/` that no live pending-restore
 *              marker references (RV-3) and this process never began
 *              (OF-2, owner 2026-12-13: the sweep spares every upload the
 *              running process accepted — the `liveUploadIds` liveness set
 *              below — so an upload begun in the readiness-to-conversion
 *              window survives it and completes) — abandoned uploads,
 *              whatever their origin — and nothing else; never `backups/`
 *              itself, never a file directly in `backups/`, never anything
 *              outside.
 *   leftover sweep — the sibling start-up pass (CF-2): delete the restore
 *              extraction's OWN leftovers directly in `backups/` — the
 *              rollback fallback's `.tmp-restore-item-<uuid>/` and the
 *              old-marker reconcile's `.tmp-reconcile-<uuid>/` extraction
 *              roots a process death leaves holding the unpacked restore
 *              point, and the marker write's `.tmp-pending-restore.json` —
 *              and nothing else (that sweep has its own contract below).
 *
 * Data safety:
 *   - Staging lives under `backups/`, an excluded entry of the ONE inventory
 *     list (`DATA_DIR_EXCLUSIONS` — `isExcludedDataDirPath` is the single
 *     derivation), so a staged upload can never re-enter a backup. This
 *     module adds no exclusion logic of its own and never deletes anything
 *     outside `backups/staging/`.
 *   - A request-supplied id is accepted only when it matches the exact shape
 *     `crypto.randomUUID()` emits, and the check runs BEFORE any path is
 *     built from it — a request never supplies a path fragment.
 *   - The id validation is the only gate this module needs for path safety:
 *     after it, every path component is server-generated (hex and dashes).
 *
 * Named rejections carry a stable `reason` in `details` (BR-10's i18n key):
 * `invalid_upload_id`, `invalid_offset`, `empty_chunk`, `chunk_too_large`,
 * `invalid_declared_size`, `invalid_checksum`, `unknown_upload`,
 * `offset_mismatch`, `size_mismatch`, `checksum_mismatch`. RV-5b adds the
 * STORAGE family, a different KIND (`Storage` → 507 — the volume failed,
 * never the request and never a 500): `insufficient_space` — the volume
 * cannot hold the chunk (the per-append room ask, or a write that failed
 * with a no-space code); `storage_failure` — the volume failed otherwise.
 * The ONE classifier and the ONE probe live in storage-errors.ts; the
 * append's write is injectable so a test throws the system's no-space error
 * at the real boundary without filling a disk.
 *
 * The verification hash is computed ONCE at completion, streaming the
 * assembled file in bounded slices: no per-chunk hash state has to persist
 * across requests (a restart mid-upload cannot corrupt the verification),
 * at the cost of one linear read of the file at `complete`. Chunks are
 * expected from ONE client sequentially (a browser slices and uploads in
 * order); the offset check is the resume/integrity guard, not a concurrency
 * lock — VT is a single-user local server, not a multi-writer endpoint.
 */

import { mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { DomainError, conflict, unprocessable, validation } from "../../shared/errors.js";
import { STAGING_SPACE_MARGIN_BYTES, assertStagingRoom, storageErrorOrOriginal, type StatFreeBytes } from "./storage-errors.js";
import { readLiveRestoreMarker, TEMP_PENDING_RESTORE_MARKER_NAME } from "./pending-restore-marker-live.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * The per-chunk ceiling: comfortably below the runtime's 128 MB default
 * request limit (so a legal chunk can never hit it) and far above any slice
 * a browser client will send. The client's own chunk size is NOT ours to
 * fix — this only bounds one request. Exported: the contract slice derives
 * its schema limit from this one constant.
 */
export const MAX_UPLOAD_CHUNK_BYTES = 16 * 1024 * 1024;

/** The assembled archive's name inside a staging directory. */
export const STAGED_ARCHIVE_NAME = "archive.vtbackup";

/**
 * The exact shape `crypto.randomUUID()` emits — the ONLY id shape a request
 * may supply. Lowercase hex and dashes, 36 chars; anything else (path
 * fragments, separators, empty, uppercase) is refused before any path is
 * built from it.
 */
const UPLOAD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A declared SHA-256 is 64 lowercase hex characters — what every digest
 *  call (and the browser's `crypto.subtle`) emits. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Bytes read per verification step at `complete` — bounded memory on a
 *  multi-GB staged archive. */
const VERIFY_SLICE_BYTES = 1024 * 1024;

// ─── Paths ───────────────────────────────────────────────────────────────────

/**
 * The staging root: `<dataDir>/backups/staging/`. Exported for the start-up
 * sweep wiring (stage C) and the tests — never for building upload paths
 * from request data.
 */
export function backupStagingRoot(dataDir: string): string {
	return join(dataDir, "backups", "staging");
}

/**
 * The staged archive's path for a VALIDATED upload id. Callers outside this
 * module (the route layer, BR-5's validator) must only pass ids this module
 * issued or already validated — `assertUploadId` runs inside every entry
 * point that takes a request-supplied id.
 */
export function stagedUploadArchivePath(dataDir: string, uploadId: string): string {
	return join(backupStagingRoot(dataDir), uploadId, STAGED_ARCHIVE_NAME);
}

/** The id gate — BEFORE any path is built from the value. */
function assertUploadId(uploadId: string): void {
	if (!UPLOAD_ID_PATTERN.test(uploadId)) {
		// The rejected value is deliberately NOT echoed into details: it is
		// untrusted request data.
		throw validation("Upload id must be a server-issued UUID.", { reason: "invalid_upload_id" });
	}
}

/** The staged upload directory for an already-validated id. */
function stagedUploadDir(dataDir: string, uploadId: string): string {
	return join(backupStagingRoot(dataDir), uploadId);
}

/** NotFound with the stable `unknown_upload` reason (the notFound helper
 *  carries no details, so this uses the constructor directly). */
function unknownUpload(): DomainError {
	return new DomainError({
		kind: "NotFound",
		resource: "Backup upload",
		message: "No staged upload exists for this id.",
		details: { reason: "unknown_upload" },
	});
}

// ─── Start ───────────────────────────────────────────────────────────────────

export interface StagedUploadStart {
	/** The server-generated id the client echoes back on chunk/complete. */
	readonly uploadId: string;
	readonly stagingDir: string;
	/** Where the assembled archive will live once chunks arrive. */
	readonly archivePath: string;
}

/**
 * The uploads THIS process has begun: every id `startStagedUpload` issued,
 * kept for the process's whole lifetime (append-only). This set is the
 * liveness fact behind the staging sweep's spare (OF-2, owner decision
 * 2026-12-13): an upload this process accepted after readiness is never the
 * sweep's "abandoned" class — mid-chunks it is being written, verified-and-
 * completed it awaits the validator and the restore stager that consume it —
 * so the sweep spares its directory in whatever state the flow stands. The
 * flows remove their own trees (complete's mismatch removal, the restore
 * stager, the reconcile gate's finally); a client that simply vanishes
 * leaves the entry inert — the NEXT process has no entry for it, and its
 * sweep reclaims the dir exactly as every abandoned upload's today.
 */
const liveUploadIds = new Set<string>();

/**
 * Begin one staged upload: generate the id here (a request never names its
 * own upload), register it as this process's live upload (the sweep's
 * liveness spare — see `liveUploadIds`) and create the staging directory. No
 * archive file exists yet — the first chunk creates it.
 */
export async function startStagedUpload(dataDir: string): Promise<StagedUploadStart> {
	const uploadId = crypto.randomUUID();
	liveUploadIds.add(uploadId);
	const stagingDir = stagedUploadDir(dataDir, uploadId);
	await mkdir(stagingDir, { recursive: true });
	return { uploadId, stagingDir, archivePath: join(stagingDir, STAGED_ARCHIVE_NAME) };
}

// ─── Chunk ───────────────────────────────────────────────────────────────────

export interface StagedUploadProgress {
	/** The staged file's size after this chunk — the client's next offset. */
	readonly stagedBytes: number;
}

/** The append write's shape — the real boundary the default below owns and a
 *  test's no-space error rides (RV-5b). */
export type UploadChunkWrite = (archivePath: string, data: Uint8Array) => Promise<void>;

/** RV-5b's test seams for one append: the write (defaults to the real
 *  append) and the free-space probe (defaults to the ONE real probe). */
export interface AppendUploadChunkIo {
	readonly write?: UploadChunkWrite;
	readonly statFree?: StatFreeBytes;
}

/** The real append: opened in append mode, one write, always closed. */
const appendChunkBytes: UploadChunkWrite = async (archivePath, data) => {
	const handle = await open(archivePath, "a");
	try {
		await handle.writeFile(data);
	} finally {
		await handle.close();
	}
};

/**
 * Append one chunk at the declared offset. The offset is accepted only when
 * it equals the staged file's current size; a mismatch is a Conflict that
 * CARRIES the current size — the client resumes from there (a retry of an
 * already-received chunk is the normal recovery path, not an error to
 * escalate). Every gate runs before the append: id shape, offset shape,
 * non-empty payload, per-chunk ceiling, then the offset-equality check —
 * and (RV-5b) the volume is asked for the chunk's room plus the margin
 * BEFORE the write: not enough is the named `insufficient_space` refusal,
 * and a write that fails with a volume code (the disk filled mid-chunk)
 * leaves as the named storage refusal, never a raw error.
 */
export async function appendStagedUploadChunk(
	dataDir: string,
	uploadId: string,
	offset: number,
	data: Uint8Array,
	io: AppendUploadChunkIo = {},
): Promise<StagedUploadProgress> {
	assertUploadId(uploadId);
	if (!Number.isSafeInteger(offset) || offset < 0) {
		throw validation("Upload chunk offset must be a non-negative integer.", { reason: "invalid_offset" });
	}
	if (data.byteLength === 0) {
		throw validation("Upload chunk must carry bytes.", { reason: "empty_chunk" });
	}
	if (data.byteLength > MAX_UPLOAD_CHUNK_BYTES) {
		throw validation("Upload chunk exceeds the per-chunk limit.", {
			reason: "chunk_too_large",
			maxChunkBytes: MAX_UPLOAD_CHUNK_BYTES,
			receivedBytes: data.byteLength,
		});
	}
	const archivePath = stagedUploadArchivePath(dataDir, uploadId);
	const stagingDir = stagedUploadDir(dataDir, uploadId);
	const dirStat = await stat(stagingDir).catch(() => null);
	if (dirStat === null || !dirStat.isDirectory()) throw unknownUpload();
	const archiveStat = await stat(archivePath).catch(() => null);
	const currentSize = archiveStat !== null && archiveStat.isFile() ? archiveStat.size : 0;
	if (offset !== currentSize) {
		throw conflict("Upload chunk offset does not match the staged bytes.", {
			reason: "offset_mismatch",
			declaredOffset: offset,
			currentSize,
		});
	}
	// RV-5b: room before the write — a full disk answers the named refusal
	// while the staged file still ends exactly where it did.
	await assertStagingRoom({ path: stagingDir, requiredBytes: data.byteLength + STAGING_SPACE_MARGIN_BYTES, statFree: io.statFree });
	// Append mode: the offset check above IS the position guarantee (offset
	// equals the file's current size), so the bytes land exactly there.
	try {
		await (io.write ?? appendChunkBytes)(archivePath, data);
	} catch (error) {
		throw storageErrorOrOriginal(error, archivePath);
	}
	return { stagedBytes: currentSize + data.byteLength };
}

// ─── Complete ────────────────────────────────────────────────────────────────

export interface CompletedStagedUpload {
	readonly uploadId: string;
	/** The verified archive, left in place for BR-5's validation. */
	readonly archivePath: string;
	readonly size: number;
	readonly sha256: string;
}

/**
 * Verify the assembled upload against the declared size and SHA-256; on a
 * match, report it and KEEP the staged archive (validation reads it next).
 * On a size or checksum mismatch, remove the staged upload — a failed
 * verification never leaves bytes behind — and reject with the stable
 * reason. The removal is best-effort: if the delete itself fails, the
 * start-up sweep is the safety net, and the named mismatch still reaches the
 * client.
 */
export async function completeStagedUpload(
	dataDir: string,
	uploadId: string,
	expectedSize: number,
	expectedSha256: string,
): Promise<CompletedStagedUpload> {
	assertUploadId(uploadId);
	if (!Number.isSafeInteger(expectedSize) || expectedSize < 0) {
		throw validation("Declared upload size must be a non-negative integer.", { reason: "invalid_declared_size" });
	}
	if (!SHA256_PATTERN.test(expectedSha256)) {
		throw validation("Declared SHA-256 must be 64 lowercase hex characters.", { reason: "invalid_checksum" });
	}
	const stagingDir = stagedUploadDir(dataDir, uploadId);
	const dirStat = await stat(stagingDir).catch(() => null);
	if (dirStat === null || !dirStat.isDirectory()) throw unknownUpload();
	const archivePath = join(stagingDir, STAGED_ARCHIVE_NAME);
	const archiveStat = await stat(archivePath).catch(() => null);
	if (archiveStat === null || !archiveStat.isFile()) throw unknownUpload();
	if (archiveStat.size !== expectedSize) {
		await removeStagedDir(stagingDir);
		throw unprocessable("Staged upload size does not match the declared size.", {
			reason: "size_mismatch",
			stagedSize: archiveStat.size,
			declaredSize: expectedSize,
		});
	}
	let actualSha256: string;
	try {
		actualSha256 = await sha256OfFile(archivePath);
	} catch (error) {
		// RV-5b: the verification read failing at the volume (an I/O error, a
		// refused permission) is the named storage refusal — never a raw 500.
		// The staged upload is left for the sweep: the mismatch removals
		// below are for VERIFIED-wrong bytes, not for a volume that would not
		// let us read them.
		throw storageErrorOrOriginal(error, archivePath);
	}
	if (actualSha256 !== expectedSha256) {
		await removeStagedDir(stagingDir);
		throw unprocessable("Staged upload SHA-256 does not match the declared checksum.", {
			reason: "checksum_mismatch",
			declaredSha256: expectedSha256,
			actualSha256,
		});
	}
	return { uploadId, archivePath, size: archiveStat.size, sha256: actualSha256 };
}

/** Best-effort removal of one staging directory: the sweep owns leftovers,
 *  so a failed delete here must not mask the named mismatch. */
async function removeStagedDir(stagingDir: string): Promise<void> {
	try {
		await rm(stagingDir, { recursive: true, force: true });
	} catch {
		// Best-effort: the start-up sweep removes the directory later.
	}
}

/** SHA-256 of a file, read in bounded slices — never the whole archive in
 *  memory (staged backups are sized in the hundreds of megabytes). Exported
 *  for the swap's completion verification (RV-2), which compares an item's
 *  target bytes against its staged copy's digest — the ONE file-hash
 *  derivation, never a second one. */
export async function sha256OfFile(path: string): Promise<string> {
	const handle = await open(path, "r");
	try {
		const hasher = new Bun.CryptoHasher("sha256");
		const buffer = new Uint8Array(VERIFY_SLICE_BYTES);
		for (;;) {
			const read = await handle.read(buffer, 0, buffer.byteLength, null);
			if (read.bytesRead === 0) break;
			hasher.update(buffer.subarray(0, read.bytesRead));
		}
		return hasher.digest("hex");
	} finally {
		await handle.close();
	}
}

// ─── Start-up sweep ──────────────────────────────────────────────────────────

export interface SweptStaging {
	/** The names removed (sorted — readdir order is not deterministic). */
	readonly removedUploadIds: readonly string[];
}

/**
 * What a live marker spares from the sweep, derived ONCE from the liveness
 * reader's answer (the ONE reading of the marker file — never a second one
 * here): `spareAll` for a live marker whose references cannot be read (the
 * need is unknown, never proven absent), `childName` for a marker whose
 * extraction lies under this staging root (the FIRST segment after
 * `backups/staging/` — the upload dir the marker's extraction lives inside;
 * a deeper path still names that dir), and nothing for a resolved marker or
 * one that references no staging child. Comparison is by exact dirent name:
 * a path segment that spells traversal or the empty string matches no
 * readdir entry, so a crafted marker spares nothing it does not truly name.
 */
async function sparedStagingChild(dataDir: string): Promise<{ readonly spareAll: boolean; readonly childName: string | null }> {
	const live = await readLiveRestoreMarker(dataDir);
	if (live === null) return { spareAll: false, childName: null };
	if (live.extractionDir === null) return { spareAll: true, childName: null };
	const segments = live.extractionDir.split("/");
	if (segments.length < 3 || segments[0] !== "backups" || segments[1] !== "staging") {
		return { spareAll: false, childName: null };
	}
	return { spareAll: false, childName: segments[2] ?? null };
}

/**
 * Delete every DIRECT child of `backups/staging/` that neither a live
 * pending-restore marker references (RV-3: the next start's swap consumes
 * the staged extraction a kept marker names; a live marker this reader
 * cannot read spares EVERYTHING) nor this very process began (OF-2, owner
 * decision 2026-12-13: an upload accepted after readiness survives the
 * sweep — the spare is the `liveUploadIds` liveness set, and an upload
 * still standing in staging when the sweep runs is either mid-chunks or
 * verified and awaiting the validator that consumes it) — abandoned
 * staging directories and any stray file that ended up there — and NOTHING
 * else: never `backups/` itself, never a file directly in `backups/` (the
 * updater's `pre-update-*.db`, the automatic `auto-*.vtbackup`, `.tmp-*`
 * snapshots), never anything outside. A RESOLVED marker (carrying a
 * finished-outcome record) spares nothing — the swap it recorded can never
 * run again, and the sweep is the cleanup tail of exactly that record. An
 * absent staging root is a no-op that creates nothing (only a first upload
 * start creates it). Removal failures propagate: the start-up wiring's
 * never-fail-boot contract (stage C) catches and logs them.
 */
export async function sweepStagedUploads(dataDir: string): Promise<SweptStaging> {
	const stagingRoot = backupStagingRoot(dataDir);
	const rootStat = await stat(stagingRoot).catch(() => null);
	if (rootStat === null || !rootStat.isDirectory()) return { removedUploadIds: [] };
	const spare = await sparedStagingChild(dataDir);
	const dirents = await readdir(stagingRoot, { withFileTypes: true });
	const children = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const removed: string[] = [];
	for (const child of children) {
		// The liveness spare is an exact-name match against the ids THIS
		// process issued — a leftover from an earlier process has no entry
		// here and stays the abandoned class the sweep exists for.
		if (spare.spareAll || child.name === spare.childName || liveUploadIds.has(child.name)) continue;
		await rm(join(stagingRoot, child.name), { recursive: true, force: true });
		removed.push(child.name);
	}
	return { removedUploadIds: removed };
}

// ─── The restore extraction's leftover sweep (CF-2) ──────────────────────────

/**
 * The rollback fallback's extraction temp-root prefix — the `.tmp-` folder
 * directly in `backups/` that `restoreItemFromRestorePoint`
 * (pending-restore-rollback.ts) extracts the restore point into before it
 * renames the item into place. A process death mid-extraction leaves the
 * folder behind holding an unpacked copy of the whole install; ONE
 * derivation here, shared by the producer and the leftover sweep below, so
 * the shapes can never drift apart.
 */
export const RESTORE_ITEM_TEMP_PREFIX = ".tmp-restore-item-";

/**
 * The old-marker reconcile's evidence temp-root prefix — the `.tmp-` folder
 * directly in `backups/` that `ensureRestorePointExtracted`
 * (pending-restore-reconcile.ts) lazily extracts the restore point into for
 * the ambiguous unjournaled state's byte comparison. Same leftover class,
 * same single derivation.
 */
export const RECONCILE_EVIDENCE_TEMP_PREFIX = ".tmp-reconcile-";

/** The rollback fallback's extraction root for one run — a fresh UUID per
 *  use, directly in `backups/` (the producers' former hand-built idiom). */
export function restoreItemTempRoot(dataDir: string): string {
	return join(dataDir, "backups", `${RESTORE_ITEM_TEMP_PREFIX}${crypto.randomUUID()}`);
}

/** The reconcile's evidence extraction root for one run — same idiom. */
export function reconcileEvidenceTempRoot(dataDir: string): string {
	return join(dataDir, "backups", `${RECONCILE_EVIDENCE_TEMP_PREFIX}${crypto.randomUUID()}`);
}

export interface SweptRestoreLeftovers {
	/** The names removed, directly in `backups/` (sorted — readdir order is
	 *  not deterministic). */
	readonly removedNames: readonly string[];
}

/**
 * Whether a dirent of `backups/` is one of the restore extraction's
 * leftovers: the marker write's temp file (the exact `writeFileAtomic`
 * source name — never anything derived from it), or an extraction temp root
 * — EITHER prefix followed by EXACTLY a `crypto.randomUUID()`-shaped
 * suffix. The UUID requirement is the over-reach guard: a user folder that
 * merely carries the prefix (`.tmp-restore-item-not-a-uuid`) matches
 * nothing, and a path segment that spells traversal can never match a
 * readdir entry at all.
 */
function isRestoreExtractionLeftoverName(name: string): boolean {
	if (name === TEMP_PENDING_RESTORE_MARKER_NAME) return true;
	for (const prefix of [RESTORE_ITEM_TEMP_PREFIX, RECONCILE_EVIDENCE_TEMP_PREFIX]) {
		if (name.startsWith(prefix) && UPLOAD_ID_PATTERN.test(name.slice(prefix.length))) return true;
	}
	return false;
}

/**
 * Delete the restore extraction's OWN leftovers — the temporary folders and
 * file a process death during a restore-point extraction leaves directly in
 * `backups/` (CF-2; the archive they were extracted from always remains, so
 * a leftover is never the only copy of anything) — and NOTHING else:
 *  - `.tmp-restore-item-<uuid>/` — the rollback fallback's extraction
 *    (pending-restore-rollback.ts);
 *  - `.tmp-reconcile-<uuid>/` — the old-marker reconcile's evidence
 *    extraction (pending-restore-reconcile.ts);
 *  - `.tmp-pending-restore.json` — the marker write's atomic-write source
 *    (restore-service.ts's writeMarker).
 * Every other child survives untouched — the restore points, the
 * `replaced-<stamp>` prior installs, the automatic and pre-update
 * snapshots, the OTHER flow's `.tmp-vtbackup-*.db` temp snapshot, the live
 * or set-aside marker, the recorded outcome, and the whole `backups/
 * staging/` tree (the staging sweep's domain, above). No live-marker spare
 * logic of its own: the wiring schedules this sweep in the awaited boot
 * section BETWEEN the swap hook and the store open (server-runtime.ts) — a
 * live marker's boot refuses before this pass exists (everything a pending
 * restore still needs is never reached), and the marker gate refuses any
 * restorePoint that is not a `pre-restore-*` name, so no live marker can
 * reference a leftover-shaped name at all. A leftover-shaped entry that is
 * a SYMLINK is removed as a link (rm never follows one) — a link at these
 * names is planted, never produced. Removal failures propagate: the
 * start-up wiring's never-fail-boot contract catches and logs them.
 * An absent `backups/` is a no-op that creates nothing.
 */
export async function sweepRestoreExtractionLeftovers(dataDir: string): Promise<SweptRestoreLeftovers> {
	const backupsDir = join(dataDir, "backups");
	const dirents = await readdir(backupsDir, { withFileTypes: true }).catch(() => null);
	if (dirents === null) return { removedNames: [] };
	const children = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	const removed: string[] = [];
	for (const child of children) {
		if (!isRestoreExtractionLeftoverName(child.name)) continue;
		await rm(join(backupsDir, child.name), { recursive: true, force: true });
		removed.push(child.name);
	}
	return { removedNames: removed };
}
