/**
 * The location selection store (DS-2 of the data-directory switch plan) — the
 * ONE record that says which library this install works in. It lives OUTSIDE
 * the movable tree, at the location policy's `settingsFile` answer
 * (`resolveLocationPolicy(...).settingsFile` — the per-user
 * `VibeTavernLocation/<channel>.json` for the installed channels, the
 * protected `<programDir>/.vibe-tavern-location.json` for the ZIP channel):
 * every API here TAKES the settings path as an argument and never derives
 * it — the policy is the one derivation, so bootstrap state stays separate
 * from library contents (nothing here writes inside any data folder), and
 * opening another install's data folder can never even see this install's
 * pending operation.
 *
 * The record carries the plan's fields: an active location, the last
 * confirmed identity of that location, an optional pending choice, a previous
 * working location, and an operation ID — the operation ID lives INSIDE the
 * pending choice, because a pending choice is inert without the operation
 * that staged it: read never promotes a pending into the active location,
 * and apply/cancel verify the operation ID before touching anything, so
 * another install's or a stale operation's pending is refused, never
 * followed. The previous working location carries its own identity for the
 * same reason — DS-8 re-reads a library's stamp and compares before any
 * RETURN to it.
 *
 * What "identity" is made of (a code decision of DS-2; paths and identity
 * facts only — never a credential, never a key): the LIBRARY's own stable
 * token (a UUID) plus the `confirmedAt` instant of the confirmation that
 * recorded it. The token is minted (`mintLibraryIdentity`) only where the
 * library has none, and read from the library's stamp and reused
 * (`identityForLibraryToken`) by every later confirmation — two installs
 * may open ONE library in turn (today the installer, npm and a legacy ZIP
 * all resolve the same per-user default, and DS-14 offers connecting in
 * place to that library from a ZIP), so no confirmation may replace
 * another install's token, or the later check would refuse the first
 * install its own library. The operation that CONFIRMS a location (DS-3's
 * first-use transaction, DS-7's verified copy, DS-8's apply) records the
 * library's OWN token — library-stamp.ts's header carries the stamp's
 * contract, including the newer-version carve-out; a later check re-reads
 * the library's stamp and compares — a missing library, or a different
 * volume mounted under the same drive letter, has no matching stamp and is
 * never silently treated as the confirmed library. `confirmedAt` is
 * provenance for display, never a comparison fact.
 *
 * `completedInitialization` is tracked separately from a first launch (the
 * plan's line): `readLocationSelection` answers `missing` (no record — a
 * first launch), `ok` with the flag false (a first-use transaction that
 * never completed — its record names the library being initialized into,
 * and the transaction's re-run owns it), or `ok` with the flag true (an
 * established install whose library must never be silently replaced).
 * `confirmInitialSelection` refuses to overwrite a REJECTED record —
 * corrupt settings block the completion write; the recovery UI (wave 4)
 * owns the repair, never a silent replacement.
 *
 * Crash safety — the unit's required result: the record is written through
 * the ONE atomic write (`writeFileAtomic` from `@vibe-tavern/db`: temp
 * bytes, then the bounded-retry rename), so a crash mid-write leaves either
 * the last good record or no record, never a half one; the temp name is
 * UNIQUE per write (two installs sharing a per-user file never collide on
 * one temp), and an orphaned temp from a crashed write is invisible to the
 * read and never swept — a sweep could delete a concurrent writer's
 * in-flight temp, while an orphan is a few KB of litter holding paths
 * only. The read contract follows the pending-restore marker reader's
 * discipline (pending-restore-marker-live.ts): the disk's truth, never a
 * throw for any file content or read error, with "exists but unreadable"
 * rejected separately from "absent".
 *
 * Per-user permissions (no file in the repository carried any before this
 * module): on POSIX every write re-applies mode 0o600 to the record and the
 * settings directory the store creates is 0o700 — a file only the user may
 * rewrite. On Windows node's `chmod` manages only the read-only bit (which
 * would break the store's own replacement writes), so no chmod call is made
 * there: the record inherits the containing folder's ACLs — a per-user
 * profile directory or the user's own extraction folder, both user-scoped
 * by Windows' default inheritance. The atomic write's temp file exists for
 * milliseconds with the platform's default mode before the rename; it
 * holds paths and identity facts only, never a secret.
 */

