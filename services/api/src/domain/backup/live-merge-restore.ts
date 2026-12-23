/**
 * The live merge apply (DATA_BACKUP_RESTORE_PLAN BR-13c, "Follow-up: Merge
 * without a restart") — a confirmed merge lands in the working installation
 * WHILE THE SERVER RUNS: the rows in ONE transaction (the engine's live
 * destination, backup-merge-apply.ts's `writeIntoLiveDatabase`), the files
 * right after (the start-up hook's own move-aside-then-in appliers, reached
 * without a marker through server/live-merge-ops.ts), the outcome recorded
 * at once. No marker, no exit — the owner's decision quoted in
 * DATA_BACKUP_RESTORE_PLAN.md (vibe_tavern_plan), item 17 and the section
 * "Follow-up: Merge without a restart": a merge must apply without a
 * restart, especially with chat synchronization at stake.
 *
 * The order (each step's guard named):
 *
 *   1. the validation with the merge analysis — as BR-5's validator runs it
 *      for a restore, WITH the analysis (the current-DB seam is supplied)
 *      and the upgraded snapshot copy KEPT (`keepMergeCopy`) and handed to
 *      the merge engine: the schema-upgraded content is produced ONCE (a
 *      second createDb pass over the already-reconciled staged tree would
 *      find its text files moved away and fill nothing). The analysis's
 *      reconciliation is what makes the media derivation below media-only
 *      and identity-safe. It runs under the hold's `preparing`: the server
 *      serves normally while it works (restore-hold-middleware.ts blocks
 *      nothing during `preparing`).
 *   2. the hold passes to `applying` (`beginRestoreApply`): from here every
 *      write is refused with the named 503 `restore_merge_in_progress` and
 *      the interface is blocked — the owner's decision for the merge
 *      without a restart.
 *   3. the busy answer read AGAIN (the adapter read it FIRST, before any
 *      long work — BR-13b's named Conflict `merge_while_busy`): a
 *      generation or a run that started during the validation is refused
 *      here, before anything is written, and the hold releases in the
 *      finally.
 *   4. the restore point — the CURRENT state, complete and verified
 *      readable, through the ONE restore-point writer
 *      (`writeRestorePoint` from restore-service.ts) — and its retention,
 *      both BEFORE anything reaches the working database: the restore point
 *      is the rollback, and it stays where a replace can use it.
 *   5. the merge — `applyMergePolicies` with the LIVE destination: the
 *      engine opens the working database itself, its ONE transaction covers
 *      the classification reads and the writes (`BEGIN IMMEDIATE` before
 *      the first read), and a refused merge rolls the file back to exactly
 *      what it was — nothing half-merged survives. The per-table skip
 *      counts ride the result (an entity whose FK points into a family that
 *      does not arrive skips whole — a skip is never silent). OF-13: its own
 *      reported step.
 *   6. the media and file operations — derived as the staged flow derived
 *      them (against the STAGED tree, never the live one; each op a pure
 *      rename; directory names collision-resolved against the live tree;
 *      only entities that actually arrive get ops) and applied AT ONCE by
 *      the exposed entry point (`applyMergeOpsLive` — the hook's own
 *      appliers): each landed operation counted, a failed operation recorded
 *      by name on the outcome (`failedFiles`) — the rows are already merged,
 *      and the database is never unwound for a file. A re-id'd character's
 *      identity file is rewritten to the NEW id in the staged tree, so its
 *      media lands under a folder carrying the new identity — never the old
 *      one. Live content an operation overwrites moves aside WHOLE into the
 *      `replaced-by-merge-<stamp>` folder in `backups/` — a name of its own
 *      kind (restore-point-retention.ts's merge-aside pattern), so the Data
 *      section's list tells the files a merge overwrote from a swap's prior
 *      install, and the start-up swap's own scan never meets the merge's
 *      leftovers under the swap's name — never deleted.
 *   7. the library-changed signal (BR-13d) — after the writes are complete
 *      (the transaction and the operations) and BEFORE the hold is released:
 *      `notifyLibraryChanged("merge")` awaits every holder's drop while
 *      every write is still refused (`applying`), so no request reads a
 *      stale holder after the release. A holder that fails is logged by
 *      name and never leaves the hold stuck (the release is the finally).
 *   8. the accounting and the outcome — the merge's ONE accounting (RV-11:
 *      the counts and reasons the applied outcome carries) derived from the
 *      engine's result, rendered on the log line, and recorded on the
 *      outcome — written through `writeResultBestEffort` and awaited before
 *      the route answers, in the exact shape `GET /api/backup/restore/status`
 *      reads, so the Data section shows the outcome without a restart
 *      (BR-13e builds the page on this shape).
 *
 * Why the freshness pass left: the staged flow merged into a COPY of the
 * current database and had to answer writes that overtook the copy (RV-6's
 * retake, the live-stamp readings). The live destination has no copy — the
 * engine's one transaction reads and writes under ONE lock, so no write can
 * overtake the merge, and there is nothing to retake. Why the marker left:
 * nothing is staged and nothing exits — the outcome is the record, written
 * here, and the start-up hook keeps applying merge markers written by older
 * builds unchanged (pending-restore.ts).
 *
 * One merge at a time, whichever stager runs: the shared single-flight
 * (`runUnderRestoreHold`, through the ONE hold — restore-hold.ts) admits the
 * run under `preparing` exactly as the stagings are admitted and completes
 * it as `applied` — a landed merge never passes through `staged` and arms
 * no lift timer; the hold stays `applying` for the merge's own release.
 * The merge's finally releases the hold unconditionally (`endRestoreApply`)
 * — whichever way the run ended, nothing may sit in `applying`.
 *
 * Failure contract: the validator's refusals propagate as their named
 * `DomainError`s; an engine refusal is `merge_apply_failed` with the working
 * file and its rows exactly as they were (the transaction's rollback) —
 * both leave nothing applied and release the hold in the finally. RV-5b:
 * a raw volume failure on the restore-point path leaves as the NAMED
 * `Storage` DomainError (the ONE classifier, storage-errors.ts) — the write
 * never reached the database. (The staged flow's merged-copy room ask left
 * with the copy: the live destination makes no copy, and the restore-point
 * write asks the volume through the ONE real probe on its own path.) After
 * the rows have landed, the outcome is the record: a failed file operation
 * is on it by name, and the restore point stays where a replace can use it.
 */

