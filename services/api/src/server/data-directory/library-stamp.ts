/**
 * The library stamp (DS-3 of the data-directory switch plan) — DS-2's
 * identity contract made durable INSIDE the confirmed library
 * (selection-store.ts's header names the confirming operations; the
 * first-use transaction is the first writer). The confirming operation
 * stamps the minted libraryToken into the library, and a later check
 * (DS-8, before any return) re-reads it and compares — a missing library,
 * or a different volume mounted under the same drive letter, has no
 * matching stamp and is never silently treated as the confirmed library.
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
	return { formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken };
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

/**
 * Stamp the token inside the library. The library directory is created when
 * absent (a fresh library's first durable write can be this one), and the
 * write is atomic — a crash mid-write leaves the previous stamp or no
 * stamp, never a torn one. A re-run over the same library overwrites the
 * stamp: the re-run owns the whole transaction that calls this
 * (first-use.ts's re-entry), and its record carries the new token.
 */
export async function writeLibraryStamp(dataDir: string, libraryToken: string): Promise<void> {
	if (!UUID_PATTERN.test(libraryToken)) {
		throw validation("a library stamp's token must be a UUID", {
			reason: "invalid_library_token",
			libraryToken,
		});
	}
	const stampPath = libraryStampPath(dataDir);
	await mkdir(dataDir, { recursive: true });
	const stamp = `${JSON.stringify({ formatVersion: LIBRARY_STAMP_FORMAT_VERSION, libraryToken }, null, 2)}\n`;
	await writeFileAtomic(selectionTempPath(stampPath), stampPath, stamp);
}
