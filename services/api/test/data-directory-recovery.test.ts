/**
 * DS-12 part 2, the pre-store recovery surface — the wire answers over the
 * domain's services (`api/adapters/data-directory-recovery.ts`, the routes
 * in `api/routes/data-directory.ts`), over disposable roots:
 *
 *  - the status: each named state with its EXACT action tuple and exactly
 *    the facts its sentences' placeholders need (the schema's own parsed
 *    type round-trips every answer);
 *  - the two-step actions refuse `confirmation_required` before any work;
 *  - `find_folder`: a CANCELLED chooser and an UNAVAILABLE system dialog
 *    both answer the quiet `no_selection` and perform no work at all —
 *    the record on disk stands unchanged (the local desktop's manual path
 *    field stays workable); a chosen folder stages the switch flow's
 *    pending choice on an established record and REPAIRS a rejected
 *    record with a fresh one;
 *  - `retry` answers before the rerun and takes no restart;
 *  - the first-use choices run the ONE durable first-use transaction, and
 *    `copy_here` asks the room question first (`insufficient_space` with
 *    the required bytes) and starts the SAME operation lifecycle the Data
 *    block rides — its completion writes the first-use record at the copy.
 *
 * Fixture discipline: fork #3 of data-directory-operations.test.ts's
 * world pattern (itself fork #2 of data-directory-inspect-mapping.test.ts,
 * fork #1 of data-directory-target-inspection.test.ts — mkdtemp `vt-`
 * roots, real template-backed VT databases through createDb, the running
 * journal seam injected, no env mutations). The process-scoped stores are
 * reset between tests and the opened databases in afterAll.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono } from "hono";
import { createDb, type AppDb } from "@vibe-tavern/db";
import {
	dataDirectoryRecoveryActionAnswerSchema,
	dataDirectoryRecoveryStatusSchema,
} from "@vibe-tavern/api-contracts";
import { readRecoveryStatus, requiredBytesOfInventory, runRecoveryAction, type DataDirectoryRecoveryDeps, type FolderSelection } from "../src/api/adapters/data-directory-recovery.js";
import { buildCopyInventory } from "../src/domain/data-directory/copy-inventory.js";
import { readOperationStatus, __resetDataDirectoryOperationsForTests } from "../src/api/adapters/data-directory-operations.js";
import { __resetCopyOperationForTests } from "../src/domain/data-directory/copy-operation.js";
import { readLocationSelection, newSelectionRecord, writeLocationSelection, mintLibraryIdentity } from "../src/server/data-directory/selection-store.js";
import { writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import { createDataDirectoryRoutes, DATA_DIRECTORY_RECOVERY_ACTION_PATH, DATA_DIRECTORY_RECOVERY_STATUS_PATH } from "../src/api/routes/data-directory.js";
import { HOST_ACTIONS_LOCAL_MESSAGE } from "../src/api/routes/fs.js";
import { createRemoteAddressMiddleware } from "../src/server/remote-address.js";
import { recoveryErrorResponse } from "../src/server/recovery-app.js";

const DB_FILE = "vibe-tavern.db";
const CHARACTER_AT = "2026-12-01T00:00:00.000Z";
const CHAT_AT = "2026-12-02T00:00:00.000Z";

interface World {
	readonly root: string;
	/** The gone library's path — the location family's dataDir. */
	readonly dataDir: string;
	/** The detected legacy library — a REAL template-backed VT database. */
	readonly legacyDir: string;
	/** The portable location — the copy's destination and the fresh start's
	 *  location; doubles as the channel default (the ZIP channel's shape). */
	readonly portableDir: string;
	/** The previous working location — planted with a matching stamp for
	 *  the return action's identity check. */
	readonly previousDir: string;
	readonly settingsFile: string;
	readonly defaultLocation: string;
	readonly scratch: string;
	readonly legacyDb: AppDb;
	/** The free-space probe's answer, per test (the room ask's seam). */
	probeAnswer: number;
	/** The picker's answer, per test (the find_folder seam). */
	pickerAnswer: FolderSelection;
	/** How many times the retry's rerun ran. */
	reruns: number;
}

