/**
 * The staging boundary's storage-error vocabulary (DATA_BACKUP_RESTORE_PLAN
 * wave 9 item 5, second half — RV-5b). A staging that cannot hold its work
 * on the volume — a full disk, a denied permission, an I/O error — is a
 * NAMED refusal that says so, never an unnamed 500 and never the archive's
 * fault: the malformed-archive refusals (corrupt_archive and friends) are a
 * different family, and the two must never be confused.
 *
 * Two answers live here:
 *   - {@link classifyStorageFailure} — the ONE classifier of raw file-system
 *     errors at the staging boundary. A raw error whose system `code` names a
 *     volume failure becomes a `DomainError` of the `Storage` kind carrying
 *     the stable reason and the system code in its details; everything else
 *     answers null and stays exactly what it was (an already-named
 *     DomainError is never re-classified, and an unknown code is not ours to
 *     name — the caller's existing mapping keeps it).
 *   - {@link assertStagingRoom} — the ONE free-space ask. Every heavy step of
 *     a staging asks the volume for its bytes plus the margin BEFORE its
 *     first write: {@link statFreeBytes} is the real probe (node's `statfs`,
 *     verified on the installed Bun 1.4.4), injected as a seam so a test
 *     answers "not enough" without touching a disk. A probe that cannot
 *     answer never refuses — the need is unknown, never proven absent; a
 *     write that then fails is classified at the boundary into the same
 *     vocabulary.
 *
 * The margin is deliberately small: a refusal that was not inevitable blocks
 * a repair (the owner's rule of 2026-12-12 — the user is never blocked from
 * trying to repair an install). It guards filesystem slack and the step's
 * own sidecars, nothing more.
 *
 * Stable refusal reasons in `details.reason` (RV-13 owns the interface's
 * sentences for them): `insufficient_space` — the volume cannot hold the
 * step (the room ask's answer, or a write that failed with a no-space or
 * quota code); `storage_failure` — the volume failed otherwise (a denied
 * permission, a read-only mount, an I/O error, file-handle exhaustion).
 * Both carry the system `code` in `details` when one exists.
 */

import { statfs } from "node:fs/promises";
import { dirname } from "node:path";
import { DomainError } from "../../shared/errors.js";

// ─── The classifier ──────────────────────────────────────────────────────────

/** The stable reason a named storage refusal carries in `details.reason`. */
export type StorageFailureReason = "insufficient_space" | "storage_failure";

/** The system codes that mean THE VOLUME failed, mapped to their reason.
 *  Outside this table an error is not ours to name: an archive fault stays
 *  the archive fault, an unknown code stays the caller's mapping's problem.
 *  `EBUSY` is deliberately absent — the Windows handle-linger the rename
 *  retries own, not a volume failure. */
const REASON_BY_STORAGE_CODE: Readonly<Record<string, StorageFailureReason>> = {
	ENOSPC: "insufficient_space",
	EDQUOT: "insufficient_space",
	EFBIG: "insufficient_space",
	EACCES: "storage_failure",
	EPERM: "storage_failure",
	EROFS: "storage_failure",
	EIO: "storage_failure",
	EMFILE: "storage_failure",
	ENFILE: "storage_failure",
} as const;

/**
 * The ONE classifier of raw file-system errors at the staging boundary: a
 * volume failure becomes the named `Storage` DomainError (with the stable
 * reason and the system code in its details); anything else — a plain
 * error, an unknown code, an already-named DomainError — answers null and
 * the caller keeps its own handling. `path`, when known, rides the details.
 */
export function classifyStorageFailure(error: unknown, path?: string): DomainError | null {
	if (error instanceof DomainError) return null;
	const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
	if (typeof code !== "string") return null;
	const reason = REASON_BY_STORAGE_CODE[code];
	if (reason === undefined) return null;
	return new DomainError({
		kind: "Storage",
		message: reason === "insufficient_space" ? `Not enough room on the volume for this staging step (${code}).` : `A storage failure stopped this staging step (${code}).`,
		details: { reason, code, ...(path !== undefined ? { path } : {}) },
	});
}

/**
 * The boundary idiom: rethrow the error as-is unless it is a volume failure,
 * which leaves as the named storage refusal. `throw classifyStorageFailure(error, path) ?? error`.
 */
export function storageErrorOrOriginal(error: unknown, path?: string): unknown {
	return classifyStorageFailure(error, path) ?? error;
}

