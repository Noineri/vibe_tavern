/**
 * The copy operation coordinator (DS-7 of the data-directory switch plan) —
 * the ONE operation that moves a settled library into a target and
 * publishes it only when the target is verified: the plan's whole unit in
 * one composition, "Only a verified target can be published".
 *
 * THE COORDINATION (the plan's first line, built here because "no lock or
 * single-writer guard exists anywhere" — the plan's own finding): the
 * operation refuses to start beside the backup plan's exclusive boundary
 * (the restore hold — a staging, a live merge, or a staged restore about
 * to replace the data dir wholesale never races a copy), beside a running
 * self-update (the reader the wiring hands over), beside ITSELF (the
 * process's one copy at a time), and beside a portable composition
 * movement (the reverse direction of DS-10's frame — the composition's
 * own movements refuse beside a running copy through this module's
 * `getActiveCopyOperation`; the guard's leaf,
 * portable-composition-guard.ts, is the one slot both directions read, so
 * no module cycle closes); it drains the existing writers (the
 * server's busy answer, the same registries the live merge waits on) and
 * then HOLDS the consistent view until publication — from the moment the
 * copy is active, the restore-hold middleware refuses every data-changing
 * request, the restore staging gate refuses at `runUnderRestoreHold`, and
 * the update trigger refuses new updates. Migrations and one-time data
 * conversions run at boot only, before any request-handling app exists,
 * so a serving process has no migration path for a copy to collide with
 * — the structural answer the busy answer's own survey gives.
 *
 * THE RESERVATION (copy-journal.ts, claimed here): the target's
 * operation directory is claimed before anything is staged, and a second
 * operation — this process's or another installation's — finds the
 * journal and is refused with the holder's facts; it is what refuses a
 * second installation pointed at the same library. A journal that
 * already says `published` for THIS operation is a completed copy the
 * restart recovery (DS-8) owns — this operation never re-publishes over
 * it as if it were fresh. Under the reservation the source and
 * destination identities and the free space are rechecked: the
 * destination against DS-5's preview baseline (`sameTargetPreview` — a
 * target that changed after the preview never receives the copy), the
 * source's database stamp against the drained moment's (a write that
 * lands after the drain is a late write, and the publication is refused
 * — never a stale copy published as verified), and the volume's room
 * through the staging boundary's ONE ask.
 *
 * THE COPY: a self-contained `VACUUM INTO` snapshot of the live database
 * (update-db-snapshot.ts — WAL frames folded, no live sidecars as
 * ordinary files), the DB's integrity and relationship checks on the
 * STAGED snapshot (integrity_check, foreign_key_check, the VT migration
 * journal — the copy's own file in the operation's staging, so opening
 * it touches nothing of the source's), the portable mode's OAuth
 * disconnect on the same snapshot (copy-credential-policy.ts — DS-6's
 * mechanism, applied here), and every regular file streamed with bounded
 * memory into the private staging directory on the destination volume
 * (copy-stream.ts). The snapshot lands at the channel-default database
 * position of the NEW library — an environment override is per-machine
 * state, never library content.
 *
 * THE TARGET, AT THE CLAIM: a target that came to hold entries between
 * the preview and the operation is refused before the staging begins
 * (DS-7b) — the publication's own occupied guard, run early through the
 * ONE read (target-occupancy.ts), the publication keeping its check as
 * the last guard for the window between the claim and the rename.
 *
 * THE PUBLICATION: only after counts, sizes and digests answer — the
 * staged file re-read against the bytes as streamed (a torn write or a
 * flipped byte refuses), the source re-read against the same reference
 * (a late write refuses) — the staged tree is renamed into the target,
 * same-volume by construction, never over foreign contents: an occupied
 * target is a typed refusal, an empty one is cleared first, and the
 * rename's own EEXIST/ENOTEMPTY (the race's answer) is the same typed
 * refusal. The ORIGINAL is never renamed at all, across drives or
 * otherwise — the source keeps serving until the restart.
 *
 * THE TAIL: the published library's identity is read from ITS OWN stamp
 * (the corrections' line: the stamp rides the copy, and the confirmed
 * identity the apply records is the copied library's, never a live
 * re-read — where the source had none, the copy mints and stamps its own
 * BEFORE the publication rename, so the identity lands atomically with
 * the library). A same-PC copy first anchors the record's active location
 * to the booted root (DS-8's `anchorRecordToBootedRoot`, the owner's
 * agreement of 2026-12-25: a switch may be staged while an environment
 * override holds the boot on the override's root only if the record names
 * that root, so removing the variable later never changes the library by
 * surprise), then stages its pending choice through the ONE transition
 * (selection-store.ts `stagePendingChoice`, scoped by this operation's
 * ID): the switch itself belongs to the next boot's apply (DS-8), never
 * to this process — "switch only on restart". A store refusal (a record
 * rejected, or an in-flight one the first-use transaction owns) is a FACT
 * the result carries: the copy stands published, the staging refused
 * with its reason. The journal's terminal phase records both, and the
 * operation directory — positively identified by the journal that names
 * this operation — is released whole: cancellation cleans exactly the
 * same material, only before publication.
 */