import { Database } from "bun:sqlite";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { CHARACTER_IDENTITY_FILE, IMAGE_EXTENSIONS, parseProfileMd, renameWithRetry, sanitizeDirectoryName, writeFileAtomic } from "@vibe-tavern/db";
import { applyMergePolicies, type AssetFileFact } from "./backup-merge-apply.js";
import { mergeAccountingCountsLine, mergeAccountingOf, type MergeAccounting } from "./merge-accounting.js";
import { validateStagedBackup, type ReadRunningMigrationJournal } from "./backup-validator.js";
import { backupStagingRoot, stagedUploadArchivePath } from "./upload-staging.js";
import { scanMergeFileContent } from "./merge-file-inventory.js";
import { collisionResolve, type MergeFilePlanEntry } from "./merge-file-plan.js";
import {
	RESTORE_POINT_KEEP_COUNT,
	runUnderRestoreHold,
	writeRestorePoint,
	type MergeConflictPolicy,
	type MergeFileOp,
	type MergeMediaOp,
	type RestoreMode,
} from "./restore-service.js";
import { retainRestorePoints } from "./restore-point-retention.js";
import { beginRestoreApply, endRestoreApply } from "./restore-hold.js";
import { beginRestoreProgress, beginStagingPhase, endRestoreProgress, reportStagingShare, reportStagingStep, RESTORE_PROGRESS_STEPS } from "./restore-progress.js";
import { backupTimestamp, type AutoBackupLog } from "./auto-backup-service.js";
import { unprocessable, conflict } from "../../shared/errors.js";
import type { StatFreeBytes } from "./storage-errors.js";
import { PORTRAIT_BACKUP_KIND } from "./backup-portraits.js";
import { planPortraitMedia } from "./portrait-restore-plan.js";
import { BACKUP_SCHEMA } from "./backup-merge-analysis.js";
import { scanMergePortraitFacts } from "./merge-portrait-facts.js";
import { isSafeRelativeEntrySegment } from "./backup-manifest-parse.js";
import { ASSET_FILE_EXTENSIONS } from "../asset/asset-service.js";
import { readChatAssetIds } from "./merge-chat-asset-refs.js";
import { notifyLibraryChanged } from "../library-changed.js";
import { applyMergeOpsLive } from "../../server/live-merge-ops.js";
import { RESULT_VERSION, writeResultBestEffort, type PendingRestoreResult } from "../../server/restore-result.js";

// ─── The busy refusal (BR-13b's named Conflict, ONE source) ─────────────────

/** The stable Conflict reason of the merge gate's busy refusal: a merge must
 *  not start — or write — while a generation or a run is in flight. The
 *  adapter re-exports it as `BackupAdapter.MERGE_WHILE_BUSY`. */
export const MERGE_WHILE_BUSY_REASON = "merge_while_busy";

/** The busy refusal's sentence — the BR-13b text, shared with the adapter's
 *  first read so the two reads of the same gate never disagree. */
