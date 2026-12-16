/**
 * Create-backup service (DATA_BACKUP_RESTORE_PLAN BR-3, wave 2).
 *
 * Builds a streaming `.vtbackup` archive: a zip whose root mirrors the data
 * dir — `manifest.json` at the root, a consistent DB snapshot as
 * `vibe-tavern.db` at the root, every included data-dir file at its relative
 * path with forward slashes. Packing is pull-driven (one chunk per stream
 * pull), so memory stays bounded on a ~900 MB install.
 *
 * Pipeline, in the plan's order:
 *   1. snapshot — `vacuumIntoWithRetry` (the shared update-db-snapshot core)
 *      writes a consistent single-file copy of the live WAL database to a
 *      temp path the service reserved;
 *   2. secrets off → the five SECRET_COLUMNS are nulled IN THE COPY;
 *   3. traces off → the three `traces` tables are emptied in the copy;
 *   4. any exclusion → the copy is rebuilt ONCE (VACUUM), which physically
 *      rewrites the file: neither the emptied traces' pages nor the nulled
 *      keys' old bytes remain anywhere in the image (an UPDATE leaves the old
 *      cell bytes in the page's free space — the rebuild is what removes
 *      them, whatever the manifest's flags say);
 *   5. pack — walk the data dir (exclusions pruned, symlinks recorded), read
 *      every entry once while hashing it into the zip, then write
 *      `manifest.json` last (it needs every other entry's checksum).
 *
 * Data safety:
 *   - The live DB is only ever opened READ-ONLY (inside the snapshot core).
 *     Every modifying statement runs on the temp snapshot copy through a
 *     connection opened on the copy's own path.
 *   - The temp snapshot lives at `<dataDir>/backups/.tmp-vtbackup-<stamp>-<rand>.db`:
 *     inside the already-excluded `backups/` folder AND carrying a `.tmp-`
 *     prefix name, so a crashed leftover can never re-enter a backup through
 *     either exclusion layer; it is the same sensitivity class as the
 *     updater's pre-update snapshots that already live there. The path is
 *     reserved unique (an existing file is never overwritten) and removed on
 *     EVERY exit path — pre-phase failure, pack error, success, and a
 *     consumer that cancels the stream.
 *   - The walker never follows a symbolic link and never archives one as a
 *     link; every skipped link is recorded in the manifest, so a backup is
 *     never silently incomplete.
 *   - Exclusion matching reads DATA_DIR_EXCLUSIONS from the one inventory
 *     module (`isExcludedDataDirPath` below is the single derivation): a
 *     `kind: "exact"` entry names a data-dir ROOT entry; a `kind: "prefix"`
 *     entry matches a path SEGMENT at any depth — the file store writes
 *     `.tmp-<timestamp>-<id>` next to its target inside storage folders
 *     (packages/db/src/file-store.ts), so a root-only reading would leak
 *     mid-write temp files into backups.
 *
 * The module is pure domain: inputs arrive as arguments (data dir, DB file
 * path, the two options, the VT version, a clock); persistence goes through
 * what it is given; nothing outside the temp paths it created is written.
 */

import { Database } from "bun:sqlite";
import { mkdir, open, readdir, rm, stat, type FileHandle } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { Zip, ZipDeflate, ZipPassThrough } from "fflate";
import { BACKUP_TABLE_CLASSES, DATA_DIR_EXCLUSIONS, SECRET_COLUMNS, type DataDirExclusion } from "./backup-inventory.js";
import {
	BACKUP_FORMAT_VERSION,
	type BackupManifest,
	type BackupManifestEntry,
	type BackupManifestKind,
	type BackupManifestSkippedEntry,
} from "./backup-manifest.js";
import { vacuumIntoWithRetry } from "../update/update-db-snapshot.js";

// ─── Packing constants ───────────────────────────────────────────────────────

/** Bytes read per pack step; also the stream's backpressure granularity. */
const PACK_CHUNK_BYTES = 256 * 1024;

