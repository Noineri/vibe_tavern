/**
 * The copy operation's journal and reservation (DS-7 of the
 * data-directory switch plan) — the ONE durable state a copy operation
 * persists at each of its boundaries, in a PRIVATE OPERATION DIRECTORY
 * beside the target on the destination volume, and the ONE claim that
 * reserves a target against concurrent use and publication. "No lock or
 * single-writer guard exists anywhere" (the plan's own finding, recorded
 * in its log); this module is what the plan says is built here: the
 * reservation a second installation pointed at the same library is
 * refused by, and the operation state an interrupted copy is recovered
 * from.
 *
 * WHY THE DIRECTORY IS TARGET-KEYED: the operation directory is
 * `<parent of the target>/.vibe-tavern-copy-<basename of the target>` —
 * the same parent and the same basename ARE the same target, so two
 * operations, in one process or two, resolve the one directory and the
 * second finds the first's journal there. The operation stages its tree
 * in `<operation dir>/staging/`, which is on the destination volume by
 * construction — the publication rename is a same-volume move and the
 * source is never renamed at all (the plan's "never rename the original
 * across drives" holds structurally).
 *
 * The journal IS the reservation: a journal that exists names the
 * operation (`operationId`, a UUID) that claimed the target, the instant
 * it claimed it, and the process that holds it — the facts a refused
 * second operation carries, and the facts a resumed run (the same
 * operationId, read back from the selection record's pending choice —
 * DS-8's restart retry) re-claims its own material by. The claim is
 * idempotent for its own operation and a typed refusal for any other:
 * `reserved`, with the holder's facts. An UNIDENTIFIABLE journal — a file
 * that exists but will not parse — is refused the same way and never
 * overwritten or cleaned: "clean only positively identified
 * operation-owned files" (the plan's line), and a claim a process cannot
 * read is a claim it cannot prove is its own.
 *
 * The read follows the marker reader's discipline (selection-store.ts's
 * contract, pending-restore-marker-live.ts's precedent): the disk's
 * truth, never a throw for any file content or read error, with
 * `missing`, `rejected` (with a stable reason) and `ok` as the three
 * answers. The writes go through the ONE atomic write
 * (`writeFileAtomic` from `@vibe-tavern/db`) with the selection store's
 * ONE temp-name derivation (`selectionTempPath` — beside the target,
 * unique per write), so a crash mid-write leaves the previous journal or
 * no journal, never a half one.
 *
 * The phases are the operation's own boundaries — each records what has
 * already become durable, so an interruption at ANY boundary leaves a
 * journal the recovery (DS-8's resume; a manual retry) can read and act
 * on: `claimed` (the reservation holds, nothing copied), `program-staged`
 * (a portable composition's first movement answered — the verified
 * program is in staging, DS-10's boundary, never the copy operation's
 * own), `data-staged` (the composition's second movement answered — the
 * copied library and the package's own selection record stand in the same
 * staging, DS-10 part 2's boundary), `rechecked`
 * (the identities and the room answered), `snapshotted` (the DB snapshot
 * is in staging), `streamed` (every walked file is in staging),
 * `verified` (counts, sizes and digests answered), `publishing` (the
 * durable INTENT — the rename is about to run; a crash inside this
 * window leaves a journal that says the target may or may not hold the
 * tree, and the recovery re-derives from the files, exactly the
 * pending-restore swap's discipline), `published` (the rename landed —
 * the target holds the verified library), and the staging tail
 * `choice-staged` / `staging-refused` (the switch's pending choice
 * state, DS-8's apply reads it from the selection record, not from
 * here).
 */