const openDbs: AppDb[] = [];

/** A real template-backed VT database with one character and one chat —
 *  the live shape the first-use facts' preview reads through its temp
 *  copy, and the source the first-use copy really moves. */
async function plantLegacyLibrary(dir: string): Promise<AppDb> {
	const db = await createDb(join(dir, DB_FILE));
	openDbs.push(db);
	const client = db.$client;
	client.run("INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [
		"char-fixture",
		"Fixture Character",
		CHARACTER_AT,
		CHARACTER_AT,
	]);
	client.run(
		"INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		["chat-fixture", "char-fixture", "branch-fixture", "Fixture Chat", CHAT_AT, CHAT_AT],
	);
	client.run("INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES (?, ?, ?, ?)", [
		"branch-fixture",
		"chat-fixture",
		"main",
		CHAT_AT,
	]);
	return db;
}

async function freshWorld(): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds12-rec-"));
	const dataDir = join(root, "gone-library");
	const legacyDir = join(root, "legacy-library");
	const portableDir = join(root, "portable");
	const previousDir = join(root, "previous-library");
	const settingsDir = join(root, "selection");
	for (const dir of [dataDir, legacyDir, portableDir, previousDir, settingsDir, join(root, "scratch")]) {
		await mkdir(dir, { recursive: true });
	}
	const legacyDb = await plantLegacyLibrary(legacyDir);
	return {
		root,
		dataDir,
		legacyDir,
		portableDir,
		previousDir,
		settingsFile: join(settingsDir, "standalone.json"),
		defaultLocation: portableDir,
		scratch: join(root, "scratch"),
		legacyDb,
		probeAnswer: 10 * 1024 * 1024 * 1024,
		pickerAnswer: { cancelled: true },
		reruns: 0,
	};
}

/** An established selection record naming `dataDir`, optionally carrying a
 *  previous working location (the return action's material). */
async function writeEstablishedRecord(world: World, previous?: { readonly location: string; readonly libraryToken: string }): Promise<void> {
	await writeLocationSelection(world.settingsFile, {
		...newSelectionRecord({
			activeLocation: world.dataDir,
			activeIdentity: mintLibraryIdentity(),
			completedInitialization: true,
		}),
		previousWorkingLocation:
			previous === undefined
				? null
				: { location: previous.location, identity: { libraryToken: previous.libraryToken, confirmedAt: "2026-12-01T00:00:00.000Z" } },
	});
}

function recoveryDeps(world: World, state: DataDirectoryRecoveryDeps["state"]): DataDirectoryRecoveryDeps {
	return {
		state,
		defaultLocation: world.defaultLocation,
		inspectionScratchDir: world.scratch,
		// The "running install" is at least as new as anything the template
		// library carries — the facts' preview must not reject the fixture
		// library as schema_newer.
		readRunningMigrationJournal: async () => ({ lastCreatedAt: Number.MAX_SAFE_INTEGER, appliedMigrationCount: 999 }),
		selectFolder: async () => world.pickerAnswer,
		rerunBoot: () => {
			world.reruns += 1;
		},
		statFree: async () => world.probeAnswer,
	};
}

const locationMissingState = (world: World): DataDirectoryRecoveryDeps["state"] => ({
	kind: "location-refused",
	code: "location_missing",
	dataDir: world.dataDir,
	settingsFile: world.settingsFile,
});

async function readRecord(world: World) {
	const read = await readLocationSelection(world.settingsFile);
	if (read.status !== "ok") throw new Error(`the fixture record did not read back (${read.status})`);
	return read.record;
}

/** The first-use copy runs detached over real files — a bounded, resolved-
 *  state wait for its terminal arm (no bare sleeps against hope). */
async function settledStatus(operationId: string) {
	for (let attempt = 0; attempt < 200; attempt++) {
		const answer = await readOperationStatus({ operationId });
		if (answer.status !== "running") return answer;
		await Bun.sleep(20);
	}
	throw new Error("the first-use copy never settled");
}

beforeEach(() => {
	__resetDataDirectoryOperationsForTests();
	__resetCopyOperationForTests();
});

