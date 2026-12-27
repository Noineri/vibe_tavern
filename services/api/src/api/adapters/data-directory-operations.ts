import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type {
	DataDirectoryCancelAnswer,
	DataDirectoryConfirmAnswer,
	DataDirectoryConfirmRequest,
	DataDirectoryInspectAction,
	DataDirectoryLeftBehindBackup,
	DataDirectoryOperationPhase,
	DataDirectoryOperationRequest,
	DataDirectoryOperationStatusAnswer,
	DataDirectoryRefusal,
	DataDirectorySwitchCancelAnswer,
} from "@vibe-tavern/api-contracts";
import { DomainError, validation } from "../../shared/errors.js";
import {
	anchorRecordToBootedRoot,
	cancelPendingSwitch as cancelStagedSwitch,
} from "../../server/data-directory/switch-activation.js";
import { identityForLibraryToken, mintLibraryIdentity, stagePendingChoice } from "../../server/data-directory/selection-store.js";
import { readLibraryIdentity } from "../../server/data-directory/library-stamp.js";
import { runFirstUseTransaction } from "../../server/data-directory/first-use.js";
import { DataLocationRefusedError } from "../../server/data-directory/location-refusal.js";
import { copyOperationPaths, isPublishedCopyPhase, readCopyJournal, type CopyOperationPhase } from "../../domain/data-directory/copy-journal.js";
import {
	getActiveCopyOperation,
	requestCopyCancellation,
	runCopyOperation,
	type CopyOperationInput,
	type CopyOperationRefused,
} from "../../domain/data-directory/copy-operation.js";
import { getActivePortableComposition } from "../../domain/data-directory/portable-composition-guard.js";
import {
	publishPortablePackage,
	stagePortableProgram,
	type PortablePackagePublished,
	type PortableProgramStaged,
	type ShippedProgramRefusal,
} from "../../domain/data-directory/portable-package.js";
import { stagePortableData, type PortableDataStaged } from "../../domain/data-directory/portable-package-data.js";
import { streamFileToFile } from "../../domain/data-directory/copy-stream.js";
import { inspectTarget, sameTargetPreview, type InspectedTargetFacts, type TargetInspection, type TargetInspectionInput } from "../../domain/data-directory/target-inspection.js";
import type { DataDirectoryInspectDeps } from "./data-directory-inspect.js";
import { inspectionInputs, inspectionStorageRefusal } from "./data-directory-inspect.js";
import { consumePreviewBinding } from "./data-directory-preview-binding.js";

/**
 * The confirm and the operation lifecycle (DATA_DIRECTORY_SWITCH_PLAN
 * DS-12, part 2's second step, over the DS-11 part 2 contracts): the
 * confirmation consumes the preview binding (one confirm per preview — a
 * reused id is `preview_unknown`), re-inspects the target and compares
 * through `sameTargetPreview` (a mismatch is `folder_changed`), then
 * starts the confirmed work — the move through DS-7's copy operation
 * (same-pc: the pending switch stages at its tail), the connect as the
 * staged choice itself (DS-8's anchor-then-stage, the boot applies it at
 * the next start), the portable as the DS-10 composition (program, data,
 * publication — the source stays). The lifecycle reads back through the
 * copy journal's phases mapped onto the wire vocabulary, with the wiring's
 * own counters from the movements' progress boundaries; the cancels ride
 * DS-7's `requestCopyCancellation` (honored only before publication) and
 * DS-8's `cancelPendingSwitch`.
 *
 * The operations are PROCESS-SCOPED (the status answer's `unknown` arm):
 * the registry below is the ONE store of this process's operations, the
 * binding's sibling. Every settle path is computed, never thrown — the
 * runners run detached, so a throw past the settle would be an unhandled
 * rejection and a poller that never sees a terminal arm.
 *
 * Privacy (plan line 123): counts, bytes, paths and codes only — no
 * tokens, keys or file contents ever ride these answers.
 */

/** What the wiring supplies: the inspect deps (the recheck re-runs the
 *  preview's inspection inputs verbatim) plus the copy operation's
 *  coordination seams. The routes' composition (DS-12's last step) builds
 *  this; nothing here reads the environment. */