export const MERGE_WHILE_BUSY_MESSAGE = "A generation or a run is in progress. Wait for it to finish, then merge the backup.";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface LiveMergeRestoreInput {
	/** The staged upload id (the validator's layout guard refuses anything
	 *  that is not a direct staging child). */
	readonly uploadId: string;
	/** The install's data directory. */
	readonly dataDir: string;
	/**
	 * The live SQLite database file path, resolved by the caller from the
	 * runtime seam that opened the store (`VIBE_TAVERN_DB_PATH` honoured
	 * there) — never recomputed here.
	 */
	readonly dbPath: string;
	/** The conflict choice — required for a merge (the route's domain gate
	 *  refuses its absence before this module runs; the re-check here keeps
	 *  the shape owner honest). */
	readonly conflictPolicy: MergeConflictPolicy;
	/** The running VT version for the restore point's manifest (updater seam). */
	readonly vtVersion: string;
	/** The running install's journal reader (the adapter's seam, as in BR-5). */
	readonly readRunningMigrationJournal: ReadRunningMigrationJournal;
	/**
	 * The character directory registry's resolve — where the CURRENT install
	 * keeps a character's media folder (`profile.md`'s `vt.storage_id` or the
	 * identity file). Structural on purpose: the adapter passes the live
	 * registry's method, tests pass fakes.
	 */
	readonly resolveCharacterDirectory: (characterId: string) => Promise<string | null>;
	/**
	 * The live `characters/` directory names — the collision set for the
	 * media ops' directory-name derivation. Structural, same discipline.
	 */
	readonly listCharacterDirectories: () => Promise<readonly string[]>;
	/** BR-13b's busy answer, handed over by the adapter — read a SECOND time
	 *  under `applying`, right before anything is written (the first read is
	 *  the adapter's own, before this module runs). Optional so a test hands
	 *  its own answer; production wiring always passes the real one. */
	readonly isBusy?: () => boolean;
	/** RV-5b: the free-space probe seam the validation asks through. Defaults
	 *  to the ONE real probe; a test answers "not enough". */
	readonly statFree?: StatFreeBytes;
	/** RV-5b test seam at the restore-point write's real boundary — a test
	 *  throws the system's no-space error here, or observes the run from the
	 *  packing moment. */
	readonly writeArchive?: (archive: ReadableStream<Uint8Array>, destination: string) => Promise<void>;
	/** Test seam at the operations' move boundary — a test forces a named
	 *  file failure here (the hook's rename seam, passed down to
	 *  {@link applyMergeOpsLive}). */
	readonly moveOps?: (from: string, to: string) => Promise<void>;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** Injected logger — the route's wiring owns the console. */
	readonly log: AutoBackupLog;
}

/** What the restore route answers when the live merge completed: no restart,
 *  ever — the merge applied to the working installation. */
export interface AppliedMergeRestore {
	readonly restartRequired: false;
	readonly mode: Extract<RestoreMode, "merge">;
	/** The conflict choice, echoed for the interface. */
	readonly conflictPolicy: MergeConflictPolicy;
	/** The restore point's file name, directly in `<dataDir>/backups/`. */
	readonly restorePointName: string;
	/** The nonce tying the run to its recorded outcome. */
	readonly nonce: string;
	/** Restore-point names retention removed, oldest first. */
	readonly removedByRetention: readonly string[];
	/** How many media operations the apply ran (diagnostics). */
	readonly mediaOpCount: number;
	/** How many file-only content operations the apply ran (RV-10,
	 *  diagnostics). */
	readonly fileOpCount: number;
	/** RV-11: the merge's ONE accounting — the same record the outcome
	 *  carries to the status route. */
	readonly mergeAccounting: MergeAccounting;
}

// ─── Small helpers ───────────────────────────────────────────────────────────

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/**
 * Read a staged character folder's storage id: the identity file first, the
 * `profile.md`'s `vt.storage_id` as the fallback (a pre-storage-change
 * archive whose reconcile held the profile back — held-back folders carry an
 * UNPARSEABLE profile by definition, so the identity file the passes stamped
 * decides; the fallback is for archives that predate identity stamping).
 * Null when the folder names no id.
 */
async function readFolderStorageId(charactersRoot: string, dirName: string): Promise<string | null> {
	const identityPath = join(charactersRoot, dirName, CHARACTER_IDENTITY_FILE);
	if (await exists(identityPath)) {
		const text = (await readFile(identityPath, "utf8").catch(() => "")).trim();
		if (text.length > 0) return text;
	}
	const profilePath = join(charactersRoot, dirName, "profile.md");
	if (await exists(profilePath)) {
		const parsed = parseProfileMd(await readFile(profilePath, "utf8").catch(() => ""));
		return parsed.storageId ?? null;
	}
	return null;
}

/**
 * Overwrite a staged character folder's identity file with `storageId`
 * (atomic tmp→rename, the file store's own rule): a re-id'd character's
 * media must land under a folder carrying the NEW id's identity — never the
 * old one (the plan's own wording).
 */
