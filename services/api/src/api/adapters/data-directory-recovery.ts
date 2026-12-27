import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type {
	DataDirectoryLibraryFacts,
	DataDirectoryRecoveryActionAnswer,
	DataDirectoryRecoveryActionRequest,
	DataDirectoryRecoveryStatus,
	DataDirectoryRefusal,
} from "@vibe-tavern/api-contracts";
import { DomainError, validation } from "../../shared/errors.js";
import type { ReadRunningMigrationJournal } from "../../domain/backup/backup-validator.js";
import type { StatFreeBytes } from "../../domain/backup/storage-errors.js";
import { buildCopyInventory, type CopyInventory } from "../../domain/data-directory/copy-inventory.js";
import type { WriteInspectionCopy } from "../../domain/data-directory/library-db-preview.js";
import { previewLibraryDb } from "../../domain/data-directory/library-db-preview.js";
import {
	inspectTarget,
	type InspectedTargetFacts,
	type TargetInspection,
} from "../../domain/data-directory/target-inspection.js";
import type { LocationRefusalCode } from "../../server/data-directory/boot-resolution.js";
import { runFirstUseTransaction } from "../../server/data-directory/first-use.js";
import { readLibraryIdentity, readLibraryStamp, writeLibraryStamp } from "../../server/data-directory/library-stamp.js";
import { getCurrentVersion } from "../../server/updater.js";
import { DataLocationRefusedError } from "../../server/data-directory/location-refusal.js";
import {
	identityForLibraryToken,
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	reconfirmActiveIdentity,
	stagePendingChoice,
	writeLocationSelection,
	type LibraryIdentity,
	type SelectionRejectionReason,
} from "../../server/data-directory/selection-store.js";
import { returnToPreviousWorkingLocation } from "../../server/data-directory/switch-activation.js";
import { inspectionInputs, inspectionStorageRefusal, refusalOfDbRejection, refusalOfUnsafe, type DataDirectoryInspectDeps } from "./data-directory-inspect.js";
import { refusalOfLocationWriteRefusal, startFirstUseCopyOperation } from "./data-directory-operations.js";

/**
 * The pre-store location recovery surface (DATA_DIRECTORY_SWITCH_PLAN
 * DS-12, part 2's third step, over the DS-11 part 2 contracts): the
 * status the boot's named states answer with — each with its EXACT
 * action tuple (data-directory-recovery-schema.ts's per-state tuples,
 * the render order is the contract) — and the actions themselves.
 *
 * The states arrive as the boot's own answers (the composition hands
 * them in — `DataDirectoryRecoveryState` below): DS-8's typed location
 * refusals and the startup pass's classified location causes (the
 * missing / changed / unwritable family), boot-resolution's rejected
 * record (the damaged / newer settings family) and the first-use choice
 * the machine never makes. Nothing here re-derives a boot answer.
 *
 * The actions run through the domain's own services — the ONE writer of
 * every record transition: `retry` re-runs the boot through the wiring's
 * own seam (the recovery app's retry pattern — the answer goes first,
 * the rerun follows in this process); `find_folder` resolves through the
 * host's OWN native picker (api/routes/fs.ts's openNativeFolderDialog,
 * handed in by the composition — the plan's "reusing native selection")
 * and stages the choice through the switch flow's apply, or repairs a
 * rejected record by writing the chosen library as the active one (the
 * recovery UI's sanctioned repair — a rejected record is never silently
 * replaced, only by an explicit action the user pressed);
 * `return_previous` is DS-8's identity-checked return;
 * `start_over` and `open_this_folder` demand their two-step confirmation
 * BEFORE any work (`confirmation_required`); the first-use choices run
 * the ONE durable first-use transaction at the chosen location, and
 * `copy_here` asks the room question first (`insufficient_space` with
 * the required bytes) and starts the SAME operation lifecycle the Data
 * block rides (`startFirstUseCopyOperation`).
 *
 * A cancelled chooser answers the quiet `no_selection` — no work was
 * done, nothing changed; so does a picker the system cannot open (the
 * local desktop falls back to its manual path field, fs.ts's own
 * contract — the server leaves the user a workable state, never a
 * refusal dead-end). An action the state's tuple does not offer is a
 * wiring bug, thrown loudly (the schema's strict tuples are the render
 * contract; nothing here invents a refusal lie for it).
 *
 * Privacy (plan line 123): paths, codes, counts, bytes — never tokens,
 * keys or file contents.
 */