export interface DataDirectoryOperationsDeps extends DataDirectoryInspectDeps {
	/** The install's selection record — REQUIRED for move and connect (the
	 *  staged pending choice rides it); a portable composition stages its
	 *  own inside the package. A wiring bug otherwise, thrown loudly. */
	readonly settingsFile?: string;
	/** The server's busy answer, handed to the copy operation verbatim
	 *  (the drain). Absent = that family contributes "not busy". */
	readonly serverBusy?: () => boolean;
	/** An update in flight, handed to the copy operation and the
	 *  composition's movements verbatim. Absent = none. */
	readonly updateInFlight?: () => boolean;
	/** The stream seam — production streams for real (copy-stream.ts); a
	 *  test forces a volume failure or parks a file at the boundary
	 *  without touching the disk (the pending-restore rename seam's
	 *  shape, one seam per movement). */
	readonly streamFile?: typeof streamFileToFile;
}

// ─── The process-scoped operation registry ───────────────────────────────────

/** One confirmed operation's wiring state: the ids and locations, the
 *  counters the movements' progress boundaries bump, the confirmed
 *  portable rows, and the settled terminal answer once the work stands. */
interface DataDirectoryOperationRecord {
	readonly operationId: string;
	readonly action: DataDirectoryInspectAction;
	/** The copy's or the package's REAL resolved target — the journal's
	 *  spelling, the status answers' pending location. */
	readonly target: string;
	/** The boot's active library root — the running arm's activeLocation. */
	readonly activeLocation: string;
	/** The confirmed portable byte total (program + data, net of the
	 *  left-behind rows) — the running arm's bytesTotal; the move's totals
	 *  come from the journal's own walk instead. Null otherwise. */
	readonly bytesTotal: number | null;
	/** The confirmed left-behind rows (the portable's payload) — the
	 *  completed arm's answer. */
	readonly leftBehindBackups: readonly DataDirectoryLeftBehindBackup[];
	filesDone: number;
	bytesDone: number;
	settled: DataDirectoryOperationStatusAnswer | null;
}

const operations = new Map<string, DataDirectoryOperationRecord>();

/** Tests only — production never resets the process-scoped registry. */
export function __resetDataDirectoryOperationsForTests(): void {
	operations.clear();
}

// ─── The vocabulary mappings ─────────────────────────────────────────────────

/** The journal phases onto the wire phases — the schema's own mapping
 *  doc: preparing ← claimed/rechecked, snapshot ← snapshotted, copying ←
 *  streamed, verifying ← verified, switching ← publishing/published/
 *  choice-staged; the composition's program-staged/data-staged map to
 *  program/data. `staging-refused` answers switching only in the window
 *  before the settled completed arm supersedes the poll. */
function wirePhase(journalPhase: CopyOperationPhase): DataDirectoryOperationPhase {
	switch (journalPhase) {
		case "claimed":
		case "rechecked":
			return "preparing";
		case "snapshotted":
			return "snapshot";
		case "streamed":
			return "copying";
		case "verified":
			return "verifying";
		case "publishing":
		case "published":
		case "choice-staged":
		case "staging-refused":
			return "switching";
		case "program-staged":
			return "program";
		case "data-staged":
			return "data";
	}
}

/** The store's staging conflicts (a missing, rejected or uninitialized
 *  record — the copy operation's own staging-refused family) onto the
 *  wire: the settings side refused the switch's staging, DS-8's
 *  settings_unwritable family. The {path} is the settings file itself —
 *  the fact the sentence names. */
function stagingConflictRefusal(settingsFile: string): DataDirectoryRefusal {
	return { code: "folder_unwritable", path: settingsFile };
}

/** The copy operation's refusal reasons onto the wire, one to one — the
 *  coordination family folds onto `busy` (the schema's own doc), the
 *  verification family onto `checksum`, the stale copy onto
 *  `files_changed`; every other reason names its own arm. */
