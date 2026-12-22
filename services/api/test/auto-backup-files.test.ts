/**
 * OF-4 automatic-copy file content tests (DATA_BACKUP_RESTORE_PLAN wave 9,
 * the owner's decision of 2026-12-13): the automatic startup backup carries
 * the file-based user themes and the file-backed skill libraries' files next
 * to the database — an automatic copy is again a whole install without media
 * and traces — and a restore of that copy brings them back with the database.
 *
 * The cases, on real folders in temporary data roots through the REAL
 * pipeline (runAutomaticBackup → the staged upload layout → stageReplaceRestore
 * → applyPendingRestore):
 *   - the archive packs the snapshot plus every file under the ONE file-only
 *     content roots list (merge-file-plan.ts's MERGE_FILE_ROOTS — the themes
 *     root and the four user skill roots), skill folders with their nested
 *     inner structure included, and nothing outside those roots (media,
 *     other data files) or excluded (a `.tmp-` file inside a root);
 *   - the manifest kind is `db-and-files` with the automatic posture intact
 *     (keys included, traces emptied, VACUUMed);
 *   - a restore of the copy lands every carried file byte-identical, the
 *     roots' conflicting files replace the local ones with the prior bytes
 *     recoverable in the replaced folder, and a local file inside the roots
 *     the copy does not carry moves aside — never deleted — while everything
 *     outside the roots (media, unrelated top-level files) stays exactly as
 *     it is.
 *
 * fork #4 of services/api/test/backup-create.test.ts (sha256Hex,
 * readZipCentralDirectory, countRows) — same boundaries, db-and-files
 * archives.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { createDb, createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { extractArchive } from "../src/server/archive-extract.js";
import { runAutomaticBackup, type AutoBackupOutcome } from "../src/domain/backup/auto-backup-service.js";
import { stagedUploadArchivePath } from "../src/domain/backup/upload-staging.js";
import { pendingRestoreMarkerPath, stageReplaceRestore } from "../src/domain/backup/restore-service.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { applyPendingRestore, pendingRestoreResultPath, type PendingRestoreResult } from "../src/server/pending-restore.js";
import type { RunningMigrationJournal } from "../src/domain/backup/backup-validator.js";
import type { BackupManifest } from "../src/domain/backup/backup-manifest.js";
import { applyLiveMergeRestore } from "../src/domain/backup/live-merge-restore.js";
import { stageHealthyArchiveRestore } from "../src/domain/backup/recovery-staging.js";
import { parseManifest } from "../src/domain/backup/backup-manifest-parse.js";

const NOW = new Date("2026-12-13T12:00:00.000Z");
const VT_VERSION = "1.5.2-test";
const API_KEY = "sk-vt-auto-backup-files-KEY";

function sha256Hex(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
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

// ─── The seeded file content ─────────────────────────────────────────────────

const THEME_ID = "dark-sea";
const THEME_BYTES = "/* VT theme name: dark-sea */\nbody { color: teal; }\n";
/** Every file the fixture seeds under the file-only content roots, by
 *  data-dir-relative path (forward slashes), with its bytes. */
const ROOT_FILE_SEEDS: Readonly<Record<string, string>> = {
	"themes/dark-sea.css": THEME_BYTES,
	"coauthor/skills/alpha/SKILL.md": "---\nname: alpha\n---\n\nalpha body\n",
	"coauthor/skills/alpha/lib/deep.js": "export const deep = 'alpha inner structure';\n",
	"experience-copilot/skills/beta/SKILL.md": "---\nname: beta\n---\n\nbeta body\n",
	"agent-script/skills/gamma/SKILL.md": "---\nname: gamma\n---\n\ngamma body\n",
	"agent-sidechat/skills/delta/SKILL.md": "---\nname: delta\n---\n\ndelta body\n",
};
/** Files under the roots that are NOT library content the copy carries: the
 *  `.tmp-` prefix exclusion reaches any depth. */
