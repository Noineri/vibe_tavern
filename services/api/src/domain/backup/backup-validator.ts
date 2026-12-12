/**
 * Staged-backup validation (DATA_BACKUP_RESTORE_PLAN BR-5, wave 3.2).
 *
 * An uploaded archive is untrusted input the day it comes back: this module
 * checks a staged upload IN FULL before anything else happens to it, and
 * produces the preview the restore flow shows. It never opens the live
 * database — the running install's migration journal arrives through the
 * `readRunningMigrationJournal` seam the adapter supplies (routes never run
 * SQL) — and it writes nothing outside the one extraction directory.
 *
 * The checks, in the wave's order:
 *   1. safe unzip — every entry name passes `resolveEntryPath`, no link
 *      entries, no duplicate names, all enforced by the ONE extractor
 *      (`extractArchive`, which accepts the `.vtbackup` extension). Nothing
 *      is ever extracted into the data dir itself: the destination is
 *      `<stagingRoot>/<uploadId>/extracted/`, inside BR-4's staging tree, so
 *      BR-4's start-up sweep reaches it however this unit ends.
 *   2. shape — a valid `manifest.json` at the archive root makes a manifest
 *      archive; without one, a `vibe-tavern.db` at the root or under exactly
 *      ONE top-level folder makes a legacy data-dir zip whose root is that
 *      folder (installs that predate the backup button). Anything else is
 *      not a backup. A manifest `formatVersion` newer than supported is
 *      refused as needing a newer VT. Manifest entry paths are checked
 *      twice for path safety: the shape parser rejects `.`/`..`/empty
 *      segments outright, and every checksum read re-derives the target
 *      through `resolveEntryPath` (the ONE path-safety check) — a crafted
 *      manifest can never point a read outside the extraction dir.
 *   3. legacy WAL reconciliation (RV-5a, legacy zips only) — a legacy zip of
 *      a RUNNING install carries the database together with its `-wal`
 *      sidecar, and the install's last committed transactions may live only
 *      in the log. Before exclusion and validation, the log is folded into
 *      the database ON AN ISOLATED COPY (`.tmp-`-named inside the upload
 *      dir, SQLite itself checkpoints it, `PRAGMA integrity_check` must
 *      answer ok) and the copy replaces the extracted DB — so the preview,
 *      the merge analysis and the replace swap all read the same committed
 *      data over the one extracted file. The folding never refuses: a log
 *      that cannot be folded in (no committed frame, a pair whose page
 *      sizes disagree — the one detectable foreign-log signal, any fold
 *      failure) leaves the extracted DB exactly as the archive carried it,
 *      and the sidecar's dropped-entry report says folded, or warns that
 *      the last changes may be missing (owner, 2026-12-12: the user is
 *      never blocked from trying to repair an install). A manifest archive
 *      carries no live sidecar — its `VACUUM INTO` snapshot supersedes any
 *      stray `-wal` — so reconciliation runs only for the legacy shape.
 *   4. exclusion drop — every extracted entry the ONE inventory list names
 *      (`isExcludedDataDirPath`) is removed from the extracted set right
 *      after the reconciliation and reported with the exclusion's reason.
 *      Matching folds letter case where the filesystem does (Windows, macOS):
 *      an archive entry named `Local-Provider-Auth` lands ON the install's
 *      `local-provider-auth` there, so it must drop the same way. The DB
 *      snapshot itself is the one exemption (the create side packs it
 *      outside the walk, the same way). This is the read side of the vault
 *      rule: `local-provider-auth/` is install-local — it never reaches the
 *      destination, whatever the API-key checkbox says. The folded (or
 *      lost-log) `-wal` sidecar's ordinary exclusion reason is replaced by
 *      the reconciliation's report.
 *   5. checksums — every manifest entry's size and SHA-256 must equal the
 *      extracted file's, and every remaining extracted file must be listed
 *      (an archive that carries content its manifest does not own would
 *      restore more than the preview shows). Dropped entries are not
 *      checksummed — they are not being restored.
 *   6. the DB — inspected READ-ONLY, without opening the extracted file
 *      itself: opening a WAL-mode DB — even read-only — makes SQLite create
 *      `-wal`/`-shm` sidecars NEXT TO it, and those excluded files would
 *      linger in the extracted set handed to BR-6 (Bun 1.4.4 exposes no
 *      `immutable` open and no URI filenames — probed). So the inspection
 *      runs on a byte-identical temp copy inside the upload directory
 *      (`.tmp-`-named, removed with its own sidecars after close); the
 *      extracted DB is never opened at all. `PRAGMA integrity_check` must
 *      answer `ok`.
 *   7. schema version — the snapshot's highest `created_at` from its own
 *      `__drizzle_migrations` (the number Drizzle compares; read the way
 *      the migration repair reads it — `ORDER BY created_at DESC LIMIT 1`,
 *      not merely the last-inserted row) against the running install's
 *      journal: newer → refused (update Vibe Tavern); older or equal →
 *      accepted, the normal migration run upgrades it at restore. A broken
 *      journal — the read itself throws (a `__drizzle_migrations` table
 *      without the `created_at` column), or the comparable value is missing
 *      or not a number — is a corrupt journal and is refused (a `Number()`
 *      coercion would turn it into NaN, and NaN comparisons silently bypass
 *      the guard). No journal at all (a pre-drizzle legacy DB) and an EMPTY
 *      journal table (bun:sqlite answers null for a missing row) are the
 *      oldest cases and are accepted — the plan refuses only a NEWER
 *      schema. The running reader is consulted only when the backup
 *      carries a journal version to compare.
 *   8. BR-7 merge analysis (only when the caller supplies `currentDbPath`):
 *      the staged snapshot is brought to the current shape on its own temp
 *      copy — `createDb` migrations plus the two storage passes with the
 *      staged data root as their `dataDir` — and compared against the
 *      current database, opened read-only by the analysis module; the
 *      per-root new/identical/conflict counts ride the preview. The
 *      extracted DB file itself is never opened here either way.
 *
 * The preview: VT version of the backup, date, counts per entity (one count
 * per ROOT_ENTITIES root — the one entity list; a missing table counts 0),
 * `secretsIncluded`, `tracesIncluded`, and (BR-7, when the caller supplies
 * the current DB path) the merge analysis's per-root
 * new/identical/conflict counts over the same entity list. A legacy zip
 * carries no manifest, so its version and date are unknown (null) and its
 * flags are the may-contain direction (true): the old DB holds whatever the
 * producing install held.
 *
 * After a SUCCESSFUL validation the extracted set stays staged for the
 * restore step (BR-6 reads `extractionDir`); after ANY refusal the
 * extraction directory is removed — a refused archive's bytes (a staging
 * tree can hold a snapshot with API keys) never linger past the refusal.
 * The staged archive file itself is BR-4's; this module never deletes it.
 *
 * Stable refusal reasons in `details.reason` (BR-10's i18n keys):
 * `invalid_staging_path`, `unknown_upload`, `unsafe_entry`,
 * `duplicate_entry`, `corrupt_archive`, `invalid_manifest`,
 * `newer_format_version`, `not_a_backup`, `unlisted_entry`, `missing_entry`,
 * `checksum_mismatch`, `db_missing`, `corrupt_db`, `schema_newer`,
 * `db_upgrade_failed` (BR-7: the merge analysis's copy could not be brought
 * to this VT's shape).
 */

