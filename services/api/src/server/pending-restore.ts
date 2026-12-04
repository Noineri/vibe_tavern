/**
 * The pending-restore start-up hook (DATA_BACKUP_RESTORE_PLAN BR-6, wave 4;
 * the swap commit of the unit's four).
 *
 * Boot contract: the runtime calls {@link applyPendingRestore} immediately
 * before `createRuntimeStore` — before ANY connection to the old database
 * exists (so the renames below never meet an open handle) and before BR-4's
 * start-up staging sweep runs (the sweep is readiness-gated and deletes
 * every staging child; the hook consumes the staged extraction first). The
 * hook itself never opens the database: the swap is renames, and the
 * incoming snapshot is one self-contained file (the create side forces
 * journal-mode DELETE on every snapshot it packs).
 *
 * With no marker it is a no-op that writes nothing. With the marker the
 * staging commit wrote, it performs the replace swap of the wave text, item
 * by item, by RENAME with a journal:
 *
 *   1. every current item is first moved aside into
 *      `<dataDir>/backups/replaced-<timestamp>/` (same volume — a rename,
 *      never a copy), then the staged item moves into place;
 *   2. the journal in the marker file records each item as it completes, the
 *      marker rewritten through the staging commit's atomic write after
 *      EVERY item;
 *   3. the database's `-wal`/`-shm` travel with the DB file, and a resumed
 *      run moves any sidecar the crashed pass left behind aside BEFORE the
 *      staged snapshot lands — a stale WAL can never survive next to the new
 *      database;
 *   4. files that exist locally but not in the archive are moved aside too,
 *      never deleted (the orchestrator's arrangement: a replace loses
 *      nothing the restore point would not hold); a `db-only` archive swaps
 *      the DB alone and leaves every data file as it is (the marker's kind);
 *   5. excluded paths are never touched — the extras walk reads the ONE
 *      exclusion-aware list, and the staged set never carries an excluded
 *      entry (the validator dropped them).
 *
 * Crash safety: the journal is rewritten atomically, but the crash window
 * between a rename and its journal write cannot be closed — so the per-item
 * logic does not trust the journal alone. Each item's state is derived from
 * file existence (aside copy present? target present?), which makes every
 * step idempotent: a crash at ANY point leaves a state the next call brings
 * to exactly one whole state — resumed forward to the new install. The
 * journal is advisory for this reason: a marker with a damaged journal still
 * recovers (its journal degrades to empty and the existence logic re-derives
 * everything).
 *
 * On failure: roll back through the journal in reverse — the staged content
 * moves back into the extraction, the old content (plus DB sidecars) moves
 * back into place, moved-aside extras return; where a rename-back fails, the
 * item is restored from the restore point (the contract's fallback: the
 * restore point is this unit's own complete archive, extracted through the
 * ONE extractor). A clean rollback removes the marker, the staged extraction
 * and the emptied replaced folder, and records `rolled-back`. If even the
 * fallback fails for an item, the outcome is `failed`, the marker STAYS (its
 * journal reduced to the items still swapped in place) so the next start
 * resumes to one whole state, and the result file says so. The outcome — ok,
 * or failed with its reason — is always recorded in
 * `<dataDir>/backups/restore-result.json` (the status route reads it), and
 * the hook NEVER throws into the boot sequence: every path returns a value.
 */

