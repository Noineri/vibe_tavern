/**
 * BR-3 create-backup — the ADAPTER slice pins (stage 2: contract + adapter;
 * the route itself is stage 3, the service internals are stage 1's suite).
 *
 * What only the adapter can prove, over a root the test creates:
 * - the DB file path reaches the service from the ONE runtime seam that
 *   opened the store (`resolveRuntimeStorePaths`, honouring
 *   `VIBE_TAVERN_DB_PATH`) — pinned with an env override pointing OUTSIDE the
 *   data dir plus a decoy file at the data-dir default path: the extracted
 *   snapshot must carry the seeded key's row (the override DB), never the
 *   decoy bytes;
 * - the VT version comes from `getCurrentVersion()`;
 * - the two checkbox options pass through to the service unchanged;
 * - the download shape (content type, .vtbackup name, stream) is intact.
 *
 * Fixture rules per the testing skill: template-backed real store over an
 * explicit mkdtemp `vt-` root, no manual rm (the wrapper's TEMP sweep plus
 * the closeAllDbs sweep own cleanup), env mutation captured and restored in
 * afterAll (R9).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Database } from "bun:sqlite";
import { zipSync } from "fflate";
import { createRuntimeStore } from "../src/runtime/session/session-runtime-store.js";
import { getCurrentVersion } from "../src/server/updater.js";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { extractArchive } from "../src/server/archive-extract.js";
import { BACKUP_FORMAT_VERSION, type BackupManifest } from "../src/domain/backup/backup-manifest.js";
import { pendingRestoreMarkerPath, type PendingRestoreMarker } from "../src/domain/backup/restore-service.js";
import { __resetRestoreHoldForTests } from "../src/domain/backup/restore-hold.js";
import { pendingRestoreResultPath, type PendingRestoreResult } from "../src/server/pending-restore.js";
import { DomainError, isDomainError } from "../src/shared/errors.js";
import { strictTestDouble } from "./strict-test-double.js";
import type { StoreContainer } from "@vibe-tavern/db";

const API_KEY = "sk-vt-adapter-seed-KEY";
const DECOY_DB_BYTES = "decoy-not-the-live-database";

let dataRoot = "";
let dataDir = "";
let overriddenDbPath = "";
let stores: StoreContainer;
let adapter: BackupAdapter;
let originalDbPathEnv: string | undefined;

/** Drain the adapter's stream and round-trip it through the real extractor. */
async function extractDownload(stream: ReadableStream<Uint8Array>, label: string): Promise<string> {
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
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	const zipPath = join(dataRoot, "artifacts", `${label}.zip`);
	const extractDir = join(dataRoot, "artifacts", label);
	await mkdir(join(dataRoot, "artifacts"), { recursive: true });
	await writeFile(zipPath, bytes);
	await extractArchive(zipPath, extractDir);
	return extractDir;
}

function snapshotKey(extractDir: string): string | null {
	const sqlite = new Database(join(extractDir, "vibe-tavern.db"));
	try {
		const rows = sqlite.query("SELECT api_key FROM provider_profiles").all() as { api_key: string | null }[];
		expect(rows.length).toBe(1);
		return rows[0]?.api_key ?? null;
	} finally {
		sqlite.close();
	}
}

beforeAll(async () => {
	dataRoot = await mkdtemp(join(tmpdir(), "vt-backup-adapter-"));
	dataDir = join(dataRoot, "data");
	overriddenDbPath = join(dataRoot, "elsewhere", "vibe-tavern.db");
	await mkdir(dataDir, { recursive: true });

	// The seam pin: point the DB at a file OUTSIDE the data dir, exactly the
	// way a real install can via VIBE_TAVERN_DB_PATH (R9: captured + restored).
	originalDbPathEnv = process.env.VIBE_TAVERN_DB_PATH;
	process.env.VIBE_TAVERN_DB_PATH = overriddenDbPath;
	stores = await createRuntimeStore(dataDir);

	const provider = await stores.providers.create({
		name: "Adapter Seed Provider",
		providerPreset: "openai-compatible",
		endpoint: "https://api.example.com/v1",
		apiKey: API_KEY,
	});
	expect(provider.id.length).toBeGreaterThan(0);

	// A plain-text decoy at the data-dir default DB path: if the adapter (or
	// the service) recomputed join(dataDir, "vibe-tavern.db") instead of using
	// the runtime seam, the snapshot would be THIS file — no tables, no rows.
	await writeFile(join(dataDir, "vibe-tavern.db"), DECOY_DB_BYTES, "utf-8");
	// One included data-dir file so the archive carries a data entry too.
	await mkdir(join(dataDir, "characters"), { recursive: true });
	await writeFile(join(dataDir, "characters", "mira.json"), JSON.stringify({ name: "Mira" }), "utf-8");

	adapter = new BackupAdapter({ stores, dataDir });
});

