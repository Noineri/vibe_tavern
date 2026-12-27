import { describe, expect, test } from "bun:test";
import type { z } from "zod";

import {
	DATA_DIRECTORY_INSPECT_ACTIONS,
	DATA_DIRECTORY_INSTALL_KINDS,
	DATA_DIRECTORY_OPERATION_PHASES,
	DATA_DIRECTORY_RECOVERY_CONFIRM_ACTIONS,
	dataDirectoryCancelAnswerSchema,
	dataDirectoryCapabilitySchema,
	dataDirectoryConfirmAnswerSchema,
	dataDirectoryConfirmRequestSchema,
	dataDirectoryInspectAnswerSchema,
	dataDirectoryInspectRequestSchema,
	dataDirectoryOperationRequestSchema,
	dataDirectoryOperationStatusAnswerSchema,
	dataDirectoryRecoveryActionAnswerSchema,
	dataDirectoryRecoveryActionRequestSchema,
	dataDirectoryRecoveryStatusSchema,
	dataDirectoryRefusalSchema,
	dataDirectoryRemoveOverrideAnswerSchema,
	dataDirectoryRemoveOverrideRequestSchema,
	dataDirectorySwitchCancelAnswerSchema,
	type DataDirectoryCapability,
	type DataDirectoryInstallKind,
	type DataDirectoryOperationPhase,
	type DataDirectoryRecoveryStatus,
	type DataDirectoryRefusal,
} from "../src/index.js";

// The parse-then-compare literals below carry the schemas' own output types:
// the answers with array facts (leftBehindBackups) must match the parsed
// shape mutably — bun-types' toEqual assigns the expected against the
// received type — and the annotation doubles as the compile-time pin (a
// reason string outside the enum fails here before the runtime check).
type InspectAnswer = z.infer<typeof dataDirectoryInspectAnswerSchema>;
type OperationStatusAnswer = z.infer<typeof dataDirectoryOperationStatusAnswerSchema>;

// DS-11 part 1 (DATA_DIRECTORY_SWITCH_PLAN wave 4): the capability, inspect
// and confirm contracts. The self-check's three cases live here at the wire
// boundary: capability validation, the stale-preview refusal, the malformed
// confirmation (the confirm body takes the preview id and NOTHING else — a
// path key is refused on the wire, the plan's line 122).
//
// DS-11 part 2 appends the operation lifecycle (progress, cancel, the
// staged-switch cancel) and the pre-store recovery surface, riding the same
// operation id in the same files.
//
// Fixture paths are synthetic string data (nothing is read from disk), built
// from an interpolated drive constant so no drive-letter literal is quoted:
// the contract's real values are absolute Windows paths, and the shapes must
// be exercised with realistic ones.

const DRIVE = "D:";
const ACTIVE_ROOT = `${DRIVE}/vibe-current`;
const CHOSEN = `${DRIVE}/vibe-chosen`;

// The install-kind literal list in data-directory-schema.ts mirrors the ONE
// classifier (services/api/src/domain/update/install-kind.ts InstallKind) —
// this package cannot import it, so the mirror is pinned by value here.
describe("install-kind mirror", () => {
	test("keeps exactly the classifier's six kinds", () => {
		const sortedKinds: readonly DataDirectoryInstallKind[] = [...DATA_DIRECTORY_INSTALL_KINDS].sort();
		expect(sortedKinds).toEqual(["android", "dev", "docker", "inno-setup", "npm", "standalone"]);
	});
});

// ─── Capability ──────────────────────────────────────────────────────────────

