/**
 * DS-7's own self-check row — "Inject late writes, cancellation, disk
 * full, USB removal, collision and checksum failure" — against the copy
 * operation (`domain/data-directory/copy-operation.ts`), over disposable
 * synthetic roots. Cancellation is pinned in the operation's own test
 * file (data-directory-copy-operation.test.ts); the six injections here
 * drive the REAL boundaries through the operation's own seams:
 *
 *   - late writes — a content file's source changes between its stream
 *     and the verification (the onFileStreamed hook, the operation's own
 *     progress boundary), and the DATABASE is written after the drain
 *     (the open fixture handle): both refuse the publication, never
 *     publish a stale copy as verified;
 *   - disk full — the free-space probe answers a volume that cannot hold
 *     the need: the staging boundary's named `insufficient_space`, thrown
 *     for the caller to map (OF-1's standing answer);
 *   - USB removal — the stream seam throws the volume's EIO at a named
 *     file: the same boundary classifies it into the named
 *     `storage_failure`, and the operation's own material is cleaned;
 *   - collision — a foreign file lands in the target mid-flight: the
 *     publication recheck refuses, and the foreign contents are never
 *     replaced;
 *   - checksum failure — a staged file is corrupted after its stream: the
 *     verification re-read refuses the publication.
 *
 * Every case also pins the cleanup tail: the operation directory is
 * released (only positively identified operation-owned files), the
 * target never appears, and the coordinator's process-global state is
 * free again.
 */
import { describe, expect, it, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createDb, type AppDb } from "@vibe-tavern/db";
import {
	__resetCopyOperationForTests,
	getActiveCopyOperation,
	runCopyOperation,
	type CopyOperationInput,
	type CopyOperationResult,
} from "../src/domain/data-directory/copy-operation.js";
import { copyOperationPaths, readCopyJournal } from "../src/domain/data-directory/copy-journal.js";
import { inspectTarget, type TargetInspection, type TargetInspectionInput } from "../src/domain/data-directory/target-inspection.js";
import { streamFileToFile } from "../src/domain/data-directory/copy-stream.js";
import { writeLibraryStamp } from "../src/server/data-directory/library-stamp.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { DomainError } from "../src/shared/errors.js";

const SOURCE_TOKEN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OPERATION = "77777777-7777-4777-8777-777777777777";

const readJournal = async () => ({ lastCreatedAt: 1, appliedMigrationCount: 1 });

const openDbs: AppDb[] = [];
afterAll(async () => {
	for (const db of openDbs.splice(0)) db.$client.close();
});

async function freshWorld(): Promise<{
	root: string;
	dataDir: string;
	liveDbPath: string;
	db: AppDb;
	target: string;
	/** The preview's NARROWED empty answer — the runtime guard below throws
	 *  on any other kind, so the type carries the narrowing every
	 *  `preview.target` read needs (the union member owns the facts). */
	preview: Extract<TargetInspection, { kind: "empty" }>;
	inspection: TargetInspectionInput;
}> {
	const root = await mkdtemp(join(tmpdir(), "vt-ds7-fail-"));
	const dataDir = join(root, "source-data");
	await mkdir(join(dataDir, "assets"), { recursive: true });
	await mkdir(join(dataDir, "themes"), { recursive: true });
	const db = await createDb(join(dataDir, "vibe-tavern.db"));
	openDbs.push(db);
	db.$client.run("INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [
		"char-fixture",
		"Fixture Character",
		"2026-12-01T00:00:00.000Z",
		"2026-12-01T00:00:00.000Z",
	]);
	await writeFile(join(dataDir, "assets", "portrait.png"), "portrait-bytes");
	await writeFile(join(dataDir, "themes", "theme.json"), "{\"theme\":true}");
	await writeLibraryStamp(dataDir, SOURCE_TOKEN);
	const target = join(root, "destination", "VibeTavern");
	const inspection: TargetInspectionInput = {
		target,
		activeRoot: dataDir,
		inspectionScratchDir: join(root, "scratch"),
		readRunningMigrationJournal: readJournal,
	};
	const preview = await inspectTarget(inspection);
	if (preview.kind !== "empty") throw new Error(`the fresh world's target must preview as empty; got ${preview.kind}`);
	return { root, dataDir, liveDbPath: join(dataDir, "vibe-tavern.db"), db, target, preview, inspection };
}

type World = Awaited<ReturnType<typeof freshWorld>>;

function inputFor(world: World, overrides: Partial<CopyOperationInput> = {}): CopyOperationInput {
	return {
		mode: "same-pc",
		sourceDataDir: world.dataDir,
		liveDbPath: world.liveDbPath,
		target: world.target,
		preview: world.preview.target,
		inspection: world.inspection,
		operationId: OPERATION,
		settingsFile: join(world.root, "settings", "location.json"),
		...overrides,
	};
}

function refusedOf(result: CopyOperationResult): Extract<CopyOperationResult, { status: "refused" }> {
	if (result.status !== "refused") throw new Error(`expected a refusal; got ${JSON.stringify(result)}`);
	return result;
}

/** The cleanup tail's pins: the operation's own material released, the
 *  target never published, the coordinator free again. */
async function expectCleanAbort(world: { target: string }): Promise<void> {
	expect((await readCopyJournal(world.target)).status).toBe("missing");
	expect(await stat(world.target).then(() => true, () => false)).toBe(false);
	expect(getActiveCopyOperation()).toBeNull();
}

