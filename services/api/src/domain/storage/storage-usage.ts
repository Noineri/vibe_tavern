/**
 * Storage usage report (DATA_BACKUP_RESTORE_PLAN wave 6, BR-9) — what the
 * install's storage holds, as the wire shape of `GET /api/storage/usage`.
 *
 * Two sections, both reading ACTUAL bytes:
 *
 * - `database` — the live SQLite file, broken into the plan's three groups
 *   (chats / traces / other) through `dbstat` page sums
 *   ({@link readDbstatTableSizes}, one entry per table with its indexes
 *   attributed back). The GROUPING reads the ONE table classification —
 *   ROOT_ENTITIES' `chats` and `prompt_traces` rules (root + owned tables);
 *   everything else, singletons and install-local tables included, is
 *   "other". Compressed trace payloads are measured as the pages they
 *   actually occupy — never inflated text lengths.
 * - `dataDir` — the data dir's top-level folders, recursively sized, with
 *   `backups/` counted like every other folder (the plan's explicit rule:
 *   since the storage change it is the largest folder of an install that
 *   went through it, though a backup never carries it). The re-downloadable
 *   model caches are listed SEPARATELY (`excludedCaches`) so their gigabytes
 *   never drown the content bars — classified through `usageKind` on the
 *   ONE exclusion list, never a second name list here. The walk counts
 *   directories only, so the live database and its sidecars — files,
 *   whatever name `VIBE_TAVERN_DB_PATH` chose — never enter the bars (the
 *   database section owns their bytes); other top-level loose files (mobile
 *   access tokens, temp files) are neither folder nor cache and are not
 *   listed.
 *
 * The module is pure domain: inputs arrive as arguments (the store
 * connection, the resolved DB path, the data dir); nothing is written.
 */

import { readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { readDbstatTableSizes, tableHasRows, type AppDb } from "@vibe-tavern/db";
import { ROOT_ENTITIES } from "../backup/backup-inventory.js";
import { matchingDataDirExclusion } from "../backup/backup-service.js";

// ─── Wire shapes ─────────────────────────────────────────────────────────────

export interface DatabaseStorageUsage {
	/** The live database's size on disk: the main file plus its `-wal` and
	 *  `-shm` sidecars (WAL mode parks committed writes in the sidecar, so
	 *  the main file alone can read near-empty). */
	readonly fileSizeBytes: number;
	/** `dbstat` page sums per group. The chat and trace families come from
	 *  ROOT_ENTITIES; "other" absorbs everything else (singletons,
	 *  install-local tables, SQLite internals, indexes of each family's
	 *  tables ride their table's entry). An empty family reports 0 in its
	 *  own group, and its pages are attributed to `other` (FIX-V2): dbstat
	 *  counts empty tables' pages as content, no rows is no content for the
	 *  family's bar, but the pages are real — the three groups always cover
	 *  the whole dbstat image. See {@link groupDatabaseTables}. */
	readonly groups: {
		readonly chats: number;
		readonly traces: number;
		readonly other: number;
	};
}

export interface DataDirFolderUsage {
	readonly name: string;
	readonly sizeBytes: number;
}

export interface DataDirCacheUsage {
	readonly name: string;
	readonly sizeBytes: number;
	/** The ONE exclusion list's reason (the UI's cache explanation). */
	readonly reason: string;
}

export interface StorageUsageReport {
	readonly database: DatabaseStorageUsage;
	readonly dataDir: {
		/** Every top-level content folder except the excluded caches,
		 *  recursively sized, `backups/` included. Sorted by name. */
		readonly folders: readonly DataDirFolderUsage[];
		/** The re-downloadable model caches, listed separately from the bars.
		 *  Sorted by name. */
		readonly excludedCaches: readonly DataDirCacheUsage[];
	};
}

export interface StorageUsageInput {
	/** The store connection the runtime opened — `dbstat` reads through it. */
	readonly db: AppDb;
	/** The live database's resolved path (the runtime store seam). */
	readonly dbPath: string;
	readonly dataDir: string;
}

// ─── The families, derived once from the ONE inventory ────────────────────────

function inventoryFamilyTables(rootName: string): readonly string[] {
	const rule = ROOT_ENTITIES.find((entry) => entry.root === rootName);
	if (!rule) throw new Error(`The backup inventory has no ROOT_ENTITIES rule for ${rootName}`);
	return [rule.root, ...rule.owns];
}

// The two content-family ROOT names, derived ONCE (FIX-V2): the family sets
// below are built from them AND the emptiness check in
// {@link groupDatabaseTables} reads them — never four separate literals.
const CHATS_ROOT = "chats";
const TRACES_ROOT = "prompt_traces";
const CHATS_FAMILY = new Set(inventoryFamilyTables(CHATS_ROOT));
const TRACES_FAMILY = new Set(inventoryFamilyTables(TRACES_ROOT));

// ─── Report ──────────────────────────────────────────────────────────────────

export async function computeStorageUsage(input: StorageUsageInput): Promise<StorageUsageReport> {
	const [fileSizeBytes, dataDirUsage] = await Promise.all([
		databaseFileBytes(input.dbPath),
		walkDataDirFolders(input.dataDir),
	]);
	return {
		database: { fileSizeBytes, groups: groupDatabaseTables(input.db) },
		dataDir: dataDirUsage,
	};
}

/** The database groups: dbstat's per-table page sums split by the inventory
 *  families. "Other" is the explicit bucket — singletons, install-local
 *  tables, SQLite internals — never a silent remainder.
 *
 *  The EMPTY-FAMILY rule (FIX-V2, correcting FIX-V1): a family with no rows
 *  reports 0 in ITS group, and its pages are attributed to `other`. dbstat
 *  counts the pages of EMPTY tables and their indexes as content — the live
 *  install read 268 KB of "chats" with no chats at all, and a cleaned-out
 *  traces family kept 32 KB while the cleanup preview reported 0 freeable
 *  bytes — but those pages are real: the tables and their indexes still
 *  occupy them. So the empty family's raw bytes land in `other`, the bucket
 *  for what no content family owns, and the three groups keep covering the
 *  WHOLE dbstat image — no byte disappears between the header and the bars.
 *  The family's ROOT table is the row-existence fact
 *  ({@link tableHasRows}): its owned tables cannot hold a row without it
 *  (CASCADE FK ownership — the inventory's own rule), so "no rows in the
 *  root" empties the whole family. */
function groupDatabaseTables(db: AppDb): StorageUsageReport["database"]["groups"] {
	let chats = 0;
	let traces = 0;
	let other = 0;
	// The emptiness facts, read once up front: each family's raw pages are
	// then routed whole — to the family's group when it has rows, to `other`
	// when it does not (the corrected FIX-V2 attribution).
	const chatsEmpty = !tableHasRows(db, CHATS_ROOT);
	const tracesEmpty = !tableHasRows(db, TRACES_ROOT);
	for (const [table, bytes] of readDbstatTableSizes(db)) {
		if (CHATS_FAMILY.has(table)) {
			if (chatsEmpty) other += bytes;
			else chats += bytes;
		} else if (TRACES_FAMILY.has(table)) {
			if (tracesEmpty) other += bytes;
			else traces += bytes;
		} else other += bytes;
	}
	return { chats, traces, other };
}

/** The database's actual cost on disk: the main file plus its `-wal` and
 *  `-shm` sidecars. WAL mode keeps committed writes in the sidecar until a
 *  checkpoint, so the main file alone can read near-empty while the install
 *  holds gigabytes — the trio total is the honest number for a usage bar. A
 *  missing sidecar (fresh file, post-checkpoint truncation) counts as zero. */
async function databaseFileBytes(dbPath: string): Promise<number> {
	return (await statFileBytes(dbPath))
		+ (await statFileBytes(`${dbPath}-wal`))
		+ (await statFileBytes(`${dbPath}-shm`));
}

async function statFileBytes(path: string): Promise<number> {
	try {
		return (await stat(path)).size;
	} catch (error) {
		if (isNotFoundError(error)) return 0; // no database file yet — nothing used
		throw error;
	}
}

// ─── The data-dir walk ────────────────────────────────────────────────────────

/** The data dir's top-level folders, recursively sized, split into content
 *  folders and the excluded caches. The walk counts DIRECTORIES only — the
 *  live database and its sidecars are files (whatever name
 *  `VIBE_TAVERN_DB_PATH` gave them, at the data-dir root or inside it), so
 *  they never enter the folder bars: the database section owns their bytes.
 *  Symlinks are never followed (a usage report never leaves the data dir);
 *  a file that vanishes mid-walk contributes 0 — a snapshot of a live dir,
 *  not a consistent archive. */
async function walkDataDirFolders(dataDir: string): Promise<{ folders: DataDirFolderUsage[]; excludedCaches: DataDirCacheUsage[] }> {
	const folders: DataDirFolderUsage[] = [];
	const excludedCaches: DataDirCacheUsage[] = [];
	for (const dirent of await sortedReaddir(dataDir)) {
		if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
		const sizeBytes = await measureTree(join(dataDir, dirent.name));
		const exclusion = matchingDataDirExclusion(dirent.name);
		if (exclusion?.usageKind === "cache") {
			excludedCaches.push({ name: dirent.name, sizeBytes, reason: exclusion.reason });
		} else {
			folders.push({ name: dirent.name, sizeBytes });
		}
	}
	folders.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	excludedCaches.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return { folders, excludedCaches };
}

async function sortedReaddir(path: string): Promise<Dirent[]> {
	const dirents = await readdir(path, { withFileTypes: true });
	return [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Recursive byte sum of a folder tree (files only; symlinks never followed). */
async function measureTree(path: string): Promise<number> {
	let total = 0;
	for (const dirent of await readdir(path, { withFileTypes: true })) {
		if (dirent.isSymbolicLink()) continue;
		const child = join(path, dirent.name);
		if (dirent.isDirectory()) {
			total += await measureTree(child);
		} else if (dirent.isFile()) {
			total += await statEntryBytes(child);
		}
	}
	return total;
}

async function statEntryBytes(path: string): Promise<number> {
	try {
		return (await stat(path)).size;
	} catch (error) {
		if (isNotFoundError(error)) return 0; // vanished mid-walk — the snapshot skips it
		throw error;
	}
}

function isNotFoundError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	);
}