const managedCapability: DataDirectoryCapability = {
	status: "managed",
	installKind: "standalone",
	portableCopyAvailable: true,
	activeLocation: { path: ACTIVE_ROOT, kind: "selected" },
	pendingSwitch: { location: CHOSEN, operationId: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d", chosenAt: "2026-12-27T00:00:00.000Z" },
	previousLocation: null,
	override: { source: "user-env" },
	settingsFallback: null,
};

describe("capability schema", () => {
	test("parses the full managed arm with every fact present", () => {
		expect(dataDirectoryCapabilitySchema.parse(managedCapability)).toEqual(managedCapability);
	});

	test("parses nullable facts as null (no pending switch, no override, no fallback)", () => {
		const bare: DataDirectoryCapability = {
			...managedCapability,
			pendingSwitch: null,
			previousLocation: null,
			override: null,
			settingsFallback: null,
		};
		expect(dataDirectoryCapabilitySchema.parse(bare)).toEqual(bare);
	});

	test("refuses an unmanaged kind inside the managed arm — docker is an unavailable reason, not a managed install", () => {
		expect(dataDirectoryCapabilitySchema.safeParse({ ...managedCapability, installKind: "docker" }).success).toBe(false);
	});

	test("refuses an unknown location kind and a non-boolean portable flag", () => {
		expect(
			dataDirectoryCapabilitySchema.safeParse({ ...managedCapability, activeLocation: { path: ACTIVE_ROOT, kind: "borrowed" } })
				.success,
		).toBe(false);
		expect(dataDirectoryCapabilitySchema.safeParse({ ...managedCapability, portableCopyAvailable: "yes" }).success).toBe(false);
	});

	test("parses all four unavailable reasons and refuses an unmanaged kind as a reason", () => {
		for (const reason of ["android", "docker", "dev", "remote"] as const) {
			expect(dataDirectoryCapabilitySchema.parse({ status: "unavailable", reason })).toEqual({ status: "unavailable", reason });
		}
		expect(dataDirectoryCapabilitySchema.safeParse({ status: "unavailable", reason: "npm" }).success).toBe(false);
		expect(dataDirectoryCapabilitySchema.safeParse({ status: "unavailable", reason: "standalone" }).success).toBe(false);
	});

	test("is strict on both arms", () => {
		expect(dataDirectoryCapabilitySchema.safeParse({ ...managedCapability, extra: 1 }).success).toBe(false);
		expect(dataDirectoryCapabilitySchema.safeParse({ status: "unavailable", reason: "remote", extra: 1 }).success).toBe(false);
		expect(dataDirectoryCapabilitySchema.safeParse({ ...managedCapability, status: "borrowed" }).success).toBe(false);
	});
});

// ─── Inspect request ─────────────────────────────────────────────────────────

describe("inspect request schema", () => {
	test("parses each of the three actions", () => {
		for (const action of DATA_DIRECTORY_INSPECT_ACTIONS) {
			expect(dataDirectoryInspectRequestSchema.parse({ action, path: CHOSEN })).toEqual({ action, path: CHOSEN });
		}
	});

	test("refuses an empty path, an unknown action and a missing action", () => {
		expect(dataDirectoryInspectRequestSchema.safeParse({ action: "move", path: "" }).success).toBe(false);
		expect(dataDirectoryInspectRequestSchema.safeParse({ action: "borrow", path: CHOSEN }).success).toBe(false);
		expect(dataDirectoryInspectRequestSchema.safeParse({ path: CHOSEN }).success).toBe(false);
	});

	test("is strict: no extra key rides the request", () => {
		expect(dataDirectoryInspectRequestSchema.safeParse({ action: "move", path: CHOSEN, previewId: "x" }).success).toBe(false);
	});
});

// ─── Inspect answers ─────────────────────────────────────────────────────────

const target = { spelled: CHOSEN, real: CHOSEN, exists: true, topLevelEntryCount: 3 };

const libraryFacts = {
	chatCount: 214,
	characterCount: 38,
	lastActivityAt: "2026-12-20T00:00:00.000Z",
	version: null,
	schemaOlder: false,
	libraryToken: null,
};

describe("inspect answer schema", () => {
	test("parses the move arm: source, sizes, the dedicated subfolder, no library", () => {
		const answer = {
			status: "inspected",
			action: "move",
			previewId: "preview-1",
			source: ACTIVE_ROOT,
			target,
			kind: "unrelated-contents",
			subfolder: { name: "VibeTavern", path: `${CHOSEN}/VibeTavern` },
			library: null,
			sourceBytes: 1024,
			requiredBytes: 2048,
			freeBytes: 4096,
		} as const;
		expect(dataDirectoryInspectAnswerSchema.parse(answer)).toEqual(answer);
	});

	test("parses the connect arm: library facts with the null version fact and the parent offer", () => {
		const answer = {
			status: "inspected",
			action: "connect",
			previewId: "preview-2",
			target,
			kind: "vt-library",
			library: libraryFacts,
			parentCandidate: false,
		} as const;
		expect(dataDirectoryInspectAnswerSchema.parse(answer)).toEqual(answer);
	});

	test("parses the portable arm: program and data bytes with a null free probe", () => {
		const answer: InspectAnswer = {
			status: "inspected",
			action: "portable",
			previewId: "preview-3",
			target,
			kind: "empty",
			programBytes: 250_000_000,
			dataBytes: 10_000_000,
			requiredBytes: 260_000_000,
			freeBytes: null,
			leftBehindBackups: [{ path: "backups/notes.txt", reason: "unrecognized_backup_file" }],
		};
		expect(dataDirectoryInspectAnswerSchema.parse(answer)).toEqual(answer);
	});

	test("refuses an unsafe or unavailable answer disguised as a kind — those arrive as refusals", () => {
		const base = { status: "inspected", action: "connect", previewId: "p", target, library: null, parentCandidate: false };
		expect(dataDirectoryInspectAnswerSchema.safeParse({ ...base, kind: "unsafe" }).success).toBe(false);
		expect(dataDirectoryInspectAnswerSchema.safeParse({ ...base, kind: "unavailable" }).success).toBe(false);
	});

	test("refuses a negative entry count and extra keys on an inspected arm", () => {
		const base = { status: "inspected", action: "connect", previewId: "p", library: null, parentCandidate: false };
		expect(
			dataDirectoryInspectAnswerSchema.safeParse({ ...base, target: { ...target, topLevelEntryCount: -1 }, kind: "empty" }).success,
		).toBe(false);
		expect(dataDirectoryInspectAnswerSchema.safeParse({ ...base, target, kind: "empty", extra: 1 }).success).toBe(false);
	});

	test("parses the refused arm for every action", () => {
		for (const action of DATA_DIRECTORY_INSPECT_ACTIONS) {
			const answer = { status: "refused", action, refusal: { code: "current_folder", path: ACTIVE_ROOT } } as const;
			expect(dataDirectoryInspectAnswerSchema.parse(answer)).toEqual(answer);
		}
	});
});

// ─── The named refusals ──────────────────────────────────────────────────────

/** Every code with its minimal fact shape — the vocabulary the wiring maps
 *  the domain's answers into (one entry per union arm). */
const refusalFactSamples: readonly DataDirectoryRefusal[] = [
	{ code: "unavailable_android" },
	{ code: "unavailable_docker" },
	{ code: "unavailable_dev" },
	{ code: "unavailable_remote" },
	{ code: "current_folder", path: ACTIVE_ROOT },
	{ code: "nested_folder", path: CHOSEN },
	{ code: "folder_in_use", path: ACTIVE_ROOT },
	{ code: "application_directory", path: CHOSEN },
	{ code: "application_rollback_directory", path: CHOSEN },
	{ code: "link_escape", path: CHOSEN },
	{ code: "folder_unavailable", path: CHOSEN },
	{ code: "damaged_data", path: CHOSEN },
	{ code: "newer_version", path: CHOSEN, version: null },
	{ code: "newer_version", path: CHOSEN, version: "1.6.0" },
	{ code: "folder_unwritable", path: CHOSEN },
	{ code: "folder_changed", path: CHOSEN },
	{ code: "busy" },
	{ code: "preview_unknown" },
	{ code: "writers_active" },
	{ code: "target_reserved" },
	{ code: "target_occupied" },
	{ code: "unmappable_path" },
	{ code: "newer_stamp_unreadable" },
	{ code: "disk_full", requiredBytes: 2048, freeBytes: 1024 },
	{ code: "disk_full", requiredBytes: null, freeBytes: null },
	{ code: "drive_removed" },
	{ code: "files_changed" },
	{ code: "checksum" },
	{ code: "access" },
	{ code: "program_unverified", reason: "payload_manifest_missing" },
	{ code: "override_machine_env" },
];

describe("refusal vocabulary", () => {
	test("every code parses with its minimal fact shape", () => {
		for (const refusal of refusalFactSamples) {
			expect(dataDirectoryRefusalSchema.parse(refusal)).toEqual(refusal);
		}
	});

	test("refuses an unknown code — refusals are named, never free-form", () => {
		expect(dataDirectoryRefusalSchema.safeParse({ code: "cosmic_ray" }).success).toBe(false);
	});

	test("newer_version refuses a non-string, non-null version", () => {
		expect(dataDirectoryRefusalSchema.safeParse({ code: "newer_version", path: CHOSEN, version: 42 }).success).toBe(false);
	});

	test("every path-carrying code refuses an empty path", () => {
		for (const code of ["current_folder", "nested_folder", "folder_in_use", "application_directory", "application_rollback_directory", "link_escape", "folder_unavailable", "damaged_data", "folder_unwritable", "folder_changed"] as const) {
			expect(dataDirectoryRefusalSchema.safeParse({ code, path: "" }).success).toBe(false);
		}
	});

	test("refuses a missing folder_unavailable path and extra facts on a bare code", () => {
		expect(dataDirectoryRefusalSchema.safeParse({ code: "folder_unavailable" }).success).toBe(false);
		expect(dataDirectoryRefusalSchema.safeParse({ code: "busy", path: CHOSEN }).success).toBe(false);
	});

	test("disk_full refuses a negative or missing byte count", () => {
		expect(dataDirectoryRefusalSchema.safeParse({ code: "disk_full", requiredBytes: -1, freeBytes: 1 }).success).toBe(false);
		expect(dataDirectoryRefusalSchema.safeParse({ code: "disk_full", requiredBytes: 1 }).success).toBe(false);
	});
});

// ─── Confirm — the binding rule ──────────────────────────────────────────────

describe("confirm request schema", () => {
	test("parses the bare preview id", () => {
		expect(dataDirectoryConfirmRequestSchema.parse({ previewId: "preview-1" })).toEqual({ previewId: "preview-1" });
	});

	test("THE malformed confirmation: a second arbitrary path is refused on the wire", () => {
		expect(dataDirectoryConfirmRequestSchema.safeParse({ previewId: "preview-1", path: CHOSEN }).success).toBe(false);
		expect(dataDirectoryConfirmRequestSchema.safeParse({ previewId: "preview-1", action: "move" }).success).toBe(false);
	});

	test("refuses a missing or empty or non-string preview id", () => {
		expect(dataDirectoryConfirmRequestSchema.safeParse({}).success).toBe(false);
		expect(dataDirectoryConfirmRequestSchema.safeParse({ previewId: "" }).success).toBe(false);
		expect(dataDirectoryConfirmRequestSchema.safeParse({ previewId: 42 }).success).toBe(false);
	});
});

describe("confirm answer schema", () => {
	test("parses accepted with the restart requirement explicit — true for a staged switch, false for the portable assembly", () => {
		const acceptedMove = { status: "accepted", action: "move", operationId: "op-1", restartRequired: true } as const;
		const acceptedPortable = { status: "accepted", action: "portable", operationId: "op-2", restartRequired: false } as const;
		expect(dataDirectoryConfirmAnswerSchema.parse(acceptedMove)).toEqual(acceptedMove);
		expect(dataDirectoryConfirmAnswerSchema.parse(acceptedPortable)).toEqual(acceptedPortable);
	});

	test("THE stale preview: the confirmation of a changed target refuses by name", () => {
		const answer = { status: "refused", refusal: { code: "folder_changed", path: CHOSEN } } as const;
		expect(dataDirectoryConfirmAnswerSchema.parse(answer)).toEqual(answer);
	});

	test("THE malformed confirmation: an id that binds nothing refuses by name", () => {
		const answer = { status: "refused", refusal: { code: "preview_unknown" } } as const;
		expect(dataDirectoryConfirmAnswerSchema.parse(answer)).toEqual(answer);
	});

	test("refuses an unknown action, a non-boolean restart flag and extra keys", () => {
		expect(dataDirectoryConfirmAnswerSchema.safeParse({ status: "accepted", action: "borrow", operationId: "op-1", restartRequired: true }).success).toBe(false);
		expect(dataDirectoryConfirmAnswerSchema.safeParse({ status: "accepted", action: "move", operationId: "op-1", restartRequired: "yes" }).success).toBe(false);
		expect(dataDirectoryConfirmAnswerSchema.safeParse({ status: "accepted", action: "move", operationId: "op-1", restartRequired: true, extra: 1 }).success).toBe(false);
	});
});

// ─── Part 2 — the operation lifecycle: progress, cancel ─────────────────────

const OPERATION_ID = "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e";

describe("operation request schema", () => {
	test("parses the bare operation id and refuses anything else on the wire", () => {
		expect(dataDirectoryOperationRequestSchema.parse({ operationId: OPERATION_ID })).toEqual({ operationId: OPERATION_ID });
		expect(dataDirectoryOperationRequestSchema.safeParse({ operationId: OPERATION_ID, path: CHOSEN }).success).toBe(false);
		expect(dataDirectoryOperationRequestSchema.safeParse({}).success).toBe(false);
		expect(dataDirectoryOperationRequestSchema.safeParse({ operationId: "" }).success).toBe(false);
	});
});

describe("operation status answer schema", () => {
	test("pins the exact phase vocabulary — the ui-texts step keys' facts", () => {
		const sortedPhases: readonly DataDirectoryOperationPhase[] = [...DATA_DIRECTORY_OPERATION_PHASES].sort();
		expect(sortedPhases).toEqual(["copying", "data", "preparing", "program", "snapshot", "switching", "verify", "verifying"]);
	});

	test("parses the running arm with bytes, files and both locations", () => {
		const running = {
			status: "running",
			action: "move",
			phase: "copying",
			filesDone: 12,
			filesTotal: 214,
			bytesDone: 5_000_000,
			bytesTotal: 80_000_000,
			activeLocation: ACTIVE_ROOT,
			pendingLocation: null,
			publishedLocation: null,
			restartRequired: true,
		} as const;
		expect(dataDirectoryOperationStatusAnswerSchema.parse(running)).toEqual(running);
	});

	test("totals are nullable until the walk's boundary fixes them; counts refuse negatives and an unknown phase", () => {
		const base = {
			status: "running",
			action: "move",
			phase: "preparing",
			filesDone: 0,
			filesTotal: null,
			bytesDone: 0,
			bytesTotal: null,
			activeLocation: ACTIVE_ROOT,
			pendingLocation: null,
			publishedLocation: null,
			restartRequired: true,
		} as const;
		expect(dataDirectoryOperationStatusAnswerSchema.parse(base)).toEqual(base);
		expect(dataDirectoryOperationStatusAnswerSchema.safeParse({ ...base, filesDone: -1 }).success).toBe(false);
		expect(dataDirectoryOperationStatusAnswerSchema.safeParse({ ...base, phase: "renaming" }).success).toBe(false);
		expect(dataDirectoryOperationStatusAnswerSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
	});

	test("parses completed both ways — the staged switch (restart required) and the portable assembly (none)", () => {
		const completedMove: OperationStatusAnswer = {
			status: "completed",
			action: "move",
			filesCopied: 214,
			bytesCopied: 80_000_000,
			activeLocation: ACTIVE_ROOT,
			pendingLocation: CHOSEN,
			publishedLocation: CHOSEN,
			pendingChoiceRefusal: null,
			leftBehindBackups: [],
			restartRequired: true,
		};
		const completedPortable: OperationStatusAnswer = {
			status: "completed",
			action: "portable",
			filesCopied: 900,
			bytesCopied: 400_000_000,
			activeLocation: ACTIVE_ROOT,
			pendingLocation: null,
			publishedLocation: `${DRIVE}/vt-copy`,
			pendingChoiceRefusal: null,
			leftBehindBackups: [{ path: "backups/notes.txt", reason: "unrecognized_backup_file" }],
			restartRequired: false,
		};
		expect(dataDirectoryOperationStatusAnswerSchema.parse(completedMove)).toEqual(completedMove);
		expect(dataDirectoryOperationStatusAnswerSchema.parse(completedPortable)).toEqual(completedPortable);
	});

	test("publishedLocation is required and nullable on the running and completed arms — DS-12.5 sends it on every answer", () => {
		// Absent — the wire refuses: the server always sends the field, so an
		// answer without it is not a status answer any more. A done screen
		// restored after re-opening settings reads it to know whether its
		// open-copy button has a folder.
		const completedWithout = {
			status: "completed" as const,
			action: "portable" as const,
			filesCopied: 900,
			bytesCopied: 400_000_000,
			activeLocation: ACTIVE_ROOT,
			pendingLocation: null,
			pendingChoiceRefusal: null,
			leftBehindBackups: [],
			restartRequired: false,
		};
		expect(dataDirectoryOperationStatusAnswerSchema.safeParse(completedWithout).success).toBe(false);
		const runningWithout = {
			status: "running" as const,
			action: "portable" as const,
			phase: "verify" as const,
			filesDone: 1,
			filesTotal: null,
			bytesDone: 10,
			bytesTotal: null,
			activeLocation: ACTIVE_ROOT,
			pendingLocation: null,
			restartRequired: false,
		};
		expect(dataDirectoryOperationStatusAnswerSchema.safeParse(runningWithout).success).toBe(false);
		// Present — the published package folder the done screen opens (a
		// null rides the same way: the state carries no folder to open).
		const completedWith = { ...completedWithout, publishedLocation: `${DRIVE}/vt-copy` };
		expect(dataDirectoryOperationStatusAnswerSchema.parse(completedWith)).toEqual(completedWith);
		const completedNull = { ...completedWithout, publishedLocation: null };
		expect(dataDirectoryOperationStatusAnswerSchema.parse(completedNull)).toEqual(completedNull);
		const runningWith = { ...runningWithout, publishedLocation: null };
		expect(dataDirectoryOperationStatusAnswerSchema.parse(runningWith)).toEqual(runningWith);
	});

	test("a completed move whose staged choice was refused carries the named refusal", () => {
		const answer: OperationStatusAnswer = {
			status: "completed",
			action: "move",
			filesCopied: 214,
			bytesCopied: 80_000_000,
			activeLocation: ACTIVE_ROOT,
			pendingLocation: null,
			// The copy stands published whatever the choice's staging did.
			publishedLocation: `${DRIVE}/vt-copy`,
			pendingChoiceRefusal: { code: "target_occupied" },
			leftBehindBackups: [],
			restartRequired: false,
		};
		expect(dataDirectoryOperationStatusAnswerSchema.parse(answer)).toEqual(answer);
	});

	test("parses stopped, failed (the cause refusal plus the partial-copy fact) and unknown", () => {
		const stopped = { status: "stopped", action: "move" } as const;
		const failed = {
			status: "failed",
			action: "portable",
			refusal: { code: "disk_full", requiredBytes: 400_000_000, freeBytes: 100_000 },
			partialCopyPath: `${DRIVE}/vt-partial`,
		} as const;
		const failedUntouched = { status: "failed", action: "move", refusal: { code: "checksum" }, partialCopyPath: null } as const;
		expect(dataDirectoryOperationStatusAnswerSchema.parse(stopped)).toEqual(stopped);
		expect(dataDirectoryOperationStatusAnswerSchema.parse(failed)).toEqual(failed);
		expect(dataDirectoryOperationStatusAnswerSchema.parse(failedUntouched)).toEqual(failedUntouched);
		expect(dataDirectoryOperationStatusAnswerSchema.parse({ status: "unknown" })).toEqual({ status: "unknown" });
		expect(dataDirectoryOperationStatusAnswerSchema.safeParse({ ...failed, partialCopyPath: "" }).success).toBe(false);
	});
});

describe("cancel and staged-switch cancel answers", () => {
	test("cancel_requested is the stop button's quiet acceptance", () => {
		expect(dataDirectoryCancelAnswerSchema.parse({ status: "cancel_requested" })).toEqual({ status: "cancel_requested" });
	});

	test("a cancelled id refuses by name — the vocabulary's operation_not_cancellable", () => {
		const answer = { status: "refused", refusal: { code: "operation_not_cancellable" } } as const;
		expect(dataDirectoryCancelAnswerSchema.parse(answer)).toEqual(answer);
	});

	test("the staged switch cancels quietly or refuses switch_unknown", () => {
		expect(dataDirectorySwitchCancelAnswerSchema.parse({ status: "cancelled" })).toEqual({ status: "cancelled" });
		const refused = { status: "refused", refusal: { code: "switch_unknown" } } as const;
		expect(dataDirectorySwitchCancelAnswerSchema.parse(refused)).toEqual(refused);
	});
});

// ─── Remove the override variable ────────────────────────────────────────────
// DS-13 part 1 (the supervisor's ruling of 2026-12-27): the contract shape
// lands with the block; the route/adapter/mechanism is the DS-12.4 backend
// part. The request is bound to this installation's own override — it takes
// NO path and NOTHING else.

describe("remove-override request schema", () => {
	test("an empty body is the whole request", () => {
		expect(dataDirectoryRemoveOverrideRequestSchema.parse({})).toEqual({});
	});

	test("a body carrying any key is refused on the wire — no path, ever", () => {
		expect(dataDirectoryRemoveOverrideRequestSchema.safeParse({ path: CHOSEN }).success).toBe(false);
		expect(dataDirectoryRemoveOverrideRequestSchema.safeParse({ confirm: true }).success).toBe(false);
	});
});

describe("remove-override answer schema", () => {
	test("accepted carries the recorded active location", () => {
		const answer = { status: "accepted", recordedLocation: ACTIVE_ROOT } as const;
		expect(dataDirectoryRemoveOverrideAnswerSchema.parse(answer)).toEqual(answer);
	});

	test("accepted refuses a missing or empty location", () => {
		expect(dataDirectoryRemoveOverrideAnswerSchema.safeParse({ status: "accepted" }).success).toBe(false);
		expect(dataDirectoryRemoveOverrideAnswerSchema.safeParse({ status: "accepted", recordedLocation: "" }).success).toBe(false);
	});

	test("refused names its cause from the shared vocabulary", () => {
		const machine = { status: "refused", refusal: { code: "override_machine_env" } } as const;
		expect(dataDirectoryRemoveOverrideAnswerSchema.parse(machine)).toEqual(machine);
		const record = { status: "refused", refusal: { code: "folder_unwritable", path: ACTIVE_ROOT } } as const;
		expect(dataDirectoryRemoveOverrideAnswerSchema.parse(record)).toEqual(record);
	});

	test("is strict on both arms", () => {
		expect(
			dataDirectoryRemoveOverrideAnswerSchema.safeParse({ status: "accepted", recordedLocation: ACTIVE_ROOT, extra: 1 })
				.success,
		).toBe(false);
		expect(dataDirectoryRemoveOverrideAnswerSchema.safeParse({ status: "done" }).success).toBe(false);
	});
});

// ─── Part 2 — the pre-store recovery surface ─────────────────────────────────

describe("recovery status schema", () => {
	test("location_missing carries the boot's facts, the previous location and the channel default", () => {
		const missing: DataDirectoryRecoveryStatus = {
			state: "location_missing",
			dataDir: ACTIVE_ROOT,
			settingsFile: `${DRIVE}/settings/location-selection.json`,
			previousLocation: `${DRIVE}/vibe-previous`,
			defaultLocation: `${DRIVE}/vibe-default`,
			actions: ["retry", "find_folder", "return_previous", "start_over"],
		};
		expect(dataDirectoryRecoveryStatusSchema.parse(missing)).toEqual(missing);
		expect(dataDirectoryRecoveryStatusSchema.safeParse({ ...missing, previousLocation: null }).success).toBe(true);
	});

	test("pins the exact per-state action lists — the ui-texts steps are the mapping", () => {
		const parsed = {
			missing: ["retry", "find_folder", "return_previous", "start_over"],
			changed: ["find_folder", "return_previous", "open_this_folder"],
			unwritable: ["retry", "find_folder"],
			damaged: ["find_folder"],
			newer: ["find_folder"],
			firstUse: ["copy_here", "connect_in_place", "start_fresh"],
		};
		const statusFor = (state: string, actions: readonly string[]): Record<string, unknown> => {
			switch (state) {
				case "missing":
					return { state: "location_missing", dataDir: ACTIVE_ROOT, settingsFile: `${DRIVE}/s.json`, previousLocation: null, defaultLocation: `${DRIVE}/d`, actions };
				case "changed":
					return { state: "location_changed", dataDir: ACTIVE_ROOT, settingsFile: `${DRIVE}/s.json`, previousLocation: null, actions };
				case "unwritable":
					return { state: "location_unwritable", dataDir: ACTIVE_ROOT, settingsFile: `${DRIVE}/s.json`, previousLocation: null, actions };
				case "damaged":
					return { state: "settings_damaged", settingsFile: `${DRIVE}/s.json`, actions };
				case "newer":
					return { state: "settings_newer", settingsFile: `${DRIVE}/s.json`, actions };
				default:
					return {
						state: "first_use",
						legacyDataDir: ACTIVE_ROOT,
						portableDataDir: `${DRIVE}/portable/data`,
						settingsFile: `${DRIVE}/s.json`,
						library: null,
						requiredBytes: null,
						actions,
					};
			}
		};
		expect(dataDirectoryRecoveryStatusSchema.parse(statusFor("missing", parsed.missing))).toMatchObject({ actions: parsed.missing });
		expect(dataDirectoryRecoveryStatusSchema.parse(statusFor("changed", parsed.changed))).toMatchObject({ actions: parsed.changed });
		expect(dataDirectoryRecoveryStatusSchema.parse(statusFor("unwritable", parsed.unwritable))).toMatchObject({ actions: parsed.unwritable });
		expect(dataDirectoryRecoveryStatusSchema.parse(statusFor("damaged", parsed.damaged))).toMatchObject({ actions: parsed.damaged });
		expect(dataDirectoryRecoveryStatusSchema.parse(statusFor("newer", parsed.newer))).toMatchObject({ actions: parsed.newer });
		expect(dataDirectoryRecoveryStatusSchema.parse(statusFor("first_use", parsed.firstUse))).toMatchObject({ actions: parsed.firstUse });
		for (const [state, actions] of Object.entries(parsed)) {
			expect(dataDirectoryRecoveryStatusSchema.safeParse({ ...statusFor(state, [...actions, "start_fresh"]) }).success).toBe(false);
		}
	});

	test("the damaged and newer states carry only the settings file — the boot never resolved a root", () => {
		const damaged: DataDirectoryRecoveryStatus = { state: "settings_damaged", settingsFile: `${DRIVE}/s.json`, actions: ["find_folder"] };
		expect(dataDirectoryRecoveryStatusSchema.parse(damaged)).toEqual(damaged);
		expect(dataDirectoryRecoveryStatusSchema.safeParse({ ...damaged, dataDir: ACTIVE_ROOT }).success).toBe(false);
	});

	test("first_use carries the choice's facts — the detected library, the portable target, the sizes", () => {
		const firstUse: DataDirectoryRecoveryStatus = {
			state: "first_use",
			legacyDataDir: ACTIVE_ROOT,
			portableDataDir: `${DRIVE}/portable/data`,
			settingsFile: `${DRIVE}/s.json`,
			library: {
				chatCount: 214,
				characterCount: 38,
				lastActivityAt: "2026-12-20T00:00:00.000Z",
				version: null,
				schemaOlder: false,
				libraryToken: null,
			},
			requiredBytes: 80_000_000,
			actions: ["copy_here", "connect_in_place", "start_fresh"],
		};
		expect(dataDirectoryRecoveryStatusSchema.parse(firstUse)).toEqual(firstUse);
		expect(dataDirectoryRecoveryStatusSchema.safeParse({ ...firstUse, requiredBytes: -1 }).success).toBe(false);
	});
});

describe("recovery action request and answer", () => {
	test("the request names the action and the confirmation flag, nothing else", () => {
		expect(dataDirectoryRecoveryActionRequestSchema.parse({ action: "retry", confirm: false })).toEqual({ action: "retry", confirm: false });
		expect(dataDirectoryRecoveryActionRequestSchema.safeParse({ action: "start_over", confirm: false, path: CHOSEN }).success).toBe(false);
		expect(dataDirectoryRecoveryActionRequestSchema.safeParse({ action: "borrow", confirm: true }).success).toBe(false);
	});

	test("the two-step actions are exactly start_over and open_this_folder — the corrections' confirmations", () => {
		expect([...DATA_DIRECTORY_RECOVERY_CONFIRM_ACTIONS].sort()).toEqual(["open_this_folder", "start_over"]);
	});

	test("accepted answers carry the operation id when an operation starts, and the restart fact", () => {
		const copyHere = { status: "accepted", action: "copy_here", operationId: OPERATION_ID, restartRequired: true } as const;
		const retry = { status: "accepted", action: "retry", operationId: null, restartRequired: false } as const;
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(copyHere)).toEqual(copyHere);
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(retry)).toEqual(retry);
	});

	test("a cancelled chooser answers no_selection — no work was done; a refused answer uses the shared vocabulary", () => {
		expect(dataDirectoryRecoveryActionAnswerSchema.parse({ status: "no_selection" })).toEqual({ status: "no_selection" });
		const refused = { status: "refused", refusal: { code: "insufficient_space", requiredBytes: 80_000_000 } } as const;
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(refused)).toEqual(refused);
		const confirmedRequired = { status: "refused", refusal: { code: "confirmation_required" } } as const;
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(confirmedRequired)).toEqual(confirmedRequired);
	});
});

