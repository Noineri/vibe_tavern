/**
 * The pending-restore marker's gate (DATA_BACKUP_RESTORE_PLAN BR-6/B).
 *
 * Extracted from pending-restore.ts when the recovery variant (SU-11/B)
 * landed: the gate is the ONE place every marker field about to become a
 * path is checked before anything is moved, and it reads back a marker that
 * is data — the file is server-written, but its consumers trust nothing.
 * A `null` restore point (the recovery variant) is one named, typed
 * exception that loosens none of the path gates: the recovery marker names
 * no restore-point file at all, and every other field passes the same
 * rules as any route-written marker.
 *
 * `gateMarker` turns the parsed marker JSON into typed facts; every refusal
 * comes back as a descriptor for the caller to record. Removal policy: a
 * marker whose swap has begun is never removed (the next start's recovery
 * needs it); a fresh marker that cannot drive a swap is removed (nothing
 * was ever moved); a marker this build does not understand is never
 * removed — and since RV-3b the damaged-marker rule decides from the DISK
 * whether it is set aside by a rename (no swap material stands unexplained)
 * or kept at its path for the recovery screen
 * (pending-restore-damaged-marker.ts).
 */

import { join, resolve, sep } from "node:path";
import { parseMergeAccounting, type MergeAccounting } from "../domain/backup/merge-accounting.js";
import { entryInsideKindScope, isSafeRelativeEntryPath, isSafeRelativeEntrySegment } from "../domain/backup/backup-manifest-parse.js";
import { isPortraitEntry, PORTRAIT_BACKUP_KIND } from "../domain/backup/backup-portraits.js";
import { CHARACTER_IDENTITY_FILE } from "@vibe-tavern/db";
import { backupTimestamp } from "../domain/backup/auto-backup-service.js";
import { mergeFileRootKind } from "../domain/backup/merge-file-plan.js";
import {
	isReplacedDirName,
	isRestorableArchiveName,
	isRestorePointName,
	type MarkerMergeConflictPolicy,
	type PendingMergeFileOp,
	type PendingMergeMediaOp,
	type PendingRestoreJournalEntry,
	type PendingRestoreMarker,
} from "../domain/backup/restore-service.js";

/** The parsed marker plus its swap progress, as the hook consumes them. */
export interface MarkerFacts {
	readonly dataDirAbs: string;
	readonly marker: PendingRestoreMarker;
	readonly extractionAbs: string;
	readonly scopeRoot: string;
	/** The restore point's absolute path — null ONLY on a recovery marker
	 *  (`restorePoint: null`): that restore has no restore point to fall
	 *  back to, by definition. */
	readonly restorePointPath: string | null;
	readonly replacedDirName: string;
	readonly replacedDirAbs: string;
	readonly journal: PendingRestoreJournalEntry[];
	/** The staged item list — the marker's persisted set when the swap has
	 *  begun, the fresh walk of the extraction otherwise. */
	readonly stagedItems: readonly string[];
	/** True when the marker carries swap progress (the swap has begun) — a
	 *  begun swap's marker is never removed, whatever goes wrong. */
	readonly swapStarted: boolean;
	/** Merge only (BR-8): the conflict choice and the media ops, gated. */
	readonly conflictPolicy: MarkerMergeConflictPolicy | undefined;
	readonly mediaOps: readonly PendingMergeMediaOp[];
	/** Merge only (RV-10): the file-only content ops, gated the same way. */
	readonly fileOps: readonly PendingMergeFileOp[];
}

/** A refusal waiting to be recorded (no side effects at gate time). */
export interface GateRefusal {
	readonly reason: string;
	readonly detail: string;
	readonly removeMarker: boolean;
}

/**
 * One data-dir-relative forward-slash marker path as an absolute path, or
 * null when the value is not a safe relative path. The marker is
 * server-written, but it is read back as data — this guard keeps every path
 * it names inside the install before anything is moved.
 */
function safeDataDirPath(dataDir: string, relativePath: string): string | null {
	if (relativePath.length === 0 || relativePath.includes("\\")) return null;
	const segments = relativePath.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return null;
	return join(dataDir, ...segments);
}

/**
 * One single-segment name (a directory or file name, never a path) a merge
 * marker's media op names. The op is joined into a move target by the hook,
 * so every segment passes the same shape rule the journal paths do, minus
 * the separator: a traversal, backslash, NUL, drive-qualified or empty
 * spelling is a crafted marker.
 */