afterAll(async () => {
	// R9: restore the captured original — and when it was ORIGINALLY unset,
	// DELETE the key: assigning undefined coerces to the literal string
	// "undefined", which every later createRuntimeStore caller in this shared
	// suite process would honour as a configured DB path (all downstream files
	// would then open ONE file named `undefined` — the cross-file poisoning
	// this file once caused in the full suite).
	if (originalDbPathEnv === undefined) {
		delete process.env.VIBE_TAVERN_DB_PATH;
	} else {
		process.env.VIBE_TAVERN_DB_PATH = originalDbPathEnv;
	}
	// No manual rm — the wrapper's TEMP sweep and the preload's closeAllDbs
	// sweep own the `vt-` root.
});

// The restore hold (RV-6) is process-global: a completed staging leaves it
// `staged` for the exit grace plus the lift margin, so every test starts
// from idle and the file ends clean.
beforeEach(() => {
	__resetRestoreHoldForTests();
});
afterEach(() => {
	__resetRestoreHoldForTests();
});
afterAll(() => {
	__resetRestoreHoldForTests();
});

describe("backup adapter slice", () => {
	it("creates a streaming download from the runtime seam with both checkboxes off", async () => {
		const created = await adapter.createBackup({ secretsIncluded: false, tracesIncluded: false });
		expect(created.contentType).toBe("application/zip");
		expect(created.suggestedFilename.endsWith(".vtbackup")).toBe(true);

		const extractDir = await extractDownload(created.archive, "off");
		const manifest = JSON.parse(await Bun.file(join(extractDir, "manifest.json")).text()) as BackupManifest;
		expect(manifest.formatVersion).toBe(BACKUP_FORMAT_VERSION);
		expect(manifest.kind).toBe("full");
		expect(manifest.vtVersion).toBe(getCurrentVersion());
		expect(manifest.secretsIncluded).toBe(false);
		expect(manifest.tracesIncluded).toBe(false);
		const paths = new Set(manifest.entries.map((entry) => entry.path));
		expect(paths.has("characters/mira.json")).toBe(true);
		expect(paths.has("vibe-tavern.db")).toBe(true);

		// The snapshot is the overridden seam DB — the SELECT succeeds (the
		// decoy is a plain-text file with no tables) and the key is nulled.
		expect(snapshotKey(extractDir)).toBeNull();
		const snapshotBytes = await readFile(join(extractDir, "vibe-tavern.db"));
		expect(snapshotBytes.byteLength).toBeGreaterThan(DECOY_DB_BYTES.length);
	});

	it("passes both checkbox options through to the service", async () => {
		const created = await adapter.createBackup({ secretsIncluded: true, tracesIncluded: true });
		expect(created.contentType).toBe("application/zip");

		const extractDir = await extractDownload(created.archive, "on");
		const manifest = JSON.parse(await Bun.file(join(extractDir, "manifest.json")).text()) as BackupManifest;
		expect(manifest.secretsIncluded).toBe(true);
		expect(manifest.tracesIncluded).toBe(true);
		expect(snapshotKey(extractDir)).toBe(API_KEY);
	});
});

/** Unwrap a caught rejection into its DomainError or fail the test. */
function expectDomainError(caught: unknown): DomainError {
	expect(caught).not.toBeNull();
	if (!isDomainError(caught)) throw new Error(`expected a DomainError, got: ${String(caught)}`);
	return caught;
}

/** Run an async call, resolve it into either its rejection or null. */
async function caughtRejection(run: () => Promise<unknown>): Promise<unknown> {
	try {
		await run();
	} catch (error) {
		return error;
	}
	return null;
}

