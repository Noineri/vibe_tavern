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
 * was ever moved); a marker this build does not understand is never removed.
 */

import { join, resolve, sep } from "node:path";
import { isSafeRelativeEntryPath } from "../domain/backup/backup-validator.js";
import { backupTimestamp } from "../domain/backup/auto-backup-service.js";
import {
	isReplacedDirName,
	isRestorePointName,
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
	if (record["mode"] !== "replace") {
		// The seam BR-8 widens: this build never removes a marker whose mode
		// it does not implement — a newer VT may have written it mid-swap.
		return { refusal: { reason: "unsupported_restore_mode", detail: String(record["mode"]), removeMarker: false } };
	}
	const kind = record["kind"];
	if (kind !== undefined && kind !== "full" && kind !== "db-only") {
		return { refusal: { reason: "unsupported_marker_kind", detail: String(kind), removeMarker: false } };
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

	// Progress fields — advisory (see the hook's module doc): a damaged
	// journal degrades to empty, a damaged folder name to a fresh one; the
	// per-item existence logic re-derives the truth either way. A path the
	// marker names as a STRING is different: it is about to be joined into a
	// move target, so every one of them must pass the ONE entry-path shape
	// rule before the first move (BR-6b/B) — a traversal, backslash, NUL,
	// drive-qualified or absolute spelling is a crafted marker and refuses as
	// unsafe_marker_path, under that reason's existing keep policy. A
	// non-string path stays damage (it degrades as documented and can never
	// reach a mover). The replaced folder must match the whole name this
	// module itself writes — never anything else that merely starts with
	// `replaced-`.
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
			if (candidate["kind"] !== "swapped" && candidate["kind"] !== "moved-aside") continue;
			journal.push({ path: candidate["path"], kind: candidate["kind"] });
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

	const marker: PendingRestoreMarker = {
		markerVersion: 1,
		mode: "replace",
		kind,
		uploadId: typeof record["uploadId"] === "string" ? record["uploadId"] : "",
		extractionDir: record["extractionDir"],
		rootPrefix,
		restorePoint,
		// The origin travels through the gate and every rewrite below (the
		// marker is rewritten as the swap progresses) — a recovery marker
		// must still be one after its journal was saved.
		...(origin === "recovery" ? { origin: "recovery" as const } : {}),
		// The completion record travels the same way (SU-12/A1) — the final
		// save of a completed swap must still carry it.
		...(swapCompleted === true ? { swapCompleted: true as const } : {}),
		// The rollback record travels the same way (SU-12/A1 R5).
		...(swapRolledBack === true ? { swapRolledBack: true as const } : {}),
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
		},
	};
}
