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
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdir, mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createRuntimeStore } from "../src/runtime/session/session-runtime-store.js";
import { getCurrentVersion } from "../src/server/updater.js";
import { BackupAdapter } from "../src/api/adapters/backup-adapter.js";
import { extractArchive } from "../src/server/archive-extract.js";
import { BACKUP_FORMAT_VERSION, type BackupManifest } from "../src/domain/backup/backup-manifest.js";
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
