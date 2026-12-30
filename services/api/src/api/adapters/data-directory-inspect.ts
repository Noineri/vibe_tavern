import { join } from "node:path";
import type {
	DataDirectoryInspectAnswer,
	DataDirectoryInspectRequest,
	DataDirectoryLibraryFacts,
	DataDirectoryRefusal,
} from "@vibe-tavern/api-contracts";
import { DomainError, validation } from "../../shared/errors.js";
import type { ReadRunningMigrationJournal } from "../../domain/backup/backup-validator.js";
import { statFreeBytes, type StatFreeBytes } from "../../domain/backup/storage-errors.js";
import {
	buildCopyInventory,
	type CopyInventoryRefusal,
	type CopyLeftBehindBackup,
} from "../../domain/data-directory/copy-inventory.js";
import type { LibraryDbPreview, WriteInspectionCopy } from "../../domain/data-directory/library-db-preview.js";
import { inspectTarget, type InspectedTargetFacts, type TargetInspection, type TargetInspectionInput } from "../../domain/data-directory/target-inspection.js";
import { readWindowsPayloadManifest } from "../../domain/data-directory/windows-payload-manifest.js";
import { mintPreviewBinding } from "./data-directory-preview-binding.js";

/**
 * The inspect mapping (DATA_DIRECTORY_SWITCH_PLAN DS-12, part 2's first
 * step): the ONE wire answer a candidate target's preview gives, mapped
 * from the domain's own compositions — DS-5's target inspection
 * (target-inspection.ts), DS-6's copy inventory (copy-inventory.ts) and
 * DS-9's shipped payload manifest (windows-payload-manifest.ts) — into
 * the DS-11 contract's three inspected arms, one refusal vocabulary
 * mapped ONE TO ONE (each domain cause names its own wire code; the
 * sentences are ui-texts.json's, registered by the UI units).
 *
 * The preview id is minted through the binding (data-directory-preview-
 * binding.ts) — opaque, bound server-side to THIS action and the target's
 * baseline facts — only when the whole inspected answer stands: a refused
 * preview never leaves an id behind.
 *
 * The portable copy proceeds WITHOUT the backups the inventory cannot
 * vouch for (owner, 2026-12-27): the inventory's collecting answer lists
 * them as `leftBehindBackups` and the byte totals are net of them; a
 * refused backup never fails the preview. A program whose shipped
 * manifest is missing, unreadable or malformed cannot build a portable
 * copy at all — the preview refuses `program_unverified` with the
 * manifest's own reason (owner, 2026-12-27; the composition's
 * `source_program_refused` maps to the same code at operation time).
 *
 * The staging boundary's ONE storage discipline holds here too: a volume
 * failure at the inspection copy's write (OF-1, library-db-preview.ts)
 * maps `insufficient_space` to `disk_full` (facts null — the probe itself
 * was refused) and `storage_failure` to `access`; both sentences are
 * ui-texts' agreed ones.
 */

/** The dedicated subfolder a move into a folder that holds other files
 *  creates (the corrections' item 3; the mockup's dedicated-subfolder
 *  sentence) — the copy's actual destination, so the capacity probe asks
 *  the volume the copy really lands on. */
const DEDICATED_SUBFOLDER_NAME = "VibeTavern";

/** What the wiring supplies: the boot's own facts (the active root, the
 *  record's pending/previous locations, the program directory where one
 *  exists, the resolved live database, the caller's inspection scratch)
 *  and the seams the tests inject. The routes' composition (DS-12's last
 *  step) builds this; nothing here reads the environment. */
export interface DataDirectoryInspectDeps {
	/** This install's active library root — the copy flows' source and the
	 *  self-copy/nesting anchor. Absolute. */
	readonly activeRoot: string;
	/** The other roots this install uses or has staged (the record's
	 *  pending and previous locations) — the in-use family's facts. */
	readonly inUseRoots?: readonly string[];
	/** The distribution's own program directory, when the launch has one —
	 *  the application families' anchor and the portable preview's manifest
	 *  source. The portable action REQUIRES it (a wiring bug otherwise). */
	readonly programDir?: string;
	/** The install's resolved live database — the inventory's snapshot
	 *  source, wherever `VIBE_TAVERN_DB_PATH` put it. Absolute. */
	readonly liveDbPath: string;
	/** The caller-owned scratch directory the inspection copy lives in.
	 *  Absolute. */
	readonly inspectionScratchDir: string;
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** RV-5b's free-space probe seam — production uses the ONE real probe;
	 *  a test injects its own answer. */
	readonly statFree?: StatFreeBytes;
	/** OF-1 test seam at the real inspection-copy boundary. */
	readonly writeInspectionCopy?: WriteInspectionCopy;
}