import { chmod, mkdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { conflict, validation } from "../../shared/errors.js";
import { writeFileAtomic } from "@vibe-tavern/db";

/** The selection record's format version — the versioned in "versioned,
 *  atomic selection storage". A newer version is a newer Vibe Tavern's
 *  record (refused as such); an older or unknown version is refused, never
 *  migrated by guess — a migration arrives with the build that writes the
 *  next version. */
export const LOCATION_SELECTION_FORMAT_VERSION = 1;

/** The settings directory the store creates for the record — owner-only on
 *  POSIX (mkdir's mode is ignored on Windows, where the directory inherits
 *  the profile's ACLs). */
const SELECTION_DIR_MODE = 0o700;

/** The record's own mode, re-applied after every atomic write on POSIX —
 *  the rename lands a fresh inode each time. Windows: see the header. */
const SELECTION_FILE_MODE = 0o600;

/** The token and operation-ID shape this build mints (crypto.randomUUID,
 *  lowercase). Parsed strictly: a hand-edited record with a garbage token is
 *  rejected, never carried. Exported as the ONE token shape — the library
 *  stamp (library-stamp.ts, DS-3) parses and writes the same UUIDs, so no
 *  second pattern can drift from this one. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What a confirmed location's identity is made of — see the module header:
 *  the library's own stable token, plus the confirmation instant. Paths
 *  and identity facts only. */
export interface LibraryIdentity {
	/** The library's own stable token — the UUID its stamp carries (stamped
	 *  by the mint that first gave the library an identity, read and reused
	 *  by every later confirmation); DS-8 compares the two before any
	 *  return. */
	readonly libraryToken: string;
	/** ISO-8601 UTC instant of the confirmation that recorded this identity
	 *  — provenance, never a comparison fact. */
	readonly confirmedAt: string;
}

/** A staged choice awaiting the explicit, operation-scoped apply — inert on
 *  read, never auto-promoted. The operation ID lives here: the choice is
 *  meaningless without the operation that staged it. */
export interface PendingLocationChoice {
	/** The absolute, normalized target library. */
	readonly location: string;
	/** The staging operation's UUID — the switch journal's key (DS-8); the
	 *  apply and cancel verify it and refuse a stale or foreign pending. */
	readonly operationId: string;
	/** ISO-8601 UTC instant the choice was staged. */
	readonly chosenAt: string;
}

/** The location this install worked in immediately before the active one,
 *  with the identity it was last confirmed under — DS-8 checks that
 *  identity before any return to this location. One slot, the plan's
 *  "a previous working location"; an older one is forgotten when a newer
 *  switch replaces it. */
export interface PreviousWorkingLocation {
	readonly location: string;
	readonly identity: LibraryIdentity;
}

/** The selection record — the plan's fields, the version first. The writer
 *  (writeLocationSelection) validates through the SAME parser the reader
 *  uses, so the file on disk is always a record this build can read back. */
export interface LocationSelectionRecord {
	readonly formatVersion: typeof LOCATION_SELECTION_FORMAT_VERSION;
	/** The active library's absolute, normalized path — the value DS-4 hands
	 *  the policy as `selectedLocation` (honored only when absolute, so the
	 *  store persists it absolute and refuses a relative one loudly). */
	readonly activeLocation: string;
	/** The active location's last confirmed identity. */
	readonly activeIdentity: LibraryIdentity;
	readonly pendingChoice: PendingLocationChoice | null;
	readonly previousWorkingLocation: PreviousWorkingLocation | null;
	/** Whether the durable first-use initialization completed — tracked
	 *  separately from a first launch; see the module header. */
	readonly completedInitialization: boolean;
}

/** Why a stored record was refused — a stable code; the interface's
 *  sentences for these are agreed with the owner before wave 4. */
export type SelectionRejectionReason =
	| "unreadable"
	| "malformed"
	| "unsupported_version"
	| "newer_version";

/** The pure parser's answer: a valid record, or a rejection with its code
 *  and a developer-facing detail. */
export type ParsedLocationSelection =
	| { readonly status: "ok"; readonly record: LocationSelectionRecord }
	| { readonly status: "rejected"; readonly reason: SelectionRejectionReason; readonly detail: string };

/** The read's answer: the parser's two, or `missing` — a first launch (or a
 *  crash before the first write ever renamed), which is NOT a rejection. */
export type LocationSelectionRead =
	| ParsedLocationSelection
	| { readonly status: "missing" };

function rejected(reason: SelectionRejectionReason, detail: string): ParsedLocationSelection {
	return { status: "rejected", reason, detail };
}

function isJsonObject(raw: unknown): raw is Record<string, unknown> {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/** A location as the store persists and the policy honors it: a non-empty
 *  ABSOLUTE path (the host's grammar — the record is host-scoped state).
 *  Normalization is the WRITER's discipline (resolve), not the parser's: a
 *  hand-edited odd-but-absolute path still works; a relative one never
 *  does. */
function isStoredLocation(raw: unknown): raw is string {
	return typeof raw === "string" && raw.length > 0 && isAbsolute(raw);
}

function parseIdentity(raw: unknown): LibraryIdentity | null {
	if (!isJsonObject(raw)) return null;
	const libraryToken = raw["libraryToken"];
	if (typeof libraryToken !== "string" || !UUID_PATTERN.test(libraryToken)) return null;
	const confirmedAt = raw["confirmedAt"];
	if (typeof confirmedAt !== "string" || Number.isNaN(Date.parse(confirmedAt))) return null;
	return { libraryToken, confirmedAt };
}

/** `null` for an absent-or-null optional slot; `"invalid"` for a present
 *  one in a shape this build never writes. */
function parsePendingChoice(raw: unknown): PendingLocationChoice | null | "invalid" {
	if (raw === undefined || raw === null) return null;
	if (!isJsonObject(raw)) return "invalid";
	const location = raw["location"];
	if (!isStoredLocation(location)) return "invalid";
	const operationId = raw["operationId"];
	if (typeof operationId !== "string" || !UUID_PATTERN.test(operationId)) return "invalid";
	const chosenAt = raw["chosenAt"];
	if (typeof chosenAt !== "string" || Number.isNaN(Date.parse(chosenAt))) return "invalid";
	return { location, operationId, chosenAt };
}

function parsePreviousWorkingLocation(raw: unknown): PreviousWorkingLocation | null | "invalid" {
	if (raw === undefined || raw === null) return null;
	if (!isJsonObject(raw)) return "invalid";
	const location = raw["location"];
	if (!isStoredLocation(location)) return "invalid";
	const identity = parseIdentity(raw["identity"]);
	if (identity === null) return "invalid";
	return { location, identity };
}

/**
 * Validate untrusted record JSON into the landed type — the ONE shape
 * contract, shared by the reader (a rejection is data, never a crash) and
 * the writer (a record the parser refuses is never written). The version is
 * judged before the shape, exactly as the backup manifest does: a record
 * from a newer Vibe Tavern is refused as such before any of its fields is
 * interpreted.
 */
export function parseLocationSelection(raw: unknown): ParsedLocationSelection {
	if (!isJsonObject(raw)) return rejected("malformed", "a selection record is a JSON object");

	const formatVersion = raw["formatVersion"];
	if (typeof formatVersion !== "number" || !Number.isInteger(formatVersion)) {
		return rejected("malformed", "formatVersion must be an integer");
	}
	if (formatVersion > LOCATION_SELECTION_FORMAT_VERSION) {
		return rejected("newer_version", `formatVersion ${formatVersion} was written by a newer Vibe Tavern`);
	}
	if (formatVersion !== LOCATION_SELECTION_FORMAT_VERSION) {
		return rejected(
			"unsupported_version",
			`formatVersion ${formatVersion} is not a selection record this build reads (supported: ${LOCATION_SELECTION_FORMAT_VERSION})`,
		);
	}

	const activeLocation = raw["activeLocation"];
	if (!isStoredLocation(activeLocation)) {
		return rejected("malformed", "activeLocation must be a non-empty absolute path");
	}
	const activeIdentity = parseIdentity(raw["activeIdentity"]);
	if (activeIdentity === null) {
		return rejected("malformed", "activeIdentity must be a confirmed identity: a libraryToken UUID and a parseable confirmedAt instant");
	}
	const pendingChoice = parsePendingChoice(raw["pendingChoice"]);
	if (pendingChoice === "invalid") {
		return rejected("malformed", "pendingChoice must be null or { an absolute location, an operationId UUID, a parseable chosenAt }");
	}
	const previousWorkingLocation = parsePreviousWorkingLocation(raw["previousWorkingLocation"]);
	if (previousWorkingLocation === "invalid") {
		return rejected("malformed", "previousWorkingLocation must be null or { an absolute location, a confirmed identity }");
	}
	const completedInitialization = raw["completedInitialization"];
	if (typeof completedInitialization !== "boolean") {
		return rejected("malformed", "completedInitialization must be a boolean — its absence is never guessed");
	}
	// The state contradiction no transition of this build writes (staging
	// refuses an uninitialized record; the first-use transaction owns those):
	// stale by construction, rejected so a boot never has to guess whether a
	// pending choice on an unconfirmed install should be followed.
	if (pendingChoice !== null && !completedInitialization) {
		return rejected("malformed", "a pending switch on an install that never completed initialization");
	}

	return {
		status: "ok",
		record: {
			formatVersion: LOCATION_SELECTION_FORMAT_VERSION,
			activeLocation,
			activeIdentity,
			pendingChoice,
			previousWorkingLocation,
			completedInitialization,
		},
	};
}

/** The existence probe — the ONE separation of "absent" from "exists but
 *  cannot be read" (the marker reader's RV-3b class). */
const pathExists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

function assertSettingsFile(settingsFile: string): void {
	if (settingsFile.length === 0 || !isAbsolute(settingsFile)) {
		// A relative settings path would answer every read as "missing" — a
		// CWD-anchored first launch about a wiring bug, exactly the silent
		// replacement class this plan forbids. Programming errors are loud.
		throw validation("the selection store's settingsFile must be an absolute path", {
			reason: "settings_file_not_absolute",
			settingsFile,
		});
	}
}

/**
 * Read the selection record — the disk's truth, never a throw for any file
 * content or read error: `missing` when no file exists (a first launch), a
 * rejected answer with its stable reason when one exists but cannot be read
 * or is not a record this build accepts, and the record otherwise. The
 * pending choice travels inert — read never promotes anything.
 */
export async function readLocationSelection(settingsFile: string): Promise<LocationSelectionRead> {
	assertSettingsFile(settingsFile);
	if (!(await pathExists(settingsFile))) return { status: "missing" };
	const raw = await Bun.file(settingsFile).text().catch(() => null);
	if (raw === null) {
		return rejected("unreadable", "the settings file exists but its bytes cannot be read");
	}
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw);
	} catch (err) {
		return rejected("malformed", `the settings file is not JSON (${(err as Error).message})`);
	}
	return parseLocationSelection(parsedJson);
}