function refusalOfCopyRefusal(refused: CopyOperationRefused, target: string): DataDirectoryRefusal {
	switch (refused.reason) {
		case "copy_in_progress":
		case "restore_hold_active":
		case "update_in_progress":
			return { code: "busy" };
		case "writers_active":
			return { code: "writers_active" };
		case "unmappable_path":
			return { code: "unmappable_path" };
		case "target_reserved":
			return { code: "target_reserved" };
		case "newer_stamp_unreadable":
			return { code: "newer_stamp_unreadable" };
		case "target_changed_after_preview":
			return { code: "folder_changed", path: target };
		case "db_check_failed":
		case "staged_content_mismatch":
			return { code: "checksum" };
		case "source_changed_during_copy":
			return { code: "files_changed" };
		case "target_occupied":
			return { code: "target_occupied" };
	}
}

/** The composition's refusal reasons onto the wire — the copy mapping's
 *  portable siblings. The program's own refusal rides `program_unverified`
 *  with the shipped check's reason verbatim (the schema's doc; the
 *  structural families joined the enum with the DS-12 wiring). The
 *  movements' internal sequencing guards (program_not_staged,
 *  data_not_staged) cannot fire over a wiring that chains the movements —
 *  thrown loudly, never answered as a lie. */
function refusalOfPortableRefusal(reason: string, sourceReason: ShippedProgramRefusal["reason"] | null): DataDirectoryRefusal {
	switch (reason) {
		case "copy_in_progress":
		case "restore_hold_active":
		case "update_in_progress":
			return { code: "busy" };
		case "target_reserved":
			return { code: "target_reserved" };
		case "source_program_refused":
			return { code: "program_unverified", reason: sourceReason ?? "payload_manifest_missing" };
		case "source_program_changed":
			return { code: "files_changed" };
		case "staged_program_mismatch":
		case "staged_selection_mismatch":
		case "staged_content_mismatch":
		case "db_check_failed":
			return { code: "checksum" };
		case "newer_stamp_unreadable":
			return { code: "newer_stamp_unreadable" };
		case "unmappable_path":
			return { code: "unmappable_path" };
		case "target_occupied":
			return { code: "target_occupied" };
		default:
			throw validation(`the portable composition refused with a family the wiring cannot carry`, { reason });
	}
}

/** The operation directory beside the target, when it still stands — the
 *  failed arm's partialCopyPath (null when the cleanup released it). */
async function partialCopyPathOf(target: string): Promise<string | null> {
	const dir = copyOperationPaths(target).dir;
	return (await stat(dir).catch(() => null)) === null ? null : dir;
}

/** The failed arm's refusal for an UNEXPECTED throw past the domain's own
 *  typed answers: the access family is the one cause that honestly covers
 *  "the operation died at the volume" without inventing a fact; the
 *  error's own detail stays in the server log. A settle never throws. */
function refusalOfUnexpectedError(): DataDirectoryRefusal {
	return { code: "access" };
}

// ─── The registry's settle paths ─────────────────────────────────────────────

function settle(record: DataDirectoryOperationRecord, answer: DataDirectoryOperationStatusAnswer): void {
	record.settled = answer;
}

function settleFailed(record: DataDirectoryOperationRecord, refusal: DataDirectoryRefusal): void {
	settle(record, {
		status: "failed",
		action: record.action,
		refusal,
		partialCopyPath: null,
	});
}

/** The failed arm completes with the partial-copy fact resolved from disk
 *  — never thrown past the detached runner. */
async function settleRefused(record: DataDirectoryOperationRecord, refusal: DataDirectoryRefusal): Promise<void> {
	settle(record, {
		status: "failed",
		action: record.action,
		refusal,
		partialCopyPath: await partialCopyPathOf(record.target),
	});
}

function settleUnexpected(record: DataDirectoryOperationRecord, error: unknown): void {
	console.warn(
		`[data-directory] operation ${record.operationId} failed outside the domain's typed answers (${
			error instanceof Error ? error.message : String(error)
		})`,
	);
	settleFailed(record, refusalOfUnexpectedError());
}

// ─── The runners (detached) ──────────────────────────────────────────────────

