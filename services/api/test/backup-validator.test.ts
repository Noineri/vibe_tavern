// hygiene:allow-abs-path-inputs — absolute paths are zip-slip ATTACK inputs
// carried by hostile archives and passed to the validator, never loaded.
/**
 * BR-5 validation tests: the staged-backup validator over roots the test
 * itself creates (mkdtemp `vt-` root; no manual rm — the template-backed
 * store connection holds the DB file open on Windows, and the test:file
 * wrapper's private TEMP root is swept on exit).
 *
 * Fixture: one template-backed store (a FILE path, so `createVtBackup` can
 * snapshot it) seeded with one character, one chat with a branch and two
 * messages, one provider API key and one proxy password — the counts the
 * preview must report. The green-path archive is built by the LANDED service
 * (`createVtBackup`), so the manifest archive shape is the real producer's;
 * the hostile fixtures (traversal, duplicates, corrupt DB, checksum and
 * manifest lies) are hand-built with fflate from the green run's real DB
 * bytes.
 *
 * The cases pin the wave's order: safe unzip (traversal and duplicates
 * refused, nothing written outside the extraction dir), manifest or
 * legacy-data-zip detection, checksum match, `PRAGMA integrity_check`,
 * schema-version comparison (newer refused), and the preview (VT version,
 * date, counts per entity, `secretsIncluded`, `tracesIncluded`) — plus the
 * vault rule: excluded entries leave the extracted set and are reported.
 *
 * forks: 2 — services/api/test/backup-validate-api.test.ts (manifestJson,
 * zipWithDuplicateEntries — the hostile-archive fixture builders);
 * services/api/test/backup-validator-legacy-wal.test.ts (stageArchive, the
 * staged-layout helper and the validate-over-roots idiom — the RV-5a legacy
 * WAL fixtures).
 *
 * Audit pins (post-implementation review): manifest entry paths can never
 * point a read outside the extraction dir (shape parser refuses
 * `.`/`..`/empty segments; checksums re-derive through `resolveEntryPath`);
 * exclusion matching and duplicate detection fold letter case on
 * case-insensitive filesystems; a WAL-mode snapshot is inspected on a temp
 * copy so no `-wal`/`-shm` sidecar ever appears in the extracted set and the
 * extracted DB stays byte-identical; a non-numeric migration journal
 * `created_at` is refused instead of coerced to NaN; and the live database
 * plus pre-existing data-dir files stay byte-identical across validation.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, readdir, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { zipSync, Zip, ZipDeflate } from "fflate";
import { createStoreContainer, characters, chats, chatBranches, messages, providerProfiles, proxyProfiles, type StoreContainer } from "@vibe-tavern/db";
import { extractArchive } from "../src/server/archive-extract.js";
import { FILESYSTEM_IS_CASE_INSENSITIVE, createVtBackup } from "../src/domain/backup/backup-service.js";
import { runAutomaticBackup } from "../src/domain/backup/auto-backup-service.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "../src/domain/backup/upload-staging.js";
import { DATA_DIR_EXCLUSIONS, ROOT_ENTITIES } from "../src/domain/backup/backup-inventory.js";
import { BACKUP_FORMAT_VERSION, type BackupManifest } from "../src/domain/backup/backup-manifest.js";
import { validateStagedBackup, isSafeRelativeEntryPath, type RunningMigrationJournal, type ValidatedBackup } from "../src/domain/backup/backup-validator.js";
import {
	beginRestoreProgress,
	endRestoreProgress,
	readRestoreProgressSnapshot,
	reportValidationShare,
	RESTORE_PROGRESS_STEPS,
	__resetRestoreProgressForTests,
	type RestoreProgressSnapshot,
} from "../src/domain/backup/restore-progress.js";
import { DomainError } from "../src/shared/errors.js";

const VT_VERSION = "1.5.2-test";
const FIXTURE_CREATED_AT = "2026-12-01T10:00:00.000Z";

let dataRoot = "";
let dataDir = "";
let dbPath = "";
let stores: StoreContainer;
let stagingRoot = "";
let readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;
let runningLastMigrationCreatedAt = 0;
/** Real snapshot DB bytes, taken from the green run's service-built archive. */
let realDbBytes = new Uint8Array(0);
let greenUploadDir = "";
let seededProviderId = "";
/** Pristine byte hashes of the live install's pinned files, captured in
 *  beforeAll BEFORE any test has run — guard (a)'s order-independent
 *  baseline: a mutation performed by an earlier test can never self-heal
 *  into it. */
let pristineLiveHashes = new Map<string, string>();

/** The live-install files whose bytes guard (a) pins: the DB's main file and
 *  its WAL (a WAL-mode UPDATE lands in the WAL, not the main file's bytes)
 *  and a pre-existing user file. The `-shm` sidecar is deliberately absent —
 *  it is SQLite's volatile shared-memory lock/index, not data, and plain
 *  connection activity legitimately rewrites it; the live DB's DATA is
 *  pinned row-level in the guard test instead. */
function liveGuardPaths(): readonly string[] {
	return [dbPath, `${dbPath}-wal`, join(dataDir, "characters", "mira.json")];
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);

/** SHA-256 of bytes, lowercase hex (inlined — the one-liner already has two
 *  counted forks; a third would trigger the unification rule). */