/** The ONE temp-name derivation: beside the target, unique per write (the
 *  timestamp-random suffix two concurrent writers never share), carrying
 *  the target's basename so a future startup sweep can recognize the family.
 *  The store itself never sweeps — see the module header. */
export function selectionTempPath(settingsFile: string): string {
	return join(
		dirname(settingsFile),
		`.tmp-${basename(settingsFile)}-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`,
	);
}

/** Mint a fresh confirmed identity — the ONE derivation of a FRESH token,
 *  reached only where the library has no valid stamp of its own (the
 *  module header's stable-ID contract), so the confirming operations
 *  (DS-3's first-use transaction, DS-7's verified copy) never hand-roll a
 *  token. */
export function mintLibraryIdentity(): LibraryIdentity {
	return { libraryToken: crypto.randomUUID(), confirmedAt: new Date().toISOString() };
}

/** The identity a confirmation records for a token the LIBRARY already
 *  owns — the stable-ID contract's reused path (library-stamp.ts's
 *  header): the token is the library's, read from its stamp, and only the
 *  `confirmedAt` instant is this confirmation's own. The ONE constructor
 *  beside mintLibraryIdentity, so no confirming operation hand-rolls the
 *  shape for a reused token. */
export function identityForLibraryToken(libraryToken: string): LibraryIdentity {
	if (!UUID_PATTERN.test(libraryToken)) {
		throw validation("a confirmed identity's libraryToken must be a UUID", {
			reason: "invalid_library_token",
			libraryToken,
		});
	}
	return { libraryToken, confirmedAt: new Date().toISOString() };
}

