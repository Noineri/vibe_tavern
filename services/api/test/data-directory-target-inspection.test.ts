/**
 * DS-5_inspect — the target inspection through the REAL filesystem
 * (`domain/data-directory/target-inspection.ts`), over disposable roots.
 * forks: 2 — data-directory-inspect-mapping.test.ts and
 * data-directory-operations.test.ts reuse this file's world pattern
 * (mkdtemp `vt-` roots, real template-backed libraries held open, the
 * injected journal seam) under their own fixture names.
 * Every row of the plan's self-check lives here — existing WAL, incompatible DB,
 * foreign folder, alias, nesting and busy library — plus the plan's own
 * families: the empty destination (existing and not yet created), the
 * sanctioned adjacent data/ root (empty and occupied), the unavailable
 * targets, the application payload/rollback directories, link escapes,
 * the parent-candidate fact for a drive root or unrelated folder, and
 * the unit's required result pinned literally: the inspection answers
 * its facts while the target's own tree never moves (entry list, sizes
 * and modification times identical before and after; no stamp written;
 * no sidecar appears beside the target's database — the temp copy and
 * every sidecar it materializes live in the caller's scratch dir and
 * are gone when the answer returns).
 *
 * The library fixtures are real template-backed VT databases (createDb),
 * held OPEN with committed rows still in the WAL — the live shape an
 * inspection must account for without touching. mkdtemp `vt-ds5-inspect-`
 * roots; no manual rm of the roots (the test:file wrapper's private TEMP
 * root is swept on exit); no env mutations — the running journal seam is
 * an injected argument, the platform fold comes from the module's own
 * derivation.
 */
import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createDb, type AppDb } from "@vibe-tavern/db";
import { inspectTarget, type TargetInspection, type TargetInspectionInput } from "../src/domain/data-directory/target-inspection.js";
import { writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import { readLiveDbStamp, type LiveDbStamp } from "../src/domain/backup/live-db-stamp.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";
import { DomainError } from "../src/shared/errors.js";

/** The DB file that marks a directory as an existing VT library (the
 *  marker first-use.ts probes; a probe literal, not a derivation). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

const CHARACTER_AT = "2026-12-01T00:00:00.000Z";
const CHAT_AT = "2026-12-02T00:00:00.000Z";
/** The latest activity in the fixture library — the message's instant. */
const MESSAGE_AT = "2026-12-20T10:00:00.000Z";

/** One disposable world: an active library root, a program directory, a
 *  staged second root standing in for a busy library, and the caller's
 *  scratch dir the inspection copies into. */
interface World {
	readonly root: string;
	readonly activeRoot: string;
	readonly programDir: string;
	readonly stagedRoot: string;
	readonly scratch: string;
	/** The running journal seam — answers the fixture's own value so the
	 *  healthy row compares the target against an equal journal. */
	journalLastCreatedAt: number | null;
}

async function freshWorld(): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds5-inspect-"));
	const activeRoot = join(root, "active-library");
	const programDir = join(root, "program");
	const stagedRoot = join(root, "staged-library");
	await mkdir(activeRoot);
	await mkdir(programDir);
	await mkdir(stagedRoot);
	await Bun.write(join(activeRoot, LIBRARY_DB_FILENAME), "the running install's library marker");
	await Bun.write(join(stagedRoot, LIBRARY_DB_FILENAME), "another install's library marker");
	return {
		root,
		activeRoot,
		programDir,
		stagedRoot,
		scratch: join(root, "scratch"),
		journalLastCreatedAt: null,
	};
}

function inputFor(world: World, target: string, overrides: Partial<TargetInspectionInput> = {}): TargetInspectionInput {
	const journal: RunningMigrationJournal = {
		lastCreatedAt: world.journalLastCreatedAt,
		appliedMigrationCount: 1,
	};
	return {
		target,
		activeRoot: world.activeRoot,
		inUseRoots: [world.stagedRoot],
		programDir: world.programDir,
		inspectionScratchDir: world.scratch,
		readRunningMigrationJournal: async () => journal,
		...overrides,
	};
}