function sha(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

interface StagedPaths {
	readonly uploadDir: string;
	readonly archivePath: string;
	readonly extractedDir: string;
}

/** Stage archive bytes in the exact production layout BR-4's staging module
 *  produces: `<stagingRoot>/<uploadId>/archive.vtbackup`. */
async function stageArchive(uploadId: string, bytes: Uint8Array): Promise<StagedPaths> {
	const uploadDir = join(stagingRoot, uploadId);
	await mkdir(uploadDir, { recursive: true });
	const archivePath = join(uploadDir, STAGED_ARCHIVE_NAME);
	await writeFile(archivePath, bytes);
	return { uploadDir, archivePath, extractedDir: join(uploadDir, "extracted") };
}

function validate(archivePath: string): Promise<ValidatedBackup> {
	return validateStagedBackup({
		archivePath,
		stagingRoot,
		dataDir,
		readRunningMigrationJournal,
	});
}

/** Run a validation expected to refuse; return the stable reason code. */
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

/** Canary files placed around the extraction dir — an unsafe extractor would
 *  overwrite the sibling or escape to the data root. */
async function placeCanaries(uploadDir: string): Promise<readonly string[]> {
	const paths = [join(uploadDir, "keep.txt"), join(dataRoot, "canary.txt")];
	for (const path of paths) await writeFile(path, "vt-canary-do-not-touch", "utf-8");
	return paths;
}

async function assertCanariesIntact(paths: readonly string[]): Promise<void> {
	for (const path of paths) {
		expect(await readFile(path, "utf-8")).toBe("vt-canary-do-not-touch");
	}
}

interface FixtureEntry {
	readonly path: string;
	readonly bytes: Uint8Array;
}

/** A hand-built manifest over the given entries (sizes and SHA-256 computed
 *  from the bytes actually packed), with per-field overrides for the hostile
 *  shapes. */
function manifestJson(params: {
	entries: readonly FixtureEntry[];
	formatVersion?: number;
	kind?: "full" | "db-only" | "db-and-files";
	lastMigrationCreatedAt?: number | null;
	secretsIncluded?: boolean;
	tracesIncluded?: boolean;
	/** The one entry whose sha256 becomes 64 zeros — a valid shape, wrong value. */
	wrongShaFor?: string;
}): Uint8Array {
	const manifest = {
		formatVersion: params.formatVersion ?? BACKUP_FORMAT_VERSION,
		kind: params.kind ?? "full",
		vtVersion: VT_VERSION,
		lastMigrationCreatedAt: params.lastMigrationCreatedAt === undefined ? null : params.lastMigrationCreatedAt,
		appliedMigrationCount: 1,
		createdAt: FIXTURE_CREATED_AT,
		sourcePlatform: "test",
		secretsIncluded: params.secretsIncluded ?? false,
		tracesIncluded: params.tracesIncluded ?? false,
		entries: params.entries.map((entry) => ({
			path: entry.path,
			size: entry.bytes.byteLength,
			sha256: entry.path === params.wrongShaFor ? "0".repeat(64) : sha(entry.bytes),
		})),
		skippedEntries: [],
	};
	return encode(JSON.stringify(manifest));
}

/** A zip whose central directory carries the SAME entry name twice — a JS
 *  object literal cannot express that, so the streaming fflate writer is
 *  used directly. */
function zipWithDuplicateEntries(entries: readonly FixtureEntry[]): Uint8Array {
	const chunks: Uint8Array[] = [];
	let total = 0;
	const zip = new Zip((err, data, final) => {
		if (err !== null) throw err;
		if (data.length > 0) {
			const copy = new Uint8Array(data);
			chunks.push(copy);
			total += copy.byteLength;
		}
		if (final === true) {
			// Emitted synchronously by the sync ZipDeflate streams below.
		}
	});
	for (const entry of entries) {
		const stream = new ZipDeflate(entry.path, { level: 6 });
		zip.add(stream);
		stream.push(entry.bytes, true);
	}
	zip.end();
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function expectSeededCounts(counts: Readonly<Record<string, number>>): void {
	// ONE source: the entity list is ROOT_ENTITIES exactly, never a restatement.
	// The branch and the two messages are OWNED tables of the chats root —
	// they ride its count and are not roots of their own.
	expect(Object.keys(counts).sort()).toEqual(ROOT_ENTITIES.map((rule) => rule.root).sort());
	expect(counts.characters).toBe(1);
	expect(counts.chats).toBe(1);
	expect(counts.provider_profiles).toBe(1);
	expect(counts.proxy_profiles).toBe(1);
	expect(counts.personas).toBe(0);
	expect(counts.lorebooks).toBe(0);
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-validate-"));
	dataDir = join(dataRoot, "data");
	dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	stores = await createStoreContainer(dbPath, dataDir);
	stagingRoot = backupStagingRoot(dataDir);

	// Seed rows: one character, one chat with a branch and two messages, one
	// provider API key, one proxy password (FK order as in backup-create.test.ts).
	const now = new Date().toISOString();
	stores.db.insert(characters).values({
		id: "char-validate-seed",
		name: "ValidateSeedChar",
		description: "",
		alternateGreetingsJson: "[]",
		extensionsJson: "{}",
		tagsJson: "[]",
		status: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chats).values({
		id: "chat-validate-seed",
		characterId: "char-validate-seed",
		personaId: null,
		activeBranchId: "branch-validate-seed",
		promptPresetId: null,
		title: "validate seed chat",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(chatBranches).values({
		id: "branch-validate-seed",
		chatId: "chat-validate-seed",
		parentBranchId: null,
		label: "branch-validate-seed",
		createdAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: "msg-validate-seed-1",
		chatId: "chat-validate-seed",
		branchId: "branch-validate-seed",
		role: "user",
		authorType: "user",
		position: 0,
		content: "validate seed user message",
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	stores.db.insert(messages).values({
		id: "msg-validate-seed-2",
		chatId: "chat-validate-seed",
		branchId: "branch-validate-seed",
		role: "assistant",
		authorType: "character",
		position: 1,
		content: "validate seed assistant message",
		state: "active",
		createdAt: now,
		updatedAt: now,
	}).run();
	const provider = await stores.providers.create({
		name: "Validate Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: "sk-vt-validate-seed-KEY",
	});
	seededProviderId = provider.id;
	await stores.proxies.create({
		name: "Validate Seed Proxy",
		url: "https://proxy.example.com:8080",
		username: "seeduser",
		password: "proxy-pass-SECRET",
	});

	// Two data-dir files, so the extracted set is non-trivial.
	await mkdir(join(dataDir, "characters"), { recursive: true });
	await writeFile(join(dataDir, "characters", "mira.json"), JSON.stringify({ name: "Mira" }), "utf-8");
	await mkdir(join(dataDir, "assets"), { recursive: true });
	await writeFile(join(dataDir, "assets", "avatar.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),);

	// Guard (a)'s pristine baseline, captured before ANY test (and before the
	// green archive is built): whatever a mutant mutates anywhere in the file,
	// this map still holds the seeded, untouched state.
	pristineLiveHashes = new Map<string, string>();
	for (const path of liveGuardPaths()) {
		pristineLiveHashes.set(path, sha(new Uint8Array(await readFile(path))));
	}

	// The running install's journal, read through the store the test opened —
	// the same values the validator receives via the reader seam.
	readRunningMigrationJournal = async (): Promise<RunningMigrationJournal> => {
		const rows = stores.db.$client
			.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid")
			.all() as { created_at: number }[];
		const last = rows.at(-1);
		return {
			lastCreatedAt: last === undefined ? null : Number(last.created_at),
			appliedMigrationCount: rows.length,
		};
	};
	runningLastMigrationCreatedAt = (await readRunningMigrationJournal()).lastCreatedAt as number;

	// Green-path archive: built by the LANDED service, staged in the exact
	// production layout. Its extraction doubles as the source of real DB
	// bytes for the hand-built hostile fixtures.
	const created = await createVtBackup({
		dataDir,
		dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: false,
		tracesIncluded: false,
	});
	const staged = await stageArchive("green-run", new Uint8Array(await new Response(created.archive).arrayBuffer()));
	greenUploadDir = staged.uploadDir;
	const realDbDir = join(dataRoot, "fixture-realdbs", "green");
	await extractArchive(staged.archivePath, realDbDir);
	realDbBytes = new Uint8Array(await readFile(join(realDbDir, "vibe-tavern.db")));
	expect(realDbBytes.byteLength).toBeGreaterThan(0);
});

describe("green path — a service-built manifest archive", () => {
	it("validates with the correct preview, reports the reserved manifest.json as dropped, and stays staged", async () => {
		const result = await validate(join(greenUploadDir, STAGED_ARCHIVE_NAME));

		expect(result.preview.vtVersion).toBe(VT_VERSION);
		expect(typeof result.preview.createdAt).toBe("string");
		expect(result.preview.secretsIncluded).toBe(false);
		expect(result.preview.tracesIncluded).toBe(false);
		expectSeededCounts(result.preview.entityCounts);

		expect(result.rootPrefix).toBe("");
		expect(result.dbFile).toBe(join(result.extractionDir, "vibe-tavern.db"));
		expect(result.manifest).not.toBeNull();
		expect(result.manifest?.formatVersion).toBe(BACKUP_FORMAT_VERSION);
		expect(result.manifest?.entries.map((entry) => entry.path).sort()).toEqual(["assets/avatar.png", "characters/mira.json", "vibe-tavern.db"]);

		const droppedPaths = result.droppedEntries.map((entry) => entry.path);
		expect(droppedPaths).toContain("manifest.json");

		// The extracted set stays for BR-6 (swept with staging at the next start).
		expect(await exists(result.extractionDir)).toBe(true);
		expect(await exists(join(result.extractionDir, "characters", "mira.json"))).toBe(true);
		expect(await exists(result.dbFile)).toBe(true);
	});

	it("accepts the snapshot when its schema equals the running install's", async () => {
		// The green run IS the equal case: the snapshot's journal comes from the
		// same migrations as the running reader — equal must be accepted, not
		// only older.
		const result = await validate(join(greenUploadDir, STAGED_ARCHIVE_NAME));
		expect(result.manifest?.lastMigrationCreatedAt).toBe(runningLastMigrationCreatedAt);
	});

	it("a second validation re-extracts into a clean dir — no residue survives between passes", async () => {
		// The replace-restore staging re-validates the SAME upload into the SAME
		// extraction dir, so a validation must see exactly the archive's
		// entries: whatever an earlier pass left in the tree (a planted file
		// here; in production, files the merge analysis's storage passes moved
		// or wrote inside the staged data root) must not survive as an
		// unlisted_entry refusal of an archive the producer itself built.
		const result = await validate(join(greenUploadDir, STAGED_ARCHIVE_NAME));
		expectSeededCounts(result.preview.entityCounts);
		await writeFile(join(greenUploadDir, "extracted", "characters", "planted.json"), '{"planted":true}', "utf-8");
		expect(await exists(join(greenUploadDir, "extracted", "characters", "planted.json"))).toBe(true);

		const second = await validate(join(greenUploadDir, STAGED_ARCHIVE_NAME));
		expectSeededCounts(second.preview.entityCounts);
		expect(await exists(join(greenUploadDir, "extracted", "characters", "planted.json"))).toBe(false);
	});

	it("reports the checksums' share from the loop's own count — known numbers, wired into the record (OF-13)", async () => {
		const miraBytes = encode('{"name":"Mira"}');
		const avatarBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
		const vaultBytes = encode('{"token":"install-local"}');
		const manifest = manifestJson({
			entries: [
				{ path: "vibe-tavern.db", bytes: realDbBytes },
				{ path: "characters/mira.json", bytes: miraBytes },
				{ path: "assets/avatar.png", bytes: avatarBytes },
				// The excluded vault is listed too: its checksum is moot (it is
				// not being restored), so the loop's total is the three
				// checkable entries, never four.
				{ path: "local-provider-auth/vault.json", bytes: vaultBytes },
			],
		});
		const archive = zipSync({
			"manifest.json": manifest,
			"vibe-tavern.db": realDbBytes,
			"characters/mira.json": miraBytes,
			"assets/avatar.png": avatarBytes,
			"local-provider-auth/vault.json": vaultBytes,
		});
		const staged = await stageArchive(randomUUID(), archive);

		// The share is heard only while the record's phase is validating, so
		// the record is tracked around the call; the observer wraps the ONE
		// real wiring exactly as the validator's default does — report into
		// the record, then sample it.
		const samples: RestoreProgressSnapshot[] = [];
		__resetRestoreProgressForTests();
		expect(
			beginRestoreProgress({
				operation: "upload",
				mode: null,
				steps: [RESTORE_PROGRESS_STEPS.extract, RESTORE_PROGRESS_STEPS.checks, RESTORE_PROGRESS_STEPS.database, RESTORE_PROGRESS_STEPS.mergeAnalysis],
			}),
		).toBe(true);
		try {
			await validateStagedBackup({
				archivePath: staged.archivePath,
				stagingRoot,
				dataDir,
				readRunningMigrationJournal,
				onChecksumShare: (done, total) => {
					reportValidationShare(done, total);
					samples.push(readRestoreProgressSnapshot());
				},
			});

			// The loop's own numbers: one call per checksummed entry, done
			// counting up, the total the checkable entries — the excluded
			// vault's checksum never counted.
			expect(samples.map((sample) => sample.steps.find((entry) => entry.state === "running")?.share)).toEqual([
				{ done: 1, total: 3 },
				{ done: 2, total: 3 },
				{ done: 3, total: 3 },
			]);
			// Every sample is the validating phase's checks step, the share
			// riding the running entry alone.
			for (const sample of samples) {
				expect(sample).toMatchObject({ active: true, operation: "upload", mode: null, phase: "validating" });
				expect(sample.steps.find((entry) => entry.state === "running")?.step).toBe("checks");
			}
		} finally {
			endRestoreProgress();
			__resetRestoreProgressForTests();
		}
	});
});

describe("the db-and-files manifest kind (the automatic backup's)", () => {
	it("validates an automatic backup with keys included and traces excluded", async () => {
		const outcome = await runAutomaticBackup({
			dataDir,
			dbPath,
			enabled: true,
			keepCount: 5,
			vtVersion: VT_VERSION,
			log: () => {},
		});
		if (outcome.status !== "written") throw new Error(`automatic backup did not write: ${outcome.status}`);
		const bytes = new Uint8Array(await readFile(outcome.archivePath));

		const staged = await stageArchive(randomUUID(), bytes);
		const result = await validate(staged.archivePath);

		expect(result.preview.secretsIncluded).toBe(true);
		expect(result.preview.tracesIncluded).toBe(false);
		expect(result.preview.vtVersion).toBe(VT_VERSION);
		expectSeededCounts(result.preview.entityCounts);
		// The automatic copy's kind since OF-4 — this fixture seeds no theme
		// or skill files, so the archive still carries the DB alone.
		expect(result.manifest?.kind).toBe("db-files-and-avatars");
	});

	it("accepts a db-and-files manifest whose entries all sit under the file roots", async () => {
		const manifest = manifestJson({
			kind: "db-and-files",
			entries: [
				{ path: "vibe-tavern.db", bytes: realDbBytes },
				{ path: "themes/sea.css", bytes: encode("/* sea */") },
				{ path: "coauthor/skills/alpha/SKILL.md", bytes: encode("alpha") },
			],
		});
		const staged = await stageArchive(
			randomUUID(),
			zipSync({
				"manifest.json": manifest,
				"vibe-tavern.db": realDbBytes,
				"themes/sea.css": encode("/* sea */"),
				"coauthor/skills/alpha/SKILL.md": encode("alpha"),
			}),
		);
		const result = await validate(staged.archivePath);
		expect(result.manifest?.kind).toBe("db-and-files");
	});

	it("refuses a db-and-files manifest carrying an entry outside the file roots", async () => {
		// A crafted archive must not land a file the kind says nothing lives
		// under (the swap would place it in the data dir): the manifest lies
		// about its own shape — invalid_manifest.
		const manifest = manifestJson({
			kind: "db-and-files",
			entries: [
				{ path: "vibe-tavern.db", bytes: realDbBytes },
				{ path: "characters/mira.json", bytes: encode('{"name":"Mira"}') },
			],
		});
		const staged = await stageArchive(
			randomUUID(),
			zipSync({ "manifest.json": manifest, "vibe-tavern.db": realDbBytes, "characters/mira.json": encode('{"name":"Mira"}') }),
		);
		expect(await refuseReason(() => validate(staged.archivePath))).toBe("invalid_manifest");
	});

	it("refuses a db-only manifest carrying any entry beyond the snapshot", async () => {
		const manifest = manifestJson({
			kind: "db-only",
			entries: [
				{ path: "vibe-tavern.db", bytes: realDbBytes },
				{ path: "themes/sea.css", bytes: encode("/* sea */") },
			],
		});
		const staged = await stageArchive(
			randomUUID(),
			zipSync({ "manifest.json": manifest, "vibe-tavern.db": realDbBytes, "themes/sea.css": encode("/* sea */") }),
		);
		expect(await refuseReason(() => validate(staged.archivePath))).toBe("invalid_manifest");
	});
});

describe("legacy data-dir zip", () => {
	it("detects the single root folder, counts entities, and drops excluded entries with reasons", async () => {
		const archive = zipSync({
			"data/vibe-tavern.db": realDbBytes,
			"data/vibe-tavern.db-wal": encode("stale wal sidecar"),
			"data/characters/mira.json": encode(JSON.stringify({ name: "Mira" })),
			"data/assets/avatar.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]),
			"data/local-provider-auth/vault.json": encode('{"token":"install-local"}'),
			"data/backups/junk.txt": encode("never re-enters"),
			"data/manifest.json": encode('{"user":"file at the legacy root"}'),
		});
		const staged = await stageArchive(randomUUID(), archive);

		const result = await validate(staged.archivePath);

		expect(result.rootPrefix).toBe("data");
		expect(result.dbFile).toBe(join(staged.extractedDir, "data", "vibe-tavern.db"));
		expect(result.manifest).toBeNull();
		expectSeededCounts(result.preview.entityCounts);
		// No manifest, no claimed facts: unknown version and date, and the
		// archive MAY hold keys and traces — the safe direction.
		expect(result.preview.vtVersion).toBeNull();
		expect(result.preview.createdAt).toBeNull();
		expect(result.preview.secretsIncluded).toBe(true);
		expect(result.preview.tracesIncluded).toBe(true);

		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("local-provider-auth/vault.json")).toBe(DATA_DIR_EXCLUSIONS.find((e) => e.entry === "local-provider-auth")?.reason);
		expect(dropped.get("backups/junk.txt")).toBe(DATA_DIR_EXCLUSIONS.find((e) => e.entry === "backups")?.reason);
		expect(dropped.get("manifest.json")).toBe(DATA_DIR_EXCLUSIONS.find((e) => e.entry === "manifest.json")?.reason);
		expect(dropped.has("vibe-tavern.db-wal")).toBe(true);
		// The DB snapshot itself is never an excluded drop.
		expect(dropped.has("vibe-tavern.db")).toBe(false);

		expect(await exists(join(staged.extractedDir, "data", "characters", "mira.json"))).toBe(true);
		expect(await exists(join(staged.extractedDir, "data", "local-provider-auth"))).toBe(false);
		expect(await exists(join(staged.extractedDir, "data", "vibe-tavern.db-wal"))).toBe(false);
		expect(await exists(join(staged.extractedDir, "data", "manifest.json"))).toBe(false);
	});

	it("drops case-variant excluded entries where the filesystem ignores case", async () => {
		// A legacy zip written by a tool that capitalized names: on Windows/macOS
		// `Local-Provider-Auth` IS the excluded vault folder — it must drop the
		// same way the exact-case name does, or case-variant entries ride into
		// the restore set. On POSIX they are ordinary content folders.
		const archive = zipSync({
			"data/vibe-tavern.db": realDbBytes,
			"data/Local-Provider-Auth/vault.json": encode('{"token":"case-variant vault"}'),
			"data/Vibe-Tavern.db-wal": encode("case-variant wal"),
			"data/Mobile-Access.json": encode('{"token":"case-variant"}'),
			"data/Backups/sneaky.txt": encode("case-variant backups"),
		});
		const staged = await stageArchive(randomUUID(), archive);

		const result = await validate(staged.archivePath);
		expectSeededCounts(result.preview.entityCounts);

		if (FILESYSTEM_IS_CASE_INSENSITIVE) {
			const droppedPaths = result.droppedEntries.map((entry) => entry.path);
			expect(droppedPaths).toContain("Local-Provider-Auth/vault.json");
			expect(droppedPaths).toContain("Vibe-Tavern.db-wal");
			expect(droppedPaths).toContain("Mobile-Access.json");
			expect(droppedPaths).toContain("Backups/sneaky.txt");
			expect(await exists(join(staged.extractedDir, "data", "Local-Provider-Auth"))).toBe(false);
			expect(await exists(join(staged.extractedDir, "data", "Vibe-Tavern.db-wal"))).toBe(false);
			expect(await exists(join(staged.extractedDir, "data", "Mobile-Access.json"))).toBe(false);
		} else {
			expect(await exists(join(staged.extractedDir, "data", "Local-Provider-Auth", "vault.json"))).toBe(true);
			expect(await exists(join(staged.extractedDir, "data", "Backups", "sneaky.txt"))).toBe(true);
		}
	});
});

describe("path safety", () => {
	it("refuses a traversal entry, writes nothing outside the extraction dir, and cleans it up", async () => {
		const manifest = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] });
		const archive = zipSync({
			"vibe-tavern.db": realDbBytes,
			"manifest.json": manifest,
			"../escaped.txt": encode("pwned"),
			"C:\\Windows\\evil.dll": encode("pwned"),
		});
		const staged = await stageArchive(randomUUID(), archive);
		const canaries = await placeCanaries(staged.uploadDir);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("unsafe_entry");
		expect(await exists(join(dataRoot, "escaped.txt"))).toBe(false);
		expect(await exists(join(staged.uploadDir, "escaped.txt"))).toBe(false);
		await assertCanariesIntact(canaries);
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses duplicate entry names before any content check", async () => {
		// Two records named manifest.json — the user-file collision the create
		// side reserves the name against; the read side must refuse, not let the
		// second silently overwrite the first.
		const manifestA = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] });
		const manifestB = encode('{"manifest":"impostor"}');
		const archive = zipWithDuplicateEntries([
			{ path: "manifest.json", bytes: manifestA },
			{ path: "vibe-tavern.db", bytes: realDbBytes },
			{ path: "manifest.json", bytes: manifestB },
		]);
		const staged = await stageArchive(randomUUID(), archive);
		const canaries = await placeCanaries(staged.uploadDir);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("duplicate_entry");
		await assertCanariesIntact(canaries);
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses case-variant duplicate entries where the filesystem ignores case", async () => {
		// On Windows/macOS two entries differing only by letter case are ONE
		// file on disk — the second silently overwrites the first unless the
		// duplicate key folds case there. On POSIX they are genuinely distinct
		// files and both stay.
		const archive = zipSync({
			"data/vibe-tavern.db": realDbBytes,
			"data/characters/mira.json": encode('{"name":"FIRST-LEGIT"}'),
			"data/characters/MIRA.JSON": encode('"SECOND-OVERWRITE"'),
		});
		const staged = await stageArchive(randomUUID(), archive);

		if (FILESYSTEM_IS_CASE_INSENSITIVE) {
			const reason = await refuseReason(() => validate(staged.archivePath));
			expect(reason).toBe("duplicate_entry");
			expect(await exists(staged.extractedDir)).toBe(false);
		} else {
			const result = await validate(staged.archivePath);
			expect(result.rootPrefix).toBe("data");
			expect(await readFile(join(staged.extractedDir, "data", "characters", "mira.json"), "utf-8")).toBe('{"name":"FIRST-LEGIT"}');
			expect(await readFile(join(staged.extractedDir, "data", "characters", "MIRA.JSON"), "utf-8")).toBe('"SECOND-OVERWRITE"');
		}
	});

	it("refuses Manifest.json shadowing the reserved manifest.json where the filesystem ignores case", async () => {
		// The audited probe's exact pair: a second entry spelled Manifest.json
		// overwrites the archive's real manifest on disk on Windows/macOS.
		const manifest = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] });
		const archive = zipWithDuplicateEntries([
			{ path: "manifest.json", bytes: manifest },
			{ path: "vibe-tavern.db", bytes: realDbBytes },
			{ path: "Manifest.json", bytes: encode('{"manifest":"impostor"}') },
		]);
		const staged = await stageArchive(randomUUID(), archive);

		if (FILESYSTEM_IS_CASE_INSENSITIVE) {
			const reason = await refuseReason(() => validate(staged.archivePath));
			expect(reason).toBe("duplicate_entry");
			expect(await exists(staged.extractedDir)).toBe(false);
		} else {
			// POSIX: a genuinely distinct file the manifest does not list.
			const reason = await refuseReason(() => validate(staged.archivePath));
			expect(reason).toBe("unlisted_entry");
			expect(await exists(staged.extractedDir)).toBe(false);
		}
	});
});