afterAll(async () => {
	for (const db of openDbs.splice(0)) {
		db.$client.close();
	}
});

// ─── The status ──────────────────────────────────────────────────────────────

describe("readRecoveryStatus", () => {
	it("location_missing: the exact tuple and the default location, previousLocation null when the record keeps none", async () => {
		const world = await freshWorld();
		const status = await readRecoveryStatus(recoveryDeps(world, locationMissingState(world)));
		expect(status).toEqual({
			state: "location_missing",
			dataDir: world.dataDir,
			settingsFile: world.settingsFile,
			previousLocation: null,
			defaultLocation: world.defaultLocation,
			actions: ["retry", "find_folder", "return_previous", "start_over"],
		});
		// The schema's own parsed type round-trips the answer — the wire
		// contract, not just this call's shape.
		expect(dataDirectoryRecoveryStatusSchema.parse(status)).toEqual(status);
	});

	it("location_missing: previousLocation rides when the record keeps one", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world, { location: world.previousDir, libraryToken: "f8c1d2e3-1111-4222-8333-444455556666" });
		const status = await readRecoveryStatus(recoveryDeps(world, locationMissingState(world)));
		if (status.state !== "location_missing") throw new Error("wrong arm");
		expect(status.previousLocation).toBe(world.previousDir);
	});

	it("startup-location location_changed: the changed arm's tuple, open_this_folder offered", async () => {
		const world = await freshWorld();
		const status = await readRecoveryStatus(recoveryDeps(world, {
			kind: "startup-location",
			cause: "location_changed",
			dataDir: world.dataDir,
			settingsFile: world.settingsFile,
		}));
		expect(status).toEqual({
			state: "location_changed",
			dataDir: world.dataDir,
			settingsFile: world.settingsFile,
			previousLocation: null,
			actions: ["find_folder", "return_previous", "open_this_folder"],
		});
		expect(dataDirectoryRecoveryStatusSchema.parse(status)).toEqual(status);
	});

	it("DS-8's settings_unwritable maps to the unwritable arm's tuple; library_unwritable too", async () => {
		const world = await freshWorld();
		for (const code of ["settings_unwritable", "library_unwritable"] as const) {
			const status = await readRecoveryStatus(recoveryDeps(world, {
				kind: "location-refused",
				code,
				dataDir: world.dataDir,
				settingsFile: world.settingsFile,
			}));
			expect(status).toEqual({
				state: "location_unwritable",
				dataDir: world.dataDir,
				settingsFile: world.settingsFile,
				previousLocation: null,
				actions: ["retry", "find_folder"],
			});
		}
	});

	it("a rejected record: unreadable/malformed is the damaged arm, unsupported/newer the newer arm — settingsFile alone", async () => {
		const world = await freshWorld();
		const damaged = await readRecoveryStatus(recoveryDeps(world, { kind: "settings-rejected", reason: "malformed", settingsFile: world.settingsFile }));
		expect(damaged).toEqual({ state: "settings_damaged", settingsFile: world.settingsFile, actions: ["find_folder"] });
		const newer = await readRecoveryStatus(recoveryDeps(world, { kind: "settings-rejected", reason: "unsupported_version", settingsFile: world.settingsFile }));
		expect(newer).toEqual({ state: "settings_newer", settingsFile: world.settingsFile, actions: ["find_folder"] });
		expect(dataDirectoryRecoveryStatusSchema.parse(damaged)).toEqual(damaged);
		expect(dataDirectoryRecoveryStatusSchema.parse(newer)).toEqual(newer);
	});

	it("first_use: the detected library's facts ride through the ONE preview; requiredBytes is the copy probe's own neededBytes", async () => {
		const world = await freshWorld();
		const status = await readRecoveryStatus(recoveryDeps(world, {
			kind: "first-use-choice",
			legacyDataDir: world.legacyDir,
			portableDataDir: world.portableDir,
			settingsFile: world.settingsFile,
		}));
		// The SAME derivation the copy_here room probe runs — same source,
		// same mode, same probe seam: the status must show exactly its
		// number (DS-12.6's one-derivation requirement).
		const probe = await buildCopyInventory({
			dataDir: world.legacyDir,
			mode: "same-pc",
			liveDbPath: join(world.legacyDir, DB_FILE),
			destinationPath: world.portableDir,
			statFree: async () => world.probeAnswer,
		});
		if (probe.kind !== "ok") throw new Error(`the fixture probe refused: ${JSON.stringify(probe)}`);
		expect(status).toEqual({
			state: "first_use",
			legacyDataDir: world.legacyDir,
			portableDataDir: world.portableDir,
			settingsFile: world.settingsFile,
			library: {
				chatCount: 1,
				characterCount: 1,
				lastActivityAt: CHAT_AT,
				version: null,
				// The fixture's "running" journal is newer than the template
				// library's — the older-schema fact, a safeguard note, never a
				// refusal.
				schemaOlder: true,
				libraryToken: null,
			},
			requiredBytes: probe.neededBytes,
			actions: ["copy_here", "connect_in_place", "start_fresh"],
		});
		expect(dataDirectoryRecoveryStatusSchema.parse(status)).toEqual(status);
	});

	it("first_use: requiredBytes is the copy_here probe's number on the insufficient_capacity arm too", async () => {
		const world = await freshWorld();
		world.probeAnswer = 10; // bytes — the room ask fails; the size still answers
		const firstUse = {
			kind: "first-use-choice",
			legacyDataDir: world.legacyDir,
			portableDataDir: world.portableDir,
			settingsFile: world.settingsFile,
		} as const;
		const status = await readRecoveryStatus(recoveryDeps(world, firstUse));
		if (status.state !== "first_use") throw new Error("wrong arm");
		expect(status.requiredBytes).toBeGreaterThan(0);
		// The equality through the REAL action path: the press's room ask
		// refuses with the very number the status showed.
		const answer = await runRecoveryAction({ action: "copy_here", confirm: false }, recoveryDeps(world, firstUse));
		const parsed = dataDirectoryRecoveryActionAnswerSchema.parse(answer);
		if (parsed.status !== "refused" || parsed.refusal.code !== "insufficient_space") {
			throw new Error(`expected the insufficient_space refusal, got ${JSON.stringify(answer)}`);
		}
		if (status.requiredBytes === null) throw new Error("the status answered no size where the probe refused for room");
		expect(parsed.refusal.requiredBytes).toBe(status.requiredBytes);
	});

	it("first_use: a failed walk answers null and the status still answers", async () => {
		const world = await freshWorld();
		const notADir = join(world.root, "not-a-dir");
		await writeFile(notADir, "a file where the legacy library's folder would be");
		const status = await readRecoveryStatus(recoveryDeps(world, {
			kind: "first-use-choice",
			legacyDataDir: notADir,
			portableDataDir: world.portableDir,
			settingsFile: world.settingsFile,
		}));
		if (status.state !== "first_use") throw new Error("wrong arm");
		expect(status.library).toBeNull();
		expect(status.requiredBytes).toBeNull();
		expect(status.actions).toEqual(["copy_here", "connect_in_place", "start_fresh"]);
		expect(dataDirectoryRecoveryStatusSchema.parse(status)).toEqual(status);
	});

	it("first_use: a folder that holds no library answers library null, the choices stay", async () => {
		const world = await freshWorld();
		const status = await readRecoveryStatus(recoveryDeps(world, {
			kind: "first-use-choice",
			legacyDataDir: world.dataDir, // empty — no database marker
			portableDataDir: world.portableDir,
			settingsFile: world.settingsFile,
		}));
		if (status.state !== "first_use") throw new Error("wrong arm");
		expect(status.library).toBeNull();
		expect(status.actions).toEqual(["copy_here", "connect_in_place", "start_fresh"]);
	});
});

