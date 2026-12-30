/**
 * The portable package composition's data movement (DS-10 of the
 * data-directory switch plan, part 2) — the LIBRARY HALF: the source's
 * settled data directory staged into the SAME staging tree part 1
 * (portable-package.ts) holds the program in, together with the package's
 * own selection record — the plan's "Stage the program, a relative
 * portable selection and initialized `data/` together". The publication
 * (the combined verification and the rename) is the frame's completion;
 * this movement's answer holds the claim for it.
 *
 * THE SELECTION is the package's own, never the source's: the plan's
 * "relative" portable location — the `data/` directory the ZIP channel
 * resolves against the executable (location-policy.ts's channel default),
 * the copy's own internal location, never an external library. It is
 * written through the ONE store transition a confirming operation uses
 * (`confirmInitialSelection`, selection-store.ts's own contract names the
 * family: the first-use transaction, DS-7's verified copy, DS-8's apply)
 * at the ZIP channel's settings filename inside the staging
 * (ZIP_SETTINGS_FILENAME), completed with the COPIED library's identity —
 * so the carried library opens immediately on a new PC, whatever that
 * PC's own AppData holds (the plan's line: first-use rule 1's
 * carried-library case). The store persists the choice at its
 * composition-time ABSOLUTE spelling — the only form the landed store
 * writes and the boot opens (DS-2's contract, location-policy.ts's
 * header: "DS-2 persists the choice as an absolute path"); a package
 * MOVED after composition answers the named missing-location state, never
 * an empty library and never a borrowed one. The SOURCE's own record is
 * never read, never written here — no pending choice is staged anywhere
 * (the plan's line: the source stays on its current library, also when it
 * already uses an external path); the composition's inputs name the
 * booted root, and its writes never leave the operation directory.
 *
 * THE SNAPSHOT is the consistent instant, not a drained moment (part 1's
 * header: the source KEEPS SERVING; the portable family never drains the
 * source's writers and never holds the write-refusing middleware): a
 * self-contained `VACUUM INTO` snapshot of the live database folds the
 * WAL frames and lands at the channel-default position of the NEW library
 * (`<staging>/data/vibe-tavern.db` — an environment override is
 * per-machine state, never library content), the staged snapshot passes
 * the SAME health checks the copy operation publishes by (copy-db-check),
 * and the portable disconnect clears the OAuth helper pairings on the
 * COPY while the VT API keys ride exactly as the source held them
 * (copy-credential-policy.ts). A regular file that changes while it
 * streams, or after it streamed, REFUSES the movement — the honest
 * refusal, named for the retry (the copy family's own discipline); a file
 * created after the walk is simply not in the walk's enumeration.
 *
 * THE EXCLUSIONS are the walk's own (copy-walk.ts, mode "portable"): the
 * access material — the SIWC vault, the mobile token — never rides at any
 * depth, the package seed and the atomic-write temps never travel, and
 * the library STAMP rides as content (library-stamp.ts: the stamp is the
 * library's identity, not an install's state). The identity the selection
 * records is the LIBRARY's own — reused from the stamp that rode the copy;
 * minted and stamped INSIDE the staged tree only where the source library
 * has none, so the source is never written (a minted stamp in the source
 * would be a mutation of the installation this movement only reads).
 *
 * THE BOUNDARY is the journal's `data-staged` phase: the movement runs
 * only over THIS operation's `program-staged` journal (part 1 answered; no
 * fresh claim is made — the held claim is the composition's), clears the
 * staging's data subtree (positively identified operation-owned material —
 * the journal names this operation and its phase says the data movement
 * never answered), and records its own boundary with the walk's
 * accounting and the snapshot's digest. A re-run over the answered
 * boundary is refused — the resume is the recovery's (the publication's
 * completion), never a blind re-stage over material the journal says
 * already stands.
 *
 * The answer carries facts and stable reason codes, never a sentence the
 * user reads (the copy family's precedent; wave 4 owns every text). The
 * only throws are the loud input validations and the staging boundary's
 * named `Storage` refusals (the room ask, thrown for the caller to map).
 */

