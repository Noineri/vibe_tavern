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
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	composeBootDataDirectorySurface,
	createChannelUnavailableSurface,
	createDataDirectoryRuntimeSurface,
	PRODUCTION_INSPECTION_SCRATCH_DIR,
} from "../src/server/data-directory/runtime-surface.js";
import type { DataDirectoryFacts } from "../src/server/data-directory/boot-resolution.js";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	stagePendingChoice,
	writeLocationSelection,
} from "../src/server/data-directory/selection-store.js";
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
		});
		const operationId = randomUUID();
		await stagePendingChoice(world.settingsFile, { location: world.pendingDir, operationId });

		// The staged target is one of the install's in-use roots: the in-use
		// family answers before any content is read.
		const whilePending = await surface.inspectDataDirectory({ action: "connect", path: world.pendingDir });
		expect(whilePending).toEqual({ status: "refused", action: "connect", refusal: { code: "folder_in_use", path: world.pendingDir } });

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
	});

	it("a managed kind reaching the channel-unavailable surface is a wiring bug, thrown loudly", () => {
		expect(() => createChannelUnavailableSurface("standalone")).toThrow("facts carrier");
		expect(() => createChannelUnavailableSurface("npm")).toThrow("facts carrier");
	});

	it("the production scratch is exported as the ONE spelling, outside the movable tree", () => {
		expect(PRODUCTION_INSPECTION_SCRATCH_DIR).toBe(join(tmpdir(), "vibe-tavern-inspection"));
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
		const seedSource = await readSource(join(SOURCE_ROOT, "server", "startup-data-migrations.ts"));
		expect(seedSource).toContain("export async function ensureStartupSeedData");
		expect(seedSource).toContain("stores.uiSettings.ensureDefaults()");
	});
});
