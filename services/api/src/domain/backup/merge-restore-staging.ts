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
 *      different name set — live directories and these assignments).
 *   5. the restore point — the CURRENT state, complete and verified
 *      readable, through the ONE restore-point writer
 *      (`writeRestorePoint` from restore-service.ts) — it is the rollback.
 *   6. retention — after the complete, verified write, as in replace.
 *   7. the marker, written LAST — `mode: "merge"`, the conflict choice, the
 *      media ops, and `staged: ["vibe-tavern.db"]` (the gate refuses a
 *      merge marker without a staged list; a fresh walk of the extraction
 *      would sweep the media of entities the merge never touched).
 *
 * One staging at a time, whichever stager runs: the shared single-flight
 * (`runStagingExclusive`) covers merge and replace together. Failure
 * contract: validator refusals propagate as their named `DomainError`s; a
 * merge-engine failure refuses with `merge_apply_failed`; any staging-phase
 * failure after step 2 removes the module's own leftovers (the merge result
 * file and the kept analysis copy are `.tmp-`-named inside the staging
 * tree, whose start-up sweep removes them — the explicit removals are
 * best-effort politeness, never a second error). RV-5b: every heavy copy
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
import { validateStagedBackup, type ReadRunningMigrationJournal } from "./backup-validator.js";
import { SNAPSHOT_ARCHIVE_NAME } from "./backup-service.js";
import { backupStagingRoot, stagedUploadArchivePath } from "./upload-staging.js";
import {
	RESTORE_POINT_KEEP_COUNT,
	dataDirRelativePath,
	pendingRestoreMarkerPath,
	runStagingExclusive,
	writeMarker,
	writeRestorePoint,
	type MarkerMergeConflictPolicy,
	type PendingMergeMediaOp,
	type PendingRestoreMarker,
	type ReplaceRestoreMode,
} from "./restore-service.js";
import { retainRestorePoints } from "./restore-point-retention.js";
import type { AutoBackupLog } from "./auto-backup-service.js";
import { STAGING_SPACE_MARGIN_BYTES, assertStagingRoom, storageErrorOrOriginal, type StatFreeBytes } from "./storage-errors.js";
import { unprocessable } from "../../shared/errors.js";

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

/**
 * Collision-free directory name: the candidate, suffixed `-2`, `-3`, …
 * against the taken set (case-folded — Windows paths are
 * case-insensitive, so every platform honors the stricter rule). The same
 * deterministic rule CharacterDirectoryRegistry.collisionResolve follows,
 * over this staging's name set: the live directories plus the targets the
 * earlier ops already claimed.
 */
function collisionResolve(candidate: string, taken: ReadonlySet<string>): string {
	const normalize = (name: string): string => name.toLowerCase();
	if (!taken.has(normalize(candidate))) return candidate;
	let n = 2;
	while (taken.has(normalize(`${candidate}-${n}`))) n += 1;
	return `${candidate}-${n}`;
}

/** The staged flat asset file for `assetId`, probed by its extension; null
 *  when the staged tree carries no such asset. */
async function probeStagedAsset(assetsRoot: string, assetId: string): Promise<string | null> {
	for (const ext of IMAGE_EXTENSIONS) {
		const path = join(assetsRoot, `${assetId}.${ext}`);
		if (await exists(path)) return `${assetId}.${ext}`;
	}
	return null;
}

/** Compact per-table counts for the log line — `none` when nothing skipped
 *  (the engine's skips are never silent; this keeps them visible in the one
 *  place the user's staging story is told). */
function formatSkipCounts(counts: Readonly<Record<string, number>>): string {
	const entries = Object.entries(counts).filter(([, count]) => count > 0);
	return entries.length === 0 ? "none" : entries.map(([table, count]) => `${table}=${count}`).join(", ");
}

/**
 * Probe every legacy flat-asset id the backup's pointer columns carry, and
 * classify the two sides' files: missing-live (copy the staged file),
 * identical (nothing to do), differs (the engine relocates the arriving
 * references to a fresh id). The engine consumes the facts; this keeps the
 * engine filesystem-free.
 */
