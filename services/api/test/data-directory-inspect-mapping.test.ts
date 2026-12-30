/**
 * DS-12 part 2, the inspect mapping — the wire answer over the domain's
 * compositions (`api/adapters/data-directory-inspect.ts`), over disposable
 * roots: every refusal family mapped ONE TO ONE (the unsafe six, the
 * unavailable family, the rejected database's corrupt/not-vt and newer
 * arms), the three inspected arms with their byte facts through the REAL
 * copy inventory (same-PC for the move, portable with the collecting
 * answer for the portable clone), the program half from the shipped
 * payload manifest, the preview id minted through the binding only when
 * the whole inspected answer stands, and the owner's decision of
 * 2026-12-27: the left-behind backups never fail the preview.
 *
 * Fixture discipline: fork #1 of data-directory-target-inspection.test.ts's
 * world pattern (mkdtemp `vt-` roots, real template-backed VT databases
 * through createDb, the running journal seam injected, no env mutations).
 * The preview binding store is process-scoped — reset between tests and
 * in afterAll, the binding pins' own file's discipline.
 */
import { beforeEach, describe, expect, afterAll, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeFileSync } from "node:fs";
import { zipSync } from "fflate";
import { createDb, type AppDb } from "@vibe-tavern/db";
import { inspectDataDirectoryTarget, type DataDirectoryInspectDeps } from "../src/api/adapters/data-directory-inspect.js";
import { __resetPreviewBindingsForTests, consumePreviewBinding, mintPreviewBinding } from "../src/api/adapters/data-directory-preview-binding.js";
import { serializeWindowsPayloadManifest, WINDOWS_PAYLOAD_MANIFEST_FILENAME } from "../src/domain/data-directory/windows-payload-manifest.js";
import { STAGING_SPACE_MARGIN_BYTES, type StatFreeBytes } from "../src/domain/backup/storage-errors.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";
import type { DataDirectoryInspectAnswer } from "@vibe-tavern/api-contracts";
import { writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";

const DB_FILE = "vibe-tavern.db";
const WAL_FILE = "vibe-tavern.db-wal";
const CHARACTER_AT = "2026-12-01T00:00:00.000Z";
const CHAT_AT = "2026-12-02T00:00:00.000Z";
const MESSAGE_AT = "2026-12-20T10:00:00.000Z";
const STAMP_TOKEN = "3f3b3b3b-1c1c-4d4d-9e9e-7a7a7a7a7a7a";

interface World {
	readonly root: string;
	readonly activeRoot: string;
	readonly programDir: string;
	readonly stagedRoot: string;
	readonly scratch: string;
	/** The live database's bytes and the WAL's — the snapshot workspace the
	 *  room asks add (the fixtures' own sizes). */
	dbBytes: number;
	walBytes: number;
	/** The running journal seam's answer — set after a fixture library is
	 *  planted (the library's own journal high, or a shifted one). */
	journalLastCreatedAt: number | null;
	/** The free-space probe's recorded paths and its answer. */
	probePaths: string[];
	probeAnswer: number;
}

async function freshWorld(): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds12-map-"));
	const activeRoot = join(root, "active-library");
	const programDir = join(root, "program");
	const stagedRoot = join(root, "staged-library");
	await mkdir(activeRoot);
	await mkdir(join(activeRoot, "characters"), { recursive: true });
	await mkdir(join(activeRoot, "themes"), { recursive: true });
	await mkdir(programDir);
	await mkdir(stagedRoot);
	await Bun.write(join(activeRoot, DB_FILE), "d".repeat(120));
	await Bun.write(join(activeRoot, WAL_FILE), "w".repeat(30));
	await Bun.write(join(activeRoot, "characters/avatar.png"), "a".repeat(50));
	await Bun.write(join(activeRoot, "themes/dark.css"), "t".repeat(20));
	return {
		root,
		activeRoot,
		programDir,
		stagedRoot,
		scratch: join(root, "scratch"),
		dbBytes: 120,
		walBytes: 30,
		journalLastCreatedAt: null,
		probePaths: [],
		probeAnswer: 2 ** 40,
	};
}

function depsFor(world: World, overrides: Partial<DataDirectoryInspectDeps> = {}): DataDirectoryInspectDeps {
	const journal: RunningMigrationJournal = { lastCreatedAt: world.journalLastCreatedAt, appliedMigrationCount: 1 };
	const statFree: StatFreeBytes = async (path) => {
		world.probePaths.push(path);
		return world.probeAnswer;
	};
	return {
		activeRoot: world.activeRoot,
		inUseRoots: [world.stagedRoot],
		programDir: world.programDir,
		liveDbPath: join(world.activeRoot, DB_FILE),
		inspectionScratchDir: world.scratch,
		readRunningMigrationJournal: async () => journal,
		statFree,
		...overrides,
	};
}

