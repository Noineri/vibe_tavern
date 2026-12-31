/**
 * DS-6_inventory — the copy inventory (`domain/data-directory/copy-inventory.ts`)
 * over disposable synthetic roots: the row's self-check — synthetic keys, vault,
 * mobile token, caches, archives, prior installs and space limits — plus the
 * plan's own refusal families (unmappable paths, insufficient capacity,
 * unsupported individual file sizes, the unknown-archive refusal) and the
 * corrections' facts pinned literally: the library stamp rides both modes, the
 * fresh-install seed never travels, `.tmp-` never travels, the access material
 * excludes at ANY depth inside a prior-install tree, and the selection records
 * never appear because they live outside the walked library.
 *
 * The worlds are plain-file trees (the walk only lstats — no database is
 * opened), each under its own `vt-ds6-copy-` mkdtemp root; the archives are
 * real zips built with fflate (the backup create side's own library) carrying
 * real manifests the ONE parser accepts. The reserved-name fixtures plant
 * through the `\\?\` prefix on Windows — the only spelling Win32 does not
 * normalize — and directly on POSIX, where the name is legal but the
 * Windows-destination rule still refuses it. No env mutations, no sleeps, no
 * registry resets; the source tree is snapshotted before and after every
 * answer to pin the unit's own discipline: the inventory never writes.
 */
import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, stat, statfs, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { zipSync } from "fflate";
import {
	buildCopyInventory,
	type CopyInventory,
	type CopyInventoryInput,
	type CopyInventoryRefusal,
} from "../src/domain/data-directory/copy-inventory.js";
// The copy vocabulary moved to the ONE walk (copy-walk.ts, extracted at
// DS-7) — the classification, the travels rule and the Windows name rule
// are imported from their one home.
import {
	classifyCopyPath,
	copyCategoryTravels,
	isUnmappableWindowsPath,
	type CopyMode,
} from "../src/domain/data-directory/copy-walk.js";
import { STAGING_SPACE_MARGIN_BYTES, statFreeBytes, type StatFreeBytes } from "../src/domain/backup/storage-errors.js";

const STAMP_FILE = ".vibe-tavern-library-stamp.json";
const SEED_FILE = ".vibe-tavern-fresh-install.json";
const DB_FILE = "vibe-tavern.db";
const WAL_FILE = "vibe-tavern.db-wal";
const SHM_FILE = "vibe-tavern.db-shm";
const REPLACED = "replaced-2026-12-01T10-00-00-000Z";
const MERGE_ASIDE = "replaced-by-merge-2026-12-03T10-00-00-000Z";

/** One disposable world: a source data dir under its own root. */
interface World {
	readonly root: string;
	readonly dataDir: string;
	readonly destination: string;
}

async function freshWorld(prefix: string): Promise<World> {
	const root = await mkdtemp(join(tmpdir(), `vt-ds6-copy-${prefix}-`));
	const dataDir = join(root, "data");
	await mkdir(dataDir, { recursive: true });
	return { root, dataDir, destination: join(root, "destination") };
}

async function put(dir: string, relative: string, bytes: string): Promise<number> {
	const path = join(dir, ...relative.split("/"));
	await mkdir(dirname(path), { recursive: true });
	await Bun.write(path, bytes);
	return bytes.length;
}

async function sizeOf(dir: string, relative: string): Promise<number> {
	return (await stat(join(dir, ...relative.split("/")))).size;
}

/** A well-formed v1 manifest for the given packed entries (the create side's
 *  own shape — the ONE parser must accept it). */
function manifestFor(entries: readonly { path: string; bytes: Uint8Array }[]): Uint8Array {
	return Buffer.from(
		JSON.stringify({
			formatVersion: 1,
			kind: "full",
			vtVersion: "1.5.2-test",
			lastMigrationCreatedAt: null,
			appliedMigrationCount: 0,
			createdAt: "2026-12-26T00:00:00.000Z",
			sourcePlatform: process.platform,
			secretsIncluded: true,
			tracesIncluded: true,
			entries: entries.map((entry) => ({
				path: entry.path,
				size: entry.bytes.byteLength,
				sha256: createHash("sha256").update(entry.bytes).digest("hex"),
			})),
			skippedEntries: [],
		}),
	);
}

/** Write a real `.vtbackup` zip whose manifest lists exactly the packed
 *  entries — the shape the create side writes and the verification accepts. */
async function writeArchive(path: string, entries: readonly { path: string; bytes: Uint8Array }[]): Promise<void> {
	const files: Record<string, Uint8Array> = { "manifest.json": manifestFor(entries) };
	for (const entry of entries) files[entry.path] = entry.bytes;
	await Bun.write(path, Buffer.from(zipSync(files)));
}

function inputFor(world: World, mode: CopyMode, overrides: Partial<CopyInventoryInput> = {}): CopyInventoryInput {
	return {
		dataDir: world.dataDir,
		mode,
		liveDbPath: join(world.dataDir, DB_FILE),
		destinationPath: world.destination,
		...overrides,
	};
}