/** The boot's own answers this surface serves — the composition reads
 *  them off the resolution it caught and hands them in whole. */
export type DataDirectoryRecoveryState =
	| { readonly kind: "location-refused"; readonly code: LocationRefusalCode; readonly dataDir: string; readonly settingsFile: string }
	| {
			readonly kind: "startup-location";
			readonly cause: "location_missing" | "location_changed" | "location_unwritable";
			readonly dataDir: string;
			readonly settingsFile: string;
	  }
	| { readonly kind: "settings-rejected"; readonly reason: SelectionRejectionReason; readonly settingsFile: string }
	| { readonly kind: "first-use-choice"; readonly legacyDataDir: string; readonly portableDataDir: string; readonly settingsFile: string };

/** The host's native picker's answer — the structural shape of
 *  api/routes/fs.ts's `openNativeFolderDialog` (the composition passes
 *  the real one; a test injects the cancel and the unavailable answers
 *  without spawning any OS dialog). */
export type FolderSelection = { readonly path: string } | { readonly cancelled: true } | { readonly available: false } | { readonly error: string };

/** What the wiring supplies: the boot's state, the channel default (the
 *  start-over's target and the confirm sentence's {path}), the seams the
 *  tests inject. Nothing here reads the environment. */
export interface DataDirectoryRecoveryDeps {
	readonly state: DataDirectoryRecoveryState;
	/** The channel's default data dir — `start_over` creates the new
	 *  library there (the corrections' item 5). */
	readonly defaultLocation: string;
	/** The caller-owned scratch the first-use library facts' inspection
	 *  copy lives in. */
	readonly inspectionScratchDir: string;
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** The host's own native folder picker (fs.ts's native selection). */
	readonly selectFolder: () => Promise<FolderSelection>;
	/** The boot re-run — `retry` answers first, then this runs in THIS
	 *  process (the recovery app's retry pattern). */
	readonly rerunBoot: () => Promise<void> | void;
	/** RV-5b's free-space probe seam — the first-use copy's room ask. */
	readonly statFree?: StatFreeBytes;
	/** OF-1 test seam at the real inspection-copy boundary. */
	readonly writeInspectionCopy?: WriteInspectionCopy;
}

/** The legacy library's database file — the marker a library stands by
 *  (first-use.ts's own probe reads the same file name). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

// ─── The named state ─────────────────────────────────────────────────────────

/** The raw boot answers onto the schema's five named states + first-use
 *  — the ONE mapping (DS-8's typed `settings_unwritable` /
 *  `library_unwritable` both name the unwritable state, the schema's own
 *  doc; a rejected record's unreadable/malformed reason is the damaged
 *  settings state, an unsupported/newer version the newer one). */
