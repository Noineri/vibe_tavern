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
 *   actually occupy — never inflated text lengths. A database that cannot
 *   be measured is a NAMED refusal (OF-3): kind `Storage`, stable reason
 *   `storage_failure` — a report without its core section is not an answer,
 *   and an unnamed 500 says nothing.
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
 *   listed. ONE folder that cannot be read — a denied permission, or one
 *   that vanishes while the walk holds its listing — no longer loses the
 *   report (OF-3, owner decision 2026-12-13): it is NAMED in
 *   `unreadableFolders` and its unknown bytes enter no bar (0 would be a
 *   false number), while the rest of the walk and the whole database
 *   section answer; a vanished FILE still contributes 0 — the walk stays a
 *   snapshot of a live dir, not a consistent archive.
 *
 * The module is pure domain: inputs arrive as arguments (the store
 * connection, the resolved DB path, the data dir, and the walk's file-system
 * probes — production leaves the probes unset, node:fs/promises are the
 * defaults, so a test can fault one folder without touching a real volume's
 * permissions); nothing is written.
 */

import { readdir, stat } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { readDbstatTableSizes, tableHasRows, type AppDb } from "@vibe-tavern/db";
import { ROOT_ENTITIES } from "../backup/backup-inventory.js";
import { matchingDataDirExclusion } from "../backup/backup-service.js";
import { DomainError } from "../../shared/errors.js";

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
		/** Top-level folders the walk could not read (OF-3): a denied
		 *  permission, or one that vanished while the walk held its listing.
		 *  Named here so the report says what it could not count; their
		 *  unknown bytes enter no bar and no cache list. A complete walk
		 *  leaves it empty. Sorted by name. */
		readonly unreadableFolders: readonly string[];
	};
}

// ─── The walk's file-system probes (the fault seam, OF-3) ────────────────────

/** The walk's directory listing: the withFileTypes form, the only one the
 *  walk uses. Production default: node:fs/promises' own `readdir`. */
export type ReadDataDirEntries = (path: string) => Promise<Dirent[]>;

/** The walk's file-size probe — only `size` is ever read. Production
 *  default: node:fs/promises' own `stat`. */
export type StatPathBytes = (path: string) => Promise<{ size: number }>;

/** The walk's probes, overridable one at a time. The database side never
 *  reads through them — only the data-dir walk does. */
export interface StorageUsageFs {
	readonly readdir?: ReadDataDirEntries;
	readonly stat?: StatPathBytes;
}

export interface StorageUsageInput extends StorageUsageFs {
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
	const readdirFn = input.readdir ?? defaultReadDirEntries;
	const statFn = input.stat ?? defaultStatPathBytes;
	const [database, dataDirUsage] = await Promise.all([
		measureDatabase(input.db, input.dbPath),
		walkDataDirFolders(input.dataDir, readdirFn, statFn),
	]);
	return { database, dataDir: dataDirUsage };
}

/** The database section, measured as one unit — and NAMED when it cannot be
 *  (OF-3): a report without its core section is not a partial answer but no
 *  answer, so unlike a folder fault this refusal loses the whole report —
 *  by name. Kind `Storage` with the stable reason `storage_failure` (the
 *  report is a read, never a room ask, so `insufficient_space` cannot arise
 *  here); a raw volume code rides `details.code`. The staging boundary's
 *  ONE classifier (domain/backup/storage-errors.ts) is deliberately not
 *  reused: its contract is the staging boundary's — unknown codes stay
 *  unnamed and its messages speak of staging steps — while this seam must
 *  name EVERY measurement failure, including a store that cannot answer at
 *  all (a closed connection has no system code to classify). */