/** The movements' progress boundary: one more file, its staged size —
 *  the wiring's own counters (the journal records boundary facts, not
 *  running progress). A staged file that cannot be stated counts as zero
 *  bytes; the counters are progress, never accounting. */
function progressOf(record: DataDirectoryOperationRecord): (relativePath: string, stagedPath: string) => Promise<void> {
	return async (_relativePath: string, stagedPath: string) => {
		record.filesDone += 1;
		const size = await stat(stagedPath).then((s) => s.size).catch(() => 0);
		record.bytesDone += size;
	};
}

async function runMoveOperation(record: DataDirectoryOperationRecord, deps: DataDirectoryOperationsDeps, input: CopyOperationInput): Promise<void> {
	try {
		const result = await runCopyOperation(input);
		if (result.status === "published") {
			// A same-PC copy always stages or refuses its choice; the null
			// fallback is the copy's own "record_refused" spelling, never a
			// silent success.
			const staging = result.pendingChoice ?? { staged: false, refusalReason: "record_refused" };
			settle(record, {
				status: "completed",
				action: "move",
				filesCopied: result.filesCopied,
				bytesCopied: result.bytesCopied,
				activeLocation: record.activeLocation,
				pendingLocation: staging.staged ? result.target : null,
				// The copy stands published whatever the choice's staging did —
				// the library's new folder is the done screen's open-copy fact.
				publishedLocation: result.target,
				pendingChoiceRefusal: staging.staged ? null : stagingConflictRefusal(deps.settingsFile ?? ""),
				leftBehindBackups: [],
				restartRequired: true,
			});
			return;
		}
		if (result.status === "cancelled") {
			settle(record, { status: "stopped", action: "move" });
			return;
		}
		await settleRefused(record, refusalOfCopyRefusal(result, record.target));
	} catch (error) {
		// The staging boundary's named Storage throws (OF-1) map through
		// the ONE mapping the previews use; anything else is the unexpected
		// family's honest refusal, never a hang.
		const storageRefusal = inspectionStorageRefusal(error);
		if (storageRefusal !== null) {
			await settleRefused(record, storageRefusal);
			return;
		}
		settleUnexpected(record, error);
	}
}

async function runPortableComposition(record: DataDirectoryOperationRecord, deps: DataDirectoryOperationsDeps): Promise<void> {
	try {
		if (deps.programDir === undefined) {
			throw validation("the portable composition needs the distribution's program directory", { reason: "program_dir_missing" });
		}
		const program = await stagePortableProgram({
			programDir: deps.programDir,
			target: record.target,
			operationId: record.operationId,
			updateInFlight: deps.updateInFlight,
			statFree: deps.statFree,
			streamFile: deps.streamFile,
			onProgramFileStaged: progressOf(record),
		});
		if (program.status === "refused") {
			await settleRefused(record, refusalOfPortableRefusal(program.reason, program.source?.reason ?? null));
			return;
		}
		const data = await stagePortableData({
			sourceDataDir: deps.activeRoot,
			liveDbPath: deps.liveDbPath,
			target: record.target,
			operationId: record.operationId,
			updateInFlight: deps.updateInFlight,
			statFree: deps.statFree,
			streamFile: deps.streamFile,
			onDataFileStaged: progressOf(record),
		});
		if (data.status === "refused") {
			await settleRefused(record, refusalOfPortableRefusal(data.reason, null));
			return;
		}
		const published = await publishPortablePackage({
			target: record.target,
			operationId: record.operationId,
			updateInFlight: deps.updateInFlight,
		});
		if (published.status === "refused") {
			await settleRefused(record, refusalOfPortableRefusal(published.reason, null));
			return;
		}
		settlePortableCompleted(record, program, data, published);
	} catch (error) {
		const storageRefusal = inspectionStorageRefusal(error);
		if (storageRefusal !== null) {
			await settleRefused(record, storageRefusal);
			return;
		}
		settleUnexpected(record, error);
	}
}