async function writeIdentityFile(charactersRoot: string, dirName: string, storageId: string): Promise<void> {
	const identityPath = join(charactersRoot, dirName, CHARACTER_IDENTITY_FILE);
	const tempPath = join(charactersRoot, dirName, `.tmp-${CHARACTER_IDENTITY_FILE}`);
	await mkdir(dirname(identityPath), { recursive: true });
	await writeFileAtomic(tempPath, identityPath, `${storageId}\n`);
}

// The collision-free directory-name rule (`-2`/`-3` suffix, case-folded) is
// merge-file-plan.ts's `collisionResolve` — fork #2 of
// CharacterDirectoryRegistry.collisionResolve, shared here since RV-9 with
// the file items' fresh-id derivation (one rule, one module).

/** The staged flat asset file for `assetId`, probed by its extension; null
 *  when the staged tree carries no such asset. */
async function probeStagedAsset(assetsRoot: string, assetId: string, extensions: readonly string[] = IMAGE_EXTENSIONS): Promise<string | null> {
	if (!isSafeRelativeEntrySegment(assetId)) return null;
	for (const ext of extensions) {
		const path = join(assetsRoot, `${assetId}.${ext}`);
		if (await exists(path)) return `${assetId}.${ext}`;
	}
	return null;
}

// The log line's compact per-table counts rendering (`none` when nothing
// skipped) lives in merge-accounting.ts with the RV-11 accounting — the log
// line and the carried record render from ONE source.

/**
 * Probe every legacy flat-asset id the backup's pointer columns carry, and
 * classify the two sides' files: missing-live (copy the staged file),
 * identical (nothing to do), differs (the engine relocates the arriving
 * references to a fresh id). The engine consumes the facts; this keeps the
 * engine filesystem-free.
 */
async function probeAssetFacts(backupDbCopyPath: string, stagedAssetsRoot: string, dataDir: string, includeChatAssets: boolean) {
	const backup = new Database(backupDbCopyPath, { readonly: true });
	let ids: string[] = [];
	let chatAssets: ReadonlySet<string> = new Set();
	try {
		const rows = backup
			.query(
				"SELECT DISTINCT id FROM (SELECT avatar_asset_id AS id FROM characters WHERE avatar_asset_id IS NOT NULL UNION SELECT avatar_full_asset_id FROM characters WHERE avatar_full_asset_id IS NOT NULL UNION SELECT avatar_asset_id FROM personas WHERE avatar_asset_id IS NOT NULL UNION SELECT avatar_full_asset_id FROM personas WHERE avatar_full_asset_id IS NOT NULL)",
			)
			.all() as { id: string }[];
		ids = rows.map((row) => row.id);
		if (includeChatAssets) chatAssets = readChatAssetIds(backup, "main");
	} finally {
		backup.close();
	}
	const facts: Record<string, AssetFileFact> = {};
	const incomingAssetDigests = new Map<string, string>();
	for (const id of new Set([...ids, ...chatAssets])) {
		const extensions = chatAssets.has(id) ? ASSET_FILE_EXTENSIONS : IMAGE_EXTENSIONS;
		const stagedFile = await probeStagedAsset(stagedAssetsRoot, id, extensions);
		if (stagedFile === null) continue; // the backup carries the pointer but no file — nothing to place
		const stagedBytes = await readFile(join(stagedAssetsRoot, stagedFile));
		if (chatAssets.has(id)) incomingAssetDigests.set(id, new Bun.CryptoHasher("sha256").update(stagedBytes).digest("hex"));
		let liveBytes: Buffer | null = null;
		for (const ext of extensions) {
			const livePath = join(dataDir, "assets", `${id}.${ext}`);
			if (await exists(livePath)) {
				liveBytes = await readFile(livePath);
				break;
			}
		}
		facts[id] = liveBytes === null ? "missing-live" : liveBytes.equals(stagedBytes) ? "identical" : "differs";
	}
	return { assetFileFacts: facts, incomingAssetDigests };
}

// ─── The live apply ──────────────────────────────────────────────────────────

/**
 * Apply one confirmed merge to the working installation while the server
 * lives: validate (with the kept upgraded copy), write and verify the
 * restore point, run its retention, merge into the working database (the
 * engine's ONE transaction), derive and apply the media and file operations,
 * record the accounting and the outcome. Returns what the route answers
 * (`restartRequired: false`) — nothing is staged and nothing exits.
 */