import { Database } from "bun:sqlite";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { ArchiveExtractError, extractArchive, resolveEntryPath } from "../../server/archive-extract.js";
import { DomainError, unprocessable, validation } from "../../shared/errors.js";
import { ROOT_ENTITIES } from "./backup-inventory.js";
import { analyseStagedBackupForMerge, type MergeAnalysis } from "./backup-merge-analysis.js";
import { FOLDED_WAL_SIDECAR_REASON, LOST_WAL_SIDECAR_REASON, reconcileLegacyWalSidecars, type LegacyWalReconcileResult } from "./legacy-wal-reconcile.js";
import { FILESYSTEM_IS_CASE_INSENSITIVE, SNAPSHOT_ARCHIVE_NAME, isExcludedDataDirPath, matchingDataDirExclusion } from "./backup-service.js";
import { STAGED_ARCHIVE_NAME, backupStagingRoot } from "./upload-staging.js";
import { BACKUP_FORMAT_VERSION, type BackupManifest, type BackupManifestEntry, type BackupManifestSkippedEntry } from "./backup-manifest.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/** The running install's own migration journal, supplied by the adapter. */
export interface RunningMigrationJournal {
	/** `created_at` of the last applied migration, ms epoch; null when absent. */
	readonly lastCreatedAt: number | null;
	readonly appliedMigrationCount: number;
}

export type ReadRunningMigrationJournal = () => Promise<RunningMigrationJournal>;

export interface ValidateStagedBackupInput {
	/** The staged archive: `<stagingRoot>/<uploadId>/archive.vtbackup`. */
	readonly archivePath: string;
	/** The staging root — must be the data dir's own `backups/staging/`. */
	readonly stagingRoot: string;
	/** The install's data directory (owns the staging root). */
	readonly dataDir: string;
	/** The running install's journal reader (the adapter's seam). */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/**
	 * The current install's DB file path (the ONE runtime seam — never
	 * recomputed here). PRESENT → the merge analysis (BR-7) runs after every
	 * check and the preview carries its per-root new/identical/conflict
	 * counts; the current database is only ever read by the analysis module,
	 * opened read-only there. ABSENT → no analysis runs (the replace-restore
	 * staging and recovery staging re-validate without paying for it).
	 */
	readonly currentDbPath?: string;
	/**
	 * BR-8 (the merge staging's re-validation): true → the BR-7 analysis's
	 * upgraded snapshot copy is NOT removed and its path rides the result as
	 * {@link ValidatedBackup.mergeCopyPath} — the merge engine consumes it as
	 * the backup side, so the schema-upgraded content is produced ONCE.
	 * Requires `currentDbPath` (the analysis is what produces the copy).
	 */
	readonly keepMergeCopy?: boolean;
}

