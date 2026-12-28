import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDirectoryCapabilitySchema } from "@vibe-tavern/api-contracts";
import {
	readCapability,
	type CapabilityOverrideSource,
	type DataDirectoryCapabilityDeps,
} from "../src/api/adapters/data-directory-capability.js";
import { newSelectionRecord, writeLocationSelection, mintLibraryIdentity } from "../src/server/data-directory/selection-store.js";

/**
 * The capability mapping's pins (DS-12): the unmanaged arm mirrors the
 * classifier, the managed arm derives from the boot's own facts and the
 * selection record, and every answer parses through the wire schema.
 * Fixtures live on their own `vt-` root under tmpdir() — never a real
 * profile location (the batch's hazard rule).
 */

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "vt-ds12-cap-"));
});

afterAll(async () => {
	await rm(root, { recursive: true, force: true });
});

/** Managed deps over the temp root — the composition's shape, facts only. */
function managedDeps(overrides: Partial<DataDirectoryCapabilityDeps> = {}): DataDirectoryCapabilityDeps {
	return {
		installKind: "standalone",
		dataDir: join(root, "active"),
		decision: "channel-default",
		settingsFile: join(root, "settings", "location.json"),
		settingsFallback: null,
		overrideSource: () => null,
		...overrides,
	};
}

async function writeRecord(settingsFile: string, pending: boolean, previous: boolean): Promise<void> {
	const identity = mintLibraryIdentity();
	let record = newSelectionRecord({
		activeLocation: join(root, "active"),
		activeIdentity: identity,
		completedInitialization: true,
	});
	if (previous) {
		record = { ...record, previousWorkingLocation: { location: join(root, "previous"), identity } };
	}
	if (pending) {
		record = {
			...record,
			pendingChoice: {
				location: join(root, "target"),
				operationId: "531b4d68-9b53-4c66-9d92-10f8b7c01234",
				chosenAt: "2026-12-26T10:00:00.000Z",
			},
		};
	}
	await writeLocationSelection(settingsFile, record);
}

describe("readCapability — the unmanaged arm", () => {
	it.each(["docker", "dev", "android"] as const)("mirrors the classifier's reason for %s", async (kind) => {
		const answer = await readCapability({ installKind: kind });
		expect(answer).toEqual({ status: "unavailable", reason: kind });
		dataDirectoryCapabilitySchema.parse(answer);
	});
});

describe("readCapability — the managed arm's wiring discipline", () => {
	it("refuses loudly when the managed facts are missing — a wiring bug, never a guessed answer", async () => {
		await expect(readCapability({ installKind: "standalone" })).rejects.toThrow(/wiring bug/);
	});
});

describe("readCapability — the managed arm's mapping", () => {
	it("standalone channel default: portable kind, portable copy available, every optional fact null", async () => {
		const answer = await readCapability(managedDeps());
		expect(answer).toEqual({
			status: "managed",
			installKind: "standalone",
			portableCopyAvailable: true,
			activeLocation: { path: join(root, "active"), kind: "portable" },
			pendingSwitch: null,
			previousLocation: null,
			override: null,
			settingsFallback: null,
		});
		dataDirectoryCapabilitySchema.parse(answer);
	});

	it("npm channel default: default kind, NO portable copy (the corrections' item 1 — the installer and ZIP channels only)", async () => {
		const answer = await readCapability(managedDeps({ installKind: "npm" }));
		expect(answer).toEqual({
			status: "managed",
			installKind: "npm",
			portableCopyAvailable: false,
			activeLocation: { path: join(root, "active"), kind: "default" },
			pendingSwitch: null,
			previousLocation: null,
			override: null,
			settingsFallback: null,
		});
		dataDirectoryCapabilitySchema.parse(answer);
	});

	it("inno-setup: default kind, portable copy available (the Windows installer channel)", async () => {
		const answer = await readCapability(managedDeps({ installKind: "inno-setup" }));
		expect(answer.status).toBe("managed");
		if (answer.status === "managed") {
			expect(answer.portableCopyAvailable).toBe(true);
			expect(answer.activeLocation.kind).toBe("default");
		}
	});

	it("a selected location is the chosen kind; an explicit override is too, with the seam's provenance riding", async () => {
		const selected = await readCapability(managedDeps({ decision: "selected-location" }));
		expect(selected.status).toBe("managed");
		if (selected.status === "managed") expect(selected.activeLocation.kind).toBe("selected");
		const overrideSource: CapabilityOverrideSource = "machine-env";
		const overridden = await readCapability(managedDeps({ decision: "explicit-data-override", overrideSource: () => overrideSource }));
		expect(overridden.status).toBe("managed");
		if (overridden.status === "managed") {
			expect(overridden.activeLocation.kind).toBe("selected");
			expect(overridden.override).toEqual({ source: "machine-env" });
		}
	});

	it("the record's staged switch and previous location ride the arm; a rejected record keeps neither", async () => {
		const settingsFile = managedDeps().settingsFile!;
		await writeRecord(settingsFile, true, true);
		const answer = await readCapability(managedDeps());
		expect(answer.status).toBe("managed");
		if (answer.status === "managed") {
			expect(answer.pendingSwitch).toEqual({
				location: join(root, "target"),
				operationId: "531b4d68-9b53-4c66-9d92-10f8b7c01234",
				chosenAt: "2026-12-26T10:00:00.000Z",
			});
			expect(answer.previousLocation).toBe(join(root, "previous"));
		}
		// A rejected record (not a record at all): nothing readable to keep —
		// the recovery surface's own reading.
		await mkdir(join(root, "rejected"), { recursive: true });
		const rejectedFile = join(root, "rejected", "location.json");
		await writeFile(rejectedFile, "not json at all\n", "utf8");
		const rejected = await readCapability(managedDeps({ settingsFile: rejectedFile }));
		expect(rejected.status).toBe("managed");
		if (rejected.status === "managed") {
			expect(rejected.pendingSwitch).toBeNull();
			expect(rejected.previousLocation).toBeNull();
		}
	});

	it("DS-8's read-only-program-folder fallback rides verbatim, the program folder included (DS-14.3's fact)", async () => {
		const fallbackFile = join(root, "fallback", "standalone-abc.json");
		const programDir = join(root, "program");
		const answer = await readCapability(
			managedDeps({ settingsFallback: { file: fallbackFile, reason: "program_dir_unwritable", programDir } }),
		);
		expect(answer.status).toBe("managed");
		if (answer.status === "managed") {
			expect(answer.settingsFallback).toEqual({ file: fallbackFile, reason: "program_dir_unwritable", programDir });
		}
	});
});
