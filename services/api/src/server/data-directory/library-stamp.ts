/**
 * The library stamp (DS-3 of the data-directory switch plan) — the
 * LIBRARY's own identity made durable INSIDE the library
 * (selection-store.ts's header names the confirming operations; the
 * first-use transaction is the first writer). The token is the library's
 * stable ID, not an install's state: two installs may open ONE library in
 * turn — today the installer, npm and a legacy ZIP all resolve the same
 * per-user default, and DS-14 offers connecting in place to that library
 * from a ZIP — so the confirming operation READS the library's stamp and
 * reuses its token wherever one is readable (a resume keeps the token the
 * crashed run wrote; a second install confirming the same library records
 * the first one's token), and mints-and-stamps a token only where the
 * library has none — absent, unreadable, or not a stamp this build reads.
 * A stamp of a NEWER format version is never overwritten by this build,
 * and its token is read when its shape is valid; where its shape is not,
 * the confirming operation refuses loudly rather than re-stamp another
 * build's file. A later check (DS-8, before any return) re-reads the
 * stamp and compares — a missing library, or a different volume mounted
 * under the same drive letter, has no matching stamp and is never silently
 * treated as the confirmed library.
 *
 * Two readers, two policies, one file (the reason both parse): the STRICT
 * reader (parseLibraryStamp / readLibraryStamp — the comparison DS-8
 * makes) judges the version before the shape and refuses a newer version
 * as such, never interpreting it; the CONFIRMATION reader
 * (parseLibraryStampIdentity / readLibraryIdentity) answers what identity
 * a confirming operation records for this library — it reuses a newer
 * version's token when the shape is valid (the library's ID outlives the
 * build that stamped it) and never writes over it.
 *
 * The stamp also names the app version (DS-3b of the data-directory switch
 * plan): `appVersion` beside the token — the version of the Vibe Tavern
 * that LAST wrote the stamp. It is written by every mint, by the copy's
 * publication, and refreshed in place (`refreshLibraryStampVersion`)
 * when a boot opens the confirmed library for writing by a version the
 * stamp does not name. The field is optional at format version 1
 * (unchanged): a stamp written without it reads as `appVersion: null`, a
 * stamp with it stays readable, and a newer format version's fields are
 * never interpreted (the token carve-out below is the only cross-version
 * read).
 *
 * The stamp TRAVELS with the library — a copy or a portable clone carries
 * it, because it is the library's identity, not an install's state. That
 * is why it is deliberately NOT on DATA_DIR_EXCLUSIONS while the
 * package-only seed (fresh-install-seed.ts) is.
 *
 * Plain JSON, never SQLite: opening a WAL database creates sidecars beside
 * it (the reason domain/backup/backup-db-inspect.ts works through temp
 * copies), and the stamp must be writable at boot, before any store opens.
 * Paths and identity facts only — never a credential, never a key.
 *
 * Atomic like every durable write: the ONE atomic write
 * (`writeFileAtomic` from `@vibe-tavern/db`), the temp name from the
 * selection store's ONE derivation (`selectionTempPath` — beside the
 * target, unique per write; under the data dir its `.tmp-` prefix is
 * already on DATA_DIR_EXCLUSIONS, so an orphaned temp never rides a
 * backup). POSIX permissions follow the containing library's own — the
 * stamp is library content, not per-user bootstrap state.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "@vibe-tavern/db";
import { validation } from "../../shared/errors.js";
import { UUID_PATTERN, selectionTempPath } from "./selection-store.js";

export const LIBRARY_STAMP_FORMAT_VERSION = 1;

export const LIBRARY_STAMP_FILENAME = ".vibe-tavern-library-stamp.json";

export interface LibraryStamp {
	readonly formatVersion: typeof LIBRARY_STAMP_FORMAT_VERSION;
	/** The confirmed library's token — the same UUID as the selection
	 *  record's activeIdentity.libraryToken at the moment of confirmation. */
	readonly libraryToken: string;
	/** The app version of the Vibe Tavern that last wrote this stamp
	 *  (DS-3b) — null when the stamp carries no field (a pre-DS-3b stamp,
	 *  or a non-string value: the fact is display metadata, never a gate). */
	readonly appVersion: string | null;
}

/** The stamp's app-version fact, read leniently: a non-empty string
 *  answers itself; anything else — the field absent (a pre-DS-3b stamp),
 *  empty, or not a string — answers null. ONE extraction for both
 *  readers. */
function stampAppVersionOf(raw: Record<string, unknown>): string | null {
	const value = raw["appVersion"];
	return typeof value === "string" && value.length > 0 ? value : null;
}