function settlePortableCompleted(record: DataDirectoryOperationRecord, program: PortableProgramStaged, data: PortableDataStaged, published: PortablePackagePublished): void {
	settle(record, {
		status: "completed",
		action: "portable",
		filesCopied: program.filesStaged + data.filesCopied,
		bytesCopied: program.bytesStaged + data.bytesCopied,
		activeLocation: record.activeLocation,
		pendingLocation: null,
		// The launch location — the package directory the copy stands at,
		// taken from the published answer's own ground truth (never re-derived
		// from the record's target).
		publishedLocation: published.target,
		pendingChoiceRefusal: null,
		leftBehindBackups: [...record.leftBehindBackups],
		restartRequired: false,
	});
}

// ─── The confirm ─────────────────────────────────────────────────────────────

/** The store's typed conflicts onto the confirm's refusal — the staging
 *  family's one mapping (see stagingConflictRefusal). */
function isStagingConflict(error: unknown): error is DomainError {
	return error instanceof DomainError && error.kind === "Conflict";
}

/**
 * Confirm the preview: the id is consumed (one confirm per preview), the
 * target is re-inspected with the preview's own inputs and compared
 * through `sameTargetPreview`, and the confirmed work starts. Accepted
 * mints the operationId; the work runs detached — the lifecycle's status
 * reads it back by id.
 */
