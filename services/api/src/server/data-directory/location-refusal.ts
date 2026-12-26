/**
 * The boot's typed location refusals (DS-8 of the data-directory switch
 * plan) — the named states a resolution refuses on, parallel to
 * boot-resolution.ts's DataRootUnresolvedError (the two states wave 4's
 * first-use screens own). A leaf by design: first-use.ts (the durable
 * transaction, the resume gate), boot-resolution.ts (the vocabulary's
 * re-export) and the startup pass (startup-data-location.ts, the errno
 * family) all read it without a cycle — first-use must not import
 * boot-resolution, which imports first-use.
 *
 * Where each code is minted:
 *   `location_missing`   — the resume whose library is gone (first-use.ts:
 *                           the in-flight record names a location that
 *                           holds neither a stamp nor the db marker — the
 *                           re-creating stamp write never runs) and the
 *                           startup pass's availability probe.
 *   `settings_unwritable`— the first-use transaction's RECORD write was
 *                           refused at the settings location (the ZIP's
 *                           read-only program folder becomes the
 *                           per-user fallback in the wiring; every other
 *                           channel answers the named state).
 *   `library_unwritable` — the transaction's STAMP write was refused at
 *                           the library's own location — a write-locked
 *                           drive, a named recovery state with no blank
 *                           database opened.
 *
 * The messages carry the one-writer phrases the startup classifier maps
 * (startup-failure.ts): `location_missing` and `library_unwritable` name
 * their causes directly; `settings_unwritable` quotes the OS refusal, so
 * the existing access-denied family classifies it — its
 * owner-agreed sentence is a station question, never invented here.
 * Facts only — paths and codes; the interface's sentences are agreed with
 * the owner before wave 4.
 */

/** The stable codes of the boot's typed location refusals. */
export type LocationRefusalCode = "location_missing" | "settings_unwritable" | "library_unwritable";

/** The refusal's facts — the resolution's own paths, never re-derived by
 *  the consumer (the entry point builds the refused boot's recovery
 *  actions from them). */
export interface LocationRefusalFacts {
	/** The library the boot was resolving toward. */
	readonly dataDir: string;
	/** The settings file the record lives at — the write target that was
	 *  refused, where a write was. */
	readonly settingsFile: string;
}

/** The typed refusal — thrown by the resolution's own steps, caught by the
 *  entry points (a named state through server/recovery-app.ts, never a
 *  raw crash) and by the rollback CLI's soft answer. */
export class DataLocationRefusedError extends Error {
	constructor(readonly code: LocationRefusalCode, readonly facts: LocationRefusalFacts, message: string) {
		super(message);
		this.name = "DataLocationRefusedError";
	}
}

/** The errno family that means a refused ACCESS — the ONE derivation (the
 *  startup pass's probe, the first-use transaction's write classification
 *  and the corrections' "a location that cannot be written" all read the
 *  same three codes), distinct from ENOENT, which is absence. */
export function isAccessRefusalCode(code: string | undefined): boolean {
	return code === "EACCES" || code === "EPERM" || code === "EROFS";
}

/** The typed refusal for a refused RECORD write at the settings location —
 *  the message quotes the OS refusal (the access-denied family classifies
 *  it); anything that is not an access-class errno passes through
 *  untouched (the store's own typed conflicts are not environment
 *  failures). */
export function settingsWriteRefusal(error: unknown, facts: LocationRefusalFacts): unknown {
	const err = error as NodeJS.ErrnoException;
	if (!isAccessRefusalCode(err?.code)) return error;
	return new DataLocationRefusedError(
		"settings_unwritable",
		facts,
		`the location settings could not be written — ${facts.settingsFile} refused the write (${err.code}: ${err.message}); nothing was initialized`,
	);
}

/** The typed refusal for a refused STAMP write at the library's own
 *  location — the write-locked drive state; the message carries the
 *  one-writer phrase the classifier maps to `location_unwritable`. */
export function libraryWriteRefusal(error: unknown, facts: LocationRefusalFacts): unknown {
	const err = error as NodeJS.ErrnoException;
	if (!isAccessRefusalCode(err?.code)) return error;
	return new DataLocationRefusedError(
		"library_unwritable",
		facts,
		`the data location cannot be written to — the library's stamp could not be written at ${facts.dataDir} (${err.code}: ${err.message}); no blank library was opened`,
	);
}