describe("archive content checks", () => {
	it("refuses a corrupt DB after its checksums pass", async () => {
		const garbage = encode("definitely not a SQLite database, just text");
		const manifest = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: garbage }] });
		const archive = zipSync({ "vibe-tavern.db": garbage, "manifest.json": manifest });
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("corrupt_db");
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses a checksum mismatch and names the entry", async () => {
		const manifest = manifestJson({
			entries: [
				{ path: "vibe-tavern.db", bytes: realDbBytes },
				{ path: "characters/mira.json", bytes: encode(JSON.stringify({ name: "Mira" })) },
			],
			wrongShaFor: "characters/mira.json",
		});
		const archive = zipSync({
			"vibe-tavern.db": realDbBytes,
			"characters/mira.json": encode(JSON.stringify({ name: "Mira" })),
			"manifest.json": manifest,
		});
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("checksum_mismatch");
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses an archive file the manifest does not list", async () => {
		const manifest = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] });
		const archive = zipSync({
			"vibe-tavern.db": realDbBytes,
			"characters/smuggled.json": encode('{"unlisted":true}'),
			"manifest.json": manifest,
		});
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("unlisted_entry");
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses a manifest entry missing from the archive", async () => {
		const manifest = manifestJson({
			entries: [
				{ path: "vibe-tavern.db", bytes: realDbBytes },
				{ path: "characters/ghost.json", bytes: encode("promised but absent") },
			],
		});
		const archive = zipSync({ "vibe-tavern.db": realDbBytes, "manifest.json": manifest });
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("missing_entry");
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses a manifest whose formatVersion is newer than supported", async () => {
		const manifest = manifestJson({
			entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }],
			formatVersion: BACKUP_FORMAT_VERSION + 1,
		});
		const archive = zipSync({ "vibe-tavern.db": realDbBytes, "manifest.json": manifest });
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("newer_format_version");
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses a schema newer than the running install («обновите VT»)", async () => {
		// The compared fact is the snapshot's OWN journal — the number Drizzle
		// compares — never the manifest's claim, so the fixture fabricates the
		// journal on a COPY of the real snapshot bytes and the manifest carries
		// the same fabricated value for internal consistency.
		const fabricatedAt = runningLastMigrationCreatedAt + 3_600_000;
		const fabricatedDbPath = join(dataRoot, "fixture-realdbs", "fabricated-newer-schema.db");
		await writeFile(fabricatedDbPath, realDbBytes);
		const writeDb = new Database(fabricatedDbPath);
		try {
			writeDb.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", ["fabricated-newer-schema", fabricatedAt]);
		} finally {
			writeDb.close();
		}
		const fabricatedBytes = new Uint8Array(await readFile(fabricatedDbPath));

		const manifest = manifestJson({
			entries: [{ path: "vibe-tavern.db", bytes: fabricatedBytes }],
			lastMigrationCreatedAt: fabricatedAt,
		});
		const archive = zipSync({ "vibe-tavern.db": fabricatedBytes, "manifest.json": manifest });
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));
		expect(reason).toBe("schema_newer");
		expect(await exists(staged.extractedDir)).toBe(false);

		// The refusal carries both sides of the comparison for the copy.
		try {
			await validate(staged.archivePath);
			throw new Error("expected schema_newer refusal");
		} catch (error) {
			if (!(error instanceof DomainError)) throw error;
			expect(error.details?.backupLastMigrationCreatedAt).toBe(fabricatedAt);
			expect(error.details?.runningLastMigrationCreatedAt).toBe(runningLastMigrationCreatedAt);
		}
	});

	it("drops local-provider-auth smuggled inside a manifest archive instead of restoring it", async () => {
		const vaultBytes = encode('{"account":"foreign"}');
		const manifest = manifestJson({
			entries: [
				{ path: "vibe-tavern.db", bytes: realDbBytes },
				{ path: "local-provider-auth/vault.json", bytes: vaultBytes },
			],
			secretsIncluded: false,
		});
		const archive = zipSync({
			"vibe-tavern.db": realDbBytes,
			"local-provider-auth/vault.json": vaultBytes,
			"manifest.json": manifest,
		});
		const staged = await stageArchive(randomUUID(), archive);

		// Not a refusal — the vault entries leave the extracted set and are
		// reported, whatever the API-key checkbox says.
		const result = await validate(staged.archivePath);

		const dropped = new Map(result.droppedEntries.map((entry) => [entry.path, entry.reason]));
		expect(dropped.get("local-provider-auth/vault.json")).toBe(DATA_DIR_EXCLUSIONS.find((e) => e.entry === "local-provider-auth")?.reason);
		expect(await exists(join(staged.extractedDir, "local-provider-auth"))).toBe(false);
		expectSeededCounts(result.preview.entityCounts);
	});

	it("refuses a migration journal whose comparable created_at is not a number", async () => {
		// Number('not-a-number') is NaN and NaN comparisons are always false —
		// a junk journal row used to silently bypass the newer-schema guard.
		// The manifest's claim here matches the running install, so ONLY the
		// journal check can refuse.
		const junkDbPath = join(dataRoot, "fixture-realdbs", "junk-journal.db");
		await writeFile(junkDbPath, realDbBytes);
		const writeDb = new Database(junkDbPath);
		try {
			writeDb.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", ["evil", "not-a-number"]);
		} finally {
			writeDb.close();
		}
		const junkBytes = new Uint8Array(await readFile(junkDbPath));
		const manifest = manifestJson({
			entries: [{ path: "vibe-tavern.db", bytes: junkBytes }],
			lastMigrationCreatedAt: runningLastMigrationCreatedAt,
		});
		const archive = zipSync({ "vibe-tavern.db": junkBytes, "manifest.json": manifest });
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));
		expect(reason).toBe("corrupt_db");
		expect(await exists(staged.extractedDir)).toBe(false);
	});
});