// ─── The actions ─────────────────────────────────────────────────────────────

// The mapping's ok arm rides the real status test above (the fixture probe
// answers ok there); this unit pins the arms a filesystem fixture on this
// machine cannot compose — the same-pc walk refuses unmappable_path on a
// name Windows itself refuses to create.
describe("requiredBytesOfInventory — the status's mapping over the ONE inventory answer", () => {
	it("insufficient_capacity rides its neededBytes; a refusal that names no size answers null", () => {
		expect(requiredBytesOfInventory({ kind: "refused", reason: "insufficient_capacity", neededBytes: 1234, freeBytes: 10 })).toBe(1234);
		expect(requiredBytesOfInventory({ kind: "refused", reason: "unmappable_path", offenders: [] })).toBeNull();
	});
});

describe("runRecoveryAction — the two-step confirms", () => {
	it("start_over without confirm refuses confirmation_required and performs no work", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const before = JSON.stringify(await readRecord(world));
		const answer = await runRecoveryAction({ action: "start_over", confirm: false }, recoveryDeps(world, locationMissingState(world)));
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(answer)).toEqual({
			status: "refused",
			refusal: { code: "confirmation_required" },
		});
		expect(JSON.stringify(await readRecord(world))).toBe(before);
	});

	it("open_this_folder without confirm refuses confirmation_required before any work", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const before = JSON.stringify(await readRecord(world));
		const answer = await runRecoveryAction({ action: "open_this_folder", confirm: false }, recoveryDeps(world, {
			kind: "startup-location",
			cause: "location_changed",
			dataDir: world.dataDir,
			settingsFile: world.settingsFile,
		}));
		expect(answer).toEqual({ status: "refused", refusal: { code: "confirmation_required" } });
		expect(JSON.stringify(await readRecord(world))).toBe(before);
	});

	it("start_over with confirm creates the new library at the channel default and keeps the gone location as previous", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const answer = await runRecoveryAction({ action: "start_over", confirm: true }, recoveryDeps(world, locationMissingState(world)));
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(answer)).toEqual({
			status: "accepted",
			action: "start_over",
			operationId: null,
			restartRequired: true,
		});
		const record = await readRecord(world);
		expect(record.activeLocation).toBe(resolve(world.defaultLocation));
		expect(record.completedInitialization).toBe(true);
		expect(record.previousWorkingLocation?.location).toBe(resolve(world.dataDir));
	});

	it("open_this_folder with confirm adopts the standing library: the record re-confirms its token", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const standingToken = "a1b2c3d4-1111-4222-8333-444455556666";
		await writeLibraryStamp(world.dataDir, standingToken);
		const answer = await runRecoveryAction({ action: "open_this_folder", confirm: true }, recoveryDeps(world, {
			kind: "startup-location",
			cause: "location_changed",
			dataDir: world.dataDir,
			settingsFile: world.settingsFile,
		}));
		expect(answer).toEqual({ status: "accepted", action: "open_this_folder", operationId: null, restartRequired: true });
		expect((await readRecord(world)).activeIdentity.libraryToken).toBe(standingToken);
	});

	it("return_previous runs the identity-checked return; accepted hands control to a fresh boot", async () => {
		const world = await freshWorld();
		const previousToken = "b2c3d4e5-1111-4222-8333-444455556666";
		await writeLibraryStamp(world.previousDir, previousToken);
		await writeEstablishedRecord(world, { location: world.previousDir, libraryToken: previousToken });
		const answer = await runRecoveryAction({ action: "return_previous", confirm: false }, recoveryDeps(world, locationMissingState(world)));
		expect(answer).toEqual({ status: "accepted", action: "return_previous", operationId: null, restartRequired: true });
		const record = await readRecord(world);
		expect(record.activeLocation).toBe(resolve(world.previousDir));
		expect(record.activeIdentity.libraryToken).toBe(previousToken);
	});

	it("return_previous over a changed previous library refuses folder_changed with its path", async () => {
		const world = await freshWorld();
		await writeLibraryStamp(world.previousDir, "c3d4e5f6-1111-4222-8333-444455556666");
		await writeEstablishedRecord(world, { location: world.previousDir, libraryToken: "d4e5f6a7-1111-4222-8333-444455556666" });
		const answer = await runRecoveryAction({ action: "return_previous", confirm: false }, recoveryDeps(world, locationMissingState(world)));
		expect(answer).toEqual({
			status: "refused",
			refusal: { code: "folder_changed", path: resolve(world.previousDir) },
		});
	});

	it("retry answers accepted with no restart and the rerun follows in this process", async () => {
		const world = await freshWorld();
		const answer = await runRecoveryAction({ action: "retry", confirm: false }, recoveryDeps(world, locationMissingState(world)));
		expect(answer).toEqual({ status: "accepted", action: "retry", operationId: null, restartRequired: false });
		expect(world.reruns).toBe(1);
	});

	it("an action the state's tuple does not offer is a wiring bug, thrown loudly", async () => {
		const world = await freshWorld();
		await expect(
			runRecoveryAction({ action: "start_over", confirm: true }, recoveryDeps(world, {
				kind: "first-use-choice",
				legacyDataDir: world.legacyDir,
				portableDataDir: world.portableDir,
				settingsFile: world.settingsFile,
			})),
		).rejects.toThrow();
	});
});