function inspect(world: World, action: "move" | "connect" | "portable", path: string, overrides: Partial<DataDirectoryInspectDeps> = {}): Promise<DataDirectoryInspectAnswer> {
	return inspectDataDirectoryTarget({ action, path }, depsFor(world, overrides));
}

function refusalOf(answer: DataDirectoryInspectAnswer): Extract<DataDirectoryInspectAnswer, { status: "refused" }>["refusal"] {
	if (answer.status !== "refused") throw new Error(`expected a refusal; got ${answer.status}`);
	return answer.refusal;
}

/** A real template-backed VT database with one character, one chat and one
 *  message — the connection left OPEN so the committed rows sit in the WAL
 *  (the live shape the inspection reads through its temp copy). */
async function plantLibrary(dir: string): Promise<{ db: AppDb; journalMax: number }> {
	const db = await createDb(join(dir, DB_FILE));
	const client = db.$client;
	client.run("INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [
		"char-fixture",
		"Fixture Character",
		CHARACTER_AT,
		CHARACTER_AT,
	]);
	client.run("INSERT INTO chats (id, character_id, active_branch_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)", [
		"chat-fixture",
		"char-fixture",
		"branch-fixture",
		"Fixture Chat",
		CHAT_AT,
		CHAT_AT,
	]);
	client.run("INSERT INTO chat_branches (id, chat_id, label, created_at) VALUES (?, ?, ?, ?)", [
		"branch-fixture",
		"chat-fixture",
		"main",
		CHAT_AT,
	]);
	client.run(
		"INSERT INTO messages (id, chat_id, branch_id, role, author_type, position, content, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		["message-fixture", "chat-fixture", "branch-fixture", "user", "user", 0, "fixture message", "final", MESSAGE_AT, MESSAGE_AT],
	);
	const row = client.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1").get() as {
		created_at: unknown;
	} | null;
	const journalMax = row === null || typeof row.created_at !== "number" ? 0 : row.created_at;
	return { db, journalMax };
}

/** A database file named like the marker that is NOT a Vibe Tavern
 *  database — no migration journal (the not_vt_database family). */
async function plantForeignDb(dir: string): Promise<void> {
	const db = new Database(join(dir, DB_FILE));
	db.exec("CREATE TABLE just_a_table (x)");
	db.close();
}

/** The shipped payload manifest with one entry totalling `totalBytes` —
 *  the ground truth the portable preview reads its program half from. */
async function shipPayloadManifest(programDir: string, totalBytes: number): Promise<void> {
	const manifest = serializeWindowsPayloadManifest({
		kind: "ok",
		entries: [{ path: "web/bundle.js", bytes: totalBytes, sha256: "a".repeat(64) }],
		totalBytes,
	});
	await Bun.write(join(programDir, WINDOWS_PAYLOAD_MANIFEST_FILENAME), manifest);
}

beforeEach(() => {
	__resetPreviewBindingsForTests();
});

afterAll(() => {
	__resetPreviewBindingsForTests();
});

// ─── The move arm ─────────────────────────────────────────────────────────────