describe("manifest path safety", () => {
	it("refuses a manifest entry with traversal segments before any file is read", async () => {
		// The audited probe: a crafted manifest entry pointing OUTSIDE the
		// extraction dir used to leak the pointed-at file's existence, exact
		// byte size, and SHA-256 through checksum_mismatch details. The shape
		// parser now refuses any `..` segment before a single byte outside the
		// extraction dir is touched, and the checksum step re-derives every
		// target through resolveEntryPath besides.
		const canaryPath = join(dataRoot, "vault-canary.json");
		await writeFile(canaryPath, '{"vault":"install-local-secret"}', "utf-8");
		// Extraction sits at <staging>/<uploadId>/extracted — a `..`-ladder
		// from there to the data root is what a hostile manifest would carry.
		const hostilePath = relative(join(stagingRoot, "x", "extracted"), canaryPath).replaceAll("\\", "/");
		expect(hostilePath).toContain("../");
		const archive = zipSync({
			"vibe-tavern.db": realDbBytes,
			"manifest.json": manifestJson({
				entries: [
					{ path: "vibe-tavern.db", bytes: realDbBytes },
					{ path: hostilePath, bytes: encode('{"vault":"install-local-secret"}') },
				],
			}),
		});
		const staged = await stageArchive(randomUUID(), archive);

		let caught: unknown = null;
		try {
			await validate(staged.archivePath);
		} catch (error) {
			caught = error;
		}
		if (!(caught instanceof DomainError)) throw new Error("expected a DomainError");
		expect(caught.details?.reason).toBe("invalid_manifest");
		// No outside-file facts leak: neither the size nor the hash of the
		// pointed-at file may appear in the refusal details.
		expect(caught.details?.actualSize).toBeUndefined();
		expect(caught.details?.actualSha256).toBeUndefined();
		expect(await readFile(canaryPath, "utf-8")).toBe('{"vault":"install-local-secret"}');
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses a manifest entry naming an absolute drive path", async () => {
		const archive = zipSync({
			"vibe-tavern.db": realDbBytes,
			"manifest.json": manifestJson({
				entries: [
					{ path: "vibe-tavern.db", bytes: realDbBytes },
					{ path: "C:/Windows/evil.dll", bytes: encode("pwned") },
				],
			}),
		});
		const staged = await stageArchive(randomUUID(), archive);

		// Windows resolves this outside the extraction root → invalid_manifest
		// at the checksum read; POSIX treats it as a nested name that does not
		// exist → missing_entry. Either way: refused, nothing outside read.
		const reason = await refuseReason(() => validate(staged.archivePath));
		expect(["invalid_manifest", "missing_entry"]).toContain(reason);
		expect(await exists(staged.extractedDir)).toBe(false);
	});
});

