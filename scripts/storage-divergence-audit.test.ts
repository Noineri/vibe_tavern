import { describe, expect, test, beforeAll } from "bun:test";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import {
	createDb,
	createFileStore,
	CharacterStore,
	CharacterFolder,
	ContentStore,
	toVtfContent,
	STORAGE_FOLDERS,
} from "../packages/db/src/index.js";
import {
	assertCopyRootOutsideLiveDir,
	chooseSnapshotTarget,
	DB_FILE,
	ensureInsideCopyRoot,
} from "./storage-divergence-audit.js";

const SCRIPT_PATH = join(import.meta.dir, "storage-divergence-audit.ts");

const FIXED_NOW = "2026-06-15T00:00:00.000Z";
const fixedClock = { now: () => FIXED_NOW };
let counter = 0;
const idGen = { next: (prefix: string) => `${prefix}_sdscript_${++counter}` };

/** Run the audit script as a subprocess (the shape of a root-script CLI run). */
async function runScript(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(["bun", SCRIPT_PATH, ...args], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const exitCode = await proc.exited;
	return { exitCode, stdout, stderr };
}

/** Recursive sha256 over every file of the tree; keys are forward-slash relative paths. */
async function hashTree(root: string, prefix = ""): Promise<Map<string, string>> {
	const hashes = new Map<string, string>();
	for (const entry of await readdir(root, { withFileTypes: true })) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		const abs = join(root, entry.name);
		if (entry.isDirectory()) {
			for (const [k, v] of await hashTree(abs, rel)) hashes.set(k, v);
		} else {
			const bytes = new Uint8Array(await Bun.file(abs).arrayBuffer());
			hashes.set(rel, new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
		}
	}
	return hashes;
}

describe("storage divergence audit script", () => {
	// A FIXTURE "live" dir the test created itself (never a real data dir), a
	// temp copy root, and an empty-DB dir whose audit must FAIL (no tables).
	let liveDir: string;
	let copyRoot: string;
	let emptyDbDir: string;

	beforeAll(async () => {
		liveDir = await mkdtemp(join(tmpdir(), "vt-sduascript-live-"));
		const db = await createDb(join(liveDir, DB_FILE));
		const content = new ContentStore({ fileStore: createFileStore(liveDir) });
		const characters = new CharacterStore(db, {
			folder: new CharacterFolder(content),
			clock: fixedClock,
			idGenerator: idGen,
		});
		const solo = await characters.create({ name: "Solo", description: "solo", firstMessage: "hey" });
		// SU-4/C: the store no longer writes the character folder at create —
		// seed it so the fixture's single character audits as `equal`.
		await new CharacterFolder(content).writeVtfFolder(solo.id, toVtfContent(solo), solo.id);
		// At rest like a real snapshot copy (VACUUM INTO output is delete-mode):
		// no -wal/-shm side files, so a readonly open of the fixture touches
		// nothing and the byte-identical assertions stay strict.
		db.$client.exec("PRAGMA journal_mode = DELETE");
		db.$client.close();

		copyRoot = await mkdtemp(join(tmpdir(), "vt-sduascript-copy-"));

		emptyDbDir = await mkdtemp(join(tmpdir(), "vt-sduascript-empty-"));
		new Database(join(emptyDbDir, DB_FILE)).close();
	}, 60_000);

	test("--data audits an existing data dir and prints one JSON document", async () => {
		const before = await hashTree(liveDir);
		const run = await runScript(["--data", liveDir]);
		expect(run.exitCode).toBe(0);
		const report = JSON.parse(run.stdout) as { entities: { characters: { total: number; counts: { equal: number } } } };
		expect(report.entities.characters.total).toBe(1);
		expect(report.entities.characters.counts.equal).toBe(1);
		// The --data audit is read-only too.
		const after = await hashTree(liveDir);
		expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
		for (const [path, hash] of before) expect(after.get(path)).toBe(hash);
	}, 120_000);

	test("--snapshot-of copies through snapshotData, audits the COPY, deletes the copy, prints one JSON document", async () => {
		const before = await hashTree(liveDir);
		const run = await runScript(["--snapshot-of", liveDir, "--copy-root", copyRoot]);
		expect(run.exitCode).toBe(0);
		const report = JSON.parse(run.stdout) as { entities: { characters: { total: number; counts: { equal: number } } } };
		expect(report.entities.characters.total).toBe(1);
		expect(report.entities.characters.counts.equal).toBe(1);
		// The copy root holds no snapshot afterwards.
		expect(await readdir(copyRoot)).toEqual([]);
		// The fixture live dir is byte-identical before and after.
		const after = await hashTree(liveDir);
		expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
		for (const [path, hash] of before) expect(after.get(path)).toBe(hash);
	}, 120_000);

	test("when the audit fails, the copy is still deleted and the script fails", async () => {
		const run = await runScript(["--snapshot-of", emptyDbDir, "--copy-root", copyRoot]);
		expect(run.exitCode).not.toBe(0);
		// No JSON on stdout — the run produced no report.
		expect(run.stdout.trim()).toBe("");
		// The copy is gone even though the audit threw mid-run.
		expect(await readdir(copyRoot)).toEqual([]);
	}, 120_000);

	test("refuses a copy root equal to or inside the live dir", async () => {
		const inside = await runScript(["--snapshot-of", liveDir, "--copy-root", join(liveDir, "sub")]);
		expect(inside.exitCode).not.toBe(0);
		expect(inside.stderr).toMatch(/refus/i);

		const equal = await runScript(["--snapshot-of", liveDir, "--copy-root", liveDir]);
		expect(equal.exitCode).not.toBe(0);
		expect(equal.stderr).toMatch(/refus/i);

		// Nothing was created by the refused runs.
		expect(await readdir(liveDir)).not.toContain("sub");
	}, 120_000);

	test("deletion-safety helpers: existing target refused, containment enforced, copy-root placement checked", () => {
		const root = join(tmpdir(), "vt-sduascript-helpers");
		// An existing target is refused.
		expect(() => chooseSnapshotTarget(root, () => true)).toThrow(/already exists/i);
		// A free target is a fresh child dir of the copy root.
		const target = chooseSnapshotTarget(root, () => false);
		expect(target.startsWith(`${root}`)).toBe(true);
		expect(target).toContain("divergence-audit-");

		// Containment: a target under the copy root passes; outside or equal fails.
		ensureInsideCopyRoot(join(root, "divergence-audit-x"), root);
		expect(() => ensureInsideCopyRoot(join(tmpdir(), "elsewhere"), root)).toThrow(/copy root/i);
		expect(() => ensureInsideCopyRoot(root, root)).toThrow(/copy root/i);

		// Copy-root placement: equal to or inside the live dir is refused.
		const live = join(tmpdir(), "vt-sduascript-helpers-live");
		expect(() => assertCopyRootOutsideLiveDir(live, live)).toThrow(/refus/i);
		expect(() => assertCopyRootOutsideLiveDir(live, join(live, "sub"))).toThrow(/refus/i);
		expect(() => assertCopyRootOutsideLiveDir(live, join(tmpdir(), "vt-sduascript-helpers-other"))).not.toThrow();
	});

	test("--data on a dir without a DB fails cleanly", async () => {
		const bare = await mkdtemp(join(tmpdir(), "vt-sduascript-bare-"));
		const run = await runScript(["--data", bare]);
		expect(run.exitCode).not.toBe(0);
		expect(run.stdout.trim()).toBe("");
		expect(run.stderr).toMatch(/no .*vibe-tavern\.db|not found|ENOENT|does not exist/i);
	}, 120_000);

	test("calling the script with no mode fails with a usage error", async () => {
		const run = await runScript([]);
		expect(run.exitCode).not.toBe(0);
		expect(run.stderr).toMatch(/usage/i);
	}, 120_000);
});