async function probeAssetFacts(backupDbCopyPath: string, stagedAssetsRoot: string, dataDir: string): Promise<Record<string, AssetFileFact>> {
	const backup = new Database(backupDbCopyPath, { readonly: true });
	let ids: string[] = [];
	try {
		const rows = backup
			.query(
				"SELECT DISTINCT id FROM (SELECT avatar_asset_id AS id FROM characters WHERE avatar_asset_id IS NOT NULL UNION SELECT avatar_full_asset_id FROM characters WHERE avatar_full_asset_id IS NOT NULL UNION SELECT avatar_asset_id FROM personas WHERE avatar_asset_id IS NOT NULL UNION SELECT avatar_full_asset_id FROM personas WHERE avatar_full_asset_id IS NOT NULL)",
			)
			.all() as { id: string }[];
		ids = rows.map((row) => row.id);
	} finally {
		backup.close();
	}
	const facts: Record<string, AssetFileFact> = {};
	for (const id of ids) {
		const stagedFile = await probeStagedAsset(stagedAssetsRoot, id);
		if (stagedFile === null) continue; // the backup carries the pointer but no file — nothing to place
		const stagedBytes = await readFile(join(stagedAssetsRoot, stagedFile));
		let liveBytes: Buffer | null = null;
		for (const ext of IMAGE_EXTENSIONS) {
			const livePath = join(dataDir, "assets", `${id}.${ext}`);
			if (await exists(livePath)) {
				liveBytes = await readFile(livePath);
				break;
			}
		}
		facts[id] = liveBytes === null ? "missing-live" : liveBytes.equals(stagedBytes) ? "identical" : "differs";
	}
	return facts;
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
	return runStagingExclusive(() => stageChecked(input));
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
	const secretsIncluded = validated.preview.secretsIncluded;

	// 2. The merge — into a copy of the CURRENT database; the live database
	// is read at most (the consistent copy inside the engine). RV-5b: the
	// merged copy holds the current database at most — its room is asked
	// from the volume BEFORE the copy's first byte, inside the guarded scope
	// so a refusal cleans the kept analysis copy like every staging failure.
	const mergedPath = join(uploadDir, `.tmp-merge-result-${randomUUID()}.db`);
	try {
		const currentDbStat = await stat(dbPath);
		await assertStagingRoom({ path: uploadDir, requiredBytes: currentDbStat.size + STAGING_SPACE_MARGIN_BYTES, statFree: input.statFree });
		const planResult = await applyMergePolicies({
			currentDbPath: dbPath,
			backupDbCopyPath: mergeCopyPath,
			destinationPath: mergedPath,
			conflictPolicy: input.conflictPolicy,
			secretsIncluded,
			assetFileFacts: await probeAssetFacts(mergeCopyPath, join(scopeRoot, "assets"), dataDir),
		});

		// 3. The merged database becomes the staged DB item.
		const stagedDbPath = join(scopeRoot, SNAPSHOT_ARCHIVE_NAME);
		await rm(stagedDbPath, { force: true });
		await renameWithRetry(mergedPath, stagedDbPath);

		// 4. The media ops — derived against the STAGED tree, never the live
		// one; the hook applies them as pure renames (see the header).
		const mediaOps = await deriveMediaOps(input, scopeRoot, planResult.mediaPlan);

		// 5–6. The restore point (the rollback) and its retention — the SAME
		// writer and rule the replace staging uses.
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
		});
		const removedByRetention = await retainRestorePoints(backupsDir, RESTORE_POINT_KEEP_COUNT, input.log);

		// 7. The marker, written LAST — with the staged list the gate
		// requires (the merged DB is the merge's ONLY staged item).
		const nonce = crypto.randomUUID();
		const marker: PendingRestoreMarker = {
			markerVersion: 1,
			mode: "merge",
			kind: "full",
			conflictPolicy: input.conflictPolicy,
			mediaOps,
			uploadId: input.uploadId,
			extractionDir: dataDirRelativePath(dataDir, validated.extractionDir),
			rootPrefix: validated.rootPrefix,
			restorePoint: restorePointName,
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

		input.log(
			`[backup] merge-restore staged: incoming upload ${input.uploadId}, policy ${input.conflictPolicy}, restore point ${restorePointName} (retention removed ${removedByRetention.length}), ${mediaOps.length} media op(s); inserted ${planResult.applied.inserted}, overwritten ${planResult.applied.overwritten}, kept both ${planResult.applied.keptBoth}, skipped entities (${formatSkipCounts(planResult.skippedEntities)}), skipped rows (${formatSkipCounts(planResult.skippedRows)})`,
		);
		return {
			restartRequired: true,
			mode: "merge",
			conflictPolicy: input.conflictPolicy,
			restorePointName,
			nonce,
			removedByRetention,
			mediaOpCount: mediaOps.length,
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
			const stagedDir = stagedCharacterDirs.get(entry.backupId);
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
		const stagedFile = await probeStagedAsset(assetsRoot, asset.fromAssetId);
		if (stagedFile === null) continue; // the plan saw the pointer but the tree carries no file
		const ext = stagedFile.slice(stagedFile.lastIndexOf(".") + 1);
		ops.push({ kind: "asset-file", folder: "assets", fromName: stagedFile, toName: `${asset.toAssetId}.${ext}` });
	}

	return ops;
}

// The identity write keeps the folder's first-media rule (SU-10/B): the file
// is written BEFORE the hook's first move of the folder, so the registry's
// first scan after the swap identifies the folder by the NEW id. (A folder
// that never reaches the swap — a refused or superseded staging — is
// `.tmp-`-named staging content the sweep removes; nothing scans it.)