describe("the shared entry-path shape rule (BR-6b/B)", () => {
	it("refuses exactly what the manifest shape parser refused — plus NUL and drive-qualified names", () => {
		// The ONE rule the manifest shape parser and the startup hook's marker
		// gate share: a non-empty forward-slash relative path with no backslash,
		// no NUL byte, no absolute or drive-qualified prefix, and no empty,
		// '.', or '..' segments. The DB's own entry name is a legal value.
		for (const safe of ["vibe-tavern.db", "characters/mira.json", "characters/deep/note.json", "a/b/c.json"]) {
			expect(isSafeRelativeEntryPath(safe)).toBe(true);
		}
		for (const unsafe of [
			"", // empty
			"a\\b", // backslash
			"/abs", // absolute prefix
			"C:/windows/evil", // drive-qualified
			"C:evil", // drive-qualified, bare
			"../outside.json", // traversal at the root
			"a/../b", // traversal mid-path
			"a/./b", // dot segment
			"a//b", // empty segment
			"characters/na\0l.json", // NUL byte
			"..\0", // NUL byte at the root
		]) {
			expect(isSafeRelativeEntryPath(unsafe)).toBe(false);
		}
	});

	it("the manifest shape parser refuses a NUL-byte entry as invalid_manifest before any read", async () => {
		const archive = zipSync({
			"vibe-tavern.db": realDbBytes,
			"manifest.json": manifestJson({
				entries: [
					{ path: "vibe-tavern.db", bytes: realDbBytes },
					{ path: "characters/na\0l.json", bytes: encode("pwned") },
				],
			}),
		});
		const staged = await stageArchive(randomUUID(), archive);

		expect(await refuseReason(() => validate(staged.archivePath))).toBe("invalid_manifest");
		expect(await exists(staged.extractedDir)).toBe(false);
	});
});