import { mkdir, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { conflict, validation } from "../../shared/errors.js";
import { writeFileAtomic } from "@vibe-tavern/db";
import { selectionTempPath, UUID_PATTERN } from "../../server/data-directory/selection-store.js";

export const COPY_JOURNAL_FORMAT_VERSION = 1;

/** The operation directory's name prefix — target-keyed (see the module
 *  header): `<parent>/.vibe-tavern-copy-<basename of the target>`. */
export const COPY_OPERATION_DIR_PREFIX = ".vibe-tavern-copy-";

/** The staged tree's root inside the operation directory. */
export const COPY_STAGING_DIR_NAME = "staging";

/** The journal file's name inside the operation directory. */
export const COPY_JOURNAL_FILENAME = "journal.json";

/** The boundaries a copy operation persists — see the module header for
 *  what each phase says has become durable. `program-staged` and
 *  `data-staged` are the portable composition's own boundaries (DS-10,
 *  portable-package.ts and portable-package-data.ts): its staging holds
 *  the verified program, then the copied library with the package's own
 *  selection record; the copy operation itself never records them, and
 *  neither is a published phase. */
export type CopyOperationPhase =
	| "claimed"
	| "program-staged"
	| "data-staged"
	| "rechecked"
	| "snapshotted"
	| "streamed"
	| "verified"
	| "publishing"
	| "published"
	| "choice-staged"
	| "staging-refused";

/** The phases at or past the publication boundary — the phases that say the
 *  target already holds this operation's verified library. ONE list, three
 *  readers (the operation's own resume guard, its cleanup tail, and DS-8's
 *  boot apply in server/data-directory/switch-activation.ts): the third
 *  reader extracted the constant so no hand-written list can drift from the
 *  others. */
export const PUBLISHED_COPY_PHASES: readonly CopyOperationPhase[] = ["published", "choice-staged", "staging-refused"];

/** Whether a phase is at or past the publication boundary — the ONE
 *  derivation over {@link PUBLISHED_COPY_PHASES}. */
export function isPublishedCopyPhase(phase: CopyOperationPhase): boolean {
	// `includes` wants the wide element type: the one legal widening of the
	// const-asserted array (a supertype read — `as any` is never the tool),
	// the same derivation guard location-policy.ts's isManagedInstallKind
	// uses, so adding a phase to the list follows here without a second
	// copy.
	return (PUBLISHED_COPY_PHASES as readonly CopyOperationPhase[]).includes(phase);
}

/** The durable operation state — the reservation's facts plus the
 *  boundary facts the operation records as it runs. Paths and identity
 *  facts only: never a credential, never a key. */
export interface CopyJournal {
	readonly formatVersion: typeof COPY_JOURNAL_FORMAT_VERSION;
	/** The claiming operation's UUID — the selection record's pending
	 *  choice carries the same one (stagePendingChoice is
	 *  operation-scoped), so a resumed run re-claims its own material. */
	readonly operationId: string;
	/** The target, as the REAL resolved absolute path (the inspection's
	 *  `real` answer — the same spelling every comparison and the record
	 *  persist). */
	readonly target: string;
	/** ISO-8601 UTC instant of the claim. */
	readonly claimedAt: string;
	/** The claiming process's PID — a fact the refusal carries; liveness
	 *  of a foreign PID is never probed (a crashed operation's recovery
	 *  is the resume's, DS-8's, never a guess from here). */
	readonly pid: number;
	readonly phase: CopyOperationPhase;
	/** Boundary facts, recorded by phase (absent until their boundary
	 *  runs): the walk's own accounting, the staged snapshot's digest,
	 *  the publication instant, and the published library's identity
	 *  token (read from the copied library's stamp — the corrections'
	 *  line: the confirmed identity handed to the apply is the copied
	 *  library's, and the stamp rides the copy). */
	readonly filesWalked?: number;
	readonly walkedBytes?: number;
	readonly snapshotSha256?: string;
	readonly publishedAt?: string;
	readonly libraryToken?: string;
}

/** Why a journal that exists was refused — a stable code, the marker
 *  reader's discipline. */
export type CopyJournalRejectionReason = "unreadable" | "malformed" | "unsupported_version" | "newer_version";

export type CopyJournalRead =
	| { readonly status: "missing" }
	| { readonly status: "rejected"; readonly reason: CopyJournalRejectionReason; readonly detail: string }
	| { readonly status: "ok"; readonly journal: CopyJournal };

const PHASES: readonly CopyOperationPhase[] = [
	"claimed",
	// The portable composition's boundaries (DS-10): the copy operation's
	// own sequence never crosses them; the parse list owns every phase this
	// build can read, so the composition's journals validate like the
	// copy's.
	"program-staged",
	"data-staged",
	"rechecked",
	"snapshotted",
	"streamed",
	"verified",
	"publishing",
	"published",
	"choice-staged",
	"staging-refused",
];

function isJsonObject(raw: unknown): raw is Record<string, unknown> {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw);
}