export async function applyLiveMergeRestore(input: LiveMergeRestoreInput): Promise<AppliedMergeRestore> {
	// OF-13: the preparation's progress record — the live merge's steps (the
	// validation's four, WITH the merge analysis — the currentDbPath below
	// supplies it — then the restore point, its retention, the merge itself
	// and the arranging of the files), declared here for the single-flight
	// gate's whole life (a begin refused leaves the running preparation's
	// record alone).
	const tracked = beginRestoreProgress({
		operation: "upload",
		mode: "merge",
		steps: [
			RESTORE_PROGRESS_STEPS.extract,
			RESTORE_PROGRESS_STEPS.checks,
			RESTORE_PROGRESS_STEPS.database,
			RESTORE_PROGRESS_STEPS.mergeAnalysis,
			RESTORE_PROGRESS_STEPS.restorePoint,
			RESTORE_PROGRESS_STEPS.retention,
			RESTORE_PROGRESS_STEPS.merge,
			RESTORE_PROGRESS_STEPS.mediaOps,
		],
	});
	try {
		return await runUnderRestoreHold(() => applyChecked(input), "applied");
	} finally {
		// The hold is released whichever way the run ended — the merge's
		// finally is the only exit from `applying` (restore-hold.ts). The gate
		// completed the run as `applied`, so there is no `staged` to subsume:
		// the hold goes from `applying` straight to `idle`. The progress
		// record ends with it.
		endRestoreApply();
		if (tracked) endRestoreProgress();
	}
}

async function applyChecked(input: LiveMergeRestoreInput): Promise<AppliedMergeRestore> {
	const now = input.now ?? (() => new Date());
	const createdAt = now();
	const dataDir = resolve(input.dataDir);
	const dbPath = resolve(input.dbPath);
	const backupsDir = join(dataDir, "backups");
	const stagingRoot = backupStagingRoot(dataDir);

	// 1. The incoming archive, validated IN FULL — with the merge analysis,
	// whose upgraded snapshot copy stays for the engine (see the header).
	// Under `preparing`: the server serves normally while this runs.
	const validated = await validateStagedBackup({
		archivePath: stagedUploadArchivePath(dataDir, input.uploadId),
		stagingRoot,
		dataDir,
		readRunningMigrationJournal: input.readRunningMigrationJournal,
		currentDbPath: dbPath,
		keepMergeCopy: true,
		statFree: input.statFree,
	});
	const mergeCopyPath = validated.mergeCopyPath;
	if (mergeCopyPath === undefined) {
		throw unprocessable("The backup's upgraded snapshot copy could not be kept for the merge.", {
			reason: "merge_apply_failed",
		});
	}
	try {
		return await applyAdmitted(input, validated, mergeCopyPath, { now, createdAt, dataDir, dbPath, backupsDir, stagingRoot });
	} finally {
		// The kept analysis copy is this module's leftover on every settled
		// path (the engine ATTACHed it read-only; nothing else consumes it);
		// it is `.tmp-`-named inside the staging tree whose start-up sweep
		// owns it, so each removal is best-effort — through the same measured
		// Windows handle-release window the analysis module covers (carried
		// from the staged flow).
		for (const leftover of [mergeCopyPath, `${mergeCopyPath}-wal`, `${mergeCopyPath}-shm`]) {
			try {
				await renameWithRetry(leftover, leftover, () => rm(leftover, { force: true }), 500);
			} catch {
				input.log(`[backup] the live merge could not remove its leftover copy — ${leftover}`);
			}
		}
	}
}

/** The paths and clocks the admitted apply works with — resolved once by the
 *  admission (applyChecked) and carried. */
interface ApplyPaths {
	readonly now: () => Date;
	readonly createdAt: Date;
	readonly dataDir: string;
	readonly dbPath: string;
	readonly backupsDir: string;
	readonly stagingRoot: string;
}

/** The admitted apply — the hold's `applying` window, the restore point, the
 *  engine's live write, the operations, the outcome (steps 2–7 of the
 *  header). The busy refusal and every failure here release the hold in
 *  {@link applyLiveMergeRestore}'s finally. */