describe("runRecoveryAction — find_folder", () => {
	it("a cancelled chooser answers no_selection and performs NO work: the record stands unchanged", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const before = JSON.stringify(await readRecord(world));
		const answer = await runRecoveryAction({ action: "find_folder", confirm: false }, recoveryDeps(world, locationMissingState(world)));
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(answer)).toEqual({ status: "no_selection" });
		expect(JSON.stringify(await readRecord(world))).toBe(before);
	});

	it("an unavailable system dialog answers no_selection too — the local desktop's manual path field stays workable", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const before = JSON.stringify(await readRecord(world));
		world.pickerAnswer = { available: false };
		const answer = await runRecoveryAction({ action: "find_folder", confirm: false }, recoveryDeps(world, locationMissingState(world)));
		expect(answer).toEqual({ status: "no_selection" });
		expect(JSON.stringify(await readRecord(world))).toBe(before);
	});

	it("a chosen folder stages the switch flow's pending choice on an established record", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const chosen = join(world.root, "chosen");
		await mkdir(chosen);
		await writeFile(join(chosen, DB_FILE), "the marker");
		world.pickerAnswer = { path: chosen };
		const answer = await runRecoveryAction({ action: "find_folder", confirm: false }, recoveryDeps(world, locationMissingState(world)));
		expect(answer).toEqual({ status: "accepted", action: "find_folder", operationId: null, restartRequired: true });
		const record = await readRecord(world);
		expect(record.pendingChoice?.location).toBe(resolve(chosen));
		// The active location is untouched — the boot's own apply runs the
		// verified activation at the restart.
		expect(record.activeLocation).toBe(resolve(world.dataDir));
	});

	it("a chosen folder REPAIRS a rejected record with a fresh one naming the chosen library", async () => {
		const world = await freshWorld();
		await writeFile(world.settingsFile, "definitely not json");
		const chosen = join(world.root, "chosen");
		await mkdir(chosen);
		await writeFile(join(chosen, DB_FILE), "the marker");
		world.pickerAnswer = { path: chosen };
		const answer = await runRecoveryAction({ action: "find_folder", confirm: false }, recoveryDeps(world, {
			kind: "settings-rejected",
			reason: "malformed",
			settingsFile: world.settingsFile,
		}));
		expect(answer).toEqual({ status: "accepted", action: "find_folder", operationId: null, restartRequired: true });
		const record = await readRecord(world);
		expect(record.activeLocation).toBe(resolve(chosen));
		expect(record.completedInitialization).toBe(true);
	});

	it("a chosen folder that holds no library refuses folder_unavailable with its path", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const chosen = join(world.root, "chosen-empty");
		await mkdir(chosen);
		world.pickerAnswer = { path: chosen };
		const answer = await runRecoveryAction({ action: "find_folder", confirm: false }, recoveryDeps(world, locationMissingState(world)));
		expect(answer).toEqual({
			status: "refused",
			refusal: { code: "folder_unavailable", path: resolve(chosen) },
		});
	});
});