describe("the move arm", () => {
	it("answers the byte facts through the real inventory and mints the binding with the inspected baseline", async () => {
		const world = await freshWorld();
		const target = join(world.root, "destination");
		const answer = await inspect(world, "move", target);
		if (answer.status !== "inspected" || answer.action !== "move") throw new Error(`expected an inspected move; got ${answer.status}`);
		// The REAL path is the fact, derived from the filesystem: the
		// destination does not exist yet, so its real path is the real path
		// of the nearest existing ancestor plus the missing tail.
		const resolved = resolve(target);
		const realTarget = join(await realpath(world.root), "destination");
		expect(answer.source).toBe(world.activeRoot);
		expect(answer.kind).toBe("empty");
		expect(answer.subfolder).toBeNull();
		expect(answer.library).toBeNull();
		expect(answer.target).toEqual({ spelled: resolved, real: realTarget, exists: false, topLevelEntryCount: 0 });
		// The same-PC copy rides the content; the db trio rides as the
		// snapshot's workspace, never as raw files.
		expect(answer.sourceBytes).toBe(70);
		expect(answer.requiredBytes).toBe(70 + world.dbBytes + world.walBytes + STAGING_SPACE_MARGIN_BYTES);
		expect(answer.freeBytes).toBe(world.probeAnswer);
		// The binding: the minted id resolves to THIS action and the
		// inspection's own baseline facts.
		const consumed = consumePreviewBinding(answer.previewId);
		if (consumed.status !== "consumed") throw new Error("the minted preview id bound nothing");
		expect(consumed.binding.action).toBe("move");
		expect(consumed.binding.facts).toEqual({ spelled: resolved, real: realTarget, exists: false, topLevelEntryCount: 0, dbStamp: null });
		expect(consumePreviewBinding(answer.previewId).status).toBe("unknown");
	});

	it("a destination that holds other files gets the dedicated subfolder — and the probe asks the volume the copy lands on", async () => {
		const world = await freshWorld();
		const target = join(world.root, "busy-destination");
		await mkdir(target);
		await Bun.write(join(target, "unrelated.txt"), "u");
		const answer = await inspect(world, "move", target);
		if (answer.status !== "inspected" || answer.action !== "move") throw new Error(`expected an inspected move; got ${answer.status}`);
		// The subfolder's path is the destination's REAL path plus the tail —
		// the copy's actual destination, derived from the filesystem.
		const realDestination = await realpath(target);
		expect(answer.kind).toBe("unrelated-contents");
		expect(answer.subfolder).toEqual({ name: "VibeTavern", path: join(realDestination, "VibeTavern") });
		expect(world.probePaths).toContain(join(realDestination, "VibeTavern"));
	});

	it("maps the copy inventory's refusals: unmappable_path and the capacity refusal's disk_full facts", async () => {
		const world = await freshWorld();
		// A file whose name Win32 refuses to create through the normal API —
		// the \\?\ prefix on Windows, a direct write on POSIX (refused by the
		// Windows-destination rule all the same).
		const unfriendly = join(world.activeRoot, "con.txt");
		if (process.platform === "win32") {
			writeFileSync(`\\\\?\\${resolve(unfriendly)}`, "c".repeat(7));
		} else {
			await Bun.write(unfriendly, "c".repeat(7));
		}
		const unmappable = refusalOf(await inspect(world, "move", join(world.root, "destination")));
		expect(unmappable).toEqual({ code: "unmappable_path", path: "con.txt" });

		const shortWorld = await freshWorld();
		shortWorld.probeAnswer = 10;
		const short = refusalOf(await inspect(shortWorld, "move", join(shortWorld.root, "destination")));
		expect(short).toEqual({ code: "disk_full", requiredBytes: 70 + shortWorld.dbBytes + shortWorld.walBytes + STAGING_SPACE_MARGIN_BYTES, freeBytes: 10 });
	});
});

// ─── The connect arm ──────────────────────────────────────────────────────────

describe("the connect arm", () => {
	it("a recognized library answers its facts — counts, stamps, the version from the stamp, the token read as a fact", async () => {
		const world = await freshWorld();
		const target = join(world.root, "other-library");
		await mkdir(target);
		const { db, journalMax } = await plantLibrary(target);
		// A pre-DS-3b stamp (no field): the token rides, the version is null.
		await writeLibraryStamp(target, STAMP_TOKEN);
		world.journalLastCreatedAt = journalMax;
		const legacy = await inspect(world, "connect", target);
		if (legacy.status !== "inspected" || legacy.action !== "connect") throw new Error(`expected an inspected connect; got ${legacy.status}`);
		expect(legacy.library).toEqual({
			chatCount: 1,
			characterCount: 1,
			lastActivityAt: MESSAGE_AT,
			version: null,
			schemaOlder: false,
			libraryToken: STAMP_TOKEN,
		});
		// A stamp this build wrote: the fact's producer the contract reserved —
		// the stamp's app version rides beside the token.
		await writeLibraryStamp(target, STAMP_TOKEN, "9.9.9-test");
		const answer = await inspect(world, "connect", target);
		if (answer.status !== "inspected" || answer.action !== "connect") throw new Error(`expected an inspected connect; got ${answer.status}`);
		expect(answer.library).toEqual({
			chatCount: 1,
			characterCount: 1,
			lastActivityAt: MESSAGE_AT,
			version: "9.9.9-test",
			schemaOlder: false,
			libraryToken: STAMP_TOKEN,
		});
		await db.$client.close();
	});

	it("unrelated contents are the parent candidate; an empty folder is neither a library nor a parent", async () => {
		const world = await freshWorld();
		const busy = join(world.root, "busy");
		await mkdir(busy);
		await Bun.write(join(busy, "unrelated.txt"), "u");
		const busyAnswer = await inspect(world, "connect", busy);
		if (busyAnswer.status !== "inspected" || busyAnswer.action !== "connect") throw new Error("expected an inspected connect");
		expect(busyAnswer.kind).toBe("unrelated-contents");
		expect(busyAnswer.parentCandidate).toBe(true);
		expect(busyAnswer.library).toBeNull();

		const emptyAnswer = await inspect(world, "connect", join(world.root, "empty"));
		if (emptyAnswer.status !== "inspected" || emptyAnswer.action !== "connect") throw new Error("expected an inspected connect");
		expect(emptyAnswer.kind).toBe("empty");
		expect(emptyAnswer.parentCandidate).toBe(false);
		expect(emptyAnswer.library).toBeNull();
	});
});