async function applyAdmitted(
	input: LiveMergeRestoreInput,
	validated: Awaited<ReturnType<typeof validateStagedBackup>>,
	mergeCopyPath: string,
	paths: ApplyPaths,
): Promise<AppliedMergeRestore> {
	const { now, createdAt, dataDir, dbPath, backupsDir, stagingRoot } = paths;
	const isBusy = input.isBusy ?? (() => false);
	const scopeRoot = join(validated.extractionDir, validated.rootPrefix);
	const portraitArchive = validated.manifest?.kind === PORTRAIT_BACKUP_KIND;
	const secretsIncluded = validated.preview.secretsIncluded;
	const tracesIncluded = validated.preview.tracesIncluded;

	// OF-13: the incoming validation returned — the staging phase begins at
	// the restore-point step (its write is the slow part of what remains).
	beginStagingPhase(RESTORE_PROGRESS_STEPS.restorePoint);

	// 2. `applying`: from here every write is refused with the named 503 and
	// the interface is blocked (the owner's decision — see the header).
	beginRestoreApply();

	// 3. The busy answer, read AGAIN — a run that started during the
	// validation is refused here, before anything is written; the hold
	// releases in the outer finally.
	if (isBusy() === true) {
		throw conflict(MERGE_WHILE_BUSY_MESSAGE, { reason: MERGE_WHILE_BUSY_REASON });
	}

	// 4. The restore point (the rollback) and its retention — BEFORE anything
	// reaches the working database. The SAME writer and rule the replace
	// staging uses; the packing loop's share rides the restore-point step
	// (OF-13). No freshness retake: the live destination has no copy to
	// overtake (see the header).
	const restorePointName = await writeRestorePoint({
		dataDir,
		dbPath,
		backupsDir,
		stagingRoot,
		createdAt,
		vtVersion: input.vtVersion,
		readRunningMigrationJournal: input.readRunningMigrationJournal,
		statFree: input.statFree,
		writeArchive: input.writeArchive,
		now,
		onPackProgress: reportStagingShare,
	});
	// OF-13: the retention step, reported before its walk.
	reportStagingStep(RESTORE_PROGRESS_STEPS.retention);
	const removedByRetention = await retainRestorePoints(backupsDir, RESTORE_POINT_KEEP_COUNT, input.log);

	// 5–6. The merge into the working database, then the operations. The
	// pre-merge reads (the file-only content's facts, the portrait facts, the
	// flat-asset facts) ride the merge step with the engine run; the ops'
	// derivation (a walk of the staged tree, collision-resolved against the
	// live tree) and their application ride the media-ops step.
	reportStagingStep(RESTORE_PROGRESS_STEPS.merge);
	const fileItemScan = await scanMergeFileContent(scopeRoot, dataDir);
	const current = new Database(dbPath, { readonly: true });
	const portraitFacts = await (async () => {
		try {
			current.exec(`ATTACH DATABASE '${mergeCopyPath.replaceAll("'", "''")}' AS ${BACKUP_SCHEMA}`);
			return await scanMergePortraitFacts(current, scopeRoot, dataDir, validated.manifest?.kind);
		} finally {
			try {
				current.clearQueryCache();
			} finally {
				current.close();
			}
		}
	})();
	const planResult = await applyMergePolicies({
		currentDbPath: dbPath,
		backupDbCopyPath: mergeCopyPath,
		conflictPolicy: input.conflictPolicy,
		secretsIncluded,
		tracesIncluded,
		portraitFacts,
		...await probeAssetFacts(mergeCopyPath, join(scopeRoot, "assets"), dataDir, input.conflictPolicy === "keep-both" && (validated.manifest === null || validated.manifest.kind === "full")),
		fileItemFacts: fileItemScan.facts,
		fileItemCurrentIds: fileItemScan.currentIds,
		// BR-13a: the engine writes into the working database itself — its ONE
		// transaction is the merge; a refusal rolls the file back to exactly
		// what it was.
		writeIntoLiveDatabase: true,
	});

	// OF-13: the arranging of the files — the derivation (a walk of the
	// staged tree) and the application, one reported step.
	reportStagingStep(RESTORE_PROGRESS_STEPS.mediaOps);
	const fileOps = await deriveFileOps(scopeRoot, planResult.mediaPlan.fileItems);
	let mediaOps: readonly MergeMediaOp[];
	let portraitExtras: readonly string[] | undefined;
	if (portraitArchive) {
		const media = await planPortraitMedia(scopeRoot, dataDir, dbPath, planResult.mediaPlan.entities.map((entry) => ({
			backupId: entry.backupId, appliedId: entry.appliedId, folder: entry.kind === "character" ? "characters" : "personas",
		})));
		portraitExtras = media.portraitExtras;
		mediaOps = [...media.mediaOps, ...await deriveMediaOps(input, scopeRoot, { ...planResult.mediaPlan, entities: [] })];
	} else {
		mediaOps = await deriveMediaOps(input, scopeRoot, planResult.mediaPlan);
	}
	// The aside folder for live content an operation overwrites — a name of
	// its own kind, `replaced-by-merge-` plus the stamp (restore-point-
	// retention.ts's merge-aside pattern, the SAME stamp the swap's name
	// spells): the Data section's list tells a row by it — the files a merge
	// overwrote are not a prior install — and the start-up swap's own scan
	// (which reads `replaced-` names only) no longer meets the merge's
	// leftovers under the swap's name.
	const asideDirName = `replaced-by-merge-${backupTimestamp(createdAt)}`;
	const opsReport = await applyMergeOpsLive({
		dataDirAbs: dataDir,
		scopeRoot,
		replacedDirAbs: join(backupsDir, asideDirName),
		mediaOps,
		fileOps,
		portraitExtras,
		move: input.moveOps,
	});

	// 7. The library-changed signal (BR-13d): the writes are complete — the
	// engine's transaction committed and the operations landed, each counted —
	// so the server now learns "the library changed" WHILE THE HOLD STILL
	// REFUSES EVERY WRITE: the holders drop what they hold before the release,
	// and no request reads a stale holder after it (the release is the outer
	// finally, and a failed holder never leaves the hold stuck — the failure
	// is logged by name below and swallowed by the signal).
	const failedHolders = await notifyLibraryChanged("merge");
	if (failedHolders.length > 0) {
		input.log(`[backup] merge-restore: ${failedHolders.length} in-memory holder(s) failed to drop on the library-changed signal: ${failedHolders.join(", ")}`);
	}

	// 8. The accounting (RV-11) and the outcome — ONE accounting, two
	// renderings: the log line renders its numbers (the JSON skips included,
	// every group named), and the outcome carries it to the status route.
	// The drift reasons left with the staged copy: the live destination has
	// no copy a write could overtake (see the header).
	const mergeAccounting: MergeAccounting = mergeAccountingOf(planResult, input.conflictPolicy);
	const nonce = crypto.randomUUID();
	// The outcome's shape is `GET /api/backup/restore/status`'s exact read
	// (BR-13e's page builds on it): `applied`, the mode, the accounting, and
	// — when an operation did not land — every failed operation by name. The
	// database's half is whole by the transaction's own contract; a failed
	// file operation is never absorbed into a clean answer.
	const movedAside = await exists(join(backupsDir, asideDirName));
	const result: PendingRestoreResult = {
		resultVersion: RESULT_VERSION,
		status: "applied",
		mode: "merge",
		nonce,
		restorePoint: restorePointName,
		reason: null,
		detail: null,
		movedAsideDir: movedAside ? asideDirName : null,
		appliedCount: 1 + opsReport.applied,
		finishedAt: now().toISOString(),
		...(opsReport.failed.length > 0 ? { failedFiles: opsReport.failed } : {}),
		mergeAccounting,
	};
	// Awaited BEFORE this returns — the route answers only after the record
	// is on disk (best-effort by the recorded outcome's own contract: a
	// failed write is logged, never thrown into the answer).
	await writeResultBestEffort(input.log, dataDir, result);

	// The log line renders the ONE accounting's numbers (RV-11) — the user's
	// story and the carried record can never disagree. A failed operation is
	// named on the same line, never silent.
	const failedLine = opsReport.failed.length > 0 ? `, ${opsReport.failed.length} operation(s) FAILED (${opsReport.failed.map((op) => op.name).join(", ")})` : "";
	input.log(
		`[backup] merge-restore applied: incoming upload ${input.uploadId}, policy ${input.conflictPolicy}, restore point ${restorePointName} (retention removed ${removedByRetention.length}), ${opsReport.applied} operation(s) landed of ${mediaOps.length + fileOps.length}${failedLine}; ${mergeAccountingCountsLine(mergeAccounting)}`,
	);

	// The staged extraction is consumed (the operations' staged copies moved
	// into the live tree; the engine wrote the working database) — removed
	// best-effort exactly as the hook's applied tail removes it. The upload
	// dir (BR-4's archive) stays the start-up sweep's, as before.
	await rm(validated.extractionDir, { recursive: true, force: true }).catch(() => {
		input.log("[backup] the live merge could not remove its extraction");
	});

	return {
		restartRequired: false,
		mode: "merge",
		conflictPolicy: input.conflictPolicy,
		restorePointName,
		nonce,
		removedByRetention,
		mediaOpCount: mediaOps.length,
		fileOpCount: fileOps.length,
		mergeAccounting,
	};
}