/**
 * Media the archive STORES instead of deflating: these formats are already
 * compressed, and deflating them burns CPU for no gain. Everything else —
 * the DB snapshot, JSON/JSONL text, anything unknown — deflates.
 */
const STORED_MEDIA_EXTENSIONS: ReadonlySet<string> = new Set([
	// images
	"png", "jpg", "jpeg", "gif", "webp", "avif", "bmp",
	// audio
	"mp3", "wav", "ogg", "oga", "m4a", "aac", "flac", "opus",
	// video
	"mp4", "webm", "mov",
]);

/** The archive name the DB snapshot always travels under (cross-unit contract). */
export const SNAPSHOT_ARCHIVE_NAME = "vibe-tavern.db";

// ─── Exclusion matching ──────────────────────────────────────────────────────

/**
 * Is this data-dir-relative path (forward slashes) excluded from backups?
 *
 * The single derivation over DATA_DIR_EXCLUSIONS:
 * - `kind: "exact"` matches the FIRST segment only — the entry names a
 *   data-dir root file or folder (`logs/` at the root is install-local, a
 *   `characters/logs/` folder is content);
 * - `kind: "prefix"` matches ANY segment at any depth — a `.tmp-` name is
 *   mid-write temp data wherever it sits.
 */
export function isExcludedDataDirPath(relativePath: string): boolean {
	return matchingDataDirExclusion(relativePath) !== null;
}

/**
 * True when this platform's filesystem ignores file-name case (Windows,
 * macOS): two names differing only by letter case are ONE entry on disk, so
 * archive entries with case-variant names land ON the excluded entry at
 * extraction and restore time. Exclusion matching folds case there. POSIX
 * filesystems are case-sensitive — `Backups` and `backups` are genuinely
 * different folders, and only the exact name is excluded.
 */
export const FILESYSTEM_IS_CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

/**
 * The exclusion that matches this data-dir-relative path, or null — the same
 * derivation the predicate above makes, exposed so consumers can report WHY
 * an entry was dropped (BR-5's validation report names the exclusion's
 * reason instead of re-deriving the match). Case folding follows
 * {@link FILESYSTEM_IS_CASE_INSENSITIVE}.
 */
export function matchingDataDirExclusion(relativePath: string): DataDirExclusion | null {
	const segments = relativePath.split("/");
	for (const exclusion of DATA_DIR_EXCLUSIONS) {
		const entry = FILESYSTEM_IS_CASE_INSENSITIVE ? exclusion.entry.toLowerCase() : exclusion.entry;
		if (exclusion.kind === "exact") {
			const first = FILESYSTEM_IS_CASE_INSENSITIVE ? segments[0].toLowerCase() : segments[0];
			if (first === entry) return exclusion;
		} else if (
			segments.some((segment) => (FILESYSTEM_IS_CASE_INSENSITIVE ? segment.toLowerCase() : segment).startsWith(entry))
		) {
			return exclusion;
		}
	}
	return null;
}

// ─── Live-database matching ──────────────────────────────────────────────────

/**
 * The skipped-entry reason for the live DB and its sidecars — the walker's
 * own extension of the inventory list's wording ("the snapshot replaces
 * them"), so a renamed live DB is recorded in the manifest like every other
 * exclusion, never dropped silently.
 */
const LIVE_DB_SKIPPED_REASON = "live database — the backup carries its VACUUM INTO snapshot instead";

/**
 * Is this data-dir-relative walked path the live database itself or one of
 * its `-wal`/`-shm` sidecars?
 *
 * The ONE derivation of the plan's exclusion rule ("the live DB with its
 * sidecars — the snapshot replaces them") extended by its RESOLVED PATH: the
 * inventory list names only the literal `vibe-tavern.db`, but the documented
 * `VIBE_TAVERN_DB_PATH` seam can put the live database inside the data dir
 * under another name — and a DB under any other name is exactly as full of
 * API keys, so it must leave every archive the same way, snapshot instead of
 * raw bytes. `liveDbRelativePath` is the resolved live DB as a data-dir-
 * relative forward-slash path (null when it lies outside the data dir —
 * then nothing matches, and a DB outside changes nothing). Case folds the
 * way {@link matchingDataDirExclusion} folds.
 */
