/**
 * The target inspection (DS-5 of the data-directory switch plan) — the ONE
 * preview a candidate data-directory target goes through before anything
 * is published into it: the composition that walks the target's own path,
 * decides the unsafe families through the pure table (target-safety.ts)
 * and reads an existing library's database through its temp copy
 * (library-db-preview.ts). The unit's required result — a safe preview
 * with no mutation — is the composition's own contract: the target's
 * tree is never written (the inspection copy and every sidecar it
 * materializes live in the CALLER's scratch directory), no library stamp
 * is minted (the stamp is read as a fact, never written), and the answer
 * carries the preview's own baseline facts so a later operation can
 * refuse a target that changed after the preview (sameTargetPreview —
 * the DS-7 publication reads them back and compares).
 *
 * The walk ("normalize real paths, case, aliases and existing
 * ancestors" — the plan's line): the spelled target is resolved, then
 * every EXISTING component is lstat'ed from the filesystem root down, so
 * a link anywhere in the chain is seen before anything is compared, and
 * the deepest existing node is resolved through realpath — the ONE
 * normalization that folds case to the real spelling, resolves aliases
 * (8.3 short names, SUBST drives, junctions) and anchors the not-yet-
 * existing tail to the real parent that would hold it. The REAL path is
 * what every comparison runs on, and what the answer carries: a link
 * cannot disguise an unsafe root, and an alias of a safe one is answered
 * as the real location it is.
 *
 * The answers — facts and stable reason codes, never a sentence (the
 * boot's refusal precedent, boot-resolution.ts; wave 4 owns every text):
 *   - `empty` — the destination is an empty directory, or does not exist
 *     under an existing (creatable) parent: usable for a copy.
 *   - `vt-library` — the target carries a `vibe-tavern.db` marker (the
 *     same file the first-use resolver probes; the stamp is identity,
 *     not the marker). The library's database facts ride inside, the
 *     library's own stamp token as the identity fact.
 *   - `unrelated-contents` — a drive root or foreign folder: never
 *     mixed into, but a usable PARENT for a new dedicated child after
 *     preview (the plan's line) — `parentCandidate` is the fact wave 4
 *     builds that offer on.
 *   - `unavailable` — the target cannot be reached or read at all: a
 *     missing root (a drive that is not mounted), a path through a plain
 *     file, a listing the process cannot make, a dangling link.
 *   - `unsafe` — the pure table's refusal (target-safety.ts carries the
 *     families): self-copy, nesting, in-use roots, the application
 *     payload/rollback directories, link escapes.
 *
 * In-use roots are the CALLER's facts, by design: the roots this
 * machine's install uses or has staged (the active root, the record's
 * pending and previous locations) are supplied as inputs, and the
 * comparison runs on real paths — the honest, sidecar-free way the plan's
 * "reject … in-use roots" is decided. No file lock is probed and none is
 * needed: bun:sqlite exposes no immutable open and no URI filenames
 * (probed, backup-db-inspect.ts:10-11), and opening the target's own
 * database to test a lock would create the sidecars this preview forbids
 * — the ONLY targets this preview can honestly call in use are the ones
 * the caller knows about, and a library whose writer is actively
 * committing still previews correctly through its copied WAL (the
 * committed frames fold; a torn tail folds to its last commit, SQLite's
 * own model).
 *
 * The one sanctioned adjacent root is the distribution's own `data/`
 * (the plan's line): the answer carries the fact on every safe row, so
 * the copy flows can sanction it and the later publication can refuse to
 * publish over it when occupied — the occupancy is the answer's own
 * classification, never a separate derivation.
 *
 * Every path input must be absolute — the folder dialog's answer, the
 * boot's active root, the caller's scratch root. A relative one is a
 * programming error and is refused loudly (first-use.ts's discipline: a
 * CWD-anchored library location is exactly the silent replacement this
 * plan forbids).
 */