/** A real template-backed VT database with one character, one chat and one
 *  message, the connection left OPEN so the committed rows sit in the WAL —
 *  the live shape the inspection must read through its temp copy. */
async function plantLibrary(dir: string): Promise<{ db: AppDb; journalMax: number }> {
	const db = await createDb(join(dir, LIBRARY_DB_FILENAME));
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

/** The target's whole top-level shape — names, sizes and modification
 *  times: what "no mutation" is pinned against. */
async function treeSnapshot(dir: string): Promise<Record<string, { size: number; mtimeMs: number }>> {
	const out: Record<string, { size: number; mtimeMs: number }> = {};
	for (const name of (await readdir(dir)).sort()) {
		const st = await stat(join(dir, name));
		out[name] = { size: st.size, mtimeMs: st.mtimeMs };
	}
	return out;
}

/** Symlink or junction, as the platform wants it — the link-mechanism row. */
async function makeLink(target: string, link: string): Promise<void> {
	await symlink(target, link, process.platform === "win32" ? "junction" : "dir");
}

/** Narrow an answer to its unsafe refusal — never a resolved call mistaken
 *  for a pass, never a second invocation of a side-effecting action. */
function unsafeOf(answer: TargetInspection): { reason: string; detail: string } {
	if (answer.kind !== "unsafe") {
		throw new Error(`expected an unsafe refusal; got ${answer.kind}`);
	}
	return { reason: answer.reason, detail: answer.detail };
}

function unavailableOf(answer: TargetInspection): { reason: string; detail: string } {
	if (answer.kind !== "unavailable") {
		throw new Error(`expected an unavailable answer; got ${answer.kind}`);
	}
	return { reason: answer.reason, detail: answer.detail };
}

async function expectStorageRefusal(action: () => Promise<unknown>): Promise<DomainError> {
	try {
		await action();
	} catch (error) {
		if (error instanceof DomainError && error.kind === "Storage") return error;
		throw new Error(`expected a named Storage refusal; got ${String(error)}`);
	}
	throw new Error("expected the inspection to refuse; it resolved instead");
}

// ─── The empty destination ────────────────────────────────────────────────────

describe("inspectTarget — empty destinations", () => {
	it("answers empty for a target that does not exist under an existing parent", async () => {
		const world = await freshWorld();
		const answer = await inspectTarget(inputFor(world, join(world.root, "new-library")));
		expect(answer.kind).toBe("empty");
		if (answer.kind === "empty") {
			expect(answer.target.exists).toBe(false);
			expect(answer.target.topLevelEntryCount).toBe(0);
			expect(answer.sanctionedAdjacentRoot).toBe(false);
		}
	});

	it("answers empty for a target that exists as an empty directory", async () => {
		const world = await freshWorld();
		const target = join(world.root, "new-library");
		await mkdir(target);
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("empty");
		if (answer.kind === "empty") expect(answer.target.exists).toBe(true);
	});

	it("answers empty for a target under a missing mid-ancestor — creatable, not unavailable", async () => {
		const world = await freshWorld();
		const answer = await inspectTarget(inputFor(world, join(world.root, "ghost", "deep")));
		expect(answer.kind).toBe("empty");
	});
});

// ─── The library, the foreign folder, the unavailable target ─────────────────

describe("inspectTarget — an existing VT library", () => {
	it("classifies the library and answers its facts without touching it", async () => {
		const world = await freshWorld();
		const target = join(world.root, "existing-library");
		await mkdir(target);
		const { db, journalMax } = await plantLibrary(target);
		world.journalLastCreatedAt = journalMax;
		const before = await treeSnapshot(target);
		const dbStampBefore: LiveDbStamp = await readLiveDbStamp(join(target, LIBRARY_DB_FILENAME));

		const answer = await inspectTarget(inputFor(world, target));

		expect(answer.kind).toBe("vt-library");
		if (answer.kind !== "vt-library") return;
		expect(answer.libraryToken).toBeNull();
		expect(answer.db.status).toBe("ok");
		if (answer.db.status === "ok") {
			expect(answer.db.characterCount).toBe(1);
			expect(answer.db.chatCount).toBe(1);
			expect(answer.db.lastActivityAt).toBe(MESSAGE_AT);
			expect(answer.db.lastMigrationCreatedAt).toBe(journalMax);
			expect(answer.db.schemaOlder).toBe(false);
			expect(answer.db.walBytes).toBeGreaterThan(0);
			expect(answer.db.walFoldedFrames).toBeGreaterThan(0);
		}
		// The required result, pinned: nothing in the target moved, the
		// stamp was never written (the library has none — inspecting never
		// mints one), the preview stamp is the live read the later
		// publication compares, and the scratch dir is empty again.
		expect(await treeSnapshot(target)).toEqual(before);
		expect(await readLiveDbStamp(join(target, LIBRARY_DB_FILENAME))).toEqual(dbStampBefore);
		expect(answer.target.dbStamp).toEqual(dbStampBefore);
		expect(await Bun.file(join(target, ".vibe-tavern-library-stamp.json")).exists()).toBe(false);
		expect(await readdir(world.scratch)).toEqual([]);
		db.$client.close();
	});

	it("answers the library's own stamp token and app version as its identity facts", async () => {
		const world = await freshWorld();
		const target = join(world.root, "stamped-library");
		await mkdir(target);
		const { db } = await plantLibrary(target);
		// A pre-DS-3b stamp (no field): the token rides, the version is null.
		await writeLibraryStamp(target, "3f3b3b3b-1c1c-4d4d-9e9e-7a7a7a7a7a7a");
		const legacy = await inspectTarget(inputFor(world, target));
		expect(legacy.kind).toBe("vt-library");
		if (legacy.kind === "vt-library") {
			expect(legacy.libraryToken).toBe("3f3b3b3b-1c1c-4d4d-9e9e-7a7a7a7a7a7a");
			expect(legacy.libraryVersion).toBeNull();
		}
		// A stamp this build wrote: the version fact is the stamp's own.
		await writeLibraryStamp(target, "3f3b3b3b-1c1c-4d4d-9e9e-7a7a7a7a7a7a", "9.9.9-test");
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("vt-library");
		if (answer.kind === "vt-library") {
			expect(answer.libraryToken).toBe("3f3b3b3b-1c1c-4d4d-9e9e-7a7a7a7a7a7a");
			expect(answer.libraryVersion).toBe("9.9.9-test");
		}
		db.$client.close();
	});

	it("accounts for committed WAL rows while the library's writer is still open", async () => {
		const world = await freshWorld();
		const target = join(world.root, "live-library");
		await mkdir(target);
		const { db, journalMax } = await plantLibrary(target);
		world.journalLastCreatedAt = journalMax;
		// The writer stays OPEN: the committed rows live in the -wal and
		// the inspection must read them through its temp copy anyway.
		const before = await treeSnapshot(target);
		expect(before[`${LIBRARY_DB_FILENAME}-wal`]).toBeDefined();

		const answer = await inspectTarget(inputFor(world, target));

		expect(answer.kind).toBe("vt-library");
		if (answer.kind === "vt-library" && answer.db.status === "ok") {
			expect(answer.db.chatCount).toBe(1);
			expect(answer.db.characterCount).toBe(1);
			expect(answer.db.walBytes).toBeGreaterThan(0);
		}
		expect(await treeSnapshot(target)).toEqual(before);
		expect(await readdir(world.scratch)).toEqual([]);
		db.$client.close();
	});

	it("answers zero WAL bytes for a checkpointed library", async () => {
		const world = await freshWorld();
		const target = join(world.root, "settled-library");
		await mkdir(target);
		const { db, journalMax } = await plantLibrary(target);
		db.$client.run("PRAGMA wal_checkpoint(TRUNCATE)");
		world.journalLastCreatedAt = journalMax;
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("vt-library");
		if (answer.kind === "vt-library" && answer.db.status === "ok") expect(answer.db.walBytes).toBe(0);
		db.$client.close();
	});
});

describe("inspectTarget — incompatible databases", () => {
	it("refuses a newer schema with both journals' facts", async () => {
		const world = await freshWorld();
		const target = join(world.root, "newer-library");
		await mkdir(target);
		const { db, journalMax } = await plantLibrary(target);
		db.$client.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [
			"future-migration-row",
			journalMax + 5,
		]);
		world.journalLastCreatedAt = journalMax;
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("vt-library");
		if (answer.kind !== "vt-library") return;
		expect(answer.db.status).toBe("rejected");
		if (answer.db.status === "rejected") {
			expect(answer.db.reason).toBe("schema_newer");
			expect(answer.db.lastMigrationCreatedAt).toBe(journalMax + 5);
		}
		db.$client.close();
	});

	it("accepts an older supported schema with the migration fact", async () => {
		const world = await freshWorld();
		const target = join(world.root, "older-library");
		await mkdir(target);
		const { db, journalMax } = await plantLibrary(target);
		world.journalLastCreatedAt = journalMax + 1000;
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("vt-library");
		if (answer.kind !== "vt-library") return;
		expect(answer.db.status).toBe("ok");
		if (answer.db.status === "ok") expect(answer.db.schemaOlder).toBe(true);
		db.$client.close();
	});

	it("refuses the comparison when the RUNNING journal cannot answer — the safe direction", async () => {
		const world = await freshWorld();
		const target = join(world.root, "running-unknown-library");
		await mkdir(target);
		const { db, journalMax } = await plantLibrary(target);
		world.journalLastCreatedAt = null;
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("vt-library");
		if (answer.kind !== "vt-library") return;
		expect(answer.db.status).toBe("rejected");
		if (answer.db.status === "rejected") expect(answer.db.reason).toBe("schema_newer");
		db.$client.close();
	});

	it("refuses a corrupt database", async () => {
		const world = await freshWorld();
		const target = join(world.root, "corrupt-library");
		await mkdir(target);
		await Bun.write(join(target, LIBRARY_DB_FILENAME), "these are not database bytes at all");
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("vt-library");
		if (answer.kind !== "vt-library") return;
		expect(answer.db.status).toBe("rejected");
		if (answer.db.status === "rejected") expect(answer.db.reason).toBe("corrupt_db");
	});

	it("refuses a valid SQLite database that is not a Vibe Tavern library", async () => {
		const world = await freshWorld();
		const target = join(world.root, "foreign-sqlite");
		await mkdir(target);
		const { Database } = await import("bun:sqlite");
		const foreign = new Database(join(target, LIBRARY_DB_FILENAME));
		foreign.exec("CREATE TABLE their_stuff (id TEXT PRIMARY KEY)");
		foreign.exec("INSERT INTO their_stuff VALUES ('not-vt')");
		foreign.close();
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("vt-library");
		if (answer.kind !== "vt-library") return;
		expect(answer.db.status).toBe("rejected");
		if (answer.db.status === "rejected") expect(answer.db.reason).toBe("not_vt_database");
	});
});