export function isLiveDbDataDirPath(relativePath: string, liveDbRelativePath: string | null): boolean {
	if (liveDbRelativePath === null) return false;
	const path = FILESYSTEM_IS_CASE_INSENSITIVE ? relativePath.toLowerCase() : relativePath;
	const db = FILESYSTEM_IS_CASE_INSENSITIVE ? liveDbRelativePath.toLowerCase() : liveDbRelativePath;
	return path === db || path === `${db}-wal` || path === `${db}-shm`;
}

/**
 * The live DB's resolved path as a data-dir-relative forward-slash path, or
 * null when it lies outside the data dir (the `VIBE_TAVERN_DB_PATH` seam
 * honours any path). The walker's input form — callers hand it the same
 * resolved dbPath they hand the snapshot core.
 */
export function liveDbDataDirRelative(dataDir: string, liveDbPath: string | undefined): string | null {
	if (liveDbPath === undefined) return null;
	const relativePath = relative(resolve(dataDir), resolve(liveDbPath)).split(sep).join("/");
	if (relativePath.length === 0 || relativePath.startsWith("..")) return null;
	return relativePath;
}

function isStoredEntry(relativePath: string): boolean {
	const base = relativePath.slice(relativePath.lastIndexOf("/") + 1);
	const dot = base.lastIndexOf(".");
	if (dot <= 0) return false;
	return STORED_MEDIA_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

// ─── Data-dir walk ───────────────────────────────────────────────────────────

interface WalkedDataDir {
	/** Included files, data-dir-relative with forward slashes. */
	readonly files: readonly string[];
	/** Links and other non-regular entries, recorded — never followed. */
	readonly skippedEntries: readonly BackupManifestSkippedEntry[];
}

/**
 * Walk the data dir with the ONE exclusion-aware derivation: included files
 * (forward-slash relative paths, per-directory sorted) plus every skipped
 * link/non-regular entry. Exported for the replace-restore swap (BR-6/B),
 * whose moved-aside walk must consult exactly this exclusion list — never a
 * second walker.
 *
 * `liveDbPath` is the install's resolved live database (the same path the
 * snapshot core opens read-only). The walk excludes it and its `-wal`/`-shm`
 * sidecars by RESOLVED PATH ({@link isLiveDbDataDirPath}), recording each as
 * a skipped entry — a DB renamed through `VIBE_TAVERN_DB_PATH` inside the
 * data dir must never be packed as an ordinary data file (BR-6b/A). The
 * default-named DB is caught by the static inventory list first, exactly as
 * before; a live DB outside the data dir excludes nothing.
 */
export async function walkDataDir(dataDir: string, liveDbPath?: string): Promise<WalkedDataDir> {
	return walkDataDirTree(dataDir, liveDbDataDirRelative(dataDir, liveDbPath), null);
}

/**
 * The same walk, scoped to the given data-dir-relative ROOT paths (the
 * automatic backup's file-only content roots, `MERGE_FILE_ROOT_PATHS`):
 * branches outside the roots are pruned before any other rule runs, so the
 * exclusions, the live-database rule and the skipped-entry recording all
 * keep their data-dir-rooted semantics and report only what this walk's
 * scope covers. A root that does not exist simply scans as empty. Files sit
 * strictly UNDER a root (a root names a folder; the roots list carries no
 * file paths). Shared with {@link walkDataDir} — one walker, two scopes.
 */
export async function walkDataDirRoots(dataDir: string, rootPaths: readonly string[], liveDbPath?: string): Promise<WalkedDataDir> {
	if (rootPaths.length === 0) return { files: [], skippedEntries: [] };
	return walkDataDirTree(dataDir, liveDbDataDirRelative(dataDir, liveDbPath), rootPaths);
}

/** The one walk body behind both scopes: `null` root paths walk the whole
 *  data dir; a roots list prunes every branch none of the roots reaches. */
async function walkDataDirTree(dataDir: string, liveDbRelative: string | null, rootPaths: readonly string[] | null): Promise<WalkedDataDir> {
	const files: string[] = [];
	const skippedEntries: BackupManifestSkippedEntry[] = [];
	// Toward a root: the path IS a root, sits under one, or sits above one
	// (a prefix on the way down to it). Only this predicate decides whether
	// a branch is walked at all.
	const walksTowardRoot = (relativePath: string): boolean =>
		rootPaths === null ||
		rootPaths.some((root) => relativePath === root || relativePath.startsWith(`${root}/`) || root.startsWith(`${relativePath}/`));
	// Strictly under a root — what an INCLUDED FILE must satisfy (a file may
	// never sit AT a root path; the roots are folders by definition).
	const underFileRoot = (relativePath: string): boolean =>
		rootPaths === null || rootPaths.some((root) => relativePath.startsWith(`${root}/`));
	async function walk(relativeSegments: readonly string[]): Promise<void> {
		const dirents = await readdir(join(dataDir, ...relativeSegments), { withFileTypes: true });
		// Per-directory sort: deterministic archive order on every platform
		// (readdir order is not guaranteed).
		const sorted = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const dirent of sorted) {
			const childSegments = [...relativeSegments, dirent.name];
			const relativePath = childSegments.join("/");
			// The scope prune comes FIRST: an entry outside the walk's roots is
			// not this walk's concern at all — never excluded, never recorded,
			// never descended into.
			if (!walksTowardRoot(relativePath)) continue;
			if (isExcludedDataDirPath(relativePath)) {
				// The reserved archive name is recorded like a skipped link: a user
				// file called manifest.json at the DATA-DIR ROOT would otherwise
				// collide with the service's own manifest entry and an extraction
				// would silently overwrite it (BR-3b data-audit finding). Deeper
				// manifest.json files are ordinary content — only the root is
				// the reserved name.
				if (relativePath === "manifest.json") {
					skippedEntries.push({ path: relativePath, reason: "reserved archive name — the backup's own manifest travels here" });
				}
				continue;
			}
			if (isLiveDbDataDirPath(relativePath, liveDbRelative)) {
				// The live DB under a non-default name, or its sidecar: the snapshot
				// replaces it, so packing it would carry raw unscrubbed bytes (API
				// keys included) under a manifest that says secretsIncluded: false.
				// Recorded like every other exclusion — never dropped silently.
				skippedEntries.push({ path: relativePath, reason: LIVE_DB_SKIPPED_REASON });
				continue;
			}
			if (dirent.isSymbolicLink()) {
				skippedEntries.push({ path: relativePath, reason: "symbolic link — not followed, not archived" });
				continue;
			}
			if (dirent.isDirectory()) {
				await walk(childSegments);
				continue;
			}
			if (dirent.isFile()) {
				if (underFileRoot(relativePath)) files.push(relativePath);
				continue;
			}
			skippedEntries.push({ path: relativePath, reason: "not a regular file — skipped" });
		}
	}
	await walk([]);
	return { files, skippedEntries };
}