// ─── The portable arm ─────────────────────────────────────────────────────────

describe("the portable arm", () => {
	it("answers the program half from the shipped manifest and the data half net of the left-behind backups", async () => {
		const world = await freshWorld();
		await shipPayloadManifest(world.programDir, 1000);
		const target = join(world.root, "package");
		const answer = await inspect(world, "portable", target);
		if (answer.status !== "inspected" || answer.action !== "portable") throw new Error(`expected an inspected portable; got ${answer.status}`);
		expect(answer.kind).toBe("empty");
		expect(answer.programBytes).toBe(1000);
		// The portable clone rides the same content here (no access material
		// in the fixture); the db trio rides as the snapshot workspace.
		expect(answer.dataBytes).toBe(70);
		expect(answer.requiredBytes).toBe(70 + world.dbBytes + world.walBytes + 1000 + STAGING_SPACE_MARGIN_BYTES);
		expect(answer.freeBytes).toBe(world.probeAnswer);
		expect(answer.leftBehindBackups).toEqual([]);
		const consumed = consumePreviewBinding(answer.previewId);
		if (consumed.status !== "consumed") throw new Error("the minted preview id bound nothing");
		expect(consumed.binding.action).toBe("portable");
	});

	it("a backup the inventory cannot vouch for never fails the preview — it is named left behind, one to one", async () => {
		const world = await freshWorld();
		await shipPayloadManifest(world.programDir, 1000);
		await mkdir(join(world.activeRoot, "backups"), { recursive: true });
		await Bun.write(join(world.activeRoot, "backups/broken.vtbackup"), Buffer.from(zipSync({ "raw.bin": new Uint8Array(16) })));
		await Bun.write(join(world.activeRoot, "backups/notes.txt"), "n".repeat(30));
		const answer = await inspect(world, "portable", join(world.root, "package"));
		if (answer.status !== "inspected" || answer.action !== "portable") throw new Error("expected an inspected portable");
		// The walk's sorted order; the totals already exclude the rows.
		expect(answer.leftBehindBackups).toEqual([
			{ path: "backups/broken.vtbackup", reason: "unverifiable_backup_archive" },
			{ path: "backups/notes.txt", reason: "unrecognized_backup_file" },
		]);
		expect(answer.dataBytes).toBe(70);
		expect(answer.requiredBytes).toBe(70 + world.dbBytes + world.walBytes + 1000 + STAGING_SPACE_MARGIN_BYTES);
	});

	it("a program whose shipped manifest is missing refuses program_unverified with the manifest's reason", async () => {
		const world = await freshWorld();
		const refusal = refusalOf(await inspect(world, "portable", join(world.root, "package")));
		expect(refusal).toEqual({ code: "program_unverified", reason: "payload_manifest_missing" });
	});
});

// ─── The refusal families, one to one ────────────────────────────────────────