/** Validate untrusted journal JSON — the selection record's own
 *  discipline: the version is judged before the shape, a newer version
 *  is a newer Vibe Tavern's journal refused as such, and the required
 *  facts (a UUID operation, an absolute target, a known phase) are
 *  strict, so a hand-edited or torn file is data, never a crash. */
export function parseCopyJournal(raw: unknown): { ok: true; journal: CopyJournal } | { ok: false; reason: CopyJournalRejectionReason; detail: string } {
	if (!isJsonObject(raw)) return { ok: false, reason: "malformed", detail: "a copy journal is a JSON object" };
	const formatVersion = raw["formatVersion"];
	if (typeof formatVersion !== "number" || !Number.isInteger(formatVersion)) {
		return { ok: false, reason: "malformed", detail: "formatVersion must be an integer" };
	}
	if (formatVersion > COPY_JOURNAL_FORMAT_VERSION) {
		return { ok: false, reason: "newer_version", detail: `formatVersion ${formatVersion} was written by a newer Vibe Tavern` };
	}
	if (formatVersion !== COPY_JOURNAL_FORMAT_VERSION) {
		return { ok: false, reason: "unsupported_version", detail: `formatVersion ${formatVersion} is not a copy journal this build reads (supported: ${COPY_JOURNAL_FORMAT_VERSION})` };
	}
	const operationId = raw["operationId"];
	if (typeof operationId !== "string" || !UUID_PATTERN.test(operationId)) {
		return { ok: false, reason: "malformed", detail: "operationId must be a UUID" };
	}
	const target = raw["target"];
	if (typeof target !== "string" || target.length === 0 || !isAbsolute(target)) {
		return { ok: false, reason: "malformed", detail: "target must be a non-empty absolute path" };
	}
	const claimedAt = raw["claimedAt"];
	if (typeof claimedAt !== "string" || Number.isNaN(Date.parse(claimedAt))) {
		return { ok: false, reason: "malformed", detail: "claimedAt must be a parseable instant" };
	}
	const pid = raw["pid"];
	if (typeof pid !== "number" || !Number.isInteger(pid)) {
		return { ok: false, reason: "malformed", detail: "pid must be an integer" };
	}
	const phase = raw["phase"];
	if (typeof phase !== "string" || !PHASES.includes(phase as CopyOperationPhase)) {
		return { ok: false, reason: "malformed", detail: `phase must be one of ${PHASES.join(", ")}` };
	}
	const optionalNumber = (name: string): number | undefined => {
		const value = raw[name];
		if (value === undefined) return undefined;
		return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
	};
	return {
		ok: true,
		journal: {
			formatVersion: COPY_JOURNAL_FORMAT_VERSION,
			operationId,
			target: resolve(target),
			claimedAt,
			pid,
			phase: phase as CopyOperationPhase,
			...(optionalNumber("filesWalked") !== undefined ? { filesWalked: optionalNumber("filesWalked") } : {}),
			...(optionalNumber("walkedBytes") !== undefined ? { walkedBytes: optionalNumber("walkedBytes") } : {}),
			...(typeof raw["snapshotSha256"] === "string" ? { snapshotSha256: raw["snapshotSha256"] } : {}),
			...(typeof raw["publishedAt"] === "string" && !Number.isNaN(Date.parse(raw["publishedAt"])) ? { publishedAt: raw["publishedAt"] } : {}),
			...(typeof raw["libraryToken"] === "string" && UUID_PATTERN.test(raw["libraryToken"]) ? { libraryToken: raw["libraryToken"] } : {}),
		},
	};
}