describe("backup adapter upload slice (BR-4)", () => {
	it("starts an upload under the data dir's staging tree with a server-issued id", async () => {
		const started = await adapter.startBackupUpload();
		expect(started.uploadId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(started.stagingDir).toBe(join(dataDir, "backups", "staging", started.uploadId));
		expect(started.archivePath).toBe(join(started.stagingDir, "archive.vtbackup"));
		// The staging directory exists; no chunk has arrived, so no archive file.
		expect(await stat(started.stagingDir).then(
			(s) => s.isDirectory(),
			() => false,
		)).toBe(true);
		expect(await stat(started.archivePath).then(() => true, () => false)).toBe(false);
	});

	it("appends chunk bytes at the declared offset — the index is progress metadata only", async () => {
		const started = await adapter.startBackupUpload();
		const first = new TextEncoder().encode("chunk-one-bytes");
		const progress = await adapter.appendBackupUploadChunk({ uploadId: started.uploadId, index: 0, offset: 0, data: first });
		expect(progress.stagedBytes).toBe(first.byteLength);
		const second = new TextEncoder().encode("chunk-two-bytes");
		// A wrong (stale) INDEX with the RIGHT offset still lands — the offset
		// is the single position truth (the stage-A module's named decision).
		const afterSecond = await adapter.appendBackupUploadChunk({
			uploadId: started.uploadId,
			index: 99,
			offset: first.byteLength,
			data: second,
		});
		expect(afterSecond.stagedBytes).toBe(first.byteLength + second.byteLength);
		const onDisk = new Uint8Array(await readFile(started.archivePath));
		expect(onDisk.byteLength).toBe(first.byteLength + second.byteLength);
		expect(onDisk.slice(0, first.byteLength)).toEqual(first);
		expect(onDisk.slice(first.byteLength)).toEqual(second);
	});

	it("propagates the offset-mismatch rejection carrying the current size", async () => {
		const started = await adapter.startBackupUpload();
		const first = new TextEncoder().encode("only-chunk-so-far");
		await adapter.appendBackupUploadChunk({ uploadId: started.uploadId, index: 0, offset: 0, data: first });
		const late = new TextEncoder().encode("late-chunk");
		const caught = expectDomainError(
			await caughtRejection(() =>
				adapter.appendBackupUploadChunk({ uploadId: started.uploadId, index: 1, offset: first.byteLength + 50, data: late }),
			),
		);
		expect(caught.kind).toBe("Conflict");
		expect(caught.details?.reason).toBe("offset_mismatch");
		expect(caught.details?.currentSize).toBe(first.byteLength);
		expect(caught.details?.declaredOffset).toBe(first.byteLength + 50);
		// Nothing was appended.
		expect(new Uint8Array(await readFile(started.archivePath))).toEqual(first);
	});

	it("completes on matching size and SHA-256 and leaves the verified archive", async () => {
		const started = await adapter.startBackupUpload();
		const first = new TextEncoder().encode("complete-part-a-");
		const second = new TextEncoder().encode("complete-part-b");
		const bytes = new Uint8Array(first.byteLength + second.byteLength);
		bytes.set(first, 0);
		bytes.set(second, first.byteLength);
		await adapter.appendBackupUploadChunk({ uploadId: started.uploadId, index: 0, offset: 0, data: first });
		await adapter.appendBackupUploadChunk({ uploadId: started.uploadId, index: 1, offset: first.byteLength, data: second });
		const completed = await adapter.completeBackupUpload({
			uploadId: started.uploadId,
			size: bytes.byteLength,
			sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
		});
		expect(completed.uploadId).toBe(started.uploadId);
		expect(completed.archivePath).toBe(started.archivePath);
		expect(completed.size).toBe(bytes.byteLength);
		expect(completed.sha256).toBe(new Bun.CryptoHasher("sha256").update(bytes).digest("hex"));
		// The verified archive stays for validation (BR-5).
		expect(new Uint8Array(await readFile(completed.archivePath))).toEqual(bytes);
	});

	it("propagates the checksum-mismatch rejection and removes the staged upload", async () => {
		const started = await adapter.startBackupUpload();
		const data = new TextEncoder().encode("will-fail-verification");
		await adapter.appendBackupUploadChunk({ uploadId: started.uploadId, index: 0, offset: 0, data });
		const wrongBytes = new TextEncoder().encode("different-bytes-entirely!!");
		const caught = expectDomainError(
			await caughtRejection(() =>
				adapter.completeBackupUpload({
					uploadId: started.uploadId,
					size: data.byteLength,
					sha256: new Bun.CryptoHasher("sha256").update(wrongBytes).digest("hex"),
				}),
			),
		);
		expect(caught.kind).toBe("Unprocessable");
		expect(caught.details?.reason).toBe("checksum_mismatch");
		// A failed verification never leaves THIS staged upload behind (other
		// tests' completed uploads share this fixture's staging root by
		// design — the sweep contract is pinned in upload-staging.test.ts).
		expect(await stat(join(dataDir, "backups", "staging", started.uploadId)).then(() => true, () => false)).toBe(false);
	});
});

/** Stage bytes through the adapter's OWN upload slice — the exact production
 *  path a real restore client takes, so validation reads what BR-4 produced. */
async function stageBytesThroughAdapter(bytes: Uint8Array): Promise<string> {
	const started = await adapter.startBackupUpload();
	await adapter.appendBackupUploadChunk({ uploadId: started.uploadId, index: 0, offset: 0, data: bytes });
	await adapter.completeBackupUpload({
		uploadId: started.uploadId,
		size: bytes.byteLength,
		sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
	});
	return started.uploadId;
}

describe("backup adapter validate slice (BR-5)", () => {
	it("validates a service-built staged upload end-to-end and returns the preview with the staging facts", async () => {
		const created = await adapter.createBackup({ secretsIncluded: true, tracesIncluded: false });
		const extractDir = await extractDownload(created.archive, "validate-green");
		const archiveBytes = new Uint8Array(await readFile(join(dataRoot, "artifacts", "validate-green.zip")));

		const uploadId = await stageBytesThroughAdapter(archiveBytes);
		const validated = await adapter.validateBackupUpload({ uploadId });

		expect(validated.preview.vtVersion).toBe(getCurrentVersion());
		expect(typeof validated.preview.createdAt).toBe("string");
		expect(validated.preview.secretsIncluded).toBe(true);
		expect(validated.preview.tracesIncluded).toBe(false);
		expect(validated.preview.entityCounts.provider_profiles).toBe(1);
		expect(validated.preview.entityCounts.characters).toBe(0);
		const droppedPaths = validated.droppedEntries.map((entry) => entry.path);
		expect(droppedPaths).toContain("manifest.json");
		// The staging facts BR-6 reads: the extraction under THIS upload's dir,
		// kept staged after success.
		expect(validated.extractionDir).toBe(join(dataDir, "backups", "staging", uploadId, "extracted"));
		expect(validated.dbFile).toBe(join(validated.extractionDir, "vibe-tavern.db"));
		expect(validated.rootPrefix).toBe("");
		expect(await stat(validated.extractionDir).then((s) => s.isDirectory(), () => false)).toBe(true);
	});

	it("refuses an unknown upload as a NotFound with the stable reason", async () => {
		const caught = expectDomainError(
			await caughtRejection(() => adapter.validateBackupUpload({ uploadId: randomUUID() })),
		);
		expect(caught.kind).toBe("NotFound");
		expect(caught.details?.reason).toBe("unknown_upload");
	});

	it("refuses a staged archive whose schema is newer than the running install, carrying the running journal's true value", async () => {
		// The fabricated-newer fixture rides the LEGACY path (a bare zip of the
		// snapshot, no manifest): legacy detection reads the schema version from
		// the DB's own migration journal — the plan's legacy-input rule — so a
		// hand-inserted newer `created_at` must refuse through the adapter's
		// journal reader with BOTH sides of the comparison.
		const created = await adapter.createBackup({ secretsIncluded: false, tracesIncluded: false });
		const extractDir = await extractDownload(created.archive, "validate-fabricated");
		const greenDbBytes = new Uint8Array(await readFile(join(extractDir, "vibe-tavern.db")));
		const runningLast = (stores.db.$client
			.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
			.get() as { created_at: number }).created_at;
		const fabricatedAt = runningLast + 3_600_000;
		const fabricatedPath = join(dataRoot, "artifacts", "fabricated-newer.db");
		await writeFile(fabricatedPath, greenDbBytes);
		const writeDb = new Database(fabricatedPath);
		try {
			writeDb.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", ["fabricated-newer-adapter", fabricatedAt]);
		} finally {
			writeDb.close();
		}
		const fabricatedBytes = new Uint8Array(await readFile(fabricatedPath));
		const legacyArchive = zipSync({ "vibe-tavern.db": fabricatedBytes });

		const uploadId = await stageBytesThroughAdapter(legacyArchive);
		const caught = expectDomainError(
			await caughtRejection(() => adapter.validateBackupUpload({ uploadId })),
		);
		expect(caught.kind).toBe("Unprocessable");
		expect(caught.details?.reason).toBe("schema_newer");
		expect(caught.details?.backupLastMigrationCreatedAt).toBe(fabricatedAt);
		// The running side of the comparison is the ADAPTER's journal reader's
		// value — the true running journal, not a constant or zero.
		expect(caught.details?.runningLastMigrationCreatedAt).toBe(runningLast);
	});
});

describe("backup adapter restore slice (BR-6 + BR-8)", () => {
	it("refuses an unsupported mode before anything else, through the adapter", async () => {
		// Hostile input: the wire schema's enum is what a real client hits;
		// this cast is the attack input that reaches the domain's own gate.
		// (`merge` is a real mode since BR-8 — the attack is a mode neither
		// stager implements.)
		const caught = expectDomainError(
			await caughtRejection(() => adapter.restoreBackup({ uploadId: randomUUID(), mode: "overwrite-everything" as "replace" })),
		);
		expect(caught.details?.reason).toBe("unsupported_restore_mode");
	});

	it("refuses a merge without its conflict choice with the stable reason (BR-8)", async () => {
		const caught = expectDomainError(
			await caughtRejection(() => adapter.restoreBackup({ uploadId: randomUUID(), mode: "merge" })),
		);
		expect(caught.details?.reason).toBe("missing_conflict_policy");
	});

	it("refuses a replace carrying a conflict choice instead of dropping it (BR-8)", async () => {
		// The wire field is optional for the merge mode's sake; a replace body
		// with a choice is contradictory input — a named refusal, never a
		// silently discarded value.
		const caught = expectDomainError(
			await caughtRejection(() => adapter.restoreBackup({ uploadId: randomUUID(), mode: "replace", conflictPolicy: "keep-both" })),
		);
		expect(caught.details?.reason).toBe("conflict_policy_on_replace");
	});

	it("refuses an unknown upload as NotFound with the stable reason", async () => {
		const caught = expectDomainError(
			await caughtRejection(() => adapter.restoreBackup({ uploadId: randomUUID(), mode: "replace" })),
		);
		expect(caught.kind).toBe("NotFound");
		expect(caught.details?.reason).toBe("unknown_upload");
	});

	it("applies a zero-conflict merge with the interface's keep-current body (RV-0)", async () => {
		// The closing review's finding F, at the real boundary: the ordinary
		// interface path — a merge whose preview has NO conflicts — used to be
		// refused with `missing_conflict_policy` before staging, because the
		// block omitted the field and the adapter demanded it. Since RV-0 the
		// block ALWAYS sends its keep-current default for a merge (a
		// conflict-free merge has nothing to resolve, so the choice cannot
		// matter); the REAL adapter must apply that exact body. This fixture IS
		// a zero-conflict merge: the archive was created from THIS install, so
		// the analysis finds only identical rows. BR-13c: the merge applies
		// live — no restart (`restartRequired: false`), no marker, and the
		// outcome is recorded for the status read.
		const created = await adapter.createBackup({ secretsIncluded: false, tracesIncluded: false });
		await extractDownload(created.archive, "merge-zero-conflict");
		const archiveBytes = new Uint8Array(await readFile(join(dataRoot, "artifacts", "merge-zero-conflict.zip")));
		const uploadId = await stageBytesThroughAdapter(archiveBytes);

		const answer = await adapter.restoreBackup({ uploadId, mode: "merge", conflictPolicy: "keep-current" });
		expect(answer.restartRequired).toBe(false);
		expect(answer.mode).toBe("merge");
		// The choice rides through unchanged — keep-current over an
		// all-identical analysis changes nothing, and the answer says so.
		if (!("conflictPolicy" in answer)) throw new Error("the merge answer came back without its conflict policy");
		expect(answer.conflictPolicy).toBe("keep-current");
		// The live merge wrote no marker: the next start is an ordinary one.
		expect(await Bun.file(pendingRestoreMarkerPath(dataDir)).exists()).toBe(false);
		// The outcome is recorded, in the status route's shape: applied, the
		// merge mode, the echoed choice in the accounting.
		const outcome = await adapter.readRestoreStatus();
		expect(outcome?.status).toBe("applied");
		expect(outcome?.mode).toBe("merge");
		expect(outcome?.mergeAccounting?.conflictPolicy).toBe("keep-current");
		// The fixture's data dir is shared across this describe's tests: the
		// record goes so the outcome test below reads its own "null before
		// any swap" state, exactly as it did when a merge wrote no record.
		await rm(pendingRestoreResultPath(dataDir), { force: true });
	});

	it("stages a validated upload for the restart swap and answers restartRequired", async () => {
		const created = await adapter.createBackup({ secretsIncluded: true, tracesIncluded: true });
		const extractDir = await extractDownload(created.archive, "restore-stage");
		const archiveBytes = new Uint8Array(await readFile(join(dataRoot, "artifacts", "restore-stage.zip")));
		const uploadId = await stageBytesThroughAdapter(archiveBytes);

		const staged = await adapter.restoreBackup({ uploadId, mode: "replace" });
		expect(staged.restartRequired).toBe(true);
		expect(staged.mode).toBe("replace");
		expect(staged.restorePointName).toMatch(/^pre-restore-.+\.vtbackup$/);
		expect(staged.nonce.length).toBeGreaterThan(0);
		expect(staged.removedByRetention).toEqual([]);

		// The marker the startup hook consumes, written by the staging this
		// adapter call drove — naming this upload, the complete restore point,
		// and the kept extraction the swap will read.
		const marker = JSON.parse(await Bun.file(pendingRestoreMarkerPath(dataDir)).text()) as PendingRestoreMarker;
		expect(marker.uploadId).toBe(uploadId);
		expect(marker.mode).toBe("replace");
		expect(marker.kind).toBe("full");
		expect(marker.restorePoint).toBe(staged.restorePointName);
		expect(await stat(join(dataDir, ...marker.extractionDir.split("/"))).then(
			(s) => s.isDirectory(),
			() => false,
		)).toBe(true);
	});

	it("stages a listed archive with a verified restore point built from the runtime-seam DB (RV-4)", async () => {
		// A REAL archive of THIS install (the override DB — the decoy at the
		// data-dir default path would fail this pin if the adapter recomputed
		// the DB path instead of resolveRuntimeStorePaths), placed directly in
		// backups/ — the archives-list source.
		await mkdir(join(dataDir, "backups"), { recursive: true });
		const created = await adapter.createBackup({ secretsIncluded: true, tracesIncluded: true });
		await extractDownload(created.archive, "listed-restore-source");
		const archiveBytes = new Uint8Array(await readFile(join(dataRoot, "artifacts", "listed-restore-source.zip")));
		const archiveName = "auto-2026-05-01T00-00-00-000Z.vtbackup";
		await writeFile(join(dataDir, "backups", archiveName), archiveBytes);

		const staged = await adapter.restoreBackupArchive({ name: archiveName });
		expect(staged.restartRequired).toBe(true);
		expect(staged.name).toBe(archiveName);
		expect(staged.kind).toBe("full");
		expect(typeof staged.createdAt).toBe("string");

		// The marker: the healthy form — the restore point named, NO origin —
		// naming the archive it was staged from; the staged extraction
		// survives for the swap hook.
		const marker = JSON.parse(await Bun.file(pendingRestoreMarkerPath(dataDir)).text()) as PendingRestoreMarker;
		expect(marker.mode).toBe("replace");
		expect(marker.uploadId.length).toBeGreaterThan(0);
		expect(marker.sourceArchive).toBe(archiveName);
		expect(marker.origin).toBeUndefined();
		expect(marker.restorePoint).toMatch(/^pre-restore-.+\.vtbackup$/);
		const restorePointName = marker.restorePoint;
		if (restorePointName === null) throw new Error("the healthy staging's marker carries no restore point");
		expect(await stat(join(dataDir, ...marker.extractionDir.split("/"))).then((s) => s.isDirectory(), () => false)).toBe(true);

		// The restore point was verified from the REAL seam DB: its snapshot
		// carries the override DB's seeded key (the decoy would fail here).
		const restorePointPath = join(dataDir, "backups", restorePointName);
		expect(await stat(restorePointPath).then(() => true, () => false)).toBe(true);
		const zipPath = join(dataRoot, "artifacts", "listed-restore-point.zip");
		const restorePointDir = join(dataRoot, "artifacts", "listed-restore-point");
		await writeFile(zipPath, new Uint8Array(await readFile(restorePointPath)));
		await extractArchive(zipPath, restorePointDir);
		expect(snapshotKey(restorePointDir)).toBe(API_KEY);
	});

	it("reads the last swap's outcome: null before any swap, verbatim once recorded, null when unreadable", async () => {
		// Nothing has recorded an outcome in this fixture: a REPLACE's staging
		// alone never writes a result file — only the start-up swap does —
		// and the live merge's own record was removed by the merge test above
		// (BR-13c: a merge records its outcome itself, without any swap at a
		// next start).
		expect(await adapter.readRestoreStatus()).toBeNull();

		// A recorded applied outcome reads back verbatim.
		const recorded: PendingRestoreResult = {
			resultVersion: 1,
			status: "applied",
			mode: "replace",
			nonce: "nonce-restore-slice",
			restorePoint: "pre-restore-2026-12-04T12-00-00-000Z.vtbackup",
			reason: null,
			detail: null,
			movedAsideDir: "replaced-2026-12-04T12-00-00-000Z",
			appliedCount: 4,
			finishedAt: "2026-12-04T12:10:00.000Z",
		};
		await Bun.write(pendingRestoreResultPath(dataDir), `${JSON.stringify(recorded, null, 2)}\n`);
		expect(await adapter.readRestoreStatus()).toEqual(recorded);

		// An unreadable file is no recorded outcome (the hook owns the shape;
		// the safe reading is "nothing to show").
		await Bun.write(pendingRestoreResultPath(dataDir), "{ not json");
		expect(await adapter.readRestoreStatus()).toBeNull();
	});
});

describe("BackupAdapter.refuseMergeWhileBusy (BR-13b) — the named refusal the merge gate will use", () => {
	// The refusal's deps are handed in per construction (the isBusy seam), so
	// these adapters need no store and no data dir — the busy answer is the
	// only member the method touches (the strict double throws loudly if a
	// future edit ever reaches the store here).
	function adapterWith(isBusy?: () => boolean): BackupAdapter {
		return new BackupAdapter({ stores: strictTestDouble<StoreContainer>({}, "BackupAdapter (merge-busy refusal)"), dataDir: "unused", isBusy });
	}

	it("throws the Conflict with reason merge_while_busy and its sentence while the busy answer says work is in flight", () => {
		const adapter = adapterWith(() => true);
		let refusal: unknown = null;
		try {
			adapter.refuseMergeWhileBusy();
		} catch (error) {
			refusal = error;
		}
		expect(isDomainError(refusal)).toBe(true);
		const named = refusal as DomainError;
		expect(named.kind).toBe("Conflict");
		expect(named.details?.reason).toBe(BackupAdapter.MERGE_WHILE_BUSY);
		expect(named.message).toBe("A generation or a run is in progress. Wait for it to finish, then merge the backup.");
	});

	it("is a no-op on a quiet server — the refusal must never fire without work in flight", () => {
		expect(() => adapterWith(() => false).refuseMergeWhileBusy()).not.toThrow();
	});

	it("is a no-op when no busy answer is wired — an unwired seam never refuses", () => {
		expect(() => adapterWith(undefined).refuseMergeWhileBusy()).not.toThrow();
	});
});