// ─── Snapshot scrub (secrets / traces / journal) ─────────────────────────────

interface SnapshotMigrationFacts {
	/** `created_at` of the last applied migration, ms epoch; null when absent. */
	readonly lastMigrationCreatedAt: number | null;
	/** How many journal entries the snapshot carries. */
	readonly appliedMigrationCount: number;
}

/**
 * Apply the checkbox options to the snapshot COPY and read its migration
 * journal. Runs through a raw connection on the copy's own path — never
 * `createDb` (that would run the whole migration stack against the copy, and
 * every statement here must stay on the copy, not the live DB).
 *
 * Exported for the automatic db-only backup (BR-3b), which scrubs the same
 * copy with the fixed posture secretsIncluded=true, tracesIncluded=false.
 */
export async function scrubSnapshotCopy(
	snapshotPath: string,
	secretsIncluded: boolean,
	tracesIncluded: boolean,
): Promise<SnapshotMigrationFacts> {
	const db = new Database(snapshotPath);
	try {
		// The packed snapshot must be a single self-contained file: force the
		// portable rollback-journal mode so no consumer ever looks for a -wal
		// sidecar next to it, whatever `VACUUM INTO` produced.
		db.run("PRAGMA journal_mode = DELETE");
		let scrubbed = false;
		if (!secretsIncluded) {
			for (const secret of SECRET_COLUMNS) {
				// Identifiers come from the one inventory module, never user input
				// (the BR-2 guard proves each column exists in the schema).
				db.run(`UPDATE "${secret.table}" SET "${secret.column}" = NULL`);
			}
			scrubbed = true;
		}
		if (!tracesIncluded) {
			for (const [table, tableClass] of Object.entries(BACKUP_TABLE_CLASSES)) {
				if (tableClass === "traces") db.run(`DELETE FROM "${table}"`);
			}
			scrubbed = true;
		}
		if (scrubbed) {
			// One rebuild after EVERY requested exclusion (Wave 9 RV-1). A nulling
			// UPDATE or a trace DELETE does not erase bytes: the old cell content
			// survives in the page's free blocks, the unallocated area, and freed
			// pages, so a keys-off copy with traces retained carried the keys as
			// raw bytes while its manifest said secretsIncluded: false. VACUUM
			// rebuilds the file from freshly inserted rows and overwrites the old
			// image end to end (its docs: it "eliminates free pages") — the only
			// mechanism here that guarantees no scrubbed byte remains, in either
			// trace mode. With both checkboxes on nothing was excluded and the
			// fresh `VACUUM INTO` copy is packed as-is.
			db.run("VACUUM");
		}
		const hasJournal = db
			.query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'")
			.get();
		if (!hasJournal) {
			// A legacy DB predating drizzle migrations: no journal to report.
			return { lastMigrationCreatedAt: null, appliedMigrationCount: 0 };
		}
		const rows = db
			.query("SELECT created_at FROM __drizzle_migrations ORDER BY rowid")
			.all() as { created_at: number }[];
		const last = rows.at(-1);
		return {
			lastMigrationCreatedAt: last === undefined ? null : Number(last.created_at),
			appliedMigrationCount: rows.length,
		};
	} finally {
		db.close();
	}
}

