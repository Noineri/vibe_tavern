/**
 * Untrusted manifest JSON → the landed `BackupManifest` type, and the
 * entry-path shape rule its parser leans on (moved VERBATIM from
 * backup-validator.ts, RV-5b: the storage-boundary additions pushed that
 * file over its 800-line arch-gate cap, and this parsing block is one
 * cohesive concern). The validator imports these — every importer of the
 * shape rule keeps its path through the validator's re-export.
 */

import { DomainError, unprocessable } from "../../shared/errors.js";
import { BACKUP_FORMAT_VERSION, type BackupManifest, type BackupManifestEntry, type BackupManifestKind, type BackupManifestSkippedEntry } from "./backup-manifest.js";
import { SNAPSHOT_ARCHIVE_NAME } from "./backup-service.js";
import { MERGE_FILE_ROOTS } from "./merge-file-plan.js";
import { isPortraitEntry, PORTRAIT_BACKUP_KIND } from "./backup-portraits.js";

// ─── The entry-path shape rule (shared with the marker gate) ────────────────

/**
 * Is this a safe data-dir-relative forward-slash ENTRY path — the ONE shape
 * rule for every relative path an archive entry or a pending-restore marker
 * names? Non-empty; no backslash; no NUL byte; no absolute or drive-qualified
 * prefix; no empty, `.`, or `..` segment.
 *
 * The manifest shape parser refuses a hostile entry with it before any file
 * is ever touched, and the startup hook's marker gate refuses a crafted marker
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

export function isSafeRelativeEntrySegment(segment: string): boolean {
	return isSafeRelativeEntryPath(segment) && !segment.includes("/") && !segment.includes(":");
}

// ─── Manifest parsing (untrusted JSON → the landed type) ─────────────────────

const SHA256_PATTERN = /^[0-9a-f]{64}$/; // the same shape the upload staging gate enforces on declared checksums

export function invalidManifest(detail: string): DomainError {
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
 * A partial kind's own entry scope — the shape contract the producing side
 * packs by, refused here so an archive cannot claim a kind and carry files
 * outside it (the swap would land them where the kind says nothing lives):
 * `db-only` carries the snapshot alone; `db-and-files` carries the snapshot
 * plus files under the file-only content roots (`merge-file-plan.ts`'s
 * `MERGE_FILE_ROOTS`); `full` carries the whole data dir, unrestricted.
 * The check runs on the manifest's own entry list, before any file is read.
 */
export function entryInsideKindScope(kind: BackupManifestKind, path: string): boolean {
	if (kind === "db-only") return path === SNAPSHOT_ARCHIVE_NAME;
	if (kind === "db-and-files" || kind === PORTRAIT_BACKUP_KIND) {
		return path === SNAPSHOT_ARCHIVE_NAME || MERGE_FILE_ROOTS.some((root) => path.startsWith(`${root.path}/`))
			|| (kind === PORTRAIT_BACKUP_KIND && isPortraitEntry(path));
	}
	return true;
}

/**
 * Validate untrusted manifest JSON into the landed type. A `formatVersion`
 * newer than supported is refused as needing a newer VT before anything
 * else in the shape is judged.
 */
export function parseManifest(raw: unknown): BackupManifest {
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
	if (kind !== "full" && kind !== "db-only" && kind !== "db-and-files" && kind !== PORTRAIT_BACKUP_KIND) throw invalidManifest("unrecognized backup kind");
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

	const parsedEntries = entries.map(parseManifestEntry);
	// The partial kinds' entry scope (see entryInsideKindScope): an archive
	// claiming a kind while carrying entries outside it is a manifest that
	// lies about its own shape — refused here, before any file is read.
	for (const entry of parsedEntries) {
		if (!entryInsideKindScope(kind, entry.path)) {
			throw invalidManifest(`entry ${entry.path} is outside what a "${kind}" backup carries`);
		}
	}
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
		entries: parsedEntries,
		skippedEntries: skippedEntries.map(parseManifestSkippedEntry),
	};
	return parsed;
}
