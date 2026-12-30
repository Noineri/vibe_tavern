/**
 * DS-12 part 2, the confirm and the operation lifecycle — the wire answers
 * over the domain's services (`api/adapters/data-directory-operations.ts`),
 * over disposable roots: the binding's one-confirm discipline (a reused id
 * is `preview_unknown`), the recheck through `sameTargetPreview` (a moved
 * target is `folder_changed`), the move accepted and completed with its
 * staged choice read back from the REAL selection record, the running
 * arm's phase and counters through the journal, the cancel honored before
 * publication (the parked stream seam) and refused past it, the connect
 * as the staged choice (completed at confirm; its cancel and the staged
 * switch's own cancel), the staging conflict's refusal, and the portable
 * composition through a REAL verified program (the completed arm naming
 * the staged left-behind rows; the failure arm carrying
 * `program_unverified` with the structural reason).
 *
 * Fixture discipline: fork #2 of data-directory-inspect-mapping.test.ts's
 * world pattern (itself fork #1 of data-directory-target-inspection.test.ts's
 * — mkdtemp `vt-` roots, real template-backed VT databases through
 * createDb, the running journal seam injected, no env mutations). The
 * process-scoped stores are reset between tests and in afterAll: the
 * preview bindings, the copy operation's slot, the composition guard and
 * the operation registry. The portable-completed fixture runs the REAL
 * payload composition (the DS-9 inventory test's synthetic distribution).
 */