/** What the restore flow shows the user before any restore happens. */
export interface BackupPreview {
	/** The VT version that produced the backup; null for a legacy zip. */
	readonly vtVersion: string | null;
	/** When the backup was created; null for a legacy zip. */
	readonly createdAt: string | null;
	/** Rows per ROOT_ENTITIES root table in the extracted DB. */
	readonly entityCounts: Readonly<Record<string, number>>;
	readonly secretsIncluded: boolean;
	readonly tracesIncluded: boolean;
	/**
	 * BR-7: the merge analysis's per-root new/identical/conflict counts —
	 * present only when the caller supplied `currentDbPath`. Never-analysed
	 * roots (the traces family, the `assets` pseudo-root) carry zeros so the
	 * analysis covers the ONE entity list.
	 */
	readonly mergeAnalysis?: MergeAnalysis;
}

/** One extracted entry the exclusion list removed, with that exclusion's reason. */
export interface DroppedArchiveEntry {
	/** Data-dir-relative path with forward slashes. */
	readonly path: string;
	readonly reason: string;
}

/** A validated backup, staged for the restore step (BR-6 reads it here). */
export interface ValidatedBackup {
	readonly preview: BackupPreview;
	/** `<stagingRoot>/<uploadId>/extracted/` — kept after success. */
	readonly extractionDir: string;
	/** The extracted DB snapshot's absolute path (inside `extractionDir`). */
	readonly dbFile: string;
	/** The data-dir root inside `extractionDir`: "" for manifest archives, the single top-level folder for a legacy zip. */
	readonly rootPrefix: string;
	readonly droppedEntries: readonly DroppedArchiveEntry[];
	/** The parsed manifest; null for a legacy zip. */
	readonly manifest: BackupManifest | null;
	/** The schema-upgraded snapshot copy the merge staging consumes (BR-8) —
	 *  present only when the caller asked (`keepMergeCopy`); the caller owns
	 *  its removal. */
	readonly mergeCopyPath?: string;
}

// ─── Small helpers ───────────────────────────────────────────────────────────

/** Windows-tolerant path equality: both directions must be the same place. */
function samePath(a: string, b: string): boolean {
	return relative(a, b) === "" && relative(b, a) === "";
}

/**
 * File-name equality as THIS filesystem compares names: case-folded where
 * the platform's filesystem ignores case (the same platforms the exclusion
 * list folds for — an archive entry named `Vibe-Tavern.db` is the snapshot's
 * file there), exact elsewhere.
 */
function namesMatchOnThisFilesystem(a: string, b: string): boolean {
	return FILESYSTEM_IS_CASE_INSENSITIVE ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Regular files under `root`, as forward-slash relative paths (per-directory
 *  sorted). Exported for the replace-restore swap (BR-6/B), which enumerates
 *  the staged set with the same walk the validator's checks use — never a
 *  second walker. */
export async function walkFiles(root: string): Promise<string[]> {
	const files: string[] = [];
	async function walk(prefix: string): Promise<void> {
		const dirents = await readdir(join(root, ...prefix.split("/").filter(Boolean)), { withFileTypes: true });
		const sorted = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const dirent of sorted) {
			const relativePath = prefix === "" ? dirent.name : `${prefix}/${dirent.name}`;
			if (dirent.isDirectory()) {
				await walk(relativePath);
				continue;
			}
			if (dirent.isFile()) {
				files.push(relativePath);
			}
		}
	}
	await walk("");
	return files;
}

/**
 * Remove every extracted entry the exclusion list names, reporting each file
 * with its exclusion's reason. The DB snapshot is the one exemption — the
 * create side packs it outside the walked tree, and the restore side must
 * never treat the archive's own DB as an excluded entry. A live legacy zip
 * can carry `-wal`/`-shm` sidecars: they are excluded and reported here (a
 * log's stale pages over a database they do not belong to would corrupt it),
 * but the reconciliation (RV-5a) has already folded the log's committed
 * frames into the extracted DB when the pair allowed it — the sidecar's
 * ordinary exclusion reason is then replaced by the reconciliation's report
 * (folded, or the may-be-missing warning).
 */