describe("inspectTarget — unrelated contents and unavailable targets", () => {
	it("classifies a foreign folder as unrelated contents with the parent fact", async () => {
		const world = await freshWorld();
		const target = join(world.root, "foreign-folder");
		await mkdir(target);
		await Bun.write(join(target, "user-notes.txt"), "someone's folder");
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("unrelated-contents");
		if (answer.kind === "unrelated-contents") {
			expect(answer.parentCandidate).toBe(true);
			expect(answer.target.topLevelEntryCount).toBe(1);
		}
	});

	it("treats a directory named like the marker as unrelated contents", async () => {
		const world = await freshWorld();
		const target = join(world.root, "marker-lookalike");
		await mkdir(join(target, LIBRARY_DB_FILENAME), { recursive: true });
		const answer = await inspectTarget(inputFor(world, target));
		expect(answer.kind).toBe("unrelated-contents");
	});

	it("answers unavailable for a target that is a plain file", async () => {
		const world = await freshWorld();
		const target = join(world.root, "plain.txt");
		await Bun.write(target, "a file, not a folder");
		const answer = await inspectTarget(inputFor(world, target));
		expect(unavailableOf(answer).reason).toBe("not_a_directory");
	});

	it("answers unavailable for a target under a file ancestor", async () => {
		const world = await freshWorld();
		await Bun.write(join(world.root, "plain.txt"), "a file, not a folder");
		const answer = await inspectTarget(inputFor(world, join(world.root, "plain.txt", "child")));
		expect(unavailableOf(answer).reason).toBe("not_a_directory");
	});

	it("answers unavailable for a dangling link", async () => {
		const world = await freshWorld();
		const real = join(world.root, "link-target");
		await mkdir(real);
		const link = join(world.root, "dangling-link");
		await makeLink(real, link);
		await rm(real, { recursive: true });
		const answer = await inspectTarget(inputFor(world, link));
		expect(unavailableOf(answer).reason).toBe("broken_link");
	});

	// POSIX-only: a directory the process cannot list. Windows chmod
	// manages only the read-only bit, and an elevated run reads anything.
	const canTestUnreadable = process.platform !== "win32" && process.getuid?.() !== 0;
	(canTestUnreadable ? it : it.skip)("answers unavailable for a target the process cannot list", async () => {
		const world = await freshWorld();
		const target = join(world.root, "locked-folder");
		await mkdir(target);
		await Bun.write(join(target, "secret.txt"), "x");
		await chmod(target, 0o000);
		try {
			const answer = await inspectTarget(inputFor(world, target));
			expect(unavailableOf(answer).reason).toBe("unreadable");
		} finally {
			await chmod(target, 0o700);
		}
	});
});