import { mkdir, rm, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { validation } from "../../shared/errors.js";
import { getRestoreHold, type RestoreHoldState } from "../backup/restore-hold.js";
import { FILESYSTEM_IS_CASE_INSENSITIVE, liveDbDataDirRelative } from "../backup/backup-service.js";
import { assertStagingRoom, storageErrorOrOriginal, STAGING_SPACE_MARGIN_BYTES, type StatFreeBytes } from "../backup/storage-errors.js";
import { vacuumIntoWithRetry } from "../update/update-db-snapshot.js";
import { COPY_IN_PROGRESS, getActiveCopyOperation } from "./copy-operation.js";
import { copyOperationPaths, readCopyJournal, recordCopyPhase, type CopyJournalRead } from "./copy-journal.js";
import { checkStagedDatabase } from "./copy-db-check.js";
import { disconnectPortableSnapshotBindings, type PortableDisconnectCounts } from "./copy-credential-policy.js";
import { digestFile, streamFileToFile, type FileDigest } from "./copy-stream.js";
import { verifyBackupArtifact, type CopyLeftBehindBackup } from "./copy-inventory.js";
import { walkCopyTree, type WalkedCopyFile } from "./copy-walk.js";
import {
	beginPortableCompositionMovement,
	endPortableCompositionMovement,
	getActivePortableComposition,
} from "./portable-package.js";
import {
	confirmInitialSelection,
	identityForLibraryToken,
	mintLibraryIdentity,
	type LibraryIdentity,
} from "../../server/data-directory/selection-store.js";
import { readLibraryIdentity, writeLibraryStamp } from "../../server/data-directory/library-stamp.js";
import { ZIP_SETTINGS_FILENAME } from "../../server/data-directory/location-policy.js";
import { getCurrentVersion } from "../../server/updater.js";

/** The library database's channel-default name at the new root — the same
 *  literal the location policy derives and the copy operation probes (a
 *  probe literal, not a second path derivation). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

// ─── The input and the result ────────────────────────────────────────────────

export interface PortableDataInput {
	/** This process's active library root — the booted root, absolute: the
	 *  movement's source, read-only (never re-derived from disk; the source
	 *  keeps serving on it through the whole composition). */
	readonly sourceDataDir: string;
	/** The install's RESOLVED live database, absolute, wherever the
	 *  `VIBE_TAVERN_DB_PATH` seam put it. */
	readonly liveDbPath: string;
	/** The package directory the program movement staged into — the same
	 *  target the journal names. */
	readonly target: string;
	/** The composition's UUID — part 1 minted it; the journal names it. */
	readonly operationId: string;
	/** An update in flight (the orchestrator's status, read the same way the
	 *  program movement reads it). Absent = none. */
	readonly updateInFlight?: () => boolean;
	/** RV-5b's free-space probe seam — the room ask's ONE probe. */
	readonly statFree?: StatFreeBytes;
	/** The stream seam — a test forces a disagreement at a NAMED file
	 *  without touching the disk; production streams for real
	 *  (copy-stream.ts). */
	readonly streamFile?: typeof streamFileToFile;
	/** Fires after each file's stream — the movement's own progress
	 *  boundary; the tests drive staged corruption and mid-stream source
	 *  changes from here, deterministically. */
	readonly onDataFileStaged?: (relativePath: string, stagedPath: string) => void | Promise<void>;
	readonly log?: (line: string) => void;
}

/** Why the data movement refused — facts and stable reason codes, never a
 *  sentence (the copy family's precedent; wave 4 owns every text). */
export type PortableDataRefusalReason =
	| typeof COPY_IN_PROGRESS
	| "restore_hold_active"
	| "update_in_progress"
	| "target_reserved"
	| "program_not_staged"
	| "newer_stamp_unreadable"
	| "unmappable_path"
	| "db_check_failed"
	| "source_changed_during_copy"
	| "staged_content_mismatch";

