/**
 * The copy inventory (DS-6 of the data-directory switch plan) — the ONE
 * accounting of everything a data-directory copy touches, before anything
 * is published: every file of the source tree in its category (the ONE
 * walk and its classification live in copy-walk.ts, extracted at DS-7 for
 * the copy operation to consume — the vocabulary and the tree rules moved
 * there, and this module keeps the accounting, the refusals and the
 * capacity), the live database's snapshot plan with its secret facts, the
 * bytes the destination must hold, and the refusals the plan names —
 * unmappable paths, insufficient capacity, unsupported individual file
 * sizes, and the unknown-archive refusal — decided BEFORE publication
 * (DS-7's copy operation consumes this answer; wave 4 shows its facts).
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
 *     access material inside a moved-aside prior install is classified by
 *     NOTHING today — the walk's classification is what holds at any
 *     depth.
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
 * Capacity follows the staging boundary's ONE discipline
 * (storage-errors.ts): needed bytes are the included files plus the
 * snapshot workspace plus the optional program payload (DS-9/DS-10's
 * fact) plus the ONE small margin; a probe that cannot answer never
 * refuses — the need is unknown, never proven absent, and a write that
 * then fails is classified at DS-7's own boundary.
 *
 * The collecting answer (owner, 2026-12-27): with `collectBackupProblems`
 * the three backup-verification families do NOT refuse — they ride the ok
 * row as `leftBehindBackups` (the portable copy proceeds without them,
 * the preview says which stay behind and why) and the file and byte
 * totals are net of them. The default stays DS-6's refusing contract.
 */

import { stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { DomainError, validation } from "../../shared/errors.js";
import { FILESYSTEM_IS_CASE_INSENSITIVE, liveDbDataDirRelative } from "../backup/backup-service.js";
import { STAGING_SPACE_MARGIN_BYTES, statFreeBytes, type StatFreeBytes } from "../backup/storage-errors.js";
import { parseManifest } from "../backup/backup-manifest-parse.js";
import { isMergeAsideDirName, isReplacedDirName } from "../backup/restore-point-retention.js";
import { listZipEntryNames, readArchiveManifestJson } from "../../server/archive-extract.js";
import { isPreUpdateSnapshotName } from "../update/update-db-snapshot.js";
import {
	isAccessMaterialSegment,
	walkCopyTree,
	type CopyCategoryTotals,
	type CopyFileCategory,
	type CopyMode,
	type CopyWalkInput,
	type WalkedCopyFile,
} from "./copy-walk.js";

// The copy vocabulary (CopyMode, CopyFileCategory, copyCategoryTravels,
// classifyCopyPath, isUnmappableWindowsPath) and the ONE tree walk live in
// copy-walk.ts since DS-7 — this module imports them from there, and every
// consumer (the inventory, the copy operation, the tests) reads that same
// one module: no second import path for the same names.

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

/** Why a backup does not ride the copy — the inventory's three verification
 *  families under the collecting answer (owner, 2026-12-27: the portable
 *  copy proceeds WITHOUT the backups it cannot vouch for, and the preview
 *  names which stay behind and why; a refused backup never fails the
 *  preview). The same spellings the refusal vocabulary's contract rows
 *  carry (data-directory-schema.ts DataDirectoryLeftBehindBackup). */
export type CopyLeftBehindBackupReason =
	| "unrecognized_backup_file"
	| "unverifiable_backup_archive"
	| "backup_archive_access_material";

/** One left-behind backup of the collecting answer — the file's walk path
 *  and its family. Empty when the copy carries every backup. */
export interface CopyLeftBehindBackup {
	readonly path: string;
	readonly reason: CopyLeftBehindBackupReason;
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
	 *  snapshot workspace and the margin are added; NET of the left-behind
	 *  backups when the answer collects. */
	readonly includedFiles: number;
	readonly includedBytes: number;
	/** Every category accounted, files and bytes, riding or not. */
	readonly categories: Readonly<Record<CopyFileCategory, CopyCategoryTotals>>;
	readonly database: CopyDatabasePlan;
	/** DS-9/DS-10's program payload fact, when the caller supplies one. */
	readonly programPayloadBytes: number;
	/** The backups the copy carries out WITHOUT, when the caller asked for
	 *  the collecting answer (`collectBackupProblems`): the three
	 *  verification families as left-behind rows, the byte and file totals
	 *  already net of them. Always empty on the refusing path (the refusal
	 *  carries the offenders instead) and for a same-PC copy (a move
	 *  carries every backup). */
	readonly leftBehindBackups: readonly CopyLeftBehindBackup[];
	/** includedBytes + the snapshot workspace + the program payload + the
	 *  staging margin (storage-errors.ts's ONE small margin) — the included
	 *  bytes NET of the left-behind backups when the answer collects. */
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
	/** The collecting answer (owner, 2026-12-27): the three backup
	 *  verification families do NOT refuse — they land in the ok row's
	 *  `leftBehindBackups` and leave the byte and file totals, because a
	 *  portable copy proceeds without them and the preview must say which
	 *  stay behind and why. Default false: the families refuse as always
	 *  (the plan's "refuse the clone with a precise explanation"), DS-6's
	 *  contract unchanged. */
	readonly collectBackupProblems?: boolean;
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

/** An archive entry path against the portable access exclusions — the
 *  walk's ONE segment rule (copy-walk.ts `isAccessMaterialSegment`), each
 *  segment, folded always: the guarantee is about the Windows destination
 *  the archive would extract onto, and a case-variant vault name is exactly
 *  the spelling a crafted archive would try. Over-refusing a hostile
 *  spelling is the safe side. */
function isAccessMaterialEntryPath(entryPath: string): boolean {
	return entryPath.split("/").some((segment) => isAccessMaterialSegment(segment));
}

/** Why a backup file does not ride a portable copy — the inventory's
 *  family and its own offender row: what `buildCopyInventory` refuses or
 *  collects, and what the composition's data movement answers as a
 *  left-behind row. */
export interface CopyBackupArtifactVerdict {
	readonly reason: CopyLeftBehindBackupReason;
	readonly offender: CopyRefusalOffender;
}

/** One portable verification of a file in the app's backups territory:
 *  only an artifact this build can vouch for rides. A `.vtbackup` must
 *  be a manifest archive of this build's format whose manifest lists no
 *  access material and whose zip directory owns every entry it carries;
 *  an updater pre-update snapshot is the updater's own named recovery
 *  point; anything else names itself in the refusal. A legacy or
 *  foreign zip cannot be vouched for without extracting it — and one
 *  made before the backup button may carry a raw vault — so the plan's
 *  line answers for it: refuse the clone, never drop silently, never
 *  ship the bytes. The app's-backups-territory gate is INSIDE (the ONE
 *  gate — the data root's own backups folder and the backups folders of
 *  recognized prior-install trees; a user folder merely NAMED backups
 *  deeper in the content is never verified): null there, and null for
 *  every file this build can vouch for. The inventory
 *  (`buildCopyInventory`) refuses or collects the verdict; the portable
 *  composition's data movement (`stagePortableData`) leaves the file out
 *  and answers its left-behind row — the ONE classification, never a
 *  second one (owner, 2026-12-27). */
export async function verifyBackupArtifact(dataDir: string, file: WalkedCopyFile, caseInsensitive: boolean): Promise<CopyBackupArtifactVerdict | null> {
	const childSegments = file.relativePath.split("/");
	if (!insideRecognizedBackupsFolder(childSegments.slice(0, -1), caseInsensitive)) return null;
	const name = childSegments[childSegments.length - 1];
	if (isPreUpdateSnapshotName(name)) return null;
	if (!name.toLowerCase().endsWith(".vtbackup")) {
		return {
			reason: "unrecognized_backup_file",
			offender: {
				path: file.relativePath,
				detail: "the file is not a Vibe Tavern backup archive or update snapshot",
			},
		};
	}
	const archivePath = join(dataDir, ...childSegments);
	const entryNames = await listZipEntryNames(archivePath);
	if (entryNames === null) {
		return {
			reason: "unverifiable_backup_archive",
			offender: {
				path: file.relativePath,
				code: "unreadable_archive",
				detail: "the archive's zip directory cannot be read",
			},
		};
	}
	const manifestRaw = await readArchiveManifestJson(archivePath);
	if (manifestRaw === null) {
		return {
			reason: "unverifiable_backup_archive",
			offender: {
				path: file.relativePath,
				code: "no_manifest",
				detail: "the archive carries no readable backup manifest (a legacy or foreign zip)",
			},
		};
	}
	let manifest: ReturnType<typeof parseManifest>;
	try {
		manifest = parseManifest(manifestRaw);
	} catch (error) {
		// parseManifest's own refusal reasons are the codes to carry
		// (invalid_manifest, newer_format_version — the validator's
		// vocabulary, one situation, one code).
		const reason = error instanceof DomainError && typeof error.details?.reason === "string" ? error.details.reason : "invalid_manifest";
		return {
			reason: "unverifiable_backup_archive",
			offender: {
				path: file.relativePath,
				code: reason,
				detail: error instanceof Error ? error.message : String(error),
			},
		};
	}
	const carried = manifest.entries.find((entry) => isAccessMaterialEntryPath(entry.path));
	if (carried !== undefined) {
		return {
			reason: "backup_archive_access_material",
			offender: {
				path: file.relativePath,
				detail: `the archive's manifest lists ${carried.path} — access material no Vibe Tavern backup carries`,
			},
		};
	}
	const listed = new Set(manifest.entries.map((entry) => entry.path));
	const unlisted = entryNames.find(
		(entryName) => entryName !== "manifest.json" && !entryName.endsWith("/") && !entryName.endsWith("\\") && !listed.has(entryName),
	);
	if (unlisted !== undefined) {
		return {
			reason: "unverifiable_backup_archive",
			offender: {
				path: file.relativePath,
				code: "unlisted_archive_entry",
				detail: `the archive carries an entry its manifest does not own (${unlisted})`,
			},
		};
	}
	return null;
}

// ─── The accounting ───────────────────────────────────────────────────────────

interface WalkState {
	readonly unmappable: CopyRefusalOffender[];
	readonly oversized: (CopyRefusalOffender & { bytes: number })[];
	readonly unrecognized: CopyRefusalOffender[];
	readonly unverifiable: CopyRefusalOffender[];
	readonly accessMaterial: CopyRefusalOffender[];
}

function emptyWalkState(): WalkState {
	return { unmappable: [], oversized: [], unrecognized: [], unverifiable: [], accessMaterial: [] };
}

/**
 * The inventory — the plan's DS-6 answer. Walks the source once through the
 * ONE walk (copy-walk.ts), accounts for every file in its category,
 * verifies the portable clone's included backups, and decides the plan's
 * refusals before publication. The only throws are the loud input
 * validations, a missing live database (a caller error — the copy runs on
 * a live install), and a source directory the process cannot read (an
 * unaccounted subtree must never become an under-counted copy); every
 * plan-level decision is a typed value.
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

	const walkInput: CopyWalkInput = {
		dataDir,
		mode: input.mode,
		liveDbRelativePath: liveDbRelative,
		caseInsensitive,
	};
	const walk = await walkCopyTree(walkInput);
	const state = emptyWalkState();
	// The collecting answer's left-behind rows (owner, 2026-12-27): the
	// three backup families land here instead of refusing, and their bytes
	// leave the riding totals — the copy proceeds without them.
	const backupProblems: CopyLeftBehindBackup[] = [];
	let leftBehindBytes = 0;
	let leftBehindFiles = 0;
	const recordBackupProblem = (
		family: CopyLeftBehindBackupReason,
		file: WalkedCopyFile,
		offender: CopyRefusalOffender,
	): void => {
		if (input.collectBackupProblems === true) {
			backupProblems.push({ path: file.relativePath, reason: family });
			leftBehindBytes += file.size ?? 0;
			leftBehindFiles += 1;
			return;
		}
		if (family === "unrecognized_backup_file") state.unrecognized.push(offender);
		else if (family === "backup_archive_access_material") state.accessMaterial.push(offender);
		else state.unverifiable.push(offender);
	};

	// The per-file decisions, in the walk's own sorted order: the
	// destination-name rule's offenders, the per-file size limit, and the
	// portable verification of what sits in the app's backups territory
	// (the ONE classification above — the gate rides inside it).
	for (const file of walk.files) {
		if (!file.travels) continue;
		if (file.unmappableDetail !== null) {
			state.unmappable.push({ path: file.relativePath, detail: file.unmappableDetail });
			continue;
		}
		if (file.size === null) continue; // unreachable for a travels file — the walk sizes every non-unmappable one
		if (input.destinationMaxFileBytes !== undefined && file.size > input.destinationMaxFileBytes) {
			state.oversized.push({
				path: file.relativePath,
				detail: `the file is ${file.size} bytes; the destination filesystem holds at most ${input.destinationMaxFileBytes} in one file`,
				bytes: file.size,
			});
			continue;
		}
		if (input.mode === "portable") {
			const verdict = await verifyBackupArtifact(dataDir, file, caseInsensitive);
			if (verdict !== null) recordBackupProblem(verdict.reason, file, verdict.offender);
		}
	}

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

	// Capacity: needed bytes are the riding totals (the walk's own, net of
	// the left-behind backups when the answer collects) plus the snapshot
	// workspace, the optional program payload and the ONE small margin. The
	// probe follows the staging boundary's discipline: it never refuses
	// blind — the need is unknown, never proven absent. A destination that
	// does not exist yet (the usual move/connect/portable case) answers
	// through the probe's own ancestor walk (storage-errors.ts, DS-17): the
	// nearest existing folder's volume — the one the copy will create on.
	const ridingBytes = walk.includedBytes - leftBehindBytes;
	const ridingFiles = walk.includedFiles - leftBehindFiles;
	const snapshotWorkspaceBytes = dbBytes + walBytes;
	const neededBytes = ridingBytes + snapshotWorkspaceBytes + programPayloadBytes + STAGING_SPACE_MARGIN_BYTES;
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
		includedFiles: ridingFiles,
		includedBytes: ridingBytes,
		categories: walk.categories,
		database: {
			dbBytes,
			walBytes,
			snapshotWorkspaceBytes,
			apiKeys: "carried",
			oauthPairings: input.mode === "portable" ? "disconnected" : "carried",
		},
		programPayloadBytes,
		leftBehindBackups: backupProblems,
		neededBytes,
		freeBytes,
		skipped: walk.skipped,
	};
}