// ─── The pack pump ───────────────────────────────────────────────────────────

/**
 * One entry the pack streams. Exported with the pump for the automatic
 * db-only backup (BR-3b), whose list carries only the DB snapshot.
 */
export interface PackedEntry {
	/** Archive name — data-dir-relative, forward slashes. */
	readonly path: string;
	readonly absolutePath: string;
	/** True → ZipPassThrough (stored); false → ZipDeflate. */
	readonly stored: boolean;
}

export interface ManifestMeta {
	readonly kind: BackupManifestKind;
	readonly vtVersion: string;
	readonly createdAt: string;
	readonly sourcePlatform: string;
	readonly secretsIncluded: boolean;
	readonly tracesIncluded: boolean;
	readonly migration: SnapshotMigrationFacts;
}

/**
 * The pull-driven driver behind the archive stream: each `pull` advances the
 * pack by one chunk (read a file slice → hash it → push it into fflate) and
 * enqueues whatever compressed bytes fflate emitted synchronously. One
 * fresh buffer per read step, so pass-through chunks enqueued into the
 * stream are never backed by reused memory.
 *
 * `onEntryDone` — OF-13's share (the restore-point packing's done/total):
 * after each packed entry completes, the entry loop's own count. The
 * invocation is guarded — a throwing observer can neither break the pack
 * nor change the archive (the progress record stays observational;
 * restore-progress.ts).
 *
 * Exported for the automatic db-only backup (BR-3b), which packs the same
 * pump with a one-entry list and writes the stream to a file.
 */
