/**
 * The portable package composition (DS-10 of the data-directory switch plan,
 * part 1) — the movement that composes the NEW DEDICATED package directory
 * and stages the program into it: the plan's "Compose a new dedicated
 * package directory using DS-7 with the portable inventory (DS-9) and the
 * verified local Windows executable and runtime resources".
 *
 * THE SHAPE, the plan's own sentence: the program, a relative portable
 * selection and initialized `data/` stage TOGETHER into one staging tree,
 * and the package publishes only after the combined verification succeeds.
 * This module is that composition's first movement; the parts land as
 * sequential commits of the same unit:
 *   - part 1 (here): reserve the target, verify the local program, stage
 *     the program, verify the staged program.
 *   - part 2: stage the relative portable selection and the initialized
 *     `data/` (the portable copy's library half) into the same staging
 *     (portable-package-data.ts).
 *   - part 3 (the publication, the movement below): the combined
 *     verification and the rename into the target — the composition's
 *     completion, with the source's invariants (the source stays on its
 *     current library with no pending switch, whatever channel created the
 *     copy) and the published answer's own facts: the launch location and
 *     the independent-copy explanation's stable codes (the plan's line
 *     117), each standing for one owner-agreed sentence in wave 4's
 *     ui-texts.json.
 * The claim and the journal therefore STAY HELD between movements: a
 * movement that answers `staged` has released nothing — the operation
 * directory beside the target is the composition's durable state, and the
 * publication (part 3) is what releases it.
 *
 * THE SOURCE is the local Windows installation's program directory — the
 * folder the running executable sits in — verified through the shipped
 * payload manifest (`verifyShippedWindowsPayload`, DS-9 part 3's reader;
 * its own header names this composition as its portable-copy consumer).
 * The manifest is the ground truth the distribution provably ran with: a
 * tree that no longer matches it (a quarantined resource, a file replaced
 * from another build) or a manifest that is itself gone, unreadable or
 * malformed refuses the composition with the check's own typed facts — an
 * unverifiable program is never staged, never shipped.
 *
 * THE PROGRAM that lands is the DS-9 inventory's ENUMERATION, never a
 * mirror: the executable and the `web/`, `tokenizers/`, `drizzle/` and
 * `prompts/` trees, nothing else — so the installer marker, the
 * uninstaller, the updater's scratch (`.old`, `.next`, `.update-pending`),
 * the host's settings, the data root with the fresh-install seed and every
 * prior copy stay outside the package by construction ("never recursively
 * copy Program Files" holds structurally: what lands is the list). Every
 * entry streams through DS-7's bounded-memory path (copy-stream.ts) with
 * its digest compared against the verified inventory entry as it moves,
 * and the staged tree then answers the inventory's own verification
 * (`verifyWindowsPayloadInventory`) — the staged program is byte-equal to
 * the source the manifest vouched for, the executable included. The
 * verified inventory is then written beside the staged payload as the
 * package's own shipped manifest (DS-9 part 3's discipline: after the
 * verification, so the file is exactly the inventory that passed) — the
 * copy is a distribution in its own right, checkable on another PC the
 * same way this composition checked its source.
 *
 * THE RESERVATION is DS-7's, reused as the ONE guard (never a second lock,
 * the corrections' rule): the target-keyed journal claims the package
 * directory before anything is staged, and a second composition — this
 * process's or another installation's — finds the journal and is refused
 * with the holder's facts. A journal that names THIS operation reclaims
 * its own material: at phase `claimed` (an interrupted movement, nothing
 * durable recorded) the stale staging is cleared — positively identified
 * operation-owned material — and the movement re-runs clean; at any later
 * phase (a published package, or the data movements' own boundaries) the
 * re-run is refused — the resume is the recovery's (part 3), never a blind
 * re-stage over material the journal says already stands.
 *
 * THE COORDINATION the program movement needs: nothing starts beside the
 * backup plan's exclusive boundary (the restore hold), beside a running
 * self-update (the executable this movement stages is the updater's swap
 * target), or beside another copy-family operation in this process. The
 * source KEEPS SERVING (the plan's line: the source stays on its current
 * library; the source remains active) — the portable family never drains
 * the source's writers and never holds the write-refusing middleware: its
 * library half is a consistent snapshot (part 2), not a drained moment.
 * The reverse direction — a library copy operation refusing to start
 * beside an active composition — is wired with the frame whole: the
 * process slot lives in its own leaf (portable-composition-guard.ts) that
 * both directions read, so no module cycle closes (the copy operation
 * imports this module); the process guard here is this module's own
 * movements' one-at-a-time, plus the journal that holds the target
 * against every other holder.
 *
 * The answer carries facts and stable reason codes, never a sentence the
 * user reads (the copy family's precedent, copy-inventory.ts; wave 4
 * owns every text). The only throws are the loud input validations and
 * the staging boundary's named `Storage` refusals (the room ask — OF-1's
 * discipline, thrown for the caller to map).
 */