function okOf(answer: CopyInventory): Extract<CopyInventory, { kind: "ok" }> {
	if (answer.kind !== "ok") throw new Error(`expected an ok inventory; got ${answer.kind} (${JSON.stringify(answer)})`);
	return answer;
}

// Narrowing helpers — each overload hands its call site the refusal member's
// own facts (offenders, bytes, capacity numbers), never the whole union.
function refusalOf(answer: CopyInventory, reason: "unmappable_path"): Extract<CopyInventoryRefusal, { reason: "unmappable_path" }>;
function refusalOf(answer: CopyInventory, reason: "oversized_file"): Extract<CopyInventoryRefusal, { reason: "oversized_file" }>;
function refusalOf(
	answer: CopyInventory,
	reason: "unrecognized_backup_file" | "unverifiable_backup_archive" | "backup_archive_access_material",
): Extract<CopyInventoryRefusal, { reason: "unrecognized_backup_file" | "unverifiable_backup_archive" | "backup_archive_access_material" }>;
function refusalOf(answer: CopyInventory, reason: "insufficient_capacity"): Extract<CopyInventoryRefusal, { reason: "insufficient_capacity" }>;
function refusalOf(answer: CopyInventory, reason: string): CopyInventoryRefusal {
	if (answer.kind !== "refused" || answer.reason !== reason) {
		throw new Error(`expected a ${reason} refusal; got ${JSON.stringify(answer)}`);
	}
	return answer;
}

/** The source tree's whole shape — names, sizes and modification times: what
 *  "the inventory never writes" is pinned against. */
async function treeSnapshot(dir: string, prefix = ""): Promise<Record<string, { size: number; mtimeMs: number }>> {
	const out: Record<string, { size: number; mtimeMs: number }> = {};
	for (const name of (await readdir(join(dir, ...prefix.split("/").filter(Boolean)))).sort()) {
		const path = join(dir, ...prefix.split("/").filter(Boolean), name);
		const entryStat = await lstat(path);
		if (entryStat.isDirectory()) Object.assign(out, await treeSnapshot(dir, prefix === "" ? name : `${prefix}/${name}`));
		else out[prefix === "" ? name : `${prefix}/${name}`] = { size: entryStat.size, mtimeMs: entryStat.mtimeMs };
	}
	return out;
}

/** Plant a file whose name Win32 refuses to create through the normal API —
 *  the `\\?\` prefix on Windows, a direct write on POSIX (legal there, refused
 *  by the Windows-destination rule all the same). Returns the delete path. */
async function plantUnfriendlyName(dir: string, name: string, bytes: string): Promise<string> {
	if (process.platform === "win32") {
		const longPath = `\\\\?\\${resolve(join(dir, name))}`;
		writeFileSync(longPath, bytes);
		return longPath;
	}
	await Bun.write(join(dir, name), bytes);
	return join(dir, name);
}

// ─── The pure classifier table ────────────────────────────────────────────────

