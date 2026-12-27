/**
 * DS-12.4's remove-override action — the adapter and the Windows seam
 * (`api/adapters/data-directory-override-removal.ts`,
 * `server/data-directory/override-removal.ts`), pinned over injected seams:
 * the owner's order of 2026-12-25 is the requirement (the corrections'
 * item 8) — a machine-level variable refuses `override_machine_env` and is
 * never touched; the override's root is recorded into the selection record
 * (anchorRecordToBootedRoot, the identity read from the library's stamp)
 * BEFORE the removal call, and the record's own refusal keeps the variable;
 * only then the variable leaves the USER-level environment; `accepted`
 * carries the recorded location. The route, the slice and the composition
 * wiring are pinned beside the surfaces and routes they join
 * (data-directory-runtime-surface.test.ts, data-directory-routes.test.ts,
 * data-directory-remote-token.test.ts).
 *
 * Fixture discipline: fork #5 of data-directory-operations.test.ts's world
 * pattern (fork #4 is data-directory-runtime-surface.test.ts — mkdtemp
 * `vt-` roots, real selection records through the store's own writers, no
 * env mutations, no databases opened). The removal seam is ALWAYS a fake
 * that records its calls — no real registry write, no real broadcast (the
 * batch's hazard rule); the production mechanism is pinned through its
 * exported argv builder, never through a spawn.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeOverrideVariable, type DataDirectoryOverrideRemovalDeps } from "../src/api/adapters/data-directory-override-removal.js";
import {
	OVERRIDE_ENV_VARIABLE,
	userEnvRemovalCommand,
} from "../src/server/data-directory/override-removal.js";
import {
	LIBRARY_STAMP_FILENAME,
	readLibraryStamp,
	writeLibraryStamp,
} from "../src/server/data-directory/library-stamp.js";
import {
	mintLibraryIdentity,
	newSelectionRecord,
	readLocationSelection,
	writeLocationSelection,
} from "../src/server/data-directory/selection-store.js";
import { DomainError } from "../src/shared/errors.js";

/** A disposable world: the override's root (the booted root) and the
 *  selection record's file. The record itself is written per test. */
interface World {
	readonly root: string;
	readonly activeRoot: string;
	readonly settingsFile: string;
}

async function freshWorld(): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds124-override-"));
	const activeRoot = join(root, "active");
	const settingsDir = join(root, "selection");
	for (const dir of [activeRoot, settingsDir]) {
		await mkdir(dir, { recursive: true });
	}
	const settingsFile = join(settingsDir, "standalone.json");
	return { root, activeRoot, settingsFile };
}

/** The record at a location that is NOT the override's root — so the
 *  anchor's rewrite (or its refusal) is visible. */
async function writeRecordAt(world: World, location: string): Promise<void> {
	await writeLocationSelection(
		world.settingsFile,
		newSelectionRecord({ activeLocation: location, activeIdentity: mintLibraryIdentity(), completedInitialization: true }),
	);
}

/** What the fake seam recorded: the exact variable, and the record's
 *  active location AT THE MOMENT of the call — the order's proof. */
interface RemovalCall {
	readonly variable: string;
	readonly recordAtCall: string | null;
}

function depsOf(world: World, overrides: Partial<DataDirectoryOverrideRemovalDeps> = {}): {
	deps: DataDirectoryOverrideRemovalDeps;
	removals: RemovalCall[];
} {
	const removals: RemovalCall[] = [];
	const deps: DataDirectoryOverrideRemovalDeps = {
		settingsFile: world.settingsFile,
		activeRoot: world.activeRoot,
		overrideSource: () => "user-env",
		removeUserEnvVariable: async (variable) => {
			const read = await readLocationSelection(world.settingsFile);
			removals.push({ variable, recordAtCall: read.status === "ok" ? read.record.activeLocation : null });
		},
		...overrides,
	};
	return { deps, removals };
}