import { afterEach, beforeEach, describe, expect, afterAll, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { zipSync } from "fflate";
import { createDb, type AppDb } from "@vibe-tavern/db";
import type { DataDirectoryOperationStatusAnswer } from "@vibe-tavern/api-contracts";
import { confirmDataDirectory, cancelOperation, cancelPendingSwitch, readOperationStatus, __resetDataDirectoryOperationsForTests, type DataDirectoryOperationsDeps } from "../src/api/adapters/data-directory-operations.js";
import { inspectDataDirectoryTarget, type DataDirectoryInspectDeps } from "../src/api/adapters/data-directory-inspect.js";
import { __resetPreviewBindingsForTests } from "../src/api/adapters/data-directory-preview-binding.js";
import { __resetCopyOperationForTests } from "../src/domain/data-directory/copy-operation.js";
import { __resetPortableCompositionForTests } from "../src/domain/data-directory/portable-composition-guard.js";
import { streamFileToFile } from "../src/domain/data-directory/copy-stream.js";
import { collectWindowsPayloadInventory, WINDOWS_EXECUTABLE_NAME } from "../src/domain/data-directory/windows-payload-inventory.js";
import { serializeWindowsPayloadManifest, WINDOWS_PAYLOAD_MANIFEST_FILENAME, writeWindowsPayloadManifest } from "../src/domain/data-directory/windows-payload-manifest.js";
import { readLocationSelection } from "../src/server/data-directory/selection-store.js";
import { STAGING_SPACE_MARGIN_BYTES, type StatFreeBytes } from "../src/domain/backup/storage-errors.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";

const DB_FILE = "vibe-tavern.db";
const WAL_FILE = "vibe-tavern.db-wal";
const CHARACTER_AT = "2026-12-01T00:00:00.000Z";
const CHAT_AT = "2026-12-02T00:00:00.000Z";
const MESSAGE_AT = "2026-12-20T10:00:00.000Z";

/** One synthetic runnable Windows distribution — the DS-9 inventory test's
 *  fixture, verbatim (ASCII-only so the byte totals pin exactly). */
const JOURNAL_BYTES = `${JSON.stringify({
	version: "7",
	dialect: "sqlite",
	entries: [
		{ idx: 0, version: "6", when: 1782435577546, tag: "0000_baseline", breakpoints: true },
		{ idx: 1, version: "6", when: 1782536341006, tag: "0001_preset_default_flag", breakpoints: true },
	],
})}\n`;
const PAYLOAD_FILES: Readonly<Record<string, string>> = {
	[WINDOWS_EXECUTABLE_NAME]: "synthetic-compiled-server-v1",
	"web/index.html": "<html>vibe tavern v1</html>",
	"web/assets/app-DLm4qz.js": "console.log('chunk v1');",
	"web/fonts/inter.woff2": "font-bytes-v1",
	"tokenizers/claude.json": "{\"name\":\"claude\"}",
	"tokenizers/qwen2.json": "{\"name\":\"qwen2\"}",
	"drizzle/meta/_journal.json": JOURNAL_BYTES,
	"drizzle/0000_baseline.sql": "CREATE TABLE baseline;",
	"drizzle/0001_preset_default_flag.sql": "ALTER TABLE presets ADD default_flag;",
	"prompts/summary-ai-prompt.md": "Summarize the scene. (v1)",
	"prompts/coauthor/base.md": "Coauthor base prompt (v1).",
	"prompts/experience-copilot/skills/scene.md": "Copilot scene skill (v1).",
};
const PAYLOAD_ENTRY_COUNT = Object.keys(PAYLOAD_FILES).length;

interface World {
	readonly root: string;
	readonly activeRoot: string;
	programDir: string;
	readonly settingsFile: string;
	readonly scratch: string;
	/** The ACTIVE library's real template-backed database — the snapshot's
	 *  live source, held OPEN so the WAL stands (the operations run a real
	 *  VACUUM INTO against it, never a fixture byte-string). */
	readonly db: AppDb;
	/** The live database's and WAL's measured byte sizes — the snapshot
	 *  workspace the room asks add (read while the connection is open; the
	 *  sizes are stable from here on). */
	dbBytes: number;
	walBytes: number;
	journalLastCreatedAt: number | null;
	probeAnswer: number;
	/** Overrides the deps' stream seam — set per test (the parked cancel). */
	streamFile: typeof streamFileToFile | undefined;
}

async function freshWorld(): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds12-ops-"));
	const activeRoot = join(root, "active-library");
	const programDir = join(root, "program");
	await mkdir(activeRoot);
	await mkdir(join(activeRoot, "characters"), { recursive: true });
	await mkdir(join(activeRoot, "themes"), { recursive: true });
	await mkdir(programDir);
	const db = await createDb(join(activeRoot, DB_FILE));
	openWorldDbs.push(db);
	const dbBytes = (await stat(join(activeRoot, DB_FILE))).size;
	const walBytes = (await stat(join(activeRoot, WAL_FILE)).catch(() => null))?.size ?? 0;
	await Bun.write(join(activeRoot, "characters/avatar.png"), "a".repeat(50));
	await Bun.write(join(activeRoot, "themes/dark.css"), "t".repeat(20));
	return {
		root,
		activeRoot,
		programDir,
		settingsFile: join(root, "selection", "standalone.json"),
		scratch: join(root, "scratch"),
		db,
		dbBytes,
		walBytes,
		journalLastCreatedAt: null,
		probeAnswer: 2 ** 40,
		streamFile: undefined,
	};
}

function depsFor(world: World, overrides: Partial<DataDirectoryOperationsDeps> = {}): DataDirectoryOperationsDeps {
	const journal: RunningMigrationJournal = { lastCreatedAt: world.journalLastCreatedAt, appliedMigrationCount: 1 };
	const statFree: StatFreeBytes = async () => world.probeAnswer;
	const inspect: DataDirectoryInspectDeps = {
		activeRoot: world.activeRoot,
		programDir: world.programDir,
		liveDbPath: join(world.activeRoot, DB_FILE),
		inspectionScratchDir: world.scratch,
		readRunningMigrationJournal: async () => journal,
		statFree,
	};
	return {
		...inspect,
		settingsFile: world.settingsFile,
		streamFile: world.streamFile,
		...overrides,
	};
}

/** Preview through the REAL inspect mapping, confirm through the adapter —
 *  the ONE flow the routes will serve. */
async function preview(world: World, action: "move" | "connect" | "portable", path: string): Promise<Extract<Awaited<ReturnType<typeof inspectDataDirectoryTarget>>, { status: "inspected" }>> {
	const answer = await inspectDataDirectoryTarget({ action, path }, depsFor(world));
	if (answer.status !== "inspected") throw new Error(`expected an inspected ${action}; got ${JSON.stringify(answer)}`);
	return answer;
}

