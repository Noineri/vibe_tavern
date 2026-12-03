/**
 * BR-3 create-backup tests: the real `createVtBackup` service over a root the
 * test itself creates (mkdtemp `vt-` root; no manual rm — the template-backed
 * store connection holds the DB file open on Windows, and the test:file
 * wrapper's private TEMP root is swept on exit).
 *
 * forks: 2 — services/api/test/auto-backup.test.ts (sha256Hex, hashDataDir,
 * readZipCentralDirectory, countRows), services/api/test/upload-staging.test.ts
 * (sha256Hex)
 *
 * Fixture: a FILE-backed DB (a path that does not exist yet is
 * template-eligible; `:memory:` cannot be `VACUUM INTO`-snapshot) seeded with
 * a recognizable API key, a proxy password, a trace with its v2 chunks, and a
 * chat with messages; plus a data dir holding files in included folders, one
 * entry of every exclusion class, and a symbolic link where the platform lets
 * the test create one.
 *
 * The cases pin the plan's non-negotiables: secrets and traces follow their
 * checkboxes IN THE SNAPSHOT COPY ONLY; the live DB and every pre-existing
 * data-dir file stay byte-identical; no excluded entry enters the archive;
 * manifest sizes and SHA-256 verify against the extracted files; every entry
 * name passes the repo's one path-safety check; temp paths are removed on
 * every exit path; DB/text entries deflate while image/audio entries store;
 * the keys-on run carries the secrets and says so in the manifest.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createStoreContainer, characters, chats, chatBranches, messages, providerProfiles, proxyProfiles, type StoreContainer } from "@vibe-tavern/db";
import { extractArchive, resolveEntryPath } from "../src/server/archive-extract.js";
import { createVtBackup, isExcludedDataDirPath } from "../src/domain/backup/backup-service.js";
import { BACKUP_FORMAT_VERSION, type BackupManifest } from "../src/domain/backup/backup-manifest.js";

const API_KEY = "sk-vt-backup-seed-KEY-do-not-lose";
const PROXY_PASSWORD = "proxy-pass-SECRET-123";
const VT_VERSION = "1.5.2-test";

interface ZipCentralEntry {
	readonly name: string;
	readonly method: number;
	readonly uncompressedSize: number;
}

interface BackupRun {
	readonly bytes: Uint8Array;
	readonly entries: readonly ZipCentralEntry[];
	readonly manifest: BackupManifest;
	readonly extractDir: string;
	readonly suggestedFilename: string;
}

let dataRoot = "";
let dataDir = "";
let dbPath = "";
let stores: StoreContainer;
let providerProfileId = "";
let proxyProfileId = "";
let seededChatId = "";
let seededBranchId = "";
let hashBefore = new Map<string, string>();
let symlinkCreated = false;
let runCounter = 0;
let runOff: BackupRun;
let runOn: BackupRun;

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Drain a ReadableStream to completion, concatenating every chunk. */
async function consumeStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) {
			chunks.push(value);
			total += value.byteLength;
		}
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** Walk the data dir independently of the service under test and hash every
 *  regular file (symlinks skipped — their target bytes are hashed as files). */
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

/** Parse the zip central directory: entry names, compression method
 *  (0 = stored, 8 = deflate), and uncompressed sizes. */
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

function entryNames(run: BackupRun): Set<string> {
	return new Set(run.entries.map((e) => e.name));
}

function countRows(snapshotDbPath: string, table: string): number {
	const sqlite = new Database(snapshotDbPath);
	try {
		const row = sqlite.query(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number };
		return row.count;
	} finally {
		sqlite.close();
	}
}