function namedState(state: DataDirectoryRecoveryState):
	| { readonly state: "location_missing"; readonly dataDir: string; readonly settingsFile: string }
	| { readonly state: "location_changed"; readonly dataDir: string; readonly settingsFile: string }
	| { readonly state: "location_unwritable"; readonly dataDir: string; readonly settingsFile: string }
	| { readonly state: "settings_damaged"; readonly settingsFile: string }
	| { readonly state: "settings_newer"; readonly settingsFile: string }
	| { readonly state: "first_use"; readonly legacyDataDir: string; readonly portableDataDir: string; readonly settingsFile: string } {
	switch (state.kind) {
		case "location-refused":
			return state.code === "location_missing"
				? { state: "location_missing", dataDir: state.dataDir, settingsFile: state.settingsFile }
				: { state: "location_unwritable", dataDir: state.dataDir, settingsFile: state.settingsFile };
		case "startup-location":
			return { state: state.cause, dataDir: state.dataDir, settingsFile: state.settingsFile };
		case "settings-rejected":
			return state.reason === "unreadable" || state.reason === "malformed"
				? { state: "settings_damaged", settingsFile: state.settingsFile }
				: { state: "settings_newer", settingsFile: state.settingsFile };
		case "first-use-choice":
			return {
				state: "first_use",
				legacyDataDir: state.legacyDataDir,
				portableDataDir: state.portableDataDir,
				settingsFile: state.settingsFile,
			};
	}
}

/** The record's previous working location — the return action's fact and
 *  the status's `previousLocation` (null when the record keeps none, and
 *  when the record is missing or rejected: nothing readable to keep). */
async function previousLocationOf(settingsFile: string): Promise<string | null> {
	const read = await readLocationSelection(settingsFile);
	if (read.status !== "ok") return null;
	return read.record.previousWorkingLocation?.location ?? null;
}

/** The first-use arm's detected-library facts — counts and stamps through
 *  the ONE preview (the same read a Data-block preview gives), null when
 *  the library cannot be vouched (damaged, newer, vanished): the choices
 *  stay offered, the facts simply say nothing. */
async function legacyLibraryFacts(legacyDataDir: string, deps: DataDirectoryRecoveryDeps): Promise<DataDirectoryLibraryFacts | null> {
	try {
		const preview = await previewLibraryDb({
			targetDir: legacyDataDir,
			inspectionScratchDir: deps.inspectionScratchDir,
			readRunningMigrationJournal: deps.readRunningMigrationJournal,
		});
		if (preview.status !== "ok") return null;
		const stamp = await readLibraryStamp(legacyDataDir);
		return {
			chatCount: preview.chatCount,
			characterCount: preview.characterCount,
			lastActivityAt: preview.lastActivityAt,
			// The stamp's app version (DS-3b) — the same fact the Data-block
			// previews carry; null where the stamp names none.
			version: stamp?.appVersion ?? null,
			schemaOlder: preview.schemaOlder,
			libraryToken: stamp?.libraryToken ?? null,
		};
	} catch (error) {
		console.warn(`[data-directory] the first-use library's facts could not be read (${error instanceof Error ? error.message : String(error)})`);
		return null;
	}
}

/** The status's mapping over the ONE inventory answer (DS-12.6):
 *  `insufficient_capacity` rides the same `neededBytes` the ok arm carries —
 *  the size the copy needs is known, the destination merely lacks room —
 *  and every refusal family that names no size answers null (the status
 *  says nothing rather than inventing a number). */
export function requiredBytesOfInventory(inventory: CopyInventory): number | null {
	if (inventory.kind === "ok") return inventory.neededBytes;
	return inventory.reason === "insufficient_capacity" ? inventory.neededBytes : null;
}

/** The first-use status's `requiredBytes` (DS-12.6): computed at read time
 *  through the SAME inventory the `copy_here` room probe runs — same
 *  source, same mode — so the choice screen shows the number the copy will
 *  actually ask the room for. The destination path rides only for the
 *  capacity probe (copy-inventory.ts uses it nowhere else) and the size
 *  itself is the source walk + the snapshot workspace + the margin, so the
 *  raw portable location answers exactly what the probe's inspected path
 *  would. A walk that fails — a missing live database, an unreadable
 *  source, a refusal that names no size — answers null: the status is
 *  never refused for the size, and the copy action's own room probe stays
 *  the gate. No cache: the read-only walk rides the status read and the
 *  action presses' offer check (`runRecoveryAction` reads the status), the
 *  recovery screen does not poll it, and a memo could outlive a library
 *  the user edits between reads.
 */