import { lstat, readdir, realpath, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { validation } from "../../shared/errors.js";
import { FILESYSTEM_IS_CASE_INSENSITIVE } from "../backup/backup-service.js";
import { readLiveDbStamp, liveDbStampEquals, type LiveDbStamp } from "../backup/live-db-stamp.js";
import type { ReadRunningMigrationJournal } from "../backup/backup-validator.js";
import type { StatFreeBytes } from "../backup/storage-errors.js";
import { readLibraryStamp } from "../../server/data-directory/library-stamp.js";
import {
	decideTargetSafety,
	isSanctionedAdjacentDataRoot,
	type NestingDirection,
	type UnsafeTargetReason,
} from "./target-safety.js";
import { previewLibraryDb, type LibraryDbPreview, type WriteInspectionCopy } from "./library-db-preview.js";

/** The DB file that marks a directory as an existing VT library — the same
 *  literal the first-use resolver probes and the location policy derives
 *  (first-use.ts, location-policy.ts: a probe literal, not a second path
 *  derivation). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

/** Why a target cannot be reached or read — stable codes; wave 4 maps each
 *  to the owner-agreed sentence. */
export type UnavailableTargetReason = "missing_ancestor" | "not_a_directory" | "unreadable" | "broken_link";

export interface TargetInspectionInput {
	/** The user's chosen path, as the folder selection returned it —
	 *  absolute, any spelling; the answer normalizes it. */
	readonly target: string;
	/** This process's active library root — the copy flow's source and the
	 *  self-copy/nesting comparisons' anchor. Absolute. */
	readonly activeRoot: string;
	/** Other roots this machine's install uses or has staged (the record's
	 *  pending and previous locations) — the caller's facts, compared by
	 *  equality. */
	readonly inUseRoots?: readonly string[];
	/** The distribution's own program directory, when the caller knows one
	 *  (the executable's or package root): anchors the application
	 *  payload/rollback families and the sanctioned adjacent root. */
	readonly programDir?: string;
	/** The caller-owned scratch directory the inspection's temp database
	 *  copy lives in (library-db-preview.ts): created when absent, empty
	 *  again when the answer returns. Absolute. */
	readonly inspectionScratchDir: string;
	/** The running install's migration journal — the schema comparison's
	 *  other side (the adapter's seam, the same type the backup validator
	 *  reads). */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/** RV-5b: the free-space probe seam the inspection copy's room ask goes
	 *  through. Defaults to the ONE real probe; a test injects its own
	 *  answer. */
	readonly statFree?: StatFreeBytes;
	/** OF-1 test seam at the real copy boundary (library-db-preview.ts). */
	readonly writeInspectionCopy?: WriteInspectionCopy;
}

/** The preview's own baseline facts — what "the target changed after the
 *  preview" is compared against: the target's existence, its top-level
 *  entry count and the database's write stamp (the live stamp's four
 *  numbers, live-db-stamp.ts — the same baseline the restore stagings
 *  retake their copies on). The DS-7 publication re-inspects and
 *  compares through {@link sameTargetPreview}. */
export interface InspectedTargetFacts {
	/** The normalized spelling the caller passed (resolve of it). */
	readonly spelled: string;
	/** The REAL resolved path — aliases and links folded, the not-yet-
	 *  existing tail anchored to the real existing parent. */
	readonly real: string;
	readonly exists: boolean;
	readonly topLevelEntryCount: number;
	readonly dbStamp: LiveDbStamp | null;
}

export type TargetInspection =
	| { readonly kind: "empty"; readonly target: InspectedTargetFacts; readonly sanctionedAdjacentRoot: boolean }
	| {
			readonly kind: "vt-library";
			readonly target: InspectedTargetFacts;
			readonly db: LibraryDbPreview;
			/** The library's own stamp token, read as a fact — absent until
			 *  an install confirms the library; inspecting never writes one. */
			readonly libraryToken: string | null;
			/** The stamp's app version (DS-3b) — the version of the Vibe
			 *  Tavern that last wrote the library; null where the stamp is
			 *  absent or predates the field. */
			readonly libraryVersion: string | null;
			readonly sanctionedAdjacentRoot: boolean;
	  }
	| {
			readonly kind: "unrelated-contents";
			readonly target: InspectedTargetFacts;
			/** A drive root or unrelated folder is a usable PARENT for a new
			 *  dedicated child after preview (the plan's line) — the fact wave
			 *  4 builds the offer on; user data is never mixed into the
			 *  folder's own contents. */
			readonly parentCandidate: true;
			readonly sanctionedAdjacentRoot: boolean;
	  }
	| { readonly kind: "unavailable"; readonly reason: UnavailableTargetReason; readonly detail: string; readonly spelled: string }
	| {
			readonly kind: "unsafe";
			readonly reason: UnsafeTargetReason;
			readonly detail: string;
			readonly spelled: string;
			readonly real: string;
			readonly direction?: NestingDirection;
	  };

/** Two preview baselines read equal — the target did not change between
 *  the preview and the later comparison. Strict on every fact: any moved
 *  number or existence is a change. */
export function sameTargetPreview(a: InspectedTargetFacts, b: InspectedTargetFacts): boolean {
	return (
		a.exists === b.exists
		&& a.topLevelEntryCount === b.topLevelEntryCount
		&& (a.dbStamp === null
			? b.dbStamp === null
			: b.dbStamp !== null && liveDbStampEquals(a.dbStamp, b.dbStamp))
	);
}

function assertAbsolute(field: string, value: string): void {
	if (value.length === 0 || !isAbsolute(value)) {
		throw validation(`the target inspection's ${field} must be an absolute path`, {
			reason: "path_not_absolute",
			field,
			value,
		});
	}
}

/** A caller-supplied root as the comparisons see it: resolve-normalized,
 *  and resolved through realpath wherever it exists — so an alias-spelled
 *  active root (an 8.3 or SUBST spelling the environment handed the boot)
 *  cannot hide a target that really is that root. A missing root (a
 *  previous location on a drive that is gone) keeps its resolved spelling:
 *  the equality it needs is against spellings, not disk. */
async function realIfExists(path: string): Promise<string> {
	const resolved = resolve(path);
	if ((await lstat(resolved).catch(() => null)) === null) return resolved;
	return realpath(resolved).catch(() => resolved);
}

/** The lstat-walk's answer over the target's spelled path: the existing
 *  chain (root-first), the deepest existing node's index, whether any
 *  existing component is a symbolic link, and the tail-below facts. Each
 *  lstat answers `null` for an absence code (ENOENT, or ENOTDIR on POSIX —
 *  a path that runs through a plain file) and `unreadable` for EPERM, EACCES,
 *  and EIO (a component that cannot be read); any other code propagates. */
interface WalkedTarget {
	readonly chain: readonly string[];
	/** -1 when even the filesystem root of the path does not stat. */
	readonly deepestExisting: number;
	readonly linkMediated: boolean;
	readonly unreadableAt: string | null;
}

async function walkTarget(resolved: string): Promise<WalkedTarget> {
	const chain: string[] = [];
	for (let current = resolved; ; ) {
		chain.push(current);
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	chain.reverse();

	let deepestExisting = -1;
	let linkMediated = false;
	for (let index = 0; index < chain.length; index += 1) {
		const entryStat: Stats | null | "unreadable" = await lstat(chain[index]).catch(
			(error: NodeJS.ErrnoException): Stats | null | "unreadable" => {
				if (error.code === "ENOENT") return null;
				// POSIX names a path component below a plain FILE ENOTDIR (the
				// entry under it cannot exist — a file has no children);
				// Windows answers the same walk ENOENT. Both mean the walk's
				// tail is absent: the file ancestor stays the nearest existing
				// node and the plain-file verdict answers from it, exactly as
				// on Windows — never a raw throw.
				if (error.code === "ENOTDIR") return null;
				if (error.code === "EPERM" || error.code === "EACCES" || error.code === "EIO") return "unreadable";
				throw error;
			},
		);
		if (entryStat === "unreadable") {
			return { chain, deepestExisting, linkMediated, unreadableAt: chain[index] };
		}
		if (entryStat === null) break;
		deepestExisting = index;
		if (entryStat.isSymbolicLink()) linkMediated = true;
	}
	return { chain, deepestExisting, linkMediated, unreadableAt: null };
}

/** The real-path derivation's facts for one spelled path — everything the
 *  inspection composes on and the copy operation's guard compares by. */
export interface ResolvedRealTarget {
	/** The resolve-normalized spelling the derivation started from. */
	readonly spelled: string;
	/** The REAL path — the deepest existing node through realpath, the
	 *  not-yet-existing tail anchored to the real parent. */
	readonly real: string;
	/** Whether the spelled path's full chain exists on disk (the tail
	 *  included). */
	readonly exists: boolean;
	/** An existing component of the chain is a symbolic link or junction —
	 *  the safety table's link-escape input. */
	readonly linkMediated: boolean;
}

/** The real path of a possibly-missing spelled target — the walk's ONE
 *  derivation (the module header's line: resolve, lstat every existing
 *  component, the deepest existing node through realpath, then join the
 *  not-yet-existing tail onto the real parent; a broken link resolves to
 *  nothing). Exported beside {@link inspectTarget} because the copy
 *  operation's admission guard compares its target and its inspection's
 *  spelled target by REAL identity, never spelling — on an aliased machine
 *  (an 8.3 short name, a SUBST drive, a case alias) one folder carries two
 *  spellings, and the spelled comparison refused every operation on it.
 *  The unavailable answers ride the inspection's own shape: a path that
 *  resolves to no readable folder has no real folder to be identical with,
 *  and the caller refuses by its own lights. */
export type RealTargetResolution =
	| { readonly kind: "resolved"; readonly target: ResolvedRealTarget }
	| { readonly kind: "unavailable"; readonly reason: UnavailableTargetReason; readonly detail: string; readonly spelled: string };

/** Derive the real path of one absolute spelled path. A relative path is a
 *  programming error and is refused loudly (the module's own discipline). */
export async function resolveRealTarget(spelledTarget: string): Promise<RealTargetResolution> {
	if (spelledTarget.length === 0 || !isAbsolute(spelledTarget)) {
		throw validation("the real-path derivation needs an absolute spelled path", {
			reason: "path_not_absolute",
			value: spelledTarget,
		});
	}
	const resolved = resolve(spelledTarget);
	const walk = await walkTarget(resolved);
	if (walk.unreadableAt !== null) {
		return {
			kind: "unavailable",
			reason: "unreadable",
			detail: `a component of the path cannot be read (${walk.unreadableAt})`,
			spelled: resolved,
		};
	}
	if (walk.deepestExisting === -1) {
		return {
			kind: "unavailable",
			reason: "missing_ancestor",
			detail: `no component of the path exists, up to its root (${walk.chain[0] ?? resolved})`,
			spelled: resolved,
		};
	}

	const existingNode = walk.chain[walk.deepestExisting];
	const realExisting = await realpath(existingNode).catch((error: NodeJS.ErrnoException): string | null => {
		if (error.code === "ENOENT") return null;
		throw error;
	});
	if (realExisting === null) {
		// The existing node is a link whose destination is gone: the path
		// resolves to nothing that can be read or written.
		return {
			kind: "unavailable",
			reason: "broken_link",
			detail: `the path resolves through a link whose destination does not exist (${existingNode})`,
			spelled: resolved,
		};
	}

	const targetExists = walk.deepestExisting === walk.chain.length - 1;
	const realTarget = join(realExisting, relative(existingNode, resolved));
	const realStat = await stat(realExisting);
	if (realStat.isFile()) {
		return {
			kind: "unavailable",
			reason: "not_a_directory",
			detail: targetExists
				? `the target is a plain file (${realTarget})`
				: `an ancestor of the target is a plain file (${realExisting})`,
			spelled: resolved,
		};
	}
	return {
		kind: "resolved",
		target: { spelled: resolved, real: realTarget, exists: targetExists, linkMediated: walk.linkMediated },
	};
}

/**
 * Inspect a candidate target — the plan's DS-5 preview. Every answer is a
 * value (see the module header for the kinds and their facts); the only
 * throws are the loud input validations and the named STORAGE refusals at
 * the inspection copy's write (OF-1, library-db-preview.ts) — the caller
 * maps both. The target is never written.
 */
export async function inspectTarget(input: TargetInspectionInput): Promise<TargetInspection> {
	assertAbsolute("target", input.target);
	assertAbsolute("activeRoot", input.activeRoot);
	assertAbsolute("inspectionScratchDir", input.inspectionScratchDir);

	const resolution = await resolveRealTarget(input.target);
	if (resolution.kind === "unavailable") return resolution;
	const { spelled: resolved, real: realTarget, exists: targetExists, linkMediated } = resolution.target;

	// The unsafe families run BEFORE any content is read — the plan's
	// rejections are about the location, whatever it holds — and on the
	// REAL path, with the caller's roots normalized the same way.
	const activeRoot = await realIfExists(input.activeRoot);
	const inUseRoots = await Promise.all((input.inUseRoots ?? []).map((root) => realIfExists(root)));
	const programDir = input.programDir !== undefined ? await realIfExists(input.programDir) : undefined;
	const safety = decideTargetSafety({
		caseInsensitive: FILESYSTEM_IS_CASE_INSENSITIVE,
		target: realTarget,
		linkMediated,
		activeRoot,
		inUseRoots,
		programDir,
	});
	if (!safety.safe) {
		return {
			kind: "unsafe",
			reason: safety.reason,
			detail: safety.detail,
			spelled: resolved,
			real: realTarget,
			...(safety.direction !== undefined ? { direction: safety.direction } : {}),
		};
	}

	const sanctionedAdjacentRoot =
		programDir !== undefined && isSanctionedAdjacentDataRoot(realTarget, programDir, FILESYSTEM_IS_CASE_INSENSITIVE);

	const factsOf = (topLevelEntryCount: number, dbStamp: LiveDbStamp | null): InspectedTargetFacts => ({
		spelled: resolved,
		real: realTarget,
		exists: targetExists,
		topLevelEntryCount,
		dbStamp,
	});

	if (!targetExists) {
		// A target under a missing mid-ancestor is CREATABLE, not
		// unavailable: the walk's existing parent is real, the tail anchors
		// to it, and the copy operation's own mkdir is what would create it.
		return { kind: "empty", target: factsOf(0, null), sanctionedAdjacentRoot };
	}

	let entries: string[];
	try {
		entries = await readdir(realTarget);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return {
			kind: "unavailable",
			reason: "unreadable",
			detail: `the target's contents cannot be read (${code ?? String(error)})`,
			spelled: resolved,
		};
	}

	if (entries.length === 0) {
		return { kind: "empty", target: factsOf(0, null), sanctionedAdjacentRoot };
	}

	// The library marker: a FILE named as the library's database. A
	// directory of that name is not a marker (the unrelated-contents
	// answer below), and a target with no marker is never "opened" as a
	// library — never mixed into, a parent candidate instead.
	const markerPath = join(realTarget, LIBRARY_DB_FILENAME);
	const markerStat = await lstat(markerPath).catch(() => null);
	if (markerStat !== null && markerStat.isFile()) {
		const dbStamp = await readLiveDbStamp(markerPath);
		const db = await previewLibraryDb({
			targetDir: realTarget,
			inspectionScratchDir: input.inspectionScratchDir,
			readRunningMigrationJournal: input.readRunningMigrationJournal,
			statFree: input.statFree,
			writeInspectionCopy: input.writeInspectionCopy,
		});
		// The stamp is read ONCE and carried whole — the token and (DS-3b)
		// the app version the wire facts and the newer-version refusal share.
		const stamp = await readLibraryStamp(realTarget);
		return {
			kind: "vt-library",
			target: factsOf(entries.length, dbStamp),
			db,
			libraryToken: stamp?.libraryToken ?? null,
			libraryVersion: stamp?.appVersion ?? null,
			sanctionedAdjacentRoot,
		};
	}

	return {
		kind: "unrelated-contents",
		target: factsOf(entries.length, null),
		parentCandidate: true,
		sanctionedAdjacentRoot,
	};
}