/** The wire slice of the inspected target's facts — the binding's
 *  `dbStamp` baseline stays server-side, never on the wire (the
 *  contract's own doc). */
function wireTarget(facts: InspectedTargetFacts): { spelled: string; real: string; exists: boolean; topLevelEntryCount: number } {
	return {
		spelled: facts.spelled,
		real: facts.real,
		exists: facts.exists,
		topLevelEntryCount: facts.topLevelEntryCount,
	};
}

/** The unsafe families, one to one (the ask's mapping; the supervisor's
 *  ruling of 2026-12-27: each names its own cause, never folded). The
 *  `path` is the folder's REAL resolved path — the same fact the preview
 *  rendered. The domain's nesting direction stays in the logs: both
 *  sentences say "inside or contains". */
/** Exported for the recovery surface's `copy_here` (data-directory-
 *  recovery.ts): the first-use copy inspects its destination at action
 *  time through the same inputs and owes the SAME one-to-one mapping —
 *  a second spelling of the unsafe families would be a fork of this
 *  vocabulary. */
export function refusalOfUnsafe(inspection: Extract<TargetInspection, { kind: "unsafe" }>): DataDirectoryRefusal {
	const path = inspection.real;
	switch (inspection.reason) {
		case "self_copy":
			return { code: "current_folder", path };
		case "nested":
			return { code: "nested_folder", path };
		case "in_use":
			return { code: "folder_in_use", path };
		case "application_directory":
			return { code: "application_directory", path };
		case "application_rollback_directory":
			return { code: "application_rollback_directory", path };
		case "link_escape":
			return { code: "link_escape", path };
	}
}

/** The library's rejected database, one to one: corrupt_db and
 *  not_vt_database are one wire cause (damaged_data); schema_newer is
 *  `newer_version` carrying the library stamp's app version (DS-3b) —
 *  null where the stamp names none (a pre-DS-3b stamp, or a newer FORMAT
 *  version this build never interprets). */
/** Exported beside refusalOfUnsafe for the same consumer: the recovery
 *  surface's first-use copy maps a rejected destination database through
 *  this ONE mapping, never a second spelling. */
export function refusalOfDbRejection(targetReal: string, reason: Extract<LibraryDbPreview, { status: "rejected" }>["reason"], version: string | null): DataDirectoryRefusal {
	if (reason === "schema_newer") {
		return { code: "newer_version", path: targetReal, version };
	}
	return { code: "damaged_data", path: targetReal };
}

/** A recognized library's wire facts — counts and stamps, never contents.
 *  `version` is the stamp's app version (DS-3b), null where the stamp
 *  names none (see refusalOfDbRejection). */
function libraryFactsOf(
	db: Extract<Extract<TargetInspection, { kind: "vt-library" }>["db"], { status: "ok" }>,
	libraryToken: string | null,
	libraryVersion: string | null,
): DataDirectoryLibraryFacts {
	return {
		chatCount: db.chatCount,
		characterCount: db.characterCount,
		lastActivityAt: db.lastActivityAt,
		version: libraryVersion,
		schemaOlder: db.schemaOlder,
		libraryToken,
	};
}

/** The copy inventory's refusals at a preview: `unmappable_path` maps to
 *  the same-named arm; `insufficient_capacity` maps to `disk_full` — the
 *  only arm carrying the {required, free} facts the refusal holds, and
 *  the agreed hint's own numbers ("Free some space or choose another
 *  disk"). `oversized_file` cannot fire (nothing derives a destination
 *  per-file limit) and the three backup families collect instead of
 *  refusing (owner, 2026-12-27) — anything else here is a wiring bug,
 *  thrown loudly, never answered as a lie. */