/** A record's constructor for the states a fresh install passes through:
 *  completedInitialization false is the first-use transaction's in-flight
 *  state (its re-run owns it); true is the established install. */
export function newSelectionRecord(input: {
	activeLocation: string;
	activeIdentity: LibraryIdentity;
	completedInitialization: boolean;
}): LocationSelectionRecord {
	return {
		formatVersion: LOCATION_SELECTION_FORMAT_VERSION,
		activeLocation: input.activeLocation,
		activeIdentity: input.activeIdentity,
		pendingChoice: null,
		previousWorkingLocation: null,
		completedInitialization: input.completedInitialization,
	};
}

/** A location argument must be absolute — the policy honors a selection
 *  only when absolute, so the store persists it that way and refuses a
 *  relative one loudly instead of CWD-anchoring the user's library. The
 *  returned value is the NORMALIZED path (resolve of an absolute path is
 *  its canonical form). */
function normalizedLocation(location: string, field: string): string {
	if (location.length === 0 || !isAbsolute(location)) {
		throw validation(`${field} must be a non-empty absolute path`, {
			reason: "location_not_absolute",
			field,
		});
	}
	return resolve(location);
}

/** The write path's shape discipline: normalize every location, then judge
 *  the whole record through the parser — the writer never writes what the
 *  reader refuses. */