describe("classifyCopyPath — the one classification of a walked path", () => {
	const rootLiveDb = "vibe-tavern.db";

	it("classifies the library stamp as content — it travels deliberately in BOTH modes", () => {
		expect(classifyCopyPath(STAMP_FILE, rootLiveDb, false)).toBe("content");
		expect(copyCategoryTravels(classifyCopyPath(STAMP_FILE, rootLiveDb, false), "portable")).toBe(true);
	});

	it("never travels: the fresh-install seed and the atomic-write temps, at any depth", () => {
		expect(classifyCopyPath(SEED_FILE, rootLiveDb, false)).toBe("package-marker");
		expect(classifyCopyPath(`backups/${REPLACED}/${SEED_FILE}`, rootLiveDb, false)).toBe("package-marker");
		expect(classifyCopyPath(".tmp-mid-write", rootLiveDb, false)).toBe("temp-write");
		expect(classifyCopyPath(`characters/${REPLACED}/.tmp-123`, rootLiveDb, false)).toBe("temp-write");
		expect(copyCategoryTravels("package-marker", "portable")).toBe(false);
		expect(copyCategoryTravels("package-marker", "same-pc")).toBe(false);
		expect(copyCategoryTravels("temp-write", "same-pc")).toBe(false);
	});

	it("classifies the access material — vault and mobile token — at the root AND inside a prior-install tree", () => {
		expect(classifyCopyPath("local-provider-auth/host-id", rootLiveDb, false)).toBe("access-state");
		expect(classifyCopyPath("local-provider-auth/registration-0.json", rootLiveDb, false)).toBe("access-state");
		expect(classifyCopyPath("mobile-access.json", rootLiveDb, false)).toBe("access-state");
		expect(classifyCopyPath(`backups/${REPLACED}/local-provider-auth/host-id`, rootLiveDb, false)).toBe("access-state");
		expect(classifyCopyPath(`backups/${REPLACED}/mobile-access.json`, rootLiveDb, false)).toBe("access-state");
		expect(classifyCopyPath(`backups/${REPLACED}/backups/${REPLACED}/local-provider-auth/x.json`, rootLiveDb, false)).toBe("access-state");
		expect(copyCategoryTravels("access-state", "portable")).toBe(false);
		expect(copyCategoryTravels("access-state", "same-pc")).toBe(true);
	});

	it("folds case exactly where the filesystem does", () => {
		expect(classifyCopyPath("Local-Provider-Auth/host-id", rootLiveDb, true)).toBe("access-state");
		expect(classifyCopyPath("Mobile-Access.json", rootLiveDb, true)).toBe("access-state");
		// POSIX: a case-variant is a genuinely different name — content.
		expect(classifyCopyPath("Local-Provider-Auth/host-id", rootLiveDb, false)).toBe("content");
	});

	it("classifies the live DB trio by RESOLVED path — a renamed DB is live, a nested prior-install DB is content", () => {
		expect(classifyCopyPath(DB_FILE, "custom.db", false)).toBe("content");
		expect(classifyCopyPath("custom.db", "custom.db", false)).toBe("live-db");
		expect(classifyCopyPath("custom.db-wal", "custom.db", false)).toBe("live-db");
		expect(classifyCopyPath("custom.db-shm", "custom.db", false)).toBe("live-db");
		expect(classifyCopyPath(DB_FILE, null, false)).toBe("content");
		// The prior-install tree's own database rides as ordinary content.
		expect(classifyCopyPath(`backups/${REPLACED}/${DB_FILE}`, rootLiveDb, false)).toBe("content");
		expect(classifyCopyPath(`backups/${REPLACED}/${WAL_FILE}`, rootLiveDb, false)).toBe("content");
	});

	it("classifies the re-downloadable model caches at the data root — they ride both modes", () => {
		expect(classifyCopyPath("kokoro-model-cache/model.bin", rootLiveDb, false)).toBe("cache");
		expect(classifyCopyPath("whisper-model-cache/model.bin", rootLiveDb, false)).toBe("cache");
		expect(copyCategoryTravels("cache", "portable")).toBe(true);
		expect(copyCategoryTravels("cache", "same-pc")).toBe(true);
		// A same-named folder deeper in the tree is content, not the root cache.
		expect(classifyCopyPath(`backups/${REPLACED}/kokoro-model-cache/model.bin`, rootLiveDb, false)).toBe("content");
	});

	it("leaves everything else — logs, media, themes, backups — as content", () => {
		expect(classifyCopyPath("logs/app.log", rootLiveDb, false)).toBe("content");
		expect(classifyCopyPath("characters/char-1/avatar.png", rootLiveDb, false)).toBe("content");
		expect(classifyCopyPath("backups/pre-update-1.5.1.db", rootLiveDb, false)).toBe("content");
		expect(classifyCopyPath("themes/dark.css", rootLiveDb, false)).toBe("content");
	});
});

// ─── The unmappable-name rule ─────────────────────────────────────────────────

describe("isUnmappableWindowsPath — the destination cannot hold this name", () => {
	it("refuses the reserved device names, with or without an extension", () => {
		expect(isUnmappableWindowsPath("con.txt")).toBe(true);
		expect(isUnmappableWindowsPath("CON")).toBe(true);
		expect(isUnmappableWindowsPath("aux.bak")).toBe(true);
		expect(isUnmappableWindowsPath("nul")).toBe(true);
		expect(isUnmappableWindowsPath("com9/image.png")).toBe(true);
		expect(isUnmappableWindowsPath("deep/lpt1.log")).toBe(true);
	});

	it("refuses characters Windows file names cannot hold, and names Win32 would shorten", () => {
		expect(isUnmappableWindowsPath("a<b.txt")).toBe(true);
		expect(isUnmappableWindowsPath('a"b.txt')).toBe(true);
		expect(isUnmappableWindowsPath("a|b.txt")).toBe(true);
		expect(isUnmappableWindowsPath("a?b.txt")).toBe(true);
		expect(isUnmappableWindowsPath("a*b.txt")).toBe(true);
		expect(isUnmappableWindowsPath("a:b.txt")).toBe(true);
		expect(isUnmappableWindowsPath("trailing.")).toBe(true);
		expect(isUnmappableWindowsPath("trailing ")).toBe(true);
	});

	it("accepts the names the app itself writes", () => {
		expect(isUnmappableWindowsPath("notes.txt")).toBe(false);
		expect(isUnmappableWindowsPath("characters/char-1/avatar.png")).toBe(false);
		expect(isUnmappableWindowsPath("com10.txt")).toBe(false);
		expect(isUnmappableWindowsPath("lpt10.txt")).toBe(false);
		expect(isUnmappableWindowsPath("conne.txt")).toBe(false);
		expect(isUnmappableWindowsPath(STAMP_FILE)).toBe(false);
		expect(isUnmappableWindowsPath("backups/pre-update-1.5.1.db")).toBe(false);
	});
});

// ─── The walk: the same-PC mode carries the complete settled data directory ───

