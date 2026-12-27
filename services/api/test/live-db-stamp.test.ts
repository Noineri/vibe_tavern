/**
 * The live database's write stamp (domain/backup/live-db-stamp.ts): the
 * comparison's semantics pinned at the unit level, over plain fixture
 * files (the reading is stat-only — no SQLite needed) and the pure
 * comparator.
 *
 * The rule the matrix pins: a committed write APPENDS its frames to
 * `-wal` at commit (the module doc's own invariant), so the first write's
 * WAL file is NON-EMPTY. A `-wal` that did not exist at the earlier
 * reading and exists EMPTY (size 0) at the later one is the reader's own
 * initialization — a readonly open of a WAL database whose `-wal` is
 * absent creates the empty `-wal` and `-shm` when the directory is
 * writable, and the VACUUM INTO snapshot is exactly such a reader; it is
 * never counted as a write. Every other movement — a non-empty WAL where
 * none stood, any size or mtime move under an existing WAL, any move of
 * the main database file's size or mtime — is a change.
 *
 * Fixture discipline: mkdtemp `vt-` roots under tmpdir(), plain files
 * written with Bun.write, no process-global state touched, no env
 * mutations, no database opened.
 */
import { describe, expect, afterAll, it } from "bun:test";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveDbStampEquals, readLiveDbStamp, type LiveDbStamp } from "../src/domain/backup/live-db-stamp.js";

/** The disposable roots this file created — removed once, at the end. */
const scratchRoots: string[] = [];

async function scratch(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "vt-live-db-stamp-"));
	scratchRoots.push(root);
	return root;
}

afterAll(async () => {
	for (const root of scratchRoots) await rm(root, { recursive: true, force: true }).catch(() => {});
});

function stamp(overrides: Partial<LiveDbStamp> = {}): LiveDbStamp {
	return { dbSize: 1286144, dbModifiedMs: 1_000, walSize: -1, walModifiedMs: 0, ...overrides };
}

describe("liveDbStampEquals — the comparison's semantics", () => {
	it("identical stamps read equal", () => {
		expect(liveDbStampEquals(stamp(), stamp())).toBe(true);
	});

	it("a move of the main file's size or mtime is a change — always strict", () => {
		expect(liveDbStampEquals(stamp(), stamp({ dbSize: 1286145 }))).toBe(false);
		expect(liveDbStampEquals(stamp(), stamp({ dbModifiedMs: 1_001 }))).toBe(false);
		expect(liveDbStampEquals(stamp({ walSize: 4096, walModifiedMs: 900 }), stamp({ walSize: 4096, walModifiedMs: 900, dbSize: 1287168 }))).toBe(false);
	});

	it("an absent -wal at both readings is no change", () => {
		expect(liveDbStampEquals(stamp(), stamp())).toBe(true);
	});

	it("a -wal absent at the earlier reading and present EMPTY at the later one is the reader's own initialization — no change", () => {
		expect(liveDbStampEquals(stamp(), stamp({ walSize: 0, walModifiedMs: 1_050 }))).toBe(true);
	});

	it("a -wal absent at the earlier reading and NON-EMPTY at the later one is a committed write", () => {
		expect(liveDbStampEquals(stamp(), stamp({ walSize: 512, walModifiedMs: 1_050 }))).toBe(false);
	});

	it("under an existing -wal the comparison stays strict: size or mtime moved is a change", () => {
		expect(liveDbStampEquals(stamp({ walSize: 4096, walModifiedMs: 900 }), stamp({ walSize: 4096, walModifiedMs: 901 }))).toBe(false);
		expect(liveDbStampEquals(stamp({ walSize: 4096, walModifiedMs: 900 }), stamp({ walSize: 8192, walModifiedMs: 900 }))).toBe(false);
		expect(liveDbStampEquals(stamp({ walSize: 4096, walModifiedMs: 900 }), stamp({ walSize: 4096, walModifiedMs: 900 }))).toBe(true);
	});

	it("an empty -wal at both readings is no change", () => {
		expect(liveDbStampEquals(stamp({ walSize: 0, walModifiedMs: 900 }), stamp({ walSize: 0, walModifiedMs: 900 }))).toBe(true);
	});
});

describe("readLiveDbStamp — the real reading's shape", () => {
	it("a database with no -wal stamps the WAL as absent (-1 / 0)", async () => {
		const root = await scratch();
		const dbPath = join(root, "vibe-tavern.db");
		await writeFile(dbPath, Buffer.alloc(2048, 7));
		const read = await readLiveDbStamp(dbPath);
		const db = await stat(dbPath);
		expect(read.dbSize).toBe(db.size);
		expect(read.dbModifiedMs).toBe(db.mtimeMs);
		expect(read.walSize).toBe(-1);
		expect(read.walModifiedMs).toBe(0);
	});

	it("a present -wal carries its own size and mtime; an empty one and a non-empty one alike", async () => {
		const root = await scratch();
		const dbPath = join(root, "vibe-tavern.db");
		await writeFile(dbPath, Buffer.alloc(2048, 7));
		const walPath = `${dbPath}-wal`;
		await writeFile(walPath, Buffer.alloc(0));
		const emptyRead = await readLiveDbStamp(dbPath);
		const emptyStat = await stat(walPath);
		expect(emptyRead.walSize).toBe(0);
		expect(emptyRead.walModifiedMs).toBe(emptyStat.mtimeMs);

		await writeFile(walPath, Buffer.alloc(512, 3));
		const writtenRead = await readLiveDbStamp(dbPath);
		const writtenStat = await stat(walPath);
		expect(writtenRead.walSize).toBe(512);
		expect(writtenRead.walModifiedMs).toBe(writtenStat.mtimeMs);
	});

	it("an unreadable database propagates the stat failure — the staging cannot stamp what it cannot see", async () => {
		const root = await scratch();
		const missing = join(root, "gone.db");
		let threw: unknown = null;
		try {
			await readLiveDbStamp(missing);
		} catch (error) {
			threw = error;
		}
		expect(threw).toBeInstanceOf(Error);
	});

	it("the reader itself never moves the files it reads", async () => {
		const root = await scratch();
		const dbPath = join(root, "vibe-tavern.db");
		await writeFile(dbPath, Buffer.alloc(2048, 7));
		const walPath = `${dbPath}-wal`;
		await writeFile(walPath, Buffer.alloc(128, 1));
		await utimes(dbPath, new Date(1_000_000), new Date(1_000_000));
		await utimes(walPath, new Date(1_000_000), new Date(1_000_000));
		const before = await readLiveDbStamp(dbPath);
		const after = await readLiveDbStamp(dbPath);
		expect(liveDbStampEquals(before, after)).toBe(true);
	});
});