async function confirm(world: World, previewId: string, overrides: Partial<DataDirectoryOperationsDeps> = {}): Promise<Awaited<ReturnType<typeof confirmDataDirectory>>> {
	return confirmDataDirectory({ previewId }, depsFor(world, overrides));
}

/** Poll the status until a terminal arm stands — a resolved-state wait, no
 *  bare sleeps over the park's 20 ms. */
async function waitForTerminal(operationId: string): Promise<DataDirectoryOperationStatusAnswer> {
	for (let attempt = 0; attempt < 500; attempt++) {
		const answer = await readOperationStatus({ operationId });
		if (answer.status !== "running") return answer;
		await new Promise((resolveTick) => setTimeout(resolveTick, 20));
	}
	throw new Error("the operation never settled");
}

/** A real template-backed VT database with one character, chat and message
 *  — left OPEN so the committed rows sit in the WAL (the live shape). */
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

/** The synthetic program's REAL shipped manifest — the inventory that
 *  verified the written tree, serialized beside it (the build scripts' own
 *  ship step), so the composition's structural check passes. */
async function buildVerifiedProgram(files: Readonly<Record<string, string>>): Promise<string> {
	const programDir = await mkdtemp(join(tmpdir(), "vt-ds12-ops-program-"));
	for (const [relativePath, content] of Object.entries(files)) {
		await mkdir(join(programDir, ...relativePath.split("/"), ".."), { recursive: true });
		await Bun.write(join(programDir, ...relativePath.split("/")), content);
	}
	const collected = await collectWindowsPayloadInventory(programDir);
	if (collected.kind !== "ok") throw new Error(`fixture: the synthetic program must verify (${JSON.stringify(collected)})`);
	await writeWindowsPayloadManifest(programDir, collected);
	return programDir;
}

/** A manifest that parses but vouches for entries that do not exist — the
 *  structural check's refusal at operation time. */
async function shipFakeManifest(programDir: string, totalBytes: number): Promise<void> {
	const manifest = serializeWindowsPayloadManifest({
		kind: "ok",
		entries: [{ path: "web/bundle.js", bytes: totalBytes, sha256: "a".repeat(64) }],
		totalBytes,
	});
	await Bun.write(join(programDir, WINDOWS_PAYLOAD_MANIFEST_FILENAME), manifest);
}

/** A well-formed v1 backup manifest for the given packed entries — the
 *  create side's own shape, the ONE parser accepts it (fork #1 of
 *  data-directory-copy-inventory.test.ts's manifestFor/writeArchive: the
 *  credential-bearing backup family's fixture here). */
function backupManifestFor(entries: readonly { path: string; bytes: Uint8Array }[]): Uint8Array {
	return Buffer.from(
		JSON.stringify({
			formatVersion: 1,
			kind: "full",
			vtVersion: "1.5.2-test",
			lastMigrationCreatedAt: null,
			appliedMigrationCount: 0,
			createdAt: "2026-12-26T00:00:00.000Z",
			sourcePlatform: process.platform,
			secretsIncluded: true,
			tracesIncluded: true,
			entries: entries.map((entry) => ({
				path: entry.path,
				size: entry.bytes.byteLength,
				sha256: createHash("sha256").update(entry.bytes).digest("hex"),
			})),
			skippedEntries: [],
		}),
	);
}

/** Write a real `.vtbackup` zip whose manifest lists exactly the packed
 *  entries — the shape the create side writes and the backup verification
 *  accepts up to the family the entries carry. */
async function writeVtBackupArchive(path: string, entries: readonly { path: string; bytes: Uint8Array }[]): Promise<void> {
	const files: Record<string, Uint8Array> = { "manifest.json": backupManifestFor(entries) };
	for (const entry of entries) files[entry.path] = entry.bytes;
	await Bun.write(path, Buffer.from(zipSync(files)));
}

beforeEach(() => {
	__resetPreviewBindingsForTests();
	__resetCopyOperationForTests();
	__resetPortableCompositionForTests();
	__resetDataDirectoryOperationsForTests();
});