import { mkdir, rm, rmdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { validation } from "../../shared/errors.js";
import { renameWithRetry } from "@vibe-tavern/db";
import { getRestoreHold, type RestoreHoldState } from "../backup/restore-hold.js";
import { assertStagingRoom, STAGING_SPACE_MARGIN_BYTES, type StatFreeBytes } from "../backup/storage-errors.js";
import { COPY_IN_PROGRESS, getActiveCopyOperation } from "./copy-operation.js";
import { checkStagedDatabase } from "./copy-db-check.js";
import { digestFile, streamFileToFile } from "./copy-stream.js";
import { beginPortableCompositionMovement, endPortableCompositionMovement, getActivePortableComposition } from "./portable-composition-guard.js";
import {
	claimCopyOperation,
	copyOperationPaths,
	isPublishedCopyPhase,
	readCopyJournal,
	recordCopyPhase,
	releaseCopyOperation,
	type CopyClaim,
	type CopyJournal,
	type CopyJournalRead,
} from "./copy-journal.js";
import { publicationRenameOccupiedDetail, readTargetOccupancy, targetOccupiedDetail, TARGET_NOT_DIRECTORY_DETAIL } from "./target-occupancy.js";
import {
	verifyWindowsPayloadInventory,
	WINDOWS_EXECUTABLE_NAME,
	type WindowsPayloadInventory,
	type WindowsPayloadRefusal,
} from "./windows-payload-inventory.js";
import {
	readLocationSelection,
	type LibraryIdentity,
} from "../../server/data-directory/selection-store.js";
import { ZIP_SETTINGS_FILENAME } from "../../server/data-directory/location-policy.js";
import {
	verifyShippedWindowsPayload,
	writeWindowsPayloadManifest,
	type ShippedWindowsPayloadVerification,
} from "./windows-payload-manifest.js";

// ─── The process's one composition movement at a time ────────────────────────

// The slot itself lives in its own leaf (portable-composition-guard.ts)
// since the reverse direction joined: copy-operation.ts reads it without a
// module cycle. Re-exported here so the family's consumers keep their one
// import site — the leaf is the ONE home, never a second derivation.
export {
	beginPortableCompositionMovement,
	endPortableCompositionMovement,
	getActivePortableComposition,
	__resetPortableCompositionForTests,
} from "./portable-composition-guard.js";

// ─── The input and the result ────────────────────────────────────────────────

export interface PortableProgramInput {
	/** The local Windows installation's PROGRAM directory — the folder the
	 *  running executable sits in, absolute; verified through its shipped
	 *  payload manifest before anything is staged. */
	readonly programDir: string;
	/** The user's chosen package directory — the new dedicated folder the
	 *  copy composes into, absolute, as the preview resolved it (the REAL
	 *  path is the journal's and every later movement's spelling). */
	readonly target: string;
	/** The composition's UUID — minted by the caller (DS-11's contract
	 *  carries it back on confirmation); the journal names it. */
	readonly operationId: string;
	/** An update in flight (the orchestrator's status, read the same way
	 *  the copy operation reads it). Absent = none. */
	readonly updateInFlight?: () => boolean;
	/** RV-5b's free-space probe seam — the room ask's ONE probe. */
	readonly statFree?: StatFreeBytes;
	/** The stream seam — the pending-restore `rename` seam's shape: a test
	 *  forces a disagreement at a NAMED entry without touching the disk;
	 *  production streams for real (copy-stream.ts). */
	readonly streamFile?: typeof streamFileToFile;
	/** Fires after each entry's stream — the movement's own progress
	 *  boundary; the tests drive staged corruption from here,
	 *  deterministically. */
	readonly onProgramFileStaged?: (relativePath: string, stagedPath: string) => void | Promise<void>;
	readonly log?: (line: string) => void;
}

/** Why the program movement refused — facts and stable reason codes, never
 *  a sentence (the boot's refusal precedent; wave 4 owns every text). */
export type PortableProgramRefusalReason =
	| typeof COPY_IN_PROGRESS
	| "restore_hold_active"
	| "update_in_progress"
	| "target_reserved"
	| "target_occupied"
	| "source_program_refused"
	| "source_program_changed"
	| "staged_program_mismatch";

/** The source's own refusal — the shipped check's typed answer carried as
 *  the composition found it (manifest and inventory families alike). */
export type ShippedProgramRefusal = Extract<ShippedWindowsPayloadVerification, { kind: "refused" }>;

export interface PortableProgramRefused {
	readonly status: "refused";
	readonly reason: PortableProgramRefusalReason;
	/** Developer-facing fact line, never interface copy. */
	readonly detail: string;
	/** `restore_hold_active` — the hold's state. */
	readonly holdState?: RestoreHoldState;
	/** `target_reserved` — the holder's facts. */
	readonly holderOperationId?: string;
	readonly holderClaimedAt?: string;
	readonly holderPid?: number;
	/** `source_program_refused` — the local program's own answer, its codes
	 *  and offenders exactly as the shipped check gave them. */
	readonly source?: ShippedProgramRefusal;
	/** `staged_program_mismatch` — the staged tree's own answer against the
	 *  verified inventory. */
	readonly verification?: WindowsPayloadRefusal;
	/** `source_program_changed` — the entry whose streamed bytes disagreed
	 *  with the verified inventory. */
	readonly path?: string;
}

export interface PortableProgramStaged {
	readonly status: "staged";
	/** The package directory as the journal names it (resolve of the input)
	 *  — the composition's target through every later movement. */
	readonly target: string;
	/** The package's staged root — the operation directory's staging tree
	 *  the selection and library movements (parts 2–3) continue composing
	 *  into. */
	readonly stagingDir: string;
	/** The program files staged — the verified inventory's entry count. */
	readonly filesStaged: number;
	/** The staged program's bytes — the verified inventory's total. */
	readonly bytesStaged: number;
	/** The source's verified inventory — the ground truth the manifest was
	 *  written from and the combined verification (part 3) re-reads. */
	readonly inventory: WindowsPayloadInventory;
	/** Where the shipped manifest landed inside the staging. */
	readonly manifestPath: string;
}

export type PortableProgramResult = PortableProgramStaged | PortableProgramRefused;

// ─── The movement ────────────────────────────────────────────────────────────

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
	reason: PortableProgramRefusalReason,
	detail: string,
	facts: Omit<PortableProgramRefused, "status" | "reason" | "detail"> = {},
): PortableProgramRefused {
	return { status: "refused", reason, detail, ...facts };
}

