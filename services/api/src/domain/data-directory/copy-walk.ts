/**
 * The ONE walk of a data directory a copy consumes (extracted from
 * copy-inventory.ts at DS-7, unchanged in its semantics — the size ratchet's
 * remedy and the DRY rule's demand: the copy OPERATION (copy-operation.ts)
 * needs the very same per-file list the inventory (copy-inventory.ts)
 * accounted its totals from, so the tree walk and its classification live
 * HERE, once, and both consumers read this module — a second hand-rolled
 * walk beside this one would be copy #2 of a shared derivation).
 *
 * What this module owns (moved, not forked — copy-inventory's header carried
 * these rules first and keeps its accounting half):
 *   - the copy VOCABULARY: `CopyMode` (the plan's two flows), the
 *     mode-independent `CopyFileCategory` and `copyCategoryTravels`;
 *   - the one classification `classifyCopyPath` — the live-DB trio by
 *     RESOLVED path, the atomic-write temps and the package-only seed at any
 *     depth, the access material at any depth (the portable clone's
 *     exclusions, the corrections' line), and the root caches as their own
 *     named category;
 *   - the Windows destination-name rule (`unmappableWindowsPathDetail`) —
 *     decided on the NAME, before any size is read;
 *   - the tree WALK itself: per-directory sorted order (deterministic
 *     offender and accounting order on every platform), symbolic links
 *     recorded and never followed, non-regular entries recorded, a file that
 *     vanishes mid-walk recorded in `skipped`, and a source directory the
 *     process cannot read failing LOUDLY (an unaccounted subtree must never
 *     become an under-counted copy — the inventory's own contract, kept
 *     verbatim).
 *
 * The answer carries every walked file with its category, its travels
 * verdict, its lstat size and its unmappable detail, plus the per-category
 * totals and the skipped records — facts the inventory turns into its
 * refusals and capacity, and the operation turns into its stream list.
 * Nothing here refuses a copy and nothing writes: the WALK is the shared
 * observation; the decisions on top of it are each consumer's own.
 *
 * Case folds exactly where the filesystem does (backup-service.ts's one
 * derivation, `FILESYSTEM_IS_CASE_INSENSITIVE`), supplied by the caller as
 * an input so this module stays pure of platform probes and testable on any
 * host.
 */

import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR_EXCLUSIONS, type DataDirExclusion } from "../backup/backup-inventory.js";
import { isLiveDbDataDirPath } from "../backup/backup-service.js";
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

// ─── The one exclusion selection ──────────────────────────────────────────────

/**
 * One selected entry of the ONE list (backup-inventory.ts) — the names and
 * their reasons are read there, never re-spelled here. A missing entry is a
 * red import-time canary, never a silent no-op: the selection below is
 * stale exactly when the list stopped carrying what it promised.
 */
