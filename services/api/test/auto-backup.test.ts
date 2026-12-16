/**
 * BR-3b automatic DB-only backup tests: `runAutomaticBackup` over a root the
 * test itself creates (mkdtemp `vt-auto-backup-` roots; per-test FILE-backed
 * DB through `createStoreContainer` — template-backed, a nonexistent path is
 * eligible; no manual rm — the store-cleanup preload and the test:file
 * wrapper's private TEMP root own teardown).
 *
 * The cases pin the unit's three hard properties (the code runs by itself at
 * every server start against the user's real data directory):
 *   1. the live DB is opened read-only at most — every pre-existing file and
 *      the DB bytes are identical after a run (the only addition is the one
 *      complete archive);
 *   2. the only files this unit deletes are automatic backups it can name
 *      exactly — one fixture of every foreign class survives retention;
 *   3. no failure reaches the caller — a forced mid-write failure comes back
 *      as a logged outcome, leaves no automatic backup and no temp file, and
 *      retention never runs after it.
 *
 * Plus the contract itself: disabled does nothing at all, a newest backup
 * younger than 24 h skips without writing, a stale or missing one writes a
 * db-and-files archive (manifest.json + vibe-tavern.db, secrets included,
 * traces emptied, VACUUMed — this fixture seeds no theme or skill files, so
 * the file roots contribute nothing; auto-backup-files.test.ts pins the
 * packed file content), and a second call while one runs is a logged no-op.
 */

// fork #1 of services/api/test/backup-create.test.ts (sha256Hex, hashDataDir,
// readZipCentralDirectory, countRows) — same boundaries, db-only archives.
import { describe, it, expect } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createStoreContainer, characters, chats, chatBranches, messages, providerProfiles, type StoreContainer } from "@vibe-tavern/db";
import { extractArchive } from "../src/server/archive-extract.js";
import { runAutomaticBackup, type AutoBackupOutcome } from "../src/domain/backup/auto-backup-service.js";
import { pendingRestoreMarkerPath } from "../src/domain/backup/pending-restore-marker-live.js";
import type { BackupManifest } from "../src/domain/backup/backup-manifest.js";

const NOW = new Date("2026-12-04T12:00:00.000Z");
const VT_VERSION = "1.5.2-test";
const API_KEY = "sk-vt-auto-backup-seed-KEY";

/** The archive name the unit writes — ISO UTC with BR-3's separators. */
function autoName(date: Date): string {
	return `auto-${date.toISOString().replace(/[:.]/g, "-")}.vtbackup`;
}

/** The deterministic temp-archive name the unit writes before the rename. */
function tempArchiveName(date: Date): string {
	return `.tmp-auto-${date.toISOString().replace(/[:.]/g, "-")}.vtbackup`;
}

function staleAuto(iso: string): string {
	return autoName(new Date(iso));
}

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Walk a root and hash every regular file (the db-only run must leave all of
 *  them byte-identical; only `backups/<new archive>` may appear). */
async function hashDataDir(root: string): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	async function walk(relativeSegments: readonly string[]): Promise<void> {
		const dirents = await readdir(join(root, ...relativeSegments), { withFileTypes: true });
		for (const dirent of dirents) {
			const childSegments = [...relativeSegments, dirent.name];
			if (dirent.isSymbolicLink()) continue;
			if (dirent.isDirectory()) {
				await walk(childSegments);
				continue;
			}
			if (dirent.isFile()) {
				const bytes = await readFile(join(root, ...childSegments));
				out.set(childSegments.join("/"), sha256Hex(bytes));
			}
		}
	}
	await walk([]);
	return out;
}

interface ZipCentralEntry {
	readonly name: string;
	readonly method: number;
	readonly uncompressedSize: number;
}

/** Parse the zip central directory: entry names, compression method, and
 *  uncompressed sizes (duplicate names appear as duplicate records). */