function isJsonObject(raw: unknown): raw is Record<string, unknown> {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/**
 * Validate untrusted stamp JSON — the record's own discipline: the version
 * is judged before the shape (a newer version is a newer Vibe Tavern's
 * stamp, refused as such, never interpreted), and the token is the ONE
 * UUID shape (selection-store.ts's pattern).
 */
export function parseLibraryStamp(raw: unknown): LibraryStamp | null {
	if (!isJsonObject(raw)) return null;
	const formatVersion = raw["formatVersion"];
	if (typeof formatVersion !== "number" || !Number.isInteger(formatVersion)) return null;
	if (formatVersion !== LIBRARY_STAMP_FORMAT_VERSION) return null;
	const libraryToken = raw["libraryToken"];
	if (typeof libraryToken !== "string" || !UUID_PATTERN.test(libraryToken)) return null;
	return { formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken, appVersion: stampAppVersionOf(raw) };
}

export function libraryStampPath(dataDir: string): string {
	return join(dataDir, LIBRARY_STAMP_FILENAME);
}

/** The disk's truth for the stamp: null when absent, unreadable, or not a
 *  stamp this build accepts — never a throw (the marker reader's
 *  discipline; a rejected stamp is a missing one to the comparison that
 *  reads it). */
export async function readLibraryStamp(dataDir: string): Promise<LibraryStamp | null> {
	const raw = await Bun.file(libraryStampPath(dataDir)).text().catch(() => null);
	if (raw === null) return null;
	try {
		return parseLibraryStamp(JSON.parse(raw));
	} catch {
		return null;
	}
}

/** The confirmation path's read — what identity a confirming operation
 *  records for THIS library (the module header's stable-ID contract):
 *  `reusable` wherever the stamp's token is readable; `none` where the
 *  library has no valid stamp — absent, unreadable, or not a stamp this
 *  build reads — the one case a confirmation mints and stamps;
 *  `newer-unreadable` for a newer format version whose token shape is
 *  invalid — never overwritten and never minted over, so the confirming
 *  operation refuses rather than re-stamp another build's file. */
export type LibraryIdentityRead =
	| {
			readonly status: "reusable";
			readonly libraryToken: string;
			/** The stamp's app version — read for THIS build's own format
			 *  version only; a newer format version's fields are never
			 *  interpreted (the token is the carve-out's only read), so its
			 *  answer is null here. */
			readonly appVersion: string | null;
	  }
	| { readonly status: "none" }
	| { readonly status: "newer-unreadable" };

/** The confirmation path's parse — the strict parser's judgment for this
 *  build's own version (ONE place decides what a valid v1 stamp is), plus
 *  the newer-version carve-out on top: a newer format version's token is
 *  read when its shape is valid, and its file never overwritten;
 *  everything else is the mint set. */
export function parseLibraryStampIdentity(raw: unknown): LibraryIdentityRead {
	const strict = parseLibraryStamp(raw);
	if (strict !== null) return { status: "reusable", libraryToken: strict.libraryToken, appVersion: strict.appVersion };
	if (!isJsonObject(raw)) return { status: "none" };
	const formatVersion = raw["formatVersion"];
	if (typeof formatVersion !== "number" || !Number.isInteger(formatVersion)) return { status: "none" };
	if (formatVersion <= LIBRARY_STAMP_FORMAT_VERSION) return { status: "none" };
	const libraryToken = raw["libraryToken"];
	if (typeof libraryToken !== "string" || !UUID_PATTERN.test(libraryToken)) {
		return { status: "newer-unreadable" };
	}
	// The newer format's TOKEN is the carve-out's only read — its other
	// fields belong to a format this build does not know; never interpreted.
	return { status: "reusable", libraryToken, appVersion: null };
}

/** The disk's truth for the CONFIRMATION path — the marker reader's
 *  discipline again (never a throw for any file content or read error):
 *  the stamp file's identity answer. */
export async function readLibraryIdentity(dataDir: string): Promise<LibraryIdentityRead> {
	const raw = await Bun.file(libraryStampPath(dataDir)).text().catch(() => null);
	if (raw === null) return { status: "none" };
	try {
		return parseLibraryStampIdentity(JSON.parse(raw));
	} catch {
		return { status: "none" };
	}
}

/**
 * Stamp the token inside the library — the MINT path's own write: the
 * confirming operation calls this only where the library has no valid
 * identity (the module header's contract), so what it replaces is absent,
 * unreadable, or not a stamp this build reads — never another install's
 * valid stamp and never a newer format version's file. The library
 * directory is created when absent (a fresh library's first durable write
 * can be this one), and the write is atomic — a crash mid-write leaves the
 * previous bytes or no stamp, never a torn one.
 *
 * `appVersion` (DS-3b) rides beside the token when the caller names it —
 * every production writer passes the ONE accessor's answer
 * (`getCurrentVersion`); without it the bytes are the pre-DS-3b shape,
 * whose absent field reads as null.
 */
export async function writeLibraryStamp(dataDir: string, libraryToken: string, appVersion?: string): Promise<void> {
	if (!UUID_PATTERN.test(libraryToken)) {
		throw validation("a library stamp's token must be a UUID", {
			reason: "invalid_library_token",
			libraryToken,
		});
	}
	const stampPath = libraryStampPath(dataDir);
	await mkdir(dataDir, { recursive: true });
	const stamp = `${JSON.stringify(
		appVersion === undefined
			? { formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken }
			: { formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken, appVersion },
		null,
		2,
	)}\n`;
	await writeFileAtomic(selectionTempPath(stampPath), stampPath, stamp);
}

/**
 * The open-for-writing refresh (DS-3b): a boot that opens the confirmed
 * library for writing rewrites a stamp that names another version — or no
 * version at all (a pre-DS-3b stamp) — with the running version, the
 * token never changing, through the ONE atomic write. An absent or
 * unreadable stamp answers false (nothing this build refreshes); a NEWER
 * format version answers false without a write (the strict reader refuses
 * it — never overwritten, the module header's law). A failed write
 * propagates: the caller owns the never-blocks rule (the boot pass catches
 * and logs it — the version fact is never worth a refused start).
 */
export async function refreshLibraryStampVersion(dataDir: string, runningVersion: string): Promise<boolean> {
	const stamp = await readLibraryStamp(dataDir);
	if (stamp === null || stamp.appVersion === runningVersion) return false;
	await writeLibraryStamp(dataDir, stamp.libraryToken, runningVersion);
	return true;
}