/**
 * Stage the program into the new dedicated package directory — the
 * composition's first movement: verify the local program against its
 * shipped manifest, reserve the package directory through DS-7's journal,
 * stream the inventory's entries into the staging on the destination
 * volume, verify the staged program against the verified inventory, and
 * write the manifest beside it. The claim STAYS HELD on success (the
 * composition continues into parts 2–3); a refusal or a throw releases
 * only THIS run's fresh claim, never a journal an earlier run left (the
 * recovery's, part 3). The room ask's named `Storage` refusals are THROWN
 * for the caller to map, the staging boundary's ONE discipline.
 */
export async function stagePortableProgram(input: PortableProgramInput): Promise<PortableProgramResult> {
	assertAbsolute("program directory", input.programDir);
	assertAbsolute("target", input.target);
	const programDir = resolve(input.programDir);
	const target = resolve(input.target);

	// ── 1. The admission — one synchronous block, the copy operation's own
	// discipline: no await between the check and the set, so a second
	// movement in the same tick deterministically finds the first.
	const runningComposition = getActivePortableComposition();
	if (runningComposition !== null) {
		return refused(COPY_IN_PROGRESS, `a portable composition movement is already running in this process (operation ${runningComposition.operationId})`);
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
		return refused("update_in_progress", "a self-update is in flight — the executable this movement stages is the updater's swap target");
	}
	const operationId = input.operationId;
	beginPortableCompositionMovement(operationId, target);
	const log = input.log ?? (() => {});

	/** Set only by a FRESH claim — the cleanup tail releases this run's own
	 *  material, never a journal an earlier run left standing. */
	let claimedFresh = false;
	/** The movement's success flag: a staged answer holds the claim for the
	 *  composition's continuation; every other exit releases. */
	let movementFailed = true;

	try {
		const paths = copyOperationPaths(target);
		// ── 2. The source's verification — before anything is claimed or
		// staged: an unverifiable program refuses the composition with the
		// shipped check's own typed facts, and no target is touched.
		const sourceAnswer = await verifyShippedWindowsPayload(programDir);
		if (sourceAnswer.kind === "refused") {
			return refused("source_program_refused", `the local program refused its shipped-payload verification (${sourceAnswer.reason}) — an unverifiable program is never staged`, { source: sourceAnswer });
		}
		const inventory = sourceAnswer.inventory;

		// ── 3. The reservation — DS-7's ONE claim, target-keyed.
		const claim: CopyClaim = await claimCopyOperation(target, { operationId });
		if (claim.status === "reserved") {
			return refused("target_reserved", claim.detail, {
				holderOperationId: claim.holderOperationId,
				holderClaimedAt: claim.holderClaimedAt,
				holderPid: claim.holderPid,
			});
		}
		if (claim.status === "reclaimed") {
			// THIS operation's journal, an interrupted earlier run's state. At
			// the claim's own phase nothing durable is recorded: the stale
			// staging (positively identified — the journal names this
			// operation) is cleared and the movement re-runs clean. At any
			// later phase material the journal says already stands — the
			// data movements', or a published package — and a blind re-stage
			// over it is refused: the resume is the recovery's (part 3).
			if (claim.journal.phase !== "claimed") {
				return refused(
					"target_reserved",
					`the target's journal already stands at phase ${claim.journal.phase} for this operation — the resume is the recovery's, never a re-stage over material that answered`,
					{ holderOperationId: claim.journal.operationId, holderClaimedAt: claim.journal.claimedAt, holderPid: claim.journal.pid },
				);
			}
			await rm(paths.staging, { recursive: true, force: true });
		} else {
			claimedFresh = true;
		}

		// ── DS-7b: the publication's own occupied guard at the composition's
		// entry — a target that came to hold entries between the preview and
		// this movement refuses HERE, before a single program byte is staged
		// (the publication used to be the only ask, so a confirm onto an
		// occupied folder copied the whole package first). The wording is
		// the publication's own, through the ONE read (target-occupancy.ts);
		// the publication keeps its check as the last guard.
		const occupancyAtEntry = await readTargetOccupancy(target);
		if (occupancyAtEntry.kind === "not_directory") {
			return refused("target_occupied", TARGET_NOT_DIRECTORY_DETAIL);
		}
		if (occupancyAtEntry.kind === "occupied") {
			return refused("target_occupied", targetOccupiedDetail(occupancyAtEntry.entryCount));
		}

		// ── 4. The room — the destination volume's ONE ask for the program
		// half (the data half's bytes are the library movement's own ask).
		await assertStagingRoom({
			path: paths.dir,
			requiredBytes: inventory.totalBytes + STAGING_SPACE_MARGIN_BYTES,
			statFree: input.statFree,
		});

		// ── 5. The stream — every inventory entry, bounded memory, the
		// digest compared against the verified inventory as it moves.
		await mkdir(paths.staging, { recursive: true });
		const streamOne = input.streamFile ?? streamFileToFile;
		for (const entry of inventory.entries) {
			const sourcePath = join(programDir, ...entry.path.split("/"));
			const stagedPath = join(paths.staging, ...entry.path.split("/"));
			await mkdir(join(stagedPath, ".."), { recursive: true });
			const digest = await streamOne(sourcePath, stagedPath);
			if (digest.size !== entry.bytes || digest.sha256 !== entry.sha256) {
				return refused("source_program_changed", `${entry.path} streamed ${digest.size} bytes disagreeing with the verified inventory (${entry.bytes} expected) — the source did not hold still`, { path: entry.path });
			}
			await input.onProgramFileStaged?.(entry.path, stagedPath);
		}

		// ── 6. The staged program's verification — the DS-9 inventory over
		// the tree this movement just produced, against the source's own
		// verified inventory: a file that vanished answers partial, bytes
		// that drifted answer mixed-version, each offender with both
		// digests. This is the movement's own boundary — the program half
		// answers equal before the composition continues.
		const stagedAnswer = await verifyWindowsPayloadInventory(paths.staging, inventory);
		if (stagedAnswer.kind === "refused") {
			return refused("staged_program_mismatch", `the staged program refused verification against the source's inventory (${stagedAnswer.reason}) — never carried into the package`, { verification: stagedAnswer });
		}

		// ── 7. The shipped manifest — written AFTER the verification, so
		// the file is exactly the inventory that passed (DS-9 part 3's
		// discipline): the package's own ground truth, checkable on another
		// PC the same way this movement checked its source.
		const manifestPath = await writeWindowsPayloadManifest(paths.staging, inventory);

		await recordCopyPhase(target, operationId, {
			phase: "program-staged",
			filesWalked: inventory.entries.length,
			walkedBytes: inventory.totalBytes,
		});
		log(`[portable] staged the verified program (${inventory.entries.length} file(s), ${inventory.totalBytes} bytes) into ${paths.staging}`);

		movementFailed = false;
		return {
			status: "staged",
			target,
			stagingDir: paths.staging,
			filesStaged: inventory.entries.length,
			bytesStaged: inventory.totalBytes,
			inventory,
			manifestPath,
		};
	} finally {
		// The cleanup tail — refusal and throw alike, never the staged
		// answer: only THIS run's FRESH claim is released (a reclaimed
		// journal is an earlier run's state, the recovery's material), and
		// never past the publication boundary (a published journal is the
		// record, not litter).
		if (claimedFresh && movementFailed) {
			const journal = await readCopyJournal(target);
			if (journal.status === "ok" && journal.journal.operationId === operationId && !isPublishedCopyPhase(journal.journal.phase)) {
				await releaseCopyOperation(target, operationId).catch((error: unknown) => {
					log(`[portable] the interrupted movement's directory could not be released (${error instanceof Error ? error.message : String(error)}) — the journal names it`);
				});
			}
		}
		endPortableCompositionMovement();
	}
}