export async function confirmDataDirectory(request: DataDirectoryConfirmRequest, deps: DataDirectoryOperationsDeps): Promise<DataDirectoryConfirmAnswer> {
	const consumed = consumePreviewBinding(request.previewId);
	if (consumed.status === "unknown") {
		return { status: "refused", refusal: { code: "preview_unknown" } };
	}
	const { binding } = consumed;

	// One operation at a time in this process (DS-7's single-flight) — the
	// held stage is the named `busy` refusal, before any work starts.
	if (getActiveCopyOperation() !== null || getActivePortableComposition() !== null) {
		return { status: "refused", refusal: { code: "busy" } };
	}

	// The recheck: the preview's baseline against the world as it stands
	// now, through the SAME inspection inputs. A refused family (the target
	// vanished, turned unsafe) is as much a change as a moved number.
	let fresh: TargetInspection;
	try {
		fresh = await inspectTarget(inspectionInputs(deps, binding.facts.spelled));
	} catch (error) {
		const refusal = inspectionStorageRefusal(error);
		if (refusal !== null) return { status: "refused", refusal };
		throw error;
	}
	const freshFacts = fresh.kind === "vt-library" || fresh.kind === "empty" || fresh.kind === "unrelated-contents" ? fresh.target : null;
	if (freshFacts === null || !sameTargetPreview(freshFacts, binding.facts)) {
		const path = fresh.kind === "unsafe" ? fresh.real : fresh.kind === "unavailable" ? fresh.spelled : freshFacts?.real ?? binding.facts.real;
		return { status: "refused", refusal: { code: "folder_changed", path } };
	}

	const operationId = randomUUID();

	if (binding.action === "move") {
		if (deps.settingsFile === undefined) {
			throw validation("a move stages its pending choice through the install's settings record", { reason: "settings_file_missing" });
		}
		const record: DataDirectoryOperationRecord = {
			operationId,
			action: "move",
			target: freshFacts.real,
			activeLocation: deps.activeRoot,
			bytesTotal: null,
			leftBehindBackups: [],
			filesDone: 0,
			bytesDone: 0,
			settled: null,
		};
		operations.set(operationId, record);
		void runMoveOperation(record, deps, {
			mode: "same-pc",
			sourceDataDir: deps.activeRoot,
			liveDbPath: deps.liveDbPath,
			target: freshFacts.real,
			preview: binding.facts,
			inspection: inspectionInputs(deps, binding.facts.spelled),
			operationId,
			settingsFile: deps.settingsFile,
			serverBusy: deps.serverBusy,
			updateInFlight: deps.updateInFlight,
			statFree: deps.statFree,
			streamFile: deps.streamFile,
			onFileStreamed: progressOf(record),
		});
		return { status: "accepted", action: "move", operationId, restartRequired: true };
	}

	if (binding.action === "connect") {
		if (deps.settingsFile === undefined) {
			throw validation("a connect stages its pending choice through the install's settings record", { reason: "settings_file_missing" });
		}
		// DS-8's discipline, the copy operation's own order: the source's
		// identity (reused where its stamp stands, minted where none), the
		// record anchored to the booted root, then the choice staged. The
		// whole action IS the staging — awaited, never detached.
		const identityRead = await readLibraryIdentity(deps.activeRoot);
		if (identityRead.status === "newer-unreadable") {
			return { status: "refused", refusal: { code: "newer_stamp_unreadable" } };
		}
		const identity = identityRead.status === "reusable" ? identityForLibraryToken(identityRead.libraryToken) : mintLibraryIdentity();
		const anchor = await anchorRecordToBootedRoot(deps.settingsFile, {
			dataDir: deps.activeRoot,
			identity,
			mintedToken: identityRead.status === "reusable" ? null : identity.libraryToken,
		});
		if (anchor.state === "untouched") {
			console.warn(`[data-directory] the record could not be anchored to the booted root (${anchor.reason}) — the staging's refusal carries the fact`);
		}
		try {
			await stagePendingChoice(deps.settingsFile, { location: freshFacts.real, operationId });
		} catch (error) {
			if (isStagingConflict(error)) {
				return { status: "refused", refusal: stagingConflictRefusal(deps.settingsFile) };
			}
			throw error;
		}
		const record: DataDirectoryOperationRecord = {
			operationId,
			action: "connect",
			target: freshFacts.real,
			activeLocation: deps.activeRoot,
			bytesTotal: null,
			leftBehindBackups: [],
			filesDone: 0,
			bytesDone: 0,
			settled: null,
		};
		operations.set(operationId, record);
		settle(record, {
			status: "completed",
			action: "connect",
			filesCopied: 0,
			bytesCopied: 0,
			activeLocation: deps.activeRoot,
			pendingLocation: freshFacts.real,
			// A staged choice copies nothing — the library already stands at the
			// target; this operation published no folder of its own.
			publishedLocation: null,
			pendingChoiceRefusal: null,
			leftBehindBackups: [],
			restartRequired: true,
		});
		return { status: "accepted", action: "connect", operationId, restartRequired: true };
	}

	// The portable composition: the confirmed rows and byte halves ride the
	// registry (the completed status names the rows the user confirmed; the
	// running status' byte total is the confirmed sum).
	if (deps.programDir === undefined) {
		throw validation("the portable composition needs the distribution's program directory", { reason: "program_dir_missing" });
	}
	const record: DataDirectoryOperationRecord = {
		operationId,
		action: "portable",
		target: freshFacts.real,
		activeLocation: deps.activeRoot,
		bytesTotal:
			binding.payload.programBytes !== undefined && binding.payload.dataBytes !== undefined
				? binding.payload.programBytes + binding.payload.dataBytes
				: null,
		leftBehindBackups: binding.payload.leftBehindBackups ?? [],
		filesDone: 0,
		bytesDone: 0,
		settled: null,
	};
	operations.set(operationId, record);
	void runPortableComposition(record, deps);
	return { status: "accepted", action: "portable", operationId, restartRequired: false };
}

// ─── The lifecycle reads ─────────────────────────────────────────────────────

/**
 * The operation's status by id: the settled terminal answer once the work
 * stands; while it runs, the journal's phase mapped onto the wire
 * vocabulary with the wiring's counters (the move's totals from the
 * journal's own walk, the portable's byte total from the confirmed
 * preview). An id that binds nothing here answers `unknown` — the
 * operations are process-scoped.
 */
