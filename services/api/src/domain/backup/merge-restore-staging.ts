/**
 * Merge-restore staging (DATA_BACKUP_RESTORE_PLAN BR-8, wave 5 items 3–4) —
 * the "merge with current" sibling of {@link stageReplaceRestore}.
 *
 * Nothing live is written while the server runs, exactly as in replace: the
 * module only ever writes inside the data dir's already-excluded `backups/`
 * tree, and the live database is read at most (the consistent copy inside
 * the merge engine). The order:
 *
 *   1. validate — the staged upload is validated IN FULL by BR-5's
 *      validator, WITH the merge analysis (the current-DB seam is supplied):
 *      the staged tree is brought to the current shape there (a
 *      pre-storage-change backup's text files reconciled into the copy,
 *      retired text moved into the staged tree's own pre-unification folder,
 *      identity markers stamped into the staged character folders) — this is
 *      what makes the media derivation below media-only and identity-safe.
 *      The analysis's upgraded snapshot copy is KEPT (`keepMergeCopy`) and
 *      handed to the merge engine: the schema-upgraded content is produced
 *      ONCE (a second createDb pass over the already-reconciled staged tree
 *      would find its text files moved away and fill nothing).
 *   2. the merge — `applyMergePolicies` merges the upgraded copy into a
 *      `VACUUM INTO` copy of the current database under the ONE conflict
 *      choice, and returns the media plan (arriving media-bearing entities
 *      + flat assets) plus the per-table skip counts the log line below
 *      carries (an entity whose FK points into a family that does not
 *      arrive skips whole — a skip is never silent). A failure refuses with
 *      `merge_apply_failed`; nothing has been staged yet, so nothing needs
 *      unwinding.
 *   3. the staged DB — the merged copy replaces the extraction's own
 *      snapshot: the marker's staged set is exactly
 *      `[vibe-tavern.db]`, and the hook swaps the MERGED database in.
 *   4. the media ops — the plan turns into folder/file operations against
 *      the STAGED tree (never the live one): each op is a pure rename the
 *      hook applies at the next start. Only entities that actually arrive
 *      get ops (identical/kept-current entities' staged folders are
 *      ignored), and only folders/files the staged tree actually carries
 *      (a db-only archive merges with an empty op list). A re-id'd
 *      character's identity file is rewritten to the NEW id in the staged
 *      tree, so its media lands under a folder carrying the new identity —
 *      never the old one. Directory names are collision-resolved against
 *      the live tree plus this staging's own assigned targets (the same
 *      deterministic `-2`/`-3` suffix rule
 *      `CharacterDirectoryRegistry.collisionResolve` follows, over a
 *      different name set — live directories and these assignments). Since
 *      RV-10 the file-only content's plan (the fileItems of step 2)
 *      derives its OWN ops the same way — one per chosen theme file /
 *      skill folder under the ONE conflict choice — onto the marker's
 *      `fileOps`; the hook applies them right after the media ops, within
 *      the same journalled swap (pending-merge-files.ts).
 *   5. the restore point — the CURRENT state, complete and verified
 *      readable, through the ONE restore-point writer
 *      (`writeRestorePoint` from restore-service.ts) — it is the rollback.
 *   6. retention — after the complete, verified write, as in replace.
 *   7. the marker, written LAST — `mode: "merge"`, the conflict choice, the
 *      media ops, the merge's ONE accounting (RV-11: the counts and reasons
 *      the applied outcome carries to the status route after the restart),
 *      and `staged: ["vibe-tavern.db"]` (the gate refuses a merge marker
 *      without a staged list; a fresh walk of the extraction would sweep
 *      the media of entities the merge never touched).
 *
 * One staging at a time, whichever stager runs: the shared single-flight
 * (`runStagingExclusive`, through the ONE hold — restore-hold.ts) covers
 * merge and replace together, and a completed staging leaves the hold
 * `staged` through the exit grace. The copy is taken again, never refused
 * (RV-6): the stamp of the live database (live-db-stamp.ts) is read right
 * after the FIRST snapshot — the engine's copy of the current database,
 * step 2 — and again right before the marker; a changed stamp means a
 * write overtook the merge's copy (a generation finishing while the merge
 * was being prepared is exactly such a write), and the staging runs its
 * merge again from a fresh copy of the current database, replaces the
 * staged DB, re-derives the media ops (identity-safe: every folder's
 * identity file names the id the rows carry, so re-derivation finds it),
 * retakes the restore point the same way replace does and goes on — once.
 * A write landing even after the retake is recorded on the marker
 * (`libraryChangedAfterCopy`) and rides the recorded outcome; the restore
 * is never refused for it (the owner's rule of 2026-12-12).
 *
 * Failure contract: validator refusals propagate as their named `DomainError`s; a
 * merge-engine failure refuses with `merge_apply_failed`; any staging-phase
 * failure after step 2 removes the module's own leftovers (the merge result
 * file and the kept analysis copy are `.tmp-`-named inside the staging
 * tree, whose start-up sweep removes them — the explicit removals are
 * best-effort politeness, never a second error). A RETAKE-phase failure is
 * the owner's rule instead: the first attempt's merged database and
 * restore point are complete, verified copies and are kept — the staging
 * goes on with them and says what failed. RV-5b: every heavy copy
 * asks the volume for its room before its first byte (the merged copy holds
 * the current database at most; the analysis copy inside the validation is
 * asked the same way), and a raw volume failure on any path leaves as the
 * NAMED `Storage` DomainError (the ONE classifier, storage-errors.ts) — a
 * full disk says so, never a 500 and never the archive's fault.
 */