function portraitOpPath(folder: string, name: string): boolean {
	return name.split("/").length === 2 && name.split("/").every(isSafeRelativeEntrySegment) &&
		(isPortraitEntry(`${folder}/${name}`) || (folder === "characters" && name.endsWith(`/${CHARACTER_IDENTITY_FILE}`)));
}

/**
 * The entry's content fingerprint (RV-2's completion verification), carried
 * through the gate so a resumed run can compare its target's bytes against
 * the digest the ORIGINAL run recorded. A wrongly-typed pair is damage, not
 * a crafted path — it degrades (the fields are dropped, the entry verifies
 * by presence) exactly as the progress fields' policy runs; nothing of it
 * can reach a mover.
 */
function contentFingerprintOf(candidate: Record<string, unknown>): { size: number; sha256: string } | { size?: undefined; sha256?: undefined } {
	const size = candidate["size"];
	const sha256 = candidate["sha256"];
	if (typeof size === "number" && Number.isFinite(size) && size >= 0 && typeof sha256 === "string" && /^[0-9a-f]{64}$/.test(sha256)) {
		return { size, sha256 };
	}
	return {};
}

/**
 * Gate the parsed marker into typed facts — no side effects; every refusal
 * comes back as a descriptor for the caller to record. See the module doc
 * for the removal policy.
 */