// ─── The paths ────────────────────────────────────────────────────────────────

function assertAbsoluteTarget(target: string): void {
	if (target.length === 0 || !isAbsolute(target)) {
		throw validation("a copy operation's target must be an absolute path", {
			reason: "target_not_absolute",
			target,
		});
	}
}

/** The operation directory — target-keyed (the module header's rule): the
 *  target's parent plus `.vibe-tavern-copy-<basename>`. */
export function copyOperationDir(target: string): string {
	assertAbsoluteTarget(target);
	return join(dirname(resolve(target)), `${COPY_OPERATION_DIR_PREFIX}${basename(resolve(target))}`);
}

/** Every path the operation owns — the directory, its journal and the
 *  staging root inside it. */
export function copyOperationPaths(target: string): {
	readonly dir: string;
	readonly journal: string;
	readonly staging: string;
} {
	const dir = copyOperationDir(target);
	return { dir, journal: join(dir, COPY_JOURNAL_FILENAME), staging: join(dir, COPY_STAGING_DIR_NAME) };
}

// ─── The read ─────────────────────────────────────────────────────────────────

/** The disk's truth for the target's journal — never a throw for any
 *  file content or read error (the marker reader's discipline). */
export async function readCopyJournal(target: string): Promise<CopyJournalRead> {
	const { journal: journalPath } = copyOperationPaths(target);
	if (!(await stat(journalPath).then(() => true, () => false))) return { status: "missing" };
	const raw = await Bun.file(journalPath).text().catch(() => null);
	if (raw === null) return { status: "rejected", reason: "unreadable", detail: "the journal file exists but its bytes cannot be read" };
	let parsedJson: unknown;
	try {
		parsedJson = JSON.parse(raw);
	} catch (error) {
		return { status: "rejected", reason: "malformed", detail: `the journal is not JSON (${(error as Error).message})` };
	}
	const parsed = parseCopyJournal(parsedJson);
	if (!parsed.ok) return { status: "rejected", reason: parsed.reason, detail: parsed.detail };
	return { status: "ok", journal: parsed.journal };
}

// ─── The claim ───────────────────────────────────────────────────────────────

/** The claim's answer — a typed value, never a throw: the operation maps
 *  it into its own result union. `reserved` carries the holder's facts
 *  (the corrections' rule: facts and codes, wave 4 owns the sentence). */
export type CopyClaim =
	| { readonly status: "claimed"; readonly journal: CopyJournal }
	| { readonly status: "reclaimed"; readonly journal: CopyJournal }
	| {
			readonly status: "reserved";
			readonly reason: "held_by_other_operation" | "unidentifiable_journal";
			readonly holderOperationId?: string;
			readonly holderClaimedAt?: string;
			readonly holderPid?: number;
			readonly detail: string;
	  };

/**
 * Claim the target for an operation — the reservation itself. Creates
 * the operation directory (and the target's parent chain with it — the
 * preview may have answered a not-yet-existing target under a creatable
 * parent) and writes the initial journal, or answers a typed value:
 * `reclaimed` when THIS operation's journal already stands (a resume —
 * the existing journal is returned untouched, so a recovery reading a
 * `published` phase never loses the fact to a fresh claim), `reserved`
 * when another operation holds the target or a journal exists that this
 * build cannot identify (never overwritten, never cleaned).
 */