describe("the extracted database is never touched", () => {
	it("inspects a WAL-mode snapshot without sidecars and leaves the extracted DB byte-identical", async () => {
		// A WAL-mode DB (header bytes 18-19 = 2,2), cleanly checkpointed.
		// Opening one NEXT TO the extracted set — even with readonly: true —
		// makes SQLite create -wal/-shm sidecars there, which are excluded
		// files that would ride into BR-6; the inspection therefore runs on a
		// temp copy outside the extracted set, and this pin holds the
		// invariant: no sidecar in the extracted dir, and the extracted DB
		// byte-identical to the archive's bytes (nothing modified it).
		const walDbPath = join(dataRoot, "fixture-realdbs", "wal-mode.db");
		await writeFile(walDbPath, realDbBytes);
		const writeDb = new Database(walDbPath);
		try {
			writeDb.run("PRAGMA journal_mode = WAL");
			writeDb.run("CREATE TABLE wal_probe (x INTEGER)");
			writeDb.run("INSERT INTO wal_probe VALUES (1)");
			writeDb.run("PRAGMA wal_checkpoint(TRUNCATE)");
		} finally {
			writeDb.close();
		}
		const walBytes = new Uint8Array(await readFile(walDbPath));
		expect(walBytes[18]).toBe(2);
		expect(walBytes[19]).toBe(2);

		const manifest = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: walBytes }] });
		const archive = zipSync({ "vibe-tavern.db": walBytes, "manifest.json": manifest });
		const staged = await stageArchive(randomUUID(), archive);

		const result = await validate(staged.archivePath);
		expectSeededCounts(result.preview.entityCounts);

		// The extracted set carries ONLY the archive's own surviving file —
		// the manifest was dropped as reserved, and no inspection sidecar exists.
		const extractedNames = (await readdir(staged.extractedDir)).sort();
		expect(extractedNames).toEqual(["vibe-tavern.db"]);
		// Guard: validation never modified the extracted DB.
		expect(new Uint8Array(await readFile(result.dbFile))).toEqual(walBytes);
	});
});

describe("data guards", () => {
	it("leaves the live database and pre-existing data-dir files byte-identical (guard a)", async () => {
		// Two full validation passes over the staged green archive — the
		// validator's whole surface runs twice. The comparison baseline is the
		// PRISTINE capture from beforeAll, NOT a snapshot taken here: this test
		// runs last of the file, after ~20 earlier tests have called validate()
		// against the same fixture, so a locally captured "before" would let an
		// idempotent mutant (mutate in test 1, keep writing the same mutated
		// value) self-heal into the baseline.
		await validate(join(greenUploadDir, STAGED_ARCHIVE_NAME));
		await validate(join(greenUploadDir, STAGED_ARCHIVE_NAME));

		for (const [path, pristineHash] of pristineLiveHashes) {
			expect(sha(new Uint8Array(await readFile(path)))).toBe(pristineHash);
		}

		// Row-level identity for the live DB on top of the file bytes: a
		// WAL-mode UPDATE lands in the -wal sidecar and a fresh page image can
		// leave the main file's bytes untouched, so the seeded rows are read
		// back through the store's own connection — any SQL-level mutation of
		// the live install is caught regardless of which file SQLite
		// physically wrote.
		const seededCharacter = stores.db.$client
			.query("SELECT name FROM characters WHERE id = ?")
			.get("char-validate-seed") as { name: string } | null;
		expect(seededCharacter?.name).toBe("ValidateSeedChar");
		const seededMessages = stores.db.$client
			.query("SELECT COUNT(*) AS count FROM messages WHERE chat_id = ?")
			.get("chat-validate-seed") as { count: number };
		expect(Number(seededMessages.count)).toBe(2);
		const seededKey = stores.db.$client
			.query("SELECT api_key FROM provider_profiles WHERE id = ?")
			.get(seededProviderId) as { api_key: string | null } | null;
		expect(seededKey?.api_key).toBe("sk-vt-validate-seed-KEY");
	});
});