describe("buildCopyInventory — the same-PC mode", () => {
	it("accounts for every file and secret category, and carries machine-local access state", async () => {
		const world = await freshWorld("samepc");
		await put(world.dataDir, DB_FILE, "x".repeat(100));
		await put(world.dataDir, WAL_FILE, "y".repeat(40));
		await put(world.dataDir, SHM_FILE, "z".repeat(32));
		await put(world.dataDir, STAMP_FILE, "s".repeat(50));
		await put(world.dataDir, SEED_FILE, "f".repeat(60));
		await put(world.dataDir, ".tmp-mid-write.bin", "t".repeat(10));
		await put(world.dataDir, "mobile-access.json", "m".repeat(20));
		const vaultA = await put(world.dataDir, "local-provider-auth/host-id", "h".repeat(12));
		const vaultB = await put(world.dataDir, "local-provider-auth/registration-0.json", "r".repeat(30));
		const avatar = await put(world.dataDir, "characters/char-1/avatar.png", "p".repeat(80));
		const theme = await put(world.dataDir, "themes/dark.css", "c".repeat(40));
		const log = await put(world.dataDir, "logs/app.log", "l".repeat(25));
		const cache = await put(world.dataDir, "kokoro-model-cache/model.bin", "k".repeat(70));
		const preUpdate = await put(world.dataDir, "backups/pre-update-1.5.1.db", "d".repeat(55));
		const priorDb = await put(world.dataDir, `backups/${REPLACED}/${DB_FILE}`, "o".repeat(90));
		const priorToken = await put(world.dataDir, `backups/${REPLACED}/mobile-access.json`, "m".repeat(20));
		const priorVault = await put(world.dataDir, `backups/${REPLACED}/local-provider-auth/host-id`, "h".repeat(12));
		await writeArchive(join(world.dataDir, "backups", "keep.vtbackup"), [{ path: DB_FILE, bytes: new Uint8Array(8) }]);
		const keepArchive = await sizeOf(world.dataDir, "backups/keep.vtbackup");

		const answer = okOf(await buildCopyInventory(inputFor(world, "same-pc")));
		expect(answer.mode).toBe("same-pc");
		// Every category is accounted: nothing silently omitted.
		expect(answer.categories["live-db"].files).toBe(3);
		expect(answer.categories["live-db"].bytes).toBe(100 + 40 + 32);
		expect(answer.categories["package-marker"].files).toBe(1);
		expect(answer.categories["temp-write"].files).toBe(1);
		expect(answer.categories["access-state"].files).toBe(5);
		expect(answer.categories["access-state"].bytes).toBe(vaultA + vaultB + 20 + priorToken + priorVault);
		expect(answer.categories["cache"].files).toBe(1);
		expect(answer.categories["cache"].bytes).toBe(cache);
		expect(answer.categories["content"].files).toBe(7);
		expect(answer.categories["content"].bytes).toBe(50 + avatar + theme + log + preUpdate + priorDb + keepArchive);
		// The same-PC copy carries machine-local access state with the content.
		expect(answer.includedFiles).toBe(answer.categories["content"].files + answer.categories["cache"].files + answer.categories["access-state"].files);
		expect(answer.includedBytes).toBe(answer.categories["content"].bytes + answer.categories["cache"].bytes + answer.categories["access-state"].bytes);
		// The live database rides as a snapshot, never as raw sidecars.
		expect(answer.database.dbBytes).toBe(100);
		expect(answer.database.walBytes).toBe(40);
		expect(answer.database.snapshotWorkspaceBytes).toBe(140);
		expect(answer.database.apiKeys).toBe("carried");
		expect(answer.database.oauthPairings).toBe("carried");
		// Needed bytes: the carried files, the snapshot workspace, the margin.
		expect(answer.neededBytes).toBe(answer.includedBytes + 140 + STAGING_SPACE_MARGIN_BYTES);
		expect(answer.programPayloadBytes).toBe(0);
		expect(answer.skipped).toEqual([]);
	});

	it("adds the optional program payload to the needed bytes", async () => {
		const world = await freshWorld("payload");
		await put(world.dataDir, DB_FILE, "x".repeat(100));
		const without = okOf(await buildCopyInventory(inputFor(world, "portable")));
		const withPayload = okOf(await buildCopyInventory(inputFor(world, "portable", { programPayloadBytes: 5000 })));
		expect(withPayload.programPayloadBytes).toBe(5000);
		expect(withPayload.neededBytes).toBe(without.neededBytes + 5000);
	});

	it("accounts a live DB outside the data dir through its own workspace", async () => {
		const world = await freshWorld("outsidedb");
		await put(world.dataDir, STAMP_FILE, "s".repeat(10));
		const outsideDb = join(world.root, "elsewhere", DB_FILE);
		await Bun.write(outsideDb, "x".repeat(70));
		await Bun.write(`${outsideDb}-wal`, "y".repeat(30));
		const answer = okOf(await buildCopyInventory(inputFor(world, "same-pc", { liveDbPath: outsideDb })));
		expect(answer.database.dbBytes).toBe(70);
		expect(answer.database.walBytes).toBe(30);
		expect(answer.categories["live-db"].files).toBe(0);
		expect(answer.neededBytes).toBe(answer.includedBytes + 100 + STAGING_SPACE_MARGIN_BYTES);
	});

	it("records links and other non-regular entries, never following them", async () => {
		const world = await freshWorld("links");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await mkdir(join(world.dataDir, "linked-target"));
		await symlink(join(world.dataDir, "linked-target"), join(world.dataDir, "themes-link"), process.platform === "win32" ? "junction" : "dir");
		const answer = okOf(await buildCopyInventory(inputFor(world, "portable")));
		expect(answer.categories["non-regular"].files).toBe(1);
		expect(answer.skipped).toHaveLength(1);
		expect(answer.skipped[0]?.path).toBe("themes-link");
		expect(answer.includedFiles).toBe(0);
	});
});