import { mkdir, rmdir, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { conflict, DomainError, validation } from "../../shared/errors.js";
import { renameWithRetry } from "@vibe-tavern/db";
import { getRestoreHold, type RestoreHoldState } from "../backup/restore-hold.js";
import { FILESYSTEM_IS_CASE_INSENSITIVE, liveDbDataDirRelative } from "../backup/backup-service.js";
import { assertStagingRoom, storageErrorOrOriginal, STAGING_SPACE_MARGIN_BYTES, type StatFreeBytes } from "../backup/storage-errors.js";
import { readLiveDbStamp, liveDbStampEquals } from "../backup/live-db-stamp.js";
import { vacuumIntoWithRetry } from "../update/update-db-snapshot.js";
import { checkStagedDatabase } from "./copy-db-check.js";
import { disconnectPortableSnapshotBindings, type PortableDisconnectCounts } from "./copy-credential-policy.js";
import { digestFile, streamFileToFile, type FileDigest } from "./copy-stream.js";
import { walkCopyTree, type CopyMode, type WalkedCopyFile } from "./copy-walk.js";
import {
	claimCopyOperation,
	copyOperationPaths,
	isPublishedCopyPhase,
	readCopyJournal,
	recordCopyPhase,
	releaseCopyOperation,
	type CopyClaim,
} from "./copy-journal.js";
import { getActivePortableComposition } from "./portable-composition-guard.js";
import { inspectTarget, resolveRealTarget, sameTargetPreview, type InspectedTargetFacts, type TargetInspection, type TargetInspectionInput } from "./target-inspection.js";
import { sameLocation } from "./target-safety.js";
import { publicationRenameOccupiedDetail, readTargetOccupancy, targetOccupiedDetail, TARGET_NOT_DIRECTORY_DETAIL } from "./target-occupancy.js";
import {
	identityForLibraryToken,
	mintLibraryIdentity,
	stagePendingChoice,
	type LibraryIdentity,
} from "../../server/data-directory/selection-store.js";
import { readLibraryIdentity, writeLibraryStamp } from "../../server/data-directory/library-stamp.js";
import { anchorRecordToBootedRoot } from "../../server/data-directory/switch-activation.js";
import { getCurrentVersion } from "../../server/updater.js";

// ─── The stable reason codes ──────────────────────────────────────────────────

/** The ONE code the coordination surfaces speak — the restore staging
 *  gate, the write-refusing middleware and the update trigger all carry
 *  this reason; wave 4 maps it to the owner-agreed sentence. */
export const COPY_IN_PROGRESS = "copy_in_progress";

/** Why a copy operation refused — facts and stable reason codes, never a
 *  sentence (the boot's refusal precedent; wave 4 owns every text). */
export type CopyRefusalReason =
	| typeof COPY_IN_PROGRESS
	| "restore_hold_active"
	| "update_in_progress"
	| "writers_active"
	| "unmappable_path"
	| "target_reserved"
	| "newer_stamp_unreadable"
	| "target_changed_after_preview"
	| "db_check_failed"
	| "source_changed_during_copy"
	| "staged_content_mismatch"
	| "target_occupied";

/** One stream-time reference — the digest of the bytes as they moved,
 *  the walked file, and the file's staged path. */
interface StreamedFile {
	readonly file: WalkedCopyFile;
	readonly stagedPath: string;
	readonly digest: FileDigest;
}

// ─── The process's one copy at a time ────────────────────────────────────────

interface ActiveCopyOperation {
	readonly operationId: string;
	readonly target: string;
	cancelRequested: boolean;
}

let active: ActiveCopyOperation | null = null;

/** What the coordination reads: the running copy's operation and target,
 *  or null when none is active. The restore staging gate
 *  (restore-service.ts runUnderRestoreHold), the write-refusing
 *  middleware (restore-hold-middleware.ts) and the update trigger
 *  (update-orchestrator.ts triggerUpdate) all read this one answer. */
export function getActiveCopyOperation(): { readonly operationId: string; readonly target: string } | null {
	return active === null ? null : { operationId: active.operationId, target: active.target };
}

/**
 * Request the operation's cancellation — the interface's cancel button
 * lands here. Honoured only BEFORE publication ("cancel only before
 * publication", the plan's line): the stream loop and every phase
 * boundary poll it, and an operation already past the rename answers
 * `false` and completes — a published library is never un-published.
 */
export function requestCopyCancellation(operationId: string): boolean {
	if (active === null || active.operationId !== operationId) return false;
	if (active.cancelRequested) return true;
	active.cancelRequested = true;
	return true;
}

/** Test seam — the restore hold's discipline: the state is
 *  process-global on purpose, so every test file that runs an operation
 *  resets it between tests and in `afterAll`. */
export function __resetCopyOperationForTests(): void {
	active = null;
}

// ─── The input and the result ────────────────────────────────────────────────

/** How long the drain waits for the busy answer to go quiet before the
 *  operation refuses — a generation can legitimately hold the answer for
 *  minutes, and a bounded refusal with the fact is honest; the user
 *  retries when her turn ends. */
export const COPY_DRAIN_TIMEOUT_MS = 30_000;

/** The drain's poll park — a resolved-state poll over an injected reader,
 *  under the no-bare-sleeps discipline (a parked 50 ms, never a widened
 *  timeout). */
const COPY_DRAIN_POLL_MS = 50;

/** The library database's channel-default name at the new root — the same
 *  literal the location policy derives and the first-use resolver probes
 *  (a probe literal, not a second path derivation). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

export interface CopyOperationInput {
	readonly mode: CopyMode;
	/** This process's active library root — the booted root, absolute:
	 *  the copy's source, never re-derived from disk (the plan's line: a
	 *  running process stays on its confirmed root until exit). */
	readonly sourceDataDir: string;
	/** The install's RESOLVED live database, absolute, wherever the
	 *  `VIBE_TAVERN_DB_PATH` seam put it. */
	readonly liveDbPath: string;
	/** The user's chosen destination, as the preview inspected it —
	 *  absolute; the REAL path the preview answered is the operation's
	 *  canonical target. */
	readonly target: string;
	/** DS-5's preview baseline facts — the publication re-inspects and
	 *  compares through `sameTargetPreview`. */
	readonly preview: InspectedTargetFacts;
	/** The inspection inputs the preview ran with — re-run verbatim at
	 *  the recheck boundaries. */
	readonly inspection: TargetInspectionInput;
	/** The operation's UUID — minted by the caller (DS-11's contract
	 *  carries it back on confirmation); the selection record's pending
	 *  choice and the journal both name it. */
	readonly operationId: string;
	/** The selection record's settings file — REQUIRED in same-PC mode
	 *  (the staged pending choice goes through it); a portable copy never
	 *  stages one. */
	readonly settingsFile?: string;
	/** The server's busy answer (server-busy.ts's composition) — drained
	 *  before the snapshot. Absent = that family contributes "not busy"
	 *  (the wiring hands the real answer over, DS-12). */
	readonly serverBusy?: () => boolean;
	/** An update in flight (the orchestrator's status, read the same
	 *  way). Absent = none. */
	readonly updateInFlight?: () => boolean;
	/** The drain's deadline, ms; default {@link COPY_DRAIN_TIMEOUT_MS}. */
	readonly drainTimeoutMs?: number;
	/** RV-5b's free-space probe seam. */
	readonly statFree?: StatFreeBytes;
	/** The stream seam — the pending-restore `rename` seam's shape: a
	 *  test forces a volume failure at a NAMED file without touching the
	 *  disk; production streams for real (copy-stream.ts). */
	readonly streamFile?: typeof streamFileToFile;
	/** Fires after each file's stream — the operation's own progress
	 *  boundary; the tests drive cancellation, late writes and staged
	 *  corruption from here, deterministically. */
	readonly onFileStreamed?: (relativePath: string, stagedPath: string) => void | Promise<void>;
	readonly log?: (line: string) => void;
}