// ─── DS-12 — the owner's decision of 2026-12-27 ──────────────────────────────
// The portable copy proceeds WITHOUT the backups the copy inventory cannot
// vouch for: the portable inspect arm and the completed operation arm carry
// `leftBehindBackups` (what stays behind / what actually stayed), and a
// program whose shipped manifest is missing, unreadable or malformed refuses
// the portable preview with `program_unverified` — the manifest's own reason
// rides as the fact; the composition's `source_program_refused` maps to the
// same code at operation time, so the failure screen reads the same sentence.

describe("the owner's 2026-12-27 additions", () => {
	test("program_unverified parses with each manifest reason and refuses a path or an unknown reason", () => {
		// The manifest's three and the structural three (windows-payload-
		// inventory.ts, riding the composition's source_program_refused
		// through the same code with the DS-12 wiring) — each parses under
		// its own name; a foreign reason or a stray path key is refused.
		for (const reason of [
			"payload_manifest_missing",
			"payload_manifest_unreadable",
			"payload_manifest_malformed",
			"partial_payload",
			"mixed_version_payload",
			"unreadable_drizzle_journal",
		] as const) {
			const refusal = { code: "program_unverified", reason } as const;
			expect(dataDirectoryRefusalSchema.parse(refusal)).toEqual(refusal);
		}
		expect(dataDirectoryRefusalSchema.safeParse({ code: "program_unverified", reason: "payload_manifest_missing", path: CHOSEN }).success).toBe(false);
		expect(dataDirectoryRefusalSchema.safeParse({ code: "program_unverified", reason: "payload_corrupted" }).success).toBe(false);
		expect(dataDirectoryRefusalSchema.safeParse({ code: "program_unverified" }).success).toBe(false);
	});

	test("the portable inspect arm carries the left-behind rows — empty when every backup rides, rows name the three families", () => {
		const base = {
			status: "inspected",
			action: "portable",
			previewId: "preview-1",
			target: { spelled: CHOSEN, real: CHOSEN, exists: true, topLevelEntryCount: 3 },
			kind: "empty",
			programBytes: 1_000,
			dataBytes: 40_000,
			requiredBytes: 60_000,
			freeBytes: 1_000_000,
		} as const;
		expect(dataDirectoryInspectAnswerSchema.parse({ ...base, leftBehindBackups: [] })).toEqual({ ...base, leftBehindBackups: [] });
		const withRows: InspectAnswer = {
			...base,
			leftBehindBackups: [
				{ path: "backups/notes.txt", reason: "unrecognized_backup_file" },
				{ path: "backups/legacy.zip", reason: "unverifiable_backup_archive" },
				{ path: "backups/carried.vtbackup", reason: "backup_archive_access_material" },
			],
		};
		expect(dataDirectoryInspectAnswerSchema.parse(withRows)).toEqual(withRows);
		expect(dataDirectoryInspectAnswerSchema.safeParse({ ...base, leftBehindBackups: [{ path: "backups/x", reason: "unmappable_path" }] }).success).toBe(false);
		expect(dataDirectoryInspectAnswerSchema.safeParse({ ...base, leftBehindBackups: [{ reason: "unrecognized_backup_file" }] }).success).toBe(false);
		expect(dataDirectoryInspectAnswerSchema.safeParse(base).success).toBe(false);
	});

	test("the move and connect inspect arms refuse a leftBehindBackups key — the array is the portable arm's fact", () => {
		const move = {
			status: "inspected",
			action: "move",
			previewId: "p",
			source: ACTIVE_ROOT,
			target: { spelled: CHOSEN, real: CHOSEN, exists: true, topLevelEntryCount: 0 },
			kind: "empty",
			subfolder: null,
			library: null,
			sourceBytes: 1,
			requiredBytes: 2,
			freeBytes: null,
		} as const;
		expect(dataDirectoryInspectAnswerSchema.safeParse({ ...move, leftBehindBackups: [] }).success).toBe(false);
		const connect = {
			status: "inspected",
			action: "connect",
			previewId: "p",
			target: { spelled: CHOSEN, real: CHOSEN, exists: true, topLevelEntryCount: 1 },
			kind: "vt-library",
			library: null,
			parentCandidate: false,
		} as const;
		expect(dataDirectoryInspectAnswerSchema.safeParse({ ...connect, leftBehindBackups: [] }).success).toBe(false);
	});

	test("the completed operation arm carries what actually stayed — the array is required, empty for a move", () => {
		const completedMove: OperationStatusAnswer = {
			status: "completed",
			action: "move",
			filesCopied: 1,
			bytesCopied: 2,
			activeLocation: ACTIVE_ROOT,
			pendingLocation: CHOSEN,
			publishedLocation: CHOSEN,
			pendingChoiceRefusal: null,
			leftBehindBackups: [],
			restartRequired: true,
		};
		const badMove = { ...completedMove, leftBehindBackups: undefined };
		expect(dataDirectoryOperationStatusAnswerSchema.safeParse(badMove).success).toBe(false);
		expect(dataDirectoryOperationStatusAnswerSchema.parse(completedMove)).toEqual(completedMove);
	});
});