async function firstUseRequiredBytes(legacyDataDir: string, portableDataDir: string, deps: DataDirectoryRecoveryDeps): Promise<number | null> {
	try {
		const inventory = await buildCopyInventory({
			dataDir: legacyDataDir,
			mode: "same-pc",
			liveDbPath: join(legacyDataDir, LIBRARY_DB_FILENAME),
			destinationPath: portableDataDir,
			statFree: deps.statFree,
		});
		return requiredBytesOfInventory(inventory);
	} catch (error) {
		console.warn(`[data-directory] the first-use copy's size walk failed (${error instanceof Error ? error.message : String(error)})`);
		return null;
	}
}

// ─── The shared write-failure mapping ────────────────────────────────────────

/**
 * The recovery writers' refusals onto the vocabulary: an access-class
 * errno at `path` is `folder_unwritable` with that path (the sentence's
 * {path} is the thing that refused the write); a selection-store record
 * conflict is `damaged_data` at the settings file (the record is the
 * damaged thing); anything else is not ours to name — null, the caller
 * rethrows. One mapping for every record/stamp write below.
 */
function refusalOfWriteFailure(error: unknown, path: string): DataDirectoryRefusal | null {
	const err = error as NodeJS.ErrnoException;
	if (err?.code === "EACCES" || err?.code === "EPERM" || err?.code === "EROFS") {
		return { code: "folder_unwritable", path };
	}
	if (error instanceof DomainError) {
		return { code: "damaged_data", path };
	}
	return null;
}

// ─── The status ──────────────────────────────────────────────────────────────

/**
 * The pre-store recovery status — the boot's named state with exactly
 * the facts its sentences' placeholders need and its EXACT action tuple
 * (the schema's tuples are the render contract; the return type is the
 * schema's own parsed type, so a tuple drift is a compile error).
 */
export async function readRecoveryStatus(deps: DataDirectoryRecoveryDeps): Promise<DataDirectoryRecoveryStatus> {
	const named = namedState(deps.state);
	switch (named.state) {
		case "location_missing":
			return {
				state: "location_missing",
				dataDir: named.dataDir,
				settingsFile: named.settingsFile,
				previousLocation: await previousLocationOf(named.settingsFile),
				defaultLocation: deps.defaultLocation,
				actions: ["retry", "find_folder", "return_previous", "start_over"],
			};
		case "location_changed":
			return {
				state: "location_changed",
				dataDir: named.dataDir,
				settingsFile: named.settingsFile,
				previousLocation: await previousLocationOf(named.settingsFile),
				actions: ["find_folder", "return_previous", "open_this_folder"],
			};
		case "location_unwritable":
			return {
				state: "location_unwritable",
				dataDir: named.dataDir,
				settingsFile: named.settingsFile,
				previousLocation: await previousLocationOf(named.settingsFile),
				actions: ["retry", "find_folder"],
			};
		case "settings_damaged":
			return { state: "settings_damaged", settingsFile: named.settingsFile, actions: ["find_folder"] };
		case "settings_newer":
			return { state: "settings_newer", settingsFile: named.settingsFile, actions: ["find_folder"] };
		case "first_use":
			return {
				state: "first_use",
				legacyDataDir: named.legacyDataDir,
				portableDataDir: named.portableDataDir,
				settingsFile: named.settingsFile,
				library: await legacyLibraryFacts(named.legacyDataDir, deps),
				// The copy's size, computed at read time through the SAME
				// inventory the `copy_here` room probe runs (firstUseRequiredBytes
				// below); the action's own probe stays the gate.
				requiredBytes: await firstUseRequiredBytes(named.legacyDataDir, named.portableDataDir, deps),
				actions: ["copy_here", "connect_in_place", "start_fresh"],
			};
	}
}

// ─── The actions ─────────────────────────────────────────────────────────────