afterEach(() => {
	__resetPreviewBindingsForTests();
	__resetCopyOperationForTests();
	__resetPortableCompositionForTests();
	__resetDataDirectoryOperationsForTests();
});

/** The worlds' active databases, closed when the file's tests are done —
 *  the deferred close checkpoints the WAL after every test has read. */
const openWorldDbs: AppDb[] = [];

afterAll(() => {
	__resetPreviewBindingsForTests();
	__resetCopyOperationForTests();
	__resetPortableCompositionForTests();
	__resetDataDirectoryOperationsForTests();
	for (const db of openWorldDbs) db.$client.close();
	openWorldDbs.length = 0;
});

// ─── The confirm's binding discipline ────────────────────────────────────────

describe("the confirm's binding discipline", () => {
	it("an id that binds nothing is preview_unknown; a consumed id is the same refusal", async () => {
		const world = await freshWorld();
		const refused = await confirm(world, "8ce8bec5-b15c-4d4e-9e6e-5aaaaaaaaaaa");
		expect(refused).toEqual({ status: "refused", refusal: { code: "preview_unknown" } });

		// The preview minted through the inspect mapping consumes one-shot:
		// the first confirm accepts, the second request with the same id is
		// the malformed-confirmation refusal.
		const target = join(world.root, "destination");
		const inspected = await preview(world, "connect", target);
		const first = await confirm(world, inspected.previewId);
		expect(first.status).toBe("accepted");
		const second = await confirm(world, inspected.previewId);
		expect(second).toEqual({ status: "refused", refusal: { code: "preview_unknown" } });
	});

	it("a target that changed after the preview is folder_changed with the real path", async () => {
		const world = await freshWorld();
		const target = join(world.root, "changing");
		const inspected = await preview(world, "connect", target);
		await mkdir(target);
		await Bun.write(join(target, "late.txt"), "arrived after the preview");
		const answer = await confirm(world, inspected.previewId);
		// The path is the REAL one — the recheck's own answer, derived from
		// the filesystem (the folder now exists).
		expect(answer).toEqual({ status: "refused", refusal: { code: "folder_changed", path: await realpath(target) } });
	});
});

// ─── The move lifecycle ──────────────────────────────────────────────────────

