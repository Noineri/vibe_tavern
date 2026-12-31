/**
 * listRestorableArchives — the per-row content fact (OF-7): every contract
 * case of the row's `manifestKind` through the REAL list function, over REAL
 * archives built by the landed producers, in a temporary data root.
 *
 * The producers are never a test fork: the since-OF-4 automatic copy comes
 * from `runAutomaticBackup` itself (manifest kind `db-and-files`), the
 * before-OF-4 automatic copy from the shared pack pump under the old kind —
 * the exact construction pending-restore.test.ts stages its legacy archive
 * with — and the full backup from `createVtBackup`. The unreadable side is
 * real garbage: a non-archive file, a zip without a manifest, a manifest the
 * ONE parse refuses (a kind lie, a newer format version) — each keeps its
 * row, with `manifestKind: null`, the screens' checked-when-chosen fallback.
 *
 * mkdtemp `vt-archive-list-` roots; no manual rm — the store-cleanup preload
 * and the test:file wrapper's private TEMP root own teardown.
 */
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { strToU8, zipSync } from "fflate";
import { createStoreContainer, type StoreContainer } from "@vibe-tavern/db";
import { runAutomaticBackup, writeArchiveToFile } from "../src/domain/backup/auto-backup-service.js";
import { SNAPSHOT_ARCHIVE_NAME, createVtBackup, scrubSnapshotCopy } from "../src/domain/backup/backup-service.js";
import { BACKUP_FORMAT_VERSION } from "../src/domain/backup/backup-manifest.js";
import { vacuumIntoWithRetry } from "../src/domain/update/update-db-snapshot.js";
import { listRestorableArchives } from "../src/domain/backup/restorable-archive-list.js";

const NOW = new Date("2026-12-14T12:00:00.000Z");
const VT_VERSION = "1.5.2-test";

/** SHA-256 of bytes (the backup-create.test.ts one-liner; a local copy so
 *  the retired-writer bytes are computed the way the old pump computed them). */