/** The confirmed library's identity at a chosen folder — reused where its
 *  stamp is readable, minted and stamped where the library has none (the
 *  stable-ID contract, the same discipline the boot's own confirmations
 *  run); the minted stamp names this build's version (DS-3b). A newer
 *  build's UNREADABLE stamp (a newer format version) answers
 *  `newer_version` with no version fact — a foreign format is never
 *  interpreted, so this build cannot name its version. */
async function identityForChosenFolder(folder: string): Promise<{ identity: LibraryIdentity } | { refused: DataDirectoryRefusal }> {
	const identityRead = await readLibraryIdentity(folder);
	switch (identityRead.status) {
		case "reusable":
			return { identity: identityForLibraryToken(identityRead.libraryToken) };
		case "none": {
			const identity = mintLibraryIdentity();
			try {
				await writeLibraryStamp(folder, identity.libraryToken, getCurrentVersion());
			} catch (error) {
				const refusal = refusalOfWriteFailure(error, folder);
				if (refusal !== null) return { refused: refusal };
				throw error;
			}
			return { identity };
		}
		case "newer-unreadable":
			return { refused: { code: "newer_version", path: folder, version: null } };
	}
}

/** The chosen folder must hold the library's marker — the picker's answer
 *  is a fact about a moment ago; the action's own probe decides. */
async function libraryMarkerStands(folder: string): Promise<boolean> {
	return stat(join(folder, LIBRARY_DB_FILENAME)).then(
		() => true,
		() => false,
	);
}

/**
 * `find_folder`: the host's own picker; a cancelled or unavailable
 * chooser answers the quiet `no_selection` (nothing was done); the
 * chosen folder takes the switch flow's staged choice when the record
 * reads (the boot's own apply verifies it at the restart), or IS the
 * repair when the record was rejected (a fresh record names the chosen
 * library — the explicit action the user pressed, never a silent
 * replacement).
 */
async function runFindFolder(named: Extract<ReturnType<typeof namedState>, { state: "location_missing" | "location_changed" | "location_unwritable" | "settings_damaged" | "settings_newer" }>, deps: DataDirectoryRecoveryDeps): Promise<DataDirectoryRecoveryActionAnswer> {
	const picked = await deps.selectFolder();
	if (!("path" in picked)) {
		// cancelled / unavailable / picker error — no selection happened, no
		// work is done; the local desktop falls back to its manual path field.
		return { status: "no_selection" };
	}
	if (!(await libraryMarkerStands(picked.path))) {
		return { status: "refused", refusal: { code: "folder_unavailable", path: picked.path } };
	}
	const identity = await identityForChosenFolder(picked.path);
	if ("refused" in identity) return { status: "refused", refusal: identity.refused };

	const record = await readLocationSelection(named.settingsFile);
	if (record.status === "ok" && record.record.completedInitialization) {
		// The established record: the choice is STAGED (DS-8's apply runs at
		// the restart and verifies the target's journal and stamp) — the
		// switch flow's own activation path, never a second one.
		try {
			await stagePendingChoice(named.settingsFile, { location: picked.path, operationId: randomUUID() });
		} catch (error) {
			const refusal = refusalOfWriteFailure(error, named.settingsFile);
			if (refusal !== null) return { status: "refused", refusal };
			throw error;
		}
	} else {
		// The repair: a rejected record (the store's transitions refuse one —
		// this whole-file write IS the recovery UI's sanctioned repair, never
		// silent) and an in-flight uninitialized record (its transaction's
		// location was refused — the user's chosen library replaces it by the
		// same explicit action). A fresh record names the chosen library,
		// established as of this action.
		// The rejected record's repair: a fresh record names the chosen
		// library, established as of this explicit action (the store's
		// transitions refuse a rejected record — this whole-file write IS
		// the recovery UI's sanctioned repair, never silent).
		try {
			await writeLocationSelection(
				named.settingsFile,
				newSelectionRecord({ activeLocation: picked.path, activeIdentity: identity.identity, completedInitialization: true }),
			);
		} catch (error) {
			const refusal = refusalOfWriteFailure(error, named.settingsFile);
			if (refusal !== null) return { status: "refused", refusal };
			throw error;
		}
	}
	return { status: "accepted", action: "find_folder", operationId: null, restartRequired: true };
}