function normalizeRecordLocations(record: LocationSelectionRecord): LocationSelectionRecord {
	return {
		...record,
		activeLocation: normalizedLocation(record.activeLocation, "activeLocation"),
		pendingChoice:
			record.pendingChoice === null
				? null
				: {
						...record.pendingChoice,
						location: normalizedLocation(record.pendingChoice.location, "pendingChoice.location"),
					},
		previousWorkingLocation:
			record.previousWorkingLocation === null
				? null
				: {
						...record.previousWorkingLocation,
						location: normalizedLocation(record.previousWorkingLocation.location, "previousWorkingLocation.location"),
					},
	};
}

/** The ONE write tail every transition shares: create the settings directory
 *  (owner-only on POSIX; mkdir's mode is ignored on Windows), write the
 *  record through the ONE atomic write, then re-apply the record's own mode
 *  on POSIX — the rename lands a fresh inode each time. */
async function persistSelection(settingsFile: string, record: LocationSelectionRecord): Promise<void> {
	await mkdir(dirname(settingsFile), { recursive: true, mode: SELECTION_DIR_MODE });
	await writeFileAtomic(selectionTempPath(settingsFile), settingsFile, `${JSON.stringify(record, null, 2)}\n`);
	if (process.platform !== "win32") {
		await chmod(settingsFile, SELECTION_FILE_MODE);
	}
}

/**
 * Write a whole selection record, atomically. Validates the same shape the
 * reader accepts (a rejection is a thrown validation — a bug at the call
 * site, surfaced before anything touches the disk) and normalizes every
 * location; a crash mid-write leaves the previous record or nothing, never
 * a half one.
 */
export async function writeLocationSelection(
	settingsFile: string,
	record: LocationSelectionRecord,
): Promise<void> {
	assertSettingsFile(settingsFile);
	const normalized = normalizeRecordLocations(record);
	const parsed = parseLocationSelection(normalized);
	if (parsed.status !== "ok") {
		throw validation("the selection record is not valid for writing", {
			reason: "record_not_writable",
			rejectionReason: parsed.reason,
			detail: parsed.detail,
		});
	}
	await persistSelection(settingsFile, parsed.record);
}

/** The transitions' shared read: an existing, readable record — or a named
 *  conflict that says which of the two the launch was missing. */