async function dropExcludedEntries(scopeRoot: string, prefix: string, dbRelativePath: string, dropped: DroppedArchiveEntry[]): Promise<void> {
	const dirents = await readdir(join(scopeRoot, ...prefix.split("/").filter(Boolean)), { withFileTypes: true });
	const sorted = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const dirent of sorted) {
		const relativePath = prefix === "" ? dirent.name : `${prefix}/${dirent.name}`;
		if (namesMatchOnThisFilesystem(relativePath, dbRelativePath) && dirent.isFile()) continue;
		if (isExcludedDataDirPath(relativePath)) {
			if (dirent.isDirectory()) {
				// Recurse first so every FILE under an excluded folder is reported
				// by its own path; the rm below then only clears empty shells.
				await dropExcludedEntries(scopeRoot, relativePath, dbRelativePath, dropped);
				await rm(join(scopeRoot, ...relativePath.split("/")), { recursive: true, force: true });
				continue;
			}
			const exclusion = matchingDataDirExclusion(relativePath);
			await rm(join(scopeRoot, ...relativePath.split("/")), { recursive: true, force: true });
			dropped.push({
				path: relativePath,
				reason: exclusion === null ? "excluded from backups" : exclusion.reason,
			});
			continue;
		}
		if (dirent.isDirectory()) {
			await dropExcludedEntries(scopeRoot, relativePath, dbRelativePath, dropped);
		}
	}
}

// ─── The entry-path shape rule (shared with the marker gate) ────────────────

/**
 * Is this a safe data-dir-relative forward-slash ENTRY path — the ONE shape
 * rule for every relative path an archive entry or a pending-restore marker
 * names? Non-empty; no backslash; no NUL byte; no absolute or drive-qualified
 * prefix; no empty, `.`, or `..` segment.
 *
 * The manifest shape parser refuses a hostile entry with it before any file
 * is touched, and the startup hook's marker gate refuses a crafted marker
 * path with it before anything is moved (BR-6b/B) — one derivation, two
 * consumers, one refusal family. The DB's own entry name
 * (`vibe-tavern.db`) is a legal value.
 */
export function isSafeRelativeEntryPath(path: string): boolean {
	if (path.length === 0 || path.includes("\\") || path.includes("\0")) return false;
	if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return false;
	const segments = path.split("/");
	return !segments.some((segment) => segment.length === 0 || segment === "." || segment === "..");
}

// ─── Manifest parsing (untrusted JSON → the landed type) ─────────────────────

const SHA256_PATTERN = /^[0-9a-f]{64}$/; // the same shape the upload staging gate enforces on declared checksums

function invalidManifest(detail: string): DomainError {
	return unprocessable("The archive's manifest is not a backup manifest.", { reason: "invalid_manifest", detail });
}

function parseManifestEntry(raw: unknown): BackupManifestEntry {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalidManifest("entry is not an object");
	const record = raw as Record<string, unknown>;
	const path = record["path"];
	// Shape-level path safety, before any file is ever touched — the ONE rule
	// in isSafeRelativeEntryPath: an entry path with `.`/`..`/empty segments
	// is not a path the create side ever writes, and a traversal, absolute,
	// drive-qualified, backslash or NUL spelling would make the checksum step
	// read OUTSIDE the extraction dir (leaking outside files' sizes and
	// hashes in the error details). The checksum step re-derives every target
	// through resolveEntryPath besides — this is the cheap early refusal.
	if (typeof path !== "string" || !isSafeRelativeEntryPath(path)) {
		throw invalidManifest("entry path must be a relative forward-slash path without backslash, NUL, drive-qualified or absolute prefixes, or empty/'.'/..' segments");
	}
	const size = record["size"];
	if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) throw invalidManifest(`entry size for ${path} must be a non-negative integer`);
	const sha256 = record["sha256"];
	if (typeof sha256 !== "string" || !SHA256_PATTERN.test(sha256)) throw invalidManifest(`entry sha256 for ${path} must be 64 lowercase hex characters`);
	return { path, size, sha256 };
}

function parseManifestSkippedEntry(raw: unknown): BackupManifestSkippedEntry {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalidManifest("skipped entry is not an object");
	const record = raw as Record<string, unknown>;
	const path = record["path"];
	if (typeof path !== "string" || path.length === 0) throw invalidManifest("skipped entry path must be a non-empty string");
	const reason = record["reason"];
	if (typeof reason !== "string" || reason.length === 0) throw invalidManifest(`skipped entry reason for ${path} must be a non-empty string`);
	return { path, reason };
}

/**
 * Validate untrusted manifest JSON into the landed type. A `formatVersion`
 * newer than supported is refused as needing a newer VT before anything
 * else in the shape is judged.
 */
