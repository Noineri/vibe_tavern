/**
 * BR-3 create-backup tests: the real `createVtBackup` service over a root the
 * test itself creates (mkdtemp `vt-` root; no manual rm — the template-backed
 * store connection holds the DB file open on Windows, and the test:file
 * wrapper's private TEMP root is swept on exit).
 *
 * forks: 4 — services/api/test/auto-backup.test.ts (sha256Hex, hashDataDir,
 * readZipCentralDirectory, countRows), services/api/test/upload-staging.test.ts
 * (sha256Hex), services/api/test/backup-upload-sweep.test.ts (sha256Hex),
 * services/api/test/auto-backup-files.test.ts (sha256Hex,
 * readZipCentralDirectory, countRows)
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
 * every exit path; compressible entries deflate while Bun's auto-store keeps
 * small incompressible ones (the Bun.Archive writer's rule — the retired
 * store-by-extension list is gone, so big media deflates too);
 * the keys-on run carries the secrets and says so in the manifest.
 *
 * BR-6b/A rework: the live database leaves every archive by its RESOLVED
 * path, whatever its file name — a DB renamed through `VIBE_TAVERN_DB_PATH`
 * inside the data dir is excluded by the walker (recorded in
 * skippedEntries) instead of being packed raw and unscrubbed; a live DB
 * outside the data dir changes nothing.
 */
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { unlinkSync } from "node:fs";
import { mkdir, mkdtemp, stat, writeFile, readFile, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { createStoreContainer, characters, chats, chatBranches, messages, providerProfiles, proxyProfiles, ttsProfiles, sttProfiles, imageGenProfiles, type StoreContainer } from "@vibe-tavern/db";
import { extractArchive, resolveEntryPath } from "../src/server/archive-extract.js";
import { SNAPSHOT_ARCHIVE_NAME, createVtBackup, isExcludedDataDirPath } from "../src/domain/backup/backup-service.js";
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

/** Every regular file under `root` as relative path → bytes — the
 *  decompressed archive contents, once the zip has been extracted. */
async function readExtractedFiles(root: string): Promise<Map<string, Uint8Array>> {
	const out = new Map<string, Uint8Array>();
	async function walk(relativeSegments: readonly string[]): Promise<void> {
		const dirents = await readdir(join(root, ...relativeSegments), { withFileTypes: true });
		for (const dirent of dirents) {
			const childSegments = [...relativeSegments, dirent.name];
			if (dirent.isDirectory()) {
				await walk(childSegments);
				continue;
			}
			if (dirent.isFile()) out.set(childSegments.join("/"), new Uint8Array(await readFile(join(root, ...childSegments))));
		}
	}
	await walk([]);
	return out;
}

/** Does the needle's byte sequence appear anywhere in the haystack? */
function bytesContain(haystack: Uint8Array, needle: Uint8Array): boolean {
	outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
		for (let j = 0; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) continue outer;
		}
		return true;
	}
	return false;
}

