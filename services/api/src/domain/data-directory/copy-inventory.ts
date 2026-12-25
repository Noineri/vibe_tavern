/**
 * The copy inventory (DS-6 of the data-directory switch plan) — the ONE
 * classification of everything a data-directory copy touches, before
 * anything is published: every file of the source tree in its category,
 * the live database's snapshot plan with its secret facts, the bytes the
 * destination must hold, and the refusals the plan names — unmappable
 * paths, insufficient capacity, unsupported individual file sizes, and
 * the unknown-archive refusal — decided BEFORE publication (DS-7's copy
 * operation consumes this answer; wave 4 shows its facts).
 *
 * Two copy modes, the plan's two sentences:
 *   - `same-pc` — "carry the ENTIRE settled data directory, including
 *     media, skills, themes, traces, API keys, machine-local access
 *     state, logs, completed backups and model caches": every category
 *     except the live DB trio (the snapshot replaces raw sidecars), the
 *     package-only seed and the atomic-write temps. The vault and the
 *     mobile token ride — it is the same machine and the same user.
 *   - `portable` — everything the same-PC copy carries EXCEPT the access
 *     material, at ANY depth: `local-provider-auth/` (the SIWC OAuth
 *     vault) and `mobile-access.json` (the install-local mobile token)
 *     never ride a clone, wherever they sit — including inside a
 *     prior-install tree (`backups/replaced-<stamp>/…`), which is the
 *     whole point of the depth rule: the backup inventory's
 *     `DATA_DIR_EXCLUSIONS` matches the FIRST path segment only, so
 *     access material inside a moved-aside prior install is classified
 *     by NOTHING today — this unit builds that classification.
 *
 * What rides DELIBERATELY, pinned by the corrections: the library stamp
 * `.vibe-tavern-library-stamp.json` travels in both modes (a copy is the
 * same library content at a new path — its identity rides with it); the
 * fresh-install seed `.vibe-tavern-fresh-install.json` NEVER travels (a
 * package marker is not library content, wherever a copy of a package put
 * it); `.tmp-` names never travel (the atomic writes' temps). The
 * selection records (`VibeTavernLocation/<installKind>.json`,
 * `.vibe-tavern-location.json`) are not seen by this walk at all: they
 * live OUTSIDE the movable library by design (location-policy.ts), so no
 * rule here has to exclude them.
 *
 * The database, in both modes: the live DB and its `-wal`/`-shm` sidecars
 * never ride as ordinary files — the copy stages a consistent `VACUUM
 * INTO` snapshot instead (update-db-snapshot.ts, the plan's "never copy
 * live DB sidecars as ordinary files"), and the destination needs the
 * snapshot's workspace: the committed state of the DB plus its WAL. The
 * API keys ride (SECRET_COLUMNS are preserved — the credential policy
 * that disconnects OAuth pairings on the portable clone touches no key
 * column: copy-credential-policy.ts); the portable clone's pairings are
 * DISCONNECTED while a same-PC copy carries them ("machine-local access
 * state" rides). A prior-install tree's own `vibe-tavern.db` is NOT the
 * live database: it rides byte-faithfully as history, pairings inert
 * without their vault, exactly like the archives that hold the same
 * rows — only the clone's LIVE database gets the deliberate disconnect.
 *
 * The portable clone's included backups are verified, each one, before
 * the clone may carry it — the plan's "verify included backups do not
 * reintroduce active sessions": a `.vtbackup` rides only when its
 * manifest is this build's format and lists no access material, AND the
 * zip's own directory owns every entry it carries (a hand-made archive
 * with an unlisted vault file is refused, not shipped). An updater
 * pre-update snapshot rides as the updater's own named recovery point
 * (update-db-snapshot.ts's one name derivation). Anything ELSE that is a
 * file in the app's backups territory refuses the clone with the file
 * named — the plan's line: "refuse the clone with a precise explanation
 * rather than silently dropping files or shipping credentials". A user
 * folder merely NAMED `backups` deeper in the content is not app
 * territory and is never verified — only the data root's own backups
 * folder and the backups folders inside recognized prior-install trees
 * are places a restore ever reads (the chain rule below).
 *
 * The answer carries facts and stable reason codes, never a sentence the
 * user reads (the boot's refusal precedent, boot-resolution.ts; wave 4
 * owns every text). The `detail` lines are developer-facing facts.
 *
 * The walk follows the repo's walker conventions (the archive walker's
 * and the skill scanner's own: per-directory sorted order, symbolic
 * links recorded and never followed, non-regular entries recorded —
 * never silently incomplete), with deliberately different SEMANTICS from
 * backup-service.ts's `walkDataDir`: this walk lstats sizes for capacity,
 * classifies depth-independently, and reads archives to verify them. A
 * source directory the process cannot read fails the inventory loudly
 * (an unaccounted subtree must never become an under-counted copy); a
 * file that vanishes mid-walk is recorded in `skipped`, and a name the
 * platform cannot lstat at all (a reserved device name planted through
 * `\\?\`) is refused by its NAME before any size is read.
 *
 * Capacity follows the staging boundary's ONE discipline
 * (storage-errors.ts): needed bytes are the included files plus the
 * snapshot workspace plus the optional program payload (DS-9/DS-10's
 * fact) plus the ONE small margin; a probe that cannot answer never
 * refuses — the need is unknown, never proven absent, and a write that
 * then fails is classified at DS-7's own boundary.
 */