function parseManifest(raw: unknown): BackupManifest {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalidManifest("manifest is not an object");
	const record = raw as Record<string, unknown>;

	const formatVersion = record["formatVersion"];
	if (typeof formatVersion !== "number" || !Number.isInteger(formatVersion)) throw invalidManifest("formatVersion must be an integer");
	if (formatVersion > BACKUP_FORMAT_VERSION) {
		throw unprocessable("This backup was made by a newer Vibe Tavern — update Vibe Tavern to restore it.", {
			reason: "newer_format_version",
			manifestFormatVersion: formatVersion,
			supportedFormatVersion: BACKUP_FORMAT_VERSION,
		});
	}
	if (formatVersion !== BACKUP_FORMAT_VERSION) throw invalidManifest(`unsupported formatVersion ${formatVersion}`);

	const kind = record["kind"];
	if (kind !== "full" && kind !== "db-only") throw invalidManifest("kind must be \"full\" or \"db-only\"");
	const vtVersion = record["vtVersion"];
	if (typeof vtVersion !== "string" || vtVersion.length === 0) throw invalidManifest("vtVersion must be a non-empty string");
	const lastMigrationCreatedAt = record["lastMigrationCreatedAt"];
	if (lastMigrationCreatedAt !== null && (typeof lastMigrationCreatedAt !== "number" || !Number.isInteger(lastMigrationCreatedAt))) {
		throw invalidManifest("lastMigrationCreatedAt must be an integer or null");
	}
	const appliedMigrationCount = record["appliedMigrationCount"];
	if (typeof appliedMigrationCount !== "number" || !Number.isInteger(appliedMigrationCount) || appliedMigrationCount < 0) {
		throw invalidManifest("appliedMigrationCount must be a non-negative integer");
	}
	const createdAt = record["createdAt"];
	if (typeof createdAt !== "string" || createdAt.length === 0) throw invalidManifest("createdAt must be a non-empty string");
	const sourcePlatform = record["sourcePlatform"];
	if (typeof sourcePlatform !== "string") throw invalidManifest("sourcePlatform must be a string");
	const secretsIncluded = record["secretsIncluded"];
	if (typeof secretsIncluded !== "boolean") throw invalidManifest("secretsIncluded must be a boolean");
	const tracesIncluded = record["tracesIncluded"];
	if (typeof tracesIncluded !== "boolean") throw invalidManifest("tracesIncluded must be a boolean");
	const entries = record["entries"];
	if (!Array.isArray(entries)) throw invalidManifest("entries must be an array");
	const skippedEntries = record["skippedEntries"];
	if (!Array.isArray(skippedEntries)) throw invalidManifest("skippedEntries must be an array");

	const parsed: BackupManifest = {
		formatVersion: BACKUP_FORMAT_VERSION,
		kind,
		vtVersion,
		lastMigrationCreatedAt,
		appliedMigrationCount,
		createdAt,
		sourcePlatform,
		secretsIncluded,
		tracesIncluded,
		entries: entries.map(parseManifestEntry),
		skippedEntries: skippedEntries.map(parseManifestSkippedEntry),
	};
	return parsed;
}

// ─── Shape detection ─────────────────────────────────────────────────────────

/**
 * The legacy data-dir root: "" when `vibe-tavern.db` sits at the extraction
 * root, the ONE top-level folder name when the snapshot sits inside exactly
 * one (the archive of the data folder itself). Anything else is not a
 * backup.
 */
async function detectLegacyRoot(extractionDir: string): Promise<string> {
	const dirents = await readdir(extractionDir, { withFileTypes: true });
	const hasDbAtRoot = dirents.some((dirent) => dirent.isFile() && namesMatchOnThisFilesystem(dirent.name, SNAPSHOT_ARCHIVE_NAME));
	if (hasDbAtRoot) return "";
	const folders = dirents.filter((dirent) => dirent.isDirectory());
	if (folders.length === 1) {
		const folder = folders[0];
		const dbStat = await stat(join(extractionDir, folder.name, SNAPSHOT_ARCHIVE_NAME)).catch(() => null);
		if (dbStat !== null && dbStat.isFile()) return folder.name;
	}
	throw unprocessable("The uploaded archive is not a Vibe Tavern backup.", {
		reason: "not_a_backup",
		detail: "no manifest.json and no vibe-tavern.db at the archive root or under exactly one top-level folder",
	});
}

// ─── DB checks ───────────────────────────────────────────────────────────────

function tableExists(db: Database, table: string): boolean {
	return db.query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== null;
}

function countRows(db: Database, table: string): number {
	// Identifiers come from ROOT_ENTITIES — code-owned constants the BR-2
	// guard proves to exist; parameterization does not apply to identifiers.
	const row = db.query(`SELECT COUNT(*) AS count FROM "${table}"`).get() as { count: number };
	return Number(row.count);
}

// ─── The validator ───────────────────────────────────────────────────────────

/**
 * Validate a staged backup archive: extract, check in the order above, and
 * return the typed preview or refuse with a named `DomainError`. On any
 * refusal the extraction directory is removed; on success it stays staged
 * for the restore step.
 */