describe("the move lifecycle", () => {
	it("accepted mints the operation; the completed arm carries the copy's facts and the staged choice", async () => {
		const world = await freshWorld();
		const target = join(world.root, "destination");
		const inspected = await preview(world, "move", target);
		const accepted = await confirm(world, inspected.previewId);
		if (accepted.status !== "accepted" || accepted.action !== "move") throw new Error(`expected an accepted move; got ${JSON.stringify(accepted)}`);
		expect(accepted.restartRequired).toBe(true);

		const status = await waitForTerminal(accepted.operationId);
		if (status.status !== "completed" || status.action !== "move") throw new Error(`expected a completed move; got ${JSON.stringify(status)}`);
		// The location is the copy's REAL target, derived from the filesystem
		// — the copy published it, so the folder now answers realpath.
		const realTarget = await realpath(target);
		expect(status.filesCopied).toBe(2);
		expect(status.bytesCopied).toBe(70);
		expect(status.activeLocation).toBe(world.activeRoot);
		expect(status.pendingLocation).toBe(realTarget);
		// The copy published the library's new folder — the done screen's
		// open-copy fact (DS-12.5's always-sent wire field).
		expect(status.publishedLocation).toBe(realTarget);
		expect(status.pendingChoiceRefusal).toBeNull();
		expect(status.leftBehindBackups).toEqual([]);
		expect(status.restartRequired).toBe(true);

		// The staged choice stands in the REAL selection record — the copy
		// operation's tail wrote it through the settings file.
		const read = await readLocationSelection(world.settingsFile);
		if (read.status !== "ok") throw new Error(`expected a readable record; got ${read.status}`);
		expect(read.record.pendingChoice?.location).toBe(realTarget);
		expect(read.record.pendingChoice?.operationId).toBe(accepted.operationId);

		// The id is terminal: a cancel past it refuses by name.
		expect(await cancelOperation({ operationId: accepted.operationId })).toEqual({
			status: "refused",
			refusal: { code: "operation_not_cancellable" },
		});
	});

	it("the running arm maps the journal's phase and the wiring's counters; the cancel stops at the next file", async () => {
		const world = await freshWorld();
		// The release lives in a box: a bare `let` narrows from its null
		// initializer and the executor's assignment is invisible to control
		// flow — `release?.()` would be "calling null" (TS2349).
		const parked: { release: (() => void) | null } = { release: null };
		const gate = new Promise<void>((resolveGate) => {
			parked.release = resolveGate;
		});
		world.streamFile = async (source, staged) => {
			await gate;
			return streamFileToFile(source, staged);
		};
		const target = join(world.root, "destination");
		const inspected = await preview(world, "move", target);
		const accepted = await confirm(world, inspected.previewId);
		if (accepted.status !== "accepted") throw new Error("expected an accepted move");

		// Parked inside the first file's stream: wait for the journal to
		// reach the snapshot boundary (a resolved state — the vacuum and the
		// checks precede it), then pin the running arm's mapping.
		let running = await readOperationStatus({ operationId: accepted.operationId });
		for (let attempt = 0; attempt < 500 && running.status === "running" && running.phase === "preparing"; attempt++) {
			await new Promise((resolveTick) => setTimeout(resolveTick, 20));
			running = await readOperationStatus({ operationId: accepted.operationId });
		}
		if (running.status !== "running") throw new Error(`expected a running status; got ${JSON.stringify(running)}`);
		expect(running.phase).toBe("snapshot");
		expect(running.filesDone).toBe(0);
		expect(running.filesTotal).toBe(2);
		expect(running.bytesTotal).toBe(70);
		expect(running.activeLocation).toBe(world.activeRoot);
		expect(running.pendingLocation).toBeNull();
		// Nothing is published while the operation runs.
		expect(running.publishedLocation).toBeNull();
		expect(running.restartRequired).toBe(true);

		// The cancel is requested; the operation stops at the next file
		// boundary with both folders unchanged.
		expect(await cancelOperation({ operationId: accepted.operationId })).toEqual({ status: "cancel_requested" });
		parked.release?.();
		const stopped = await waitForTerminal(accepted.operationId);
		expect(stopped).toEqual({ status: "stopped", action: "move" });

		// The cancel past the terminal state refuses; so does an unknown id.
		expect(await cancelOperation({ operationId: accepted.operationId })).toEqual({
			status: "refused",
			refusal: { code: "operation_not_cancellable" },
		});
		expect(await cancelOperation({ operationId: "8ce8bec5-b15c-4d4e-9e6e-5aaaaaaaaaaa" })).toEqual({
			status: "refused",
			refusal: { code: "operation_not_cancellable" },
		});
		expect(await readOperationStatus({ operationId: "8ce8bec5-b15c-4d4e-9e6e-5aaaaaaaaaaa" })).toEqual({ status: "unknown" });
	});

	it("a second confirm while the copy holds the stage is busy", async () => {
		const world = await freshWorld();
		const parked: { release: (() => void) | null } = { release: null };
		const gate = new Promise<void>((resolveGate) => {
			parked.release = resolveGate;
		});
		world.streamFile = async (source, staged) => {
			await gate;
			return streamFileToFile(source, staged);
		};
		const first = await confirm(world, (await preview(world, "move", join(world.root, "first-target"))).previewId);
		if (first.status !== "accepted") throw new Error("expected the first confirm accepted");

		const second = await confirm(world, (await preview(world, "move", join(world.root, "second-target"))).previewId);
		expect(second).toEqual({ status: "refused", refusal: { code: "busy" } });

		// Release the parked stream and stop the operation cleanly — no
		// process-global state carries past the test.
		await cancelOperation({ operationId: first.operationId });
		parked.release?.();
		await waitForTerminal(first.operationId);
	});

	it("a volume failure at the stream is the failed arm with the mapped cause", async () => {
		const world = await freshWorld();
		world.streamFile = async () => {
			throw Object.assign(new Error("i/o"), { code: "EIO" });
		};
		const target = join(world.root, "destination");
		const inspected = await preview(world, "move", target);
		const accepted = await confirm(world, inspected.previewId);
		if (accepted.status !== "accepted") throw new Error("expected an accepted move");
		const failed = await waitForTerminal(accepted.operationId);
		expect(failed).toEqual({ status: "failed", action: "move", refusal: { code: "access" }, partialCopyPath: null });
	});
});