const ROOT_TEMP_SEEDS: Readonly<Record<string, string>> = {
	"coauthor/skills/alpha/.tmp-scratch": "mid-write temp bytes\n",
};
/** Files OUTSIDE the roots (media and other data files) — never packed. */
const NON_ROOT_SEEDS: Readonly<Record<string, string>> = {
	"characters/mira.json": '{"name":"Mira"}',
	"characters/old-display/gallery/shot.png": "gallery stays local",
	"assets/unreferenced.png": "unreferenced image",
	"assets/pic.txt": "flat asset bytes\n",
	"local-only.txt": "an unrelated top-level data file\n",
};

const PORTRAIT_SEEDS: Readonly<Record<string, string>> = {
	"characters/portrait-char/avatar.png": "character thumbnail",
	"characters/portrait-char/avatar-full.webp": "character original",
	"personas/portrait-persona/avatar.jpg": "persona thumbnail",
	"personas/portrait-persona/avatar-full.gif": "persona original",
	"assets/legacy-character.png": "legacy character bytes",
	"assets/legacy-persona.webp": "legacy persona bytes",
};

/** The sorted packed-entry set a seeded install's automatic copy carries:
 *  the DB snapshot plus every seeded root file — nothing else. */
const EXPECTED_PACKED_ENTRIES = [...Object.keys(ROOT_FILE_SEEDS), ...Object.keys(PORTRAIT_SEEDS), "vibe-tavern.db"].sort();

async function writeSeedFiles(dataDir: string, seeds: Readonly<Record<string, string>>): Promise<void> {
	for (const [relativePath, body] of Object.entries(seeds)) {
		const absolutePath = join(dataDir, ...relativePath.split("/"));
		await mkdir(dirname(absolutePath), { recursive: true });
		await writeFile(absolutePath, body);
	}
}

// ─── The fixture ─────────────────────────────────────────────────────────────

interface InstallFixture {
	readonly dataRoot: string;
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
	readonly readRunningMigrationJournal: () => Promise<RunningMigrationJournal>;
}

/** One minimal install: the template schema with one provider API key (the
 *  keys-included pin), the seeded root files, the non-root files, and one
 *  trace-sized trace row (the traces-excluded pin). The store client is
 *  CLOSED at fixture build — the journal facts are captured first — so no
 *  handle exists near the archive writes or the hook's renames. */