import { Database } from "bun:sqlite";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { CHARACTER_IDENTITY_FILE, IMAGE_EXTENSIONS, parseProfileMd, renameWithRetry, sanitizeDirectoryName, writeFileAtomic } from "@vibe-tavern/db";
import { applyMergePolicies, type AssetFileFact } from "./backup-merge-apply.js";
import { mergeAccountingCountsLine, mergeAccountingOf, MERGE_PREVIEW_DRIFT_REASONS, type MergeAccounting, type MergePreviewDriftReason } from "./merge-accounting.js";
import { validateStagedBackup, type ReadRunningMigrationJournal } from "./backup-validator.js";
import { SNAPSHOT_ARCHIVE_NAME } from "./backup-service.js";
import { backupStagingRoot, stagedUploadArchivePath } from "./upload-staging.js";
import { scanMergeFileContent } from "./merge-file-inventory.js";
import { collisionResolve, type MergeFilePlanEntry } from "./merge-file-plan.js";
import {
	RESTORE_POINT_KEEP_COUNT,
	dataDirRelativePath,
	pendingRestoreMarkerPath,
	runStagingExclusive,
	writeMarker,
	writeRestorePoint,
	type MarkerMergeConflictPolicy,
	type PendingMergeFileOp,
	type PendingMergeMediaOp,
	type PendingRestoreMarker,
	type ReplaceRestoreMode,
} from "./restore-service.js";
import { retakeRestorePointOnce } from "./restore-point-writer.js";
import { retainRestorePoints } from "./restore-point-retention.js";
import { beginRestoreProgress, beginStagingPhase, endRestoreProgress, reportStagingShare, reportStagingStep, RESTORE_PROGRESS_STEPS } from "./restore-progress.js";
import { liveDbStampEquals, readLiveDbStamp, type LiveDbStamp, type ReadLiveDbStamp } from "./live-db-stamp.js";
import type { AutoBackupLog } from "./auto-backup-service.js";
import { STAGING_SPACE_MARGIN_BYTES, assertStagingRoom, storageErrorOrOriginal, type StatFreeBytes } from "./storage-errors.js";
import { unprocessable } from "../../shared/errors.js";
import { PORTRAIT_BACKUP_KIND } from "./backup-portraits.js";
import { planPortraitMedia } from "./portrait-restore-plan.js";
import { BACKUP_SCHEMA } from "./backup-merge-analysis.js";
import { scanMergePortraitFacts } from "./merge-portrait-facts.js";
import { isSafeRelativeEntrySegment } from "./backup-manifest-parse.js";
import { ASSET_FILE_EXTENSIONS } from "../asset/asset-service.js";
import { readChatAssetIds } from "./merge-chat-asset-refs.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface StageMergeRestoreInput {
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
	 *  the marker's shape owner honest). */
	readonly conflictPolicy: MarkerMergeConflictPolicy;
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
	/** RV-5b: the free-space probe seam the validation, the analysis copy
	 *  and the merged copy's room ask go through. Defaults to the ONE real
	 *  probe; a test answers "not enough". */
	readonly statFree?: StatFreeBytes;
	/** RV-5b test seam at the restore-point write's real boundary — see
	 *  {@link RestorePointDeps}. */
	readonly writeArchive?: (archive: ReadableStream<Uint8Array>, destination: string) => Promise<void>;
	/** RV-6: the live-database stamp reading — after the engine's first copy
	 *  of the current database and again before the marker. Defaults to the
	 *  ONE real reader; a test injects its own, the way it injects `now`,
	 *  and drives the application's real writes around it. */
	readonly readLiveDbStamp?: ReadLiveDbStamp;
	/** Clock, injectable for tests; defaults to the wall clock. */
	readonly now?: () => Date;
	/** Injected logger — the route's wiring owns the console. */
	readonly log: AutoBackupLog;
}