function readZipCentralDirectory(bytes: Uint8Array): ZipCentralEntry[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let eocd = -1;
	for (let i = bytes.byteLength - 22; i >= 0; i--) {
		if (view.getUint32(i, true) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error("zip end-of-central-directory not found");
	const entryCount = view.getUint16(eocd + 10, true);
	let offset = view.getUint32(eocd + 16, true);
	const entries: ZipCentralEntry[] = [];
	for (let n = 0; n < entryCount; n++) {
		if (view.getUint32(offset, true) !== 0x02014b50) {
			throw new Error(`bad central-directory record at offset ${offset}`);
		}
		const method = view.getUint16(offset + 10, true);
		const uncompressedSize = view.getUint32(offset + 24, true);
		const nameLength = view.getUint16(offset + 28, true);
		const extraLength = view.getUint16(offset + 30, true);
		const commentLength = view.getUint16(offset + 32, true);
		const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
		entries.push({ name, method, uncompressedSize });
		offset += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

function countRows(dbFilePath: string, table: string): number {
	const sqlite = new Database(dbFilePath);
	try {
		const row = sqlite.query(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number };
		return row.count;
	} finally {
		sqlite.close();
	}
}

/** Assert-and-narrow an outcome so the follow-up assertions read the written
 *  fields type-safely (the diagnostics.test.ts idiom for union payloads). */
function expectStatus<T extends AutoBackupOutcome["status"]>(
	outcome: AutoBackupOutcome,
	status: T,
): Extract<AutoBackupOutcome, { status: T }> {
	expect(outcome.status).toBe(status);
	if (outcome.status !== status) throw new Error(`expected outcome "${status}", got "${outcome.status}"`);
	return outcome as Extract<AutoBackupOutcome, { status: T }>;
}

interface AutoBackupFixture {
	readonly dataRoot: string;
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stores: StoreContainer;
}

/** Per-test fixture: one mkdtemp root, one FILE-backed DB (template copy),
 *  an API key, one trace with v2 chunk rows, a chat scaffold under them, and
 *  two ordinary data-dir files the run must never touch. */
async function makeFixture(): Promise<AutoBackupFixture> {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-auto-backup-"));
	const dataDir = join(dataRoot, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	const stores = await createStoreContainer(dbPath, dataDir);
	await stores.providers.create({
		name: "Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: API_KEY,
	});
	await stores.uiSettings.ensureDefaults();

	const now = new Date().toISOString();
	stores.db.insert(characters).values({
		id: "char-auto-backup-seed",
		name: "AutoBackupSeedChar",
		description: "",
		alternateGreetingsJson: "[]",
		extensionsJson: "{}",
		tagsJson: "[]",
		status: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chats).values({
		id: "chat-auto-backup-seed",
		characterId: "char-auto-backup-seed",
		personaId: null,
		activeBranchId: "branch-auto-backup-seed",
		promptPresetId: null,
		title: "auto-backup seed chat",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chatBranches).values({
		id: "branch-auto-backup-seed",
		chatId: "chat-auto-backup-seed",
		parentBranchId: null,
		label: "branch-auto-backup-seed",
		createdAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: "msg-auto-backup-seed-1",
		chatId: "chat-auto-backup-seed",
		branchId: "branch-auto-backup-seed",
		role: "assistant",
		authorType: "character",
		position: 0,
		content: "auto-backup seed greeting",
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	// Chunk-sized layer text so prompt_trace_chunks carries real rows for the
	// traces-excluded assertion (TRACE_CHUNK_THRESHOLD is 256 chars).
	const chunkSizedLayer = "auto-backup-seed-layer ".repeat(40).trim();
	await stores.traces.saveTrace({
		chatId: "chat-auto-backup-seed",
		branchId: "branch-auto-backup-seed",
		messageId: "msg-auto-backup-seed-1",
		model: "seed-model",
		presetName: "Default",
		assembledLayers: [{ layer: chunkSizedLayer }],
		tokenAccounting: { total: 7 },
		activatedLoreEntries: ["auto-backup-seed-lore"],
		activatedLoreDetail: [],
		retrievedMemories: [],
		scriptInjections: [],
		latencyMs: 100,
		prefill: null,
		compactionSummary: null,
		sentConfig: null,
		providerResponse: null,
	});

	await mkdir(join(dataDir, "characters"), { recursive: true });
	await writeFile(join(dataDir, "characters", "mira.json"), '{"name":"Mira"}', "utf-8");
	await mkdir(join(dataDir, "assets"), { recursive: true });
	await writeFile(join(dataDir, "assets", "pic.png"), new Uint8Array([0x89, 0x50, 4, 3, 2, 1]), { mode: 0o644 });

	return { dataRoot, dataDir, dbPath, backupsDir: join(dataDir, "backups"), stores };
}

interface RunResult {
	readonly outcome: AutoBackupOutcome;
	readonly logs: Array<{ message: string; error: unknown }>;
}

/** Drive the unit with the injected clock and a capturing log. */
async function runAuto(fixture: AutoBackupFixture, options?: { enabled?: boolean; keepCount?: number }): Promise<RunResult> {
	const logs: Array<{ message: string; error: unknown }> = [];
	const outcome = await runAutomaticBackup({
		dataDir: fixture.dataDir,
		dbPath: fixture.dbPath,
		enabled: options?.enabled ?? true,
		keepCount: options?.keepCount ?? 5,
		vtVersion: VT_VERSION,
		now: () => NOW,
		log: (message, error) => logs.push({ message, error }),
	});
	return { outcome, logs };
}

/** The backups-dir listing split into files and directories, sorted by name
 *  (readdir order is not guaranteed across platforms). */
async function listBackups(backupsDir: string): Promise<{ files: string[]; dirs: string[] }> {
	const dirents = await readdir(backupsDir, { withFileTypes: true }).catch(() => []);
	const files = dirents.filter((d) => d.isFile()).map((d) => d.name).sort();
	const dirs = dirents.filter((d) => d.isDirectory()).map((d) => d.name).sort();
	return { files, dirs };
}

describe("runAutomaticBackup — the unit contract (BR-3b)", () => {
	it("skips when the newest automatic backup is younger than 24 hours — nothing written", async () => {
		const fixture = await makeFixture();
		await mkdir(fixture.backupsDir, { recursive: true });
		const freshName = staleAuto("2026-12-04T11:00:00.000Z"); // 1 h old at NOW
		await writeFile(join(fixture.backupsDir, freshName), "seed archive bytes", "utf-8");
		const before = await hashDataDir(fixture.dataDir);

		const { outcome, logs } = await runAuto(fixture);

		expectStatus(outcome, "fresh");
		// No snapshot, no temp file, nothing written anywhere under the data dir.
		expect(await hashDataDir(fixture.dataDir)).toEqual(before);
		const listing = await listBackups(fixture.backupsDir);
		expect(listing.files).toEqual([freshName]);
		expect(listing.dirs).toEqual([]);
		expect(logs).toEqual([]); // the daily skip is silent
	});

	it("writes when no automatic backup exists — exactly manifest.json and vibe-tavern.db, db-and-files", async () => {
		const fixture = await makeFixture();
		const { outcome, logs } = await runAuto(fixture);
		const written = expectStatus(outcome, "written");

		expect(written.archivePath).toBe(join(fixture.backupsDir, autoName(NOW)));
		expect(written.createdAt).toBe(NOW.toISOString());
		const archiveBytes = await readFile(written.archivePath);
		const records = readZipCentralDirectory(archiveBytes);
		expect(records.map((r) => r.name).sort()).toEqual(["manifest.json", "vibe-tavern.db"]);

		const zipPath = join(fixture.dataRoot, "auto-run.zip");
		const extractDir = join(fixture.dataRoot, "auto-run");
		await writeFile(zipPath, archiveBytes);
		await extractArchive(zipPath, extractDir);
		const manifest = JSON.parse(await readFile(join(extractDir, "manifest.json"), "utf-8")) as BackupManifest;
		// The automatic copy's kind since OF-4 (DB + the file roots; this
		// fixture seeds no theme or skill files, so the archive carries none).
		expect(manifest.kind).toBe("db-files-and-avatars");
		// The automatic backup's fixed posture: keys stay (same disk as the DB
		// that already holds them), traces are excluded.
		expect(manifest.secretsIncluded).toBe(true);
		expect(manifest.tracesIncluded).toBe(false);
		expect(manifest.vtVersion).toBe(VT_VERSION);
		// The manifest lists every entry except itself — with no seeded root
		// files, exactly the DB.
		expect(manifest.entries.map((e) => e.path)).toEqual(["vibe-tavern.db"]);
		const dbBytes = await readFile(join(extractDir, "vibe-tavern.db"));
		expect(manifest.entries[0]?.size).toBe(dbBytes.byteLength);
		expect(manifest.entries[0]?.sha256).toBe(sha256Hex(dbBytes));

		// Keys INCLUDED in the snapshot; traces emptied and vacuumed out of it.
		const snapshot = new Database(join(extractDir, "vibe-tavern.db"));
		try {
			const keys = snapshot.query("SELECT api_key FROM provider_profiles").all() as { api_key: string | null }[];
			expect(keys).toEqual([{ api_key: API_KEY }]);
			expect(countRows(join(extractDir, "vibe-tavern.db"), "prompt_traces")).toBe(0);
			expect(countRows(join(extractDir, "vibe-tavern.db"), "prompt_trace_chunks")).toBe(0);
			expect(countRows(join(extractDir, "vibe-tavern.db"), "prompt_trace_chunk_refs")).toBe(0);
		} finally {
			snapshot.close();
		}
		// ...while the live DB keeps both.
		const liveKeys = fixture.stores.db.select({ apiKey: providerProfiles.apiKey }).from(providerProfiles).all();
		expect(liveKeys).toEqual([{ apiKey: API_KEY }]);
		expect(countRows(fixture.dbPath, "prompt_traces")).toBe(1);
		expect(countRows(fixture.dbPath, "prompt_trace_chunks")).toBeGreaterThan(0);
		expect(countRows(fixture.dbPath, "prompt_trace_chunk_refs")).toBeGreaterThan(0);

		// Write-then-rename discipline: only the complete archive remains.
		const listing = await listBackups(fixture.backupsDir);
		expect(listing.files).toEqual([autoName(NOW)]);
		expect(listing.dirs).toEqual([]);
		expect(logs).toHaveLength(1);
		expect(logs[0]?.message).toContain(autoName(NOW));
	});

	it("writes when the newest automatic backup is older than 24 hours", async () => {
		const fixture = await makeFixture();
		await mkdir(fixture.backupsDir, { recursive: true });
		const oldName = staleAuto("2026-12-03T10:00:00.000Z"); // 26 h old at NOW
		await writeFile(join(fixture.backupsDir, oldName), "old archive bytes", "utf-8");

		const { outcome } = await runAuto(fixture);
		expectStatus(outcome, "written");

		const listing = await listBackups(fixture.backupsDir);
		expect(listing.files).toEqual([autoName(NOW), oldName].sort());
	});

	it("leaves the live DB and every pre-existing file byte-identical", async () => {
		const fixture = await makeFixture();
		const before = await hashDataDir(fixture.dataDir);
		expect(before.has("vibe-tavern.db")).toBe(true);

		const { outcome } = await runAuto(fixture);
		expectStatus(outcome, "written");

		const after = await hashDataDir(fixture.dataDir);
		const drifted: string[] = [];
		for (const [key, hash] of before) {
			if (after.get(key) !== hash) drifted.push(key);
		}
		expect(drifted).toEqual([]);
		// The ONE addition is the complete archive itself.
		expect([...after.keys()].filter((key) => !before.has(key))).toEqual([`backups/${autoName(NOW)}`]);
	});

	it("retention keeps the newest keep, removes oldest first, and every foreign file survives", async () => {
		const fixture = await makeFixture();
		await mkdir(fixture.backupsDir, { recursive: true });
		const keep8 = staleAuto("2026-12-03T08:00:00.000Z");
		const keep9 = staleAuto("2026-12-03T09:00:00.000Z");
		const keep10 = staleAuto("2026-12-03T10:00:00.000Z"); // 26 h old — the run is due
		for (const name of [keep8, keep9, keep10]) {
			await writeFile(join(fixture.backupsDir, name), `seeded ${name}`, "utf-8");
		}
		// One fixture of every foreign class retention must never touch:
		const foreign = {
			preUpdate: "pre-update-1.5.1.db",
			tempSnapshot: ".tmp-vtbackup-2026-12-03T00-00-00-000Z-abcd1234.db",
			preRestore: "pre-restore-2026-12-03T00-00-00-000Z.vtbackup",
		};
		for (const name of Object.values(foreign)) {
			await writeFile(join(fixture.backupsDir, name), `foreign ${name}`, "utf-8");
		}
		// ...a DIRECTORY whose whole name matches the automatic pattern, and a
		// matching file OUTSIDE backups/ entirely.
		const dirNamedLikeBackup = staleAuto("2020-01-01T00:00:00.000Z");
		await mkdir(join(fixture.backupsDir, dirNamedLikeBackup), { recursive: true });
		const outsideBackups = join(fixture.dataDir, dirNamedLikeBackup);
		await writeFile(outsideBackups, "outside the backups folder — never deleted", "utf-8");

		const { outcome } = await runAuto(fixture, { keepCount: 2 });
		const written = expectStatus(outcome, "written");
		expect(written.removedByRetention).toEqual([keep8, keep9].sort());

		const listing = await listBackups(fixture.backupsDir);
		// The newest `keep` survive: the fresh archive + the 10:00 backup…
		expect(listing.files).toEqual([autoName(NOW), keep10, foreign.preUpdate, foreign.preRestore, foreign.tempSnapshot].sort());
		// …the directory matching the pattern is untouched…
		expect(listing.dirs).toEqual([dirNamedLikeBackup]);
		// …and nothing outside backups/ was deleted.
		expect(await readFile(outsideBackups, "utf-8")).toBe("outside the backups folder — never deleted");
	});

	// RV-4: an archive a LIVE pending-restore marker names is never removed —
	// the marker's source archive (the archive a listed restore was staged
	// from) is spared, the excess falls on the next oldest unprotected, and
	// the keep count still holds.
	it("RV-4: retention spares the archive a live marker names — the excess falls on the next oldest", async () => {
		const fixture = await makeFixture();
		await mkdir(fixture.backupsDir, { recursive: true });
		const keep8 = staleAuto("2026-12-03T08:00:00.000Z");
		const keep9 = staleAuto("2026-12-03T09:00:00.000Z");
		const keep10 = staleAuto("2026-12-03T10:00:00.000Z"); // 26 h old — the run is due
		for (const name of [keep8, keep9, keep10]) {
			await writeFile(join(fixture.backupsDir, name), `seeded ${name}`, "utf-8");
		}
		// The pending restore was staged FROM the oldest automatic backup — a
		// live recovery-form marker (no restore point) naming it.
		await writeFile(
			pendingRestoreMarkerPath(fixture.dataDir),
			`${JSON.stringify({
				markerVersion: 1,
				mode: "replace",
				origin: "recovery",
				extractionDir: "backups/staging/11111111-2222-3333-4444-555555555555/extracted",
				restorePoint: null,
				sourceArchive: keep8,
			})}\n`,
			"utf-8",
		);

		const { outcome, logs } = await runAuto(fixture, { keepCount: 2 });
		const written = expectStatus(outcome, "written");
		// Four automatic backups, keep 2 — two excess; the protected oldest is
		// skipped (and logged), the excess falls on the next two.
		expect(written.removedByRetention).toEqual([keep9, keep10].sort());
		expect(logs.map((line) => line.message).join("\n")).toContain(keep8);
		const listing = await listBackups(fixture.backupsDir);
		// The listing includes the live marker file itself (it sits directly
		// in backups/): the fresh archive, the spared oldest — and nothing else.
		expect(listing.files).toEqual([autoName(NOW), keep8, "pending-restore.json"].sort());
	});

	// RV-3's rule, at the automatic retention: a live marker the reader
	// cannot parse suspends the whole run — the need is unknown, never
	// proven absent.
	it("RV-4: a live marker the reader cannot parse suspends automatic retention — nothing is removed", async () => {
		const fixture = await makeFixture();
		await mkdir(fixture.backupsDir, { recursive: true });
		const keep8 = staleAuto("2026-12-03T08:00:00.000Z");
		const keep10 = staleAuto("2026-12-03T10:00:00.000Z"); // 26 h old — the run is due
		for (const name of [keep8, keep10]) {
			await writeFile(join(fixture.backupsDir, name), `seeded ${name}`, "utf-8");
		}
		await writeFile(pendingRestoreMarkerPath(fixture.dataDir), "{ this is not json", "utf-8");

		const { outcome } = await runAuto(fixture, { keepCount: 1 });
		const written = expectStatus(outcome, "written");
		expect(written.removedByRetention).toEqual([]);
		const listing = await listBackups(fixture.backupsDir);
		// The unreadable marker file itself is in the listing too — nothing of
		// the retention's delete set moved.
		expect(listing.files).toEqual([autoName(NOW), keep8, keep10, "pending-restore.json"].sort());
	});

	it("a write forced to fail mid-way leaves no automatic backup and no temp file, and is logged", async () => {
		const fixture = await makeFixture();
		await mkdir(fixture.backupsDir, { recursive: true });
		const stale = staleAuto("2026-12-03T10:00:00.000Z");
		await writeFile(join(fixture.backupsDir, stale), "stale archive bytes", "utf-8");
		// Occupy the deterministic temp-archive path with a DIRECTORY: the run
		// gets through snapshot + scrub and then cannot open its archive file —
		// a failure mid-way, after the pre-phase, before any rename.
		await mkdir(join(fixture.backupsDir, tempArchiveName(NOW)), { recursive: true });

		const { outcome, logs } = await runAuto(fixture);
		const failed = expectStatus(outcome, "failed");
		expect(failed.error).toBeDefined();
		expect(logs).toHaveLength(1);
		expect(logs[0]?.error).toBe(failed.error);

		// No half-written file that looks like a valid backup; no temp file of
		// the run (the temp snapshot is gone too); the run's own temp path was
		// never a file, and the stale backup is untouched.
		const listing = await listBackups(fixture.backupsDir);
		expect(listing.files).toEqual([stale]);
		expect(listing.dirs).toEqual([tempArchiveName(NOW)]);
	});

	it("retention does not run after a failed write", async () => {
		const fixture = await makeFixture();
		await mkdir(fixture.backupsDir, { recursive: true });
		const keep10 = staleAuto("2026-12-03T10:00:00.000Z");
		const keep8 = staleAuto("2026-12-03T08:00:00.000Z");
		for (const name of [keep8, keep10]) {
			await writeFile(join(fixture.backupsDir, name), `seeded ${name}`, "utf-8");
		}
		await mkdir(join(fixture.backupsDir, tempArchiveName(NOW)), { recursive: true });

		// keepCount 1 would remove keep8 after a SUCCESSFUL write; a failed
		// write must not cost the user a backup.
		const { outcome } = await runAuto(fixture, { keepCount: 1 });
		expectStatus(outcome, "failed");

		const listing = await listBackups(fixture.backupsDir);
		expect(listing.files).toEqual([keep8, keep10].sort());
	});

	it("a disabled toggle writes and deletes nothing at all", async () => {
		const fixture = await makeFixture();
		await mkdir(fixture.backupsDir, { recursive: true });
		const keep8 = staleAuto("2026-12-03T08:00:00.000Z");
		const keep10 = staleAuto("2026-12-03T10:00:00.000Z");
		for (const name of [keep8, keep10]) {
			await writeFile(join(fixture.backupsDir, name), `seeded ${name}`, "utf-8");
		}
		const before = await hashDataDir(fixture.dataDir);

		const { outcome, logs } = await runAuto(fixture, { enabled: false, keepCount: 1 });

		expectStatus(outcome, "disabled");
		// Not even the backups dir gains a file — the full data-dir hash map is
		// identical, keepCount 1 would have had something to remove.
		expect(await hashDataDir(fixture.dataDir)).toEqual(before);
		expect(logs).toEqual([]);
	});

	it("a second call while one runs is a logged no-op", async () => {
		const fixture = await makeFixture();
		const logsFirst: Array<{ message: string; error: unknown }> = [];
		const logsSecond: Array<{ message: string; error: unknown }> = [];
		const input = {
			dataDir: fixture.dataDir,
			dbPath: fixture.dbPath,
			enabled: true,
			keepCount: 5,
			vtVersion: VT_VERSION,
			now: () => NOW,
		};
		// Back-to-back in one synchronous block: the first call takes the
		// single-flight lock before its first await, so the second call sees it
		// deterministically — no sleeps, no races.
		const first = runAutomaticBackup({ ...input, log: (message, error) => logsFirst.push({ message, error }) });
		const second = runAutomaticBackup({ ...input, log: (message, error) => logsSecond.push({ message, error }) });

		expectStatus(await second, "busy");
		expect(logsSecond).toHaveLength(1);

		expectStatus(await first, "written");
		const listing = await listBackups(fixture.backupsDir);
		expect(listing.files).toEqual([autoName(NOW)]); // exactly ONE archive
		expect(logsFirst).toHaveLength(1); // the written log, not a failure
	});
});