// The merge engine's own leftovers (the kept analysis copy) are cleaned in a
// finally on every settled path — the same measured Windows handle-release
// window the analysis module covers; see the end of {@link applyChecked}.

/**
 * The media plan → the live apply's media ops, derived entirely against the
 * STAGED tree (never the live one): an op exists only when the plan's entity
 * actually arrives AND the staged tree carries its folder/file. See the
 * module header for the derivation rules and the identity rewrite.
 */
async function deriveMediaOps(
	input: LiveMergeRestoreInput,
	scopeRoot: string,
	mediaPlan: Awaited<ReturnType<typeof applyMergePolicies>>["mediaPlan"],
): Promise<readonly MergeMediaOp[]> {
	const ops: MergeMediaOp[] = [];
	// The name set every folder op resolves against: the LIVE directories
	// plus the targets this apply already assigned.
	const taken = new Set<string>((await input.listCharacterDirectories()).map((name) => name.toLowerCase()));

	const stagedDirsUnder = async (folder: string): Promise<Map<string, string>> => {
		// storage id (or persona id) → staged directory name
		const byId = new Map<string, string>();
		const root = join(scopeRoot, folder);
		if (!(await exists(root))) return byId;
		const entries = await readdir(root, { withFileTypes: true });
		for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			if (!entry.isDirectory()) continue;
			if (folder === "characters") {
				const storageId = await readFolderStorageId(root, entry.name);
				if (storageId !== null) byId.set(storageId, entry.name);
			} else {
				byId.set(entry.name, entry.name);
			}
		}
		return byId;
	};

	const stagedCharacterDirs = await stagedDirsUnder("characters");
	const stagedPersonaDirs = await stagedDirsUnder("personas");
	const assetsRoot = join(scopeRoot, "assets");

	for (const entry of mediaPlan.entities) {
		if (entry.kind === "character") {
			// The folder is keyed by its identity file's id — the analysis's
			// stamp of the backup id (the derivation runs once per apply).
			const stagedDir = stagedCharacterDirs.get(entry.backupId) ?? stagedCharacterDirs.get(entry.appliedId);
			if (stagedDir === undefined) continue; // no staged media for this entity
			const charactersRoot = join(scopeRoot, "characters");
			let toName: string;
			if (entry.action === "overwrite") {
				// The current install's folder for this character moves aside and
				// the staged folder takes its name (the registry's mapping for
				// the id keeps pointing there).
				const liveDir = await input.resolveCharacterDirectory(entry.backupId);
				toName = liveDir ?? collisionResolve(stagedDir, taken);
			} else {
				// insert / reid: a fresh name derived from the display name (the
				// opaque id when the name is degenerate), collision-resolved.
				const base = sanitizeDirectoryName(entry.displayName) || entry.appliedId;
				toName = collisionResolve(base, taken);
			}
			taken.add(toName.toLowerCase());
			// The folder's identity MUST name the id the merged rows carry —
			// the new one for a re-id, the backup's own for an insert/overwrite.
			// (The staged tree post-analysis always carries the identity file;
			// written defensively here so the invariant holds regardless.)
			await writeIdentityFile(charactersRoot, stagedDir, entry.appliedId);
			ops.push({ kind: "entity-folder", folder: "characters", fromName: stagedDir, toName });
		} else {
			const stagedDir = stagedPersonaDirs.get(entry.backupId);
			if (stagedDir === undefined) continue;
			let toName: string;
			if (entry.action === "overwrite") {
				toName = entry.backupId; // persona folders are keyed by id; the id is unchanged
			} else {
				toName = collisionResolve(entry.appliedId, taken);
			}
			taken.add(toName.toLowerCase());
			ops.push({ kind: "entity-folder", folder: "personas", fromName: stagedDir, toName });
		}
	}

	for (const asset of mediaPlan.assets) {
		const stagedFile = await probeStagedAsset(assetsRoot, asset.fromAssetId, asset.attachment ? ASSET_FILE_EXTENSIONS : IMAGE_EXTENSIONS);
		if (stagedFile === null) continue; // the plan saw the pointer but the tree carries no file
		const ext = stagedFile.slice(stagedFile.lastIndexOf(".") + 1);
		ops.push({ kind: "asset-file", folder: "assets", fromName: stagedFile, toName: `${asset.toAssetId}.${ext}` });
	}

	return ops;
}