export async function readOperationStatus(request: DataDirectoryOperationRequest): Promise<DataDirectoryOperationStatusAnswer> {
	const record = operations.get(request.operationId);
	if (record === undefined) return { status: "unknown" };
	if (record.settled !== null) return record.settled;

	const journalRead = await readCopyJournal(record.target);
	const journal = journalRead.status === "ok" ? journalRead.journal : null;
	const pendingLocation = journal !== null && journal.phase === "choice-staged" ? record.target : null;
	return {
		status: "running",
		action: record.action,
		phase: journal === null ? "preparing" : wirePhase(journal.phase),
		filesDone: record.filesDone,
		// The move's totals are the operation's own walk (the journal's
		// boundary facts); the portable's journal counters are phase-scoped
		// halves, never comparable to the cumulative wiring counters — its
		// byte total is the confirmed preview's sum, its file count stays
		// indeterminate.
		filesTotal: record.action === "move" ? journal?.filesWalked ?? null : null,
		bytesDone: record.bytesDone,
		bytesTotal: record.action === "move" ? journal?.walkedBytes ?? null : record.bytesTotal,
		activeLocation: record.activeLocation,
		pendingLocation,
		// Nothing is published while the operation runs — the completed
		// answer carries the folder; the field is the wire's always-sent fact.
		publishedLocation: null,
		restartRequired: record.action !== "portable",
	};
}

/**
 * Cancel a running operation by id: honored only BEFORE publication (a
 * published library is never un-published) — past it, or for an id that
 * binds no cancellable operation, the named refusal. The portable
 * composition has no cancel seam (its movements claim the journal for the
 * retry, never a mid-run stop), so its answer is the same refusal.
 */
export async function cancelOperation(request: DataDirectoryOperationRequest): Promise<DataDirectoryCancelAnswer> {
	const record = operations.get(request.operationId);
	if (record === undefined || record.settled !== null) {
		return { status: "refused", refusal: { code: "operation_not_cancellable" } };
	}
	if (record.action === "portable") {
		return { status: "refused", refusal: { code: "operation_not_cancellable" } };
	}
	const journalRead = await readCopyJournal(record.target);
	if (journalRead.status === "ok" && isPublishedCopyPhase(journalRead.journal.phase)) {
		return { status: "refused", refusal: { code: "operation_not_cancellable" } };
	}
	if (!requestCopyCancellation(request.operationId)) {
		return { status: "refused", refusal: { code: "operation_not_cancellable" } };
	}
	return { status: "cancel_requested" };
}

/**
 * Cancel the staged switch by its staging operation's id (the capability
 * arm's pendingSwitch.operationId): DS-8's own cancellation, the active
 * location untouched; an id that binds no pending choice refuses
 * `switch_unknown`.
 */
export async function cancelPendingSwitch(request: DataDirectoryOperationRequest, deps: Pick<DataDirectoryOperationsDeps, "settingsFile">): Promise<DataDirectorySwitchCancelAnswer> {
	if (deps.settingsFile === undefined) {
		throw validation("the staged switch's cancel runs over the install's settings record", { reason: "settings_file_missing" });
	}
	const outcome = await cancelStagedSwitch(deps.settingsFile, request.operationId);
	if (outcome.status === "cancelled") {
		return { status: "cancelled" };
	}
	return { status: "refused", refusal: { code: "switch_unknown" } };
}

// ─── The recovery surface's shared mappings and the first-use copy ───────────

/**
 * The boot's typed location refusal (DS-8, location-refusal.ts) onto the
 * recovery vocabulary — the ONE mapping for every recovery surface that
 * runs the first-use transaction (`settings_unwritable` was the refused
 * RECORD write → `folder_unwritable` at the settings file;
 * `library_unwritable` was the refused STAMP write → `folder_unwritable`
 * at the library). The recovery adapter and the first-use copy's tail
 * below both read it, so the sentences' facts cannot drift between the
 * accepted action and the settled operation.
 */
export function refusalOfLocationWriteRefusal(error: DataLocationRefusedError): DataDirectoryRefusal {
	return error.code === "settings_unwritable"
		? { code: "folder_unwritable", path: error.facts.settingsFile }
		: { code: "folder_unwritable", path: error.facts.dataDir };
}

/** The first-use copy's input — the accepted `copy_here` action's facts
 *  (the recovery adapter has already inspected the destination and asked
 *  the room question; this starts the operation and nothing else). */