export async function validateStagedBackup(input: ValidateStagedBackupInput): Promise<ValidatedBackup> {
	// Staging layout guards, before any path is used: the extraction must land
	// inside the data dir's own staging tree (BR-4's start-up sweep is what
	// guarantees a staging tree never lingers holding snapshot bytes), and the
	// archive must be the staged upload the layout names.
	const stagingResolved = resolve(input.stagingRoot);
	if (!samePath(stagingResolved, resolve(backupStagingRoot(input.dataDir)))) {
		throw validation("The staging root must be the data dir's own backups/staging directory.", { reason: "invalid_staging_path" });
	}
	const archiveResolved = resolve(input.archivePath);
	const uploadDir = dirname(archiveResolved);
	if (dirname(uploadDir) !== stagingResolved || basename(archiveResolved) !== STAGED_ARCHIVE_NAME) {
		throw validation("The archive path must be a staged <uploadId>/archive.vtbackup inside the staging root.", { reason: "invalid_staging_path" });
	}

	const archiveStat = await stat(archiveResolved).catch(() => null);
	if (archiveStat === null || !archiveStat.isFile()) {
		throw new DomainError({
			kind: "NotFound",
			resource: "Backup upload",
			message: "No staged upload exists for this id.",
			details: { reason: "unknown_upload" },
		});
	}

	const extractionDir = join(uploadDir, "extracted");
	try {
		// Each validation sees exactly the archive's entries: any earlier
		// validation's extraction is removed first, so re-extracting into the
		// same upload dir (the replace-restore staging re-validates the SAME
		// upload, and BR-7's analysis runs the storage passes against the
		// staged tree) can never read residue the archive does not carry as
		// an unlisted entry. A refusal below removes the dir again anyway.
		await rm(extractionDir, { recursive: true, force: true });
		await mkdir(extractionDir, { recursive: true });
		try {
			await extractArchive(archiveResolved, extractionDir);
		} catch (error) {
			// EVERY extraction failure is the archive's fault, whatever shape it
			// surfaces in: ArchiveExtractError carries the coded refusals (path
			// safety, duplicates, not_an_archive) and, without a code, every
			// malformed record the reader names; an inflater's mid-stream error —
			// a truncated or corrupted entry — surfaces as a RAW error, not that
			// class. A hostile archive must never become a 500: a file that is
			// not a zip at all is "not a backup" (not_a_backup), a zip that
			// fails to extract is the named corrupt_archive refusal (the coded
			// one when known).
			if (error instanceof ArchiveExtractError) {
				throw unprocessable("The uploaded archive could not be extracted safely.", {
					reason: error.code === "not_an_archive" ? "not_a_backup" : (error.code ?? "corrupt_archive"),
					detail: error.message,
				});
			}
			throw unprocessable("The uploaded archive could not be extracted safely.", {
				reason: "corrupt_archive",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
		return await checkExtractedArchive(extractionDir, uploadDir, input.readRunningMigrationJournal, input.currentDbPath, input.keepMergeCopy === true);
	} catch (error) {
		// A refused archive's bytes never linger: staging must be empty of them
		// even before the next start-up sweep.
		await rm(extractionDir, { recursive: true, force: true });
		throw error;
	}
}

/** Checks 2–7 over the extracted tree (check 1, safe unzip, already passed).
 *  `uploadDir` hosts the DB inspection copy and the legacy WAL fold copy —
 *  `.tmp-` siblings of the extraction dir, never members of the extracted
 *  set. With `currentDbPath` the merge analysis (BR-7) runs after every
 *  check and its counts ride the preview; its refusals clean the extraction
 *  dir like every other refusal. */
async function checkExtractedArchive(
	extractionDir: string,
	uploadDir: string,
	readRunningMigrationJournal: ReadRunningMigrationJournal,
	currentDbPath: string | undefined,
	keepMergeCopy: boolean,
): Promise<ValidatedBackup> {
	// (2) shape — manifest or legacy data-dir zip.
	const files = await walkFiles(extractionDir);
	let manifest: BackupManifest | null = null;
	let rootPrefix = "";
	if (files.includes("manifest.json")) {
		let rawManifest: unknown;
		try {
			rawManifest = JSON.parse(await Bun.file(join(extractionDir, "manifest.json")).text());
		} catch (error) {
			throw unprocessable("The archive's manifest is not valid JSON.", {
				reason: "invalid_manifest",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
		manifest = parseManifest(rawManifest);
	} else {
		rootPrefix = await detectLegacyRoot(extractionDir);
	}
	const scopeRoot = rootPrefix === "" ? extractionDir : join(extractionDir, rootPrefix);
	const dbRelativePath = SNAPSHOT_ARCHIVE_NAME;
	const dbFile = join(scopeRoot, dbRelativePath);

	// (3) legacy WAL reconciliation (RV-5a) — a legacy zip of a RUNNING
	// install carries the database together with its `-wal` sidecar, and the
	// last committed transactions may live only in the log. The log is
	// folded into the database on an isolated copy BEFORE the exclusion drop
	// and every later read, so the preview, the merge analysis and the
	// replace swap all see the same committed data over the one extracted
	// file. A manifest archive needs no fold: its `VACUUM INTO` snapshot
	// supersedes any stray sidecar (which the exclusion drop removes as
	// unlisted-or-excluded as before). The fold NEVER refuses (owner,
	// 2026-12-12: the user is never blocked from trying to repair an
	// install) — every non-folded disposition keeps the archive's own DB,
	// and the sidecar's report below says what happened to the log.
	let walReconcile: LegacyWalReconcileResult | null = null;
	if (manifest === null) {
		walReconcile = await reconcileLegacyWalSidecars({ scopeRoot, dbRelativePath, uploadDir });
	}

	// (4) exclusion drop — the read side of the vault rule.
	const droppedEntries: DroppedArchiveEntry[] = [];
	await dropExcludedEntries(scopeRoot, "", dbRelativePath, droppedEntries);
	// The reconciled log's report replaces the sidecar's ordinary exclusion
	// reason: folded (the log's committed frames are IN the extracted DB the
	// restore carries), or the may-be-missing warning when the log carried
	// committed frames that did not land. "already-contained" and
	// "nothing-to-fold" keep the ordinary reason — nothing of the log went
	// missing.
	const { disposition: walDisposition, sidecarPath: walSidecarPath } = walReconcile ?? {};
	if (walSidecarPath !== undefined && (walDisposition === "folded" || walDisposition === "lost")) {
		const override = walDisposition === "folded" ? FOLDED_WAL_SIDECAR_REASON : LOST_WAL_SIDECAR_REASON;
		const sidecarIndex = droppedEntries.findIndex((entry) => namesMatchOnThisFilesystem(entry.path, walSidecarPath));
		if (sidecarIndex >= 0) droppedEntries[sidecarIndex] = { path: droppedEntries[sidecarIndex].path, reason: override };
	}

	// (5) manifest consistency and checksums.
	const droppedPaths = new Set(droppedEntries.map((entry) => entry.path));
	if (manifest !== null) {
		const listed = new Set(manifest.entries.map((entry) => entry.path));
		const remaining = await walkFiles(scopeRoot);
		const unlisted = remaining.find((path) => !listed.has(path));
		if (unlisted !== undefined) {
			throw unprocessable("The archive carries a file its manifest does not list.", { reason: "unlisted_entry", path: unlisted });
		}
		for (const entry of manifest.entries) {
			// Dropped entries are not being restored — their checksums are moot.
			if (droppedPaths.has(entry.path)) continue;
			// Path safety at the read, re-derived through the ONE check: a
			// manifest entry must resolve INSIDE the extraction dir, or the
			// archive lies about its own shape. (The shape parser already
			// refuses `.`/`..`/empty segments; this closes absolute, drive, and
			// any remaining spelling.)
			const safePath = resolveEntryPath(scopeRoot, entry.path);
			if (safePath === null) {
				throw invalidManifest(`entry path escapes the archive root: ${entry.path}`);
			}
			await assertEntryChecksum(entry, safePath);
		}
	}

	// (6) the DB — inspected read-only on a byte-identical temp copy INSIDE
	// the upload dir, never on the extracted file itself: opening a WAL-mode
	// DB, even with `readonly: true`, makes SQLite create `-wal`/`-shm`
	// sidecars NEXT TO the file, and those excluded files would linger in the
	// extracted set handed to BR-6 (Bun 1.4.4 exposes no `immutable` open and
	// rejects URI filenames — probed on the installed runtime). The copy
	// carries a `.tmp-` name, lives outside `extracted/`, and is removed with
	// its own sidecars when the inspection ends; the extracted DB is never
	// opened at all.
	const dbStat = await stat(dbFile).catch(() => null);
	if (dbStat === null || !dbStat.isFile()) {
		throw unprocessable("The backup does not carry a database snapshot.", { reason: "db_missing", path: dbRelativePath });
	}
	const inspectionDbPath = join(uploadDir, `.tmp-db-inspect-${crypto.randomUUID()}.db`);
	let entityCounts: Record<string, number>;
	let backupLastMigrationCreatedAt: number | null = null;
	try {
		await Bun.write(inspectionDbPath, Bun.file(dbFile));
		let db: Database;
		try {
			db = new Database(inspectionDbPath, { readonly: true });
		} catch (error) {
			throw unprocessable("The backup's database failed the integrity check.", {
				reason: "corrupt_db",
				detail: error instanceof Error ? error.message : String(error),
			});
		}
		try {
			let integrityRow: unknown;
			try {
				integrityRow = db.query("PRAGMA integrity_check").get();
			} catch (error) {
				throw unprocessable("The backup's database failed the integrity check.", {
					reason: "corrupt_db",
					detail: error instanceof Error ? error.message : String(error),
				});
			}
			const integrity = integrityRow as Record<string, unknown> | undefined;
			if (integrity === undefined || integrity["integrity_check"] !== "ok") {
				throw unprocessable("The backup's database failed the integrity check.", {
					reason: "corrupt_db",
					detail: String(integrity === undefined ? "no result" : integrity["integrity_check"]),
				});
			}

			// (7) schema version — the snapshot's own journal against the running
			// install's (the number Drizzle compares). Older or equal is accepted:
			// the normal migration run upgrades it at restore.
			if (tableExists(db, "__drizzle_migrations")) {
				// The journal's HIGHEST created_at, read the way the migration
				// repair reads it (`ORDER BY created_at DESC LIMIT 1`) — not
				// merely the last-inserted row. SQLite's type ordering puts text
				// above numbers, so a junk text row IS the max and is caught by
				// the numeric gate below; a Number() coercion would turn it into
				// NaN, and NaN comparisons silently bypass this guard. The read
				// has its own refusal: a journal table WITHOUT the created_at
				// column makes the query throw a raw SQLiteError, and a broken
				// journal is this validator's named corrupt_db refusal
				// (BR-6b/C) — never an unnamed 500.
				let row: unknown;
				try {
					row = db.query("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1").get();
				} catch (error) {
					throw unprocessable("The backup's database migration journal is corrupt.", {
						reason: "corrupt_db",
						detail: error instanceof Error ? error.message : String(error),
					});
				}
				// bun:sqlite answers null (not undefined) for a missing row: an
				// EMPTY journal table carries no comparable version, exactly like
				// an absent table, and is accepted the same way — the plan refuses
				// only a NEWER schema.
				const value = row !== null && typeof row === "object" ? (row as Record<string, unknown>)["created_at"] : undefined;
				if (value !== undefined) {
					if (typeof value !== "number" || !Number.isFinite(value)) {
						throw unprocessable("The backup's database migration journal is corrupt.", {
							reason: "corrupt_db",
							detail: `non-numeric created_at in __drizzle_migrations: ${String(value)}`,
						});
					}
					backupLastMigrationCreatedAt = value;
				}
			}
			if (backupLastMigrationCreatedAt !== null) {
				const running = await readRunningMigrationJournal();
				if (running.lastCreatedAt === null || backupLastMigrationCreatedAt > running.lastCreatedAt) {
					throw unprocessable("This backup's database schema is newer than this Vibe Tavern — update Vibe Tavern to restore it.", {
						reason: "schema_newer",
						backupLastMigrationCreatedAt,
						runningLastMigrationCreatedAt: running.lastCreatedAt,
					});
				}
			}

			entityCounts = {};
			for (const rule of ROOT_ENTITIES) {
				entityCounts[rule.root] = tableExists(db, rule.root) ? countRows(db, rule.root) : 0;
			}
		} finally {
			db.close();
		}
	} finally {
		// The inspection copy and any sidecars SQLite materialized next to it —
		// never a member of the extracted set.
		await rm(inspectionDbPath, { force: true });
		await rm(`${inspectionDbPath}-wal`, { force: true });
		await rm(`${inspectionDbPath}-shm`, { force: true });
	}

	// (8) BR-7: the merge analysis — the staged snapshot is brought to the
	// current shape on its own temp copy (migrations + the two storage
	// passes against the staged data root) and compared against the current
	// database read-only. The extracted DB file itself is never opened, and
	// a refusal here (the copy cannot be upgraded) cleans the extraction
	// dir like every other refusal via the caller's catch.
	let mergeAnalysis: MergeAnalysis | undefined;
	let mergeCopyPath: string | undefined;
	if (currentDbPath !== undefined) {
		const analysed = await analyseStagedBackupForMerge({
			extractionDir,
			dbFile,
			rootPrefix,
			currentDbPath,
			secretsIncluded: manifest === null ? true : manifest.secretsIncluded,
			keepCopy: keepMergeCopy === true,
		});
		mergeAnalysis = analysed.analysis;
		mergeCopyPath = analysed.copyPath ?? undefined;
	}

	return {
		preview: {
			vtVersion: manifest === null ? null : manifest.vtVersion,
			createdAt: manifest === null ? null : manifest.createdAt,
			entityCounts,
			secretsIncluded: manifest === null ? true : manifest.secretsIncluded,
			tracesIncluded: manifest === null ? true : manifest.tracesIncluded,
			mergeAnalysis,
		},
		extractionDir,
		dbFile,
		rootPrefix,
		droppedEntries,
		manifest,
		...(mergeCopyPath !== undefined ? { mergeCopyPath } : {}),
	};
}

/** One manifest entry's size and SHA-256 must equal the extracted file's. */
async function assertEntryChecksum(entry: BackupManifestEntry, absolutePath: string): Promise<void> {
	const fileStat = await stat(absolutePath).catch(() => null);
	if (fileStat === null || !fileStat.isFile()) {
		throw unprocessable("The archive is missing a file its manifest lists.", { reason: "missing_entry", path: entry.path });
	}
	if (fileStat.size !== entry.size) {
		throw unprocessable("A backup entry's size does not match the manifest.", {
			reason: "checksum_mismatch",
			path: entry.path,
			manifestSize: entry.size,
			actualSize: fileStat.size,
		});
	}
	const hasher = new Bun.CryptoHasher("sha256");
	const stream = Bun.file(absolutePath).stream();
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) hasher.update(value);
	}
	const actualSha256 = hasher.digest("hex");
	if (actualSha256 !== entry.sha256) {
		throw unprocessable("A backup entry's contents do not match the manifest checksum.", {
			reason: "checksum_mismatch",
			path: entry.path,
			manifestSha256: entry.sha256,
			actualSha256,
		});
	}
}