async function makeInstall(tag: "A" | "B", apiKey: string, dbRelativePath = "vibe-tavern.db"): Promise<InstallFixture> {
	const dataRoot = await mkdtemp(join(tmpdir(), `vt-auto-backup-files-${tag.toLowerCase()}-`));
	const dataDir = join(dataRoot, "data");
	const dbPath = join(dataDir, dbRelativePath);
	await mkdir(dirname(dbPath), { recursive: true });
	const stores: StoreContainer = await createStoreContainer(dbPath, dataDir);
	stores.db.$client.exec("PRAGMA journal_mode = DELETE");
	await stores.providers.create({
		name: `Seed Provider ${tag}`,
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey,
	});
	await stores.uiSettings.ensureDefaults();
	await writeSeedFiles(dataDir, { ...ROOT_FILE_SEEDS, ...ROOT_TEMP_SEEDS, ...NON_ROOT_SEEDS });
	if (tag === "A") {
		stores.db.$client.run("INSERT INTO characters (id, name, created_at, updated_at, avatar_ext, avatar_full_ext, avatar_asset_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
			["portrait-char", "Old Display", NOW.toISOString(), NOW.toISOString(), "png", "webp", "legacy-character"]);
		stores.db.$client.run("INSERT INTO personas (id, name, created_at, updated_at, avatar_ext, avatar_full_ext, avatar_full_asset_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
			["portrait-persona", "Persona", NOW.toISOString(), NOW.toISOString(), "jpg", "gif", "legacy-persona"]);
		await writeSeedFiles(dataDir, {
			...Object.fromEntries(Object.entries(PORTRAIT_SEEDS).map(([path, bytes]) => [path.replace("characters/portrait-char/", "characters/old-display/"), bytes])),
			"characters/old-display/.vt-storage-id": "portrait-char\n",
		});
	}
	const journalRows = stores.db.$client.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid").all() as { created_at: number }[];
	const journalFacts: RunningMigrationJournal = {
		lastCreatedAt: Number(journalRows.at(-1)?.created_at ?? 0),
		appliedMigrationCount: journalRows.length,
	};
	stores.db.$client.close();
	return {
		dataRoot,
		dataDir,
		dbPath,
		backupsDir: join(dataDir, "backups"),
		stagingRoot: join(dataDir, "backups", "staging"),
		readRunningMigrationJournal: async (): Promise<RunningMigrationJournal> => journalFacts,
	};
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** The closed handles of the fixture DBs must be gone before a hook run
 *  renames the live DB (the sibling suites' synchronous-GC release). */
function releaseClosedDbHandles(): void {
	Bun.gc(true);
}

/** The archive name the unit writes — ISO UTC with BR-3's separators. */
function autoName(date: Date): string {
	return `auto-${date.toISOString().replace(/[:.]/g, "-")}.vtbackup`;
}

/** Drive the automatic backup with the injected clock. */
function runAuto(fixture: InstallFixture): Promise<AutoBackupOutcome> {
	return runAutomaticBackup({
		dataDir: fixture.dataDir,
		dbPath: fixture.dbPath,
		enabled: true,
		keepCount: 5,
		vtVersion: VT_VERSION,
		now: () => NOW,
		log: () => {},
	});
}

// The restore hold (RV-6) is process-global: every test starts from idle and
// the file ends clean.
beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("the automatic copy's packed content", () => {
	it("packs the DB plus every file of the theme and skill roots — nested structure included — and nothing outside them", async () => {
		const fixture = await makeInstall("A", API_KEY);

		const outcome = await runAuto(fixture);
		const written = expectStatus(outcome, "written");

		const archiveBytes = await readFile(written.archivePath);
		const records = readZipCentralDirectory(archiveBytes);
		expect(records.map((r) => r.name).sort()).toEqual(["manifest.json", ...EXPECTED_PACKED_ENTRIES].sort());

		const zipPath = join(fixture.dataRoot, "auto-run.zip");
		const extractDir = join(fixture.dataRoot, "auto-run");
		await writeFile(zipPath, archiveBytes);
		await extractArchive(zipPath, extractDir);
		const manifest = JSON.parse(await readFile(join(extractDir, "manifest.json"), "utf-8")) as BackupManifest;
		// The new kind — the automatic copy is DB + the file-only content roots.
		expect(manifest.kind).toBe("db-files-and-avatars");
		// The automatic posture is unchanged: keys stay, traces are excluded.
		expect(manifest.secretsIncluded).toBe(true);
		expect(manifest.tracesIncluded).toBe(false);
		expect(manifest.vtVersion).toBe(VT_VERSION);
		// The manifest lists every entry except itself — exactly the packed set.
		expect(manifest.entries.map((e) => e.path).sort()).toEqual(EXPECTED_PACKED_ENTRIES);
		const avatar = manifest.entries.find((entry) => entry.path === "characters/portrait-char/avatar.png");
		if (avatar === undefined) throw new Error("Missing packed avatar");
		for (const path of ["characters/portrait-char/gallery/avatar.png", "personas/portrait-persona/attachment.png", "assets/folder/avatar.png"]) {
			expect(() => parseManifest({ ...manifest, entries: [{ ...avatar, path }] })).toThrow("not a backup manifest");
		}
		expect(() => parseManifest({ ...manifest, kind: "db-and-files" })).toThrow("not a backup manifest");

		// Every packed root file's bytes match the seed, with the manifest's
		// own size and checksum agreeing (the validator reads these back).
		for (const entry of manifest.entries) {
			const bytes = await readFile(join(extractDir, ...entry.path.split("/")));
			expect(entry.size).toBe(bytes.byteLength);
			expect(entry.sha256).toBe(sha256Hex(bytes));
			const seed = ROOT_FILE_SEEDS[entry.path] ?? PORTRAIT_SEEDS[entry.path];
			if (seed !== undefined) expect(bytes.toString("utf-8")).toBe(seed);
		}
		// The nested skill structure rides the folder.
		expect(await readFile(join(extractDir, "coauthor", "skills", "alpha", "lib", "deep.js"), "utf-8")).toBe(
			ROOT_FILE_SEEDS["coauthor/skills/alpha/lib/deep.js"],
		);

		// The excluded content never packed: the `.tmp-` file inside a skill
		// root, and everything outside the roots (media, other data files).
		expect(records.some((r) => r.name.includes(".tmp-"))).toBe(false);
		for (const relativePath of [...Object.keys(NON_ROOT_SEEDS), ...Object.keys(ROOT_TEMP_SEEDS)]) {
			expect(records.some((r) => r.name === relativePath)).toBe(false);
		}

		// The snapshot posture, row-side: keys INCLUDED in the copy; the trace
		// family emptied.
		const snapshot = new Database(join(extractDir, "vibe-tavern.db"));
		try {
			const keys = snapshot.query("SELECT api_key FROM provider_profiles").all() as { api_key: string | null }[];
			expect(keys).toEqual([{ api_key: API_KEY }]);
		} finally {
			snapshot.close();
		}
		expect(countRows(join(extractDir, "vibe-tavern.db"), "prompt_traces")).toBe(0);
	});

	it("a second run inside the 24 h window skips — the freshness contract is unchanged by the content", async () => {
		const fixture = await makeInstall("A", API_KEY);
		expectStatus(await runAuto(fixture), "written");
		const second = await runAuto(fixture);
		expectStatus(second, "fresh");
		const names = (await readdir(fixture.backupsDir)).sort();
		expect(names).toEqual([autoName(NOW)]);
	});
});

describe("restoring the automatic copy", () => {
	it("restores a deleted character from the archive list without reusing an unrelated folder", async () => {
		const source = await makeInstall("A", API_KEY);
		const target = await makeInstall("B", API_KEY);
		const archive = expectStatus(await runAuto(source), "written");
		const archiveName = autoName(NOW);
		await mkdir(target.backupsDir, { recursive: true });
		await Bun.write(join(target.backupsDir, archiveName), Bun.file(archive.archivePath));
		await writeSeedFiles(target.dataDir, { "characters/portrait-char/.vt-storage-id": "unrelated\n", "characters/portrait-char/avatar.png": "local" });
		await stageHealthyArchiveRestore({ archiveName, dataDir: target.dataDir, dbPath: target.dbPath, vtVersion: VT_VERSION, log: () => {},
			readRunningMigrationJournal: target.readRunningMigrationJournal, readApplicationMigrationJournal: target.readRunningMigrationJournal });
		releaseClosedDbHandles();
		expect((await applyPendingRestore({ dataDir: target.dataDir, dbPath: target.dbPath, log: () => {}, now: () => NOW })).status).toBe("applied");
		const stores = await createStoreContainer(target.dbPath, target.dataDir);
		try {
			const dir = await stores.characterDirectory.resolve("portrait-char");
			expect(dir).not.toBe("portrait-char");
			expect(await Bun.file(join(target.dataDir, "characters", dir ?? "missing", "avatar-full.webp")).text()).toBe("character original");
			expect(await Bun.file(join(target.dataDir, "characters", "portrait-char", "avatar.png")).text()).toBe("local");
		} finally {
			stores.db.$client.close();
		}
	});
	it("keeps divergent card text as switchable versions on the same character across repeated merges", async () => {
		const source = await makeInstall("A", API_KEY);
		const target = await makeInstall("A", API_KEY);
		const id = "portrait-char";
		const sourceStore = await createStoreContainer(source.dbPath, source.dataDir);
		await sourceStore.versions.createVersion(id, "Earlier backup edit");
		await sourceStore.characters.update(id, { description: "Earlier text" });
		await sourceStore.versions.createVersion(id, "Backup active");
		await sourceStore.characters.update(id, { description: "Backup text" });
		sourceStore.db.$client.close();
		const targetStore = await createStoreContainer(target.dbPath, target.dataDir);
		await targetStore.characters.update(id, { description: "Current text" });
		targetStore.db.$client.close();
		// The partial archive cannot prove equality of a gallery it does not carry.
		await Bun.file(join(target.dataDir, "characters", "old-display", "gallery", "shot.png")).delete();
		const automatic = expectStatus(await runAuto(source), "written");
		for (let run = 0; run < 2; run += 1) {
			const uploadId = randomUUID();
			await mkdir(join(target.stagingRoot, uploadId), { recursive: true });
			await Bun.write(stagedUploadArchivePath(target.dataDir, uploadId), Bun.file(automatic.archivePath));
			// BR-13c: the merge applies LIVE — the rows and the media land in
			// the working installation in one call, no staged marker, no
			// restart; the assertions below read the merged database as before.
			await applyLiveMergeRestore({ uploadId, dataDir: target.dataDir, dbPath: target.dbPath, conflictPolicy: "keep-both", vtVersion: VT_VERSION,
				readRunningMigrationJournal: target.readRunningMigrationJournal,
				resolveCharacterDirectory: async () => "old-display", listCharacterDirectories: async () => ["old-display"],
				now: () => new Date(NOW.getTime() + run * 1000), log: () => {} });
			releaseClosedDbHandles();
			__resetRestoreHoldForTests();
		}
		const merged = await createStoreContainer(target.dbPath, target.dataDir);
		try {
			expect(await merged.characters.listAll()).toHaveLength(1);
			const versions = await merged.versions.listVersions(id);
			expect(versions).toHaveLength(4);
			const base = versions.find((version) => version.isActive);
			const backup = versions.find((version) => version.title === "Backup active");
			if (!base || !backup) throw new Error("Missing version");
			expect((await merged.characters.getById(id))?.description).toBe("Current text");
			await merged.versions.setActive(id, backup.id);
			expect((await merged.characters.getById(id))?.description).toBe("Backup text");
			await merged.versions.setActive(id, base.id);
			expect((await merged.characters.getById(id))?.description).toBe("Current text");
		} finally {
			merged.db.$client.close();
		}
	});

	it("brings the themes and every skill root back with the database; the roots' own extras move aside, never deleted; nothing outside the roots moves", async () => {
		const customDb = join("themes", "testing.sqlite");
		const source = await makeInstall("A", "key-before-wal-write", customDb);
		const target = await makeInstall("B", "sk-vt-auto-backup-files-KEY-B", customDb);

		const live = await createDb(source.dbPath);
		const auto = await (async () => {
			try {
				live.$client.exec("UPDATE provider_profiles SET api_key = ?", [API_KEY]);
				for (const suffix of ["-wal", "-shm"]) expect(await exists(source.dbPath + suffix)).toBe(true);
				return expectStatus(await runAuto(source), "written");
			} finally {
				live.$client.close();
			}
		})();

		// The target's own state before the restore: a conflicting theme (same
		// id, different bytes), a conflicting skill file, a local theme the
		// copy does not carry, a whole local skill the copy does not carry,
		// and local files outside the roots (media + unrelated).
		const TARGET_CONFLICT_THEME = "/* target local dark-sea */\n";
		const TARGET_CONFLICT_SKILL = "target alpha body\n";
		const TARGET_LOCAL_THEME = "/* target local theme */\n";
		const TARGET_LOCAL_SKILL = "target local skill body\n";
		await writeSeedFiles(target.dataDir, {
			"themes/dark-sea.css": TARGET_CONFLICT_THEME,
			"themes/local-theme.css": TARGET_LOCAL_THEME,
			"coauthor/skills/alpha/SKILL.md": TARGET_CONFLICT_SKILL,
			"coauthor/skills/local-skill/SKILL.md": TARGET_LOCAL_SKILL,
			"characters/renamed/.vt-storage-id": "portrait-char\n",
			"characters/renamed/avatar.jpg": "stale extension",
			"characters/renamed/gallery/current.webp": "live gallery",
			"characters/portrait-char/.vt-storage-id": "other-character\n",
			"characters/portrait-char/avatar.png": "unrelated avatar",
		});

		// The real staging path the archives list uses, over the staged upload
		// layout (the db-only sibling test's idiom).
		const uploadId = randomUUID();
		await mkdir(join(target.stagingRoot, uploadId), { recursive: true });
		await writeFile(stagedUploadArchivePath(target.dataDir, uploadId), await readFile(auto.archivePath));
		await stageReplaceRestore({
			uploadId,
			dataDir: target.dataDir,
			dbPath: target.dbPath,
			mode: "replace",
			vtVersion: VT_VERSION,
			readRunningMigrationJournal: target.readRunningMigrationJournal,
			log: () => {},
		});
		const marker = JSON.parse(await readFile(pendingRestoreMarkerPath(target.dataDir), "utf-8")) as { kind?: string };
		expect(marker.kind).toBe("db-files-and-avatars");

		releaseClosedDbHandles();
		const outcome = await applyPendingRestore({ dataDir: target.dataDir, dbPath: target.dbPath, log: () => {}, now: () => NOW });
		expect(outcome.status).toBe("applied");
		expect(readZipCentralDirectory(await readFile(auto.archivePath)).map((entry) => entry.name).sort()).toEqual(
			["manifest.json", ...EXPECTED_PACKED_ENTRIES].sort(),
		);
		const result = JSON.parse(await readFile(pendingRestoreResultPath(target.dataDir), "utf-8")) as PendingRestoreResult;
		expect(result.status).toBe("applied");
		expect(result.movedAsideDir).toBeTruthy();

		// Every carried file landed byte-identical — the theme and all four
		// skill roots, the nested skill structure included.
		for (const [relativePath, body] of Object.entries(ROOT_FILE_SEEDS)) {
			expect(await readFile(join(target.dataDir, ...relativePath.split("/")), "utf-8")).toBe(body);
		}

		// The conflicting root files: the copy's bytes are live, the target's
		// prior bytes recoverable in the replaced folder.
		const asideRoot = join(target.backupsDir, result.movedAsideDir ?? "");
		for (const [path, bytes] of Object.entries(PORTRAIT_SEEDS)) {
			const targetPath = path.replace("characters/portrait-char/", "characters/renamed/");
			expect(await readFile(join(target.dataDir, targetPath), "utf8")).toBe(bytes);
		}
		expect(await readFile(join(asideRoot, "characters", "renamed", "avatar.jpg"), "utf8")).toBe("stale extension");
		expect(await readFile(join(target.dataDir, "characters", "renamed", "gallery", "current.webp"), "utf8")).toBe("live gallery");
		expect(await readFile(join(target.dataDir, "characters", "portrait-char", "avatar.png"), "utf8")).toBe("unrelated avatar");
		expect(await readFile(join(asideRoot, "themes", "dark-sea.css"), "utf-8")).toBe(TARGET_CONFLICT_THEME);
		expect(await readFile(join(asideRoot, "coauthor", "skills", "alpha", "SKILL.md"), "utf-8")).toBe(TARGET_CONFLICT_SKILL);

		// The roots' own extras — a local theme, a whole local skill the copy
		// does not carry — moved aside whole, never deleted (the swap walks
		// FILES: the emptied local skill folder's shell stays, its bytes live
		// in the replaced folder).
		expect(await readFile(join(asideRoot, "themes", "local-theme.css"), "utf-8")).toBe(TARGET_LOCAL_THEME);
		expect(await readFile(join(asideRoot, "coauthor", "skills", "local-skill", "SKILL.md"), "utf-8")).toBe(TARGET_LOCAL_SKILL);
		expect(await exists(join(target.dataDir, "themes", "local-theme.css"))).toBe(false);
		expect(await exists(join(target.dataDir, "coauthor", "skills", "local-skill", "SKILL.md"))).toBe(false);

		// Nothing outside the roots moved: the target's media file and its
		// unrelated top-level data file stand exactly as they were.
		expect(await readFile(join(target.dataDir, "characters", "mira.json"), "utf-8")).toBe(NON_ROOT_SEEDS["characters/mira.json"]);
		expect(await readFile(join(target.dataDir, "local-only.txt"), "utf-8")).toBe(NON_ROOT_SEEDS["local-only.txt"]);

		// The database itself swapped with the files.
		const db = new Database(target.dbPath);
		try {
			const key = db.query("SELECT api_key FROM provider_profiles LIMIT 1").get() as { api_key: string } | undefined;
			expect(key?.api_key).toBe(API_KEY);
		} finally {
			db.close();
		}
		// The marker is gone after the applied swap.
		expect(await exists(pendingRestoreMarkerPath(target.dataDir))).toBe(false);
	});
});
