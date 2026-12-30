/**
 * The first-use resolver (DS-3 of the data-directory switch plan) — the ONE
 * decision that says which library a managed install works in on the boots
 * before any selection exists, and the durable transaction that records
 * it. Unwired until DS-4 (the plan's slicing): the entry points call this
 * at boot with the location policy's answers as inputs —
 *   settingsFile          — resolveLocationPolicy(...).settingsFile
 *   channelDefaultDataDir — resolveLocationPolicy(...).channelDefaultDataDir
 *   osDefaultDataDir      — standalone-paths.ts defaultDataDir's value
 * (a test hands it disposable roots, never a real profile directory).
 * The resolver answers the MANAGED channels only; an explicit data
 * override (VIBE_TAVERN_DATA_DIR) wins above it and is the wiring's
 * (DS-4's) call, never re-derived here.
 *
 * The decision table, highest first (the plan's DS-3 lines):
 *   1. a saved choice WINS over any seed — a readable record with
 *      completedInitialization true opens its active location immediately:
 *      the carried-library case ("valid portable state" is the selector
 *      file travelling with the copy, whatever the new PC's own AppData
 *      holds), and every boot after any first-use. The seed's presence
 *      never reopens the question.
 *   2. an in-flight record (ok, completedInitialization false) names the
 *      library a crashed first-use transaction was initializing into — the
 *      transaction's re-run owns it: resume and complete at THAT location,
 *      never re-decide (a per-user library that disappeared between crashes
 *      must not silently turn the install into a fresh one elsewhere).
 *      DS-8's carve-out: a resume whose library is GONE (no stamp AND no
 *      database marker at the named location) refuses with the typed
 *      `location_missing` state instead of re-creating it — never an empty
 *      library opened as if it were the confirmed one.
 *   3. a REJECTED record is never overwritten (selection-store.ts's
 *      confirmInitialSelection refuses; the recovery UI of wave 4 owns the
 *      repair) — the resolver reports the rejection and initializes
 *      nothing.
 *   4. no record, and a legacy library exists at the per-user OS default
 *      (its `vibe-tavern.db` — the file the first boot of every version
 *      creates): a legacy ZIP's library is NOT beside the executable (every
 *      released standalone resolves %LOCALAPPDATA%\VibeTavern today) —
 *      RETAIN it as the active location and record it, or the wiring would
 *      show the existing ZIP user an empty `<programDir>/data`. With a
 *      VALID fresh seed present this is instead the
 *      manual-extraction-over-an-older-build case: an existing library plus
 *      an unconsumed seed goes to the explicit first-use choice (wave 4's
 *      UI), never straight into an empty collection and never a silent
 *      switch.
 *   5. no record and no per-user library: the fresh install — initialize
 *      at the channel default (`<programDir>/data` for the ZIP channel; the
 *      per-user OS default for the installed channels, where the two
 *      converge). A seed-only directory is exactly this state, and an
 *      arbitrary pre-existing `data/` folder is never authorization to
 *      switch: the decision reads only the seed, never the folder's other
 *      contents.
 *
 * The durable first-use transaction (the plan's "consume the seed through
 * the durable first-use transaction") — the library's identity is decided
 * first (read from its stamp and reused wherever one is readable, minted
 * only where the library has none — library-stamp.ts's stable-ID
 * contract), then two or three atomic writes, ordered for the crash that
 * lands between them:
 *   a. the in-flight record — the decision and its identity, named,
 *      written BEFORE anything else: a crash after this write leaves a
 *      record saying which library was chosen, and rule 2 resumes it
 *      instead of re-deciding;
 *   b. the mint's stamp write, ONLY where the library had no valid
 *      identity — the token written INSIDE the library (library-stamp.ts),
 *      so a later check can tell this library from a different volume under
 *      the same drive letter. An existing valid stamp is never rewritten:
 *      a resume keeps the token the crashed run wrote, and a second
 *      install confirming the same library records the first one's token
 *      (the stable-ID contract — library-stamp.ts's header carries the
 *      full reasoning and the newer-version carve-out; a newer version's
 *      stamp whose token shape is invalid is neither reused nor
 *      overwritten, and the transaction refuses BEFORE its first write);
 *   c. the completion write — confirmInitialSelection, the store's own
 *      transition (it refuses a rejected record and an established
 *      record's other library).
 * The seed FILE is never deleted and never depended on: the record's
 * completedInitialization is the state (the plan's line), not the seed's
 * presence — after initialization a deleted seed changes nothing, and a
 * re-extracted one is inert under rule 1.
 *
 * Facts only (waves 1–3): every answer carries paths and states; the
 * interface's sentences for the choice and recovery states are agreed
 * with the owner before wave 4, and none is written here.
 */