describe("runRecoveryAction — the first-use choices", () => {
	// The NARROWED arm, not the whole union: the override literal below
	// spreads this and rewrites `legacyDataDir` — spread of the union would
	// carry the location-refused arm too, and the rewritten key would be an
	// excess property there (the type gate's TS2353, fixed 2026-12-27).
	const firstUseState = (
		world: World,
	): Extract<DataDirectoryRecoveryDeps["state"], { kind: "first-use-choice" }> => ({
		kind: "first-use-choice",
		legacyDataDir: world.legacyDir,
		portableDataDir: world.portableDir,
		settingsFile: world.settingsFile,
	});

	it("connect_in_place adopts the detected library in place through the ONE transaction", async () => {
		const world = await freshWorld();
		const answer = await runRecoveryAction({ action: "connect_in_place", confirm: false }, recoveryDeps(world, firstUseState(world)));
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(answer)).toEqual({
			status: "accepted",
			action: "connect_in_place",
			operationId: null,
			restartRequired: true,
		});
		const record = await readRecord(world);
		expect(record.activeLocation).toBe(resolve(world.legacyDir));
		expect(record.completedInitialization).toBe(true);
	});

	it("connect_in_place over a library that vanished since the status refuses folder_unavailable", async () => {
		const world = await freshWorld();
		const answer = await runRecoveryAction({ action: "connect_in_place", confirm: false }, recoveryDeps(world, {
			...firstUseState(world),
			legacyDataDir: world.dataDir, // holds no library
		}));
		expect(answer).toEqual({
			status: "refused",
			refusal: { code: "folder_unavailable", path: resolve(world.dataDir) },
		});
	});

	it("start_fresh initializes the fresh library at the portable location", async () => {
		const world = await freshWorld();
		const answer = await runRecoveryAction({ action: "start_fresh", confirm: false }, recoveryDeps(world, firstUseState(world)));
		expect(answer).toEqual({ status: "accepted", action: "start_fresh", operationId: null, restartRequired: true });
		expect((await readRecord(world)).activeLocation).toBe(resolve(world.portableDir));
	});

	it("copy_here with no room on the destination refuses insufficient_space with the required bytes", async () => {
		const world = await freshWorld();
		world.probeAnswer = 10; // bytes — the room ask fails
		const answer = await runRecoveryAction({ action: "copy_here", confirm: false }, recoveryDeps(world, firstUseState(world)));
		const parsed = dataDirectoryRecoveryActionAnswerSchema.parse(answer);
		if (parsed.status !== "refused" || parsed.refusal.code !== "insufficient_space") {
			throw new Error(`expected the insufficient_space refusal, got ${JSON.stringify(answer)}`);
		}
		expect(parsed.refusal.requiredBytes).toBeGreaterThan(0);
	});

	it("copy_here accepted starts the SAME operation lifecycle; its completion writes the first-use record at the copy", async () => {
		const world = await freshWorld();
		const answer = await runRecoveryAction({ action: "copy_here", confirm: false }, recoveryDeps(world, firstUseState(world)));
		const parsed = dataDirectoryRecoveryActionAnswerSchema.parse(answer);
		if (parsed.status !== "accepted" || parsed.operationId === null) {
			throw new Error(`expected the accepted copy, got ${JSON.stringify(answer)}`);
		}
		expect(parsed.restartRequired).toBe(true);
		// The SAME lifecycle: the id answers on readOperationStatus.
		const settled = await settledStatus(parsed.operationId);
		if (settled.status !== "completed") throw new Error(`the copy did not complete: ${JSON.stringify(settled)}`);
		// The locations are the copy's REAL target, derived from the
		// filesystem (the copy published it, so the folder answers realpath).
		const realPortable = await realpath(world.portableDir);
		expect(settled.action).toBe("move");
		expect(settled.pendingLocation).toBe(realPortable);
		// The first-use copy published the library's new folder — the same
		// open-copy fact as the move lifecycle's completed arm (DS-12.5).
		expect(settled.publishedLocation).toBe(realPortable);
		expect(settled.restartRequired).toBe(true);
		// The copy stands at the destination and the first-use completion
		// named it — the next boot opens the copy.
		expect((await readRecord(world)).activeLocation).toBe(realPortable);
	});
});