// ─── The connect lifecycle ───────────────────────────────────────────────────

describe("the connect lifecycle", () => {
	it("the staged choice completes at confirm; the switch's cancel clears it", async () => {
		const world = await freshWorld();
		const target = join(world.root, "other-library");
		await mkdir(target);
		const { db, journalMax } = await plantLibrary(target);
		world.journalLastCreatedAt = journalMax;
		const inspected = await preview(world, "connect", target);
		const accepted = await confirm(world, inspected.previewId);
		if (accepted.status !== "accepted" || accepted.action !== "connect") throw new Error(`expected an accepted connect; got ${JSON.stringify(accepted)}`);
		expect(accepted.restartRequired).toBe(true);

		// The staged choice names the library's REAL path — derived from the
		// filesystem (the folder exists), never the spelled form.
		const realTarget = await realpath(target);
		const status = await readOperationStatus({ operationId: accepted.operationId });
		expect(status).toEqual({
			status: "completed",
			action: "connect",
			filesCopied: 0,
			bytesCopied: 0,
			activeLocation: world.activeRoot,
			pendingLocation: realTarget,
			// A staged choice publishes nothing — the library already stands there.
			publishedLocation: null,
			pendingChoiceRefusal: null,
			leftBehindBackups: [],
			restartRequired: true,
		});
		// The choice stands in the record; a copy-cancel is past it.
		const read = await readLocationSelection(world.settingsFile);
		if (read.status !== "ok") throw new Error(`expected a readable record; got ${read.status}`);
		expect(read.record.pendingChoice?.location).toBe(realTarget);
		expect(await cancelOperation({ operationId: accepted.operationId })).toEqual({
			status: "refused",
			refusal: { code: "operation_not_cancellable" },
		});

		// The staged switch's own cancel: the record's pending clears, the
		// active location untouched; an unknown id refuses switch_unknown.
		expect(await cancelPendingSwitch({ operationId: accepted.operationId }, depsFor(world))).toEqual({ status: "cancelled" });
		const cleared = await readLocationSelection(world.settingsFile);
		if (cleared.status !== "ok") throw new Error(`expected a readable record; got ${cleared.status}`);
		expect(cleared.record.pendingChoice).toBeNull();
		expect(cleared.record.activeLocation).toBe(world.activeRoot);
		expect(await cancelPendingSwitch({ operationId: accepted.operationId }, depsFor(world))).toEqual({
			status: "refused",
			refusal: { code: "switch_unknown" },
		});
		await db.$client.close();
	});

	it("a record that cannot take the choice refuses the confirm with the settings path", async () => {
		const world = await freshWorld();
		await mkdir(join(world.root, "selection"), { recursive: true });
		await Bun.write(world.settingsFile, "{ not a record");
		const target = join(world.root, "other-library");
		await mkdir(target);
		const inspected = await preview(world, "connect", target);
		const answer = await confirm(world, inspected.previewId);
		expect(answer).toEqual({
			status: "refused",
			refusal: { code: "folder_unwritable", path: world.settingsFile },
		});
		// The refused confirm leaves no operation behind.
		expect(await readOperationStatus({ operationId: "8ce8bec5-b15c-4d4e-9e6e-5aaaaaaaaaaa" })).toEqual({ status: "unknown" });
	});
});

// ─── The portable composition ────────────────────────────────────────────────