function sha(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function encode(value: string): Uint8Array {
	return new TextEncoder().encode(value);
}

/** One minimal template-backed install; the store client stays OPEN — the
 *  automatic backup snapshots through `vacuumIntoWithRetry` like production
 *  (the auto-backup.test.ts fixture idiom). */
async function makeInstall(tag: string): Promise<{ dataDir: string; dbPath: string; backupsDir: string; stores: StoreContainer }> {
	const dataRoot = await mkdtemp(join(tmpdir(), `vt-archive-list-${tag}-`));
	const dataDir = join(dataRoot, "data");
	const dbPath = join(dataDir, "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });
	const stores = await createStoreContainer(dbPath, dataDir);
	await stores.providers.create({
		name: `Archive List Seed ${tag}`,
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: "sk-vt-archive-list-KEY",
	});
	return { dataDir, dbPath, backupsDir: join(dataDir, "backups"), stores };
}

/** A REAL since-OF-4 automatic copy: the landed unit run itself. */
async function putAutoBackupSinceOF4(install: Awaited<ReturnType<typeof makeInstall>>): Promise<void> {
	const outcome = await runAutomaticBackup({
		dataDir: install.dataDir,
		dbPath: install.dbPath,
		enabled: true,
		keepCount: 5,
		vtVersion: VT_VERSION,
		now: () => NOW,
		log: () => {},
	});
	expect(outcome.status).toBe("written");
}

/** A REAL before-OF-4 automatic copy: the RETIRED writer's db-only shape —
 *  one scrubbed snapshot entry plus a db-only manifest, built with fflate
 *  the way the retired `BackupArchivePump` wrote its one-entry list (the
 *  pump was removed when Bun.Archive took the writer's job; pre-OF-4
 *  installs carry exactly these bytes, and this is the same construction
 *  pending-restore.test.ts stages its legacy archive with). */
async function putAutoBackupBeforeOF4(install: Awaited<ReturnType<typeof makeInstall>>, name: string): Promise<void> {
	await mkdir(install.backupsDir, { recursive: true });
	const tempSnapshotPath = join(install.backupsDir, `.tmp-legacy-snapshot-${randomUUID()}.db`);
	await vacuumIntoWithRetry(install.dbPath, tempSnapshotPath);
	try {
		const migration = await scrubSnapshotCopy(tempSnapshotPath, true, false);
		const snapshotBytes = new Uint8Array(await readFile(tempSnapshotPath));
		const manifest = {
			formatVersion: BACKUP_FORMAT_VERSION,
			kind: "db-only",
			vtVersion: VT_VERSION,
			lastMigrationCreatedAt: migration.lastMigrationCreatedAt,
			appliedMigrationCount: migration.appliedMigrationCount,
			createdAt: NOW.toISOString(),
			sourcePlatform: process.platform,
			secretsIncluded: true,
			tracesIncluded: false,
			entries: [{ path: SNAPSHOT_ARCHIVE_NAME, size: snapshotBytes.byteLength, sha256: sha(snapshotBytes) }],
			skippedEntries: [],
		};
		const bytes = zipSync({ [SNAPSHOT_ARCHIVE_NAME]: snapshotBytes, "manifest.json": encode(`${JSON.stringify(manifest, null, 2)}\n`) });
		await writeFile(join(install.backupsDir, name), bytes);
	} finally {
		// The retired pump's exit paths removed the temp snapshot; this is the
		// belt for a failure anywhere above.
		await rm(tempSnapshotPath, { force: true });
	}
}

/** A REAL full backup of the install (the Create button's pipeline), named —
 *  the name decides the row's `kind`, the manifest decides its content. */
async function putFullBackup(install: Awaited<ReturnType<typeof makeInstall>>, name: string): Promise<void> {
	await mkdir(install.backupsDir, { recursive: true });
	const created = await createVtBackup({
		dataDir: install.dataDir,
		dbPath: install.dbPath,
		vtVersion: VT_VERSION,
		secretsIncluded: true,
		tracesIncluded: true,
		now: () => NOW,
	});
	await writeArchiveToFile(created.archive, join(install.backupsDir, name));
}

/** One manifest JSON as a zip entry map member, serialized the way the
 *  create side writes it. */
function manifestJson(kind: string, entries: readonly { path: string }[], formatVersion = 1): string {
	return JSON.stringify({
		formatVersion,
		kind,
		vtVersion: VT_VERSION,
		lastMigrationCreatedAt: null,
		appliedMigrationCount: 1,
		createdAt: NOW.toISOString(),
		sourcePlatform: process.platform,
		secretsIncluded: true,
		tracesIncluded: false,
		entries: entries.map((entry) => ({ ...entry, size: 1, sha256: "0".repeat(64) })),
		skippedEntries: [],
	});
}

describe("listRestorableArchives — the row's manifestKind (OF-7)", () => {
	it("a new automatic copy reports the avatar-inclusive kind from its own manifest", async () => {
		const install = await makeInstall("a");
		await putAutoBackupSinceOF4(install);

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.kind).toBe("auto-backup");
		expect(listed[0]?.manifestKind).toBe("db-files-and-avatars");
	});

	it("a copy made before OF-4 reads as db-only — the database alone", async () => {
		const install = await makeInstall("b");
		await putAutoBackupBeforeOF4(install, "auto-2026-12-01T00-00-00-000Z.vtbackup");

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.kind).toBe("auto-backup");
		expect(listed[0]?.manifestKind).toBe("db-only");
	});

	it("a full backup reads as full — the manifest decides, not the name", async () => {
		const install = await makeInstall("c");
		// A full backup under an auto-shaped name: the name makes the row an
		// automatic one; the manifest still says what the copy carries.
		await putFullBackup(install, "auto-2026-12-01T00-00-00-000Z.vtbackup");

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.manifestKind).toBe("full");
	});

	it("a full backup under a foreign name keeps its other-kind row and its manifest fact", async () => {
		const install = await makeInstall("d");
		await putFullBackup(install, "custom-collection.vtbackup");

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.kind).toBe("other");
		expect(listed[0]?.manifestKind).toBe("full");
	});

	it("a file that is not an archive at all keeps its row with manifestKind null", async () => {
		const install = await makeInstall("e");
		await mkdir(install.backupsDir, { recursive: true });
		await writeFile(join(install.backupsDir, "auto-2026-12-01T00-00-00-000Z.vtbackup"), "not an archive", "utf-8");

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.name).toBe("auto-2026-12-01T00-00-00-000Z.vtbackup");
		expect(listed[0]?.manifestKind).toBeNull();
	});

	it("a zip without a manifest.json keeps its row with manifestKind null", async () => {
		const install = await makeInstall("f");
		await mkdir(install.backupsDir, { recursive: true });
		const bare = zipSync({ "not-the-manifest.txt": strToU8("content") });
		await writeFile(join(install.backupsDir, "auto-2026-12-01T00-00-00-000Z.vtbackup"), bare);

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.manifestKind).toBeNull();
	});

	it("a manifest that lies about its kind (db-only carrying files outside the kind) is not trusted — null", async () => {
		const install = await makeInstall("g");
		await mkdir(install.backupsDir, { recursive: true });
		const lying = zipSync({
			"manifest.json": strToU8(manifestJson("db-only", [{ path: "vibe-tavern.db" }, { path: "themes/extra.css" }])),
			"vibe-tavern.db": strToU8("snapshot"),
			"themes/extra.css": strToU8("theme"),
		});
		await writeFile(join(install.backupsDir, "auto-2026-12-01T00-00-00-000Z.vtbackup"), lying);

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.manifestKind).toBeNull();
	});

	it("a manifest from a NEWER Vibe Tavern (formatVersion ahead of this build) is not trusted — null", async () => {
		const install = await makeInstall("h");
		await mkdir(install.backupsDir, { recursive: true });
		const newer = zipSync({
			"manifest.json": strToU8(manifestJson("db-and-files", [{ path: "vibe-tavern.db" }], 99)),
			"vibe-tavern.db": strToU8("snapshot"),
		});
		await writeFile(join(install.backupsDir, "auto-2026-12-01T00-00-00-000Z.vtbackup"), newer);

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed).toHaveLength(1);
		expect(listed[0]?.manifestKind).toBeNull();
	});

	it("the manifest fact rides every row without disturbing the list's own order and classification", async () => {
		const install = await makeInstall("i");
		await putAutoBackupSinceOF4(install);
		await putFullBackup(install, "custom-collection.vtbackup");
		// The order the list answers in is the taken moments' — set explicitly,
		// so the assertion never reads the real clock (the archivedAt order
		// itself is pinned by the restore-stage suite).
		const autoPath = join(install.backupsDir, "auto-2026-12-14T12-00-00-000Z.vtbackup");
		const customPath = join(install.backupsDir, "custom-collection.vtbackup");
		const older = new Date("2026-12-13T00:00:00.000Z");
		await utimes(autoPath, older, older);
		const newer = new Date("2026-12-15T00:00:00.000Z");
		await utimes(customPath, newer, newer);

		const listed = await listRestorableArchives(install.dataDir);

		expect(listed.map((archive) => archive.name)).toEqual([
			"custom-collection.vtbackup",
			"auto-2026-12-14T12-00-00-000Z.vtbackup",
		]);
		expect(listed[0]?.manifestKind).toBe("full");
		expect(listed[1]?.manifestKind).toBe("db-files-and-avatars");
	});
});