// ─── The free-space ask ──────────────────────────────────────────────────────

/** The free-space probe's shape: free bytes answerable for `path`'s volume. */
export type StatFreeBytes = (path: string) => Promise<number>;

/**
 * The ONE real probe: node's `statfs` — `bavail * bsize` is the volume's
 * free space for unprivileged writers. Verified against the installed Bun
 * (1.4.4) before this module was written; Bun answers `node:fs/promises`
 * `statfs` with the volume's real numbers.
 *
 * A destination folder usually does not exist yet (a move, a connect or a
 * portable preview names the folder the copy will create), and `statfs`
 * refuses a missing path with ENOENT — so the probe walks up to the
 * NEAREST EXISTING ANCESTOR (DS-17, the owner's decision of 2026-12-28)
 * and answers that folder's numbers: the volume the new folder will be
 * created on. `statfs` answers a file's path with the file's volume the
 * same way, so a nearest existing "ancestor" that is a FILE answers its
 * volume too — a folder cannot be created under a file and that failure
 * surfaces later as the copy's own error; the probe's only job is the
 * volume's bytes. The walk uses the running platform's `dirname` (on
 * Windows the drive letter and UNC shares terminate it). Only a MISSING
 * path walks: ENOENT, and POSIX's ENOTDIR for a path that runs through a
 * plain file (Windows answers that same walk ENOENT — both mean "nothing
 * answers here; ask the parent"); every other refusal (a denied
 * permission, an I/O error) is the probe's answer and keeps the caller's
 * "cannot answer" handling. A blank path and a path whose every ancestor
 * is missing (an unmounted volume's root) stay refusals — there is no
 * volume to ask.
 */
export const statFreeBytes = async (path: string, probe: (path: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }> = statfs): Promise<number> => {
	if (path === "") throw new Error("the free-space probe needs a path to ask");
	let candidate = path;
	for (;;) {
		try {
			const stats = await probe(candidate);
			return Number(stats.bavail) * Number(stats.bsize);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
			// ENOENT — the path is missing; ENOTDIR (POSIX) — the path runs
			// through a plain file, so no volume answers for it either. Both
			// walk up to the nearest existing ancestor (possibly the file
			// itself); anything else is the probe's answer.
			if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
		}
		const parent = dirname(candidate);
		if (parent === candidate) {
			// Even the volume root is missing — no volume answers for this
			// path. Keep the refusal; the caller proceeds unprobed.
			throw new Error(`the free-space probe found no existing ancestor of ${path}`);
		}
		candidate = parent;
	}
};

/**
 * The margin every room ask adds to its bytes: filesystem slack and the
 * step's own sidecars, nothing more. Deliberately SMALL — a refusal that
 * was not inevitable blocks a repair (the owner's rule of 2026-12-12).
 * Pinned by staging-storage-errors.test.ts so a "safer-feeling" growth is a
 * deliberate decision.
 */
export const STAGING_SPACE_MARGIN_BYTES = 16 * 1024 * 1024;

/**
 * Ask the volume for `requiredBytes` before a heavy staging step writes its
 * first byte. Not enough room is the named `insufficient_space` refusal
 * carrying both sides of the comparison — before anything is written. A
 * probe that cannot answer does NOT refuse (the need is unknown, never
 * proven absent): the failure is warned, and a write that then fails is
 * classified at the boundary into the same named vocabulary. `statFree` is
 * the seam — production uses the default probe; a test answers "not
 * enough".
 */
export async function assertStagingRoom(input: {
	/** A directory on the volume the step writes to (any existing path on it answers the same numbers). */
	readonly path: string;
	readonly requiredBytes: number;
	readonly statFree?: StatFreeBytes;
}): Promise<void> {
	let freeBytes: number;
	try {
		freeBytes = await (input.statFree ?? statFreeBytes)(input.path);
	} catch (error) {
		console.warn(`[backup] the free-space probe could not answer for ${input.path} — the staging step proceeds unprobed (${error instanceof Error ? error.message : String(error)})`);
		return;
	}
	if (freeBytes < input.requiredBytes) {
		throw new DomainError({
			kind: "Storage",
			message: `Not enough room on the volume for this staging step: ${input.requiredBytes} bytes needed, ${freeBytes} free.`,
			details: { reason: "insufficient_space", requiredBytes: input.requiredBytes, freeBytes, path: input.path },
		});
	}
}