async function runBackup(options: { secretsIncluded: boolean; tracesIncluded: boolean }): Promise<BackupRun> {
	runCounter += 1;
	const created = await createVtBackup({
		dataDir,
		dbPath,
		vtVersion: VT_VERSION,
		...options,
	});
	const bytes = await consumeStream(created.archive);
	await mkdir(join(dataRoot, "artifacts"), { recursive: true });
	const zipPath = join(dataRoot, "artifacts", `run-${runCounter}.zip`);
	const extractDir = join(dataRoot, "artifacts", `run-${runCounter}`);
	await writeFile(zipPath, bytes);
	await extractArchive(zipPath, extractDir);
	const manifest = JSON.parse(await Bun.file(join(extractDir, "manifest.json")).text()) as BackupManifest;
	return {
		bytes,
		entries: readZipCentralDirectory(bytes),
		manifest,
		extractDir,
		suggestedFilename: created.suggestedFilename,
	};
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-create-"));
	dataDir = join(dataRoot, "data");
	dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	stores = await createStoreContainer(dbPath, dataDir);

	// Seed secrets: a provider API key and a proxy password.
	const provider = await stores.providers.create({
		name: "Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: API_KEY,
	});
	providerProfileId = provider.id;
	const proxy = await stores.proxies.create({
		name: "Seed Proxy",
		url: "https://proxy.example.com:8080",
		username: "seeduser",
		password: PROXY_PASSWORD,
	});
	proxyProfileId = proxy.id;

	// Seed a chat with messages (raw drizzle inserts — the same shape as
	// diagnostics.test.ts's seedChatRows + its character row: prompt_traces
	// and chats carry real FKs, so the rows must exist in FK order).
	seededChatId = "chat-backup-seed";
	seededBranchId = "branch-backup-seed";
	const now = new Date().toISOString();
	stores.db.insert(characters).values({
		id: "char-backup-seed",
		name: "BackupSeedChar",
		description: "",
		alternateGreetingsJson: "[]",
		extensionsJson: "{}",
		tagsJson: "[]",
		status: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chats).values({
		id: seededChatId,
		characterId: "char-backup-seed",
		personaId: null,
		activeBranchId: seededBranchId,
		promptPresetId: null,
		title: "backup seed chat",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chatBranches).values({
		id: seededBranchId,
		chatId: seededChatId,
		parentBranchId: null,
		label: seededBranchId,
		createdAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: "msg-backup-seed-1",
		chatId: seededChatId,
		branchId: seededBranchId,
		role: "user",
		authorType: "user",
		position: 0,
		content: "backup seed user message",
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: "msg-backup-seed-2",
		chatId: seededChatId,
		branchId: seededBranchId,
		role: "assistant",
		authorType: "character",
		position: 1,
		content: "backup seed assistant message",
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();

	// Seed a prompt trace (v2: creates prompt_traces + compressed
	// prompt_trace_chunks + prompt_trace_chunk_refs through the real store).
	// The assembled layer text must clear TRACE_CHUNK_THRESHOLD (256 chars,
	// packages/db/src/trace-chunking.ts) — shorter strings stay inline and no
	// chunk rows would exist to assert on.
	const chunkSizedLayer = "backup-seed-layer ".repeat(40).trim();
	await stores.traces.saveTrace({
		chatId: seededChatId,
		branchId: seededBranchId,
		messageId: "msg-backup-seed-2",
		model: "seed-model",
		presetName: "Default",
		assembledLayers: [{ layer: chunkSizedLayer }],
		tokenAccounting: { total: 42 },
		activatedLoreEntries: ["backup-seed-lore"],
		activatedLoreDetail: [],
		retrievedMemories: [],
		scriptInjections: [],
		latencyMs: 100,
		prefill: null,
		compactionSummary: null,
		sentConfig: null,
		providerResponse: null,
	});

	// Data-dir tree: included files (DB/text deflated; image/audio stored) plus
	// one entry of every exclusion class.
	await mkdir(join(dataDir, "characters"), { recursive: true });
	await writeFile(join(dataDir, "characters", "mira.json"), JSON.stringify({ name: "Mira", note: "backup-seed-character" }), "utf-8");
	await mkdir(join(dataDir, "characters", "deep"), { recursive: true });
	await writeFile(join(dataDir, "characters", "deep", "note.txt"), "backup-seed nested text", "utf-8");
	await mkdir(join(dataDir, "assets"), { recursive: true });
	await writeFile(join(dataDir, "assets", "avatar.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]));
	await writeFile(join(dataDir, "assets", "voice-clip.mp3"), new Uint8Array([0x49, 0x44, 0x33, 9, 8, 7, 6, 5, 4, 3, 2, 1]));
	await mkdir(join(dataDir, "summaries"), { recursive: true });
	await writeFile(join(dataDir, "summaries", "chat-1.jsonl"), '{"turn":1}\n{"turn":2}\n', "utf-8");
	// Exclusion classes:
	await writeFile(join(dataDir, "characters", ".tmp-write-123"), "temp file mid-write at depth", "utf-8");
	await mkdir(join(dataDir, "backups"), { recursive: true });
	await writeFile(join(dataDir, "backups", "pre-existing.txt"), "must never re-enter a backup", "utf-8");
	await mkdir(join(dataDir, "logs"), { recursive: true });
	await writeFile(join(dataDir, "logs", "send-debug.log"), "install-local log", "utf-8");
	await mkdir(join(dataDir, "local-provider-auth"), { recursive: true });
	await writeFile(join(dataDir, "local-provider-auth", "vault.json"), "install-local SIWC vault", "utf-8");
	await writeFile(join(dataDir, "mobile-access.json"), '{"token":"install-local"}', "utf-8");
	await mkdir(join(dataDir, "kokoro-model-cache"), { recursive: true });
	await writeFile(join(dataDir, "kokoro-model-cache", "model.bin"), "re-downloadable TTS cache", "utf-8");
	await mkdir(join(dataDir, "whisper-model-cache"), { recursive: true });
	await writeFile(join(dataDir, "whisper-model-cache", "model.bin"), "re-downloadable STT cache", "utf-8");

	// BR-3b rework (supervisor finding, 2026-12-03 acceptance): multi-chunk
	// fixtures — the streaming path nearly every real file takes. A
	// pseudo-random binary (deterministic LCG, no Math.random) of at least
	// 1 MB rides STORED (already-compressed media extension), a long text of
	// at least 1 MB rides DEFLATED; both exceed four 256 KB pack chunks, so
	// the existing size and SHA-256 checks run over multi-chunk entries.
	const multiChunkBinary = new Uint8Array(1_048_576 + 17);
	let lcgState = 0x2b992ddf;
	for (let i = 0; i < multiChunkBinary.length; i++) {
		lcgState = (Math.imul(lcgState, 1664525) + 1013904223) >>> 0;
		multiChunkBinary[i] = lcgState >>> 24;
	}
	await writeFile(join(dataDir, "assets", "random-media.png"), multiChunkBinary);
	const multiChunkText = `{"note":"backup-seed-big-text","pad":"${"multi-chunk-lore-text ".repeat(48_000)}"}\n`;
	await writeFile(join(dataDir, "characters", "huge-lore.json"), multiChunkText, "utf-8");
	// BR-3b rework (data auditor finding, 2026-12-03 acceptance): a user file
	// called manifest.json at the DATA-DIR ROOT — the reserved archive name.
	await writeFile(join(dataDir, "manifest.json"), '{"user":"data — not the backup manifest"}', "utf-8");

	// Symbolic link — recorded as skipped, never followed or archived. Windows
	// may refuse to create one without the privilege; the assertions guard on
	// whether the fixture exists at all.
	try {
		await symlink(join(dataDir, "characters", "mira.json"), join(dataDir, "characters", "alias.json"), "file");
		symlinkCreated = true;
	} catch {
		symlinkCreated = false;
	}

	hashBefore = await hashDataDir(dataDir);

	// The fixture's own reality: the live DB and BOTH WAL sidecars exist while
	// the container is open, so the exclusion and byte-identity assertions
	// cover the three live DB files for real (never vacuously).
	expect(hashBefore.has("vibe-tavern.db")).toBe(true);
	expect(hashBefore.has("vibe-tavern.db-wal")).toBe(true);
	expect(hashBefore.has("vibe-tavern.db-shm")).toBe(true);
	expect(hashBefore.has("characters/.tmp-write-123")).toBe(true);
});

afterAll(async () => {
	// No manual rm here: the template-backed store connection holds the file
	// open on Windows (EBUSY), and the test:file wrapper's private TEMP root is
	// swept on exit; the preload's closeAllDbs sweep owns `vt-`-prefixed roots.
});

describe("backup with both checkboxes off", () => {
	beforeAll(async () => {
		runOff = await runBackup({ secretsIncluded: false, tracesIncluded: false });
	});

	it("writes a manifest with the required metadata and both flags false", () => {
		expect(runOff.manifest.formatVersion).toBe(BACKUP_FORMAT_VERSION);
		expect(runOff.manifest.kind).toBe("full");
		expect(runOff.manifest.vtVersion).toBe(VT_VERSION);
		expect(runOff.manifest.secretsIncluded).toBe(false);
		expect(runOff.manifest.tracesIncluded).toBe(false);
		expect(runOff.manifest.sourcePlatform).toBe(process.platform);
		expect(Number.isNaN(Date.parse(runOff.manifest.createdAt))).toBe(false);
		expect(runOff.manifest.appliedMigrationCount).toBeGreaterThan(0);
		expect(runOff.manifest.lastMigrationCreatedAt).toBeGreaterThan(0);
		expect(runOff.manifest.entries.length).toBeGreaterThan(0);
	});

	it("nulls the seeded key and proxy password in the snapshot, untouched in the live DB", () => {
		const snapshot = new Database(join(runOff.extractDir, "vibe-tavern.db"));
		try {
			const keys = snapshot.query("SELECT api_key FROM provider_profiles WHERE id = ?").all(providerProfileId) as { api_key: string | null }[];
			expect(keys).toHaveLength(1);
			expect(keys[0]?.api_key).toBeNull();
			const passwords = snapshot.query("SELECT password FROM proxy_profiles WHERE id = ?").all(proxyProfileId) as { password: string | null }[];
			expect(passwords).toHaveLength(1);
			expect(passwords[0]?.password).toBeNull();
		} finally {
			snapshot.close();
		}
		const liveKeys = stores.db.select({ apiKey: providerProfiles.apiKey }).from(providerProfiles).all();
		expect(liveKeys).toEqual([{ apiKey: API_KEY }]);
		const livePasswords = stores.db.select({ password: proxyProfiles.password }).from(proxyProfiles).all();
		expect(livePasswords).toEqual([{ password: PROXY_PASSWORD }]);
	});

	it("empties the three trace tables in the snapshot, intact in the live DB", () => {
		const snapshot = join(runOff.extractDir, "vibe-tavern.db");
		expect(countRows(snapshot, "prompt_traces")).toBe(0);
		expect(countRows(snapshot, "prompt_trace_chunks")).toBe(0);
		expect(countRows(snapshot, "prompt_trace_chunk_refs")).toBe(0);
		expect(countRows(dbPath, "prompt_traces")).toBe(1);
		expect(countRows(dbPath, "prompt_trace_chunks")).toBeGreaterThan(0);
		expect(countRows(dbPath, "prompt_trace_chunk_refs")).toBeGreaterThan(0);
	});

	it("leaves the live DB and every pre-existing data-dir file byte-identical", async () => {
		// This is the test that guards the owner's data: hash the whole data dir
		// (live DB, its WAL sidecars, every fixture file) before and after the
		// backup ran, and require the maps to be identical.
		const hashAfter = await hashDataDir(dataDir);
		const keys = [...hashBefore.keys()].sort();
		expect(keys.length).toBeGreaterThan(10);
		const drifted: string[] = [];
		for (const key of keys) {
			const before = hashBefore.get(key);
			const after = hashAfter.get(key);
			if (before !== after) drifted.push(`${key}: before ${before} → after ${after}`);
		}
		expect(drifted).toEqual([]);
		const added = [...hashAfter.keys()].filter((key) => !hashBefore.has(key));
		expect(added).toEqual([]);
	});

	it("carries no excluded entry in the archive", () => {
		const names = entryNames(runOff);
		for (const name of names) {
			const segments = name.split("/");
			expect(segments[0]).not.toBe("backups");
			expect(segments[0]).not.toBe("logs");
			expect(segments[0]).not.toBe("local-provider-auth");
			expect(segments[0]).not.toBe("kokoro-model-cache");
			expect(segments[0]).not.toBe("whisper-model-cache");
			expect(name).not.toBe("mobile-access.json");
			expect(name).not.toBe("vibe-tavern.db-wal");
			expect(name).not.toBe("vibe-tavern.db-shm");
			expect(segments.some((segment) => segment.startsWith(".tmp-"))).toBe(false);
		}
		// The included files DID ride along; the live DB files did not.
		expect(names.has("characters/mira.json")).toBe(true);
		expect(names.has("characters/deep/note.txt")).toBe(true);
		expect(names.has("summaries/chat-1.jsonl")).toBe(true);
		expect(names.has("assets/avatar.png")).toBe(true);
		expect(names.has("assets/voice-clip.mp3")).toBe(true);
	});

	it("verifies every manifest size and SHA-256 against the extracted files, and the entry lists match", async () => {
		const archiveNames = entryNames(runOff);
		expect(archiveNames.has("manifest.json")).toBe(true);
		const manifestPaths = runOff.manifest.entries.map((e) => e.path);
		expect(new Set(manifestPaths).size).toBe(manifestPaths.length);
		for (const entry of runOff.manifest.entries) {
			expect(archiveNames.has(entry.path)).toBe(true);
			const bytes = await readFile(join(runOff.extractDir, ...entry.path.split("/")));
			expect(entry.size).toBe(bytes.byteLength);
			expect(entry.sha256).toBe(sha256Hex(bytes));
		}
		// The manifest lists every archive entry except itself.
		const expected = new Set(archiveNames);
		expected.delete("manifest.json");
		expect(new Set(manifestPaths)).toEqual(expected);
	});

	it("produces only entry names that pass resolveEntryPath", () => {
		for (const name of entryNames(runOff)) {
			expect(resolveEntryPath(runOff.extractDir, name)).not.toBeNull();
		}
	});

	it("deflates DB and text entries, stores image and audio entries", () => {
		const byName = new Map(runOff.entries.map((e) => [e.name, e]));
		expect(byName.get("vibe-tavern.db")?.method).toBe(8);
		expect(byName.get("characters/mira.json")?.method).toBe(8);
		expect(byName.get("characters/deep/note.txt")?.method).toBe(8);
		expect(byName.get("summaries/chat-1.jsonl")?.method).toBe(8);
		expect(byName.get("assets/avatar.png")?.method).toBe(0);
		expect(byName.get("assets/voice-clip.mp3")?.method).toBe(0);
		// BR-3b rework: the multi-chunk fixtures ride the same paths their real
		// counterparts take — stored media pass-through, deflated text — and
		// both exceed four 256 KB pack chunks.
		expect(byName.get("assets/random-media.png")?.method).toBe(0);
		expect(byName.get("characters/huge-lore.json")?.method).toBe(8);
		expect(byName.get("assets/random-media.png")?.uncompressedSize ?? 0).toBeGreaterThanOrEqual(1_048_576);
		expect(byName.get("characters/huge-lore.json")?.uncompressedSize ?? 0).toBeGreaterThanOrEqual(1_048_576);
	});

	it("records the skipped symbolic link in the manifest instead of archiving it", () => {
		if (!symlinkCreated) return; // platform refused the fixture (Windows without the privilege)
		const names = entryNames(runOff);
		expect(names.has("characters/alias.json")).toBe(false);
		const recorded = runOff.manifest.skippedEntries.some((e) => e.path === "characters/alias.json" && e.reason.length > 0);
		expect(recorded).toBe(true);
	});

	it("keeps exactly one manifest.json record — the user's root file is skipped and recorded", () => {
		// BR-3b rework (data auditor finding): a user file called manifest.json
		// at the data-dir root must never enter the archive under the reserved
		// name — an extraction would silently overwrite it with the manifest.
		const manifestRecords = runOff.entries.filter((e) => e.name === "manifest.json");
		expect(manifestRecords).toHaveLength(1);
		const recorded = runOff.manifest.skippedEntries.find((e) => e.path === "manifest.json");
		expect(recorded?.reason.length).toBeGreaterThan(0);
		// The extracted manifest.json is the service's own manifest, not the user's bytes.
		expect(runOff.manifest.kind).toBe("full");
	});

	it("suggests a .vtbackup filename", () => {
		expect(runOff.suggestedFilename.endsWith(".vtbackup")).toBe(true);
	});
});

describe("backup with both checkboxes on", () => {
	beforeAll(async () => {
		runOn = await runBackup({ secretsIncluded: true, tracesIncluded: true });
	});

	it("carries the seeded key and password in the snapshot and says so in the manifest", () => {
		expect(runOn.manifest.secretsIncluded).toBe(true);
		expect(runOn.manifest.tracesIncluded).toBe(true);
		const snapshot = new Database(join(runOn.extractDir, "vibe-tavern.db"));
		try {
			const keys = snapshot.query("SELECT api_key FROM provider_profiles WHERE id = ?").all(providerProfileId) as { api_key: string | null }[];
			expect(keys[0]?.api_key).toBe(API_KEY);
			const passwords = snapshot.query("SELECT password FROM proxy_profiles WHERE id = ?").all(proxyProfileId) as { password: string | null }[];
			expect(passwords[0]?.password).toBe(PROXY_PASSWORD);
		} finally {
			snapshot.close();
		}
	});

	it("keeps the trace tables populated in the snapshot", () => {
		const snapshot = join(runOn.extractDir, "vibe-tavern.db");
		expect(countRows(snapshot, "prompt_traces")).toBe(1);
		expect(countRows(snapshot, "prompt_trace_chunks")).toBeGreaterThan(0);
		expect(countRows(snapshot, "prompt_trace_chunk_refs")).toBeGreaterThan(0);
	});
});

describe("temp cleanup on every exit path", () => {
	it("removes the temp snapshot when a source file disappears mid-archive", async () => {
		// A file recorded by the walk but deleted before the pack reaches it —
		// the real "data dir mutated during a long backup" failure.
		await mkdir(join(dataDir, "scripts"), { recursive: true });
		await writeFile(join(dataDir, "scripts", "doomed.json"), '{"gone":"soon"}', "utf-8");
		const created = await createVtBackup({ dataDir, dbPath, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
		await rm(join(dataDir, "scripts", "doomed.json"));

		let captured: unknown = null;
		try {
			await consumeStream(created.archive);
		} catch (err) {
			captured = err;
		}
		expect(captured).toBeInstanceOf(Error);
		expect((captured as Error).message).toContain("doomed.json");

		const leftovers = (await readdir(join(dataDir, "backups"))).filter((name) => name.startsWith(".tmp-"));
		expect(leftovers).toEqual([]);
	});

	it("removes the temp snapshot when the consumer cancels the stream early", async () => {
		const created = await createVtBackup({ dataDir, dbPath, vtVersion: VT_VERSION, secretsIncluded: false, tracesIncluded: false });
		const reader = created.archive.getReader();
		await reader.read();
		await reader.read();
		await reader.cancel();
		const leftovers = (await readdir(join(dataDir, "backups"))).filter((name) => name.startsWith(".tmp-"));
		expect(leftovers).toEqual([]);
	});
});

describe("exclusion matching", () => {
	it("matches exact entries only at the data-dir root", () => {
		expect(isExcludedDataDirPath("vibe-tavern.db")).toBe(true);
		expect(isExcludedDataDirPath("mobile-access.json")).toBe(true);
		expect(isExcludedDataDirPath("manifest.json")).toBe(true);
		expect(isExcludedDataDirPath("logs")).toBe(true);
		expect(isExcludedDataDirPath("logs/send-debug.log")).toBe(true);
		expect(isExcludedDataDirPath("backups/pre-update-1.5.0.db")).toBe(true);
		expect(isExcludedDataDirPath("characters/vibe-tavern.db")).toBe(false);
		expect(isExcludedDataDirPath("characters/mobile-access.json")).toBe(false);
		expect(isExcludedDataDirPath("characters/manifest.json")).toBe(false);
		expect(isExcludedDataDirPath("characters/logs")).toBe(false);
	});

	it("matches prefix entries at any depth", () => {
		expect(isExcludedDataDirPath(".tmp-anything")).toBe(true);
		expect(isExcludedDataDirPath("characters/.tmp-write-123")).toBe(true);
		expect(isExcludedDataDirPath("characters/deep/.tmp-write-123")).toBe(true);
		expect(isExcludedDataDirPath("characters/temp-write-123")).toBe(false);
	});
});