// ─── The publication (part 3 — the composition's completion) ─────────────────

/** The library database's channel-default name inside the staged tree — the
 *  same probe literal the data movement and the copy operation hold (a
 *  literal, not a second path derivation). */
const LIBRARY_DB_FILENAME = "vibe-tavern.db";

export interface PortablePublicationInput {
	/** The package directory the composition stages into — the same target
	 *  the journal names, absolute. */
	readonly target: string;
	/** The composition's UUID — part 1 minted it; the journal names it. */
	readonly operationId: string;
	/** An update in flight (the orchestrator's status, read the same way the
	 *  earlier movements read it). Absent = none. */
	readonly updateInFlight?: () => boolean;
	readonly log?: (line: string) => void;
}

/** Why the publication refused — facts and stable reason codes, never a
 *  sentence (the family's precedent; wave 4 owns every text). */
export type PortablePublicationRefusalReason =
	| typeof COPY_IN_PROGRESS
	| "restore_hold_active"
	| "update_in_progress"
	| "target_reserved"
	| "data_not_staged"
	| "staged_program_mismatch"
	| "staged_content_mismatch"
	| "db_check_failed"
	| "staged_selection_mismatch"
	| "target_occupied";

export interface PortablePublicationRefused {
	readonly status: "refused";
	readonly reason: PortablePublicationRefusalReason;
	/** Developer-facing fact line, never interface copy. */
	readonly detail: string;
	/** `restore_hold_active` — the hold's state. */
	readonly holdState?: RestoreHoldState;
	/** `target_reserved` — the holder's facts. */
	readonly holderOperationId?: string;
	readonly holderClaimedAt?: string;
	readonly holderPid?: number;
	/** `staged_program_mismatch` — the shipped check's own answer over the
	 *  staging, manifest and inventory families alike, its codes and
	 *  offenders exactly as it gave them. */
	readonly verification?: ShippedProgramRefusal;
	/** The file-level refusals' offender. */
	readonly path?: string;
}