// ─── The routes ──────────────────────────────────────────────────────────────

/**
 * The routes under the composition the serving app really mounts (the
 * remote-address middleware first, then the routes; the recovery app's
 * error mapping for the structured refusals): the peer address is
 * injected through the middleware's resolver seam, so a LAN peer and a
 * local peer play without a real socket or a real device.
 */
function routesAppWithPeer(peerIp: string, world: World, state: DataDirectoryRecoveryDeps["state"]) {
	const deps = recoveryDeps(world, state);
	const app = new Hono<{ Variables: { remoteIp: string } }>();
	app.onError(recoveryErrorResponse);
	app.use("*", createRemoteAddressMiddleware(() => peerIp));
	app.route("/", createDataDirectoryRoutes({
		readRecoveryStatus: () => readRecoveryStatus(deps),
		runRecoveryAction: (request) => runRecoveryAction(request, deps),
	}));
	return app;
}

describe("createDataDirectoryRoutes — the recovery surface", () => {
	it("a local peer reads the status: 200, the schema's own shape, no-store", async () => {
		const world = await freshWorld();
		const app = routesAppWithPeer("127.0.0.1", world, locationMissingState(world));
		const res = await app.request(DATA_DIRECTORY_RECOVERY_STATUS_PATH);
		expect(res.status).toBe(200);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = dataDirectoryRecoveryStatusSchema.parse(await res.json());
		expect(body.state).toBe("location_missing");
	});

	it("a LAN token holder is refused by name on the status: 403, the owner's sentence verbatim, no paths in the body", async () => {
		const world = await freshWorld();
		const app = routesAppWithPeer("192.168.1.50", world, locationMissingState(world));
		const res = await app.request(DATA_DIRECTORY_RECOVERY_STATUS_PATH, {
			headers: { Authorization: "Bearer valid-remote-token" },
		});
		expect(res.status).toBe(403);
		const body = (await res.json()) as { error: string };
		expect(body.error).toBe(HOST_ACTIONS_LOCAL_MESSAGE);
		expect(JSON.stringify(body)).not.toContain(world.dataDir);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
	});

	it("a LAN token holder is refused on the action route before any work: no record transition, no picker", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const before = JSON.stringify(await readRecord(world));
		const app = routesAppWithPeer("192.168.1.50", world, locationMissingState(world));
		const res = await app.request(DATA_DIRECTORY_RECOVERY_ACTION_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer valid-remote-token" },
			body: JSON.stringify({ action: "find_folder", confirm: false }),
		});
		expect(res.status).toBe(403);
		expect(JSON.stringify(await readRecord(world))).toBe(before);
	});

	it("a cancelled chooser performs no work AT THE ROUTE: no_selection, the record stands unchanged", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		const before = JSON.stringify(await readRecord(world));
		const app = routesAppWithPeer("127.0.0.1", world, locationMissingState(world));
		const res = await app.request(DATA_DIRECTORY_RECOVERY_ACTION_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "find_folder", confirm: false }),
		});
		expect(res.status).toBe(200);
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(await res.json())).toEqual({ status: "no_selection" });
		expect(JSON.stringify(await readRecord(world))).toBe(before);
	});

	it("an unavailable system dialog lets the local desktop's path field work: no_selection, nothing changed", async () => {
		const world = await freshWorld();
		await writeEstablishedRecord(world);
		world.pickerAnswer = { available: false };
		const before = JSON.stringify(await readRecord(world));
		const app = routesAppWithPeer("127.0.0.1", world, locationMissingState(world));
		const res = await app.request(DATA_DIRECTORY_RECOVERY_ACTION_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "find_folder", confirm: false }),
		});
		expect(res.status).toBe(200);
		expect(dataDirectoryRecoveryActionAnswerSchema.parse(await res.json())).toEqual({ status: "no_selection" });
		expect(JSON.stringify(await readRecord(world))).toBe(before);
	});

	it("a malformed action body is the named validation, the app's error mapping answers it", async () => {
		const world = await freshWorld();
		const app = routesAppWithPeer("127.0.0.1", world, locationMissingState(world));
		const res = await app.request(DATA_DIRECTORY_RECOVERY_ACTION_PATH, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "find_folder", confirm: false, path: "injected-path" }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: { kind: string } };
		expect(body.error.kind).toBe("Validation");
	});
});