import { mkdir, rename as fsRename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { extractArchive } from "./archive-extract.js";
import { SNAPSHOT_ARCHIVE_NAME, walkDataDir } from "../domain/backup/backup-service.js";
import { isSafeRelativeEntryPath, walkFiles } from "../domain/backup/backup-validator.js";
import {
	isReplacedDirName,
	isRestorePointName,
	pendingRestoreMarkerPath,
	writeMarker,
	type PendingRestoreJournalEntry,
	type PendingRestoreMarker,
	type ReplaceRestoreMode,
} from "../domain/backup/restore-service.js";
import { backupTimestamp, type AutoBackupLog } from "../domain/backup/auto-backup-service.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/** The result file the status route reads, directly in `<dataDir>/backups/`. */
export const RESTORE_RESULT_NAME = "restore-result.json";

const RESULT_VERSION = 1;

/** Sidecars that travel with the DB file, wherever it goes. */
const DB_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * What the hook recorded. `reason` is a stable code (BR-10's i18n key);
 * `detail` carries the human context. `appliedCount` counts the items
 * swapped into place (moved-aside extras are not restorations).
 */
export interface PendingRestoreResult {
	readonly resultVersion: 1;
	readonly status: "applied" | "rolled-back" | "failed";
	readonly mode: ReplaceRestoreMode | null;
	readonly nonce: string | null;
	readonly restorePoint: string | null;
	readonly reason: string | null;
	readonly detail: string | null;
	/** The replaced folder's NAME under `<dataDir>/backups/` — where the old
	 *  install lives after an applied swap; null when nothing was moved. */
	readonly movedAsideDir: string | null;
	readonly appliedCount: number;
	readonly finishedAt: string;
}

/** What the hook returns: the no-op, or exactly what it recorded on disk. */
export type PendingRestoreOutcome = { readonly status: "no-marker" } | PendingRestoreResult;

export interface ApplyPendingRestoreInput {
	/** The install's data directory. */
	readonly dataDir: string;
	/**
	 * The install's SQLite database file path, resolved by the caller from
	 * the runtime seam that will open the store (`VIBE_TAVERN_DB_PATH`
	 * honoured there) — never recomputed here.
	 */
	readonly dbPath: string;
	/** Injected logger — the boot wiring owns the console. */
	readonly log: AutoBackupLog;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/**
	 * The rename seam — every ITEM move of the swap goes through it (the
	 * marker and result writes keep their own plain renames: a failed marker
	 * rewrite must roll the swap back, a failed result write must not). A
	 * rename failure is what triggers the rollback, so the seam is injectable
	 * and tests can force a mid-swap failure on a named destination without
	 * touching the filesystem. Defaults to node's rename.
	 */
	readonly rename?: (from: string, to: string) => Promise<void>;
}

/** The parsed marker plus its swap progress, as the hook consumes them. */
interface MarkerFacts {
	readonly dataDirAbs: string;
	readonly marker: PendingRestoreMarker;
	readonly extractionAbs: string;
	readonly scopeRoot: string;
	readonly restorePointPath: string;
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
interface GateRefusal {
	readonly reason: string;
	readonly detail: string;
	readonly removeMarker: boolean;
}

// ─── Paths ───────────────────────────────────────────────────────────────────

/** The restore result file's absolute path for this install. */
export function pendingRestoreResultPath(dataDir: string): string {
	return join(dataDir, "backups", RESTORE_RESULT_NAME);
}

/**
 * Read the last swap's recorded outcome, or null when there is none. The
 * file is written atomically by the hook and read back by the status route
 * through the adapter — this is the shape owner's parse, so no consumer
 * re-derives it. Null covers every "nothing to show" case: the file absent
 * (no swap ever ran), unparseable, or not a v1 result (external damage —
 * the next swap rewrites it; the safe reading is "no recorded outcome").
 */
export async function readPendingRestoreResult(dataDir: string): Promise<PendingRestoreResult | null> {
	const raw = await Bun.file(pendingRestoreResultPath(dataDir)).text().catch(() => null);
	if (raw === null) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const record = parsed as Record<string, unknown>;
	if (record["resultVersion"] !== RESULT_VERSION) return null;
	if (record["status"] !== "applied" && record["status"] !== "rolled-back" && record["status"] !== "failed") return null;
	// Field-by-field, never a blind cast: a hand-edited file with junk reads
	// as nulls — a status display, not a data source.
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: record["status"],
		mode: record["mode"] === "replace" ? "replace" : null,
		nonce: typeof record["nonce"] === "string" ? record["nonce"] : null,
		restorePoint: typeof record["restorePoint"] === "string" ? record["restorePoint"] : null,
		reason: typeof record["reason"] === "string" ? record["reason"] : null,
		detail: typeof record["detail"] === "string" ? record["detail"] : null,
		movedAsideDir: typeof record["movedAsideDir"] === "string" ? record["movedAsideDir"] : null,
		appliedCount: typeof record["appliedCount"] === "number" ? record["appliedCount"] : 0,
		finishedAt: typeof record["finishedAt"] === "string" ? record["finishedAt"] : "",
	};
	return result;
}

// ─── Small helpers ───────────────────────────────────────────────────────────

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

const isFile = (path: string): Promise<boolean> =>
	stat(path).then((entry) => entry.isFile(), () => false);

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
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

// ─── The hook ────────────────────────────────────────────────────────────────

/**
 * Apply a pending replace restore, if the staging commit left a marker.
 * Never throws: every outcome — no marker, applied, rolled back, failed —
 * is returned as a value (and recorded in the result file where a marker
 * existed).
 */
export async function applyPendingRestore(input: ApplyPendingRestoreInput): Promise<PendingRestoreOutcome> {
	try {
		return await applyChecked(input);
	} catch (error) {
		// The last line of the boot contract, under every inner guard: a
		// crash here is logged and returned, never surfaced into startup.
		input.log("[restore] pending-restore hook crashed:", error);
		return {
			resultVersion: RESULT_VERSION,
			status: "failed",
			mode: null,
			nonce: null,
			restorePoint: null,
			reason: "hook_crashed",
			detail: messageOf(error),
			movedAsideDir: null,
			appliedCount: 0,
			finishedAt: (input.now ?? (() => new Date()))().toISOString(),
		};
	}
}

async function applyChecked(input: ApplyPendingRestoreInput): Promise<PendingRestoreOutcome> {
	const now = input.now ?? (() => new Date());
	const dataDir = resolve(input.dataDir);
	const dbPath = resolve(input.dbPath);
	const move = input.rename ?? fsRename;

	// ── 1. The marker ── no marker, no-op: nothing is read further, nothing
	// written — not even a result file (this boot is an ordinary start).
	const markerPath = pendingRestoreMarkerPath(dataDir);
	const rawMarker = await Bun.file(markerPath).text().catch(() => null);
	if (rawMarker === null) return { status: "no-marker" };

	let parsed: unknown;
	try {
		parsed = JSON.parse(rawMarker);
	} catch (error) {
		// A marker this build cannot read may name a half-finished swap — it
		// is never removed; the loud log and the result file say what happened.
		return await recordRefusal(input, dataDir, now, null, {
			reason: "corrupt_marker",
			detail: messageOf(error),
			removeMarker: false,
		});
	}

	// ── 2. Shape and path gates (no side effects; refusals recorded here).
	const gated = gateMarker(dataDir, now, parsed);
	if ("refusal" in gated) {
		return await recordRefusal(input, dataDir, now, null, gated.refusal);
	}

	// ── 3. The staged set and the restore point — all before ANY move. A
	// begun swap reads its ORIGINAL item list from the marker: consumed items
	// are gone from the extraction, so a resumed run must not re-derive the
	// set from what is left there.
	const stagedDbAbs = join(gated.facts.scopeRoot, SNAPSHOT_ARCHIVE_NAME);
	if (!(await isFile(gated.facts.restorePointPath))) {
		return await recordRefusal(input, dataDir, now, gated.facts.marker, {
			reason: "restore_point_missing",
			detail: gated.facts.marker.restorePoint,
			removeMarker: !gated.facts.swapStarted,
		});
	}
	let stagedItems: readonly string[];
	if (gated.facts.marker.staged !== undefined) {
		stagedItems = gated.facts.marker.staged;
	} else {
		try {
			stagedItems = [...(await walkFiles(gated.facts.scopeRoot))].sort();
		} catch (error) {
			return await recordRefusal(input, dataDir, now, gated.facts.marker, {
				reason: "staged_set_missing",
				detail: messageOf(error),
				removeMarker: !gated.facts.swapStarted,
			});
		}
	}
	if (!stagedItems.includes(SNAPSHOT_ARCHIVE_NAME)) {
		return await recordRefusal(input, dataDir, now, gated.facts.marker, {
			reason: "staged_db_missing",
			detail: SNAPSHOT_ARCHIVE_NAME,
			removeMarker: !gated.facts.swapStarted,
		});
	}
	const facts: MarkerFacts = { ...gated.facts, stagedItems };
	if (!stagedItems.includes(SNAPSHOT_ARCHIVE_NAME)) {
		return await recordRefusal(input, dataDir, now, facts.marker, {
			reason: "staged_db_missing",
			detail: SNAPSHOT_ARCHIVE_NAME,
			removeMarker: !facts.swapStarted,
		});
	}

	// ── 4. The replaced folder and the staged list: named on the marker
	// before the first move, so a crash mid-swap resumes into the same folder
	// with the same item set.
	await mkdir(facts.replacedDirAbs, { recursive: true });
	const saveMarker = async (): Promise<void> => {
		await writeMarker(dataDir, join(dataDir, "backups"), {
			...facts.marker,
			staged: [...stagedItems],
			replacedDir: facts.replacedDirName,
			journal: facts.journal,
		});
	};
	await saveMarker();

	// ── 5. The swap, item by item (sorted, journaled as each completes).
	try {
		for (const item of stagedItems) {
			if (facts.journal.some((entry) => entry.path === item && entry.kind === "swapped")) continue;
			await swapItem(input, facts, item, stagedDbAbs, move);
			facts.journal.push({ path: item, kind: "swapped" });
			await saveMarker();
		}

		// ── 6. The extras walk — locals not in the archive move aside, never
		// deleted; a db-only archive skips it entirely (the DB alone swaps).
		// The hook's OWN live DB (plus its sidecars) is never an extra: the
		// walker excludes it by its RESOLVED path — the ONE derivation shared
		// with the create side (`isLiveDbDataDirPath`) — because the documented
		// `VIBE_TAVERN_DB_PATH` seam can put the live database INSIDE the data
		// dir under another name, and the freshly swapped database sits exactly
		// there after its item moved into place.
		if ((facts.marker.kind ?? "full") !== "db-only") {
			const walked = await walkDataDir(dataDir, dbPath);
			const incoming = new Set(stagedItems);
			const extras = walked.files.filter((path) => !incoming.has(path)).sort();
			for (const extra of extras) {
				if (facts.journal.some((entry) => entry.path === extra && entry.kind === "moved-aside")) continue;
				const targetAbs = join(dataDir, ...extra.split("/"));
				if (!(await exists(targetAbs))) continue; // resumed: already aside
				const asideAbs = join(facts.replacedDirAbs, ...extra.split("/"));
				await mkdir(dirname(asideAbs), { recursive: true });
				await move(targetAbs, asideAbs);
				facts.journal.push({ path: extra, kind: "moved-aside" });
				await saveMarker();
			}
		}
	} catch (error) {
		return await rollBackAndRecord(input, facts, dataDir, dbPath, stagedDbAbs, move, now, error);
	}

	// ── 7. Success: the marker goes, the restore point stays, the staged
	// extraction goes (the staged archive file is BR-4's — the start-up sweep
	// removes the upload dir after readiness). Migrations run on the incoming
	// DB as the normal start continues.
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "applied",
		mode: facts.marker.mode,
		nonce: facts.marker.nonce,
		restorePoint: facts.marker.restorePoint,
		reason: null,
		detail: null,
		movedAsideDir: facts.replacedDirName,
		appliedCount: facts.journal.filter((entry) => entry.kind === "swapped").length,
		finishedAt: now().toISOString(),
	};
	await writeResultBestEffort(input, dataDir, result);
	await rm(facts.extractionAbs, { recursive: true, force: true }).catch(() => {
		input.log("[restore] the staged extraction could not be removed after a successful swap");
	});
	await rm(markerPath, { force: true }).catch(() => {
		input.log("[restore] the pending-restore marker could not be removed after a successful swap");
	});
	input.log(`[restore] pending replace restore applied: ${result.appliedCount} item(s) swapped, old install in ${facts.replacedDirName}`);
	return result;
}

// ─── Marker gating ───────────────────────────────────────────────────────────

/**
 * Gate the parsed marker into typed facts — no side effects; every refusal
 * comes back as a descriptor for the caller to record. Removal policy:
 * a marker whose swap has begun is never removed (the next start's recovery
 * needs it); a fresh marker that cannot drive a swap is removed (nothing was
 * ever moved); a marker this build does not understand is never removed.
 */
function gateMarker(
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
	if (
		typeof record["extractionDir"] !== "string" ||
		typeof record["rootPrefix"] !== "string" ||
		typeof record["restorePoint"] !== "string"
	) {
		return { refusal: { reason: "corrupt_marker", detail: "missing string fields", removeMarker: false } };
	}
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
	if (!isRestorePointName(record["restorePoint"])) {
		return { refusal: { reason: "unsafe_marker_path", detail: `restorePoint ${record["restorePoint"]}`, removeMarker: false } };
	}

	// Progress fields — advisory (see the module doc): a damaged journal
	// degrades to empty, a damaged folder name to a fresh one; the per-item
	// existence logic re-derives the truth either way. A path the marker
	// names as a STRING is different: it is about to be joined into a move
	// target, so every one of them must pass the ONE entry-path shape rule
	// before the first move (BR-6b/B) — a traversal, backslash, NUL,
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
		restorePoint: record["restorePoint"],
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
			restorePointPath: join(dataDir, "backups", marker.restorePoint),
			replacedDirName,
			replacedDirAbs: join(dataDir, "backups", replacedDirName),
			journal,
			stagedItems: stagedList ?? [],
			swapStarted,
		},
	};
}