import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { conflict, validation } from "../../shared/errors.js";
import {
	confirmInitialSelection,
	identityForLibraryToken,
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	writeLocationSelection,
	type LibraryIdentity,
	type LocationSelectionRead,
	type LocationSelectionRecord,
	type SelectionRejectionReason,
} from "./selection-store.js";
import { freshInstallSeedPath, isFreshInstallSeed } from "./fresh-install-seed.js";
import { getCurrentVersion } from "../updater.js";
import { readLibraryIdentity, writeLibraryStamp } from "./library-stamp.js";
import { DataLocationRefusedError, libraryWriteRefusal, settingsWriteRefusal } from "./location-refusal.js";

/**
 * The DB file that marks a directory as an existing VT library — created by
 * the first boot of every version, so its presence in the per-user OS
 * default is the legacy-library signal. The name is the same literal the
 * policy and the standalone resolver derive (location-policy.ts's dbPath,
 * standalone-paths.ts) — a probe, not a second path derivation.
 */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

/** The pure decision's answer — which branch, and the location it names.
 *  See the module header for the table's precedence and each line's plan
 *  citation. */
export type FirstUseDecision =
	| { readonly kind: "open-saved-selection"; readonly dataDir: string; readonly record: LocationSelectionRecord }
	| { readonly kind: "resume-initialization"; readonly dataDir: string }
	| { readonly kind: "retain-legacy-library"; readonly dataDir: string }
	| { readonly kind: "initialize-fresh"; readonly dataDir: string }
	| {
			readonly kind: "first-use-choice-required";
			readonly legacyDataDir: string;
			readonly portableDataDir: string;
		}
	| { readonly kind: "settings-rejected"; readonly reason: SelectionRejectionReason; readonly detail: string };

export interface FirstUseDecisionInput {
	/** The selection store's read — its three answers are the table's first
	 *  three rules. */
	readonly read: LocationSelectionRead;
	/** A VALID fresh seed at the channel default's seed path
	 *  (fresh-install-seed.ts) — the manual-extraction marker. */
	readonly seedPresent: boolean;
	/** The legacy-library marker at the per-user OS default. */
	readonly legacyLibraryPresent: boolean;
	readonly channelDefaultDataDir: string;
	readonly osDefaultDataDir: string;
}

/** Decide the first-use branch — pure: no file system access inside it
 *  (the policy's own contract), so the table is table-testable with
 *  synthetic inputs. */
export function decideFirstUse(input: FirstUseDecisionInput): FirstUseDecision {
	if (input.read.status === "rejected") {
		return { kind: "settings-rejected", reason: input.read.reason, detail: input.read.detail };
	}
	if (input.read.status === "ok") {
		if (input.read.record.completedInitialization) {
			return {
				kind: "open-saved-selection",
				dataDir: input.read.record.activeLocation,
				record: input.read.record,
			};
		}
		return { kind: "resume-initialization", dataDir: input.read.record.activeLocation };
	}

	// read.status === "missing" — the first-use question.
	const legacyDataDir = resolve(input.osDefaultDataDir);
	const portableDataDir = resolve(input.channelDefaultDataDir);
	if (input.legacyLibraryPresent) {
		// The degenerate row the ZIP never reaches: the installed channels'
		// channel default IS the per-user default, and no build of theirs
		// ships a seed — only a deliberately planted one can set seedPresent
		// here, and a "choice" between one directory and itself is no choice.
		// Retain, exactly as the no-seed row does.
		if (input.seedPresent && legacyDataDir !== portableDataDir) {
			return { kind: "first-use-choice-required", legacyDataDir, portableDataDir };
		}
		return { kind: "retain-legacy-library", dataDir: legacyDataDir };
	}
	return { kind: "initialize-fresh", dataDir: portableDataDir };
}

