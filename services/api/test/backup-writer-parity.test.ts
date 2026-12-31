/**
 * Backup-archive writer parity (the Bun.Archive writer unit, owner decision
 * of 2026-12-31): the writer changed — the reader contract must not.
 *
 * `createVtBackup` packs through Bun.Archive now (measured in
 * agent-work/bun-15/bench: 11.7 s / 243 MiB peak over a 2.97 GB library,
 * against the retired fflate pump's 56.1 s / 158 MiB; the repo's validator
 * accepts the Bun zip at full scale). This file pins the cross-writer
 * contract over ONE fixture install:
 *   (a) an archive the RETIRED writer produced still validates and stages a
 *       replace restore — every `.vtbackup` written before the switch opens
 *       exactly as it always did. The retired `BackupArchivePump` lives on
 *       here only as the test replica that reproduces its bytes (fflate
 *       streaming Zip, the retired store-by-extension rule, 256 KiB chunked
 *       pushes, manifest last);
 *   (b) the NEW writer's archive validates, stages the same restore, and
 *       carries the SAME entries (same file set, same bytes, same manifest
 *       facts, manifest last) over the same fixture tree;
 *   (c) the reader edges hold for hostile/odd shapes: a symlink entry is
 *       refused the way the validator refuses it today, and a directory
 *       entry does not throw.
 *
 * The archives feed through the REAL pipeline: validateStagedBackup over the
 * real staging layout, stageReplaceRestore with the real restore-point write
 * (which itself runs the new writer and validates its output), and the
 * repo's own central-directory reader (`listZipEntryNames`) for the order
 * pin. The eight+ test files that build archives with fflate directly stay
 * as they are — they are the standing cross-check that the reader side
 * never depended on the writer's zip dialect.
 *
 * mkdtemp `vt-writer-parity-` roots; no manual rm — the store-cleanup
 * preload and the test:file wrapper's private TEMP root own teardown.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, open, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { Zip, ZipDeflate, ZipPassThrough, zipSync } from "fflate";
import { createStoreContainer, characters, chats, chatBranches, messages, type StoreContainer } from "@vibe-tavern/db";
import { SNAPSHOT_ARCHIVE_NAME, buildPackedList, createVtBackup, freeTempSnapshotPath, scrubSnapshotCopy, walkDataDir } from "../src/domain/backup/backup-service.js";
import { BACKUP_FORMAT_VERSION, type BackupManifest } from "../src/domain/backup/backup-manifest.js";
import type { RunningMigrationJournal, ValidatedBackup } from "../src/domain/backup/backup-validator.js";
import { validateStagedBackup, walkFiles } from "../src/domain/backup/backup-validator.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot, stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { pendingRestoreMarkerPath, stageReplaceRestore, type StagedReplaceRestore } from "../src/domain/backup/restore-service.js";
import { extractArchive, listZipEntryNames } from "../src/server/archive-extract.js";
import { DomainError } from "../src/shared/errors.js";
import { vacuumIntoWithRetry } from "../src/domain/update/update-db-snapshot.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { __resetRestoreProgressForTests } from "../src/domain/backup/restore-progress.js";

const VT_VERSION = "1.5.2-test";
const API_KEY = "sk-vt-writer-parity-KEY-do-not-lose";
const FIXED_NOW = new Date("2026-12-31T12:00:00.000Z");
/** SU-12/A3: the real-filesystem staging cases measure seconds (see
 *  restore-stage.test.ts) — the same explicit generous timeout. */
const SLOW_TEST_TIMEOUT_MS = 30_000;