/** `return_previous`: DS-8's identity-checked return, one to one — the
 *  record's own transition ran, or the named refusal carries the path
 *  the sentence names. */
async function runReturnPrevious(named: { readonly settingsFile: string }): Promise<DataDirectoryRecoveryActionAnswer> {
	const outcome = await returnToPreviousWorkingLocation(named.settingsFile);
	if (outcome.status === "returned") {
		return { status: "accepted", action: "return_previous", operationId: null, restartRequired: true };
	}
	switch (outcome.reason) {
		case "record_missing":
		case "record_rejected":
			return { status: "refused", refusal: { code: "damaged_data", path: named.settingsFile } };
		case "no_previous_location":
		case "previous_library_missing":
			return { status: "refused", refusal: { code: "folder_unavailable", path: outcome.location } };
		case "previous_identity_mismatch":
			return { status: "refused", refusal: { code: "folder_changed", path: outcome.location } };
	}
}

/** `start_over` (two-step): the corrections' item 5 — a new library at
 *  the channel default through the ONE first-use transaction, the gone
 *  location kept as the previous working location so it can be opened
 *  again later. */
async function runStartOver(named: { readonly dataDir: string; readonly settingsFile: string }, deps: DataDirectoryRecoveryDeps): Promise<DataDirectoryRecoveryActionAnswer> {
	const current = await readLocationSelection(named.settingsFile);
	if (current.status === "rejected") {
		return { status: "refused", refusal: { code: "damaged_data", path: named.settingsFile } };
	}
	let record;
	try {
		record = await runFirstUseTransaction(named.settingsFile, deps.defaultLocation);
	} catch (error) {
		if (error instanceof DataLocationRefusedError) {
			return { status: "refused", refusal: refusalOfLocationWriteRefusal(error) };
		}
		if (error instanceof Error && error.name === "DomainError") {
			// The transaction's typed refusal: the default holds a newer
			// build's stamp and this build never overwrites it.
			return { status: "refused", refusal: { code: "newer_stamp_unreadable" } };
		}
		throw error;
	}
	// The record keeps the location being left as the previous working one
	// — the transaction's fresh record carries no previous slot (its
	// first-use rows have none), the start-over's does.
	try {
		await writeLocationSelection(named.settingsFile, {
			...record,
			previousWorkingLocation: { location: named.dataDir, identity: current.status === "ok" ? current.record.activeIdentity : record.activeIdentity },
		});
	} catch (error) {
		const refusal = refusalOfWriteFailure(error, named.settingsFile);
		if (refusal !== null) return { status: "refused", refusal };
		throw error;
	}
	return { status: "accepted", action: "start_over", operationId: null, restartRequired: true };
}

/** `open_this_folder` (two-step): adopt the different library standing at
 *  the data dir — identity reused or minted-and-stamped, the record
 *  re-confirmed from it (the restore re-confirm's discipline). */
async function runOpenThisFolder(named: { readonly dataDir: string; readonly settingsFile: string }): Promise<DataDirectoryRecoveryActionAnswer> {
	const identity = await identityForChosenFolder(named.dataDir);
	if ("refused" in identity) return { status: "refused", refusal: identity.refused };
	try {
		await reconfirmActiveIdentity(named.settingsFile, { activeLocation: named.dataDir, activeIdentity: identity.identity });
	} catch (error) {
		const refusal = refusalOfWriteFailure(error, named.settingsFile);
		if (refusal !== null) return { status: "refused", refusal };
		throw error;
	}
	return { status: "accepted", action: "open_this_folder", operationId: null, restartRequired: true };
}

