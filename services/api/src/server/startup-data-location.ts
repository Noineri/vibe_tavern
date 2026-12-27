/**
 * The boot's data-location preparation (DS-8 of the data-directory switch
 * plan) — ONE call that brackets the store open with everything the
 * confirmed location needs, extracted from server-runtime.ts when the boot
 * identity pass joined the start sequence (server-runtime sits at its
 * 800-line arch-gate cap: extraction, never compression — the same remedy
 * the port pre-check, the shutdown wiring and the boot maintenance passes
 * each took before it).
 *
 * THE PASS, in its two halves — a boot with an established record
 * (`activeLocation` present: the resolution answered `firstUse` "open",
 * after any staged switch applied) verifies the library it was confirmed
 * over BEFORE anything is created or opened; an overridden, freshly
 * initialized or unmanaged boot skips both halves (nothing to compare
 * against, and a fresh initialization is the creation of exactly the
 * directory the first half would refuse):
 *
 *   1. the availability probe, BEFORE the directory is made: the library's
 *      database file (the marker the first-use resolver probes — a library
 *      is its `vibe-tavern.db`, wherever the DB seam put it) must STAND at
 *      the resolved path. A missing drive or a renamed folder refuses the
 *      start with the named `location_missing` state — no new empty folder
 *      is created (the owner-agreed sentence: "Nothing was changed: no
 *      new empty folder was created").
 *   2. the identity comparison and the restore re-confirm, AFTER the
 *      pending-restore swap: the library's stamp must carry the token the
 *      record's activeIdentity was confirmed under — a different volume
 *      mounted under the same path, or a copy, answers the named
 *      `location_changed` state; a location that cannot be written (the
 *      probe write below) answers the named `location_unwritable` state.
 *      A restore APPLIED at this boot lands the archive's stamp: the
 *      record's identity is re-confirmed from the restored library
 *      (selection-store.ts `reconfirmActiveIdentity` — reused where the
 *      restored stamp is readable, minted and stamped only where the
 *      archive carried none), instead of refusing a library the user just
 *      restored (the corrections' line).
 *
 * The refusals are `StartupRefusedError`s whose reason lines carry the
 * one-writer phrases the classifier maps to the DS-8 location causes
 * (startup-failure.ts) — the catch in startServerRuntime turns them into
 * the recovery app, so drive removal, changed identity and insufficient
 * permissions reach the user through server/recovery-app.ts with no blank
 * database opened. The store itself never opens on a refused location:
 * every step here precedes `createRuntimeStore`.
 *
 * Structural deps on purpose: the real caller (server-runtime.ts) passes
 * the domain functions; a wiring test passes fakes — the same contract the
 * swap wrapper itself kept (startup-maintenance.ts).
 */

import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { conflict } from "../shared/errors.js";
import type { ApplyPendingRestoreInput, PendingRestoreOutcome } from "./pending-restore.js";
import { swapPendingRestoreBeforeStore } from "./startup-maintenance.js";
import type { LiveRestoreMarker } from "../domain/backup/pending-restore-marker-live.js";
import type { StartupProgressEvent } from "./startup-failure.js";
import { StartupRefusedError } from "./startup-failure.js";
import type { BootActiveLocation } from "./data-directory/boot-resolution.js";
import {
	identityForLibraryToken,
	mintLibraryIdentity,
	reconfirmActiveIdentity,
	type LibraryIdentity,
} from "./data-directory/selection-store.js";
import { readLibraryIdentity, readLibraryStamp, refreshLibraryStampVersion, writeLibraryStamp } from "./data-directory/library-stamp.js";
import { isAccessRefusalCode } from "./data-directory/location-refusal.js";
import { getCurrentVersion } from "./updater.js";

/** The pass's injectable seams — the swap's own (the wrapper forwards them
 *  verbatim). */
export interface PrepareBootDataLocationDeps {
	/** The hook function — the real caller passes `applyPendingRestore`. */
	readonly applyPendingRestore: (input: ApplyPendingRestoreInput) => Promise<PendingRestoreOutcome>;
	/** The marker liveness reader — the real caller passes the ONE leaf
	 *  reader. */
	readonly readLiveRestoreMarker: (dataDir: string) => Promise<LiveRestoreMarker | null>;
	/** The boot's progress reporter — forwarded to the swap wrapper (its
	 *  `pending-restore` event) unchanged. */
	readonly reportProgress: (event: StartupProgressEvent) => void;
}

/** Whether an errno family is a refused ACCESS — the ONE derivation
 *  (location-refusal.ts's isAccessRefusalCode: the startup pass's probes,
 *  the first-use transaction's write classification and the typed
 *  refusals all read the same three codes), distinct from ENOENT, which
 *  is absence. */
function isAccessRefusal(code: string | undefined): boolean {
	return isAccessRefusalCode(code);
}

/** The availability probe: the library's database file must stand at the
 *  resolved path — before the mkdir below could re-create a folder around
 *  its absence. ENOENT (any not-found shape, a missing drive included)
 *  answers `location_missing`; a refused access answers
 * `location_unwritable`; anything else rethrows as the environment error
 *  it is. */
async function probeLibraryAvailability(dbPath: string, dataDir: string): Promise<void> {
	try {
		await stat(dbPath);
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") {
			throw new StartupRefusedError(
				`the data location is not available — the library's database ${dbPath} is not there now (the record confirms ${dataDir}); nothing was created`,
			);
		}
		if (isAccessRefusal(err.code)) {
			throw new StartupRefusedError(
				`the data location cannot be written to — probing ${dataDir} was refused (${err.code}: ${err.message})`,
			);
		}
		throw error;
	}
}