/**
 * The file-only content plan (RV-9) → the apply's file ops (RV-10),
 * derived entirely against the STAGED tree (never the live one): a theme
 * item is its `.css` file (the plan ids are the file stems), a skill item
 * its whole top-level folder (nested structure rides along the rename). A
 * re-id'd (keep-both) item's `toName` carries the plan's fresh
 * collision-resolved id; the move primitive's aside-then-in keeps any
 * name the plan could not know about (created after the validation) aside
 * whole — never overwritten blind. An op exists only when the staged tree
 * actually carries the item, exactly like the media ops' probe above.
 */
async function deriveFileOps(scopeRoot: string, fileItems: readonly MergeFilePlanEntry[]): Promise<readonly MergeFileOp[]> {
	const ops: MergeFileOp[] = [];
	for (const entry of fileItems) {
		const fromName = entry.kind === "theme" ? `${entry.backupId}.css` : entry.backupId;
		const toName = entry.kind === "theme" ? `${entry.appliedId}.css` : entry.appliedId;
		if (!(await exists(join(scopeRoot, ...entry.root.split("/"), fromName)))) continue; // the plan saw it, the tree lost it
		ops.push({ kind: entry.kind, root: entry.root, fromName, toName });
	}
	return ops;
}

// The identity write keeps the folder's first-media rule (SU-10/B): the file
// is written BEFORE the first move of the folder, so the registry's first
// scan after the apply identifies the folder by the NEW id. (The staged tree
// is removed after the apply; a refused run's tree is `.tmp-`-named staging
// content the start-up sweep removes — nothing scans it.)