// ─── The item swap ───────────────────────────────────────────────────────────

/**
 * Swap one item, idempotently: the state is derived from file existence, so
 * a crash anywhere before the journal write lands is recovered by running
 * the same logic again.
 */
async function swapItem(
	input: ApplyPendingRestoreInput,
	facts: MarkerFacts,
	item: string,
	stagedDbAbs: string,
	move: (from: string, to: string) => Promise<void>,
): Promise<void> {
	const isDb = item === SNAPSHOT_ARCHIVE_NAME;
	const stagedAbs = isDb ? stagedDbAbs : join(facts.scopeRoot, ...item.split("/"));
	const targetAbs = isDb ? resolve(input.dbPath) : join(facts.dataDirAbs, ...item.split("/"));
	const asideAbs = isDb ? join(facts.replacedDirAbs, SNAPSHOT_ARCHIVE_NAME) : join(facts.replacedDirAbs, ...item.split("/"));
	if (!(await isFile(stagedAbs))) {
		// The extraction copy is consumed. Renames MOVE — the staged copy can
		// only vanish through this item's own into-place rename — so a
		// consumed copy with the item present at its target IS the resume
		// state "already fully in place, only the journal write was lost": the
		// caller journals it and moves on. An existing local item additionally
		// has its old bytes aside; a FRESH item (the install never had this
		// file) legitimately does not — its absence proves nothing wrong.
		// Without the target, nothing placed the item: a damaged staged set.
		if (await isFile(targetAbs)) return;
		throw new Error(`the staged set is damaged: ${item} is missing`);
	}
	if (isDb) {
		// The old DB's sidecars travel with it — and a resumed run moves any
		// sidecar the crashed pass left behind aside BEFORE the staged
		// snapshot lands (a stale WAL next to the new database would corrupt
		// it). rename overwrites, so a twice-moved sidecar stays correct.
		for (const suffix of DB_SIDECAR_SUFFIXES) {
			const sidecar = targetAbs + suffix;
			const asideSidecar = asideAbs + suffix;
			if ((await exists(sidecar)) && !(await exists(asideSidecar))) {
				await move(sidecar, asideSidecar);
			}
		}
		if (await exists(targetAbs)) await move(targetAbs, asideAbs);
	} else if ((await exists(targetAbs)) && !(await exists(asideAbs))) {
		// Fresh item: the old bytes move aside first (same volume — a rename).
		// A resumed mid-item crash finds the aside copy already there and
		// skips this (its target is then absent, so the staged rename lands
		// without an aside overwrite).
		await mkdir(dirname(asideAbs), { recursive: true });
		await move(targetAbs, asideAbs);
	}
	await mkdir(dirname(targetAbs), { recursive: true });
	await move(stagedAbs, targetAbs);
}