export interface PortableDataRefused {
	readonly status: "refused";
	readonly reason: PortableDataRefusalReason;
	/** Developer-facing fact line, never interface copy. */
	readonly detail: string;
	/** `restore_hold_active` — the hold's state. */
	readonly holdState?: RestoreHoldState;
	/** `target_reserved` — the holder's facts. */
	readonly holderOperationId?: string;
	readonly holderClaimedAt?: string;
	readonly holderPid?: number;
	/** The file-level refusals' offender, data-dir-relative. */
	readonly path?: string;
}

export interface PortableDataStaged {
	readonly status: "staged";
	/** The package directory as the journal names it (resolve of the input). */
	readonly target: string;
	/** The staged library half — `<staging>/data`, the package's own data
	 *  directory the selection record names. */
	readonly dataDir: string;
	/** The package's staged selection record — the ZIP channel's settings
	 *  file inside the staging. */
	readonly selectionPath: string;
	/** The copied library's identity — reused from the stamp that rode the
	 *  copy, or the movement's mint (stamped INSIDE the staged tree). */
	readonly identity: LibraryIdentity;
	readonly filesCopied: number;
	readonly bytesCopied: number;
	/** The backups this movement left OUT of the staged library — the
	 *  inventory's three verification families (copy-inventory.ts, the
	 *  owner's 2026-12-27 answer), measured at THIS staging, not the
	 *  preview's rows; the file and byte counts are net of them. The
	 *  completed result carries these. */
	readonly leftBehindBackups: readonly CopyLeftBehindBackup[];
	/** Links, non-regular entries and mid-walk vanishings — recorded,
	 *  never silently omitted. */
	readonly skipped: readonly { readonly path: string; readonly reason: string }[];
	/** The portable disconnect's counts — the package is the portable
	 *  clone: the pairings never ride it. */
	readonly disconnectedPairings: PortableDisconnectCounts;
}

export type PortableDataResult = PortableDataStaged | PortableDataRefused;

// ─── The movement ───────────────────────────────────────────────────────────

function assertAbsolute(field: string, value: string): void {
	if (value.length === 0 || !isAbsolute(value)) {
		throw validation(`the portable composition's ${field} must be an absolute path`, {
			reason: "path_not_absolute",
			field,
			value,
		});
	}
}

function refused(
	reason: PortableDataRefusalReason,
	detail: string,
	facts: Omit<PortableDataRefused, "status" | "reason" | "detail"> = {},
): PortableDataRefused {
	return { status: "refused", reason, detail, ...facts };
}

/** One stream-time reference — the digest of the bytes as they moved, the
 *  walked file, and the file's staged path. */
interface StreamedFile {
	readonly file: WalkedCopyFile;
	readonly stagedPath: string;
	readonly digest: FileDigest;
}

/** The movement's entry guard: the journal must stand at THIS operation's
 *  `program-staged` boundary — the program movement answered, its claim
 *  still held for the continuation. Anything else is named, never guessed:
 *  a foreign journal is another operation's target; every other state
 *  (missing, unidentifiable, an earlier or later phase) is the recovery's
 *  (the publication's completion), never a blind stage over it. */
function requireProgramStaged(read: CopyJournalRead, operationId: string): PortableDataRefused | null {
	if (read.status === "missing") {
		return refused("program_not_staged", "the target's journal does not stand — the composition's program movement has not answered for this target");
	}
	if (read.status === "rejected") {
		return refused("program_not_staged", `a journal exists beside the target but cannot be identified (${read.reason}: ${read.detail}) — the movement never stages over it`);
	}
	if (read.journal.operationId !== operationId) {
		return refused("target_reserved", `the target is reserved by operation ${read.journal.operationId} (claimed ${read.journal.claimedAt}, pid ${read.journal.pid})`, {
			holderOperationId: read.journal.operationId,
			holderClaimedAt: read.journal.claimedAt,
			holderPid: read.journal.pid,
		});
	}
	if (read.journal.phase !== "program-staged") {
		return refused(
			"program_not_staged",
			`the target's journal already stands at phase ${read.journal.phase} for this operation — the resume is the recovery's, never a re-stage over material that answered`,
		);
	}
	return null;
}