/** The independent-copy explanation's stable fact codes — the plan's line
 *  117 ("finish with the launch location and independent-copy
 *  explanation") over its constraint ("explain that the copy contains
 *  private chats and API keys and that subsequent edits are independent").
 *  Each code stands for ONE sentence the owner agreed — wave 4's
 *  ui-texts.json composes them; the answer carries the codes, never the
 *  sentences (the family's discipline: facts and stable codes, wave 4 owns
 *  every text). */
export const PORTABLE_COPY_EXPLANATION_FACTS = [
	/** The package holds the library's private chats and API keys in plain
	 *  form — ui-texts.json's settings_data_portable_private sentence. */
	"contains_private_chats_and_api_keys",
	/** Subsequent edits diverge: the package's library and the source's
	 *  never sync, and the source's own record never moved —
	 *  settings_data_portable_independent. */
	"subsequent_edits_independent",
] as const;
export type PortableCopyExplanationFact = (typeof PORTABLE_COPY_EXPLANATION_FACTS)[number];

export interface PortablePackagePublished {
	readonly status: "published";
	/** The launch location — the package directory the copy stands at (the
	 *  plan's line: the answer finishes with the launch location; wave 4's
	 *  agreed sentence composes it with the program name). */
	readonly target: string;
	/** The package's own data directory — the record's active location. */
	readonly dataDir: string;
	/** The program the user launches — the executable the staged manifest
	 *  vouched for (the combined verification's own answer ground it). */
	readonly programName: string;
	/** The carried library's identity — the staged record's own, read back
	 *  at the combined verification; the journal's `published` phase records
	 *  its token. */
	readonly identity: LibraryIdentity;
	/** ISO-8601 UTC instant of the publication. */
	readonly publishedAt: string;
	/** The independent-copy explanation's fact codes — the plan's line 117:
	 *  the finish explains the copy beside the launch location above. Each
	 *  code stands for one owner-agreed sentence (wave 4's ui-texts.json);
	 *  the answer never carries the sentence itself. */
	readonly explanation: ReadonlyArray<PortableCopyExplanationFact>;
}