async function readForTransition(settingsFile: string, action: string): Promise<LocationSelectionRecord> {
	const read = await readLocationSelection(settingsFile);
	if (read.status === "missing") {
		throw conflict(`${action} requires an existing selection record`, { reason: "missing_record" });
	}
	if (read.status === "rejected") {
		throw conflict(`${action} requires a readable selection record`, {
			reason: "record_rejected",
			rejectionReason: read.reason,
			detail: read.detail,
		});
	}
	return read.record;
}

function assertOperationId(operationId: string): void {
	if (!UUID_PATTERN.test(operationId)) {
		throw validation("an operation ID must be a UUID", {
			reason: "invalid_operation_id",
			operationId,
		});
	}
}

/**
 * The first-use transaction's completion write (DS-3 consumes the seed
 * THROUGH this store): records the install's confirmed library with
 * initialization completed. Refuses the two silent replacements the plan
 * forbids — a REJECTED record is never overwritten (corrupt settings block
 * the write; the recovery UI owns the repair), and an ESTABLISHED record
 * keeps its library (a different location becomes active only through the
 * switch flow). A re-run over the SAME location re-confirms idempotently
 * (the transaction's crash recovery), and an in-flight uninitialized record
 * is replaced — the transaction's re-run owns it.
 */
export async function confirmInitialSelection(
	settingsFile: string,
	input: { activeLocation: string; activeIdentity: LibraryIdentity },
): Promise<LocationSelectionRecord> {
	assertSettingsFile(settingsFile);
	const location = normalizedLocation(input.activeLocation, "activeLocation");
	const read = await readLocationSelection(settingsFile);
	if (read.status === "rejected") {
		throw conflict("the selection record exists but was rejected; the first-use completion never overwrites it", {
			reason: "record_rejected",
			rejectionReason: read.reason,
			detail: read.detail,
		});
	}
	if (read.status === "ok" && read.record.completedInitialization && read.record.activeLocation !== location) {
		throw conflict("the install already completed initialization with another library; a change goes through the switch flow", {
			reason: "already_initialized",
			activeLocation: read.record.activeLocation,
		});
	}
	const record = newSelectionRecord({
		activeLocation: location,
		activeIdentity: input.activeIdentity,
		completedInitialization: true,
	});
	await writeLocationSelection(settingsFile, record);
	return record;
}

/**
 * The ONE way a pending choice enters the record (DS-7's verified copy
 * stages through this): sets the choice beside the untouched active
 * location, on an initialized record only — the first-use transaction owns
 * an uninitialized install's record, and the switch flow never stages over
 * it. Restaging REPLACES whatever pending is present: one slot, last
 * staged wins atomically — the operation's own single-flight gate (DS-7)
 * owns operation lifecycles, and the apply still verifies the operation ID.
 */
export async function stagePendingChoice(
	settingsFile: string,
	input: { location: string; operationId: string },
): Promise<LocationSelectionRecord> {
	assertSettingsFile(settingsFile);
	assertOperationId(input.operationId);
	const location = normalizedLocation(input.location, "pendingChoice.location");
	const current = await readForTransition(settingsFile, "staging a pending location choice");
	if (!current.completedInitialization) {
		throw conflict("the install has not completed initialization; the first-use transaction owns its record", {
			reason: "not_initialized",
		});
	}
	const staged: LocationSelectionRecord = {
		...current,
		pendingChoice: { location, operationId: input.operationId, chosenAt: new Date().toISOString() },
	};
	await writeLocationSelection(settingsFile, staged);
	return staged;
}

/**
 * The pending choice becomes the active location ONLY through this
 * operation-scoped apply (DS-8's restart confirmation): the choice's own
 * operation ID must match — a stale or another install's pending is
 * refused, never followed — and the identity the caller supplies is the
 * one it just verified against the operation's journal and the library's
 * stamp. The location being left moves into the previous working location
 * WITH its identity, so a later return to it can be identity-checked
 * first.
 */