export interface FirstUseCopyInput {
	/** The detected legacy library — the copy's source and the answers'
	 *  active location (the running install's only known library root). */
	readonly sourceDataDir: string;
	/** The legacy library's own database file — the snapshot's live source. */
	readonly liveDbPath: string;
	/** The REAL resolved destination (the inspection's answer). */
	readonly target: string;
	/** The destination's inspected baseline facts — the operation's recheck
	 *  compares against exactly these. */
	readonly preview: InspectedTargetFacts;
	/** The inspection inputs the operation's rechecks re-run. */
	readonly inspection: TargetInspectionInput;
	/** The settings file the completion record lands in (the first-use
	 *  transaction at the copy's tail). */
	readonly settingsFile: string;
	readonly statFree?: DataDirectoryOperationsDeps["statFree"];
	readonly serverBusy?: DataDirectoryOperationsDeps["serverBusy"];
	readonly updateInFlight?: DataDirectoryOperationsDeps["updateInFlight"];
	readonly streamFile?: DataDirectoryOperationsDeps["streamFile"];
}

/**
 * Start the first-use copy (`copy_here`, the recovery surface): the SAME
 * registry, the SAME detached runner discipline and the SAME vocabulary
 * mappings as the confirmed moves above — but the tail is the FIRST-USE
 * completion, not a staged switch: a first-use install has no record yet
 * (the choice the machine never made is being made now), so at
 * publication the durable first-use transaction records the copy as the
 * install's library and the next boot opens it. The accepted answer's
 * operationId rides the SAME lifecycle (`readOperationStatus`).
 */
export function startFirstUseCopyOperation(input: FirstUseCopyInput): string {
	const operationId = randomUUID();
	const record: DataDirectoryOperationRecord = {
		operationId,
		action: "move",
		target: input.target,
		activeLocation: input.sourceDataDir,
		bytesTotal: null,
		leftBehindBackups: [],
		filesDone: 0,
		bytesDone: 0,
		settled: null,
	};
	operations.set(operationId, record);
	void runFirstUseCopy(record, input, operationId);
	return operationId;
}

/** The first-use copy's detached runner — every settle path computed,
 *  never thrown (the registry's own header rule). */
async function runFirstUseCopy(record: DataDirectoryOperationRecord, input: FirstUseCopyInput, operationId: string): Promise<void> {
	try {
		const result = await runCopyOperation({
			mode: "same-pc",
			sourceDataDir: input.sourceDataDir,
			liveDbPath: input.liveDbPath,
			target: input.target,
			preview: input.preview,
			inspection: input.inspection,
			operationId,
			settingsFile: input.settingsFile,
			serverBusy: input.serverBusy,
			updateInFlight: input.updateInFlight,
			statFree: input.statFree,
			streamFile: input.streamFile,
			onFileStreamed: progressOf(record),
		});
		if (result.status === "refused") {
			await settleRefused(record, refusalOfCopyRefusal(result, record.target));
			return;
		}
		if (result.status === "cancelled") {
			settle(record, { status: "stopped", action: "move" });
			return;
		}
		// The copy stands published — the first-use completion records it as
		// THIS install's library (a same-PC copy's own staging refused for a
		// missing record; the journal's `staging-refused` row is expected
		// here, the record write below is the tail that matters).
		try {
			await runFirstUseTransaction(input.settingsFile, result.target);
		} catch (error) {
			if (error instanceof DataLocationRefusedError) {
				await settleRefused(record, refusalOfLocationWriteRefusal(error));
				return;
			}
			if (isStagingConflict(error) && error.details?.reason === "newer_stamp_unreadable") {
				await settleRefused(record, { code: "newer_stamp_unreadable" });
				return;
			}
			throw error;
		}
		settle(record, {
			status: "completed",
			action: "move",
			filesCopied: result.filesCopied,
			bytesCopied: result.bytesCopied,
			activeLocation: record.activeLocation,
			pendingLocation: result.target,
			// The first-use copy published the library's new folder — the same
			// open-copy fact as the move lifecycle's completed arm.
			publishedLocation: result.target,
			pendingChoiceRefusal: null,
			leftBehindBackups: [],
			restartRequired: true,
		});
	} catch (error) {
		const storageRefusal = inspectionStorageRefusal(error);
		if (storageRefusal !== null) {
			await settleRefused(record, storageRefusal);
			return;
		}
		settleUnexpected(record, error);
	}
}