function sha(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function encode(value: string): Uint8Array {
	return new TextEncoder().encode(value);
}

/** Drain a ReadableStream to completion, concatenating every chunk (the
 *  backup-create.test.ts helper's shape). */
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

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** Run a validation expected to refuse; return the stable reason code (the
 *  backup-validator.test.ts helper's shape). */
async function refuseReason(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
	} catch (error) {
		if (error instanceof DomainError) {
			return String(error.details?.reason);
		}
		throw error;
	}
	throw new Error("Expected the validation to refuse the archive, but it succeeded.");
}

// ─── The fixture install ─────────────────────────────────────────────────────

interface ParityFixture {
	readonly dataRoot: string;
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
	readonly stores: StoreContainer;
	readonly readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;
}

/** One install under test: a template-backed FILE DB (provider key + chat
 *  scaffold in FK order), included data files across several folders, one
 *  entry of every exclusion class, the user's own root manifest.json (the
 *  reserved name), and a symbolic link where the platform lets the test
 *  create one (recorded as skipped by both writers). */
async function makeFixture(): Promise<ParityFixture> {
	const dataRoot = await mkdtemp(join(tmpdir(), "vt-writer-parity-"));
	const dataDir = join(dataRoot, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	const stores = await createStoreContainer(dbPath, dataDir);

	await stores.providers.create({
		name: "Writer Parity Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: API_KEY,
	});

	const now = new Date().toISOString();
	stores.db.insert(characters).values({
		id: "char-writer-parity",
		name: "WriterParityChar",
		description: "",
		alternateGreetingsJson: "[]",
		extensionsJson: "{}",
		tagsJson: "[]",
		status: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chats).values({
		id: "chat-writer-parity",
		characterId: "char-writer-parity",
		personaId: null,
		activeBranchId: "branch-writer-parity",
		promptPresetId: null,
		title: "writer parity seed chat",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chatBranches).values({
		id: "branch-writer-parity",
		chatId: "chat-writer-parity",
		parentBranchId: null,
		label: "branch-writer-parity",
		createdAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: "msg-writer-parity-1",
		chatId: "chat-writer-parity",
		branchId: "branch-writer-parity",
		role: "assistant",
		authorType: "character",
		position: 0,
		content: "writer parity seed greeting",
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();

	await mkdir(join(dataDir, "characters", "deep"), { recursive: true });
	await writeFile(join(dataDir, "characters", "mira.json"), JSON.stringify({ name: "Mira", note: "writer-parity-seed" }), "utf-8");
	await writeFile(join(dataDir, "characters", "deep", "note.txt"), "writer-parity nested text", "utf-8");
	await mkdir(join(dataDir, "assets"), { recursive: true });
	await writeFile(join(dataDir, "assets", "avatar.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]));
	await mkdir(join(dataDir, "summaries"), { recursive: true });
	await writeFile(join(dataDir, "summaries", "chat-1.jsonl"), '{"turn":1}\n{"turn":2}\n', "utf-8");
	// One entry of every exclusion class — neither writer may pack any.
	await writeFile(join(dataDir, "characters", ".tmp-write-123"), "temp file mid-write", "utf-8");
	await mkdir(join(dataDir, "logs"), { recursive: true });
	await writeFile(join(dataDir, "logs", "send-debug.log"), "install-local log", "utf-8");
	await mkdir(join(dataDir, "local-provider-auth"), { recursive: true });
	await writeFile(join(dataDir, "local-provider-auth", "vault.json"), "install-local SIWC vault", "utf-8");
	await writeFile(join(dataDir, "mobile-access.json"), '{"token":"install-local"}', "utf-8");
	await mkdir(join(dataDir, "backups"), { recursive: true });
	await writeFile(join(dataDir, "backups", "pre-existing.txt"), "never re-enters a backup", "utf-8");
	// The reserved root name as a user file — skipped and recorded.
	await writeFile(join(dataDir, "manifest.json"), '{"user":"not the backup manifest"}', "utf-8");
	// Symbolic link — recorded as skipped; Windows may refuse to create one.
	try {
		await symlink(join(dataDir, "characters", "mira.json"), join(dataDir, "characters", "alias.json"), "file");
	} catch {
		// Platform refused the fixture; the skipped-entry assertions guard on it.
	}

	const readRunningMigrationJournal = async (): Promise<RunningMigrationJournal> => {
		const rows = stores.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
		const last = rows.at(-1);
		return {
			lastCreatedAt: last === undefined ? null : Number(last.created_at),
			appliedMigrationCount: rows.length,
		};
	};

	return {
		dataRoot,
		dataDir,
		dbPath,
		backupsDir: join(dataDir, "backups"),
		stagingRoot: backupStagingRoot(dataDir),
		stores,
		readRunningMigrationJournal,
	};
}

// ─── The retired writer's replica ────────────────────────────────────────────

/**
 * The retired `BackupArchivePump`'s exact packing, rebuilt with fflate for
 * THIS file only: streaming Zip callback, per-entry ZipPassThrough (stored —
 * the retired extension rule below) or ZipDeflate level 6, 256 KiB chunked
 * pushes, SHA-256 per entry, `manifest.json` packed LAST. This is what the
 * archives written before 2026-12-31 look like, and what leg (a) feeds the
 * reader with. (Test-local by design: production packs through Bun.Archive.)
 */
const RETIRED_STORED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
	// images
	"png", "jpg", "jpeg", "gif", "webp", "avif", "bmp",
	// audio
	"mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus",
	// video
	"mp4", "webm", "mov",
]);

function retiredStoredByExtension(relativePath: string): boolean {
	const base = relativePath.slice(relativePath.lastIndexOf("/") + 1);
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return false;
	return RETIRED_STORED_MEDIA_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

const RETIRED_PACK_CHUNK_BYTES = 256 * 1024;

async function packWithRetiredFflatePump(args: {
	readonly packed: readonly { readonly path: string; readonly absolutePath: string }[];
	readonly skippedEntries: readonly { readonly path: string; readonly reason: string }[];
	readonly meta: {
		readonly kind: BackupManifest["kind"];
		readonly vtVersion: string;
		readonly createdAt: string;
		readonly sourcePlatform: string;
		readonly secretsIncluded: boolean;
		readonly tracesIncluded: boolean;
		readonly lastMigrationCreatedAt: number | null;
		readonly appliedMigrationCount: number;
	};
}): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const zip = new Zip((err, data) => {
		if (err !== null) throw err;
		if (data.length > 0) {
			// One fresh copy per emitted chunk — never reused memory.
			const copy = new Uint8Array(data);
			chunks.push(copy);
			total += copy.byteLength;
		}
	});
	const completed: { path: string; size: number; sha256: string }[] = [];
	for (const entry of args.packed) {
		const entryStream = retiredStoredByExtension(entry.path) ? new ZipPassThrough(entry.path) : new ZipDeflate(entry.path, { level: 6 });
		zip.add(entryStream);
		const handle = await open(entry.absolutePath, "r");
		const hasher = new Bun.CryptoHasher("sha256");
		let written = 0;
		try {
			for (;;) {
				const buffer = new Uint8Array(RETIRED_PACK_CHUNK_BYTES);
				const read = await handle.read(buffer, 0, buffer.byteLength, null);
				if (read.bytesRead === 0) break;
				const chunk = buffer.subarray(0, read.bytesRead);
				hasher.update(chunk);
				written += read.bytesRead;
				entryStream.push(chunk, false);
			}
		} finally {
			await handle.close();
		}
		entryStream.push(new Uint8Array(0), true);
		completed.push({ path: entry.path, size: written, sha256: hasher.digest("hex") });
	}
	const manifest: BackupManifest = {
		formatVersion: BACKUP_FORMAT_VERSION,
		kind: args.meta.kind,
		vtVersion: args.meta.vtVersion,
		lastMigrationCreatedAt: args.meta.lastMigrationCreatedAt,
		appliedMigrationCount: args.meta.appliedMigrationCount,
		createdAt: args.meta.createdAt,
		sourcePlatform: args.meta.sourcePlatform,
		secretsIncluded: args.meta.secretsIncluded,
		tracesIncluded: args.meta.tracesIncluded,
		entries: completed,
		skippedEntries: [...args.skippedEntries],
	};
	const manifestStream = new ZipDeflate("manifest.json", { level: 6 });
	zip.add(manifestStream);
	manifestStream.push(encode(`${JSON.stringify(manifest, null, 2)}\n`), true);
	zip.end();
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

/** Build the retired writer's archive over the fixture install through the
 *  REAL pre-phase exports (snapshot reservation, snapshot, scrub, walk,
 *  packed list) — the same pieces createVtBackup runs. */
async function buildOldWriterArchive(fixture: ParityFixture): Promise<Uint8Array> {
	const tempSnapshotPath = await freeTempSnapshotPath(fixture.backupsDir, FIXED_NOW);
	try {
		await vacuumIntoWithRetry(fixture.dbPath, tempSnapshotPath);
		const migration = await scrubSnapshotCopy(tempSnapshotPath, true, true);
		const walked = await walkDataDir(fixture.dataDir, fixture.dbPath);
		const packed = buildPackedList(fixture.dataDir, walked.files, tempSnapshotPath);
		return await packWithRetiredFflatePump({
			packed,
			skippedEntries: walked.skippedEntries,
			meta: {
				kind: "full",
				vtVersion: VT_VERSION,
				createdAt: FIXED_NOW.toISOString(),
				sourcePlatform: process.platform,
				secretsIncluded: true,
				tracesIncluded: true,
				lastMigrationCreatedAt: migration.lastMigrationCreatedAt,
				appliedMigrationCount: migration.appliedMigrationCount,
			},
		});
	} finally {
		// The retired pump removed the snapshot on its exit paths; this is the
		// belt for a failure anywhere above.
		await rm(tempSnapshotPath, { force: true });
	}
}

// ─── Shared pipeline helpers ─────────────────────────────────────────────────

/** Stage archive bytes in the exact production layout BR-4's staging module
 *  produces, written by the landed domain writer where a stream is at hand. */
async function stageArchiveBytes(fixture: ParityFixture, bytes: Uint8Array): Promise<string> {
	const uploadId = randomUUID();
	await mkdir(join(fixture.stagingRoot, uploadId), { recursive: true });
	await writeFile(stagedUploadArchivePath(fixture.dataDir, uploadId), bytes);
	return uploadId;
}

function validateFixtureArchive(fixture: ParityFixture, uploadId: string): Promise<ValidatedBackup> {
	return validateStagedBackup({
		archivePath: stagedUploadArchivePath(fixture.dataDir, uploadId),
		stagingRoot: fixture.stagingRoot,
		dataDir: fixture.dataDir,
		readRunningMigrationJournal: fixture.readRunningMigrationJournal,
	});
}

function stageReplaceFixture(fixture: ParityFixture, uploadId: string): Promise<StagedReplaceRestore> {
	return stageReplaceRestore({
		uploadId,
		dataDir: fixture.dataDir,
		dbPath: fixture.dbPath,
		mode: "replace",
		vtVersion: VT_VERSION,
		readRunningMigrationJournal: fixture.readRunningMigrationJournal,
		log: () => {},
	});
}

/** Every regular file under `root` → SHA-256 (the validator's own exported
 *  walk supplies the paths). */
async function hashExtractedTree(root: string): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	for (const relativePath of await walkFiles(root)) {
		const bytes = new Uint8Array(await readFile(join(root, ...relativePath.split("/"))));
		out.set(relativePath, sha(bytes));
	}
	return out;
}

// ─── The fixture's two archives ──────────────────────────────────────────────

let fixture: ParityFixture;
let oldWriterBytes: Uint8Array;
let newWriterBytes: Uint8Array;

beforeAll(async () => {
	fixture = await makeFixture();
	// Quiescent install: both writers snapshot the same state, so the parity
	// legs below can compare their manifests fact by fact.
	oldWriterBytes = await buildOldWriterArchive(fixture);
	const created = await createVtBackup({
		dataDir: fixture.dataDir,
		dbPath: fixture.dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: true,
		tracesIncluded: true,
		now: () => FIXED_NOW,
	});
	newWriterBytes = await consumeStream(created.archive);
});

// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace, so every staging test starts from idle and
// the file ends clean — the same discipline restore-stage.test.ts runs.
beforeEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
	__resetRestoreProgressForTests();
});

// ─── (a) The old writer's archive still validates and restores ───────────────

describe("the retired writer's archive (fflate-built)", () => {
	let oldUploadId: string;

	beforeAll(async () => {
		oldUploadId = await stageArchiveBytes(fixture, oldWriterBytes);
	});

	it("validates through the real validator over the real staging layout", async () => {
		const validated = await validateFixtureArchive(fixture, oldUploadId);
		expect(validated.manifest).not.toBeNull();
		expect(validated.preview.vtVersion).toBe(VT_VERSION);
		expect(validated.preview.secretsIncluded).toBe(true);
		expect(validated.preview.tracesIncluded).toBe(true);
		expect(validated.preview.entityCounts.provider_profiles).toBe(1);
		expect(validated.preview.entityCounts.characters).toBe(1);
		expect(validated.preview.entityCounts.chats).toBe(1);
		// Every manifest entry's size and SHA-256 verified against the
		// extraction — the validator checked them all (it refuses otherwise).
		expect(validated.manifest?.entries.length).toBeGreaterThan(0);
	});

	it("still stages a replace restore — the old bytes' restore contract is unchanged", async () => {
		const uploadId = await stageArchiveBytes(fixture, oldWriterBytes);
		try {
			const staged = await stageReplaceFixture(fixture, uploadId);
			expect(staged.restartRequired).toBe(true);
			expect(staged.restorePointName).toMatch(/^pre-restore-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.vtbackup$/);
			// The staging's own restore point (written by the NEW writer and
			// validated by the flow) exists beside the marker.
			expect(await exists(join(fixture.backupsDir, staged.restorePointName))).toBe(true);
			expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(true);
		} finally {
			// The staged marker must not leak into the next test: the staging
			// left the hold `staged` and the marker on disk — remove the
			// marker (the hold is reset in afterEach).
			await rm(pendingRestoreMarkerPath(fixture.dataDir), { force: true });
		}
	}, SLOW_TEST_TIMEOUT_MS);

	it("was written before the switch — its own manifest says so fact by fact", async () => {
		// The replica's manifest: same meta the new writer must produce.
		const uploadId = oldUploadId;
		const validated = await validateFixtureArchive(fixture, uploadId);
		expect(validated.manifest?.formatVersion).toBe(BACKUP_FORMAT_VERSION);
		expect(validated.manifest?.kind).toBe("full");
		expect(validated.manifest?.createdAt).toBe(FIXED_NOW.toISOString());
		expect(validated.manifest?.appliedMigrationCount).toBeGreaterThan(0);
		// The skipped entries carried the walker's record: the reserved root
		// name at least (the symlink rides where the platform allowed it).
		const skippedPaths = validated.manifest?.skippedEntries.map((entry) => entry.path) ?? [];
		expect(skippedPaths).toContain("manifest.json");
	});
});

// ─── (b) The new writer's archive: validates, restores, parity ───────────────

describe("the Bun.Archive writer's archive", () => {
	it("validates through the real validator, with the same preview facts as the old archive", async () => {
		const newUploadId = await stageArchiveBytes(fixture, newWriterBytes);
		const newValidated = await validateFixtureArchive(fixture, newUploadId);
		const oldUploadId = await stageArchiveBytes(fixture, oldWriterBytes);
		const oldValidated = await validateFixtureArchive(fixture, oldUploadId);

		expect(newValidated.manifest).not.toBeNull();
		expect(newValidated.preview.vtVersion).toBe(oldValidated.preview.vtVersion);
		expect(newValidated.preview.createdAt).toBe(oldValidated.preview.createdAt);
		expect(newValidated.preview.secretsIncluded).toBe(oldValidated.preview.secretsIncluded);
		expect(newValidated.preview.tracesIncluded).toBe(oldValidated.preview.tracesIncluded);
		expect(newValidated.preview.entityCounts).toEqual(oldValidated.preview.entityCounts);
		// The manifests agree on every fact the manifest carries: meta,
		// skipped entries, and the entry list's path set.
		expect(newValidated.manifest?.formatVersion).toBe(oldValidated.manifest?.formatVersion);
		expect(newValidated.manifest?.kind).toBe(oldValidated.manifest?.kind);
		expect(newValidated.manifest?.sourcePlatform).toBe(oldValidated.manifest?.sourcePlatform);
		expect(newValidated.manifest?.lastMigrationCreatedAt).toBe(oldValidated.manifest?.lastMigrationCreatedAt);
		expect(newValidated.manifest?.appliedMigrationCount).toBe(oldValidated.manifest?.appliedMigrationCount);
		expect(newValidated.manifest?.skippedEntries).toEqual(oldValidated.manifest?.skippedEntries);
		const newPaths = newValidated.manifest?.entries.map((entry) => entry.path).sort() ?? [];
		const oldPaths = oldValidated.manifest?.entries.map((entry) => entry.path).sort() ?? [];
		expect(newPaths).toEqual(oldPaths);
		// Same entries, same bytes: every NON-snapshot entry's size and SHA-256
		// are identical across the two writers (the snapshots come from two
		// independent VACUUM INTO runs — each side's consistency is the
		// validator's own check, not a cross-archive byte pin).
		const newByPath = new Map(newValidated.manifest?.entries.map((entry) => [entry.path, entry]) ?? []);
		for (const oldEntry of oldValidated.manifest?.entries ?? []) {
			if (oldEntry.path === SNAPSHOT_ARCHIVE_NAME) {
				const newEntry = newByPath.get(oldEntry.path);
				expect(newEntry?.size ?? 0).toBeGreaterThan(0);
				expect(newEntry?.sha256).toMatch(/^[0-9a-f]{64}$/);
				continue;
			}
			expect(newByPath.get(oldEntry.path)).toEqual(oldEntry);
		}
	});

	it("stages the same replace restore the old archive stages", async () => {
		const uploadId = await stageArchiveBytes(fixture, newWriterBytes);
		try {
			const staged = await stageReplaceFixture(fixture, uploadId);
			expect(staged.restartRequired).toBe(true);
			expect(staged.restorePointName).toMatch(/^pre-restore-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.vtbackup$/);
			expect(await exists(join(fixture.backupsDir, staged.restorePointName))).toBe(true);
			expect(await exists(pendingRestoreMarkerPath(fixture.dataDir))).toBe(true);
		} finally {
			await rm(pendingRestoreMarkerPath(fixture.dataDir), { force: true });
		}
	}, SLOW_TEST_TIMEOUT_MS);

	it("carries the same extraction as the old archive — same files, same bytes, manifest last", async () => {
		// Both archives extract, entry for entry: identical file sets,
		// identical bytes for every non-snapshot entry.
		const oldDir = join(fixture.dataRoot, "parity-old");
		const newDir = join(fixture.dataRoot, "parity-new");
		await mkdir(oldDir, { recursive: true });
		await mkdir(newDir, { recursive: true });
		const oldZip = join(fixture.dataRoot, "parity-old.zip");
		const newZip = join(fixture.dataRoot, "parity-new.zip");
		await writeFile(oldZip, oldWriterBytes);
		await writeFile(newZip, newWriterBytes);
		await extractArchive(oldZip, oldDir);
		await extractArchive(newZip, newDir);

		const oldTree = await hashExtractedTree(oldDir);
		const newTree = await hashExtractedTree(newDir);
		expect([...newTree.keys()].sort()).toEqual([...oldTree.keys()].sort());
		for (const [relativePath, oldHash] of oldTree) {
			if (relativePath === SNAPSHOT_ARCHIVE_NAME) continue;
			expect(newTree.get(relativePath)).toBe(oldHash);
		}
		// Both snapshots are the same database logically (independent VACUUM
		// INTO runs need not be byte-identical).
		const oldDb = new Database(join(oldDir, SNAPSHOT_ARCHIVE_NAME), { readonly: true });
		const newDb = new Database(join(newDir, SNAPSHOT_ARCHIVE_NAME), { readonly: true });
		try {
			const countOf = (db: Database, table: string): number =>
				(db.query(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number }).count;
			for (const table of ["characters", "chats", "provider_profiles"]) {
				expect(countOf(newDb, table)).toBe(countOf(oldDb, table));
			}
		} finally {
			oldDb.close();
			newDb.close();
		}

		// The central-directory listing order: identical names, manifest.json
		// LAST in both (the repo's own reader — no second zip reader here).
		const oldNames = await listZipEntryNames(oldZip);
		const newNames = await listZipEntryNames(newZip);
		expect(newNames).not.toBeNull();
		expect(oldNames).not.toBeNull();
		expect(newNames?.at(-1)).toBe("manifest.json");
		expect(oldNames?.at(-1)).toBe("manifest.json");
		expect(newNames?.slice(0, -1)).toEqual(oldNames?.slice(0, -1));
		// No backslash names, no directory entries, no duplicates in either.
		for (const names of [oldNames, newNames]) {
			for (const name of names ?? []) {
				expect(name.includes("\\")).toBe(false);
				expect(name.endsWith("/")).toBe(false);
			}
			expect(new Set(names).size).toBe(names?.length ?? 0);
		}
	});
});

// ─── (c) The reader edges: symlink refused, directory entry harmless ─────────

describe("the reader's edges over either writer's dialect", () => {
	it("refuses a symlink entry the way the validator refuses it today", async () => {
		// fflate's zipSync carries per-entry external attributes; the symlink
		// Unix mode in the high 16 bits is what the reader's central-directory
		// check reads (the archive-extract.test.ts idiom).
		const bytes = zipSync({
			"characters/alias.json": [encode('{"link":"target"}'), { os: 3, attrs: (0o120777 << 16) >>> 0 }],
			"characters/mira.json": [encode('{"name":"Mira"}'), { os: 3 }],
		});
		const uploadId = await stageArchiveBytes(fixture, bytes);
		const reason = await refuseReason(() => validateFixtureArchive(fixture, uploadId));
		// The extraction refuses the link before any check runs; the
		// validator maps the uncoded refusal to corrupt_archive — the same
		// answer it gave the retired writer's day.
		expect(reason).toBe("corrupt_archive");
	});

	it("does not throw on a directory entry — the entry is unpacked and validation goes on", async () => {
		// A manifest archive whose central directory also carries a directory
		// entry ("characters/") — a shape a foreign zip tool can emit. The
		// walker-side validators list FILES only, so the directory entry must
		// be unpacked silently and validation must proceed to green.
		const tempSnapshotPath = await freeTempSnapshotPath(fixture.backupsDir, FIXED_NOW);
		try {
			await vacuumIntoWithRetry(fixture.dbPath, tempSnapshotPath);
			await scrubSnapshotCopy(tempSnapshotPath, true, true);
			const snapshotBytes = new Uint8Array(await readFile(tempSnapshotPath));
			const miraBytes = encode(JSON.stringify({ name: "Mira", note: "writer-parity-seed" }));
			const manifest: BackupManifest = {
				formatVersion: BACKUP_FORMAT_VERSION,
				kind: "full",
				vtVersion: VT_VERSION,
				lastMigrationCreatedAt: null,
				appliedMigrationCount: 1,
				createdAt: FIXED_NOW.toISOString(),
				sourcePlatform: process.platform,
				secretsIncluded: true,
				tracesIncluded: true,
				entries: [
					{ path: SNAPSHOT_ARCHIVE_NAME, size: snapshotBytes.byteLength, sha256: sha(snapshotBytes) },
					{ path: "characters/mira.json", size: miraBytes.byteLength, sha256: sha(miraBytes) },
				],
				skippedEntries: [],
			};
			const bytes = zipSync({
				[SNAPSHOT_ARCHIVE_NAME]: snapshotBytes,
				"characters/": new Uint8Array(0),
				"characters/mira.json": miraBytes,
				"manifest.json": encode(`${JSON.stringify(manifest, null, 2)}\n`),
			});
			const uploadId = await stageArchiveBytes(fixture, bytes);
			const validated = await validateFixtureArchive(fixture, uploadId);
			expect(validated.manifest).not.toBeNull();
			expect(validated.preview.entityCounts.characters).toBe(1);
			// The directory entry landed as a directory; the file beside it is
			// the listed content.
			expect((await stat(join(validated.extractionDir, "characters"))).isDirectory()).toBe(true);
			expect(await exists(join(validated.extractionDir, "characters", "mira.json"))).toBe(true);
		} finally {
			await rm(tempSnapshotPath, { force: true });
		}
	});
});

