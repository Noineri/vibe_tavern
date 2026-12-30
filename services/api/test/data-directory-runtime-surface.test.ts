/**
 * DS-12's composition tail — the Data block's runtime surface factory
 * (`server/data-directory/runtime-surface.ts`) over a temp selection
 * record: the capability answers from the record AS IT STANDS, the in-use
 * family's facts re-read the record PER CALL (the record changes
 * mid-process — a staged switch another route wrote, then cancelled
 * through the SAME surface answers differently on the next inspect), the
 * staged-switch cancel rides the real store transition, and the
 * channel-unavailable surface answers an unmanaged boot with the
 * classifier's own reason while refusing a managed one loudly.
 *
 * Fixture discipline: fork #4 of data-directory-operations.test.ts's
 * world pattern (fork #3 is data-directory-recovery.test.ts — mkdtemp
 * `vt-` roots, real selection records through the store's own writers,
 * no env mutations). No databases are opened: the inspect targets stay
 * empty folders, so the snapshot and the journal reader never run.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	composeBootDataDirectorySurface,
	createChannelUnavailableSurface,
	createDataDirectoryRuntimeSurface,
	dataDirectoryRecoverySlice,
	PRODUCTION_INSPECTION_SCRATCH_DIR,
} from "../src/server/data-directory/runtime-surface.js";
import { DataRootUnresolvedError, type DataDirectoryFacts } from "../src/server/data-directory/boot-resolution.js";
import { DataLocationRefusedError } from "../src/server/data-directory/location-refusal.js";
import { StartupRefusedError } from "../src/server/startup-failure.js";
import type { DataDirectoryRecoveryStatus } from "@vibe-tavern/api-contracts";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	stagePendingChoice,
	writeLocationSelection,
} from "../src/server/data-directory/selection-store.js";
import { OVERRIDE_ENV_VARIABLE } from "../src/server/data-directory/override-removal.js";
import { DomainError } from "../src/shared/errors.js";

const SOURCE_ROOT = join(import.meta.dir, "..", "src");

/** The source-pin idiom (boot-resolution.test.ts's): comments stripped, so a
 *  pin names the CODE, never a comment's phrasing. */