// ─── The unsafe families, through the real walk ──────────────────────────────

describe("inspectTarget — unsafe targets", () => {
	it("refuses the active root through a case alias of its spelling", async () => {
		const world = await freshWorld();
		const cased = join(
			dirname(world.activeRoot),
			basename(world.activeRoot).toUpperCase(),
		);
		if (process.platform === "win32") {
			const answer = await inspectTarget(inputFor(world, cased));
			const refusal = unsafeOf(answer);
			expect(refusal.reason).toBe("self_copy");
			// The REAL path is the fact, derived from the filesystem: the
			// alias's own spelling may not be the folder's real one.
			if (answer.kind === "unsafe") expect(answer.real).toBe(await realpath(world.activeRoot));
		}
		// On a case-sensitive host the upper-cased spelling is a different
		// (nonexistent) path — the empty answer there; the fold semantics
		// are the pure table's rows.
		else {
			const answer = await inspectTarget(inputFor(world, cased));
			expect(answer.kind).toBe("empty");
		}
	});

	it("refuses nesting in either direction", async () => {
		const world = await freshWorld();
		const inside = unsafeOf(await inspectTarget(inputFor(world, join(world.activeRoot, "child"))));
		expect(inside.reason).toBe("nested");

		// The parent that CONTAINS the active root — and happens to contain
		// the program dir too: the nesting family answers before the
		// application family.
		const outside = unsafeOf(await inspectTarget(inputFor(world, world.root)));
		expect(outside.reason).toBe("nested");
	});

	it("refuses a busy library root the caller knows is in use", async () => {
		const world = await freshWorld();
		const refusal = unsafeOf(await inspectTarget(inputFor(world, world.stagedRoot)));
		expect(refusal.reason).toBe("in_use");
	});

	it("refuses a link that escapes to a safe folder, and reports the real path it lands on", async () => {
		const world = await freshWorld();
		const store = join(world.root, "real-store");
		await mkdir(store);
		const link = join(world.root, "link-store");
		await makeLink(store, link);
		// The real end of the link, derived from the filesystem — the fact
		// the answer's real path must land inside.
		const realStore = await realpath(store);
		const answer = await inspectTarget(inputFor(world, join(link, "deeper")));
		const refusal = unsafeOf(answer);
		expect(refusal.reason).toBe("link_escape");
		if (answer.kind === "unsafe") expect(answer.real.startsWith(realStore)).toBe(true);
	});

	it("reports the family verdict when a link disguises the active root", async () => {
		const world = await freshWorld();
		const link = join(world.root, "alias-to-active");
		await makeLink(world.activeRoot, link);
		const refusal = unsafeOf(await inspectTarget(inputFor(world, link)));
		expect(refusal.reason).toBe("self_copy");
	});

	it("refuses the program directory and its rollback directories", async () => {
		const world = await freshWorld();
		expect(unsafeOf(await inspectTarget(inputFor(world, world.programDir))).reason).toBe("application_directory");
		expect(unsafeOf(await inspectTarget(inputFor(world, join(world.programDir, "web")))).reason).toBe("application_directory");
		expect(
			unsafeOf(await inspectTarget(inputFor(world, join(world.programDir, ".old-1770000000000")))).reason,
		).toBe("application_rollback_directory");
		expect(
			unsafeOf(await inspectTarget(inputFor(world, join(world.programDir, ".old-1770000000000", "data")))).reason,
		).toBe("application_rollback_directory");
	});

	it("sanctions the distribution's own data/ root — empty and occupied", async () => {
		const world = await freshWorld();
		const adjacent = join(world.programDir, "data");
		const emptyAnswer = await inspectTarget(inputFor(world, adjacent));
		expect(emptyAnswer.kind).toBe("empty");
		if (emptyAnswer.kind === "empty") expect(emptyAnswer.sanctionedAdjacentRoot).toBe(true);

		await mkdir(adjacent);
		const { db, journalMax } = await plantLibrary(adjacent);
		world.journalLastCreatedAt = journalMax;
		const occupiedAnswer = await inspectTarget(inputFor(world, adjacent));
		expect(occupiedAnswer.kind).toBe("vt-library");
		if (occupiedAnswer.kind === "vt-library") expect(occupiedAnswer.sanctionedAdjacentRoot).toBe(true);
		db.$client.close();
	});
});