// ─── The walk: the portable mode's exclusions and verifications ────────────────

describe("buildCopyInventory — the portable mode's exclusions", () => {
	it("excludes the vault, the mobile token and the seed at every depth, and carries caches and the stamp", async () => {
		const world = await freshWorld("portable");
		await put(world.dataDir, DB_FILE, "x".repeat(100));
		await put(world.dataDir, WAL_FILE, "y".repeat(40));
		await put(world.dataDir, SHM_FILE, "z".repeat(32));
		const stamp = await put(world.dataDir, STAMP_FILE, "s".repeat(50));
		await put(world.dataDir, SEED_FILE, "f".repeat(60));
		await put(world.dataDir, ".tmp-mid-write.bin", "t".repeat(10));
		await put(world.dataDir, "mobile-access.json", "m".repeat(20));
		await put(world.dataDir, "local-provider-auth/host-id", "h".repeat(12));
		const avatar = await put(world.dataDir, "characters/char-1/avatar.png", "p".repeat(80));
		const cache = await put(world.dataDir, "kokoro-model-cache/model.bin", "k".repeat(70));
		const priorDb = await put(world.dataDir, `backups/${REPLACED}/${DB_FILE}`, "o".repeat(90));
		await put(world.dataDir, `backups/${REPLACED}/mobile-access.json`, "m".repeat(20));
		await put(world.dataDir, `backups/${REPLACED}/local-provider-auth/host-id`, "h".repeat(12));
		await writeArchive(join(world.dataDir, "backups", "keep.vtbackup"), [{ path: DB_FILE, bytes: new Uint8Array(8) }]);
		const keepArchive = await sizeOf(world.dataDir, "backups/keep.vtbackup");

		const answer = okOf(await buildCopyInventory(inputFor(world, "portable")));
		expect(answer.categories["access-state"].files).toBe(4);
		// Access state never rides the portable clone; caches and the stamp do.
		expect(answer.includedFiles).toBe(answer.categories["content"].files + answer.categories["cache"].files);
		expect(answer.includedBytes).toBe(stamp + avatar + cache + priorDb + keepArchive);
		// The clone's database carries API keys but disconnects OAuth pairings.
		expect(answer.database.apiKeys).toBe("carried");
		expect(answer.database.oauthPairings).toBe("disconnected");
		expect(answer.neededBytes).toBe(answer.includedBytes + 140 + STAGING_SPACE_MARGIN_BYTES);
	});

	it("carries a prior-install tree whole in the same-PC mode", async () => {
		const world = await freshWorld("prior-samepc");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await put(world.dataDir, `backups/${MERGE_ASIDE}/local-provider-auth/host-id`, "h".repeat(12));
		await put(world.dataDir, `backups/${MERGE_ASIDE}/backups/mystery.bin`, "m".repeat(15));
		const answer = okOf(await buildCopyInventory(inputFor(world, "same-pc")));
		expect(answer.categories["access-state"].files).toBe(1);
		expect(answer.categories["content"].bytes).toBe(15);
	});

	it("carries an unknown file in the backups folder in the same-PC mode — no verification there", async () => {
		const world = await freshWorld("unknown-samepc");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await put(world.dataDir, "backups/mystery.zip", "z".repeat(15));
		const answer = okOf(await buildCopyInventory(inputFor(world, "same-pc")));
		expect(answer.categories["content"].bytes).toBe(15);
	});

	it("does not treat a user folder named backups as app territory", async () => {
		const world = await freshWorld("user-backups");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await put(world.dataDir, "skills/my-skill/backups/notes.txt", "n".repeat(15));
		await put(world.dataDir, `characters/${REPLACED}/backups/notes.txt`, "n".repeat(15));
		const answer = okOf(await buildCopyInventory(inputFor(world, "portable")));
		expect(answer.categories["content"].files).toBe(2);
	});
});