/** Why the switch's pending choice could not be staged — the copy stands
 *  published; the STAGING refused. The reasons are the selection
 *  store's own (the typed conflicts its transitions throw): a record
 *  missing (a launch under an environment override whose record was
 *  never written), rejected, or an install that never completed
 *  initialization. The re-anchoring rule under an override is DS-8's
 *  (the corrections assign it there); this result carries the fact. */
export type PendingChoiceStaging =
	| { readonly staged: true }
	| { readonly staged: false; readonly refusalReason: string }
	| null;

export interface CopyOperationPublished {
	readonly status: "published";
	/** The target's REAL resolved path — the location the record's
	 *  pending choice names. */
	readonly target: string;
	/** The published library's identity, read from the copied library's
	 *  stamp — the corrections' line; minted here only where the source
	 *  library had none. */
	readonly confirmedIdentity: LibraryIdentity;
	readonly filesCopied: number;
	readonly bytesCopied: number;
	/** Links, non-regular entries and mid-walk vanishings — recorded,
	 *  never silently omitted. */
	readonly skipped: readonly { readonly path: string; readonly reason: string }[];
	/** The portable disconnect's counts, when the mode ran one. */
	readonly disconnectedPairings: PortableDisconnectCounts | null;
	/** same-PC: the staged pending choice or its typed refusal; a
	 *  portable copy stages nothing. */
	readonly pendingChoice: PendingChoiceStaging;
}