describe("removeOverrideVariable — the order is the requirement (DS-12.4)", () => {
	it("a user-level variable: the record is anchored FIRST, then the seam runs once naming the exact variable; accepted carries the recorded location", async () => {
		const world = await freshWorld();
		const otherRoot = join(world.root, "channel-default");
		await writeRecordAt(world, otherRoot);
		// The library's own stamp stands: the identity is REUSED from it,
		// never minted (the anchor's identity contract).
		const token = mintLibraryIdentity().libraryToken;
		await writeLibraryStamp(world.activeRoot, token);
		const { deps, removals } = depsOf(world);

		const answer = await removeOverrideVariable({}, deps);

		expect(answer).toEqual({ status: "accepted", recordedLocation: world.activeRoot });
		// Exactly one removal, naming the exact variable — and at the moment
		// it ran, the record ALREADY named the override's root.
		expect(removals).toEqual([{ variable: OVERRIDE_ENV_VARIABLE, recordAtCall: world.activeRoot }]);
		// The record now names the override's root, the identity reused from
		// the stamp, the displaced location kept as the previous one.
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`the anchored record reads ${record.status}`);
		expect(record.record.activeLocation).toBe(world.activeRoot);
		expect(record.record.activeIdentity.libraryToken).toBe(token);
		expect(record.record.previousWorkingLocation?.location).toBe(otherRoot);
	});

	it("a user-level variable whose library has NO stamp: the mint stamps the library and the record carries the minted token", async () => {
		const world = await freshWorld();
		const otherRoot = join(world.root, "channel-default");
		await writeRecordAt(world, otherRoot);
		const { deps, removals } = depsOf(world);

		const answer = await removeOverrideVariable({}, deps);

		expect(answer).toEqual({ status: "accepted", recordedLocation: world.activeRoot });
		expect(removals).toEqual([{ variable: OVERRIDE_ENV_VARIABLE, recordAtCall: world.activeRoot }]);
		// The mint's stamp IS the record's identity — a later check re-reads
		// the stamp and compares (the anchor's mint contract).
		const stamp = await readLibraryStamp(world.activeRoot);
		if (stamp === null) throw new Error("the mint case wrote no library stamp");
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`the anchored record reads ${record.status}`);
		expect(record.record.activeIdentity.libraryToken).toBe(stamp.libraryToken);
	});

	it("a machine-level variable refuses override_machine_env before anything is written — the record untouched, no removal call", async () => {
		const world = await freshWorld();
		const otherRoot = join(world.root, "channel-default");
		await writeRecordAt(world, otherRoot);
		const { deps, removals } = depsOf(world, { overrideSource: () => "machine-env" });

		const answer = await removeOverrideVariable({}, deps);

		expect(answer).toEqual({ status: "refused", refusal: { code: "override_machine_env" } });
		expect(removals).toEqual([]);
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`the untouched record reads ${record.status}`);
		expect(record.record.activeLocation).toBe(otherRoot);
	});

	it("the record's own refusal is the answer and the variable stays — a rejected record answers the family's existing code", async () => {
		const world = await freshWorld();
		await Bun.write(world.settingsFile, "this is not a selection record at all");
		const { deps, removals } = depsOf(world);

		const answer = await removeOverrideVariable({}, deps);

		expect(answer).toEqual({ status: "refused", refusal: { code: "folder_unwritable", path: world.settingsFile } });
		expect(removals).toEqual([]);
		// The record stays rejected — the recovery UI owns the repair.
		const record = await readLocationSelection(world.settingsFile);
		expect(record.status).toBe("rejected");
	});

	it("a newer stamp this build never re-stamps over refuses newer_stamp_unreadable before the anchor and the removal", async () => {
		const world = await freshWorld();
		const otherRoot = join(world.root, "channel-default");
		await writeRecordAt(world, otherRoot);
		await Bun.write(
			join(world.activeRoot, LIBRARY_STAMP_FILENAME),
			JSON.stringify({ formatVersion: 99, libraryToken: "not-a-uuid" }),
		);
		const { deps, removals } = depsOf(world);

		const answer = await removeOverrideVariable({}, deps);

		expect(answer).toEqual({ status: "refused", refusal: { code: "newer_stamp_unreadable" } });
		expect(removals).toEqual([]);
		const record = await readLocationSelection(world.settingsFile);
		if (record.status !== "ok") throw new Error(`the untouched record reads ${record.status}`);
		expect(record.record.activeLocation).toBe(otherRoot);
	});

	it("a provenance that names no removable user-level variable is thrown loudly — the product never sends it, an answer would lie", async () => {
		const world = await freshWorld();
		const otherRoot = join(world.root, "channel-default");
		await writeRecordAt(world, otherRoot);
		for (const source of ["launcher", null] as const) {
			const { deps, removals } = depsOf(world, { overrideSource: () => source });
			let thrown: unknown = null;
			try {
				await removeOverrideVariable({}, deps);
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(DomainError);
			expect(removals).toEqual([]);
			const record = await readLocationSelection(world.settingsFile);
			if (record.status !== "ok") throw new Error(`the untouched record reads ${record.status}`);
			expect(record.record.activeLocation).toBe(otherRoot);
		}
	});
});

describe("the production removal mechanism — pinned through its argv, never through a spawn", () => {
	it("the command is the .NET user-scope deletion over a shell-free args array, broadcasting itself", () => {
		expect(userEnvRemovalCommand(OVERRIDE_ENV_VARIABLE)).toEqual([
			"powershell.exe",
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`[Environment]::SetEnvironmentVariable('${OVERRIDE_ENV_VARIABLE}', $null, 'User')`,
		]);
		// PowerShell's own quoting — a single quote in a name can never break
		// out of the payload (the name is app-controlled; the escape is
		// defense in depth).
		const odd = userEnvRemovalCommand("ODD'NAME");
		expect(odd[odd.length - 1]).toContain("'ODD''NAME'");
	});
});