describe("buildCopyInventory — the portable mode's backup verification", () => {
	it("carries a recognized updater snapshot and a verified archive", async () => {
		const world = await freshWorld("verified");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		const preUpdate = await put(world.dataDir, "backups/pre-update-1.5.1.db", "d".repeat(55));
		await writeArchive(join(world.dataDir, "backups", "auto-2026-12-26T00-00-00-000Z.vtbackup"), [
			{ path: DB_FILE, bytes: new Uint8Array(8) },
			{ path: "themes/dark.css", bytes: new Uint8Array(6) },
		]);
		const nested = join(world.dataDir, "backups", REPLACED, "backups");
		await mkdir(nested, { recursive: true });
		await writeArchive(join(nested, "old.vtbackup"), [{ path: DB_FILE, bytes: new Uint8Array(4) }]);
		const answer = okOf(await buildCopyInventory(inputFor(world, "portable")));
		expect(answer.categories["content"].files).toBe(3);
		expect(answer.categories["content"].bytes).toBeGreaterThan(preUpdate);
	});

	it("refuses the clone on a file in the backups folder that is no recognized artifact", async () => {
		const world = await freshWorld("unknown");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await put(world.dataDir, "backups/mystery.zip", "z".repeat(15));
		await put(world.dataDir, "backups/notes.txt", "n".repeat(5));
		const answer = await buildCopyInventory(inputFor(world, "portable"));
		const refusal = refusalOf(answer, "unrecognized_backup_file");
		expect(refusal.offenders.map((offender) => offender.path).sort()).toEqual(["backups/mystery.zip", "backups/notes.txt"]);
	});

	it("refuses the clone on an unreadable or corrupt archive", async () => {
		const world = await freshWorld("corrupt");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await put(world.dataDir, "backups/broken.vtbackup", "these are not zip bytes");
		const refusal = refusalOf(await buildCopyInventory(inputFor(world, "portable")), "unverifiable_backup_archive");
		expect(refusal.offenders[0]?.path).toBe("backups/broken.vtbackup");
	});

	it("refuses the clone on a manifest made by a newer Vibe Tavern", async () => {
		const world = await freshWorld("newer");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		const manifest = Buffer.from(
			JSON.stringify({
				formatVersion: 2,
				kind: "full",
				vtVersion: "1.9.0",
				lastMigrationCreatedAt: null,
				appliedMigrationCount: 0,
				createdAt: "2026-12-26T00:00:00.000Z",
				sourcePlatform: process.platform,
				secretsIncluded: true,
				tracesIncluded: true,
				entries: [],
				skippedEntries: [],
			}),
		);
		await Bun.write(join(world.dataDir, "backups", "newer.vtbackup"), Buffer.from(zipSync({ "manifest.json": manifest })));
		const refusal = refusalOf(await buildCopyInventory(inputFor(world, "portable")), "unverifiable_backup_archive");
		expect(refusal.offenders[0]?.code).toBe("newer_format_version");
	});

	it("refuses the clone on an archive whose manifest lists access material", async () => {
		const world = await freshWorld("listed");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		const vaultBytes = new Uint8Array(9);
		await writeArchive(join(world.dataDir, "backups", "leaky.vtbackup"), [
			{ path: DB_FILE, bytes: new Uint8Array(8) },
			{ path: "local-provider-auth/registration-0.json", bytes: vaultBytes },
		]);
		const refusal = refusalOf(await buildCopyInventory(inputFor(world, "portable")), "backup_archive_access_material");
		expect(refusal.offenders[0]?.path).toBe("backups/leaky.vtbackup");
		expect(refusal.offenders[0]?.detail).toContain("local-provider-auth/registration-0.json");
	});

	it("refuses the clone on an archive that carries a zip entry its manifest does not own", async () => {
		const world = await freshWorld("unlisted");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		const listed = [{ path: DB_FILE, bytes: new Uint8Array(8) }];
		const files: Record<string, Uint8Array> = { "manifest.json": manifestFor(listed) };
		for (const entry of listed) files[entry.path] = entry.bytes;
		files["mobile-access.json"] = new Uint8Array(11);
		await Bun.write(join(world.dataDir, "backups", "sneaky.vtbackup"), Buffer.from(zipSync(files)));
		const refusal = refusalOf(await buildCopyInventory(inputFor(world, "portable")), "unverifiable_backup_archive");
		expect(refusal.offenders[0]?.code).toBe("unlisted_archive_entry");
		expect(refusal.offenders[0]?.detail).toContain("mobile-access.json");
	});

	it("verifies the archives nested inside a prior-install tree, and refuses an unknown file there", async () => {
		const world = await freshWorld("nested");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		const nested = join(world.dataDir, "backups", REPLACED, "backups");
		await mkdir(nested, { recursive: true });
		await writeArchive(join(nested, "old.vtbackup"), [{ path: DB_FILE, bytes: new Uint8Array(4) }]);
		await Bun.write(join(nested, "mystery.bin"), "m".repeat(6));
		const refusal = refusalOf(await buildCopyInventory(inputFor(world, "portable")), "unrecognized_backup_file");
		expect(refusal.offenders[0]?.path).toBe(`backups/${REPLACED}/backups/mystery.bin`);
	});
});

// ─── The refusal families ─────────────────────────────────────────────────────