describe("refuses anything that is not a backup", () => {
	it("refuses plain non-archive bytes as not a backup", async () => {
		// The reader carries the not_an_archive code for bytes that never were
		// a zip; the validator files them under the contract's not_a_backup.
		const staged = await stageArchive(randomUUID(), encode("definitely not a zip file, just text"));

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("not_a_backup");
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses a zip with neither a manifest nor a vibe-tavern.db at the legal roots", async () => {
		const archive = zipSync({ "readme.txt": encode("just some files"), "photos/cat.png": new Uint8Array([1, 2, 3]) });
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("not_a_backup");
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("refuses two top-level folders with a db inside one of them", async () => {
		const archive = zipSync({
			"data/vibe-tavern.db": realDbBytes,
			"data/characters/mira.json": encode(JSON.stringify({ name: "Mira" })),
			"other/notes.txt": encode("a second top-level folder"),
		});
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("not_a_backup");
	});
});

describe("staging layout guards", () => {
	it("refuses a staging root that is not the data dir's own staging root", async () => {
		const foreignRoot = join(dataDir, "elsewhere");

		const reason = await refuseReason(() =>
			validateStagedBackup({
				archivePath: join(stagingRoot, randomUUID(), STAGED_ARCHIVE_NAME),
				stagingRoot: foreignRoot,
				dataDir,
				readRunningMigrationJournal,
			}),
		);

		expect(reason).toBe("invalid_staging_path");
		expect(await exists(foreignRoot)).toBe(false);
	});

	it("refuses an archive path that is not the staged <uploadId>/archive layout", async () => {
		const loosePath = join(stagingRoot, "loose.vtbackup");
		await writeFile(loosePath, new Uint8Array([0x50, 0x4b]), );

		const reason = await refuseReason(() => validate(loosePath));

		expect(reason).toBe("invalid_staging_path");
		expect(await exists(join(stagingRoot, "extracted"))).toBe(false);
		expect(await exists(loosePath)).toBe(true);
	});

	it("refuses a staged layout whose archive is missing as unknown_upload", async () => {
		// The upload dir exists (BR-4's start created it) but no archive ever
		// landed: unknown upload, and the validator extracts nothing.
		const uploadId = randomUUID();
		const uploadDir = join(stagingRoot, uploadId);
		await mkdir(uploadDir, { recursive: true });

		let caught: unknown = null;
		try {
			await validate(join(uploadDir, STAGED_ARCHIVE_NAME));
		} catch (error) {
			caught = error;
		}
		if (!(caught instanceof DomainError)) throw new Error("expected a DomainError");
		expect(caught.kind).toBe("NotFound");
		expect(caught.details?.reason).toBe("unknown_upload");
		expect(await exists(join(uploadDir, "extracted"))).toBe(false);
	});
});

describe("the migration journal of the staged snapshot (BR-6b/C)", () => {
	it("refuses a journal without a created_at column as corrupt_db, never a raw error", async () => {
		// A journal table whose created_at column is gone makes the schema
		// comparison's query throw a raw SQLiteError — that must surface as the
		// validator's named corrupt_db refusal, never as an unnamed 500.
		const brokenDbPath = join(dataRoot, "fixture-realdbs", "journal-no-createdat.db");
		await writeFile(brokenDbPath, realDbBytes);
		const writeDb = new Database(brokenDbPath);
		try {
			writeDb.run("ALTER TABLE __drizzle_migrations DROP COLUMN created_at");
		} finally {
			writeDb.close();
		}
		const brokenBytes = new Uint8Array(await readFile(brokenDbPath));
		const manifest = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: brokenBytes }] });
		const archive = zipSync({ "vibe-tavern.db": brokenBytes, "manifest.json": manifest });
		const staged = await stageArchive(randomUUID(), archive);

		const reason = await refuseReason(() => validate(staged.archivePath));

		expect(reason).toBe("corrupt_db");
		expect(await exists(staged.extractedDir)).toBe(false);
	});

	it("accepts an EMPTY journal table exactly like an absent one", async () => {
		// bun:sqlite answers null (not undefined) for a missing row, so an empty
		// journal table reached row.created_at and threw a TypeError — an empty
		// journal carries no comparable version, exactly like an absent table,
		// and is accepted the same way: the plan refuses only a NEWER schema.
		const emptyDbPath = join(dataRoot, "fixture-realdbs", "empty-journal.db");
		await writeFile(emptyDbPath, realDbBytes);
		const writeDb = new Database(emptyDbPath);
		try {
			writeDb.run("DELETE FROM __drizzle_migrations");
		} finally {
			writeDb.close();
		}
		const emptyBytes = new Uint8Array(await readFile(emptyDbPath));
		const manifest = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: emptyBytes }] });
		const archive = zipSync({ "vibe-tavern.db": emptyBytes, "manifest.json": manifest });
		const staged = await stageArchive(randomUUID(), archive);

		// The observable of "accepted like absent": the running install's
		// journal is never consulted — there is nothing to compare.
		let readerCalls = 0;
		const result = await validateStagedBackup({
			archivePath: staged.archivePath,
			stagingRoot,
			dataDir,
			readRunningMigrationJournal: async () => {
				readerCalls += 1;
				return readRunningMigrationJournal();
			},
		});

		expect(readerCalls).toBe(0);
		expectSeededCounts(result.preview.entityCounts);
		expect(await exists(staged.extractedDir)).toBe(true);
	});

	it("accepts a strictly OLDER and an EQUAL journal — the plan's normal case", async () => {
		// A backup from an older VT restores into a newer one: the snapshot's
		// own highest created_at below the running install's must validate (the
		// normal migration run upgrades it at restore), and so must one EQUAL
		// to the running install's — the plan's acceptance is "older or
		// equal", and only a NEWER schema is refused.
		const stagedArchives: Array<{ name: string; at: number }> = [
			{ name: "older-journal", at: runningLastMigrationCreatedAt - 3_600_000 },
			{ name: "equal-journal", at: runningLastMigrationCreatedAt },
		];
		for (const { name, at } of stagedArchives) {
			const journalDbPath = join(dataRoot, "fixture-realdbs", `${name}.db`);
			await writeFile(journalDbPath, realDbBytes);
			const writeDb = new Database(journalDbPath);
			try {
				writeDb.run("UPDATE __drizzle_migrations SET created_at = ?", [at]);
			} finally {
				writeDb.close();
			}
			const journalBytes = new Uint8Array(await readFile(journalDbPath));
			const manifest = manifestJson({
				entries: [{ path: "vibe-tavern.db", bytes: journalBytes }],
				lastMigrationCreatedAt: at,
			});
			const archive = zipSync({ "vibe-tavern.db": journalBytes, "manifest.json": manifest });
			const staged = await stageArchive(randomUUID(), archive);

			const result = await validate(staged.archivePath);

			expectSeededCounts(result.preview.entityCounts);
			expect(result.preview.vtVersion).toBe(VT_VERSION);
			expect(await exists(staged.extractedDir)).toBe(true);
		}
	});

	it("a legacy zip with the DB at the extraction root validates with an empty rootPrefix", async () => {
		// The plan's legacy input: a plain zip of the data folder with the DB at
		// its root and no manifest (the old Termux APK's migration command
		// produced exactly such an archive) — no top-level folder at all.
		const archive = zipSync({
			"vibe-tavern.db": realDbBytes,
			"characters/mira.json": encode(JSON.stringify({ name: "Mira" })),
		});
		const staged = await stageArchive(randomUUID(), archive);

		const result = await validate(staged.archivePath);

		expect(result.rootPrefix).toBe("");
		expect(result.manifest).toBeNull();
		expect(result.dbFile).toBe(join(staged.extractedDir, "vibe-tavern.db"));
		expectSeededCounts(result.preview.entityCounts);
		expect(result.preview.vtVersion).toBeNull();
		expect(await exists(staged.extractedDir)).toBe(true);
	});

	it("leaves the upload dir with only the staged archive and extracted/ — after success and refusal alike", async () => {
		// The inspection copy of the backup DB (keys possible) lives only for
		// the inspection: after a successful validation AND after a refusal
		// that fired while the copy existed, no `.tmp-db-inspect-*` file and no
		// sidecar lingers. (The refusal phase holds the staged archive ALONE —
		// the refusal contract also removes the extraction dir.)
		const successManifest = manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] });
		const successStaged = await stageArchive(randomUUID(), zipSync({ "vibe-tavern.db": realDbBytes, "manifest.json": successManifest }));
		const result = await validate(successStaged.archivePath);
		expectSeededCounts(result.preview.entityCounts);
		expect((await readdir(successStaged.uploadDir)).sort()).toEqual([STAGED_ARCHIVE_NAME, "extracted"]);

		// The refusal fires INSIDE the inspection block (checksums passed, the
		// copy was made): a fabricated newer schema.
		const fabricatedAt = runningLastMigrationCreatedAt + 3_600_000;
		const fabricatedDbPath = join(dataRoot, "fixture-realdbs", "inspect-cleanup-newer.db");
		await writeFile(fabricatedDbPath, realDbBytes);
		const writeDb = new Database(fabricatedDbPath);
		try {
			writeDb.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", ["inspect-cleanup-newer", fabricatedAt]);
		} finally {
			writeDb.close();
		}
		const fabricatedBytes = new Uint8Array(await readFile(fabricatedDbPath));
		const refusalManifest = manifestJson({
			entries: [{ path: "vibe-tavern.db", bytes: fabricatedBytes }],
			lastMigrationCreatedAt: fabricatedAt,
		});
		const refusalStaged = await stageArchive(randomUUID(), zipSync({ "vibe-tavern.db": fabricatedBytes, "manifest.json": refusalManifest }));

		const reason = await refuseReason(() => validate(refusalStaged.archivePath));
		expect(reason).toBe("schema_newer");
		expect(await readdir(refusalStaged.uploadDir)).toEqual([STAGED_ARCHIVE_NAME]);
	});
});