function exclusionOf(entry: string): DataDirExclusion {
	const found = DATA_DIR_EXCLUSIONS.find((candidate) => candidate.entry === entry);
	if (found === undefined) {
		throw new Error(`DATA_DIR_EXCLUSIONS no longer carries "${entry}" — the copy walk's selection is stale`);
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

/** Is this one path segment the access material — the vault or the mobile
 *  token — folded ALWAYS (not by the host)? The portable guarantee is
 *  about a Windows destination a clone or an archive entry would land on,
 *  and a case-variant vault name is exactly the spelling a crafted archive
 *  would try: over-refusing a hostile spelling is the safe side. ONE
 *  derivation, exported for the inventory's archive-entry rule to reuse —
 *  never a second spelling of it anywhere. */
export function isAccessMaterialSegment(segment: string): boolean {
	return segmentMatchesExclusion(segment, VAULT_EXCLUSION, true) || segmentMatchesExclusion(segment, MOBILE_TOKEN_EXCLUSION, true);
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
	//    clone's exclusion, at any depth (the corrections' rule).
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
export function unmappableWindowsPathDetail(relativePath: string): string | null {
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

// ─── The walk ─────────────────────────────────────────────────────────────────

export interface CopyCategoryTotals {
	readonly files: number;
	readonly bytes: number;
}

/** One walked file — every fact both consumers need; `size` is null only
 *  where the NAME was refused before any size could be read (a reserved
 *  device name cannot be lstat'd through the normal path on Windows). */
export interface WalkedCopyFile {
	/** Data-dir-relative, forward slashes — the copy's own canonical form. */
	readonly relativePath: string;
	readonly category: CopyFileCategory;
	/** Does this file ride a copy of the walk's mode? */
	readonly travels: boolean;
	readonly size: number | null;
	/** The Windows destination-name refusal when the name cannot land —
	 *  carried as a fact; the consumers decide (the inventory collects its
	 *  offenders, the operation refuses loudly). */
	readonly unmappableDetail: string | null;
}

/** The walk's answer — the files in per-directory sorted order, the
 *  skipped records, and the per-category accounting the inventory
 *  republishes. */
export interface CopyWalkResult {
	readonly files: readonly WalkedCopyFile[];
	/** Links, non-regular entries and files that vanished mid-walk —
	 *  recorded, never silently omitted. */
	readonly skipped: readonly { readonly path: string; readonly reason: string }[];
	readonly categories: Readonly<Record<CopyFileCategory, CopyCategoryTotals>>;
	/** Travels files the walk could size (not unmappable, not vanished) —
	 *  the inventory's cargo totals, unchanged in their meaning. */
	readonly includedFiles: number;
	readonly includedBytes: number;
}

export interface CopyWalkInput {
	/** The source — an absolute library root (a CWD-anchored walk is
	 *  exactly the ambiguity this plan forbids; the caller asserts). */
	readonly dataDir: string;
	readonly mode: CopyMode;
	/** The install's RESOLVED live database, as a data-dir-relative path
	 *  (backup-service.ts's `liveDbDataDirRelative` — the ONE derivation),
	 *  or null when the DB sits outside the walked root. */
	readonly liveDbRelativePath: string | null;
	/** The host's case verdict (backup-service.ts's derivation). */
	readonly caseInsensitive: boolean;
}

/** The walk's own accumulator — mutable inside, frozen in the answer. */
interface MutableTotals {
	files: number;
	bytes: number;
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
 * Walk a data directory once — the ONE walk (see the module header). Every
 * file lands in the answer with its category and size; nothing is refused
 * and nothing is written. The only throws are the loud ones the inventory
 * already owned: a source directory the process cannot read (an unaccounted
 * subtree must never become an under-counted copy).
 */
export async function walkCopyTree(input: CopyWalkInput): Promise<CopyWalkResult> {
	const perCategory: Record<CopyFileCategory, MutableTotals> = emptyCategoryTotals();
	const files: WalkedCopyFile[] = [];
	const skipped: { path: string; reason: string }[] = [];
	let includedFiles = 0;
	let includedBytes = 0;

	async function walk(segments: readonly string[]): Promise<void> {
		const dirents = await readdir(join(input.dataDir, ...segments), { withFileTypes: true });
		// Per-directory sort: deterministic offender and accounting order on
		// every platform (readdir order is not guaranteed).
		const sorted = [...dirents].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const dirent of sorted) {
			const childSegments = [...segments, dirent.name];
			const relativePath = childSegments.join("/");
			if (dirent.isSymbolicLink()) {
				skipped.push({ path: relativePath, reason: "symbolic link — not followed, not copied" });
				perCategory["non-regular"].files += 1;
				continue;
			}
			if (dirent.isDirectory()) {
				await walk(childSegments);
				continue;
			}
			if (!dirent.isFile()) {
				skipped.push({ path: relativePath, reason: "not a regular file — skipped" });
				perCategory["non-regular"].files += 1;
				continue;
			}
			const category = classifyCopyPath(relativePath, input.liveDbRelativePath, input.caseInsensitive);
			const travels = copyCategoryTravels(category, input.mode);
			// The destination-name rule runs on the NAME, before any size is
			// read: a reserved device name cannot be lstat'd through the
			// normal path on Windows at all, and the refusal needs no size.
			if (travels) {
				const unmappableDetail = unmappableWindowsPathDetail(relativePath);
				if (unmappableDetail !== null) {
					files.push({ relativePath, category, travels, size: null, unmappableDetail });
					continue;
				}
			}
			const entryStat = await lstat(join(input.dataDir, ...childSegments)).catch(() => null);
			if (entryStat === null) {
				skipped.push({ path: relativePath, reason: "vanished or unreadable while the copy walk walked — recorded, never silently omitted" });
				continue;
			}
			perCategory[category].files += 1;
			perCategory[category].bytes += entryStat.size;
			files.push({ relativePath, category, travels, size: entryStat.size, unmappableDetail: null });
			if (!travels) continue;
			includedFiles += 1;
			includedBytes += entryStat.size;
		}
	}
	await walk([]);

	return { files, skipped, categories: perCategory, includedFiles, includedBytes };
}