export interface FirstUseInput {
	/** The policy's settingsFile — the selection store's (DS-2's) location,
	 *  never derived here. */
	readonly settingsFile: string;
	/** The policy's channelDefaultDataDir — the ZIP channel's
	 *  `<programDir>/data`, the installed channels' per-user default. */
	readonly channelDefaultDataDir: string;
	/** The per-user OS default data dir — where a legacy library lives. */
	readonly osDefaultDataDir: string;
}

/** The resolver's answer for one boot. `initialized` is the boot that ran
 *  the transaction (via names which row fired — the wiring logs it);
 *  `first-use-choice-required` carries only the facts (the two candidate
 *  paths) — wave 4's UI owns every sentence; `settings-rejected` is the
 *  recovery UI's state, never a silent replacement. */
export type FirstUseResolution =
	| { readonly status: "open"; readonly dataDir: string; readonly record: LocationSelectionRecord }
	| {
			readonly status: "initialized";
			readonly via: "fresh" | "retained-legacy" | "resumed";
			readonly dataDir: string;
			readonly record: LocationSelectionRecord;
		}
	| { readonly status: "first-use-choice-required"; readonly legacyDataDir: string; readonly portableDataDir: string }
	| { readonly status: "settings-rejected"; readonly reason: SelectionRejectionReason; readonly detail: string };

function assertAbsolute(field: string, value: string): void {
	if (value.length === 0 || !isAbsolute(value)) {
		// A relative input would anchor the first-use probes to the shell's
		// working directory — the CWD-anchored silent replacement this plan
		// forbids. Programming errors are loud.
		throw validation(`the first-use resolver's ${field} must be an absolute path`, {
			reason: "path_not_absolute",
			field,
			value,
		});
	}
}

const pathExists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** A VALID seed at the channel default — unreadable or invalid bytes are no
 *  seed (the manual-extraction distinction is simply not made). */
async function seedPresentAt(channelDefaultDataDir: string): Promise<boolean> {
	const raw = await Bun.file(freshInstallSeedPath(channelDefaultDataDir)).text().catch(() => null);
	return raw !== null && isFreshInstallSeed(raw);
}

async function legacyLibraryPresentAt(osDefaultDataDir: string): Promise<boolean> {
	return pathExists(join(osDefaultDataDir, LIBRARY_DB_FILENAME));
}

/**
 * The durable first-use transaction — see the module header for the order's
 * crash story. Re-entering is the recovery: every write is atomic, rule 2
 * resumes the in-flight record, and the identity is the LIBRARY's own —
 * read from its stamp and re-recorded (a resume keeps the token the
 * crashed run wrote), minted and stamped only where the library has none,
 * so the completed record's token always matches the library's stamp
 * without ever displacing another install's confirmation.
 *
 * DS-8: a write the environment REFUSES is a typed location refusal, never
 * a raw crash — the record writes at the settings location answer
 * `settings_unwritable` (the ZIP's read-only program folder is the
 * per-user fallback's to answer in the wiring; every other channel is a
 * named state), the stamp write at the library's own location answers
 * `library_unwritable` (a write-locked drive). Only access-class errnos
 * re-type — the store's own typed conflicts pass through untouched.
 */
/**
 * Exported for the recovery surface's writers (DS-12.2): the first-use
 * choices (`connect_in_place`, `start_fresh`) and the start-over run this
 * ONE durable initialization at their chosen location, and the first-use
 * copy's tail (`startFirstUseCopyOperation` in
 * data-directory-operations.ts) completes through it at the copy — the
 * transaction stays the only writer of a first library, wherever an
 * action names the location.
 */
