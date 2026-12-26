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
 *     `data/` (the portable copy's library half) into the same staging.
 *   - part 3: the combined verification and the publication, with the
 *     source's invariants (the source stays on its current library with no
 *     pending switch, whatever channel created the copy).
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
 * beside an active composition — is the composition frame's completion
 * (parts 2–3 wire the frame whole, when the drain the data half needs
 * joins the same admission); the process guard here is this module's own
 * movements' one-at-a-time, plus the journal that holds the target
 * against every other holder.
 *
 * The answer carries facts and stable reason codes, never a sentence the
 * user reads (the copy family's precedent, copy-inventory.ts; wave 4
 * owns every text). The only throws are the loud input validations and
 * the staging boundary's named `Storage` refusals (the room ask — OF-1's
 * discipline, thrown for the caller to map).
 */

import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { validation } from "../../shared/errors.js";
import { getRestoreHold, type RestoreHoldState } from "../backup/restore-hold.js";
import { assertStagingRoom, STAGING_SPACE_MARGIN_BYTES, type StatFreeBytes } from "../backup/storage-errors.js";
import { COPY_IN_PROGRESS, getActiveCopyOperation } from "./copy-operation.js";
import { streamFileToFile } from "./copy-stream.js";
import {
	claimCopyOperation,
	copyOperationPaths,
	isPublishedCopyPhase,
	readCopyJournal,
	recordCopyPhase,
	releaseCopyOperation,
	type CopyClaim,
} from "./copy-journal.js";
import {
	verifyWindowsPayloadInventory,
	type WindowsPayloadInventory,
	type WindowsPayloadRefusal,
} from "./windows-payload-inventory.js";
import {
	verifyShippedWindowsPayload,
	writeWindowsPayloadManifest,
	type ShippedWindowsPayloadVerification,
} from "./windows-payload-manifest.js";

// ─── The process's one composition movement at a time ────────────────────────

interface ActivePortableComposition {
	readonly operationId: string;
	readonly target: string;
}

let activeComposition: ActivePortableComposition | null = null;

/** What the frame's later movements read: the running movement's operation
 *  and target, or null when none is active. The composition frame's
 *  completion (parts 2–3) is what makes this answer visible to the copy
 *  operation's own admission — see the module header's coordination note. */
export function getActivePortableComposition(): { readonly operationId: string; readonly target: string } | null {
	return activeComposition === null ? null : { operationId: activeComposition.operationId, target: activeComposition.target };
}

/** Test seam — the guard is process-global on purpose, so every test file
 *  that runs a movement resets it in `afterAll` (the copy operation's own
 *  discipline). */
export function __resetPortableCompositionForTests(): void {
	activeComposition = null;
}

/** The frame's later movements (portable-package-data.ts, then the
 *  publication) claim the SAME process slot through this pair — ONE
 *  composition at a time in the process across every movement, never a
 *  second guard beside this module's own. The admission check and the
 *  claim are the caller's own same-tick block (no await between them),
 *  exactly the way this module's movement does it. */
export function beginPortableCompositionMovement(operationId: string, target: string): void {
	activeComposition = { operationId, target };
}

/** Release the slot — the movement's finally tail, refusal and answer
 *  alike; the composition's durable state is the held journal, never the
 *  process. */
export function endPortableCompositionMovement(): void {
	activeComposition = null;
}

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
	if (activeComposition !== null) {
		return refused(COPY_IN_PROGRESS, `a portable composition movement is already running in this process (operation ${activeComposition.operationId})`);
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
	activeComposition = { operationId: input.operationId, target };
	const operationId = input.operationId;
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
		activeComposition = null;
	}
}