export async function claimCopyOperation(target: string, input: { operationId: string; now?: () => Date }): Promise<CopyClaim> {
	assertAbsoluteTarget(target);
	if (!UUID_PATTERN.test(input.operationId)) {
		throw validation("a copy operation's ID must be a UUID", {
			reason: "invalid_operation_id",
			operationId: input.operationId,
		});
	}
	const { dir, journal: journalPath } = copyOperationPaths(target);
	const existing = await readCopyJournal(target);
	if (existing.status === "rejected") {
		return {
			status: "reserved",
			reason: "unidentifiable_journal",
			detail: `a journal exists beside the target but cannot be identified (${existing.reason}: ${existing.detail}) — it is never overwritten or cleaned`,
		};
	}
	if (existing.status === "ok") {
		if (existing.journal.operationId === input.operationId) {
			// The resume path: the operation's own material, returned as it
			// stands — the phase the recovery reads is the phase it finds.
			return { status: "reclaimed", journal: existing.journal };
		}
		return {
			status: "reserved",
			reason: "held_by_other_operation",
			holderOperationId: existing.journal.operationId,
			holderClaimedAt: existing.journal.claimedAt,
			holderPid: existing.journal.pid,
			detail: `the target is reserved by operation ${existing.journal.operationId} (claimed ${existing.journal.claimedAt}, pid ${existing.journal.pid})`,
		};
	}
	const journal: CopyJournal = {
		formatVersion: COPY_JOURNAL_FORMAT_VERSION,
		operationId: input.operationId,
		target: resolve(target),
		claimedAt: (input.now ?? (() => new Date()))().toISOString(),
		pid: process.pid,
		phase: "claimed",
	};
	await mkdir(dir, { recursive: true });
	await writeFileAtomic(selectionTempPath(journalPath), journalPath, `${JSON.stringify(journal, null, 2)}\n`);
	return { status: "claimed", journal };
}

// ─── The phase record ────────────────────────────────────────────────────────

/**
 * Record a boundary: merge the update's facts into the journal and write
 * it atomically. Only the holder may record — a journal that names
 * another operation (or none) is a foreign file this call refuses to
 * touch, loudly: the reservation's single-writer contract, enforced at
 * the write the same way the claim enforces it at the read.
 */
export async function recordCopyPhase(target: string, operationId: string, update: Partial<CopyJournal> & { readonly phase: CopyOperationPhase }): Promise<CopyJournal> {
	assertAbsoluteTarget(target);
	const { journal: journalPath } = copyOperationPaths(target);
	const existing = await readCopyJournal(target);
	if (existing.status !== "ok") {
		throw conflict("a copy phase can only be recorded over this operation's own journal", {
			reason: "journal_missing_or_unidentifiable",
			operationId,
			journalStatus: existing.status,
		});
	}
	if (existing.journal.operationId !== operationId) {
		throw conflict("the copy journal belongs to another operation; its phases are never recorded by this one", {
			reason: "journal_operation_mismatch",
			holderOperationId: existing.journal.operationId,
			requestedOperationId: operationId,
		});
	}
	const updated: CopyJournal = { ...existing.journal, ...update, operationId, target: existing.journal.target };
	await writeFileAtomic(selectionTempPath(journalPath), journalPath, `${JSON.stringify(updated, null, 2)}\n`);
	return updated;
}

// ─── The release ──────────────────────────────────────────────────────────────

/** The release's answer — a typed value. */
export type CopyRelease =
	| { readonly status: "released" }
	| { readonly status: "absent" }
	| { readonly status: "foreign"; readonly holderOperationId?: string; readonly detail: string };

/**
 * Release the reservation and clean the operation directory — ONLY
 * positively identified operation-owned files (the plan's line): the
 * journal must name THIS operation, and then everything inside the
 * directory is this operation's own (the journal, the staging tree, the
 * atomic writes' temps). A missing journal is already-clean (absent); a
 * journal that names another operation or cannot be identified is never
 * removed — the typed refusal says whose it is.
 */
export async function releaseCopyOperation(target: string, operationId: string): Promise<CopyRelease> {
	assertAbsoluteTarget(target);
	const { dir } = copyOperationPaths(target);
	const existing = await readCopyJournal(target);
	if (existing.status === "missing") return { status: "absent" };
	if (existing.status === "rejected") {
		return {
			status: "foreign",
			detail: `a journal exists beside the target but cannot be identified (${existing.reason}: ${existing.detail}) — the directory is never removed`,
		};
	}
	if (existing.journal.operationId !== operationId) {
		return {
			status: "foreign",
			holderOperationId: existing.journal.operationId,
			detail: `the operation directory is held by operation ${existing.journal.operationId} — it is never removed by this one`,
		};
	}
	await rm(dir, { recursive: true, force: true });
	return { status: "released" };
}