// ─── The scratch boundary's named storage refusals (OF-1's standing answer) ───

describe("inspectTarget — the scratch boundary", () => {
	it("refuses by name when the scratch volume cannot hold the inspection copy", async () => {
		const world = await freshWorld();
		const target = join(world.root, "big-library");
		await mkdir(target);
		const { db } = await plantLibrary(target);
		const refusal = await expectStorageRefusal(() =>
			inspectTarget(inputFor(world, target, { statFree: async () => 0 })),
		);
		expect(refusal.details?.["reason"]).toBe("insufficient_space");
		db.$client.close();
	});

	it("classifies a volume failure at the copy write through the ONE classifier", async () => {
		const world = await freshWorld();
		const target = join(world.root, "copy-fail-library");
		await mkdir(target);
		const { db } = await plantLibrary(target);
		const refusal = await expectStorageRefusal(() =>
			inspectTarget(inputFor(world, target, {
				writeInspectionCopy: async () => {
					const failure = new Error("volume write failed") as NodeJS.ErrnoException;
					failure.code = "EIO";
					throw failure;
				},
			})),
		);
		expect(refusal.details?.["reason"]).toBe("storage_failure");
		db.$client.close();
	});
});

// ─── The loud programming errors ──────────────────────────────────────────────

describe("inspectTarget — input validation", () => {
	it("refuses a relative target loudly", async () => {
		const world = await freshWorld();
		let thrown: unknown;
		try {
			await inspectTarget(inputFor(world, "relative/path"));
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(DomainError);
		if (thrown instanceof DomainError) expect(thrown.kind).toBe("Validation");
	});
});