async function readSource(...segments: string[]): Promise<string> {
	const source = await readFile(join(...segments), "utf8");
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/** A disposable world: the active root, the staged target (the pending
 *  choice's location), the record and the scratch. */
interface World {
	readonly root: string;
	readonly activeRoot: string;
	readonly pendingDir: string;
	readonly settingsFile: string;
	readonly scratch: string;
}

async function freshWorld(): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds12-surface-"));
	const activeRoot = join(root, "active");
	const pendingDir = join(root, "pending");
	const settingsDir = join(root, "selection");
	const scratch = join(root, "scratch");
	for (const dir of [activeRoot, pendingDir, settingsDir, scratch]) {
		await mkdir(dir, { recursive: true });
	}
	const settingsFile = join(settingsDir, "inno-setup.json");
	await writeLocationSelection(
		settingsFile,
		newSelectionRecord({ activeLocation: activeRoot, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
	);
	return { root, activeRoot, pendingDir, settingsFile, scratch };
}

function factsOf(world: World): DataDirectoryFacts {
	return {
		decision: "selected-location",
		settingsFile: world.settingsFile,
		channelDefaultDataDir: join(world.root, "channel-default"),
		installKind: "inno-setup",
		settingsFallback: null,
		programDir: join(world.root, "program"),
	};
}

describe("the data-directory runtime surface (DS-12's composition tail)", () => {
	it("the capability answers the record as it stands — pending switch, previous location, provenance", async () => {
		const world = await freshWorld();
		const surface = createDataDirectoryRuntimeSurface({
			facts: factsOf(world),
			activeRoot: world.activeRoot,
			liveDbPath: join(world.activeRoot, "vibe-tavern.db"),
			inspectionScratchDir: world.scratch,
			serverBusy: () => false,
			updateInFlight: () => false,
			overrideSource: () => "user-env",
			removeUserEnvVariable: async () => {},
		});
		const operationId = randomUUID();
		await stagePendingChoice(world.settingsFile, { location: world.pendingDir, operationId });

		const capability = await surface.readCapability();
		if (capability.status !== "managed") throw new Error("a managed surface answered the unavailable arm");
		expect(capability.installKind).toBe("inno-setup");
		expect(capability.portableCopyAvailable).toBe(true);
		expect(capability.activeLocation).toEqual({ path: world.activeRoot, kind: "selected" });
		expect(capability.pendingSwitch).toEqual({ location: world.pendingDir, operationId, chosenAt: expect.any(String) });
		expect(capability.previousLocation).toBeNull();
		expect(capability.override).toEqual({ source: "user-env" });
		expect(capability.settingsFallback).toBeNull();
	});

	it("the in-use facts re-read the record PER CALL — the same surface answers differently after the record changed", async () => {
		const world = await freshWorld();
		const surface = createDataDirectoryRuntimeSurface({
			facts: factsOf(world),
			activeRoot: world.activeRoot,
			liveDbPath: join(world.activeRoot, "vibe-tavern.db"),
			inspectionScratchDir: world.scratch,
			serverBusy: () => false,
			updateInFlight: () => false,
			overrideSource: () => null,
			removeUserEnvVariable: async () => {},
		});
		const operationId = randomUUID();
		await stagePendingChoice(world.settingsFile, { location: world.pendingDir, operationId });

		// The staged target is one of the install's in-use roots: the in-use
		// family answers before any content is read, with the folder's REAL
		// path as the fact (derived from the filesystem, never the spelled
		// form the request carried).
		const whilePending = await surface.inspectDataDirectory({ action: "connect", path: world.pendingDir });
		expect(whilePending).toEqual({
			status: "refused",
			action: "connect",
			refusal: { code: "folder_in_use", path: await realpath(world.pendingDir) },
		});

		// The staged switch cancels through the SAME surface — the real
		// store transition — and the NEXT inspect no longer sees the root as
		// in use. A boot-time snapshot of the record would still refuse.
		const cancel = await surface.cancelPendingSwitch({ operationId });
		expect(cancel).toEqual({ status: "cancelled" });

		const afterCancel = await surface.inspectDataDirectory({ action: "connect", path: world.pendingDir });
		if (afterCancel.status !== "inspected" || afterCancel.action !== "connect") {
			throw new Error(`the freed target refused: ${JSON.stringify(afterCancel)}`);
		}
		expect(afterCancel.kind).toBe("empty");
		expect(afterCancel.parentCandidate).toBe(false);
		expect(afterCancel.library).toBeNull();
	});

	it("an operation id that binds no pending choice refuses switch_unknown", async () => {
		const world = await freshWorld();
		const surface = createDataDirectoryRuntimeSurface({
			facts: factsOf(world),
			activeRoot: world.activeRoot,
			liveDbPath: join(world.activeRoot, "vibe-tavern.db"),
			inspectionScratchDir: world.scratch,
			serverBusy: () => false,
			updateInFlight: () => false,
			overrideSource: () => null,
			removeUserEnvVariable: async () => {},
		});
		expect(await surface.cancelPendingSwitch({ operationId: randomUUID() })).toEqual({
			status: "refused",
			refusal: { code: "switch_unknown" },
		});
	});

	it("the channel-unavailable surface answers the classifier's own reason and refuses every action", async () => {
		const surface = createChannelUnavailableSurface("dev");
		expect(await surface.readCapability()).toEqual({ status: "unavailable", reason: "dev" });
		// A DomainError's .message carries the details rendering — the
		// refusal's IDENTITY is asserted from the typed fields, never the
		// message string.
		// The refusal throws synchronously (the refuse closure is not async) —
		// caught as a plain throw, never as a rejected promise.
		let inspectRefusal: unknown = null;
		try {
			await surface.inspectDataDirectory({ action: "connect", path: join(tmpdir(), "vt-any") });
		} catch (error) {
			inspectRefusal = error;
		}
		expect(inspectRefusal).toBeInstanceOf(DomainError);
		expect((inspectRefusal as DomainError).details?.reason).toBe("dev");
		// The unavailable surface's refusals throw synchronously (the refuse
		// closure) — asserted as a function throw, never as a rejected
		// promise.
		expect(() => surface.readOperationStatus({ operationId: randomUUID() })).toThrow(DomainError);
		expect(() => surface.removeOverrideVariable({})).toThrow(DomainError);
	});

	it("a managed kind reaching the channel-unavailable surface is a wiring bug, thrown loudly", () => {
		expect(() => createChannelUnavailableSurface("standalone")).toThrow("facts carrier");
		expect(() => createChannelUnavailableSurface("npm")).toThrow("facts carrier");
	});

	it("the production scratch is exported as the ONE spelling, outside the movable tree", () => {
		expect(PRODUCTION_INSPECTION_SCRATCH_DIR).toBe(join(tmpdir(), "vibe-tavern-inspection"));
	});
});

describe("the remove-override action over the surface (DS-12.4)", () => {
	it("the surface's removal records the booted root FIRST, then runs the injected seam — accepted carries the recorded location", async () => {
		const world = await freshWorld();
		// The record starts at ANOTHER location: the anchor must rewrite it
		// to the booted root BEFORE the seam runs — the owner's order is the
		// requirement (the corrections' item 8).
		const otherRoot = join(world.root, "channel-default");
		await writeLocationSelection(
			world.settingsFile,
			newSelectionRecord({ activeLocation: otherRoot, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
		);
		const removals: Array<{ variable: string; recordAtCall: string | null }> = [];
		const surface = createDataDirectoryRuntimeSurface({
			facts: factsOf(world),
			activeRoot: world.activeRoot,
			liveDbPath: join(world.activeRoot, "vibe-tavern.db"),
			inspectionScratchDir: world.scratch,
			serverBusy: () => false,
			updateInFlight: () => false,
			overrideSource: () => "user-env",
			removeUserEnvVariable: async (variable) => {
				const read = await readLocationSelection(world.settingsFile);
				removals.push({ variable, recordAtCall: read.status === "ok" ? read.record.activeLocation : null });
			},
		});
		const answer = await surface.removeOverrideVariable({});
		expect(answer).toEqual({ status: "accepted", recordedLocation: world.activeRoot });
		// Exactly one removal call, naming the exact variable; at the moment
		// it ran, the record already named the override's root.
		expect(removals).toEqual([{ variable: OVERRIDE_ENV_VARIABLE, recordAtCall: world.activeRoot }]);
		// The record now names the booted root, the displaced location kept
		// as the previous working location (the anchor's own contract).
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`the anchored record reads ${record.status}`);
		expect(record.record.activeLocation).toBe(world.activeRoot);
		expect(record.record.previousWorkingLocation?.location).toBe(otherRoot);
	});
});

describe("the boot composition (DS-12's composition tail)", () => {
	it("an unmanaged boot answers the channel-unavailable surface with the classifier's own reason", async () => {
		const surface = await composeBootDataDirectorySurface({
			facts: undefined,
			activeRoot: join(tmpdir(), "vt-ds12-unmanaged"),
			liveDbPath: join(tmpdir(), "vt-ds12-unmanaged", "vibe-tavern.db"),
			serverBusy: () => false,
		});
		// This bun-test process classifies dev (boot-resolution.test.ts's own
		// pin) — the unavailable arm carries the classifier's reason verbatim.
		expect(await surface.readCapability()).toEqual({ status: "unavailable", reason: "dev" });
	});

	it("the managed branch primes the provenance at boot — null while no override governs", async () => {
		if (process.env.VIBE_TAVERN_DATA_DIR !== undefined) {
			// The real override governs this environment: the priming would
			// probe the REAL registry, which a test never touches.
			console.log("skipped — VIBE_TAVERN_DATA_DIR is set in this environment");
			return;
		}
		const world = await freshWorld();
		const surface = await composeBootDataDirectorySurface({
			facts: factsOf(world),
			activeRoot: world.activeRoot,
			liveDbPath: join(world.activeRoot, "vibe-tavern.db"),
			serverBusy: () => false,
		});
		const capability = await surface.readCapability();
		if (capability.status !== "managed") throw new Error("a managed composition answered the unavailable arm");
		expect(capability.override).toBeNull();
		expect(capability.activeLocation).toEqual({ path: world.activeRoot, kind: "selected" });
	});

	it("server-runtime composes the slice AFTER the adapter over its ONE busy answer, and the seed lives with the one-time passes", async () => {
		const runtimeSource = await readSource(join(SOURCE_ROOT, "server", "server-runtime.ts"));
		expect(runtimeSource).toContain("runtime.dataDirectory = await composeBootDataDirectorySurface(");
		expect(runtimeSource).toContain("serverBusy: runtime.serverBusy,");
		expect(runtimeSource).toContain("await ensureStartupSeedData(stores, tag);");
		// The composition reads runtime.serverBusy — the adapter must exist
		// first (the field is assigned in its constructor).
		expect(runtimeSource.indexOf("new RuntimeApiAdapter(")).toBeLessThan(
			runtimeSource.indexOf("runtime.dataDirectory = await composeBootDataDirectorySurface("),
		);
		// The production surface binds the ONE real removal mechanism
		// (DS-12.4) — no fake default exists that could reach the registry.
		const surfaceSource = await readSource(join(SOURCE_ROOT, "server", "data-directory", "runtime-surface.ts"));
		expect(surfaceSource).toContain("removeUserEnvVariable: removeUserEnvVariableFromWindowsEnvironment");
		const seedSource = await readSource(join(SOURCE_ROOT, "server", "startup-data-migrations.ts"));
		expect(seedSource).toContain("export async function ensureStartupSeedData");
		expect(seedSource).toContain("stores.uiSettings.ensureDefaults()");
	});
});

describe("the recovery slice from a caught boot failure (DS-12's composition tail)", () => {
	it("a typed location refusal mounts the named state with the refusal's own facts and the entry point's channel default", async () => {
		const world = await freshWorld();
		const previousDir = join(world.root, "previous");
		await mkdir(previousDir, { recursive: true });
		const identity = mintLibraryIdentity();
		await writeLocationSelection(world.settingsFile, {
			...newSelectionRecord({ activeLocation: world.activeRoot, activeIdentity: identity, completedInitialization: true }),
			previousWorkingLocation: { location: previousDir, identity },
		});
		const slice = dataDirectoryRecoverySlice(
			new DataLocationRefusedError("location_missing", { dataDir: world.pendingDir, settingsFile: world.settingsFile }, "refused"),
			{ dataDir: world.pendingDir, refusedBootChannelDefault: join(world.root, "channel-default") },
			() => {},
		);
		if (slice === undefined) throw new Error("a typed location refusal mounted nothing");
		expect(await slice.readRecoveryStatus()).toEqual({
			state: "location_missing",
			dataDir: world.pendingDir,
			settingsFile: world.settingsFile,
			previousLocation: previousDir,
			defaultLocation: join(world.root, "channel-default"),
			actions: ["retry", "find_folder", "return_previous", "start_over"],
		});
	});

	// DS-14.1: the first-use choice's refusal was a bare process.exit(1) before
	// this unit — the entry points now serve the recovery app, and the slice
	// mounts the first-use state over the resolution's own facts. The status's
	// library facts read the detected library (an empty fixture answers null —
	// no database stands there); requiredBytes stays null for the same reason —
	// DS-12.6's size walk needs the database and answers null when it fails
	// (the room ask at action time stays copy_here's own gate).
	it("the first-use choice's refusal mounts the first-use state with the resolution's own facts and the exact action tuple", async () => {
		const world = await freshWorld();
		const legacyDir = join(world.root, "legacy-library");
		const portableDir = join(world.root, "portable-default");
		await mkdir(legacyDir, { recursive: true });
		const slice = dataDirectoryRecoverySlice(
			new DataRootUnresolvedError(
				{
					kind: "first-use-choice-required",
					legacyDataDir: legacyDir,
					portableDataDir: portableDir,
					settingsFile: world.settingsFile,
				},
				"the data location needs an explicit first-use choice",
			),
			{ dataDir: legacyDir, refusedBootChannelDefault: join(world.root, "channel-default") },
			() => {},
		);
		if (slice === undefined) throw new Error("the first-use refusal mounted nothing");
		expect(await slice.readRecoveryStatus()).toEqual({
			state: "first_use",
			legacyDataDir: legacyDir,
			portableDataDir: portableDir,
			settingsFile: world.settingsFile,
			library: null,
			requiredBytes: null,
			actions: ["copy_here", "connect_in_place", "start_fresh"],
		});
	});

	it("a rejected record carried by the unresolved-root refusal mounts the damaged and newer settings states", async () => {
		const world = await freshWorld();
		for (const [reason, state] of [
			["malformed", "settings_damaged"],
			["unsupported_version", "settings_newer"],
		] as const) {
			const slice = dataDirectoryRecoverySlice(
				new DataRootUnresolvedError(
					{ kind: "settings-rejected", reason, detail: "the fixture's detail", settingsFile: world.settingsFile },
					"the data location record this build refuses",
				),
				{ dataDir: join(world.root, "channel-default"), refusedBootChannelDefault: join(world.root, "channel-default") },
				() => {},
			);
			if (slice === undefined) throw new Error(`the rejected record (${reason}) mounted nothing`);
			expect(await slice.readRecoveryStatus()).toEqual({
				state,
				settingsFile: world.settingsFile,
				actions: ["find_folder"],
			});
		}
	});

	it("the startup pass's one-writer phrases map through the attempt's carrier, each to its own state", async () => {
		const world = await freshWorld();
		const facts = factsOf(world);
		const attempts: Array<[StartupRefusedError, DataDirectoryRecoveryStatus["state"]]> = [
			[new StartupRefusedError("the data location is not available — the library's database is not there now; nothing was created"), "location_missing"],
			[new StartupRefusedError("the data location holds a different library — no readable stamp, the record confirms token t"), "location_changed"],
			[new StartupRefusedError("the data location cannot be written to — writing into the data dir was refused (EACCES)"), "location_unwritable"],
		];
		for (const [error, state] of attempts) {
			const slice = dataDirectoryRecoverySlice(error, { dataDir: world.activeRoot, dataDirectory: facts }, () => {});
			if (slice === undefined) throw new Error(`the phrase mapped to nothing: ${error.message}`);
			const status = await slice.readRecoveryStatus();
			expect(status.state).toBe(state);
			if (status.state === "location_missing" || status.state === "location_changed" || status.state === "location_unwritable") {
				expect(status.dataDir).toBe(world.activeRoot);
				expect(status.settingsFile).toBe(world.settingsFile);
			}
			// Only the location_missing arm carries the channel default (the
			// schema's own shape — start_over reads it there alone).
			if (status.state === "location_missing") {
				expect(status.defaultLocation).toBe(facts.channelDefaultDataDir);
			}
		}
	});

	it("a failure the mapping cannot name mounts nothing — and a startup phrase without a carrier mounts nothing", () => {
		expect(dataDirectoryRecoverySlice(new StartupRefusedError("the storage reconcile was denied"), { dataDir: "x" }, () => {})).toBeUndefined();
		expect(dataDirectoryRecoverySlice(new Error("accident"), { dataDir: "x" }, () => {})).toBeUndefined();
		expect(
			dataDirectoryRecoverySlice(
				new StartupRefusedError("the data location is not available — the library's database is not there now"),
				{ dataDir: "x" },
				() => {},
			),
		).toBeUndefined();
	});

	it("a state without a channel default is a wiring bug, thrown loudly", () => {
		expect(() =>
			dataDirectoryRecoverySlice(
				new DataLocationRefusedError("library_unwritable", { dataDir: "x", settingsFile: "s.json" }, "refused"),
				{ dataDir: "x" },
				() => {},
			),
		).toThrow("no channel default");
	});

	it("the rerun seam is the caller's — retry answers first and runs it in this process", async () => {
		const world = await freshWorld();
		let reruns = 0;
		const slice = dataDirectoryRecoverySlice(
			new DataLocationRefusedError("location_missing", { dataDir: world.activeRoot, settingsFile: world.settingsFile }, "refused"),
			{ dataDir: world.activeRoot, refusedBootChannelDefault: join(world.root, "channel-default") },
			() => {
				reruns += 1;
			},
		);
		if (slice === undefined) throw new Error("the slice mounted nothing");
		const answer = await slice.runRecoveryAction({ action: "retry", confirm: false });
		expect(answer).toEqual({ status: "accepted", action: "retry", operationId: null, restartRequired: false });
		expect(reruns).toBe(1);
	});

	it("both entry points thread the refused-boot channel default, and the catch wires the slice", async () => {
		const standalone = await readSource(join(SOURCE_ROOT, "server", "standalone-server.ts"));
		expect(standalone).toContain("refusedBootChannelDefault: refusedBootChannelDefault()");
		const npm = await readSource(join(SOURCE_ROOT, "server", "npm-server.ts"));
		expect(npm).toContain("refusedBootChannelDefault: refusedBootChannelDefault(PACKAGE_ROOT)");
		const runtime = await readSource(join(SOURCE_ROOT, "server", "server-runtime.ts"));
		expect(runtime).toContain("dataDirectory: dataDirectoryRecoverySlice(err, attemptConfig");
	});
});