export interface CopyOperationRefused {
	readonly status: "refused";
	readonly reason: CopyRefusalReason;
	/** Developer-facing fact line, never interface copy. */
	readonly detail: string;
	/** `restore_hold_active` — the hold's state. */
	readonly holdState?: RestoreHoldState;
	/** `target_reserved` — the holder's facts. */
	readonly holderOperationId?: string;
	readonly holderClaimedAt?: string;
	readonly holderPid?: number;
	/** `writers_active` — how long the drain waited. */
	readonly waitedMs?: number;
	/** The file-level refusals' offender, data-dir-relative. */
	readonly path?: string;
}

export type CopyOperationResult = CopyOperationPublished | CopyOperationRefused | { readonly status: "cancelled" };

// ─── The operation ───────────────────────────────────────────────────────────

function assertAbsolute(field: string, value: string): void {
	if (value.length === 0 || !isAbsolute(value)) {
		throw validation(`the copy operation's ${field} must be an absolute path`, {
			reason: "path_not_absolute",
			field,
			value,
		});
	}
}

function refused(reason: CopyRefusalReason, detail: string, facts: Omit<CopyOperationRefused, "status" | "reason" | "detail"> = {}): CopyOperationRefused {
	return { status: "refused", reason, detail, ...facts };
}

/** Park one drain poll — a resolved-state wait under the no-bare-sleeps
 *  discipline. */
const parkDrain = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, COPY_DRAIN_POLL_MS));

/**
 * Run one copy operation — the whole unit: coordinate, reserve, recheck,
 * snapshot, stream, verify, publish, stage the choice, release. The
 * answer is a typed value for every plan-level decision; the named
 * `Storage` refusals of the staging boundary (a full disk, a denied
 * volume) are THROWN for the caller to map (the OF-1 discipline, the
 * same answer every heavy staging write gives); an unexpected error is
 * rethrown after the operation's own material is cleaned.
 */