describe("buildCopyInventory — the refusal families before publication", () => {
	it("refuses an unmappable traveling file in both modes, and cleans back to ok", async () => {
		const world = await freshWorld("unmappable");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		const deletePath = await plantUnfriendlyName(world.dataDir, "con.txt", "c".repeat(7));
		try {
			for (const mode of ["same-pc", "portable"] as const) {
				const refusal = refusalOf(await buildCopyInventory(inputFor(world, mode)), "unmappable_path");
				expect(refusal.offenders[0]?.path).toBe("con.txt");
				expect(refusal.offenders[0]?.detail).toContain("reserved device name");
			}
		} finally {
			// Win32 cannot delete this name through the normal API either.
			await unlink(deletePath);
		}
		const clean = okOf(await buildCopyInventory(inputFor(world, "portable")));
		expect(clean.categories["content"].files).toBe(0);
	});

	it("does not refuse an unmappable name in a category the mode never lands", async () => {
		const world = await freshWorld("unmappable-vault");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await mkdir(join(world.dataDir, "local-provider-auth"), { recursive: true });
		const deletePath = await plantUnfriendlyName(join(world.dataDir, "local-provider-auth"), "con.txt", "c".repeat(7));
		try {
			// Access state never rides the portable clone, so its unfriendly
			// name never reaches the destination and never refuses — the
			// same-PC copy would land it there and does refuse.
			okOf(await buildCopyInventory(inputFor(world, "portable")));
			const samePc = refusalOf(await buildCopyInventory(inputFor(world, "same-pc")), "unmappable_path");
			expect(samePc.offenders.map((offender) => offender.path)).toContain("local-provider-auth/con.txt");
		} finally {
			await unlink(deletePath);
		}
	});

	it("refuses an individual file the destination filesystem cannot hold", async () => {
		const world = await freshWorld("oversized");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await put(world.dataDir, "media.bin", "m".repeat(100));
		await put(world.dataDir, "small.bin", "s".repeat(50));
		const limit = 60;
		const refusal = refusalOf(
			await buildCopyInventory(inputFor(world, "portable", { destinationMaxFileBytes: limit })),
			"oversized_file",
		);
		expect(refusal.offenders.map((offender) => offender.path)).toEqual(["media.bin"]);
		expect(refusal.offenders[0]?.bytes).toBe(100);
		okOf(await buildCopyInventory(inputFor(world, "portable", { destinationMaxFileBytes: 101 })));
	});

	it("refuses before publication when the destination cannot hold the plan", async () => {
		const world = await freshWorld("capacity");
		await put(world.dataDir, DB_FILE, "x".repeat(100));
		await put(world.dataDir, WAL_FILE, "y".repeat(40));
		await put(world.dataDir, "characters/char-1/avatar.png", "p".repeat(80));
		const exact = okOf(await buildCopyInventory(inputFor(world, "portable")));
		const statFree: StatFreeBytes = async () => exact.neededBytes - 1;
		const refusal = refusalOf(await buildCopyInventory(inputFor(world, "portable", { statFree })), "insufficient_capacity");
		expect(refusal.neededBytes).toBe(exact.neededBytes);
		expect(refusal.freeBytes).toBe(exact.neededBytes - 1);
		// Exactly enough is enough; the margin is already inside neededBytes.
		okOf(await buildCopyInventory(inputFor(world, "portable", { statFree: async () => exact.neededBytes })));
	});

	it("does not refuse when the probe cannot answer — the need is unknown, never proven absent", async () => {
		const world = await freshWorld("probeblind");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		const lines: string[] = [];
		const statFree: StatFreeBytes = async () => {
			throw new Error("the probe cannot answer");
		};
		const answer = okOf(await buildCopyInventory(inputFor(world, "portable", { statFree, log: (line) => lines.push(line) })));
		expect(answer.freeBytes).toBe(null);
		expect(lines.some((line) => line.includes("free-space probe"))).toBe(true);
	});

	it("answers a missing target folder with its nearest existing ancestor's free space (DS-17)", async () => {
		// The destination the user names does not exist yet (the usual
		// move/connect/portable case). The REAL probe (delegating to statfs)
		// walks up to the nearest existing ancestor — here the world root,
		// the volume the folder will be created on — and answers its
		// numbers, so the capacity refusal can fire before the copy. Nothing
		// is logged: the probe DID answer.
		const world = await freshWorld("missing-target");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		const missingDestination = join(world.root, "not-yet", "deep", "target");
		const lines: string[] = [];
		const calls: string[] = [];
		let sampledBytes = 0;
		const statFree: StatFreeBytes = (path) => statFreeBytes(path, async (candidate) => {
			calls.push(candidate);
			const stats = await statfs(candidate);
			sampledBytes = Number(stats.bavail) * Number(stats.bsize);
			return stats;
		});
		const answer = okOf(
			await buildCopyInventory(inputFor(world, "portable", { destinationPath: missingDestination, statFree, log: (line) => lines.push(line) })),
		);
		expect(calls).toEqual([missingDestination, dirname(missingDestination), join(world.root, "not-yet"), world.root]);
		expect(answer.freeBytes).toBe(sampledBytes);
		expect(answer.freeBytes).toBeGreaterThan(0);
		expect(lines.some((line) => line.includes("free-space probe"))).toBe(false);
	});
});

// ─── The unit's own discipline ─────────────────────────────────────────────────