export class BackupArchivePump {
	private readonly packed: readonly PackedEntry[];
	private readonly skippedEntries: readonly BackupManifestSkippedEntry[];
	private readonly tempSnapshotPath: string;
	private readonly meta: ManifestMeta;
	private readonly onEntryDone?: (done: number, total: number) => void;
	private readonly zip: Zip;
	private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	private phase: "entries" | "manifest" | "finalizing" | "done" = "entries";
	private entryIndex = 0;
	private handle: FileHandle | null = null;
	private hasher: Bun.CryptoHasher | null = null;
	private written = 0;
	private entryStream: ZipDeflate | ZipPassThrough | null = null;
	private completed: BackupManifestEntry[] = [];
	private sawZipFinal = false;
	private zipError: Error | null = null;
	private emittedThisStep = false;
	private cancelled = false;
	private closed = false;
	private errored = false;

	constructor(
		packed: readonly PackedEntry[],
		skippedEntries: readonly BackupManifestSkippedEntry[],
		tempSnapshotPath: string,
		meta: ManifestMeta,
		onEntryDone?: (done: number, total: number) => void,
	) {
		this.packed = packed;
		this.skippedEntries = skippedEntries;
		this.tempSnapshotPath = tempSnapshotPath;
		this.meta = meta;
		this.onEntryDone = onEntryDone;
		this.zip = new Zip((err, data, final) => {
			if (err !== null) {
				this.zipError = err;
				return;
			}
			if (data.length > 0 && this.controller !== null && !this.cancelled && !this.closed && !this.errored) {
				this.controller.enqueue(data);
				this.emittedThisStep = true;
			}
			if (final) this.sawZipFinal = true;
		});
	}

	stream(): ReadableStream<Uint8Array> {
		return new ReadableStream<Uint8Array>(
			{
				pull: (controller) => this.pull(controller),
				cancel: () => this.cancel(),
			},
			{ highWaterMark: 8 },
		);
	}