// RV-5b (wave 9 item 5, second half): the validator's storage boundary. The
// extraction catch must tell a volume failure apart from a malformed archive
// (a full disk is never corrupt_archive), and the extraction itself asks the
// volume for the archive's declared room before the first entry is written.
// OF-1 (owner, 2026-12-13): the DB inspection copy's own write is the same
// boundary — a volume failure there answers the named storage refusal, never
// an unnamed 500. The numbers are the tests' to inject: the probe seam
// answers "not enough", the extractor seam and the inspection-copy write
// seam throw the system's no-space or access-denied error at the real
// boundary, and the REAL validator above the seams is what runs.
describe("the validator's storage boundary (RV-5b)", () => {
	it("a no-space failure during extraction is the named storage refusal — never corrupt_archive", async () => {
		const staged = await stageArchive(randomUUID(), zipSync({ "vibe-tavern.db": realDbBytes, "manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] }) }));
		let caught: unknown = null;
		try {
			await validateStagedBackup({
				archivePath: staged.archivePath,
				stagingRoot,
				dataDir,
				readRunningMigrationJournal,
				extract: async () => {
					throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(DomainError);
		const error = caught as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.code).toBe("ENOSPC");
		// The refusal's cleanup still holds: nothing of the archive lingers.
		expect(await exists(staged.extractedDir)).toBe(false);
		expect(await exists(staged.archivePath)).toBe(true);
	});

	it("a volume without room refuses BEFORE the first entry is written — the extractor is never called", async () => {
		const staged = await stageArchive(randomUUID(), zipSync({ "vibe-tavern.db": realDbBytes, "manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] }) }));
		let extractCalls = 0;
		let caught: unknown = null;
		try {
			await validateStagedBackup({
				archivePath: staged.archivePath,
				stagingRoot,
				dataDir,
				readRunningMigrationJournal,
				statFree: async () => 0,
				extract: async () => {
					extractCalls += 1;
					return await extractArchive(staged.archivePath, staged.extractedDir);
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(DomainError);
		const error = caught as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.requiredBytes).toBeGreaterThan(0);
		expect(error.details?.freeBytes).toBe(0);
		// The ask ran before the extraction — the archive's own bytes were
		// never written, and the staged upload itself is untouched (BR-4's,
		// never this module's to delete).
		expect(extractCalls).toBe(0);
		expect(await exists(staged.extractedDir)).toBe(false);
		expect(await exists(staged.archivePath)).toBe(true);
	});

	it("the room ask names the archive's declared bytes plus the margin — an archive that fits is not refused", async () => {
		// The positive control: the same green archive with the real probe
		// (this machine's volume) validates exactly as without the ask.
		const staged = await stageArchive(randomUUID(), zipSync({ "vibe-tavern.db": realDbBytes, "manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] }) }));
		const result = await validateStagedBackup({
			archivePath: staged.archivePath,
			stagingRoot,
			dataDir,
			readRunningMigrationJournal,
		});
		expectSeededCounts(result.preview.entityCounts);
		expect(await exists(staged.extractedDir)).toBe(true);
	});

	// OF-1 (owner, 2026-12-13): a volume failure AT the inspection copy's
	// write is the named storage refusal, the same answer the extraction's
	// volume failures get — never an unnamed 500 and never the archive's
	// fault. The seam sits at the real copy step; everything above it (shape,
	// checksums) runs real and passes first.
	it("a no-space failure at the DB inspection copy's write is the named storage refusal — never an unnamed 500 (OF-1)", async () => {
		const staged = await stageArchive(randomUUID(), zipSync({ "vibe-tavern.db": realDbBytes, "manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] }) }));
		let caught: unknown = null;
		try {
			await validateStagedBackup({
				archivePath: staged.archivePath,
				stagingRoot,
				dataDir,
				readRunningMigrationJournal,
				writeInspectionCopy: async () => {
					throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(DomainError);
		const error = caught as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("insufficient_space");
		expect(error.details?.code).toBe("ENOSPC");
		// The named path is the `.tmp-` inspection copy inside the upload dir —
		// never a member of the extracted set.
		expect(String(error.details?.path)).toContain(".tmp-db-inspect-");
		// The refusal's cleanup still holds: nothing of the archive lingers.
		expect(await exists(staged.extractedDir)).toBe(false);
		expect(await exists(staged.archivePath)).toBe(true);
	});

	it("an access-denied failure at the DB inspection copy's write is the named storage refusal too (OF-1)", async () => {
		const staged = await stageArchive(randomUUID(), zipSync({ "vibe-tavern.db": realDbBytes, "manifest.json": manifestJson({ entries: [{ path: "vibe-tavern.db", bytes: realDbBytes }] }) }));
		let caught: unknown = null;
		try {
			await validateStagedBackup({
				archivePath: staged.archivePath,
				stagingRoot,
				dataDir,
				readRunningMigrationJournal,
				writeInspectionCopy: async () => {
					throw Object.assign(new Error("permission denied"), { code: "EACCES" });
				},
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(DomainError);
		const error = caught as DomainError;
		expect(error.kind).toBe("Storage");
		expect(error.details?.reason).toBe("storage_failure");
		expect(error.details?.code).toBe("EACCES");
		expect(await exists(staged.extractedDir)).toBe(false);
		expect(await exists(staged.archivePath)).toBe(true);
	});
});