describe("the portable composition", () => {
	it("a program whose tree does not verify is the failed arm with the structural reason", async () => {
		const world = await freshWorld();
		await shipFakeManifest(world.programDir, 1000);
		const target = join(world.root, "package");
		const inspected = await preview(world, "portable", target);
		const accepted = await confirm(world, inspected.previewId);
		if (accepted.status !== "accepted" || accepted.action !== "portable") throw new Error(`expected an accepted portable; got ${JSON.stringify(accepted)}`);
		expect(accepted.restartRequired).toBe(false);
		const failed = await waitForTerminal(accepted.operationId);
		expect(failed).toEqual({
			status: "failed",
			action: "portable",
			refusal: { code: "program_unverified", reason: "partial_payload" },
			partialCopyPath: null,
		});
	});

	it("the completed package names the staged left-behind rows and carries program and data", async () => {
		const world = await freshWorld();
		// The composition verifies the program the deps name — the world's
		// program dir IS the verified synthetic distribution.
		world.programDir = await buildVerifiedProgram(PAYLOAD_FILES);
		await mkdir(join(world.activeRoot, "backups"), { recursive: true });
		await Bun.write(join(world.activeRoot, "backups/broken.vtbackup"), Buffer.from(zipSync({ "raw.bin": new Uint8Array(16) })));

		// Park the first program entry's stream so the running arm's pinned
		// facts stand still, then release the composition through.
		const parked: { release: (() => void) | null } = { release: null };
		const gate = new Promise<void>((resolveGate) => {
			parked.release = resolveGate;
		});
		world.streamFile = async (source, staged) => {
			await gate;
			return streamFileToFile(source, staged);
		};

		const target = join(world.root, "package");
		const inspected = await preview(world, "portable", target);
		if (inspected.action !== "portable") throw new Error("expected a portable preview");
		expect(inspected.leftBehindBackups).toEqual([{ path: "backups/broken.vtbackup", reason: "unverifiable_backup_archive" }]);

		const accepted = await confirm(world, inspected.previewId);
		if (accepted.status !== "accepted") throw new Error("expected an accepted portable");
		expect(accepted.restartRequired).toBe(false);

		// The running arm's byte total is the confirmed preview's sum (net
		// of the left-behind rows' bytes), with the file count indeterminate.
		const running = await readOperationStatus({ operationId: accepted.operationId });
		if (running.status !== "running") throw new Error(`expected a running status; got ${JSON.stringify(running)}`);
		expect(running.filesTotal).toBeNull();
		expect(running.bytesTotal).toBe(inspected.dataBytes + inspected.programBytes);

		parked.release?.();
		const completed = await waitForTerminal(accepted.operationId);
		if (completed.status !== "completed" || completed.action !== "portable") throw new Error(`expected a completed portable; got ${JSON.stringify(completed)}`);
		// The program's entries + the library's two travelling files
		// (avatar, theme) — the refused backup stays behind: the
		// composition's walk carries no backup the inventory refuses
		// (owner, 2026-12-27), and the totals are net of it.
		expect(completed.filesCopied).toBe(PAYLOAD_ENTRY_COUNT + 2);
		expect(completed.leftBehindBackups).toEqual([{ path: "backups/broken.vtbackup", reason: "unverifiable_backup_archive" }]);
		expect(completed.pendingLocation).toBeNull();
		// The completed portable names the package folder it published — the
		// done screen's open-copy fact, the published answer's own target
		// (its REAL path, derived from the filesystem — the package now
		// exists).
		expect(completed.publishedLocation).toBe(await realpath(target));
		expect(completed.pendingChoiceRefusal).toBeNull();
		expect(completed.restartRequired).toBe(false);
	});

	it("a library with an unverifiable and a credential-bearing backup: the package holds neither, the completed result names both", async () => {
		const world = await freshWorld();
		world.programDir = await buildVerifiedProgram(PAYLOAD_FILES);
		await mkdir(join(world.activeRoot, "backups"), { recursive: true });
		// The raw zip with no manifest — the unverifiable family.
		await Bun.write(join(world.activeRoot, "backups/broken.vtbackup"), Buffer.from(zipSync({ "raw.bin": new Uint8Array(16) })));
		// The well-formed archive whose manifest lists the vault — the
		// credential-bearing family.
		await writeVtBackupArchive(join(world.activeRoot, "backups/creds.vtbackup"), [
			{ path: DB_FILE, bytes: new Uint8Array(8) },
			{ path: "local-provider-auth/registration-0.json", bytes: new Uint8Array(Buffer.from("v".repeat(12))) },
		]);

		const target = join(world.root, "package");
		const inspected = await preview(world, "portable", target);
		if (inspected.action !== "portable") throw new Error("expected a portable preview");
		expect(inspected.leftBehindBackups).toEqual([
			{ path: "backups/broken.vtbackup", reason: "unverifiable_backup_archive" },
			{ path: "backups/creds.vtbackup", reason: "backup_archive_access_material" },
		]);

		const accepted = await confirm(world, inspected.previewId);
		if (accepted.status !== "accepted") throw new Error("expected an accepted portable");
		const completed = await waitForTerminal(accepted.operationId);
		if (completed.status !== "completed" || completed.action !== "portable") throw new Error(`expected a completed portable; got ${JSON.stringify(completed)}`);
		// The walk carries no refused backup: the program's entries plus the
		// library's two travelling files (avatar, theme), both backups left
		// out — and the completed answer names them with their own families.
		expect(completed.filesCopied).toBe(PAYLOAD_ENTRY_COUNT + 2);
		expect(completed.leftBehindBackups).toEqual([
			{ path: "backups/broken.vtbackup", reason: "unverifiable_backup_archive" },
			{ path: "backups/creds.vtbackup", reason: "backup_archive_access_material" },
		]);
		// The published package holds neither — no unverifiable archive, no
		// credential-bearing one; the riding library stands beside them.
		if (completed.publishedLocation === null) throw new Error("expected the completed portable to name its published package");
		const packageBackups = join(completed.publishedLocation, "data", "backups");
		expect(await Bun.file(join(packageBackups, "broken.vtbackup")).exists()).toBe(false);
		expect(await Bun.file(join(packageBackups, "creds.vtbackup")).exists()).toBe(false);
		expect(await Bun.file(join(completed.publishedLocation, "data", "characters", "avatar.png")).exists()).toBe(true);
	});

	it("the completed rows are the stage's own measurement — a backup deleted after the preview no longer rides the answer", async () => {
		const world = await freshWorld();
		world.programDir = await buildVerifiedProgram(PAYLOAD_FILES);
		await mkdir(join(world.activeRoot, "backups"), { recursive: true });
		await Bun.write(join(world.activeRoot, "backups/broken.vtbackup"), Buffer.from(zipSync({ "raw.bin": new Uint8Array(16) })));
		await writeVtBackupArchive(join(world.activeRoot, "backups/creds.vtbackup"), [
			{ path: DB_FILE, bytes: new Uint8Array(8) },
			{ path: "local-provider-auth/registration-0.json", bytes: new Uint8Array(Buffer.from("v".repeat(12))) },
		]);

		const target = join(world.root, "package");
		const inspected = await preview(world, "portable", target);
		if (inspected.action !== "portable") throw new Error("expected a portable preview");
		expect(inspected.leftBehindBackups).toHaveLength(2);

		// The source keeps serving: the user deletes one refused backup
		// before confirming. The stage walks anew and answers its own rows —
		// the completed result never repeats the preview's.
		await rm(join(world.activeRoot, "backups", "broken.vtbackup"));

		const accepted = await confirm(world, inspected.previewId);
		if (accepted.status !== "accepted") throw new Error("expected an accepted portable");
		const completed = await waitForTerminal(accepted.operationId);
		if (completed.status !== "completed" || completed.action !== "portable") throw new Error(`expected a completed portable; got ${JSON.stringify(completed)}`);
		expect(completed.leftBehindBackups).toEqual([{ path: "backups/creds.vtbackup", reason: "backup_archive_access_material" }]);
	});
});

// The room ask's fact, pinned once through the real inventory: the move's
// requiredBytes is the walk + the snapshot workspace + the staging margin —
// the same number the preview stated and the confirm starts under.
describe("the capacity the confirm starts under", () => {
	it("a tiny volume refuses the move at the preview, before any operation exists", async () => {
		const world = await freshWorld();
		world.probeAnswer = 10;
		const answer = await inspectDataDirectoryTarget({ action: "move", path: join(world.root, "destination") }, depsFor(world));
		expect(answer).toEqual({
			status: "refused",
			action: "move",
			refusal: { code: "disk_full", requiredBytes: 70 + world.dbBytes + world.walBytes + STAGING_SPACE_MARGIN_BYTES, freeBytes: 10 },
		});
	});
});