/** What the restore route answers when the merge staging completed. */
export interface StagedMergeRestore {
	readonly restartRequired: true;
	readonly mode: Extract<ReplaceRestoreMode, "merge">;
	/** The conflict choice, echoed for the interface. */
	readonly conflictPolicy: MarkerMergeConflictPolicy;
	/** The restore point's file name, directly in `<dataDir>/backups/`. */
	readonly restorePointName: string;
	/** The marker's nonce (ties the answer to one staging attempt). */
	readonly nonce: string;
	/** Restore-point names retention removed, oldest first. */
	readonly removedByRetention: readonly string[];
	/** How many media operations the marker carries (diagnostics). */
	readonly mediaOpCount: number;
	/** How many file-only content operations the marker carries (RV-10,
	 *  diagnostics). */
	readonly fileOpCount: number;
	/** RV-11: the merge's ONE accounting — the same record the marker
	 *  carries to the restart and the applied outcome carries to the
	 *  status route. */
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
// skipped) moved VERBATIM into merge-accounting.ts with the RV-11
// accounting — the log line and the carried record render from ONE source.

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

// ─── The staging ─────────────────────────────────────────────────────────────

/**
 * Stage one merge restore: validate (with the kept upgraded copy), merge
 * into a copy of the current database, turn the media plan into staged
 * folder/file operations, write and verify the restore point, apply
 * retention, write the marker last. Returns what the route answers
 * (`restartRequired: true`) — the merged database and the media ops apply
 * at the next start, out of this module.
 */
export async function stageMergeRestore(input: StageMergeRestoreInput): Promise<StagedMergeRestore> {
	// OF-13: the preparation's progress record — the ten steps a merge runs
	// (the validation's four, WITH the merge analysis — the currentDbPath
	// below supplies it — then the merge, its staged file and media ops, the
	// restore point, its retention, the marker), declared here for the
	// single-flight gate's whole life (a begin refused leaves the running
	// preparation's record alone). A retake runs its merge and restore-point
	// steps a SECOND time — the list does not change; the running entry
	// carries the repeated fact.
	const tracked = beginRestoreProgress({
		operation: "upload",
		mode: "merge",
		steps: [
			RESTORE_PROGRESS_STEPS.extract,
			RESTORE_PROGRESS_STEPS.checks,
			RESTORE_PROGRESS_STEPS.database,
			RESTORE_PROGRESS_STEPS.mergeAnalysis,
			RESTORE_PROGRESS_STEPS.merge,
			RESTORE_PROGRESS_STEPS.mergedFile,
			RESTORE_PROGRESS_STEPS.mediaOps,
			RESTORE_PROGRESS_STEPS.restorePoint,
			RESTORE_PROGRESS_STEPS.retention,
			RESTORE_PROGRESS_STEPS.marker,
		],
	});
	try {
		return await runStagingExclusive(() => stageChecked(input));
	} finally {
		if (tracked) endRestoreProgress();
	}
}

async function stageChecked(input: StageMergeRestoreInput): Promise<StagedMergeRestore> {
	const now = input.now ?? (() => new Date());
	const createdAt = now();
	const dataDir = resolve(input.dataDir);
	const dbPath = resolve(input.dbPath);
	const backupsDir = join(dataDir, "backups");
	const stagingRoot = backupStagingRoot(dataDir);
	const uploadDir = join(stagingRoot, input.uploadId);

	// 1. The incoming archive, validated IN FULL — with the merge analysis,
	// whose upgraded snapshot copy stays for the engine (see the header).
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
	const scopeRoot = join(validated.extractionDir, validated.rootPrefix);
	const portraitArchive = validated.manifest?.kind === PORTRAIT_BACKUP_KIND;
	const secretsIncluded = validated.preview.secretsIncluded;
	const tracesIncluded = validated.preview.tracesIncluded;

	// 2, buildable: the merge — into a copy of the CURRENT database; the
	// live database is read at most (the consistent copy inside the engine).
	// RV-5b: the merged copy holds the current database at most — its room
	// is asked from the volume BEFORE the copy's first byte, inside the
	// guarded scope so a refusal cleans the kept analysis copy like every
	// staging failure. RV-6 made the block REUSABLE: the retake runs it a
	// second time (see the freshness pass below), and the copy build is kept
	// SEPARATE from the swap phase — nothing is touched while a fresh result
	// builds, so its failure can keep the first merge.
	const buildFreshMergeResult = async (): Promise<{
		planResult: Awaited<ReturnType<typeof applyMergePolicies>>;
		resultPath: string;
	}> => {
		const resultPath = join(uploadDir, `.tmp-merge-result-${randomUUID()}.db`);
		const currentDbStat = await stat(dbPath);
		await assertStagingRoom({ path: uploadDir, requiredBytes: currentDbStat.size + STAGING_SPACE_MARGIN_BYTES, statFree: input.statFree });
		// RV-9: the file-only content's facts are probed beside the flat
		// assets' — the staged tree against the live data dir (fresh per
		// build, like the asset facts, so a retake sees the current state).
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
			destinationPath: resultPath,
			conflictPolicy: input.conflictPolicy,
			secretsIncluded,
			tracesIncluded,
			portraitFacts,
			...await probeAssetFacts(mergeCopyPath, join(scopeRoot, "assets"), dataDir, input.conflictPolicy === "keep-both" && (validated.manifest === null || validated.manifest.kind === "full")),
			fileItemFacts: fileItemScan.facts,
			fileItemCurrentIds: fileItemScan.currentIds,
		});
		return { planResult, resultPath };
	};

	// Steps 3–4 as their own phase (RV-6): the retake builds a FRESH result
	// first — nothing touched while it works, so its failure can keep the
	// first merge — and only then swaps the extraction's staged DB and
	// re-derives the media ops. A failure THERE has already consumed the
	// first result (the staged DB was removed before the rename), so it
	// propagates and refuses the staging: no marker is written over a
	// staged set that is not whole (the user retries; the extraction is
	// swept).
	const swapAndDerive = async (
		planResult: Awaited<ReturnType<typeof applyMergePolicies>>,
		resultPath: string,
	): Promise<{ readonly mediaOps: readonly PendingMergeMediaOp[]; readonly fileOps: readonly PendingMergeFileOp[]; readonly portraitExtras?: readonly string[] }> => {
		// 3. The merged database becomes the staged DB item. OF-13: its own
		// reported step.
		reportStagingStep(RESTORE_PROGRESS_STEPS.mergedFile);
		const stagedDbPath = join(scopeRoot, SNAPSHOT_ARCHIVE_NAME);
		await rm(stagedDbPath, { force: true });
		await renameWithRetry(resultPath, stagedDbPath);
		// 4. The media ops — derived against the STAGED tree, never the live
		// one; the hook applies them as pure renames (see the header). The
		// file ops ride beside them since RV-10: the engine's file plan
		// (planResult.mediaPlan.fileItems) turns into the same kind of pure
		// rename, one op per chosen theme file / skill folder. OF-13: the
		// derivation (a walk of the staged tree's folders) is one reported
		// step with the file ops.
		reportStagingStep(RESTORE_PROGRESS_STEPS.mediaOps);
		const fileOps = await deriveFileOps(scopeRoot, planResult.mediaPlan.fileItems);
		if (portraitArchive) {
			const media = await planPortraitMedia(scopeRoot, dataDir, dbPath, planResult.mediaPlan.entities.map((entry) => ({
				backupId: entry.backupId, appliedId: entry.appliedId, folder: entry.kind === "character" ? "characters" : "personas",
			})));
			return { fileOps, portraitExtras: media.portraitExtras, mediaOps: [...media.mediaOps, ...await deriveMediaOps(input, scopeRoot, { ...planResult.mediaPlan, entities: [] })] };
		}
		return { mediaOps: await deriveMediaOps(input, scopeRoot, planResult.mediaPlan), fileOps };
	};

	let mergedPath = join(uploadDir, `.tmp-merge-result-${randomUUID()}.db`);
	try {
		// RV-6: the baseline stamp is read BEFORE the engine's copy begins.
		// The engine's `VACUUM INTO` reflects the database as of its start,
		// so a write committed during the copy would sit inside any reading
		// taken after it — a post-copy baseline would be blind to exactly
		// that write (the audit's finding). The baseline predates the copy
		// point instead.
		const stampBaseline = await (input.readLiveDbStamp ?? readLiveDbStamp)(dbPath);
		// OF-13: the incoming validation returned — the staging phase begins
		// at the merge step (the engine's copy of the current database plus
		// the merge itself is the staging's slowest part).
		beginStagingPhase(RESTORE_PROGRESS_STEPS.merge);
		const first = await buildFreshMergeResult();
		mergedPath = first.resultPath;
		const firstOps = await swapAndDerive(first.planResult, first.resultPath);

		// 5–6. The restore point (the rollback) and its retention — the SAME
		// writer and rule the replace staging uses. OF-13: the restore-point
		// step's first pass is reported here, with the packing loop's share
		// riding it (heard only while staging); a retake reports itself
		// through the ONE retake mechanics (repeated).
		beginStagingPhase(RESTORE_PROGRESS_STEPS.restorePoint);
		const firstRestorePointName = await writeRestorePoint({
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

		// 6b. The freshness pass (RV-6): the pre-copy baseline against a
		// fresh reading right before the marker. A write overtook the merge's
		// copy — the merge runs again ONCE from a fresh copy of the current
		// database, the staged DB and the media ops are replaced, and the
		// restore point is retaken through the ONE retake mechanics. Never a
		// refusal (the owner's rule). RV-11: the fact is also the accounting's
		// drift reason — a changed result is on the record, never silent.
		const stampBeforeMarker = await (input.readLiveDbStamp ?? readLiveDbStamp)(dbPath);
		const libraryChangedDuringStaging = !liveDbStampEquals(stampBaseline, stampBeforeMarker);
		let planResult = first.planResult;
		let mediaOps = firstOps.mediaOps;
		let fileOps = firstOps.fileOps;
		let portraitExtras = firstOps.portraitExtras;
		let restorePointName = firstRestorePointName;
		let removedByRetentionAll = removedByRetention;
		let libraryChangedAfterCopy = false;
		if (libraryChangedDuringStaging) {
			input.log("[backup] the live database changed while the merge was being staged — the merge runs again from a fresh copy of the current database");
			let retakenBuild: Awaited<ReturnType<typeof buildFreshMergeResult>> | null = null;
			try {
				// OF-13: the merge's SECOND pass — the retake the overtaking write
				// forced — is the repeated fact the progress display names.
				reportStagingStep(RESTORE_PROGRESS_STEPS.merge, true);
				retakenBuild = await buildFreshMergeResult();
			} catch (error) {
				// The owner's rule bounds the retake too: the first merged
				// database is a complete, verified result (of the pre-write
				// state) — the staging goes on with it and says what failed.
				// (A failure of the SWAP phase below propagates instead: it has
				// already consumed the first result, so the staging refuses
				// rather than write a marker over a staged set that is not
				// whole.)
				input.log(
					`[backup] the retaken merge could not be built — the staging goes on with the first merge result: ${error instanceof Error ? error.message : String(error)}`,
					error,
				);
			}
			if (retakenBuild !== null) {
				planResult = retakenBuild.planResult;
				mergedPath = retakenBuild.resultPath;
				const retakenOps = await swapAndDerive(retakenBuild.planResult, retakenBuild.resultPath);
				mediaOps = retakenOps.mediaOps;
				fileOps = retakenOps.fileOps;
				portraitExtras = retakenOps.portraitExtras;
			}
			// The restore point is retaken with the merge — unconditionally on
			// this path (the retake decision is already made, against this
			// staging's own readings, so the freshness WRAPPER's comparison
			// would never see the change) — through the ONE retake mechanics.
			// OF-13: the retaken packing's share rides the same repeated step.
			const retakenRestorePoint = await retakeRestorePointOnce({
				backupsDir,
				writer: {
					dataDir,
					dbPath,
					backupsDir,
					stagingRoot,
					vtVersion: input.vtVersion,
					readRunningMigrationJournal: input.readRunningMigrationJournal,
					statFree: input.statFree,
					writeArchive: input.writeArchive,
					now,
					onPackProgress: reportStagingShare,
				},
				firstRestorePointName,
				log: input.log,
			});
			restorePointName = retakenRestorePoint.restorePointName;
			removedByRetentionAll = [...removedByRetention, ...retakenRestorePoint.removedByRetention];
			// The fact's last reading, against the moment the copy the marker
			// CARRIES was taken at: the pre-retake reading when the retakes
			// succeeded, the pre-copy baseline when the restore point's retake
			// failed and the first copies ride (the earliest reading — a fact
			// over-reported names a write that is in fact carried;
			// under-reported would lose one without a word).
			const stampAfterRetake = await (input.readLiveDbStamp ?? readLiveDbStamp)(dbPath);
			const factBaseline = retakenRestorePoint.retaken ? stampBeforeMarker : stampBaseline;
			libraryChangedAfterCopy = !liveDbStampEquals(factBaseline, stampAfterRetake);
		}

		// 7. The marker, written LAST — with the staged list the gate
		// requires (the merged DB is the merge's ONLY staged item; the media
		// ops and the file ops carry everything else the merge chose).
		// RV-11: the merge's ONE accounting rides beside them — derived from
		// THIS build's result (the retaken one when the retake ran), with the
		// drift reasons for why it may differ from the confirmed preview.
		// One accounting, three renderings: the marker carries it to the
		// restart (the applied outcome copies it verbatim), the log line
		// below renders its numbers, and the staging answer echoes it.
		// OF-13: the marker is the preparation's last reported step — after
		// it the answer is `staged` and the process is inside its exit grace.
		reportStagingStep(RESTORE_PROGRESS_STEPS.marker);
		const previewDrift: MergePreviewDriftReason[] = [];
		if (libraryChangedDuringStaging) previewDrift.push(MERGE_PREVIEW_DRIFT_REASONS.libraryChangedDuringStaging);
		if (libraryChangedAfterCopy) previewDrift.push(MERGE_PREVIEW_DRIFT_REASONS.libraryChangedAfterCopy);
		const mergeAccounting: MergeAccounting = mergeAccountingOf(planResult, input.conflictPolicy, previewDrift);
		const nonce = crypto.randomUUID();
		const marker: PendingRestoreMarker = {
			markerVersion: 1,
			mode: "merge",
			kind: portraitArchive ? PORTRAIT_BACKUP_KIND : "full",
			conflictPolicy: input.conflictPolicy,
			mediaOps,
			...(portraitExtras === undefined ? {} : { portraitExtras }),
			fileOps,
			uploadId: input.uploadId,
			extractionDir: dataDirRelativePath(dataDir, validated.extractionDir),
			rootPrefix: validated.rootPrefix,
			restorePoint: restorePointName,
			...(libraryChangedAfterCopy ? { libraryChangedAfterCopy: true as const } : {}),
			mergeAccounting,
			nonce,
			stagedAt: createdAt.toISOString(),
			staged: [SNAPSHOT_ARCHIVE_NAME],
		};
		try {
			await writeMarker(dataDir, backupsDir, marker);
		} catch (error) {
			// The replace staging's failed-marker-write cleanup (SU-12/A1): the
			// marker sits outside every other cleanup, so its failure removes
			// what this call created and rethrows the ORIGINAL error (a volume
			// failure leaves as RV-5b's NAMED storage refusal). The merge
			// result file was renamed away (step 3); the kept analysis copy and
			// any extraction leftovers are `.tmp-`-named in the staging tree —
			// the sweep owns them; the extraction removal mirrors replace's.
			await rm(validated.extractionDir, { recursive: true, force: true }).catch(() => {
				input.log("[backup] the failed marker write's cleanup could not remove the merge extraction");
			});
			throw storageErrorOrOriginal(error, pendingRestoreMarkerPath(dataDir));
		}

		// The log line renders the ONE accounting's numbers (RV-11) — the JSON
		// skips included, every group named, so the user's staging story and
		// the carried record can never disagree.
		input.log(
			`[backup] merge-restore staged: incoming upload ${input.uploadId}, policy ${input.conflictPolicy}, restore point ${restorePointName} (retention removed ${removedByRetentionAll.length}), ${mediaOps.length} media op(s), ${fileOps.length} file op(s); ${mergeAccountingCountsLine(mergeAccounting)}`,
		);
		return {
			restartRequired: true,
			mode: "merge",
			conflictPolicy: input.conflictPolicy,
			restorePointName,
			nonce,
			removedByRetention: removedByRetentionAll,
			mediaOpCount: mediaOps.length,
			fileOpCount: fileOps.length,
			mergeAccounting,
		};
	} finally {
		// The kept analysis copy and the merged result (if still here — it was
		// renamed into the extraction on success) are this module's leftovers;
		// every one is `.tmp-`-named inside the staging tree whose start-up
		// sweep owns them, so each removal is best-effort — through the same
		// measured Windows handle-release window the analysis module covers.
		for (const leftover of [mergeCopyPath, `${mergeCopyPath}-wal`, `${mergeCopyPath}-shm`]) {
			try {
				await renameWithRetry(leftover, leftover, () => rm(leftover, { force: true }), 500);
			} catch {
				input.log(`[backup] the merge staging could not remove its leftover copy — ${leftover}`);
			}
		}
		try {
			await renameWithRetry(mergedPath, mergedPath, () => rm(mergedPath, { force: true }), 500);
		} catch {
			input.log(`[backup] the merge staging could not remove its leftover result — ${mergedPath}`);
		}
	}
}

/**
 * The media plan → the marker's media ops, derived entirely against the
 * STAGED tree (never the live one): an op exists only when the plan's entity
 * actually arrives AND the staged tree carries its folder/file. See the
 * module header for the derivation rules and the identity rewrite.
 */
async function deriveMediaOps(
	input: StageMergeRestoreInput,
	scopeRoot: string,
	mediaPlan: Awaited<ReturnType<typeof applyMergePolicies>>["mediaPlan"],
): Promise<readonly PendingMergeMediaOp[]> {
	const ops: PendingMergeMediaOp[] = [];
	// The name set every folder op resolves against: the LIVE directories
	// plus the targets this staging already assigned.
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
			// The folder is keyed by its identity file's id. On the FIRST
			// derivation that is the backup id; on a RETAKE re-derivation
			// (RV-6) the first pass already rewrote it to the applied id — so
			// the fallback finds the same folder. The two ids never collide
			// across folders (ids are unique; an applied id exists on exactly
			// one folder after the first pass).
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
 * The file-only content plan (RV-9) → the marker's file ops (RV-10),
 * derived entirely against the STAGED tree (never the live one): a theme
 * item is its `.css` file (the plan ids are the file stems), a skill item
 * its whole top-level folder (nested structure rides along the rename). A
 * re-id'd (keep-both) item's `toName` carries the plan's fresh
 * collision-resolved id; the hook's move-aside-then-in primitive keeps any
 * name the plan could not know about (created after the staging) aside
 * whole — never overwritten blind. An op exists only when the staged tree
 * actually carries the item, exactly like the media ops' probe above.
 */
async function deriveFileOps(scopeRoot: string, fileItems: readonly MergeFilePlanEntry[]): Promise<readonly PendingMergeFileOp[]> {
	const ops: PendingMergeFileOp[] = [];
	for (const entry of fileItems) {
		const fromName = entry.kind === "theme" ? `${entry.backupId}.css` : entry.backupId;
		const toName = entry.kind === "theme" ? `${entry.appliedId}.css` : entry.appliedId;
		if (!(await exists(join(scopeRoot, ...entry.root.split("/"), fromName)))) continue; // the plan saw it, the tree lost it
		ops.push({ kind: entry.kind, root: entry.root, fromName, toName });
	}
	return ops;
}

// The identity write keeps the folder's first-media rule (SU-10/B): the file
// is written BEFORE the hook's first move of the folder, so the registry's
// first scan after the swap identifies the folder by the NEW id. (A folder
// that never reaches the swap — a refused or superseded staging — is
// `.tmp-`-named staging content the sweep removes; nothing scans it.)