export type PortablePublicationResult = PortablePackagePublished | PortablePublicationRefused;

function refusedPublication(
	reason: PortablePublicationRefusalReason,
	detail: string,
	facts: Omit<PortablePublicationRefused, "status" | "reason" | "detail"> = {},
): PortablePublicationRefused {
	return { status: "refused", reason, detail, ...facts };
}

/** The movement's entry guard: the journal must stand at THIS operation's
 *  `data-staged` boundary — both staging movements answered, the claim still
 *  held for the publication. Anything else is named, never guessed: a foreign
 *  journal is another operation's target; every other state (missing,
 *  unidentifiable, an earlier or later phase — including a published package
 *  and the `publishing` window a crash left) is the recovery's, never a
 *  second publication over material that answered. Carries the journal back
 *  on success — the recorded digest is the data half's own reference below. */
function requireDataStaged(read: CopyJournalRead, operationId: string): { readonly journal: CopyJournal } | { readonly refusal: PortablePublicationRefused } {
	if (read.status === "missing") {
		return { refusal: refusedPublication("data_not_staged", "the target's journal does not stand — the composition's data movement has not answered for this target") };
	}
	if (read.status === "rejected") {
		return { refusal: refusedPublication("data_not_staged", `a journal exists beside the target but cannot be identified (${read.reason}: ${read.detail}) — the publication never runs over it`) };
	}
	if (read.journal.operationId !== operationId) {
		return {
			refusal: refusedPublication("target_reserved", `the target is reserved by operation ${read.journal.operationId} (claimed ${read.journal.claimedAt}, pid ${read.journal.pid})`, {
				holderOperationId: read.journal.operationId,
				holderClaimedAt: read.journal.claimedAt,
				holderPid: read.journal.pid,
			}),
		};
	}
	if (read.journal.phase !== "data-staged") {
		return {
			refusal: refusedPublication(
				"data_not_staged",
				`the target's journal already stands at phase ${read.journal.phase} for this operation — the resume is the recovery's, never a second publication over material that answered`,
			),
		};
	}
	return { journal: read.journal };
}