/** The first-use choices' common tail: the ONE durable transaction at the
 *  chosen location, refusals mapped. */
async function runFirstUseChoiceAt(action: "connect_in_place" | "start_fresh", location: string, named: { readonly settingsFile: string }): Promise<DataDirectoryRecoveryActionAnswer> {
	if (action === "connect_in_place" && !(await libraryMarkerStands(location))) {
		// The status showed the library; between then and the press it went —
		// the action's own probe decides, never a blank library opened.
		return { status: "refused", refusal: { code: "folder_unavailable", path: location } };
	}
	try {
		await runFirstUseTransaction(named.settingsFile, location);
	} catch (error) {
		if (error instanceof DataLocationRefusedError) {
			return { status: "refused", refusal: refusalOfLocationWriteRefusal(error) };
		}
		if (error instanceof Error && error.name === "DomainError") {
			return { status: "refused", refusal: { code: "newer_stamp_unreadable" } };
		}
		const refusal = refusalOfWriteFailure(error, named.settingsFile);
		if (refusal !== null) return { status: "refused", refusal };
		throw error;
	}
	return { status: "accepted", action, operationId: null, restartRequired: true };
}

/**
 * `copy_here`: the destination inspected at action time (the picker-free
 * action acts on the status's own portable location — the operation's
 * recheck demands exactly this baseline), the room question answered
 * first (`insufficient_space` with the required bytes), then the copy
 * starts on the SAME operation lifecycle the Data block rides.
 */
async function runCopyHere(named: Extract<ReturnType<typeof namedState>, { state: "first_use" }>, deps: DataDirectoryRecoveryDeps): Promise<DataDirectoryRecoveryActionAnswer> {
	const sourceDbPath = join(named.legacyDataDir, LIBRARY_DB_FILENAME);
	const inspectDeps: DataDirectoryInspectDeps = {
		// The copy's source is the anchor the inspection's safety checks read
		// (the destination may not be the source, may not contain it).
		activeRoot: named.legacyDataDir,
		programDir: undefined,
		liveDbPath: sourceDbPath,
		inspectionScratchDir: deps.inspectionScratchDir,
		readRunningMigrationJournal: deps.readRunningMigrationJournal,
		statFree: deps.statFree,
		writeInspectionCopy: deps.writeInspectionCopy,
	};
	let inspection: TargetInspection;
	try {
		inspection = await inspectTarget(inspectionInputs(inspectDeps, named.portableDataDir));
	} catch (error) {
		const refusal = inspectionStorageRefusal(error);
		if (refusal !== null) return { status: "refused", refusal };
		throw error;
	}
	if (inspection.kind === "unavailable") {
		return { status: "refused", refusal: { code: "folder_unavailable", path: inspection.spelled } };
	}
	if (inspection.kind === "unsafe") {
		return { status: "refused", refusal: refusalOfUnsafe(inspection) };
	}
	if (inspection.kind === "vt-library" && inspection.db.status === "rejected") {
		return { status: "refused", refusal: refusalOfDbRejection(inspection.target.real, inspection.db.reason, inspection.libraryVersion) };
	}
	const destinationReal: InspectedTargetFacts = inspection.target;
	const inventory = await buildCopyInventory({
		dataDir: named.legacyDataDir,
		mode: "same-pc",
		liveDbPath: sourceDbPath,
		destinationPath: destinationReal.real,
		statFree: deps.statFree,
	});
	if (inventory.kind === "refused") {
		// The same-pc walk excludes the backup families wholesale (they are
		// the portable mode's concern) and nothing derives a per-file limit —
		// anything beyond the two honest answers is a wiring bug, thrown
		// loudly, never answered as a lie.
		if (inventory.reason === "insufficient_capacity") {
			return { status: "refused", refusal: { code: "insufficient_space", requiredBytes: inventory.neededBytes } };
		}
		if (inventory.reason === "unmappable_path") {
			// The walk answers a list of offenders; the sentence names one
			// file — the first in the walk's fixed order. An empty list is a
			// wiring bug, thrown loudly, never answered as a lie.
			const offender = inventory.offenders[0];
			if (offender === undefined) {
				throw validation(`the first-use copy's inventory refused unmappable_path without an offender`, { reason: inventory.reason });
			}
			return { status: "refused", refusal: { code: "unmappable_path", path: offender.path } };
		}
		throw validation(`the first-use copy's inventory refused with a family the same-pc walk cannot produce`, { reason: inventory.reason });
	}
	const operationId = startFirstUseCopyOperation({
		sourceDataDir: named.legacyDataDir,
		liveDbPath: sourceDbPath,
		target: destinationReal.real,
		preview: destinationReal,
		inspection: inspectionInputs(inspectDeps, named.portableDataDir),
		settingsFile: named.settingsFile,
		statFree: deps.statFree,
	});
	return { status: "accepted", action: "copy_here", operationId, restartRequired: true };
}

