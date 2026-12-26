import { describe, expect, test } from "bun:test";

import {
	DATA_DIRECTORY_INSPECT_ACTIONS,
	DATA_DIRECTORY_INSTALL_KINDS,
	dataDirectoryCapabilitySchema,
	dataDirectoryConfirmAnswerSchema,
	dataDirectoryConfirmRequestSchema,
	dataDirectoryInspectAnswerSchema,
	dataDirectoryInspectRequestSchema,
	dataDirectoryRefusalSchema,
	type DataDirectoryCapability,
	type DataDirectoryInstallKind,
	type DataDirectoryRefusal,
} from "../src/index.js";

// DS-11 part 1 (DATA_DIRECTORY_SWITCH_PLAN wave 4): the capability, inspect
// and confirm contracts. The self-check's three cases live here at the wire
// boundary: capability validation, the stale-preview refusal, the malformed
// confirmation (the confirm body takes the preview id and NOTHING else — a
// path key is refused on the wire, the plan's line 122).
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
		const answer = {
			status: "inspected",
			action: "portable",
			previewId: "preview-3",
			target,
			kind: "empty",
			programBytes: 250_000_000,
			dataBytes: 10_000_000,
			requiredBytes: 260_000_000,
			freeBytes: null,
		} as const;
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
		for (const code of ["current_folder", "nested_folder", "folder_in_use", "folder_unavailable", "damaged_data", "folder_unwritable", "folder_changed"] as const) {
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