export async function runFirstUseTransaction(
	settingsFile: string,
	dataDir: string,
): Promise<LocationSelectionRecord> {
	// The library's own identity, decided before the first write (the
	// module header's order): reused wherever its stamp is readable,
	// minted only where the library has none. A newer version's stamp
	// with an unreadable token shape is neither — the refusal lands
	// BEFORE the in-flight record, so a boot never names a library whose
	// identity it can neither read nor replace.
	const identityRead = await readLibraryIdentity(dataDir);
	let identity: LibraryIdentity;
	let stampDue: boolean;
	switch (identityRead.status) {
		case "reusable":
			identity = identityForLibraryToken(identityRead.libraryToken);
			stampDue = false;
			break;
		case "none":
			identity = mintLibraryIdentity();
			stampDue = true;
			break;
		case "newer-unreadable":
			throw conflict(
				"the library's stamp was written by a newer Vibe Tavern and its token cannot be read; this build never overwrites it",
				{ reason: "newer_stamp_unreadable", dataDir },
			);
	}
	try {
		await writeLocationSelection(
			settingsFile,
			newSelectionRecord({
				activeLocation: dataDir,
				activeIdentity: identity,
				completedInitialization: false,
			}),
		);
	} catch (error) {
		throw settingsWriteRefusal(error, { settingsFile, dataDir });
	}
	// The mint's stamp write — the only write that touches the library
	// before the completion; an existing valid stamp is never rewritten.
	// The stamp names this build's version (DS-3b): the mint is a write.
	if (stampDue) {
		try {
			await writeLibraryStamp(dataDir, identity.libraryToken, getCurrentVersion());
		} catch (error) {
			throw libraryWriteRefusal(error, { settingsFile, dataDir });
		}
	}
	try {
		return await confirmInitialSelection(settingsFile, {
			activeLocation: dataDir,
			activeIdentity: identity,
		});
	} catch (error) {
		throw settingsWriteRefusal(error, { settingsFile, dataDir });
	}
}

/**
 * Resolve this install's first-use state and, where the table's row is
 * automatic (fresh, retained legacy, resumed), complete it through the
 * durable transaction. The two states that are not the machine's to settle
 * — the explicit first-use choice and a rejected record — come back as
 * facts for the units that own them (wave 4's UI; the recovery path).
 */
export async function resolveFirstUse(input: FirstUseInput): Promise<FirstUseResolution> {
	assertAbsolute("settingsFile", input.settingsFile);
	assertAbsolute("channelDefaultDataDir", input.channelDefaultDataDir);
	assertAbsolute("osDefaultDataDir", input.osDefaultDataDir);

	const read = await readLocationSelection(input.settingsFile);
	const decision = decideFirstUse({
		read,
		seedPresent: await seedPresentAt(input.channelDefaultDataDir),
		legacyLibraryPresent: await legacyLibraryPresentAt(input.osDefaultDataDir),
		channelDefaultDataDir: input.channelDefaultDataDir,
		osDefaultDataDir: input.osDefaultDataDir,
	});

	switch (decision.kind) {
		case "settings-rejected":
			return { status: "settings-rejected", reason: decision.reason, detail: decision.detail };
		case "first-use-choice-required":
			return {
				status: "first-use-choice-required",
				legacyDataDir: decision.legacyDataDir,
				portableDataDir: decision.portableDataDir,
			};
		case "open-saved-selection":
			return { status: "open", dataDir: decision.dataDir, record: decision.record };
		case "resume-initialization": {
			// DS-8 (the corrections' line): the resume re-creates an absent
			// library, because writeLibraryStamp creates the directory — the
			// resume whose library is GONE is the missing-location state's to
			// name, never an empty library opened as if it were the confirmed
			// one. The gate fires only where the re-creation WOULD run: the
			// library has no valid stamp (the transaction would mint and
			// stamp) AND its database marker does not stand — nothing of the
			// library is there. A resume over a readable stamp completes as
			// always (the crashed run's stamp write landed); a resume beside a
			// standing database (a legacy library the crashed run never
			// stamped) mints and stamps INTO the standing library, exactly as
			// before. The fresh and retain rows keep creating — they are the
			// creation rows, and the retain row only fires over a standing
			// legacy marker.
			const identityRead = await readLibraryIdentity(decision.dataDir);
			if (identityRead.status === "none" && !(await pathExists(join(decision.dataDir, LIBRARY_DB_FILENAME)))) {
				throw new DataLocationRefusedError(
					"location_missing",
					{ settingsFile: input.settingsFile, dataDir: decision.dataDir },
					`the data location is not available — the first-use record names ${decision.dataDir} and no library stands there now; nothing was created`,
				);
			}
			const record = await runFirstUseTransaction(input.settingsFile, decision.dataDir);
			return { status: "initialized", via: "resumed", dataDir: decision.dataDir, record };
		}
		case "retain-legacy-library": {
			const record = await runFirstUseTransaction(input.settingsFile, decision.dataDir);
			return { status: "initialized", via: "retained-legacy", dataDir: decision.dataDir, record };
		}
		case "initialize-fresh": {
			const record = await runFirstUseTransaction(input.settingsFile, decision.dataDir);
			return { status: "initialized", via: "fresh", dataDir: decision.dataDir, record };
		}
	}
}