async function measureDatabase(db: AppDb, dbPath: string): Promise<DatabaseStorageUsage> {
	try {
		return { fileSizeBytes: await databaseFileBytes(dbPath), groups: groupDatabaseTables(db) };
	} catch (error) {
		const code = (error as NodeJS.ErrnoException | null)?.code;
		throw new DomainError({
			kind: "Storage",
			message: "The database could not be measured for the storage report.",
			details: {
				reason: "storage_failure",
				...(typeof code === "string" ? { code } : {}),
				cause: error instanceof Error ? error.message : String(error),
			},
		});
	}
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

const defaultReadDirEntries: ReadDataDirEntries = (path) => readdir(path, { withFileTypes: true });
const defaultStatPathBytes: StatPathBytes = (path) => stat(path);

/** The data dir's top-level folders, recursively sized, split into content
 *  folders and the excluded caches. The walk counts DIRECTORIES only — the
 *  live database and its sidecars are files (whatever name
 *  `VIBE_TAVERN_DB_PATH` gave them, at the data-dir root or inside it), so
 *  they never enter the folder bars: the database section owns their bytes.
 *  Symlinks are never followed (a usage report never leaves the data dir);
 *  a file that vanishes mid-walk contributes 0 — a snapshot of a live dir,
 *  not a consistent archive.
 *
 *  The PARTIAL-REPORT rule (OF-3, owner decision 2026-12-13): one folder
 *  that cannot be read — a denied permission, or one that vanishes while
 *  the walk holds its listing (any read failure at any depth of its tree) —
 *  is NAMED in `unreadableFolders` and its unknown bytes enter no bar and
 *  no cache list (0 would be a false number), while the rest of the walk
 *  continues and the whole database section answers. Only the data dir's
 *  own listing failing still throws — the report has no walk to answer
 *  without it. */
async function walkDataDirFolders(dataDir: string, readdirFn: ReadDataDirEntries, statFn: StatPathBytes): Promise<{ folders: DataDirFolderUsage[]; excludedCaches: DataDirCacheUsage[]; unreadableFolders: string[] }> {
	const folders: DataDirFolderUsage[] = [];
	const excludedCaches: DataDirCacheUsage[] = [];
	const unreadableFolders: string[] = [];
	for (const dirent of await sortedReaddir(dataDir, readdirFn)) {
		if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
		const path = join(dataDir, dirent.name);
		let sizeBytes: number;
		try {
			sizeBytes = await measureTree(path, readdirFn, statFn);
		} catch (error) {
			console.warn(`[storage] the usage walk could not read ${path} — the report continues without it (${error instanceof Error ? error.message : String(error)})`);
			unreadableFolders.push(dirent.name);
			continue;
		}
		const exclusion = matchingDataDirExclusion(dirent.name);
		if (exclusion?.usageKind === "cache") {
			excludedCaches.push({ name: dirent.name, sizeBytes, reason: exclusion.reason });
		} else {
			folders.push({ name: dirent.name, sizeBytes });
		}
	}
	folders.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	excludedCaches.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	unreadableFolders.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
	return { folders, excludedCaches, unreadableFolders };
}

async function sortedReaddir(path: string, readdirFn: ReadDataDirEntries): Promise<Dirent[]> {
	const dirents = await readdirFn(path);
	return [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Recursive byte sum of a folder tree (files only; symlinks never followed).
 *  A read failure at any depth propagates — the top-level caller names the
 *  folder (OF-3) — except a vanished FILE, which contributes 0: the walk
 *  stays a snapshot of a live dir. */
async function measureTree(path: string, readdirFn: ReadDataDirEntries, statFn: StatPathBytes): Promise<number> {
	let total = 0;
	for (const dirent of await readdirFn(path)) {
		if (dirent.isSymbolicLink()) continue;
		const child = join(path, dirent.name);
		if (dirent.isDirectory()) {
			total += await measureTree(child, readdirFn, statFn);
		} else if (dirent.isFile()) {
			total += await statEntryBytes(child, statFn);
		}
	}
	return total;
}

async function statEntryBytes(path: string, statFn: StatPathBytes): Promise<number> {
	try {
		return (await statFn(path)).size;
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