beforeEach(() => {
	__resetCopyOperationForTests();
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetCopyOperationForTests();
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetCopyOperationForTests();
	__resetRestoreHoldForTests();
});

describe("late writes — a write after the drain never publishes a stale copy", () => {
	it("refuses when a content file changes between its stream and the verification", async () => {
		const world = await freshWorld();
		const result = refusedOf(await runCopyOperation(inputFor(world, {
			onFileStreamed: async (relativePath) => {
				if (relativePath === "themes/theme.json") {
					// The late write lands in the SOURCE after the operation
					// streamed the file: the verification's re-read sees it.
					await writeFile(join(world.dataDir, "themes", "theme.json"), "{\"theme\":true,\"late\":true}");
				}
			},
		})));
		expect(result.reason).toBe("source_changed_during_copy");
		expect(result.path).toBe("themes/theme.json");
		await expectCleanAbort(world);
		// The late write stayed in the source — the library keeps it.
		expect(await Bun.file(join(world.dataDir, "themes", "theme.json")).text()).toBe("{\"theme\":true,\"late\":true}");
	});

	it("refuses when the database is written after the drain — the snapshot would be stale", async () => {
		const world = await freshWorld();
		const result = refusedOf(await runCopyOperation(inputFor(world, {
			onFileStreamed: async (relativePath) => {
				if (relativePath === "themes/theme.json") {
					world.db.$client.run("INSERT INTO characters (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)", [
						"char-late",
						"Late Character",
						"2026-12-02T00:00:00.000Z",
						"2026-12-02T00:00:00.000Z",
					]);
				}
			},
		})));
		expect(result.reason).toBe("source_changed_during_copy");
		expect(result.detail).toContain("database");
		await expectCleanAbort(world);
	});
});

describe("disk full — the named storage refusal, thrown for the caller to map", () => {
	it("refuses through the staging boundary's room ask before the first destination byte", async () => {
		const world = await freshWorld();
		let thrown: unknown;
		try {
			await runCopyOperation(inputFor(world, { statFree: async () => 1 }));
		} catch (error) {
			thrown = error;
		}
		if (!(thrown instanceof DomainError)) throw new Error(`expected the named Storage refusal; got ${String(thrown)}`);
		expect(thrown.kind).toBe("Storage");
		expect(thrown.details?.reason).toBe("insufficient_space");
		expect((thrown.details as { requiredBytes?: number } | undefined)?.requiredBytes).toBeGreaterThan(1);
		await expectCleanAbort(world);
	});
});

describe("USB removal — a volume failure at the stream is the named storage refusal", () => {
	it("classifies the raw EIO at the real write boundary and cleans the operation's material", async () => {
		const world = await freshWorld();
		let thrown: unknown;
		try {
			await runCopyOperation(inputFor(world, {
				// The seam streams for real except at the NAMED file, where the
				// drive is gone: everything before it copied verbatim, and the
				// volume failure surfaces at the real boundary.
				streamFile: async (source, destination) => {
					if (destination.endsWith("portrait.png")) {
						const error = new Error("the drive is gone (fixture injection)");
						(error as NodeJS.ErrnoException).code = "EIO";
						throw error;
					}
					return streamFileToFile(source, destination);
				},
			}));
		} catch (error) {
			thrown = error;
		}
		if (!(thrown instanceof DomainError)) throw new Error(`expected the named Storage refusal; got ${String(thrown)}`);
		expect(thrown.kind).toBe("Storage");
		expect(thrown.details?.reason).toBe("storage_failure");
		expect(thrown.details?.code).toBe("EIO");
		await expectCleanAbort(world);
	});
});

describe("collision — foreign contents are never replaced", () => {
	it("refuses the publication when a foreign file lands in the target mid-flight", async () => {
		const world = await freshWorld();
		const result = refusedOf(await runCopyOperation(inputFor(world, {
			onFileStreamed: async (relativePath) => {
				if (relativePath === "themes/theme.json") {
					// The collision: someone else's file appears in the target
					// after the preview — the publication recheck answers.
					await mkdir(world.target, { recursive: true });
					await writeFile(join(world.target, "foreign.txt"), "not ours");
				}
			},
		})));
		expect(result.reason).toBe("target_changed_after_preview");
		// The foreign file stands exactly as planted — never replaced.
		expect(await Bun.file(join(world.target, "foreign.txt")).text()).toBe("not ours");
		// The operation directory is gone; the foreign file was never the
		// operation's to clean.
		expect((await readCopyJournal(world.target)).status).toBe("missing");
		expect(getActiveCopyOperation()).toBeNull();
	});
});

describe("checksum failure — a staged file that does not verify never publishes", () => {
	it("refuses when a staged file is corrupted after its stream", async () => {
		const world = await freshWorld();
		const result = refusedOf(await runCopyOperation(inputFor(world, {
			onFileStreamed: async (relativePath, stagedPath) => {
				if (relativePath === "themes/theme.json") {
					// The staged copy itself is damaged after the stream —
					// a torn write, a flipped byte: the verification's
					// re-read of the STAGED side refuses.
					await writeFile(stagedPath, "{\"torn\":");
				}
			},
		})));
		expect(result.reason).toBe("staged_content_mismatch");
		expect(result.path).toBe("themes/theme.json");
		await expectCleanAbort(world);
		// The source's file is untouched — the failure was the staged side's.
		expect(await Bun.file(join(world.dataDir, "themes", "theme.json")).text()).toBe("{\"theme\":true}");
	});
});