	private async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
		this.controller = controller;
		try {
			let emitted = false;
			while (!emitted && !this.sawZipFinal && this.zipError === null && !this.cancelled) {
				await this.step();
				emitted = this.emittedThisStep;
				this.emittedThisStep = false;
			}
			if (this.cancelled) return;
			if (this.zipError !== null) {
				const failure = this.zipError;
				this.zipError = null;
				throw failure;
			}
			if (this.sawZipFinal && this.phase === "done") {
				this.closed = true;
				await this.cleanup();
				controller.close();
			}
		} catch (error) {
			this.errored = true;
			await this.cleanup();
			if (!this.cancelled) {
				controller.error(error instanceof Error ? error : new Error(String(error)));
			}
		}
	}

	private async cancel(): Promise<void> {
		this.cancelled = true;
		await this.cleanup();
	}

	/** Idempotent — closes a half-read entry, kills the zip, removes the temp
	 *  snapshot. Every terminal path (success, error, cancel) ends here. */
	private async cleanup(): Promise<void> {
		const handle = this.handle;
		this.handle = null;
		if (handle !== null) await handle.close();
		this.zip.terminate();
		await rm(this.tempSnapshotPath, { force: true });
	}

	private async step(): Promise<void> {
		if (this.phase === "entries") {
			if (this.entryIndex >= this.packed.length) {
				this.phase = "manifest";
				return;
			}
			if (this.entryStream === null) {
				await this.beginEntry();
			}
			const handle = this.handle;
			const hasher = this.hasher;
			const entryStream = this.entryStream;
			if (handle === null || hasher === null || entryStream === null) {
				throw new Error("pack step reached without an open entry");
			}
			const buffer = new Uint8Array(PACK_CHUNK_BYTES);
			const read = await handle.read(buffer, 0, buffer.byteLength, null);
			if (read.bytesRead > 0) {
				const chunk = buffer.subarray(0, read.bytesRead);
				hasher.update(chunk);
				this.written += read.bytesRead;
				entryStream.push(chunk, false);
				return;
			}
			await this.finishEntry();
			return;
		}
		if (this.phase === "manifest") {
			this.packManifest();
			this.phase = "finalizing";
			return;
		}
		if (this.phase === "finalizing") {
			// Emits the central directory synchronously; ondata sets sawZipFinal.
			this.zip.end();
			this.phase = "done";
		}
	}

	private async beginEntry(): Promise<void> {
		const entry = this.packed[this.entryIndex];
		if (entry === undefined) throw new Error("pack advanced past the last entry");
		this.handle = await open(entry.absolutePath, "r");
		this.hasher = new Bun.CryptoHasher("sha256");
		this.written = 0;
		this.entryStream = entry.stored ? new ZipPassThrough(entry.path) : new ZipDeflate(entry.path, { level: 6 });
		this.zip.add(this.entryStream);
	}

	private async finishEntry(): Promise<void> {
		const entryStream = this.entryStream;
		const hasher = this.hasher;
		const entry = this.packed[this.entryIndex];
		if (entryStream === null || hasher === null || entry === undefined) {
			throw new Error("finishing an entry that was never opened");
		}
		entryStream.push(new Uint8Array(0), true);
		this.completed.push({ path: entry.path, size: this.written, sha256: hasher.digest("hex") });
		const handle = this.handle;
		this.handle = null;
		if (handle !== null) await handle.close();
		this.entryStream = null;
		this.hasher = null;
		this.written = 0;
		this.entryIndex += 1;
		// OF-13: the entry loop's own count, guarded (a throwing observer can
		// neither break the pack nor change the archive).
		const onEntryDone = this.onEntryDone;
		if (onEntryDone !== undefined) {
			try {
				onEntryDone(this.entryIndex, this.packed.length);
			} catch {
				// Observational only — the pack goes on.
			}
		}
	}

	/** Written last: every other entry's checksum is known by now. */
	private packManifest(): void {
		const manifest: BackupManifest = {
			formatVersion: BACKUP_FORMAT_VERSION,
			kind: this.meta.kind,
			vtVersion: this.meta.vtVersion,
			lastMigrationCreatedAt: this.meta.migration.lastMigrationCreatedAt,
			appliedMigrationCount: this.meta.migration.appliedMigrationCount,
			createdAt: this.meta.createdAt,
			sourcePlatform: this.meta.sourcePlatform,
			secretsIncluded: this.meta.secretsIncluded,
			tracesIncluded: this.meta.tracesIncluded,
			entries: [...this.completed],
			skippedEntries: [...this.skippedEntries],
		};
		const bytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
		const stream = new ZipDeflate("manifest.json", { level: 6 });
		this.zip.add(stream);
		stream.push(bytes, true);
	}
}

/**
 * The packed list for a walked file set plus the snapshot entry, sorted by
 * archive path. Exported for the automatic backup (OF-4), which packs the
 * file-roots walk's files the same way — one list builder, never a fork.
 */
export function buildPackedList(dataDir: string, walkedFiles: readonly string[], tempSnapshotPath: string): readonly PackedEntry[] {
	const packed: PackedEntry[] = walkedFiles.map((relativePath) => ({
		path: relativePath,
		absolutePath: join(dataDir, ...relativePath.split("/")),
		stored: isStoredEntry(relativePath),
	}));
	packed.push({ path: SNAPSHOT_ARCHIVE_NAME, absolutePath: tempSnapshotPath, stored: false });
	packed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return packed;
}

// ─── Public API ──────────────────────────────────────────────────────────────

export interface CreateBackupInput {
	/** The install's data directory — the archive's root mirror. */
	readonly dataDir: string;
	/**
	 * The live SQLite database file path. Resolved by the caller from the
	 * runtime seam that opened the store (`VIBE_TAVERN_DB_PATH` honoured
	 * there) — never recomputed here.
	 */
	readonly dbPath: string;
	/** The API-keys checkbox. Default false; off → the five SECRET_COLUMNS are nulled in the copy and the copy is rebuilt so the keys' old bytes leave the image. */
	readonly secretsIncluded: boolean;
	/** The prompt-traces checkbox. Default false; off → the traces tables are emptied (the copy is rebuilt once for every requested exclusion). */
	readonly tracesIncluded: boolean;
	/** The running VT version (the adapter obtains it from the updater seam). */
	readonly vtVersion: string;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** OF-13: the pack pump's entry share — done/total after each packed
	 *  entry. Defaults to absent (no observer); the restore-point write
	 *  wires the staging share reporter in. */
	readonly onPackProgress?: (done: number, total: number) => void;
}