export async function applyPendingChoice(
	settingsFile: string,
	input: { operationId: string; confirmedIdentity: LibraryIdentity },
): Promise<LocationSelectionRecord> {
	assertSettingsFile(settingsFile);
	assertOperationId(input.operationId);
	const current = await readForTransition(settingsFile, "applying a pending location choice");
	const pending = current.pendingChoice;
	if (pending === null) {
		throw conflict("no pending location choice to apply", { reason: "no_pending_choice" });
	}
	if (pending.operationId !== input.operationId) {
		throw conflict("the pending location choice belongs to another operation; it is never followed", {
			reason: "operation_id_mismatch",
			pendingOperationId: pending.operationId,
			requestedOperationId: input.operationId,
		});
	}
	const applied: LocationSelectionRecord = {
		...current,
		activeLocation: pending.location,
		activeIdentity: input.confirmedIdentity,
		previousWorkingLocation: { location: current.activeLocation, identity: current.activeIdentity },
		pendingChoice: null,
	};
	await writeLocationSelection(settingsFile, applied);
	return applied;
}

/** Remove a pending choice — also operation-scoped: only the operation that
 *  staged it cancels it, and everything else in the record is untouched. */
export async function cancelPendingChoice(
	settingsFile: string,
	operationId: string,
): Promise<LocationSelectionRecord> {
	assertSettingsFile(settingsFile);
	assertOperationId(operationId);
	const current = await readForTransition(settingsFile, "cancelling a pending location choice");
	const pending = current.pendingChoice;
	if (pending === null) {
		throw conflict("no pending location choice to cancel", { reason: "no_pending_choice" });
	}
	if (pending.operationId !== operationId) {
		throw conflict("the pending location choice belongs to another operation; it is never cancelled by this one", {
			reason: "operation_id_mismatch",
			pendingOperationId: pending.operationId,
			requestedOperationId: operationId,
		});
	}
	const cancelled: LocationSelectionRecord = { ...current, pendingChoice: null };
	await writeLocationSelection(settingsFile, cancelled);
	return cancelled;
}

/**
 * Re-confirm the ACTIVE location's identity from the library that stands
 * there now (DS-8's restore path): a restore applied at this boot lands the
 * archive's stamp, and the record's identity is re-confirmed from the
 * restored library instead of refusing it as a changed volume at the next
 * check. The identity is the CALLER's verified fact (read from the restored
 * library's stamp by the confirming contract — reused where readable,
 * minted and stamped only where the library has none); the location must be
 * the record's own active one (the boot re-confirms the location it opens,
 * never a wiring mismatch silently), and a rejected record is never
 * overwritten (the recovery UI owns the repair).
 */
export async function reconfirmActiveIdentity(
	settingsFile: string,
	input: { activeLocation: string; activeIdentity: LibraryIdentity },
): Promise<LocationSelectionRecord> {
	assertSettingsFile(settingsFile);
	const location = normalizedLocation(input.activeLocation, "activeLocation");
	const current = await readForTransition(settingsFile, "re-confirming the active location's identity");
	if (current.activeLocation !== location) {
		throw conflict("the record's active location is not the location being re-confirmed", {
			reason: "active_location_mismatch",
			recordedActiveLocation: current.activeLocation,
			reconfirmingLocation: location,
		});
	}
	const reconfirmed: LocationSelectionRecord = { ...current, activeIdentity: input.activeIdentity };
	await writeLocationSelection(settingsFile, reconfirmed);
	return reconfirmed;
}

/**
 * Return to the previous working location (DS-8's recovery action, the
 * plan's step: "explicit return to the last working location"). The caller
 * (switch-activation.ts `returnToPreviousWorkingLocation`) verifies the
 * previous library's IDENTITY first — this transition is the record's own
 * move: the previous slot becomes the active (with its recorded identity),
 * and the location being left moves into the previous slot WITH its
 * identity, so a later return to IT is identity-checked the same way. One
 * slot each way; everything else in the record stands as it was.
 */
export async function returnToPreviousLocation(settingsFile: string): Promise<LocationSelectionRecord> {
	assertSettingsFile(settingsFile);
	const current = await readForTransition(settingsFile, "returning to the previous working location");
	const previous = current.previousWorkingLocation;
	if (previous === null) {
		throw conflict("no previous working location to return to", { reason: "no_previous_location" });
	}
	const returned: LocationSelectionRecord = {
		...current,
		activeLocation: previous.location,
		activeIdentity: previous.identity,
		previousWorkingLocation: { location: current.activeLocation, identity: current.activeIdentity },
	};
	await writeLocationSelection(settingsFile, returned);
	return returned;
}