export function gateMarker(
	dataDir: string,
	now: () => Date,
	parsed: unknown,
): { readonly facts: MarkerFacts } | { readonly refusal: GateRefusal } {
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return { refusal: { reason: "corrupt_marker", detail: "not an object", removeMarker: false } };
	}
	const record = parsed as Record<string, unknown>;
	if (record["markerVersion"] !== 1) {
		return { refusal: { reason: "unsupported_marker_version", detail: String(record["markerVersion"]), removeMarker: false } };
	}
	if (record["mode"] !== "replace" && record["mode"] !== "merge") {
		// The seam future modes widen: this build never removes a marker whose
		// mode it does not implement — a newer VT may have written it mid-swap.
		return { refusal: { reason: "unsupported_restore_mode", detail: String(record["mode"]), removeMarker: false } };
	}
	const isMerge = record["mode"] === "merge";
	const isPortrait = record["kind"] === PORTRAIT_BACKUP_KIND;
	// The merge fields (BR-8): the conflict choice is REQUIRED on a merge
	// marker and must be one the engine implements; the media ops list is
	// optional (a db-only archive merges with no media to move) but every op
	// on it must be fully typed with single-segment names of known folders.
	// Anything malformed is a marker this build cannot drive — corrupt, never
	// removed (the same policy as an unknown mode).
	let conflictPolicy: "keep-current" | "take-backup" | "keep-both" | undefined;
	if (isMerge) {
		const rawPolicy = record["conflictPolicy"];
		if (rawPolicy !== "keep-current" && rawPolicy !== "take-backup" && rawPolicy !== "keep-both") {
			return { refusal: { reason: "corrupt_marker", detail: `conflictPolicy ${String(rawPolicy)}`, removeMarker: false } };
		}
		conflictPolicy = rawPolicy;
	} else if (
		record["conflictPolicy"] !== undefined ||
		(!isPortrait && record["mediaOps"] !== undefined) ||
		record["fileOps"] !== undefined ||
		record["mergeAccounting"] !== undefined
	) {
		// Merge fields on a REPLACE marker: no replace hook writes them.
		return { refusal: { reason: "corrupt_marker", detail: "merge fields on a replace marker", removeMarker: false } };
	}
	const mediaOps: PendingMergeMediaOp[] = [];
	if ((isMerge || isPortrait) && record["mediaOps"] !== undefined) {
		if (!Array.isArray(record["mediaOps"])) {
			return { refusal: { reason: "corrupt_marker", detail: "mediaOps not an array", removeMarker: false } };
		}
		for (const entry of record["mediaOps"]) {
			if (typeof entry !== "object" || entry === null) {
				return { refusal: { reason: "corrupt_marker", detail: "mediaOps entry not an object", removeMarker: false } };
			}
			const candidate = entry as Record<string, unknown>;
			const kind = candidate["kind"];
			const folder = candidate["folder"];
			const fromName = candidate["fromName"];
			const toName = candidate["toName"];
			const ownerId = candidate["ownerId"];
			if (
				(kind !== "entity-folder" && kind !== "asset-file" && kind !== "portrait-file") ||
				(folder !== "characters" && folder !== "personas" && folder !== "assets") ||
				typeof fromName !== "string" ||
				typeof toName !== "string" ||
				(isPortrait
					? !(kind === "portrait-file" && typeof ownerId === "string" && isSafeRelativeEntrySegment(ownerId) && portraitOpPath(folder, fromName) && portraitOpPath(folder, toName) && fromName.split("/")[1] === toName.split("/")[1]
						|| kind === "asset-file" && folder === "assets" && isPortraitEntry(`assets/${fromName}`) && isPortraitEntry(`assets/${toName}`))
					: kind === "portrait-file" || !isSafeRelativeEntrySegment(fromName) || !isSafeRelativeEntrySegment(toName))
			) {
				return { refusal: { reason: "corrupt_marker", detail: `mediaOps entry ${JSON.stringify(candidate)}`, removeMarker: false } };
			}
			mediaOps.push({ kind, folder, fromName, toName, ...(typeof ownerId === "string" ? { ownerId } : {}) });
		}
	}
	// The file-only content ops (RV-10), gated exactly like the media ops:
	// optional (a merge without file-backed content carries none), but every
	// op on the list must be fully typed with a `root` of the supported file
	// roots (merge-file-plan.ts's MERGE_FILE_ROOTS — the ONE source of what
	// may merge as files) whose KIND matches the op's, and single-segment
	// names. Anything malformed is a marker this build cannot drive —
	// corrupt, never removed. Shape only: the gate is fs-free by contract,
	// so whether a named staged source EXISTS is proven later, by the swap's
	// pre-move reconcile (an item it cannot place makes the whole run roll
	// back before the first move), never here.
	const fileOps: PendingMergeFileOp[] = [];
	if (isMerge && record["fileOps"] !== undefined) {
		if (!Array.isArray(record["fileOps"])) {
			return { refusal: { reason: "corrupt_marker", detail: "fileOps not an array", removeMarker: false } };
		}
		for (const entry of record["fileOps"]) {
			if (typeof entry !== "object" || entry === null) {
				return { refusal: { reason: "corrupt_marker", detail: "fileOps entry not an object", removeMarker: false } };
			}
			const candidate = entry as Record<string, unknown>;
			const kind = candidate["kind"];
			const root = candidate["root"];
			const fromName = candidate["fromName"];
			const toName = candidate["toName"];
			if (
				(kind !== "theme" && kind !== "skill") ||
				typeof root !== "string" ||
				mergeFileRootKind(root) !== kind ||
				typeof fromName !== "string" ||
				typeof toName !== "string" ||
				!isSafeRelativeEntrySegment(fromName) ||
				!isSafeRelativeEntrySegment(toName)
			) {
				return { refusal: { reason: "corrupt_marker", detail: `fileOps entry ${JSON.stringify(candidate)}`, removeMarker: false } };
			}
			fileOps.push({ kind, root, fromName, toName });
		}
	}
	const kind = record["kind"];
	if (kind !== undefined && kind !== "full" && kind !== "db-only" && kind !== "db-and-files" && kind !== PORTRAIT_BACKUP_KIND) {
		return { refusal: { reason: "unsupported_marker_kind", detail: String(kind), removeMarker: false } };
	}
	const portraitExtras: unknown = record["portraitExtras"];
	if (portraitExtras !== undefined && (!isPortrait || !Array.isArray(portraitExtras) || !portraitExtras.every(
		(path: unknown) => typeof path === "string" && isSafeRelativeEntryPath(path) && isPortraitEntry(path),
	))) return { refusal: { reason: "corrupt_marker", detail: "portraitExtras outside portrait scope", removeMarker: false } };
	// The merge's accounting (RV-11), gated exactly like its sibling merge
	// fields: optional (markers written before the field existed carry none),
	// but a present value must parse as the ONE accounting shape this build
	// carries (merge-accounting.ts's shared parse) — it is diagnostics, it
	// never drives a move, but a shape this build cannot read is a marker it
	// does not understand: corrupt, never removed. The post-restart record
	// copies it verbatim, so the parse here IS the record's truth.
	let mergeAccounting: MergeAccounting | undefined;
	if (isMerge && record["mergeAccounting"] !== undefined) {
		const parsedAccounting = parseMergeAccounting(record["mergeAccounting"]);
		if (parsedAccounting === null) {
			return { refusal: { reason: "corrupt_marker", detail: "mergeAccounting", removeMarker: false } };
		}
		mergeAccounting = parsedAccounting;
	}
	// The origin: absent on every marker the restore route writes,
	// "recovery" on a recovery-staged one (SU-11/B). Anything else is a
	// marker this build does not understand — corrupt, never removed.
	const origin = record["origin"];
	if (origin !== undefined && origin !== "recovery") {
		return { refusal: { reason: "corrupt_marker", detail: `origin ${String(origin)}`, removeMarker: false } };
	}
	// The swap-completed record (SU-12/A1): absent on every marker written
	// before the field existed, a boolean once the hook recorded its
	// completed swap. Any other type is a marker this build does not
	// understand — corrupt, never removed (the same policy as an unknown
	// origin).
	const swapCompleted = record["swapCompleted"];
	if (swapCompleted !== undefined && typeof swapCompleted !== "boolean") {
		return { refusal: { reason: "corrupt_marker", detail: `swapCompleted ${String(swapCompleted)}`, removeMarker: false } };
	}
	// The rolled-back record (SU-12/A1 R5): the same policy — absent on every
	// marker written before it, boolean when the hook recorded its clean
	// rollback, any other type corrupt. A marker claiming BOTH records is a
	// contradiction no hook can write (a swap is either finished or rolled
	// back, never both) — corrupt, never removed.
	const swapRolledBack = record["swapRolledBack"];
	if (swapRolledBack !== undefined && typeof swapRolledBack !== "boolean") {
		return { refusal: { reason: "corrupt_marker", detail: `swapRolledBack ${String(swapRolledBack)}`, removeMarker: false } };
	}
	if (swapCompleted === true && swapRolledBack === true) {
		return { refusal: { reason: "corrupt_marker", detail: "both swapCompleted and swapRolledBack", removeMarker: false } };
	}
	// The changed-after-copy record (RV-6): the staging writes it only when
	// the live database changed even after its retaken copy, so — like every
	// record above — it is absent on markers written before the field
	// existed and must be exactly the boolean `true` when present. Any other
	// type is a marker this build does not understand — corrupt, never
	// removed (the same policy as an unknown origin).
	const libraryChangedAfterCopy = record["libraryChangedAfterCopy"];
	if (libraryChangedAfterCopy !== undefined && libraryChangedAfterCopy !== true) {
		return { refusal: { reason: "corrupt_marker", detail: `libraryChangedAfterCopy ${String(libraryChangedAfterCopy)}`, removeMarker: false } };
	}
	// The staged-from archive (RV-4): both LISTED stagings record the
	// `backups/` archive they staged from; an uploaded marker never carries
	// it, and neither do markers written before the field existed. It is a
	// string a consumer joins into a `backups/` path (the delete's
	// protection), so when present it must pass the ONE restorable-archive
	// name rule — anything else is a crafted marker, refused under the same
	// unsafe_marker_path policy as a crafted restorePoint or replacedDir.
	const rawSourceArchive: unknown = record["sourceArchive"];
	if (rawSourceArchive !== undefined && (typeof rawSourceArchive !== "string" || !isRestorableArchiveName(rawSourceArchive))) {
		return { refusal: { reason: "unsafe_marker_path", detail: `sourceArchive ${String(rawSourceArchive)}`, removeMarker: false } };
	}

	const rawRestorePoint: unknown = record["restorePoint"];
	// The restore point is a string — OR null together with the recovery
	// origin: that restore is staged exactly because the current state could
	// not be archived (SU-11/B). A null without the origin is a corrupt
	// marker (never removed, as today's corrupt markers).
	const recoveryNullRestorePoint = rawRestorePoint === null && origin === "recovery";
	if (
		typeof record["extractionDir"] !== "string" ||
		typeof record["rootPrefix"] !== "string" ||
		(typeof rawRestorePoint !== "string" && !recoveryNullRestorePoint)
	) {
		return { refusal: { reason: "corrupt_marker", detail: "missing string fields", removeMarker: false } };
	}
	const restorePoint: string | null = typeof rawRestorePoint === "string" ? rawRestorePoint : null;
	const extractionAbs = safeDataDirPath(dataDir, record["extractionDir"]);
	const stagingRootAbs = resolve(dataDir, "backups", "staging");
	if (
		extractionAbs === null ||
		!extractionAbs.startsWith(resolve(dataDir, "backups") + sep) ||
		!extractionAbs.startsWith(stagingRootAbs + sep)
	) {
		return { refusal: { reason: "unsafe_marker_path", detail: String(record["extractionDir"]), removeMarker: false } };
	}
	const rootPrefix = record["rootPrefix"];
	if (rootPrefix !== "" && (rootPrefix.includes("/") || rootPrefix.includes("\\") || rootPrefix === "." || rootPrefix === "..")) {
		return { refusal: { reason: "unsafe_marker_path", detail: `rootPrefix ${rootPrefix}`, removeMarker: false } };
	}
	// A string restore point must pass the ONE name rule, exactly as before;
	// a recovery marker's null names no file at all.
	if (restorePoint !== null && !isRestorePointName(restorePoint)) {
		return { refusal: { reason: "unsafe_marker_path", detail: `restorePoint ${restorePoint}`, removeMarker: false } };
	}

	// Progress fields (RV-2): the journal's per-item states are no longer
	// advisory — a journaled `rolled-back` with a swept staged copy makes the
	// swap unresolvable, and the reconcile reads every state against the
	// files before it moves — but their DAMAGE policy is unchanged: a
	// non-array journal degrades to empty, a damaged folder name to a fresh
	// one, and the reconcile re-derives what the files prove either way. A
	// path the marker names as a STRING is different: it is about to be
	// joined into a move target, so every one of them must pass the ONE
	// entry-path shape rule before the first move (BR-6b/B) — a traversal,
	// backslash, NUL, drive-qualified or absolute spelling is a crafted
	// marker and refuses as unsafe_marker_path, under that reason's existing
	// keep policy. A non-string path stays damage (it degrades as documented
	// and can never reach a mover). The replaced folder must match the whole
	// name this module itself writes — never anything else that merely
	// starts with `replaced-`.
	const rawReplacedDir = record["replacedDir"];
	if (typeof rawReplacedDir === "string" && !isReplacedDirName(rawReplacedDir)) {
		return { refusal: { reason: "unsafe_marker_path", detail: `replacedDir ${rawReplacedDir}`, removeMarker: false } };
	}
	const replacedDirName = typeof rawReplacedDir === "string" ? rawReplacedDir : `replaced-${backupTimestamp(now())}`;
	const journal: PendingRestoreJournalEntry[] = [];
	if (Array.isArray(record["journal"])) {
		for (const entry of record["journal"]) {
			if (typeof entry !== "object" || entry === null) continue;
			const candidate = entry as Record<string, unknown>;
			if (typeof candidate["path"] !== "string") continue;
			if (!isSafeRelativeEntryPath(candidate["path"])) {
				return { refusal: { reason: "unsafe_marker_path", detail: `journal path ${candidate["path"]}`, removeMarker: false } };
			}
			if (candidate["kind"] === "media-swapped") {
				// A merge's media op (BR-8): the staged source rides on `from`
				// and is about to become a move target too — the same entry-path
				// shape rule. A replace hook never writes this kind; a replace
				// marker carrying one degrades as any unknown kind does.
				if (!isMerge && !isPortrait) continue;
				if (typeof candidate["from"] !== "string" || !isSafeRelativeEntryPath(candidate["from"])) {
					return { refusal: { reason: "unsafe_marker_path", detail: `journal from ${String(candidate["from"])}`, removeMarker: false } };
				}
				journal.push({ path: candidate["path"], kind: candidate["kind"], from: candidate["from"], ...contentFingerprintOf(candidate) });
				continue;
			}
			// The journal's kinds (RV-2): `swapped`/`moved-aside` are the moves
			// the first release journaled; `pending` is the item's INTENT
			// written before its first rename and `rolled-back` the undo the
			// rollback recorded — markers written before those kinds existed
			// simply never carry them, so accepting them here keeps every old
			// marker passing and swapping. Unknown kinds still degrade (skip).
			if (candidate["kind"] !== "swapped" && candidate["kind"] !== "moved-aside" && candidate["kind"] !== "pending" && candidate["kind"] !== "rolled-back") continue;
			// `from` rides on a media intent like it rides on `media-swapped`:
			// validated by the same entry-path rule whenever present, so a
			// crafted one refuses exactly as before.
			if (candidate["from"] !== undefined) {
				if (typeof candidate["from"] !== "string" || !isSafeRelativeEntryPath(candidate["from"])) {
					return { refusal: { reason: "unsafe_marker_path", detail: `journal from ${String(candidate["from"])}`, removeMarker: false } };
				}
				journal.push({ path: candidate["path"], kind: candidate["kind"], from: candidate["from"], ...contentFingerprintOf(candidate) });
				continue;
			}
			journal.push({ path: candidate["path"], kind: candidate["kind"], ...contentFingerprintOf(candidate) });
		}
	}
	const swapStarted = record["replacedDir"] !== undefined || record["journal"] !== undefined;
	if (Array.isArray(record["staged"])) {
		for (const entry of record["staged"]) {
			if (typeof entry !== "string") continue;
			if (!isSafeRelativeEntryPath(entry)) {
				return { refusal: { reason: "unsafe_marker_path", detail: `staged entry ${entry}`, removeMarker: false } };
			}
		}
	}
	const stagedList = Array.isArray(record["staged"])
		? record["staged"].filter((entry): entry is string => typeof entry === "string")
		: undefined;
	if (isPortrait && (stagedList === undefined || stagedList.some((path) => !entryInsideKindScope("db-and-files", path) || (isMerge && path !== "vibe-tavern.db")))) {
		return { refusal: { reason: "corrupt_marker", detail: "staged items outside portrait scope", removeMarker: false } };
	}
	if (isMerge && stagedList === undefined) {
		// A merge MARKER always carries its staged set (the merged DB is its
		// only staged item — walking the extraction would sweep the media of
		// entities the merge never touched). The staged flow wrote it; since
		// BR-13 these markers are older builds' only. Its absence is a marker
		// this build cannot drive: corrupt, never removed.
		return { refusal: { reason: "corrupt_marker", detail: "merge marker without a staged list", removeMarker: false } };
	}

	const marker: PendingRestoreMarker = {
		markerVersion: 1,
		mode: isMerge ? "merge" : "replace",
		kind,
		uploadId: typeof record["uploadId"] === "string" ? record["uploadId"] : "",
		extractionDir: record["extractionDir"],
		rootPrefix,
		restorePoint,
		// The origin travels through the gate and every rewrite below (the
		// marker is rewritten as the swap progresses) — a recovery marker
		// must still be one after its journal was saved.
		...(origin === "recovery" ? { origin: "recovery" as const } : {}),
		// The staged-from archive travels the same way (RV-4) — the delete's
		// protection must still see it after every progress save. It reached
		// this point only as a string passing the ONE name rule (anything
		// else refused above).
		...(typeof rawSourceArchive === "string" ? { sourceArchive: rawSourceArchive } : {}),
		// The completion record travels the same way (SU-12/A1) — the final
		// save of a completed swap must still carry it.
		...(swapCompleted === true ? { swapCompleted: true as const } : {}),
		// The rollback record travels the same way (SU-12/A1 R5).
		...(swapRolledBack === true ? { swapRolledBack: true as const } : {}),
		// The changed-after-copy record travels the same way (RV-6) — the
		// recorded outcome must still name the fact after every progress
		// save.
		...(libraryChangedAfterCopy === true ? { libraryChangedAfterCopy: true as const } : {}),
		// The merge fields travel the same way (BR-8) — a merge marker must
		// still be one after every progress save below.
		...(conflictPolicy !== undefined ? { conflictPolicy } : {}),
		...(mediaOps.length > 0 ? { mediaOps } : {}),
		...(Array.isArray(portraitExtras) ? { portraitExtras: portraitExtras.filter((path): path is string => typeof path === "string") } : {}),
		// The file ops travel the same way (RV-10) — a merge marker must still
		// carry them after every progress save below.
		...(fileOps.length > 0 ? { fileOps } : {}),
		// The accounting travels the same way (RV-11) — the recorded outcome
		// must still find it after every progress save.
		...(mergeAccounting !== undefined ? { mergeAccounting } : {}),
		nonce: typeof record["nonce"] === "string" ? record["nonce"] : "",
		stagedAt: typeof record["stagedAt"] === "string" ? record["stagedAt"] : "",
		replacedDir: replacedDirName,
		staged: stagedList,
		journal,
	};

	return {
		facts: {
			dataDirAbs: dataDir,
			marker,
			extractionAbs,
			scopeRoot: rootPrefix === "" ? extractionAbs : join(extractionAbs, rootPrefix),
			restorePointPath: restorePoint === null ? null : join(dataDir, "backups", restorePoint),
			replacedDirName,
			replacedDirAbs: join(dataDir, "backups", replacedDirName),
			journal,
			stagedItems: stagedList ?? [],
			swapStarted,
			conflictPolicy,
			mediaOps,
			fileOps,
		},
	};
}