describe("buildCopyInventory — the inventory never writes", () => {
	it("leaves the source tree byte-identical through ok and refused answers alike", async () => {
		const world = await freshWorld("readonly");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await put(world.dataDir, WAL_FILE, "y".repeat(4));
		await put(world.dataDir, STAMP_FILE, "s".repeat(6));
		await put(world.dataDir, "local-provider-auth/host-id", "h".repeat(3));
		await put(world.dataDir, "backups/mystery.zip", "z".repeat(15));
		const before = await treeSnapshot(world.dataDir);
		await buildCopyInventory(inputFor(world, "same-pc"));
		await buildCopyInventory(inputFor(world, "portable"));
		const after = await treeSnapshot(world.dataDir);
		expect(after).toEqual(before);
	});

	it("answers deterministically for one unchanged tree", async () => {
		const world = await freshWorld("deterministic");
		await put(world.dataDir, DB_FILE, "x".repeat(10));
		await put(world.dataDir, "themes/zeta.css", "a");
		await put(world.dataDir, "themes/alpha.css", "b");
		await put(world.dataDir, "characters/char-2/x.png", "c");
		await put(world.dataDir, "characters/char-1/y.png", "d");
		// Free space belongs to the live volume, not the unchanged tree.
		const statFree: StatFreeBytes = async () => 1_000_000_000;
		const first = await buildCopyInventory(inputFor(world, "portable", { statFree }));
		const second = await buildCopyInventory(inputFor(world, "portable", { statFree }));
		expect(second).toEqual(first);
	});

	it("refuses a relative data dir loudly — a CWD-anchored walk is exactly the ambiguity this plan forbids", async () => {
		const world = await freshWorld("relative");
		await expect(buildCopyInventory(inputFor(world, "portable", { dataDir: "relative-data" }))).rejects.toThrow();
	});
});

// ─── The collecting answer (owner, 2026-12-27) ────────────────────────────────
// The portable copy proceeds WITHOUT the backups the inventory cannot vouch
// for: with `collectBackupProblems` the three verification families do not
// refuse — they ride the ok row as `leftBehindBackups` and the file and byte
// totals are net of them (the preview says which stay behind and why). The
// default stays DS-6's refusing contract.

describe("the collecting answer — the three backup families ride as leftBehindBackups", () => {
	it("lists every refused backup one to one and nets the totals, without refusing", async () => {
		const world = await freshWorld("collect");
		await put(world.dataDir, DB_FILE, "d".repeat(100));
		await put(world.dataDir, WAL_FILE, "w".repeat(40));
		const avatar = await put(world.dataDir, "characters/char-1/avatar.png", "p".repeat(80));
		await writeArchive(join(world.dataDir, "backups", "keep.vtbackup"), [{ path: DB_FILE, bytes: new Uint8Array(8) }]);
		const keepArchive = await sizeOf(world.dataDir, "backups/keep.vtbackup");
		const notes = await put(world.dataDir, "backups/notes.txt", "n".repeat(30));
		// A `.vtbackup` name is what gets verified; a zip whose manifest is
		// gone answers the unverifiable family, never the unrecognized one.
		await Bun.write(join(world.dataDir, "backups", "broken.vtbackup"), Buffer.from(zipSync({ "raw.bin": new Uint8Array(16) })));
		const legacy = await sizeOf(world.dataDir, "backups/broken.vtbackup");
		await writeArchive(join(world.dataDir, "backups", "carried.vtbackup"), [{ path: "local-provider-auth/secret.json", bytes: new Uint8Array(8) }]);
		const carried = await sizeOf(world.dataDir, "backups/carried.vtbackup");

		const answer = okOf(await buildCopyInventory(inputFor(world, "portable", { collectBackupProblems: true })));
		// The walk's own sorted order: every family, one row each, the
		// verifiable archive NOT among them.
		expect(answer.leftBehindBackups).toEqual([
			{ path: "backups/broken.vtbackup", reason: "unverifiable_backup_archive" },
			{ path: "backups/carried.vtbackup", reason: "backup_archive_access_material" },
			{ path: "backups/notes.txt", reason: "unrecognized_backup_file" },
		]);
		// The riding totals are net of the three left-behind files: the
		// content (the avatar) plus the verified archive; the db trio rides
		// as the snapshot's workspace, never as raw files.
		expect(avatar + keepArchive + notes + legacy + carried).toBeGreaterThan(avatar + keepArchive);
		expect(answer.includedBytes).toBe(avatar + keepArchive);
		expect(answer.includedFiles).toBe(2);
		expect(answer.neededBytes).toBe(answer.includedBytes + 140 + STAGING_SPACE_MARGIN_BYTES);
	});

	it("the default still refuses — DS-6's contract unchanged, first family in the fixed order", async () => {
		const world = await freshWorld("collect-refuse");
		await put(world.dataDir, DB_FILE, "d".repeat(100));
		await put(world.dataDir, "backups/notes.txt", "n".repeat(30));
		await Bun.write(join(world.dataDir, "backups", "broken.vtbackup"), Buffer.from(zipSync({ "raw.bin": new Uint8Array(16) })));
		const refusal = refusalOf(await buildCopyInventory(inputFor(world, "portable")), "unrecognized_backup_file");
		expect(refusal.offenders.map((offender) => offender.path)).toEqual(["backups/notes.txt"]);
	});
});