/**
 * Run one recovery action by name. The offered action check reads the
 * status's OWN tuple (one derivation — the render contract is the offer
 * contract), the two-step actions demand their confirmation before any
 * work, and every action runs through its domain service.
 */
export async function runRecoveryAction(request: DataDirectoryRecoveryActionRequest, deps: DataDirectoryRecoveryDeps): Promise<DataDirectoryRecoveryActionAnswer> {
	const status = await readRecoveryStatus(deps);
	if (!(status.actions as readonly string[]).includes(request.action)) {
		throw validation(`the recovery action is not one the state's tuple offers`, { state: status.state, action: request.action });
	}
	if ((request.action === "start_over" || request.action === "open_this_folder") && !request.confirm) {
		return { status: "refused", refusal: { code: "confirmation_required" } };
	}
	const named = namedState(deps.state);
	switch (request.action) {
		case "retry": {
			// The answer goes first; the rerun follows in this process (the
			// recovery app's retry pattern — the failure is logged, never an
			// unobserved rejection).
			void (async () => {
				try {
					await deps.rerunBoot();
				} catch (error) {
					console.warn(`[data-directory] the recovery retry's rerun failed (${error instanceof Error ? error.message : String(error)})`);
				}
			})();
			return { status: "accepted", action: "retry", operationId: null, restartRequired: false };
		}
		case "find_folder":
			if (named.state === "first_use") {
				throw validation(`the recovery action is not one the state's tuple offers`, { state: named.state, action: request.action });
			}
			return runFindFolder(named, deps);
		case "return_previous":
			return runReturnPrevious({ settingsFile: named.settingsFile });
		case "start_over":
			if (named.state !== "location_missing") {
				throw validation(`the recovery action is not one the state's tuple offers`, { state: named.state, action: request.action });
			}
			return runStartOver(named, deps);
		case "open_this_folder":
			if (named.state !== "location_changed") {
				throw validation(`the recovery action is not one the state's tuple offers`, { state: named.state, action: request.action });
			}
			return runOpenThisFolder(named);
		case "copy_here":
			if (named.state !== "first_use") {
				throw validation(`the recovery action is not one the state's tuple offers`, { state: named.state, action: request.action });
			}
			return runCopyHere(named, deps);
		case "connect_in_place":
			if (named.state !== "first_use") {
				throw validation(`the recovery action is not one the state's tuple offers`, { state: named.state, action: request.action });
			}
			return runFirstUseChoiceAt("connect_in_place", named.legacyDataDir, named);
		case "start_fresh":
			if (named.state !== "first_use") {
				throw validation(`the recovery action is not one the state's tuple offers`, { state: named.state, action: request.action });
			}
			return runFirstUseChoiceAt("start_fresh", named.portableDataDir, named);
	}
}