describe("the refusal families", () => {
	it("maps every unsafe family to its own code, the real path as the fact", async () => {
		const world = await freshWorld();
		// The refusal's path is the folder's REAL path, derived from the
		// filesystem (the spelled roots above it may carry an alias): existing
		// folders through realpath, the not-yet-existing tails as the real
		// parent plus the missing tail.
		const realActive = await realpath(world.activeRoot);
		const realStaged = await realpath(world.stagedRoot);
		const realProgram = await realpath(world.programDir);
		expect(refusalOf(await inspect(world, "move", world.activeRoot))).toEqual({ code: "current_folder", path: realActive });
		expect(refusalOf(await inspect(world, "move", join(world.activeRoot, "inside")))).toEqual({ code: "nested_folder", path: join(realActive, "inside") });
		expect(refusalOf(await inspect(world, "move", world.stagedRoot))).toEqual({ code: "folder_in_use", path: realStaged });
		expect(refusalOf(await inspect(world, "move", join(world.programDir, "somedir")))).toEqual({ code: "application_directory", path: join(realProgram, "somedir") });
		expect(refusalOf(await inspect(world, "move", join(world.programDir, ".old-123")))).toEqual({ code: "application_rollback_directory", path: join(realProgram, ".old-123") });
		// The residual family: a link-mediated target whose real end is
		// otherwise safe is refused however safe that end looks — the real
		// location is the fact the sentence names.
		const plain = join(world.root, "plain-destination");
		await mkdir(plain);
		const link = join(world.root, "linked-destination");
		await symlink(plain, link, process.platform === "win32" ? "junction" : "dir");
		expect(refusalOf(await inspect(world, "move", link))).toEqual({ code: "link_escape", path: await realpath(plain) });
	});

	it("maps the unavailable family to folder_unavailable with the resolved spelling", async () => {
		const world = await freshWorld();
		const blocker = join(world.root, "blocker.txt");
		await Bun.write(blocker, "b");
		const throughFile = join(blocker, "child");
		expect(refusalOf(await inspect(world, "move", throughFile))).toEqual({ code: "folder_unavailable", path: resolve(throughFile) });
	});

	it("maps a rejected database one to one: corrupt and not-a-vt-database are damaged_data, a newer schema is newer_version with the stamp's version", async () => {
		const world = await freshWorld();
		const damaged = join(world.root, "damaged");
		await mkdir(damaged);
		await Bun.write(join(damaged, DB_FILE), "this is not a database");
		// The refusal's path is the folder's REAL path (derived from the
		// filesystem, never the spelled form).
		expect(refusalOf(await inspect(world, "connect", damaged))).toEqual({ code: "damaged_data", path: await realpath(damaged) });

		const foreign = join(world.root, "foreign-db");
		await mkdir(foreign);
		await plantForeignDb(foreign);
		expect(refusalOf(await inspect(world, "connect", foreign))).toEqual({ code: "damaged_data", path: await realpath(foreign) });

		const newer = join(world.root, "newer-library");
		await mkdir(newer);
		const { db, journalMax } = await plantLibrary(newer);
		world.journalLastCreatedAt = journalMax - 1;
		const realNewer = await realpath(newer);
		// No stamp, or a stamp that predates the field: the {version} fact
		// stays null.
		expect(refusalOf(await inspect(world, "connect", newer))).toEqual({ code: "newer_version", path: realNewer, version: null });
		// A stamp naming its writer's version: the refusal's {version} is the
		// sentence's fact — a newer Vibe Tavern names itself.
		await writeLibraryStamp(newer, STAMP_TOKEN, "9.9.9-newer");
		expect(refusalOf(await inspect(world, "connect", newer))).toEqual({ code: "newer_version", path: realNewer, version: "9.9.9-newer" });
		await db.$client.close();
	});

	it("maps the inspection copy's volume failure (OF-1): the space ask is disk_full with null facts, an access failure is access", async () => {
		const world = await freshWorld();
		const target = join(world.root, "other-library");
		await mkdir(target);
		const { db } = await plantLibrary(target);
		const enospc = await inspect(world, "move", target, {
			writeInspectionCopy: async () => {
				throw Object.assign(new Error("no room"), { code: "ENOSPC" });
			},
		});
		expect(refusalOf(enospc)).toEqual({ code: "disk_full", requiredBytes: null, freeBytes: null });
		const eio = await inspect(world, "move", target, {
			writeInspectionCopy: async () => {
				throw Object.assign(new Error("i/o"), { code: "EIO" });
			},
		});
		expect(refusalOf(eio)).toEqual({ code: "access" });
		await db.$client.close();
	});
});

// The mint discipline: mintPreviewBinding is imported above so the test file
// proves the adapter goes through the ONE store — a direct mint round-trips
// and consumes exactly as the adapter's ids do.
describe("the binding store the adapter mints through", () => {
	it("a directly minted id round-trips and consumes one-shot", () => {
		// The mint takes the inspection's own facts; the path here is derived
		// (the binding stores it as carried data and never reads it).
		const candidate = join(tmpdir(), "vt-ds12-mint-candidate");
		const id = mintPreviewBinding("connect", {
			spelled: candidate,
			real: candidate,
			exists: true,
			topLevelEntryCount: 2,
			dbStamp: null,
		});
		const consumed = consumePreviewBinding(id);
		if (consumed.status !== "consumed") throw new Error("the minted id bound nothing");
		expect(consumed.binding.action).toBe("connect");
		expect(consumed.binding.facts.topLevelEntryCount).toBe(2);
		expect(consumePreviewBinding(id).status).toBe("unknown");
	});
});