// ─── Rollback ────────────────────────────────────────────────────────────────

/**
 * Roll the swap back through the journal in reverse, restore what
 * rename-back cannot from the restore point, and record the outcome. A clean
 * rollback removes everything the attempt added; a partial one keeps the
 * marker (with the journal reduced to the items still swapped in place) so
 * the next start resumes to one whole state.
 */
async function rollBackAndRecord(
	input: ApplyPendingRestoreInput,
	facts: MarkerFacts,
	dataDir: string,
	dbPath: string,
	stagedDbAbs: string,
	move: (from: string, to: string) => Promise<void>,
	now: () => Date,
	originalError: unknown,
): Promise<PendingRestoreResult> {
	const failures: string[] = [];
	const failedPaths = new Set<string>();
	for (const entry of [...facts.journal].reverse()) {
		const isDb = entry.path === SNAPSHOT_ARCHIVE_NAME;
		const targetAbs = isDb ? dbPath : join(facts.dataDirAbs, ...entry.path.split("/"));
		const stagedAbs = isDb ? stagedDbAbs : join(facts.scopeRoot, ...entry.path.split("/"));
		const asideAbs = isDb ? join(facts.replacedDirAbs, SNAPSHOT_ARCHIVE_NAME) : join(facts.replacedDirAbs, ...entry.path.split("/"));
		try {
			if (entry.kind === "swapped") {
				// The staged content returns to the extraction...
				if (await exists(targetAbs)) await move(targetAbs, stagedAbs);
				// ...and the old content returns to place (sidecars included).
				if (await exists(asideAbs)) {
					await move(asideAbs, targetAbs);
					if (isDb) {
						for (const suffix of DB_SIDECAR_SUFFIXES) {
							const asideSidecar = asideAbs + suffix;
							if (await exists(asideSidecar)) await move(asideSidecar, targetAbs + suffix);
						}
					}
				}
				// (aside absent ⇒ the install never had this file: the old state
				// is the file's ABSENCE, already restored by the move above.)
			} else {
				// A moved-aside extra returns to place.
				if (!(await exists(targetAbs)) && (await exists(asideAbs))) await move(asideAbs, targetAbs);
			}
		} catch {
			// The rename-back failed — the restore point is the contract's
			// fallback for exactly this.
			try {
				await restoreItemFromRestorePoint(input, facts, entry, targetAbs, move);
			} catch (fallbackError) {
				failedPaths.add(entry.path);
				failures.push(`${entry.path}: ${messageOf(fallbackError)}`);
			}
		}
	}

	if (failures.length === 0) {
		const result: PendingRestoreResult = {
			resultVersion: RESULT_VERSION,
			status: "rolled-back",
			mode: facts.marker.mode,
			nonce: facts.marker.nonce,
			restorePoint: facts.marker.restorePoint,
			reason: "swap_failed",
			detail: messageOf(originalError),
			movedAsideDir: null,
			appliedCount: 0,
			finishedAt: now().toISOString(),
		};
		await writeResultBestEffort(input, dataDir, result);
		// Clean rollback: nothing of the attempt lingers. The staged content
		// went back into the extraction, so removing it loses nothing (the
		// staged archive file is BR-4's); the replaced folder is empty.
		await rm(facts.extractionAbs, { recursive: true, force: true }).catch(() => {
			input.log("[restore] the staged extraction could not be removed after a rolled-back swap");
		});
		await rm(facts.replacedDirAbs, { recursive: true, force: true }).catch(() => {
			input.log("[restore] the replaced folder could not be removed after a rolled-back swap");
		});
		await rm(pendingRestoreMarkerPath(dataDir), { force: true }).catch(() => {
			input.log("[restore] the pending-restore marker could not be removed after a rolled-back swap");
		});
		input.log(`[restore] pending replace restore FAILED and rolled back: ${messageOf(originalError)}`);
		return result;
	}

	// Partial recovery: keep the marker with the journal reduced to the items
	// still swapped in place — the next start resumes to one whole state (the
	// new one) through the ordinary idempotent path. The result says failed
	// until then. The staged item list is persisted here too: it was written
	// before the first move, and a resumed run must read the ORIGINAL set
	// from the marker — never re-derive it from the consumed extraction, or
	// an item still swapped in place (its extraction copy gone) would be
	// misread as a local extra and moved aside (BR-6b/B pin).
	const remainingJournal = facts.journal.filter((entry) => entry.kind === "swapped" && failedPaths.has(entry.path));
	await writeMarker(dataDir, join(dataDir, "backups"), {
		...facts.marker,
		staged: [...facts.stagedItems],
		replacedDir: facts.replacedDirName,
		journal: remainingJournal,
	}).catch((error) => {
		input.log("[restore] the marker could not be rewound after a partially recovered swap", error);
	});
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "failed",
		mode: facts.marker.mode,
		nonce: facts.marker.nonce,
		restorePoint: facts.marker.restorePoint,
		reason: "recovery_incomplete",
		detail: `${messageOf(originalError)}; recovery failures: ${failures.join("; ")}`,
		movedAsideDir: facts.replacedDirName,
		appliedCount: remainingJournal.length,
		finishedAt: now().toISOString(),
	};
	await writeResultBestEffort(input, dataDir, result);
	input.log(`[restore] pending replace restore FAILED with incomplete recovery: ${result.detail}`);
	return result;
}