import { lstat, readdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { DomainError, validation } from "../../shared/errors.js";
import { DATA_DIR_EXCLUSIONS, type DataDirExclusion } from "../backup/backup-inventory.js";
import { FILESYSTEM_IS_CASE_INSENSITIVE, isLiveDbDataDirPath, liveDbDataDirRelative } from "../backup/backup-service.js";
import { STAGING_SPACE_MARGIN_BYTES, statFreeBytes, type StatFreeBytes } from "../backup/storage-errors.js";
import { parseManifest } from "../backup/backup-manifest-parse.js";
import { isMergeAsideDirName, isReplacedDirName } from "../backup/restore-point-retention.js";
import { listZipEntryNames, readArchiveManifestJson } from "../../server/archive-extract.js";
import { isPreUpdateSnapshotName } from "../update/update-db-snapshot.js";
import { FRESH_INSTALL_SEED_FILENAME } from "../../server/data-directory/fresh-install-seed.js";

// ─── Modes and categories ─────────────────────────────────────────────────────

/** The plan's two copy flows: the same-machine copy-and-switch and the
 *  independent portable Windows clone. */
export type CopyMode = "same-pc" | "portable";

/**
 * What one walked file IS — mode-independent; the mode decides whether a
 * category travels (copyCategoryTravels). Every file the walk sees lands in
 * exactly one of these, so nothing is silently omitted.
 */
export type CopyFileCategory =
	| "content" // media, skills, themes, traces folders, logs, archives — rides both modes
	| "cache" // the re-downloadable model caches at the data root — rides both modes
	| "access-state" // the SIWC vault and the mobile token — rides same-PC, never a clone
	| "live-db" // the live DB and its sidecars — the snapshot replaces them, both modes
	| "package-marker" // the fresh-install seed — a package marker, never library content
	| "temp-write" // `.tmp-` atomic-write temps — never travel
	| "non-regular"; // links and other non-regular entries — recorded, never followed

/** Does this category ride a copy of this mode? */
export function copyCategoryTravels(category: CopyFileCategory, mode: CopyMode): boolean {
	switch (category) {
		case "content":
		case "cache":
			return true;
		case "access-state":
			return mode === "same-pc";
		case "live-db":
		case "package-marker":
		case "temp-write":
		case "non-regular":
			return false;
	}
}

// ─── The one exclusion selection ─────────────────────────────────────────────

/**
 * One selected entry of the ONE list (backup-inventory.ts) — the names and
 * their reasons are read there, never re-spelled here. A missing entry is a
 * red import-time canary, never a silent no-op: the selection below is
 * stale exactly when the list stopped carrying what it promised.
 */
function exclusionOf(entry: string): DataDirExclusion {
	const found = DATA_DIR_EXCLUSIONS.find((candidate) => candidate.entry === entry);
	if (found === undefined) {
		throw new Error(`DATA_DIR_EXCLUSIONS no longer carries "${entry}" — the copy inventory's selection is stale`);
	}
	return found;
}

/** The seed and the temps never travel in EITHER mode (the corrections'
 *  facts); the vault and the mobile token are the portable clone's access
 *  exclusions. Nothing else from the list is selected: logs, backups and
 *  caches RIDE a copy (the backup list slims archives; a copy carries the
 *  settled directory whole), and `manifest.json` is the backup archive's
 *  own reserved name, not a copy concern. */
const SEED_EXCLUSION = exclusionOf(FRESH_INSTALL_SEED_FILENAME);
const TEMP_EXCLUSION = exclusionOf(".tmp-");
const VAULT_EXCLUSION = exclusionOf("local-provider-auth");
const MOBILE_TOKEN_EXCLUSION = exclusionOf("mobile-access.json");

/** The re-downloadable caches the storage usage report lists separately
 *  (their `usageKind: "cache"`) — one category for the accounting, taken
 *  from the same one list. */
const ROOT_CACHE_EXCLUSIONS = DATA_DIR_EXCLUSIONS.filter((exclusion) => exclusion.usageKind === "cache");

/** One walked SEGMENT against one selected exclusion — the copy's own
 *  matching rule, deliberately different from the backup list's: an `exact`
 *  entry matches the segment at ANY DEPTH (the corrections' line — the
 *  portable exclusions must hold inside a prior-install tree, where the
 *  backup list's first-segment rule sees nothing), and a `prefix` entry
 *  matches the segment start wherever it sits (the file store writes
 *  `.tmp-` beside its target at any depth). Case folds exactly where the
 *  filesystem does (backup-service.ts's derivation). */
function segmentMatchesExclusion(segment: string, exclusion: DataDirExclusion, caseInsensitive: boolean): boolean {
	const foldedSegment = caseInsensitive ? segment.toLowerCase() : segment;
	const foldedEntry = caseInsensitive ? exclusion.entry.toLowerCase() : exclusion.entry;
	return exclusion.kind === "exact" ? foldedSegment === foldedEntry : foldedSegment.startsWith(foldedEntry);
}

/**
 * The one classification of a walked data-dir-relative path (forward
 * slashes). Pure: no filesystem, the live DB's resolved relative path and
 * the host's case verdict arrive as inputs. The live-DB comparison follows
 * its own derivation in domain/backup (`isLiveDbDataDirPath`, which folds
 * by the host's platform, not this function's argument) — the one place
 * the two folds differ, documented there.
 */
export function classifyCopyPath(relativePath: string, liveDbRelativePath: string | null, caseInsensitive: boolean): CopyFileCategory {
	// 1. The live database trio, by RESOLVED path — a renamed live DB is
	//    live; a nested prior-install DB is content and rides as history.
	if (isLiveDbDataDirPath(relativePath, liveDbRelativePath)) return "live-db";
	const segments = relativePath.split("/");
	// 2. The atomic-write temps and the package-only seed — never travel,
	//    either mode, at any depth.
	if (segments.some((segment) => segmentMatchesExclusion(segment, TEMP_EXCLUSION, caseInsensitive))) return "temp-write";
	if (segments.some((segment) => segmentMatchesExclusion(segment, SEED_EXCLUSION, caseInsensitive))) return "package-marker";
	// 3. The access material — the same-PC copy's cargo, the portable
	//    clone's exclusion, at any depth (the module header's rule).
	if (segments.some((segment) => segmentMatchesExclusion(segment, VAULT_EXCLUSION, caseInsensitive))) return "access-state";
	if (segments.some((segment) => segmentMatchesExclusion(segment, MOBILE_TOKEN_EXCLUSION, caseInsensitive))) return "access-state";
	// 4. The root caches — a named category so the accounting shows what a
	//    re-download replaces; a same-named folder deeper in the tree is
	//    ordinary content (the storage report's own root-only semantics).
	const first = caseInsensitive ? segments[0].toLowerCase() : segments[0];
	if (ROOT_CACHE_EXCLUSIONS.some((exclusion) => exclusion.kind === "exact" && first === (caseInsensitive ? exclusion.entry.toLowerCase() : exclusion.entry))) {
		return "cache";
	}
	return "content";
}

// ─── The Windows destination-name rule ───────────────────────────────────────

/** Characters a Windows file name cannot hold (Win32's own set; a segment
 *  from readdir can no longer contain separators by the time it is one). */
const WINDOWS_INVALID_NAME_CHARACTERS = /[<>:"|?*\x00-\x1f]/;

/** The reserved device names — matched on the base name (up to the first
 *  dot, so `con.txt` is as reserved as `con`). COM/LPT beyond 9 and the
 *  superscript spellings are deliberately absent: refusing more than the
 *  filesystem actually reserves blocks a repair (the owner's rule). */
const WINDOWS_RESERVED_BASE_NAMES = new Set([
	"con", "prn", "aux", "nul",
	"com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
	"lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
]);

/** Why a data-dir-relative path cannot land on a Windows destination, or
 *  null when it can. Developer-facing fact lines, never interface copy. */
function unmappableWindowsPathDetail(relativePath: string): string | null {
	for (const segment of relativePath.split("/")) {
		if (WINDOWS_INVALID_NAME_CHARACTERS.test(segment)) {
			return `the segment "${segment}" carries a character Windows file names cannot hold`;
		}
		const firstDot = segment.indexOf(".");
		const base = (firstDot === -1 ? segment : segment.slice(0, firstDot)).toLowerCase();
		if (WINDOWS_RESERVED_BASE_NAMES.has(base)) {
			return `the segment "${segment}" is a Windows reserved device name`;
		}
		if (/[. ]$/.test(segment)) {
			return `the segment "${segment}" ends with a dot or space Windows strips`;
		}
	}
	return null;
}

/** Can this data-dir-relative path be created on a Windows destination at
 *  all? The destination of BOTH copy modes is a Windows folder — the rule
 *  is mode-independent. */
export function isUnmappableWindowsPath(relativePath: string): boolean {
	return unmappableWindowsPathDetail(relativePath) !== null;
}

// ─── The answer ──────────────────────────────────────────────────────────────

export interface CopyCategoryTotals {
	readonly files: number;
	readonly bytes: number;
}

/** The live database's own plan — the snapshot the copy stages, and the
 *  secret facts about what rides inside it. */
export interface CopyDatabasePlan {
	/** The live DB file's size, wherever it lies (inside the data dir or
	 *  outside it through the `VIBE_TAVERN_DB_PATH` seam). */
	readonly dbBytes: number;
	/** The live WAL's committed bytes — the part of the state the raw file
	 *  alone does not hold; 0 when no WAL exists. */
	readonly walBytes: number;
	/** dbBytes + walBytes — the workspace the destination needs for the
	 *  self-contained `VACUUM INTO` snapshot. */
	readonly snapshotWorkspaceBytes: number;
	/** The five SECRET_COLUMNS ride both copy modes — a copy never nulls
	 *  a key (the credential policy touches no key column). A literal
	 *  type: there is no mode that drops them. */
	readonly apiKeys: "carried";
	/** `carried` on the same-PC copy (machine-local access state rides);
	 *  `disconnected` on the portable clone (copy-credential-policy.ts is
	 *  the mechanism DS-7 applies to the snapshot). */
	readonly oauthPairings: "carried" | "disconnected";
}

/** One refusing file — the path, the stable code (where the family has
 *  sub-codes) and the developer-facing fact line. */
export interface CopyRefusalOffender {
	readonly path: string;
	readonly code?: string;
	readonly detail: string;
}

/** The plan's refusals, decided before publication. Facts and stable
 *  reason codes, never a sentence; wave 4 maps each code to the
 *  owner-agreed text. When several families hold at once the answer
 *  carries the first in a fixed order — unmappable, then oversized, then
 *  the backup-verification families, then capacity (capacity last
 *  because it needs the walk's completed totals). */
export type CopyInventoryRefusal =
	| { readonly kind: "refused"; readonly reason: "unmappable_path"; readonly offenders: readonly CopyRefusalOffender[] }
	| {
		readonly kind: "refused";
		readonly reason: "oversized_file";
		readonly maxFileBytes: number;
		readonly offenders: readonly (CopyRefusalOffender & { readonly bytes: number })[];
  }
	| {
		readonly kind: "refused";
		readonly reason: "unrecognized_backup_file" | "unverifiable_backup_archive" | "backup_archive_access_material";
		readonly offenders: readonly CopyRefusalOffender[];
  }
	| { readonly kind: "refused"; readonly reason: "insufficient_capacity"; readonly neededBytes: number; readonly freeBytes: number };

export interface CopyInventoryOk {
	readonly kind: "ok";
	readonly mode: CopyMode;
	/** Files and bytes that ride this mode (content + cache, plus the
	 *  access state on a same-PC copy) — the copy's own cargo, before the
	 *  snapshot workspace and the margin are added. */
	readonly includedFiles: number;
	readonly includedBytes: number;
	/** Every category accounted, files and bytes, riding or not. */
	readonly categories: Readonly<Record<CopyFileCategory, CopyCategoryTotals>>;
	readonly database: CopyDatabasePlan;
	/** DS-9/DS-10's program payload fact, when the caller supplies one. */
	readonly programPayloadBytes: number;
	/** includedBytes + the snapshot workspace + the program payload + the
	 *  staging margin (storage-errors.ts's ONE small margin). */
	readonly neededBytes: number;
	/** The destination's free bytes when the probe answered; null when it
	 *  could not (the probe never refuses — the need is unknown, never
	 *  proven absent). */
	readonly freeBytes: number | null;
	/** Links, non-regular entries and files that vanished mid-walk —
	 *  recorded, never silently omitted. */
	readonly skipped: readonly { readonly path: string; readonly reason: string }[];
}

export type CopyInventory = CopyInventoryOk | CopyInventoryRefusal;

export interface CopyInventoryInput {
	/** The source — this install's active library root, absolute (a
	 *  CWD-anchored walk is exactly the ambiguity this plan forbids). */
	readonly dataDir: string;
	readonly mode: CopyMode;
	/** The install's RESOLVED live database, absolute, wherever the
	 *  `VIBE_TAVERN_DB_PATH` seam put it — the snapshot's source and the
	 *  walk's live-DB rule. */
	readonly liveDbPath: string;
	/** The destination the caller chose (DS-5's inspection answer) — used
	 *  only for the capacity probe. */
	readonly destinationPath: string;
	/** DS-9/DS-10's verified program payload size, when the copy carries
	 *  one (the portable clone's distribution); default 0. */
	readonly programPayloadBytes?: number;
	/** The destination filesystem's per-file limit, when the caller knows
	 *  one (a FAT32 flash drive holds 4 GiB − 1 byte in one file). Absent —
	 *  the default — no individual size is refused: the capacity check
	 *  still guards the whole plan. */
	readonly destinationMaxFileBytes?: number;
	/** RV-5b's free-space probe seam — production uses the ONE real probe;
	 *  a test answers without touching a disk. */
	readonly statFree?: StatFreeBytes;
	/** Progress/observability line sink (the probe's warning rides it). */
	readonly log?: (line: string) => void;
}

function assertAbsolute(field: string, value: string): void {
	if (value.length === 0 || !isAbsolute(value)) {
		throw validation(`the copy inventory's ${field} must be an absolute path`, {
			reason: "path_not_absolute",
			field,
			value,
		});
	}
}

// ─── The app's backups territory ──────────────────────────────────────────────

/**
 * Is this folder the app's own backups territory — the data root's
 * `backups/` folder itself, or a `backups/` folder inside a RECOGNIZED
 * prior-install tree (`replaced-<stamp>` / `replaced-by-merge-<stamp>`, the
 * two folder patterns restore-point-retention.ts owns)? The chain from the
 * data root must run only through `backups` folders and recognized
 * prior-install names; anything else — a user folder merely NAMED backups
 * deeper in the content — is not a place a restore ever reads, and the
 * portable verification never reaches into it.
 */
function insideRecognizedBackupsFolder(parentSegments: readonly string[], caseInsensitive: boolean): boolean {
	const isBackupsSegment = (segment: string): boolean => (caseInsensitive ? segment.toLowerCase() : segment) === "backups";
	if (parentSegments.length === 0) return false;
	if (!isBackupsSegment(parentSegments[0])) return false;
	if (!isBackupsSegment(parentSegments[parentSegments.length - 1])) return false;
	for (let index = 1; index < parentSegments.length - 1; index += 1) {
		const segment = parentSegments[index];
		if (isBackupsSegment(segment)) continue;
		if (isReplacedDirName(segment) || isMergeAsideDirName(segment)) continue;
		return false;
	}
	return true;
}

/** An archive entry path against the portable access exclusions — folded
 *  ALWAYS (not by the host): the guarantee is about the Windows destination
 *  the archive would extract onto, and a case-variant vault name is exactly
 *  the spelling a crafted archive would try. Over-refusing a hostile
 *  spelling is the safe side. */
function isAccessMaterialEntryPath(entryPath: string): boolean {
	return entryPath.split("/").some(
		(segment) => segmentMatchesExclusion(segment, VAULT_EXCLUSION, true) || segmentMatchesExclusion(segment, MOBILE_TOKEN_EXCLUSION, true),
	);
}

// ─── The walk ─────────────────────────────────────────────────────────────────

interface MutableTotals {
	files: number;
	bytes: number;
}

interface WalkState {
	readonly perCategory: Record<CopyFileCategory, MutableTotals>;
	readonly skipped: { path: string; reason: string }[];
	readonly unmappable: CopyRefusalOffender[];
	readonly oversized: (CopyRefusalOffender & { bytes: number })[];
	readonly unrecognized: CopyRefusalOffender[];
	readonly unverifiable: CopyRefusalOffender[];
	readonly accessMaterial: CopyRefusalOffender[];
	includedFiles: number;
	includedBytes: number;
}

function emptyCategoryTotals(): Record<CopyFileCategory, MutableTotals> {
	return {
		content: { files: 0, bytes: 0 },
		cache: { files: 0, bytes: 0 },
		"access-state": { files: 0, bytes: 0 },
		"live-db": { files: 0, bytes: 0 },
		"package-marker": { files: 0, bytes: 0 },
		"temp-write": { files: 0, bytes: 0 },
		"non-regular": { files: 0, bytes: 0 },
	};
}

/**
 * The inventory — the plan's DS-6 answer. Walks the source once, accounts
 * for every file in its category, verifies the portable clone's included
 * backups, and decides the plan's refusals before publication. The only
 * throws are the loud input validations, a missing live database (a
 * caller error — the copy runs on a live install), and a source directory
 * the process cannot read (an unaccounted subtree must never become an
 * under-counted copy); every plan-level decision is a typed value.
 */
export async function buildCopyInventory(input: CopyInventoryInput): Promise<CopyInventory> {
	assertAbsolute("dataDir", input.dataDir);
	assertAbsolute("liveDbPath", input.liveDbPath);
	assertAbsolute("destinationPath", input.destinationPath);
	const programPayloadBytes = input.programPayloadBytes ?? 0;
	if (!Number.isSafeInteger(programPayloadBytes) || programPayloadBytes < 0) {
		throw validation("the copy inventory's program payload bytes must be a non-negative integer", {
			reason: "invalid_program_payload_bytes",
			programPayloadBytes,
		});
	}
	if (input.destinationMaxFileBytes !== undefined && (!Number.isSafeInteger(input.destinationMaxFileBytes) || input.destinationMaxFileBytes <= 0)) {
		throw validation("the copy inventory's destination per-file limit must be a positive integer", {
			reason: "invalid_destination_max_file_bytes",
			destinationMaxFileBytes: input.destinationMaxFileBytes,
		});
	}

	const log = input.log ?? (() => {});
	const dataDir = resolve(input.dataDir);
	const caseInsensitive = FILESYSTEM_IS_CASE_INSENSITIVE;
	const liveDbRelative = liveDbDataDirRelative(dataDir, input.liveDbPath);

	// The live database's own workspace, read directly at its resolved path
	// wherever the seam put it: the destination stages a `VACUUM INTO`
	// snapshot, so it needs room for the committed state of the DB and WAL.
	let dbBytes: number;
	try {
		dbBytes = (await stat(input.liveDbPath)).size;
	} catch (error) {
		const errno = (error as NodeJS.ErrnoException).code;
		if (errno === "ENOENT") {
			throw validation("the copy inventory's live database does not exist", {
				reason: "live_db_missing",
				path: input.liveDbPath,
			});
		}
		throw error;
	}
	const walBytes = await stat(`${input.liveDbPath}-wal`).then(
		(walStat) => walStat.size,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return 0;
			throw error;
		},
	);

	const state: WalkState = {
		perCategory: emptyCategoryTotals(),
		skipped: [],
		unmappable: [],
		oversized: [],
		unrecognized: [],
		unverifiable: [],
		accessMaterial: [],
		includedFiles: 0,
		includedBytes: 0,
	};

	/** One portable verification of a file in the app's backups territory:
	 *  only an artifact this build can vouch for rides. A `.vtbackup` must
	 *  be a manifest archive of this build's format whose manifest lists no
	 *  access material and whose zip directory owns every entry it carries;
	 *  an updater pre-update snapshot is the updater's own named recovery
	 *  point; anything else names itself in the refusal. A legacy or
	 *  foreign zip cannot be vouched for without extracting it — and one
	 *  made before the backup button may carry a raw vault — so the plan's
	 *  line answers for it: refuse the clone, never drop silently, never
	 *  ship the bytes. */
	const verifyBackupArtifact = async (childSegments: readonly string[], relativePath: string): Promise<void> => {
		const name = childSegments[childSegments.length - 1];
		if (isPreUpdateSnapshotName(name)) return;
		if (!name.toLowerCase().endsWith(".vtbackup")) {
			state.unrecognized.push({
				path: relativePath,
				detail: "the file is not a Vibe Tavern backup archive or update snapshot",
			});
			return;
		}
		const archivePath = join(dataDir, ...childSegments);
		const entryNames = await listZipEntryNames(archivePath);
		if (entryNames === null) {
			state.unverifiable.push({
				path: relativePath,
				code: "unreadable_archive",
				detail: "the archive's zip directory cannot be read",
			});
			return;
		}
		const manifestRaw = await readArchiveManifestJson(archivePath);
		if (manifestRaw === null) {
			state.unverifiable.push({
				path: relativePath,
				code: "no_manifest",
				detail: "the archive carries no readable backup manifest (a legacy or foreign zip)",
			});
			return;
		}
		let manifest: ReturnType<typeof parseManifest>;
		try {
			manifest = parseManifest(manifestRaw);
		} catch (error) {
			// parseManifest's own refusal reasons are the codes to carry
			// (invalid_manifest, newer_format_version — the validator's
			// vocabulary, one situation, one code).
			const reason = error instanceof DomainError && typeof error.details?.reason === "string" ? error.details.reason : "invalid_manifest";
			state.unverifiable.push({
				path: relativePath,
				code: reason,
				detail: error instanceof Error ? error.message : String(error),
			});
			return;
		}
		const carried = manifest.entries.find((entry) => isAccessMaterialEntryPath(entry.path));
		if (carried !== undefined) {
			state.accessMaterial.push({
				path: relativePath,
				detail: `the archive's manifest lists ${carried.path} — access material no Vibe Tavern backup carries`,
			});
			return;
		}
		const listed = new Set(manifest.entries.map((entry) => entry.path));
		const unlisted = entryNames.find(
			(entryName) => entryName !== "manifest.json" && !entryName.endsWith("/") && !entryName.endsWith("\\") && !listed.has(entryName),
		);
		if (unlisted !== undefined) {
			state.unverifiable.push({
				path: relativePath,
				code: "unlisted_archive_entry",
				detail: `the archive carries an entry its manifest does not own (${unlisted})`,
			});
		}
	};

	async function walk(segments: readonly string[]): Promise<void> {
		const dirents = await readdir(join(dataDir, ...segments), { withFileTypes: true });
		// Per-directory sort: deterministic offender and accounting order on
		// every platform (readdir order is not guaranteed).
		const sorted = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const dirent of sorted) {
			const childSegments = [...segments, dirent.name];
			const relativePath = childSegments.join("/");
			if (dirent.isSymbolicLink()) {
				state.skipped.push({ path: relativePath, reason: "symbolic link — not followed, not copied" });
				state.perCategory["non-regular"].files += 1;
				continue;
			}
			if (dirent.isDirectory()) {
				await walk(childSegments);
				continue;
			}
			if (!dirent.isFile()) {
				state.skipped.push({ path: relativePath, reason: "not a regular file — skipped" });
				state.perCategory["non-regular"].files += 1;
				continue;
			}
			const category = classifyCopyPath(relativePath, liveDbRelative, caseInsensitive);
			const travels = copyCategoryTravels(category, input.mode);
			// The destination-name rule runs on the NAME, before any size is
			// read: a reserved device name cannot be lstat'd through the
			// normal path on Windows at all, and the refusal needs no size.
			if (travels) {
				const unmappableDetail = unmappableWindowsPathDetail(relativePath);
				if (unmappableDetail !== null) {
					state.unmappable.push({ path: relativePath, detail: unmappableDetail });
					continue;
				}
			}
			const entryStat = await lstat(join(dataDir, ...childSegments)).catch(() => null);
			if (entryStat === null) {
				state.skipped.push({ path: relativePath, reason: "vanished or unreadable while the inventory walked — recorded, never silently omitted" });
				continue;
			}
			state.perCategory[category].files += 1;
			state.perCategory[category].bytes += entryStat.size;
			if (!travels) continue;
			state.includedFiles += 1;
			state.includedBytes += entryStat.size;
			if (input.destinationMaxFileBytes !== undefined && entryStat.size > input.destinationMaxFileBytes) {
				state.oversized.push({
					path: relativePath,
					detail: `the file is ${entryStat.size} bytes; the destination filesystem holds at most ${input.destinationMaxFileBytes} in one file`,
					bytes: entryStat.size,
				});
				continue;
			}
			if (input.mode === "portable" && insideRecognizedBackupsFolder(childSegments.slice(0, -1), caseInsensitive)) {
				await verifyBackupArtifact(childSegments, relativePath);
			}
		}
	}
	await walk([]);

	// The refusal families in the module header's fixed order.
	if (state.unmappable.length > 0) {
		return { kind: "refused", reason: "unmappable_path", offenders: state.unmappable };
	}
	const maxFileBytes = input.destinationMaxFileBytes;
	if (maxFileBytes !== undefined && state.oversized.length > 0) {
		return { kind: "refused", reason: "oversized_file", maxFileBytes, offenders: state.oversized };
	}
	if (state.unrecognized.length > 0) {
		return { kind: "refused", reason: "unrecognized_backup_file", offenders: state.unrecognized };
	}
	if (state.unverifiable.length > 0) {
		return { kind: "refused", reason: "unverifiable_backup_archive", offenders: state.unverifiable };
	}
	if (state.accessMaterial.length > 0) {
		return { kind: "refused", reason: "backup_archive_access_material", offenders: state.accessMaterial };
	}

	// Capacity: needed bytes are the walk's own totals plus the snapshot
	// workspace, the optional program payload and the ONE small margin. The
	// probe follows the staging boundary's discipline: it never refuses
	// blind — the need is unknown, never proven absent.
	const snapshotWorkspaceBytes = dbBytes + walBytes;
	const neededBytes = state.includedBytes + snapshotWorkspaceBytes + programPayloadBytes + STAGING_SPACE_MARGIN_BYTES;
	let freeBytes: number | null = null;
	try {
		freeBytes = await (input.statFree ?? statFreeBytes)(input.destinationPath);
	} catch (error) {
		log(`[copy] the free-space probe could not answer for ${input.destinationPath} — the inventory proceeds unprobed (${error instanceof Error ? error.message : String(error)})`);
	}
	if (freeBytes !== null && freeBytes < neededBytes) {
		return { kind: "refused", reason: "insufficient_capacity", neededBytes, freeBytes };
	}

	return {
		kind: "ok",
		mode: input.mode,
		includedFiles: state.includedFiles,
		includedBytes: state.includedBytes,
		categories: state.perCategory,
		database: {
			dbBytes,
			walBytes,
			snapshotWorkspaceBytes,
			apiKeys: "carried",
			oauthPairings: input.mode === "portable" ? "disconnected" : "carried",
		},
		programPayloadBytes,
		neededBytes,
		freeBytes,
		skipped: state.skipped,
	};
}
