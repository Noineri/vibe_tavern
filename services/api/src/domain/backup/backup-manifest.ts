/**
 * The .vtbackup manifest — the contract between backup creation (BR-3) and
 * every consumer that reads a backup back (BR-5 validation, BR-6 replace
 * swap, BR-3b's db-only kind).
 *
 * Layout (cross-unit contract; changing it is an escalation, not a choice):
 * the zip root mirrors the data-dir root — `manifest.json` at the root, the
 * DB snapshot as `vibe-tavern.db` at the root, every included file at its
 * data-dir-relative path with forward slashes. No directory entries.
 *
 * The manifest is written LAST, after every other entry's bytes have streamed
 * through the archive, because it carries each entry's size and SHA-256 as
 * the bytes are hashed. Its own entry is therefore listed nowhere: `entries`
 * covers every OTHER entry of the archive, in archive order.
 *
 * The migration fact is the snapshot's own schema version: Drizzle decides
 * what to apply by comparing `created_at` of the journal's last entry
 * (`__drizzle_migrations`), so that is what the manifest records — read from
 * the snapshot copy, not from the live DB.
 */

/** Bumped when the archive layout or the manifest shape changes meaningfully. */
export const BACKUP_FORMAT_VERSION = 1;

/**
 * What a backup carries. `"full"` is the whole-install backup the Data
 * settings section creates; `"db-only"` is the older automatic startup
 * backup (BR-3b) — the DB snapshot alone; `"db-and-files"` is the automatic
 * startup backup since OF-4 (the owner's decision of 2026-12-13): the DB
 * snapshot plus every file of the file-only content roots
 * (`merge-file-plan.ts`'s `MERGE_FILE_ROOTS` — the user themes and the
 * file-backed skill libraries), still without media and traces.
 */
export type BackupManifestKind = "full" | "db-only" | "db-and-files" | "db-files-and-avatars";

/** One packed archive entry, as described by the manifest. */
export interface BackupManifestEntry {
	/** Data-dir-relative path with forward slashes; the snapshot is `vibe-tavern.db`. */
	readonly path: string;
	/** Uncompressed byte size of the entry's contents. */
	readonly size: number;
	/** SHA-256 of the entry's contents, lowercase hex. */
	readonly sha256: string;
}

/**
 * A data-dir entry the walker deliberately did not archive — a symbolic link
 * (never followed, never archived as a link) or another non-regular entry.
 * Recorded so a backup is never silently incomplete.
 */
export interface BackupManifestSkippedEntry {
	/** Data-dir-relative path with forward slashes. */
	readonly path: string;
	/** Why the entry was skipped. */
	readonly reason: string;
}

/** The manifest itself. All fields are required; consumers may rely on them. */
export interface BackupManifest {
	readonly formatVersion: typeof BACKUP_FORMAT_VERSION;
	readonly kind: BackupManifestKind;
	/** The VT version that produced the backup. */
	readonly vtVersion: string;
	/** `created_at` of the snapshot's last applied migration, ms epoch; null when the journal is absent (a legacy DB). */
	readonly lastMigrationCreatedAt: number | null;
	/** How many journal entries the snapshot's `__drizzle_migrations` carries. */
	readonly appliedMigrationCount: number;
	/** ISO timestamp of when the backup was created. */
	readonly createdAt: string;
	/** `process.platform` of the producing install. */
	readonly sourcePlatform: string;
	readonly secretsIncluded: boolean;
	readonly tracesIncluded: boolean;
	/** Every packed entry except the manifest itself, in archive order. */
	readonly entries: readonly BackupManifestEntry[];
	readonly skippedEntries: readonly BackupManifestSkippedEntry[];
}