/**
 * Restore one item from the restore point — the contract's fallback when the
 * journal's rename-back cannot. The restore point is this unit's own archive
 * (BR-3's layout: every item at the archive root, forward slashes), extracted
 * through the ONE extractor into a `.tmp-` folder under `backups/`, then the
 * item renamed into place.
 */
async function restoreItemFromRestorePoint(
	_input: ApplyPendingRestoreInput,
	facts: MarkerFacts,
	entry: PendingRestoreJournalEntry,
	targetAbs: string,
	move: (from: string, to: string) => Promise<void>,
): Promise<void> {
	const tempRoot = join(facts.dataDirAbs, "backups", `.tmp-restore-item-${crypto.randomUUID()}`);
	try {
		await mkdir(tempRoot, { recursive: true });
		await extractArchive(facts.restorePointPath, tempRoot);
		const source = join(tempRoot, ...entry.path.split("/"));
		if (!(await isFile(source))) {
			throw new Error(`the restore point does not carry ${entry.path}`);
		}
		await mkdir(dirname(targetAbs), { recursive: true });
		await move(source, targetAbs);
	} finally {
		await rm(tempRoot, { recursive: true, force: true });
	}
}

// ─── Recording ───────────────────────────────────────────────────────────────

/**
 * Record a refusal: write the failed result (best-effort), remove the marker
 * when the refusal's policy says so, and return the outcome. Never throws.
 */