/**
 * Stage the library half into the composition's staging — the source's
 * settled data directory as a self-contained snapshot plus every walked
 * file (the portable exclusions hold), and the package's own selection
 * record beside them. The claim STAYS HELD on success (the publication is
 * the frame's completion); a refusal or a throw releases nothing — the
 * journal part 1 claimed is the composition's durable state, and this
 * movement never claimed one of its own. The room ask's named `Storage`
 * refusals are THROWN for the caller to map, the staging boundary's ONE
 * discipline.
 */
export async function stagePortableData(input: PortableDataInput): Promise<PortableDataResult> {
	assertAbsolute("source data directory", input.sourceDataDir);
	assertAbsolute("live database path", input.liveDbPath);
	assertAbsolute("target", input.target);
	const sourceDataDir = resolve(input.sourceDataDir);
	const liveDbPath = resolve(input.liveDbPath);
	const target = resolve(input.target);
	const operationId = input.operationId;

	// ── 1. The admission — one synchronous block, part 1's discipline: no
	// await between the check and the set, so a second movement in the
	// same tick deterministically finds the first.
	const running = getActivePortableComposition();
	if (running !== null) {
		return refused(COPY_IN_PROGRESS, `a portable composition movement is already running in this process (operation ${running.operationId})`);
	}
	const runningCopy = getActiveCopyOperation();
	if (runningCopy !== null) {
		return refused(COPY_IN_PROGRESS, `a copy operation is already running in this process (operation ${runningCopy.operationId})`);
	}
	const hold = getRestoreHold();
	if (hold !== "idle") {
		return refused("restore_hold_active", `the backup plan's exclusive boundary is active (${hold}) — a portable composition never starts beside it`, { holdState: hold });
	}
	if (input.updateInFlight?.() === true) {
		return refused("update_in_progress", "a self-update is in flight — the executable this composition stages is the updater's swap target");
	}
	beginPortableCompositionMovement(operationId, target);
	const log = input.log ?? (() => {});

	try {
		// ── 2. The entry guard — part 1's answered boundary, no fresh claim.
		const journalRead = await readCopyJournal(target);
		const guard = requireProgramStaged(journalRead, operationId);
		if (guard !== null) return guard;
		const paths = copyOperationPaths(target);
		const stagedDataDir = join(paths.staging, "data");

		// ── 3. The clean slate — the staging's data subtree is this
		// operation's own interrupted material (the journal names this
		// operation and its phase says the data movement never answered):
		// cleared, and the movement re-runs clean. The program half above
		// it stands untouched.
		await rm(stagedDataDir, { recursive: true, force: true });

		// ── 4. The library's identity — the stamp rides the copy, so the
		// confirmation reuses the library's own token; minted and stamped
		// INSIDE the staged tree only where the source has none (the source
		// is read-only here — a minted stamp in it would be a mutation). A
		// newer build's unreadable stamp is neither reused nor stamped
		// over: the movement that would strand the copy's record is
		// refused up front.
		const identityRead = await readLibraryIdentity(sourceDataDir);
		if (identityRead.status === "newer-unreadable") {
			return refused("newer_stamp_unreadable", "the source library's stamp was written by a newer Vibe Tavern and cannot be read — never re-stamped, never copied blind");
		}
		let identity: LibraryIdentity;
		if (identityRead.status === "reusable") {
			identity = identityForLibraryToken(identityRead.libraryToken);
		} else {
			identity = mintLibraryIdentity();
		}

		// ── 5. The walk, the backups' verdicts, and the room its snapshot
		// needs on the volume — the data half's own ask (the program half
		// asked for its own bytes at its own boundary). Every walked file
		// runs the inventory's ONE backup classification
		// (copy-inventory.ts verifyBackupArtifact): a backup the inventory
		// refuses does NOT ride — the package holds neither an unverifiable
		// nor a credential-bearing backup (owner, 2026-12-27) — and the
		// movement answers its own left-behind rows HERE, at this staging,
		// not the preview's (the completed result carries these).
		const walk = await walkCopyTree({
			dataDir: sourceDataDir,
			mode: "portable",
			liveDbRelativePath: liveDbDataDirRelative(sourceDataDir, liveDbPath),
			caseInsensitive: FILESYSTEM_IS_CASE_INSENSITIVE,
		});
		const unmappable = walk.files.find((file) => file.unmappableDetail !== null);
		if (unmappable !== undefined) {
			return refused("unmappable_path", `${unmappable.relativePath}: ${unmappable.unmappableDetail}`, { path: unmappable.relativePath });
		}
		const travels = walk.files.filter((file) => file.travels);
		const leftBehindBackups: CopyLeftBehindBackup[] = [];
		const leftBehindPaths = new Set<string>();
		let leftBehindBytes = 0;
		for (const file of travels) {
			const verdict = await verifyBackupArtifact(sourceDataDir, file, FILESYSTEM_IS_CASE_INSENSITIVE);
			if (verdict === null) continue;
			leftBehindPaths.add(file.relativePath);
			leftBehindBytes += file.size ?? 0;
			leftBehindBackups.push({ path: file.relativePath, reason: verdict.reason });
		}
		const riding = travels.filter((file) => !leftBehindPaths.has(file.relativePath));
		const dbStat = await stat(liveDbPath);
		const walStat = await stat(`${liveDbPath}-wal`).catch(() => null);
		const snapshotWorkspaceBytes = dbStat.size + (walStat?.size ?? 0);
		await assertStagingRoom({
			path: paths.dir,
			requiredBytes: walk.includedBytes - leftBehindBytes + snapshotWorkspaceBytes + STAGING_SPACE_MARGIN_BYTES,
			statFree: input.statFree,
		});

		// ── 6. The snapshot and its checks — on the STAGED copy, never the
		// source; the consistent instant, not a drained moment. The
		// disconnect runs on the same snapshot: the package is the portable
		// clone, its pairings never ride.
		await mkdir(stagedDataDir, { recursive: true });
		const stagedDbPath = join(stagedDataDir, LIBRARY_DB_FILENAME);
		await vacuumIntoWithRetry(liveDbPath, stagedDbPath);
		const dbCheck = await checkStagedDatabase(stagedDbPath);
		if (dbCheck !== null) {
			return refused("db_check_failed", dbCheck.detail, { path: LIBRARY_DB_FILENAME });
		}
		const disconnectedPairings = await disconnectPortableSnapshotBindings(stagedDbPath);
		const snapshotDigest = await digestFile(stagedDbPath);

		// ── 7. The stream — bounded memory, per file, into the staged data
		// subtree; the digest compared against the walk's own size as it
		// moves (a file that changed between the walk and its stream is the
		// stale-copy family, refused with the file named).
		const streamed: StreamedFile[] = [];
		const streamOne = input.streamFile ?? streamFileToFile;
		for (const file of riding) {
			const sourcePath = join(sourceDataDir, ...file.relativePath.split("/"));
			const stagedPath = join(stagedDataDir, ...file.relativePath.split("/"));
			await mkdir(join(stagedPath, ".."), { recursive: true });
			let digest: FileDigest;
			try {
				digest = await streamOne(sourcePath, stagedPath);
			} catch (error) {
				// The real stream classifies its own volume failures
				// (copy-stream.ts's catch); the seam's injected failure and
				// anything the real path does not cover are classified
				// HERE, at the same boundary — an already-named DomainError
				// passes through untouched (the classifier's own rule).
				throw storageErrorOrOriginal(error, stagedPath);
			}
			if (file.size !== null && digest.size !== file.size) {
				return refused("source_changed_during_copy", `${file.relativePath} changed while the movement streamed it (walked ${file.size} bytes, streamed ${digest.size})`, { path: file.relativePath });
			}
			streamed.push({ file, stagedPath, digest });
			await input.onDataFileStaged?.(file.relativePath, stagedPath);
		}

		// ── 8. The verification — counts, sizes and digests, both sides.
		// The source KEEPS SERVING, so these are the movement's own
		// boundaries, not a drained moment's: a staged file that does not
		// re-read to its streamed digest never ships, and a source file
		// that changed after it streamed refuses the movement as the stale
		// copy it would be — the honest refusal, named for the retry.
		if (streamed.length !== riding.length) {
			return refused("source_changed_during_copy", `the stream copied ${streamed.length} of ${riding.length} walked files`, {
				path: riding[streamed.length]?.relativePath ?? "",
			});
		}
		for (const { file, stagedPath, digest } of streamed) {
			const stagedNow = await digestFile(stagedPath);
			if (stagedNow.size !== digest.size || stagedNow.sha256 !== digest.sha256) {
				return refused("staged_content_mismatch", `${file.relativePath} does not verify at its staged path (staged ${stagedNow.size} bytes, streamed ${digest.size})`, { path: file.relativePath });
			}
			const sourceNow = await digestFile(join(sourceDataDir, ...file.relativePath.split("/"))).catch(() => null);
			if (sourceNow === null || sourceNow.size !== digest.size || sourceNow.sha256 !== digest.sha256) {
				return refused("source_changed_during_copy", `${file.relativePath} changed in the source after the movement streamed it — the package would carry a stale copy`, { path: file.relativePath });
			}
		}

		// ── 9. The publication's stamp — INSIDE the staged tree, so the
		// library's identity lands atomically with it: the movement is the
		// copy's own write (DS-3b) — the reused or minted token and THIS
		// build's version; the stamp is library content and the source's own
		// stamp was never touched.
		await writeLibraryStamp(stagedDataDir, identity.libraryToken, getCurrentVersion());

		// ── 10. The package's own selection record — the plan's relative
		// portable location: the copy's `data/` directory, confirmed with
		// the copied library's identity through the ONE store transition a
		// confirming operation uses. The record lands INSIDE the staging
		// (the ZIP channel's settings filename) and names the PUBLISHED
		// package's own data directory at its composition-time spelling —
		// completed, so the carried library opens immediately on a new PC.
		// The source's record is not an input here and is never written.
		const selectionPath = join(paths.staging, ZIP_SETTINGS_FILENAME);
		await confirmInitialSelection(selectionPath, {
			activeLocation: join(target, "data"),
			activeIdentity: identity,
		});

		// ── 11. The boundary — the library half and its selection stand;
		// the claim stays held for the publication. The accounting is the
		// movement's OWN, net of the left-behind backups (they never
		// stage): the numbers say what the package holds, not what the
		// source showed.
		await recordCopyPhase(target, operationId, {
			phase: "data-staged",
			filesWalked: riding.length,
			walkedBytes: walk.includedBytes - leftBehindBytes,
			snapshotSha256: snapshotDigest.sha256,
		});
		log(`[portable] staged the library half (${riding.length} file(s), ${walk.includedBytes - leftBehindBytes} bytes, ${leftBehindBackups.length} backup(s) left behind) with its selection into ${stagedDataDir}`);

		return {
			status: "staged",
			target,
			dataDir: stagedDataDir,
			selectionPath,
			identity,
			filesCopied: riding.length,
			bytesCopied: walk.includedBytes - leftBehindBytes,
			leftBehindBackups,
			skipped: walk.skipped,
			disconnectedPairings,
		};
	} finally {
		// The slot is the process's, never the composition's durable state:
		// refusal and answer alike release it; the journal part 1 claimed
		// stands exactly as this movement left it.
		endPortableCompositionMovement();
	}
}