/**
 * Publish the composed package — the frame's completion (the plan's line:
 * "publish the package only after the combined verification succeeds").
 * The combined verification re-reads the WHOLE staged tree through its own
 * ground truths, one gate before the rename: the program against the
 * staging's shipped manifest (the same check another PC runs the package
 * through), the snapshot against the journal's recorded digest and the DB
 * health checks, and the selection record read back as the package's own
 * completed choice. Only then the rename — same volume by construction,
 * never over foreign contents. Every refusal keeps the journal at its
 * `data-staged` boundary (the composition's durable state — the retry
 * re-enters cleanly, the family's discipline), so the durable `publishing`
 * intent is recorded only when the rename is genuinely about to run; the
 * `published` answer releases the operation directory whole and finishes
 * with the launch location and the independent-copy explanation's fact
 * codes (the plan's line 117) — every code stands for one owner-agreed
 * sentence in wave 4's ui-texts.json, never a sentence here. The source is
 * never touched — the composition is not a switch, and the source's record
 * and library stand exactly as the earlier movements left them.
 */
export async function publishPortablePackage(input: PortablePublicationInput): Promise<PortablePublicationResult> {
	assertAbsolute("target", input.target);
	const target = resolve(input.target);
	const operationId = input.operationId;

	// ── 1. The admission — one synchronous block, the family's discipline:
	// no await between the check and the set, so a second movement in the
	// same tick deterministically finds the first.
	const running = getActivePortableComposition();
	if (running !== null) {
		return refusedPublication(COPY_IN_PROGRESS, `a portable composition movement is already running in this process (operation ${running.operationId})`);
	}
	const runningCopy = getActiveCopyOperation();
	if (runningCopy !== null) {
		return refusedPublication(COPY_IN_PROGRESS, `a copy operation is already running in this process (operation ${runningCopy.operationId})`);
	}
	const hold = getRestoreHold();
	if (hold !== "idle") {
		return refusedPublication("restore_hold_active", `the backup plan's exclusive boundary is active (${hold}) — a publication never starts beside it`, { holdState: hold });
	}
	if (input.updateInFlight?.() === true) {
		return refusedPublication("update_in_progress", "a self-update is in flight — the publication never races the updater's swap");
	}
	beginPortableCompositionMovement(operationId, target);
	const log = input.log ?? (() => {});

	try {
		// ── 2. The entry guard — the data movement's answered boundary, the
		// claim part 1 holds for this publication.
		const journalRead = await readCopyJournal(target);
		const guard = requireDataStaged(journalRead, operationId);
		if ("refusal" in guard) return guard.refusal;
		const journal = guard.journal;
		const paths = copyOperationPaths(target);

		// ── 3. The combined verification — both halves and the record, one
		// gate. The program answers the package's own shipped manifest: the
		// copy checks itself exactly the way another PC will check it, so a
		// staged file torn after its movement answered never ships.
		const shippedCheck = await verifyShippedWindowsPayload(paths.staging);
		if (shippedCheck.kind === "refused") {
			return refusedPublication("staged_program_mismatch", `the staged program refused its own shipped manifest (${shippedCheck.reason}) — never published`, { verification: shippedCheck });
		}
		// The data half: the snapshot answers the journal's recorded digest
		// (the data movement's own reference), then the same health checks
		// the family publishes by — the one file the package's boot opens.
		const stagedDbPath = join(paths.staging, "data", LIBRARY_DB_FILENAME);
		const snapshotDigest = await digestFile(stagedDbPath).catch(() => null);
		if (snapshotDigest === null) {
			return refusedPublication("staged_content_mismatch", "the staged snapshot cannot be read at its staged path", { path: LIBRARY_DB_FILENAME });
		}
		if (journal.snapshotSha256 === undefined || snapshotDigest.sha256 !== journal.snapshotSha256) {
			return refusedPublication("staged_content_mismatch", `the staged snapshot's digest disagrees with the data movement's recorded reference (${snapshotDigest.sha256} staged, ${journal.snapshotSha256 ?? "none"} recorded)`, { path: LIBRARY_DB_FILENAME });
		}
		const dbCheck = await checkStagedDatabase(stagedDbPath);
		if (dbCheck !== null) {
			return refusedPublication("db_check_failed", dbCheck.detail, { path: LIBRARY_DB_FILENAME });
		}
		// The selection half: the package's own record, read back as the
		// completed choice naming the PUBLISHED package's data directory —
		// the launch location the carried library opens on.
		const selectionRead = await readLocationSelection(join(paths.staging, ZIP_SETTINGS_FILENAME));
		if (selectionRead.status !== "ok" || !selectionRead.record.completedInitialization || selectionRead.record.activeLocation !== join(target, "data") || selectionRead.record.pendingChoice !== null) {
			return refusedPublication("staged_selection_mismatch", `the staged selection record does not read back as the package's own completed choice naming ${join(target, "data")} (read answered ${selectionRead.status})`);
		}
		const identity = selectionRead.record.activeIdentity;

		// ── 4. The occupied guard — BEFORE the durable intent: an occupied
		// target is the user's to clear, and the retry must re-enter at this
		// movement's own boundary (the named deviation from the copy
		// operation's one-shot tail, which records `publishing` first — there
		// a refusal releases the whole claim, here the journal at
		// `data-staged` is the composition's standing state). A foreign file
		// that lands in the window after this check answers the rename's own
		// EEXIST/ENOTEMPTY below: the same typed refusal, nothing replaced.
		const occupancyAtPublish = await readTargetOccupancy(target);
		if (occupancyAtPublish.kind === "not_directory") {
			return refusedPublication("target_occupied", TARGET_NOT_DIRECTORY_DETAIL);
		}
		if (occupancyAtPublish.kind === "occupied") {
			return refusedPublication("target_occupied", targetOccupiedDetail(occupancyAtPublish.entryCount));
		}
		if (occupancyAtPublish.kind === "empty") {
			// An empty target directory is the preview's ordinary answer —
			// cleared, and the rename below is the atomic publication.
			await rmdir(target);
		}

		// ── 5. The publication — the durable intent, then the rename.
		// Same volume by construction: the staging is the destination
		// volume's own tree, and the original installation is never renamed
		// at all.
		await recordCopyPhase(target, operationId, { phase: "publishing" });
		try {
			await renameWithRetry(paths.staging, target);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "EEXIST" || code === "ENOTEMPTY" || code === "EPERM" || code === "EACCES") {
				return refusedPublication("target_occupied", publicationRenameOccupiedDetail(code));
			}
			throw error;
		}
		const publishedAt = new Date().toISOString();
		await recordCopyPhase(target, operationId, { phase: "published", publishedAt, libraryToken: identity.libraryToken });

		// ── 6. The release — the published package is its own record; the
		// operation directory beside the target is litter the journal names.
		// A removal that cannot run now never fails the published package.
		await releaseCopyOperation(target, operationId).catch((error: unknown) => {
			log(`[portable] the operation directory could not be released (${error instanceof Error ? error.message : String(error)}) — the journal names it`);
		});
		log(`[portable] published the package to ${target}`);

		return { status: "published", target, dataDir: join(target, "data"), programName: WINDOWS_EXECUTABLE_NAME, identity, publishedAt, explanation: PORTABLE_COPY_EXPLANATION_FACTS };
	} finally {
		// The slot is the process's, never the composition's durable state:
		// refusal and answer alike release it; the journal stands exactly as
		// this movement left it (held at `data-staged` by every refusal,
		// released by the published answer).
		endPortableCompositionMovement();
	}
}