function refusalOfInventory(inventory: CopyInventoryRefusal, action: DataDirectoryInspectRequest["action"]): DataDirectoryRefusal {
	switch (inventory.reason) {
		case "unmappable_path": {
			// The walk answers a list of offenders; the sentence names one
			// file — the first in the walk's fixed order. An empty list is a
			// wiring bug, thrown loudly, never answered as a lie.
			const offender = inventory.offenders[0];
			if (offender === undefined) {
				throw validation(`the copy inventory refused unmappable_path without an offender`, { action });
			}
			return { code: "unmappable_path", path: offender.path };
		}
		case "insufficient_capacity":
			return { code: "disk_full", requiredBytes: inventory.neededBytes, freeBytes: inventory.freeBytes };
		default:
			throw validation(`the copy inventory refused with a family the ${action} preview cannot carry`, {
				reason: inventory.reason,
				action,
			});
	}
}

/** OF-1's storage throw at the inspection copy, mapped at the preview:
 *  the volume refused the room ask or the write — the same sentence
 *  family as the operation's own space refusal. `insufficient_space`
 *  answers `disk_full` with null facts (the probe itself was refused);
 *  `storage_failure` (the access-errno family) answers `access`. Any
 *  other throw is not ours to name — it rethrows. Exported for the
 *  confirm's recheck (data-directory-operations.ts), which runs the same
 *  inspection inputs and owes the same mapping. */
export function inspectionStorageRefusal(error: unknown): DataDirectoryRefusal | null {
	if (!(error instanceof DomainError) || error.kind !== "Storage") return null;
	const reason = error.details?.reason;
	if (reason === "insufficient_space") {
		return { code: "disk_full", requiredBytes: null, freeBytes: null };
	}
	if (reason === "storage_failure") {
		return { code: "access" };
	}
	return null;
}

/** The wire rows of the collecting answer — one to one (the owner's
 *  decision of 2026-12-27): the inventory's three families, the walk's
 *  own path spelling, no invented rows. The preview answer's mapper and
 *  the completed answer's — the ONE mapping, two consumers. */
export function wireLeftBehind(rows: readonly CopyLeftBehindBackup[]): { path: string; reason: CopyLeftBehindBackup["reason"] }[] {
	return rows.map((row) => ({ path: row.path, reason: row.reason }));
}

/** The inspection inputs the preview runs with — the ONE composition of
 *  the deps and a target spelling, reused verbatim for the dedicated
 *  subfolder's own inspection and by the confirm's recheck
 *  (data-directory-operations.ts). */
export function inspectionInputs(deps: DataDirectoryInspectDeps, target: string): TargetInspectionInput {
	return {
		target,
		activeRoot: deps.activeRoot,
		inUseRoots: deps.inUseRoots,
		programDir: deps.programDir,
		inspectionScratchDir: deps.inspectionScratchDir,
		readRunningMigrationJournal: deps.readRunningMigrationJournal,
		statFree: deps.statFree,
		writeInspectionCopy: deps.writeInspectionCopy,
	};
}

/**
 * Inspect a candidate target for the named action — the wire answer over
 * the domain's compositions. Never mutates the target (the inspection
 * copy lives in the caller's scratch); mints the preview id only when the
 * whole inspected answer stands.
 */