/** The writability probe: one temp file in the data dir, written and
 *  removed — the atomic writes' own `.tmp-` family (an orphan never rides
 *  a backup: the name is on the copy inventory's exclusion list). A
 *  write-protected or access-denied location answers the named
 * `location_unwritable` state BEFORE the store open could touch it. */
async function probeLocationWritable(dataDir: string): Promise<void> {
	const probePath = join(dataDir, `.tmp-location-probe-${crypto.randomUUID()}`);
	try {
		await Bun.write(probePath, "probe");
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (isAccessRefusal(err.code)) {
			throw new StartupRefusedError(
				`the data location cannot be written to — writing into ${dataDir} was refused (${err.code}: ${err.message})`,
			);
		}
		throw error;
	} finally {
		await rm(probePath, { force: true });
	}
}

/** The identity comparison: the standing library's stamp against the
 *  record's confirmed token — a missing stamp or a different token is a
 *  different library under the same path (another drive on the same
 *  letter, or a copy), never silently treated as the confirmed one. */
async function compareLibraryIdentity(dataDir: string, activeIdentity: LibraryIdentity): Promise<void> {
	const stamp = await readLibraryStamp(dataDir);
	if (stamp === null) {
		throw new StartupRefusedError(
			`the data location holds a different library — no readable stamp at ${dataDir}, the record confirms token ${activeIdentity.libraryToken}`,
		);
	}
	if (stamp.libraryToken !== activeIdentity.libraryToken) {
		throw new StartupRefusedError(
			`the data location holds a different library — the stamp at ${dataDir} carries token ${stamp.libraryToken}, the record confirms ${activeIdentity.libraryToken}`,
		);
	}
}

/** The restore re-confirm — the confirming contract over the restored
 *  library (library-stamp.ts's stable-ID rules): the token is reused
 *  wherever the restored stamp is readable, minted and stamped only where
 *  the archive carried none (a pre-plan backup), and a newer build's
 *  unreadable stamp is never overwritten — the confirmation refuses
 *  loudly, exactly as the first-use transaction does. */
async function reconfirmRestoredLibrary(settingsFile: string, dataDir: string): Promise<void> {
	const identityRead = await readLibraryIdentity(dataDir);
	let identity: LibraryIdentity;
	let stampDue: boolean;
	switch (identityRead.status) {
		case "reusable":
			identity = identityForLibraryToken(identityRead.libraryToken);
			stampDue = false;
			break;
		case "none": {
			const minted = mintLibraryIdentity();
			identity = minted;
			stampDue = true;
			break;
		}
		case "newer-unreadable":
			throw conflict(
				"the restored library's stamp was written by a newer Vibe Tavern and its token cannot be read; this build never overwrites it",
				{ reason: "newer_stamp_unreadable", dataDir },
			);
	}
	if (stampDue) {
		await writeLibraryStamp(dataDir, identity.libraryToken, getCurrentVersion());
	}
	await reconfirmActiveIdentity(settingsFile, { activeLocation: dataDir, activeIdentity: identity });
}

/**
 * Prepare the boot's data location: the availability probe, the data-dir
 * creation, the pending-restore swap and the identity pass / restore
 * re-confirm — ONE call standing before the store open. `activeLocation`
 * present runs the pass (an established record governs the boot);
 * undefined keeps today's behaviour exactly (an unmanaged launch, an
 * override, or a first-use initialization that just created the record).
 */
export async function prepareBootDataLocation(
	deps: PrepareBootDataLocationDeps & {
		readonly dataDir: string;
		/** The database file from the ONE store-paths derivation — the
		 *  availability probe's marker, wherever the `VIBE_TAVERN_DB_PATH`
		 *  seam put it. */
		readonly dbPath: string;
		readonly activeLocation: BootActiveLocation | undefined;
	},
): Promise<PendingRestoreOutcome | undefined> {
	const { dataDir, dbPath, activeLocation } = deps;
	// Half one — BEFORE any directory is made: a confirmed location that is
	// not available refuses the start with nothing created.
	if (activeLocation !== undefined) {
		await probeLibraryAvailability(dbPath, dataDir);
	}
	await mkdir(dataDir, { recursive: true });
	// The swap — the wrapper's own contract verbatim (the refusal event, the
	// liveness check, the typed refusal for an unresolved swap).
	const outcome = await swapPendingRestoreBeforeStore({
		dataDir,
		dbPath,
		applyPendingRestore: deps.applyPendingRestore,
		readLiveRestoreMarker: deps.readLiveRestoreMarker,
		reportProgress: deps.reportProgress,
	});
	// Half two — after the swap: a restore that just landed re-confirms the
	// record from the restored library; otherwise the standing library is
	// compared with the record's confirmed identity, and the location must
	// take a write before the store opens on it.
	if (activeLocation !== undefined) {
		if (outcome !== undefined && outcome.status === "applied") {
			await reconfirmRestoredLibrary(activeLocation.settingsFile, dataDir);
		} else {
			await compareLibraryIdentity(dataDir, activeLocation.activeIdentity);
		}
		await probeLocationWritable(dataDir);
		// The library is now open for writing (DS-3b): a stamp that names
		// another version — or none (a pre-DS-3b stamp) — is refreshed in
		// place, same token, this build's version. A read-only root never
		// reaches here (the probe above refuses it); a refresh that still
		// fails is logged and the start continues — the version fact is
		// never worth a refused boot.
		try {
			if (await refreshLibraryStampVersion(dataDir, getCurrentVersion())) {
				console.log(`[data-root] Library stamp's app version refreshed: ${dataDir}`);
			}
		} catch (error) {
			console.warn(
				`[data-root] The library stamp's version refresh failed; the start continues (${error instanceof Error ? error.message : String(error)})`,
			);
		}
	}
	return outcome;
}