async function recordRefusal(
	input: ApplyPendingRestoreInput,
	dataDir: string,
	now: () => Date,
	marker: PendingRestoreMarker | null,
	refusal: GateRefusal,
): Promise<PendingRestoreResult> {
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "failed",
		mode: marker?.mode ?? null,
		nonce: marker?.nonce || null,
		restorePoint: marker?.restorePoint || null,
		reason: refusal.reason,
		detail: refusal.detail,
		movedAsideDir: null,
		appliedCount: 0,
		finishedAt: now().toISOString(),
	};
	await writeResultBestEffort(input, dataDir, result);
	if (refusal.removeMarker) {
		await rm(pendingRestoreMarkerPath(dataDir), { force: true }).catch(() => {
			input.log("[restore] the refused marker could not be removed");
		});
	}
	input.log(`[restore] pending restore refused (${refusal.reason}): ${refusal.detail}`);
	return result;
}

/**
 * Write the result file atomically (`.tmp-` name, then rename). Best-effort
 * by contract: a failed result write must never throw into the boot sequence
 * and must never roll a completed swap back — the hook's return value still
 * carries the outcome.
 */
async function writeResultBestEffort(input: ApplyPendingRestoreInput, dataDir: string, result: PendingRestoreResult): Promise<void> {
	try {
		const tempPath = join(dataDir, "backups", `.tmp-${RESTORE_RESULT_NAME}`);
		await Bun.write(tempPath, `${JSON.stringify(result, null, 2)}\n`);
		await fsRename(tempPath, pendingRestoreResultPath(dataDir));
	} catch (error) {
		input.log("[restore] the restore result file could not be written", error);
	}
}