export async function inspectDataDirectoryTarget(request: DataDirectoryInspectRequest, deps: DataDirectoryInspectDeps): Promise<DataDirectoryInspectAnswer> {
	let inspection: TargetInspection;
	try {
		inspection = await inspectTarget(inspectionInputs(deps, request.path));
	} catch (error) {
			const refusal = inspectionStorageRefusal(error);
			if (refusal !== null) {
				return { status: "refused", action: request.action, refusal };
			}
			throw error;
		}

	if (inspection.kind === "unavailable") {
		return { status: "refused", action: request.action, refusal: { code: "folder_unavailable", path: inspection.spelled } };
	}
	if (inspection.kind === "unsafe") {
		return { status: "refused", action: request.action, refusal: refusalOfUnsafe(inspection) };
	}

	let library: DataDirectoryLibraryFacts | null = null;
	if (inspection.kind === "vt-library") {
		if (inspection.db.status === "rejected") {
			return { status: "refused", action: request.action, refusal: refusalOfDbRejection(inspection.target.real, inspection.db.reason, inspection.libraryVersion) };
		}
		library = libraryFactsOf(inspection.db, inspection.libraryToken, inspection.libraryVersion);
	}

	if (request.action === "move") {
		// A destination that holds other files gets the dedicated subfolder
		// (the corrections' item 3) — the copy's actual destination, and the
		// volume the room ask probes. An empty destination (or the one
		// sanctioned adjacent data/ root) takes the copy directly.
		const destination =
			inspection.kind === "unrelated-contents" ? join(inspection.target.real, DEDICATED_SUBFOLDER_NAME) : inspection.target.real;
		const inventory = await buildCopyInventory({
			dataDir: deps.activeRoot,
			mode: "same-pc",
			liveDbPath: deps.liveDbPath,
			destinationPath: destination,
			statFree: deps.statFree,
		});
		if (inventory.kind === "refused") {
			return { status: "refused", action: "move", refusal: refusalOfInventory(inventory, "move") };
		}
		// The binding binds the copy's ACTUAL destination: for the dedicated
		// subfolder that is the subfolder's own inspected facts (a creatable
		// empty tail — what the operation's publication recheck demands and
		// compares), never the parent's. Any other answer from that fresh
		// inspection is a wiring bug, thrown loudly.
		let bindingFacts = inspection.target;
		if (inspection.kind === "unrelated-contents") {
			const destinationInspection = await inspectTarget(inspectionInputs(deps, destination));
			if (destinationInspection.kind !== "empty") {
				throw validation("the move preview's dedicated subfolder did not inspect as a creatable empty destination", {
					reason: "dedicated_subfolder_not_empty",
					kind: destinationInspection.kind,
				});
			}
			bindingFacts = destinationInspection.target;
		}
		return {
			status: "inspected",
			action: "move",
			previewId: mintPreviewBinding("move", bindingFacts),
			source: deps.activeRoot,
			target: wireTarget(inspection.target),
			kind: inspection.kind,
			subfolder:
				inspection.kind === "unrelated-contents"
					? { name: DEDICATED_SUBFOLDER_NAME, path: destination }
					: null,
			library,
			sourceBytes: inventory.includedBytes,
			requiredBytes: inventory.neededBytes,
			freeBytes: inventory.freeBytes,
		};
	}

	if (request.action === "connect") {
		return {
			status: "inspected",
			action: "connect",
			previewId: mintPreviewBinding("connect", inspection.target),
			target: wireTarget(inspection.target),
			kind: inspection.kind,
			library,
			parentCandidate: inspection.kind === "unrelated-contents",
		};
	}

	// The portable arm: the program half comes from the shipped payload
	// manifest — the ground truth the composition verifies the local
	// program against before staging — so the preview's number is what the
	// copy will carry. A manifest that cannot be read refuses
	// `program_unverified` (owner, 2026-12-27): the copy cannot be built
	// from an unverified program.
	if (deps.programDir === undefined) {
		throw validation("the portable preview needs the distribution's program directory", { reason: "program_dir_missing" });
	}
	const manifest = await readWindowsPayloadManifest(deps.programDir);
	if (manifest.kind === "refused") {
		return { status: "refused", action: "portable", refusal: { code: "program_unverified", reason: manifest.reason } };
	}
	const inventory = await buildCopyInventory({
		dataDir: deps.activeRoot,
		mode: "portable",
		liveDbPath: deps.liveDbPath,
		destinationPath: inspection.target.real,
		programPayloadBytes: manifest.inventory.totalBytes,
		statFree: deps.statFree,
		collectBackupProblems: true,
	});
	if (inventory.kind === "refused") {
		return { status: "refused", action: "portable", refusal: refusalOfInventory(inventory, "portable") };
	}
	const leftBehind = wireLeftBehind(inventory.leftBehindBackups);
	return {
		status: "inspected",
		action: "portable",
		// The binding carries the confirmed byte halves only — the
		// completed result's left-behind rows are the data movement's own
		// answer (the owner's 2026-12-27 decision), never a carried copy
		// of the preview's.
		previewId: mintPreviewBinding("portable", inspection.target, {
			programBytes: manifest.inventory.totalBytes,
			dataBytes: inventory.includedBytes,
		}),
		target: wireTarget(inspection.target),
		kind: inspection.kind,
		programBytes: manifest.inventory.totalBytes,
		dataBytes: inventory.includedBytes,
		requiredBytes: inventory.neededBytes,
		freeBytes: inventory.freeBytes,
		leftBehindBackups: leftBehind,
	};
}