export async function runCopyOperation(input: CopyOperationInput): Promise<CopyOperationResult> {
	assertAbsolute("sourceDataDir", input.sourceDataDir);
	assertAbsolute("liveDbPath", input.liveDbPath);
	assertAbsolute("target", input.target);
	if (input.preview.real.length === 0 || !isAbsolute(input.preview.real)) {
		throw validation("the copy operation's preview baseline must carry the REAL absolute target", {
			reason: "preview_not_absolute",
			preview: input.preview,
		});
	}
	const settingsFile = input.settingsFile;
	if (input.mode === "same-pc" && settingsFile === undefined) {
		throw validation("a same-PC copy stages its pending choice; the settings file is required", {
			reason: "settings_file_missing",
		});
	}
	// ── 1. The coordination: one copy at a time, nothing beside it. The
	// admission and the active-set are one SYNCHRONOUS block — no await
	// between the check and the set — so a second call in the same tick
	// deterministically finds the first, and everything below (the drain
	// included) runs as the process's one copy: the middleware refuses
	// data-changing requests, the restore gate refuses stagings, and the
	// update trigger refuses updates for the operation's whole life.
	if (active !== null) {
		return refused(COPY_IN_PROGRESS, `a copy operation is already running in this process (operation ${active.operationId})`);
	}
	// The reverse direction of the composition frame (DS-10): a portable
	// composition's movement — staging or publication — holds the process's
	// composition slot for its whole life, and a copy beside it would race
	// the same journals and the same targets. The composition's own
	// movements refuse beside a running copy symmetrically.
	const runningComposition = getActivePortableComposition();
	if (runningComposition !== null) {
		return refused(COPY_IN_PROGRESS, `a portable composition movement is already running in this process (operation ${runningComposition.operationId})`);
	}
	const hold = getRestoreHold();
	if (hold !== "idle") {
		return refused("restore_hold_active", `the backup plan's exclusive boundary is active (${hold}) — a copy never starts beside it`, { holdState: hold });
	}
	if (input.updateInFlight?.() === true) {
		return refused("update_in_progress", "a self-update is in flight — a copy never starts beside it");
	}
	active = { operationId: input.operationId, target: input.preview.real, cancelRequested: false };
	const operationId = input.operationId;
	const sourceDataDir = resolve(input.sourceDataDir);
	const liveDbPath = resolve(input.liveDbPath);
	const targetReal = input.preview.real;
	const paths = copyOperationPaths(targetReal);

	/** What this run owns on the target — set by the claim, read by the
	 *  cleanup tail: only positively identified operation-owned material
	 *  is ever removed. */
	let claimed = false;
	const cancelRequested = (): boolean => active !== null && active.operationId === operationId && active.cancelRequested;
	const log = input.log ?? (() => {});

	try {
		// ── The wiring check — IDENTITY, never spelling: the operation's
		// target is the preview's REAL answer while the inspection inputs
		// re-run the user's SPELLED path verbatim, and on an aliased machine
		// (an 8.3 short name, a SUBST drive, a case alias) one folder carries
		// two spellings — the spelled comparison refused every copy, move,
		// connect and copy_here there. Equal normalized spellings go straight
		// to the under-claim recheck, including if the target has disappeared.
		// Otherwise both sides derive their real path
		// through the walk's ONE derivation (resolveRealTarget,
		// target-inspection.ts), and the comparison is the safety table's
		// sameLocation under the platform's case rule (target-safety.ts). A
		// side that resolves to no readable folder, or two different
		// folders, is a genuine disagreement — the wiring check keeps its
		// teeth. The await sits INSIDE the try, after the admission's
		// synchronous block: the process's one-copy slot is held from the
		// same tick the caller starts the operation (the coordination's
		// pinned premise), and a throw here lands in the finally below,
		// which clears the slot and releases nothing — nothing was claimed
		// yet. The admission block itself stays await-free.
		if (resolve(input.target) !== resolve(input.inspection.target)) {
			const [targetSide, inspectionSide] = await Promise.all([
				resolveRealTarget(input.target),
				resolveRealTarget(input.inspection.target),
			]);
			if (
				targetSide.kind !== "resolved"
				|| inspectionSide.kind !== "resolved"
				|| !sameLocation(targetSide.target.real, inspectionSide.target.real, FILESYSTEM_IS_CASE_INSENSITIVE)
			) {
				throw validation("the copy operation's target and its inspection inputs disagree", {
					reason: "target_inspection_mismatch",
					target: input.target,
					inspectionTarget: input.inspection.target,
				});
			}
		}

		// ── 1b. The drain — under the operation's active state: the busy
		// answer's in-flight writers are already running (the middleware
		// refuses only NEW requests), so they settle while the operation
		// holds its claim on the process.
		const drainStartedAt = Date.now();
		const drainDeadline = input.drainTimeoutMs ?? COPY_DRAIN_TIMEOUT_MS;
		while (input.serverBusy?.() === true) {
			if (Date.now() - drainStartedAt > drainDeadline) {
				return refused("writers_active", `the library's writers stayed active past the ${drainDeadline} ms drain deadline — the copy waits for a quiet library`, {
					waitedMs: Date.now() - drainStartedAt,
				});
			}
			await parkDrain();
		}
		// ── 2. The reservation, and the identities and room under it.
		const claim: CopyClaim = await claimCopyOperation(targetReal, { operationId });
		if (claim.status === "reserved") {
			return refused("target_reserved", claim.detail, {
				holderOperationId: claim.holderOperationId,
				holderClaimedAt: claim.holderClaimedAt,
				holderPid: claim.holderPid,
			});
		}
		claimed = true;
		// A RECLAIMED journal is a resumed operation's material: a phase at
		// or past the publication boundary means the tree is already in
		// place — never re-published over as if it were fresh; the restart
		// recovery that owns the resume is DS-8's, and this refusal carries
		// the facts.
		if (claim.status === "reclaimed" && isPublishedCopyPhase(claim.journal.phase)) {
			return refused(
				"target_reserved",
				`the target already holds this operation's published library (phase ${claim.journal.phase}, published ${claim.journal.publishedAt ?? "unknown"}) — the resume is the restart recovery's, never a second copy`,
				{ holderOperationId: claim.journal.operationId, holderClaimedAt: claim.journal.claimedAt, holderPid: claim.journal.pid },
			);
		}

		// ── DS-7b: the publication's own occupied guard, run under the
		// reservation — a target that came to hold entries between the
		// preview and this operation refuses HERE, before a single byte is
		// staged, with the publication's own code and wording (one spelling,
		// target-occupancy.ts). It answers BEFORE the unchanged-recheck on
		// purpose: that recheck refuses every non-empty answer as
		// target_changed_after_preview, so an occupied target could never
		// reach a later check with its own code. An empty or absent target
		// goes on, and the publication keeps its own check as the last
		// guard — a foreign file that lands in the window below is still
		// refused there.
		const occupancyAtClaim = await readTargetOccupancy(targetReal);
		if (occupancyAtClaim.kind === "not_directory") {
			return refused("target_changed_after_preview", TARGET_NOT_DIRECTORY_DETAIL);
		}
		if (occupancyAtClaim.kind === "occupied") {
			return refused("target_occupied", targetOccupiedDetail(occupancyAtClaim.entryCount));
		}

		// The source's identity: the stamp rides the copy (content), and a
		// confirmation reuses the library's own token — mint only where the
		// source has none; a newer build's unreadable stamp is never
		// stamped over and the copy that would strand its switch is
		// refused up front.
		const identityRead = await readLibraryIdentity(sourceDataDir);
		if (identityRead.status === "newer-unreadable") {
			return refused("newer_stamp_unreadable", "the source library's stamp was written by a newer Vibe Tavern and cannot be read — never re-stamped, never copied blind");
		}
		let confirmedIdentity: LibraryIdentity;
		// Whether the identity was MINTED by this operation — the record
		// anchor's fact below: only a mint writes the stamp into the SOURCE
		// (an existing stamp is never rewritten), while the staged copy's
		// stamp is always the publication's own write (DS-3b).
		let mintedToken: string | null = null;
		if (identityRead.status === "reusable") {
			confirmedIdentity = identityForLibraryToken(identityRead.libraryToken);
		} else {
			confirmedIdentity = mintLibraryIdentity();
			mintedToken = confirmedIdentity.libraryToken;
		}

		// The drained moment's DB stamp — the late-write reference.
		const drainStamp = await readLiveDbStamp(liveDbPath);

		/** The destination recheck, under the reservation: the preview's
		 *  baseline against the world as it stands now. */
		const recheckTarget = async (boundary: string): Promise<CopyOperationRefused | null> => {
			const answer: TargetInspection = await inspectTarget(input.inspection);
			if (answer.kind !== "empty") {
				return refused("target_changed_after_preview", `the target changed after the preview (${boundary}): it answers ${answer.kind} now`);
			}
			if (!sameTargetPreview(input.preview, answer.target)) {
				return refused("target_changed_after_preview", `the target changed after the preview (${boundary})`);
			}
			return null;
		};
		const rechecked = await recheckTarget("the operation's claim");
		if (rechecked !== null) return rechecked;

		// ── 3. The walk, and the room its snapshot needs on the volume.
		const walk = await walkCopyTree({
			dataDir: sourceDataDir,
			mode: input.mode,
			liveDbRelativePath: liveDbDataDirRelative(sourceDataDir, liveDbPath),
			caseInsensitive: FILESYSTEM_IS_CASE_INSENSITIVE,
		});
		const unmappable = walk.files.find((file) => file.unmappableDetail !== null);
		if (unmappable !== undefined) {
			// The preview's inventory refuses unmappable names before an
			// operation ever starts; a name that went bad between the
			// inventory and the operation is the same family, refused
			// here with the walk's own fact.
			return refused("unmappable_path", `${unmappable.relativePath}: ${unmappable.unmappableDetail}`, { path: unmappable.relativePath });
		}
		const travels = walk.files.filter((file) => file.travels);
		const dbStat = await stat(liveDbPath);
		const walStat = await stat(`${liveDbPath}-wal`).catch(() => null);
		const snapshotWorkspaceBytes = dbStat.size + (walStat?.size ?? 0);
		await assertStagingRoom({
			path: paths.dir,
			requiredBytes: walk.includedBytes + snapshotWorkspaceBytes + STAGING_SPACE_MARGIN_BYTES,
			statFree: input.statFree,
		});
		await recordCopyPhase(targetReal, operationId, {
			phase: "rechecked",
			filesWalked: travels.length,
			walkedBytes: walk.includedBytes,
		});

		// ── 4. The snapshot and its checks — on the STAGED copy, never the source.
		if (cancelRequested()) return { status: "cancelled" };
		await mkdir(paths.staging, { recursive: true });
		const stagedDbPath = join(paths.staging, LIBRARY_DB_FILENAME);
		await vacuumIntoWithRetry(liveDbPath, stagedDbPath);
		const dbCheck = await checkStagedDatabase(stagedDbPath);
		if (dbCheck !== null) {
			return refused("db_check_failed", dbCheck.detail, { path: LIBRARY_DB_FILENAME });
		}
		let disconnectedPairings: PortableDisconnectCounts | null = null;
		if (input.mode === "portable") {
			disconnectedPairings = await disconnectPortableSnapshotBindings(stagedDbPath);
		}
		const snapshotDigest = await digestFile(stagedDbPath);
		await recordCopyPhase(targetReal, operationId, { phase: "snapshotted", snapshotSha256: snapshotDigest.sha256 });

		// ── 5. The stream — bounded memory, per file, cancellable between files.
		const streamed: StreamedFile[] = [];
		const streamOne = input.streamFile ?? streamFileToFile;
		for (const file of travels) {
			if (cancelRequested()) return { status: "cancelled" };
			const sourcePath = join(sourceDataDir, ...file.relativePath.split("/"));
			const stagedPath = join(paths.staging, ...file.relativePath.split("/"));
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
				return refused("source_changed_during_copy", `${file.relativePath} changed while the operation streamed it (walked ${file.size} bytes, streamed ${digest.size})`, { path: file.relativePath });
			}
			streamed.push({ file, stagedPath, digest });
			await input.onFileStreamed?.(file.relativePath, stagedPath);
		}
		await recordCopyPhase(targetReal, operationId, { phase: "streamed" });

		// ── 6. The verification — counts, sizes and digests, both sides.
		if (cancelRequested()) return { status: "cancelled" };
		if (streamed.length !== travels.length) {
			return refused("source_changed_during_copy", `the stream copied ${streamed.length} of ${travels.length} walked files`, {
				path: travels[streamed.length]?.relativePath ?? "",
			});
		}
		for (const { file, stagedPath, digest } of streamed) {
			const stagedNow = await digestFile(stagedPath);
			if (stagedNow.size !== digest.size || stagedNow.sha256 !== digest.sha256) {
				return refused("staged_content_mismatch", `${file.relativePath} does not verify at its staged path (staged ${stagedNow.size} bytes, streamed ${digest.size})`, { path: file.relativePath });
			}
			const sourceNow = await digestFile(join(sourceDataDir, ...file.relativePath.split("/"))).catch(() => null);
			if (sourceNow === null || sourceNow.size !== digest.size || sourceNow.sha256 !== digest.sha256) {
				return refused("source_changed_during_copy", `${file.relativePath} changed in the source after the operation streamed it — the copy would be stale`, { path: file.relativePath });
			}
		}
		await recordCopyPhase(targetReal, operationId, { phase: "verified" });

		// ── 7. The publication guards: the late write and the target, again.
		const stampNow = await readLiveDbStamp(liveDbPath);
		if (!liveDbStampEquals(drainStamp, stampNow)) {
			return refused("source_changed_during_copy", "the source database was written after the operation drained its writers — the snapshot would be stale");
		}
		const recheckedAtPublish = await recheckTarget("the publication boundary");
		if (recheckedAtPublish !== null) return recheckedAtPublish;
		if (cancelRequested()) return { status: "cancelled" };
		// The confirmed identity lands INSIDE the staged tree before the
		// rename: the publication is the copy's own write (DS-3b) — the
		// library's token (reused or minted) and THIS build's version; the
		// stamp is library content, the publication is one atomic move, and
		// the source's own stamp is never touched.
		await writeLibraryStamp(paths.staging, confirmedIdentity.libraryToken, getCurrentVersion());

		// ── 8. The publication — same volume, never over foreign contents.
		await recordCopyPhase(targetReal, operationId, { phase: "publishing" });
		// The occupied guard, through the ONE read (target-occupancy.ts) the
		// claim-time refusal (DS-7b) already ran: the last guard — a foreign
		// file that landed in the window since the claim is refused here.
		const occupancyAtPublish = await readTargetOccupancy(targetReal);
		if (occupancyAtPublish.kind === "not_directory") {
			return refused("target_occupied", TARGET_NOT_DIRECTORY_DETAIL);
		}
		if (occupancyAtPublish.kind === "occupied") {
			return refused("target_occupied", targetOccupiedDetail(occupancyAtPublish.entryCount));
		}
		if (occupancyAtPublish.kind === "empty") {
			// An empty target directory is the preview's ordinary answer —
			// cleared, and the rename below is the atomic publication. A
			// foreign file that lands in the window answers the rename's
			// own EEXIST/ENOTEMPTY: the same typed refusal, nothing replaced.
			await rmdir(targetReal);
		}
		try {
			await renameWithRetry(paths.staging, targetReal);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM" || code === "EACCES") {
				return refused("target_occupied", publicationRenameOccupiedDetail(code));
			}
			throw error;
		}
		await recordCopyPhase(targetReal, operationId, {
			phase: "published",
			publishedAt: new Date().toISOString(),
			libraryToken: confirmedIdentity.libraryToken,
		});
		log(`[copy] published ${streamed.length} file(s) to ${targetReal}`);

		// ── 9. The tail: the staged choice (same-PC), then the release.
		let pendingChoice: PendingChoiceStaging = null;
		if (input.mode === "same-pc" && settingsFile !== undefined) {
			// DS-8 (the owner's agreement of 2026-12-25): before the pending
			// choice is staged, the record's active location must be the
			// booted root. Under an environment override the boot opened the
			// override's root, and the record may be missing or name another
			// location — anchoring it here means removing the variable later
			// opens the SAME library, never a change of it by surprise. The
			// identity is the source's own (read from its stamp above, the
			// operation's mint where none — stamped into the source so the
			// anchored identity verifies). A rejected record is never
			// overwritten and an in-flight one stays the first-use
			// transaction's; the staging refusal below carries those facts.
			const anchor = await anchorRecordToBootedRoot(settingsFile, {
				dataDir: sourceDataDir,
				identity: confirmedIdentity,
				mintedToken,
			});
			if (anchor.state === "untouched") {
				log(`[copy] the record could not be anchored to the booted root (${anchor.reason}) — the staging refusal carries the fact`);
			}
			try {
				await stagePendingChoice(settingsFile, { location: targetReal, operationId });
				pendingChoice = { staged: true };
				await recordCopyPhase(targetReal, operationId, { phase: "choice-staged" });
			} catch (error) {
				// The store's own typed conflicts — a missing, rejected or
				// uninitialized record (an override's re-anchoring is DS-8's
				// rule) — are FACTS here: the copy stands published; only
				// the switch's staging refused.
				if (error instanceof DomainError && error.kind === "Conflict") {
					const reason = typeof error.details?.reason === "string" ? error.details.reason : "record_refused";
					pendingChoice = { staged: false, refusalReason: reason };
					await recordCopyPhase(targetReal, operationId, { phase: "staging-refused" });
					log(`[copy] the pending choice could not be staged (${reason}) — the published copy stands`);
				} else {
					throw error;
				}
			}
		}

		// The release never fails the published copy: the directory is
		// this operation's own, and a removal that cannot run now is litter
		// named by its journal — the recovery sweeps it (DS-8's resume
		// reads the same journal).
		await releaseCopyOperation(targetReal, operationId).catch((error: unknown) => {
			log(`[copy] the operation directory could not be released (${error instanceof Error ? error.message : String(error)}) — the journal names it`);
		});
		return {
			status: "published",
			target: targetReal,
			confirmedIdentity,
			filesCopied: streamed.length,
			bytesCopied: walk.includedBytes,
			skipped: walk.skipped,
			disconnectedPairings,
			pendingChoice,
		};
	} finally {
		// The cleanup tail — cancellation, refusal and throw alike: only the
		// material this run claimed (positively identified by the
		// journal that names this operation) is removed, and never past
		// the publication boundary (a published journal is the recovery's
		// record, not litter).
		if (claimed) {
			const journal = await readCopyJournal(targetReal);
			if (journal.status === "ok" && journal.journal.operationId === operationId && !isPublishedCopyPhase(journal.journal.phase)) {
				await releaseCopyOperation(targetReal, operationId).catch((error: unknown) => {
					log(`[copy] the interrupted operation's directory could not be released (${error instanceof Error ? error.message : String(error)})`);
				});
			}
		}
		active = null;
	}
}

// The staged snapshot's health checks live in their own module since DS-10
// part 2 (copy-db-check.ts): the portable package composition stages and
// verifies a snapshot through the SAME checks this operation publishes by.