async function runBackup(options: {
	secretsIncluded: boolean;
	tracesIncluded: boolean;
	/** A different install to back up (the renamed/outside live-DB cases);
	 *  defaults to the main fixture install. */
	install?: { readonly dataDir: string; readonly dbPath: string };
}): Promise<BackupRun> {
	const install = options.install ?? { dataDir, dbPath };
	runCounter += 1;
	const created = await createVtBackup({
		dataDir: install.dataDir,
		dbPath: install.dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: options.secretsIncluded,
		tracesIncluded: options.tracesIncluded,
	});
	const bytes = await consumeStream(created.archive);
	const artifactRoot = dirname(install.dataDir);
	await mkdir(join(artifactRoot, "artifacts"), { recursive: true });
	const zipPath = join(artifactRoot, "artifacts", `run-${runCounter}.zip`);
	const extractDir = join(artifactRoot, "artifacts", `run-${runCounter}`);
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

	it("deflates compressible entries; Bun's auto-store keeps small incompressible ones", () => {
		// The Bun.Archive writer (the owner's 2026-12-31 decision, measured in
		// agent-work/bun-15/bench): every entry that shrinks rides deflate;
		// a file of up to 1 MiB that would NOT get smaller is stored. The
		// retired STORED_MEDIA_EXTENSIONS rule is gone — big media now deflates
		// (bench: +1.1% zip size for the 4.8x speedup), tiny noise stays
		// stored, tiny text that deflate cannot shrink stays stored too.
		const byName = new Map(runOff.entries.map((e) => [e.name, e]));
		// Compressible → deflate:
		expect(byName.get("vibe-tavern.db")?.method).toBe(8);
		expect(byName.get("characters/mira.json")?.method).toBe(8);
		expect(byName.get("characters/huge-lore.json")?.method).toBe(8);
		// Small incompressible → store (Bun's ≤1 MiB auto-store):
		expect(byName.get("assets/avatar.png")?.method).toBe(0);
		expect(byName.get("assets/voice-clip.mp3")?.method).toBe(0);
		expect(byName.get("characters/deep/note.txt")?.method).toBe(0);
		expect(byName.get("summaries/chat-1.jsonl")?.method).toBe(0);
		// BR-3b rework: the multi-chunk fixtures ride the same paths their real
		// counterparts take — and both exceed four 256 KB pack chunks in the
		// checksum pass. The >1 MiB noise file DEFLATES: Bun's auto-store
		// covers only files of up to 1 MiB, so the old stored-media rule's
		// big-media case rides the compressed path now.
		expect(byName.get("assets/random-media.png")?.method).toBe(8);
		expect(byName.get("characters/huge-lore.json")?.uncompressedSize ?? 0).toBeGreaterThanOrEqual(1_048_576);
		expect(byName.get("assets/random-media.png")?.uncompressedSize ?? 0).toBeGreaterThanOrEqual(1_048_576);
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

describe("the pack pump's entry share (OF-13)", () => {
	it("reports the pack's done/total per packed entry — the loop's own count", async () => {
		// The share is the entry loop's own count, never an estimate: one call
		// per packed entry on its completion, the total the packed list's
		// length (the manifest entry itself packs after the loop and is not
		// counted — the central directory carries it as the +1).
		const calls: [number, number][] = [];
		const created = await createVtBackup({
			dataDir,
			dbPath,
			vtVersion: VT_VERSION,
			secretsIncluded: false,
			tracesIncluded: false,
			onPackProgress: (done, total) => {
				calls.push([done, total]);
			},
		});
		const bytes = await consumeStream(created.archive);

		expect(calls.length).toBeGreaterThan(0);
		const total = calls[0]![1];
		expect(total).toBeGreaterThan(0);
		// Every call carries the same total; done counts up to it.
		expect(calls.every(([done, callTotal]) => callTotal === total)).toBe(true);
		expect(calls.map(([done]) => done)).toEqual(Array.from({ length: total }, (_, index) => index + 1));
		// The packed count is the central directory's minus the manifest.
		expect(readZipCentralDirectory(bytes)).toHaveLength(total + 1);
	});

	it("a throwing share observer changes neither the archive nor its outcome (OF-13)", async () => {
		let calls = 0;
		const created = await createVtBackup({
			dataDir,
			dbPath,
			vtVersion: VT_VERSION,
			secretsIncluded: false,
			tracesIncluded: false,
			onPackProgress: () => {
				calls += 1;
				throw new Error("the observer throws");
			},
		});
		// The pack goes on; the archive completes and stays a valid zip.
		const bytes = await consumeStream(created.archive);
		expect(calls).toBeGreaterThan(0);
		expect(readZipCentralDirectory(bytes).length).toBeGreaterThan(0);
	});
});

describe("temp cleanup on every exit path", () => {
	it("removes the temp files when a source file disappears mid-pack", async () => {
		// A file recorded by the walk but deleted before the pack reaches it —
		// the real "data dir mutated during a long backup" failure. The
		// Bun.Archive writer runs the walk and the checksum pass inside
		// createVtBackup, so the delete is interleaved at the pack share's
		// first report (a SYNC unlink — the file is gone before the pass
		// continues; "scripts/…" sorts after "assets/…", so the pass meets
		// the vanished path deterministically). The retired pump surfaced
		// this failure as a stream error; the new writer throws it from the
		// create call itself — before any archive byte streams.
		await mkdir(join(dataDir, "scripts"), { recursive: true });
		await writeFile(join(dataDir, "scripts", "doomed.json"), '{"gone":"soon"}', "utf-8");

		let deleted = false;
		let captured: unknown = null;
		try {
			await createVtBackup({
				dataDir,
				dbPath,
				vtVersion: VT_VERSION,
				secretsIncluded: false,
				tracesIncluded: false,
				onPackProgress: () => {
					if (!deleted) {
						deleted = true;
						unlinkSync(join(dataDir, "scripts", "doomed.json"));
					}
				},
			});
		} catch (err) {
			captured = err;
		}
		expect(captured).toBeInstanceOf(Error);
		expect((captured as Error).message).toContain("doomed.json");

		const leftovers = (await readdir(join(dataDir, "backups"))).filter((name) => name.startsWith(".tmp-"));
		expect(leftovers).toEqual([]);
	});

	it("removes the temp archive when the consumer cancels the stream early", async () => {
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

describe("the live database leaves the archive by its resolved path (BR-6b/A)", () => {
	const RENAMED_KEY = "sk-vt-renamed-db-KEY-do-not-lose";
	const OUTSIDE_KEY = "sk-vt-outside-db-KEY-do-not-lose";
	const DECOY_TEXT = "decoy at the default path — never the snapshot source";
	let renamedRun: BackupRun;
	let outsideRun: BackupRun;
	let outsideDbPath = "";
	let outsideDbHashBefore = "";

	beforeAll(async () => {
		// Install 1: the live DB renamed INSIDE the data dir — the documented
		// VIBE_TAVERN_DB_PATH seam. The open template-backed container keeps the
		// WAL-mode DB's real -wal/-shm sidecars on disk while the backup runs,
		// so the walker has all three live files to deal with.
		const renamedRoot = await mkdtemp(join(tmpdir(), "vt-backup-create-renamed-"));
		const renamedDataDir = join(renamedRoot, "data");
		const renamedDbPath = join(renamedDataDir, "custom.db");
		await mkdir(renamedDataDir, { recursive: true });
		const renamedStores = await createStoreContainer(renamedDbPath, renamedDataDir);
		await renamedStores.providers.create({
			name: "Renamed DB Provider",
			providerPreset: "openai-compatible",
			endpoint: "https://api.example.com/v1",
			apiKey: RENAMED_KEY,
		});
		await mkdir(join(renamedDataDir, "characters"), { recursive: true });
		await writeFile(join(renamedDataDir, "characters", "renamed-note.json"), '{"note":"renamed-db-fixture"}', "utf-8");
		for (const sidecar of [`${renamedDbPath}-wal`, `${renamedDbPath}-shm`]) {
			expect(await stat(sidecar).then(() => true, () => false)).toBe(true);
		}

		// Install 2: the live DB OUTSIDE the data dir, a plain-text decoy at the
		// default path inside it (never the snapshot source), and a custom-named
		// file that is NOT the live DB — ordinary content.
		const outsideRoot = await mkdtemp(join(tmpdir(), "vt-backup-create-outside-"));
		const outsideDataDir = join(outsideRoot, "data");
		outsideDbPath = join(outsideRoot, "store", "outside.db");
		await mkdir(outsideDataDir, { recursive: true });
		await mkdir(dirname(outsideDbPath), { recursive: true });
		const outsideStores = await createStoreContainer(outsideDbPath, outsideDataDir);
		await outsideStores.providers.create({
			name: "Outside DB Provider",
			providerPreset: "openai-compatible",
			endpoint: "https://api.example.com/v1",
			apiKey: OUTSIDE_KEY,
		});
		await writeFile(join(outsideDataDir, "vibe-tavern.db"), DECOY_TEXT, "utf-8");
		await mkdir(join(outsideDataDir, "characters"), { recursive: true });
		await writeFile(join(outsideDataDir, "characters", "keep.db"), "custom-named content — not the live database", "utf-8");
		outsideDbHashBefore = sha256Hex(new Uint8Array(await readFile(outsideDbPath)));

		renamedRun = await runBackup({ secretsIncluded: false, tracesIncluded: false, install: { dataDir: renamedDataDir, dbPath: renamedDbPath } });
		outsideRun = await runBackup({ secretsIncluded: false, tracesIncluded: false, install: { dataDir: outsideDataDir, dbPath: outsideDbPath } });
	});

	it("packs exactly one DB record — the snapshot under the canonical name, never the renamed files", () => {
		const names = entryNames(renamedRun);
		expect(names.has("custom.db")).toBe(false);
		expect(names.has("custom.db-wal")).toBe(false);
		expect(names.has("custom.db-shm")).toBe(false);
		expect(renamedRun.entries.filter((entry) => entry.name === SNAPSHOT_ARCHIVE_NAME)).toHaveLength(1);
		// The ordinary content of the renamed install rode along.
		expect(names.has("characters/renamed-note.json")).toBe(true);
	});

	it("records the renamed live DB and its sidecars in skippedEntries, never dropped silently", () => {
		const skippedPaths = renamedRun.manifest.skippedEntries.map((entry) => entry.path);
		for (const path of ["custom.db", "custom.db-wal", "custom.db-shm"]) {
			const recorded = renamedRun.manifest.skippedEntries.find((entry) => entry.path === path);
			expect(skippedPaths).toContain(path);
			expect(recorded?.reason.length).toBeGreaterThan(0);
		}
	});

	it("with the keys checkbox off, the renamed DB's key bytes appear in no decompressed entry", async () => {
		// The defect this unit repairs: the renamed DB was packed RAW and
		// unscrubbed — its key bytes rode inside the archive even with the keys
		// checkbox off, while the manifest said secretsIncluded: false. Search
		// every decompressed entry for the seeded key.
		const extracted = await readExtractedFiles(renamedRun.extractDir);
		expect(extracted.size).toBeGreaterThan(0);
		const keyBytes = new TextEncoder().encode(RENAMED_KEY);
		const carriers: string[] = [];
		for (const [path, bytes] of extracted) {
			if (bytesContain(bytes, keyBytes)) carriers.push(path);
		}
		expect(carriers).toEqual([]);
		// Row-level truth: the packed snapshot has the key scrubbed.
		const snapshot = new Database(join(renamedRun.extractDir, SNAPSHOT_ARCHIVE_NAME));
		try {
			const keys = snapshot.query("SELECT api_key FROM provider_profiles").all() as { api_key: string | null }[];
			expect(keys).toHaveLength(1);
			expect(keys[0]?.api_key).toBeNull();
		} finally {
			snapshot.close();
		}
	});

	it("a live DB outside the data dir changes nothing", async () => {
		const names = entryNames(outsideRun);
		// The snapshot came from the outside DB through the resolved path, never
		// from the decoy at the default path.
		expect(names.has(SNAPSHOT_ARCHIVE_NAME)).toBe(true);
		const snapshot = new Database(join(outsideRun.extractDir, SNAPSHOT_ARCHIVE_NAME));
		try {
			// The source proof is the seeded provider NAME (it survives the
			// keys-off scrub; the key itself is nulled in every snapshot): a
			// snapshot taken from the decoy could carry neither.
			const providers = snapshot.query("SELECT name, api_key FROM provider_profiles").all() as { name: string; api_key: string | null }[];
			expect(providers).toHaveLength(1);
			expect(providers[0]?.name).toBe("Outside DB Provider");
			expect(providers[0]?.api_key).toBeNull();
		} finally {
			snapshot.close();
		}
		const extracted = await readExtractedFiles(outsideRun.extractDir);
		const decoyCarriers = [...extracted.entries()].filter(([, bytes]) => bytesContain(bytes, new TextEncoder().encode(DECOY_TEXT))).map(([path]) => path);
		expect(decoyCarriers).toEqual([]);
		// A custom-named file that is NOT the live DB stays ordinary content.
		expect(names.has("characters/keep.db")).toBe(true);
		// The outside live DB itself is untouched by the backup.
		expect(sha256Hex(new Uint8Array(await readFile(outsideDbPath)))).toBe(outsideDbHashBefore);
	});
});

// ─── Wave 9 RV-1: the exported BYTES carry no scrubbed secret ────────────────
//
// The closing review reproduced (plan log 2026-12-12, area A): with the keys
// checkbox OFF and traces ON, the real archive declared `secretsIncluded:
// false` while its SQLite bytes still held the fake keys — nulling a column
// (an UPDATE) leaves the old cell bytes in the page's free space, and the
// service rebuilt the file only when traces were dropped. The review also
// found the leak needs MANY rows to reproduce: a single profile did not.
//
// Proof shape, per the plan's wording: 24 synthetic profiles in EVERY secret
// table of SECRET_COLUMNS, each row AND column a distinct sentinel so a byte
// hit names its source; both trace settings under keys-off; a keys-on control
// proving the scan sees real secrets; and an unchanged source — the live DB
// byte-identical and still holding every sentinel after the exports.
describe("export bytes carry no scrubbed secret (Wave 9 RV-1)", () => {
	const SENTINEL_ROWS = 24;

	interface SecretSentinels {
		readonly table: string;
		readonly column: string;
		readonly sentinels: readonly string[];
	}

	/**
	 * A distinct sentinel per (table, row): the table names the source, a
	 * deterministic LCG tag separates the rows (no Math.random — hygiene).
	 */
	function sentinelFor(short: string, index: number): string {
		const tag = (Math.imul(index + 1, 2654435761) ^ Math.imul(short.length, 40503)) >>> 0;
		const prefix = short === "proxy" ? "pw" : "sk";
		return `${prefix}-vt-rv1-${short}-${String(index).padStart(2, "0")}-${tag.toString(16).padStart(8, "0")}`;
	}

	const sentinelTables: readonly SecretSentinels[] = [
		{ table: "provider_profiles", column: "api_key", short: "provider" },
		{ table: "tts_profiles", column: "api_key", short: "tts" },
		{ table: "stt_profiles", column: "api_key", short: "stt" },
		{ table: "image_gen_profiles", column: "api_key", short: "imagegen" },
		{ table: "proxy_profiles", column: "password", short: "proxy" },
	].map((entry) => ({
		...entry,
		sentinels: Array.from({ length: SENTINEL_ROWS }, (_, i) => sentinelFor(entry.short, i)),
	}));
	const allSentinels: readonly string[] = sentinelTables.flatMap((entry) => [...entry.sentinels]);

	/**
	 * The byte encodings a secret could travel in, as latin1-searchable
	 * needles over the file's raw bytes (latin1 decoding is byte-preserving,
	 * so a needle found in the decoded text is an exact byte match). The
	 * sentinels are pure ASCII: UTF-8 is the plain sentinel, and UTF-16 is
	 * each byte paired with a zero byte (LE trailing, BE leading). A hit in
	 * ANY one encoding counts — the scan must not be sensitive to UTF-8 only
	 * (audit RV-1), even though this product's SQLite TEXT is always UTF-8.
	 */
	function sentinelNeedles(sentinel: string): readonly string[] {
		const zeroSpread = sentinel.split("").join("\x00");
		return [sentinel, `${zeroSpread}\x00`, `\x00${zeroSpread}`];
	}

	/** Every decompressed entry whose bytes carry one of the sentinels in any
	 *  supported encoding, named as "entry ← sentinel" so a hit points at its
	 *  exact source row. */
	async function sentinelHits(extractDir: string, sentinels: readonly string[]): Promise<string[]> {
		const files = await readExtractedFiles(extractDir);
		const hits: string[] = [];
		for (const [path, bytes] of files) {
			const text = Buffer.from(bytes).toString("latin1");
			for (const sentinel of sentinels) {
				if (sentinelNeedles(sentinel).some((needle) => text.includes(needle))) hits.push(`${path} ← ${sentinel}`);
			}
		}
		return hits;
	}

	let runKeysOffTracesOn: BackupRun;
	let runKeysOffTracesOff: BackupRun;
	let runKeysOn: BackupRun;
	let liveDbHashBefore = "";

	beforeAll(async () => {
		// 24 synthetic profiles per secret table — raw drizzle inserts (the
		// file's chat-seed idiom): the subject is the snapshot bytes, not the
		// store contracts. These rows ride AFTER the earlier describes' runs
		// (declaration order), so their single-seed assertions stay exact.
		const now = new Date().toISOString();
		for (let i = 0; i < SENTINEL_ROWS; i++) {
			stores.db.insert(providerProfiles).values({
				id: `rv1-provider-${i}`,
				name: `RV1 Provider ${i}`,
				providerPreset: "openai-compatible",
				endpoint: `https://rv1-provider-${i}.example.com/v1`,
				apiKey: sentinelTables[0]?.sentinels[i],
				createdAt: now,
				updatedAt: now,
			}).run();
			stores.db.insert(ttsProfiles).values({
				id: `rv1-tts-${i}`,
				name: `RV1 TTS ${i}`,
				backend: "openai-compatible",
				apiKey: sentinelTables[1]?.sentinels[i],
				createdAt: now,
				updatedAt: now,
			}).run();
			stores.db.insert(sttProfiles).values({
				id: `rv1-stt-${i}`,
				name: `RV1 STT ${i}`,
				backend: "openai-compat",
				apiKey: sentinelTables[2]?.sentinels[i],
				createdAt: now,
				updatedAt: now,
			}).run();
			stores.db.insert(imageGenProfiles).values({
				id: `rv1-imagegen-${i}`,
				name: `RV1 ImageGen ${i}`,
				backend: "openai-images-custom",
				endpoint: `https://rv1-image-${i}.example.com/v1`,
				apiKey: sentinelTables[3]?.sentinels[i],
				createdAt: now,
				updatedAt: now,
			}).run();
			stores.db.insert(proxyProfiles).values({
				id: `rv1-proxy-${i}`,
				name: `RV1 Proxy ${i}`,
				url: `https://rv1-proxy-${i}.example.com:8080`,
				username: `rv1-user-${i}`,
				password: sentinelTables[4]?.sentinels[i],
				createdAt: now,
				updatedAt: now,
			}).run();
		}

		// Unchanged source: the live DB's bytes before any of the three exports.
		liveDbHashBefore = sha256Hex(new Uint8Array(await readFile(dbPath)));

		// The leak case first (keys off, traces on — the review's reproduction),
		// then the both-off control that never leaked, then the keys-on control.
		runKeysOffTracesOn = await runBackup({ secretsIncluded: false, tracesIncluded: true });
		runKeysOffTracesOff = await runBackup({ secretsIncluded: false, tracesIncluded: false });
		runKeysOn = await runBackup({ secretsIncluded: true, tracesIncluded: true });
	});

	it("seeds a distinct sentinel into every secret row of the live source", () => {
		// Fixture sanity: 120 sentinels, all distinct — a hit can only come
		// from its own row.
		expect(allSentinels).toHaveLength(SENTINEL_ROWS * sentinelTables.length);
		expect(new Set(allSentinels).size).toBe(allSentinels.length);
	});

	it("the live source still holds every sentinel after the exports, read back per column", () => {
		const sqlite = new Database(dbPath);
		try {
			for (const entry of sentinelTables) {
				const expected = new Set(entry.sentinels);
				const values = sqlite
					.query(`SELECT "${entry.column}" AS value FROM "${entry.table}"`)
					.all() as { value: string | null }[];
				const found = values
					.map((row) => row.value)
					.filter((value): value is string => value !== null && expected.has(value));
				// All 24 per table, none lost, none duplicated.
				expect([...found].sort()).toEqual([...entry.sentinels].sort());
			}
		} finally {
			sqlite.close();
		}
	});

	it("keys on: the scan sees every sentinel in the packed snapshot bytes (presence control)", async () => {
		expect(runKeysOn.manifest.secretsIncluded).toBe(true);
		// Same scan the no-leak assertions use — every sentinel found, and all
		// of them in the packed snapshot entry (the product's TEXT encoding is
		// UTF-8, the plain needle), proving the encoding-complete scan is not
		// vacuously blind.
		const hits = await sentinelHits(runKeysOn.extractDir, allSentinels);
		const foundSentinels = hits.map((hit) => hit.split(" ← ")[1]);
		expect([...foundSentinels].sort()).toEqual([...allSentinels].sort());
		const dbHits = hits.filter((hit) => hit.startsWith(`${SNAPSHOT_ARCHIVE_NAME} ←`));
		expect(dbHits).toHaveLength(allSentinels.length);
	});

	it("keys off, traces on: no sentinel bytes in any decompressed entry — the review's leak", async () => {
		expect(runKeysOffTracesOn.manifest.secretsIncluded).toBe(false);
		expect(runKeysOffTracesOn.manifest.tracesIncluded).toBe(true);
		const hits = await sentinelHits(runKeysOffTracesOn.extractDir, allSentinels);
		expect(hits).toEqual([]);
	});

	it("keys off, traces on: the scrubbed snapshot's secret columns still read NULL — SQL and bytes agree", () => {
		const snapshot = new Database(join(runKeysOffTracesOn.extractDir, SNAPSHOT_ARCHIVE_NAME));
		try {
			for (const entry of sentinelTables) {
				const values = snapshot
					.query(`SELECT "${entry.column}" AS value FROM "${entry.table}"`)
					.all() as { value: string | null }[];
				const nonNull = values.filter((row) => row.value !== null);
				expect(nonNull).toEqual([]);
			}
		} finally {
			snapshot.close();
		}
	});

	it("keys off, traces off: no sentinel bytes in any decompressed entry (the never-leaked control)", async () => {
		expect(runKeysOffTracesOff.manifest.secretsIncluded).toBe(false);
		expect(runKeysOffTracesOff.manifest.tracesIncluded).toBe(false);
		const hits = await sentinelHits(runKeysOffTracesOff.extractDir, allSentinels);
		expect(hits).toEqual([]);
	});

	it("the live database is byte-identical after all three exports", async () => {
		expect(sha256Hex(new Uint8Array(await readFile(dbPath)))).toBe(liveDbHashBefore);
	});
});