export interface CreatedVtBackup {
	/**
	 * The archive bytes, produced as they are consumed: backpressured per
	 * chunk, memory bounded, the temp snapshot removed on completion, on an
	 * error, and when the consumer cancels.
	 */
	readonly archive: ReadableStream<Uint8Array>;
	/** Content type for a download response. */
	readonly contentType: string;
	/**
	 * Mechanical default download name (`.vtbackup`). The route owns the
	 * user-facing wording and may override it.
	 */
	readonly suggestedFilename: string;
}

/** Reserve a unique temp snapshot path; an existing file is never overwritten.
 *  Exported for the automatic db-only backup (BR-3b), which snapshots through
 *  the same reserved, double-excluded temp path discipline. */
export async function freeTempSnapshotPath(backupsDir: string, createdAt: Date): Promise<string> {
	const stamp = createdAt.toISOString().replace(/[:.]/g, "-");
	for (let attempt = 0; attempt < 8; attempt++) {
		const candidate = join(backupsDir, `.tmp-vtbackup-${stamp}-${crypto.randomUUID().slice(0, 8)}.db`);
		const exists = await stat(candidate).then(
			() => true,
			() => false,
		);
		if (!exists) return candidate;
	}
	throw new Error("Could not reserve a free temp snapshot path under the backups folder.");
}

/**
 * Create a full-install backup. The async pre-phase (snapshot, scrub, walk)
 * runs to completion first, so its failures throw before any byte streams;
 * packing then happens lazily as the returned stream is pulled.
 */
export async function createVtBackup(input: CreateBackupInput): Promise<CreatedVtBackup> {
	const dataDir = resolve(input.dataDir);
	const dbPath = resolve(input.dbPath);
	const now = input.now ?? (() => new Date());
	const createdAt = now();

	if (!(await stat(dbPath).then(() => true, () => false))) {
		throw new Error(`No database found at ${dbPath} to back up.`);
	}
	const backupsDir = join(dataDir, "backups");
	await mkdir(backupsDir, { recursive: true });
	const tempSnapshotPath = await freeTempSnapshotPath(backupsDir, createdAt);

	try {
		// 1. Snapshot — the shared core opens the live DB read-only and produces
		// one consistent file; a torn partial destination is its own to remove.
		await vacuumIntoWithRetry(dbPath, tempSnapshotPath);

		// 2–3. Null secrets / empty traces + VACUUM — on the copy; read the
		// journal facts from the same copy.
		const migration = await scrubSnapshotCopy(tempSnapshotPath, input.secretsIncluded, input.tracesIncluded);

		// 4. Walk the data dir and hand the pack to the stream. The walk learns
		// the resolved live DB path so the database leaves the archive by its
		// RESOLVED path (the snapshot replaces it), whatever its file name.
		const walked = await walkDataDir(dataDir, dbPath);
		const packed = buildPackedList(dataDir, walked.files, tempSnapshotPath);
		const pump = new BackupArchivePump(
			packed,
			walked.skippedEntries,
			tempSnapshotPath,
			{
				kind: "full",
				vtVersion: input.vtVersion,
				createdAt: createdAt.toISOString(),
				sourcePlatform: process.platform,
				secretsIncluded: input.secretsIncluded,
				tracesIncluded: input.tracesIncluded,
				migration,
			},
			input.onPackProgress,
		);
		const stamp = createdAt.toISOString().replace(/:/g, "-");
		return {
			archive: pump.stream(),
			contentType: "application/zip",
			suggestedFilename: `vibe-tavern-${stamp}.vtbackup`,
		};
	} catch (error) {
		// Pre-phase failure: the temp snapshot is ours alone — remove it.
		await rm(tempSnapshotPath, { force: true });
		throw error;
	}
}
