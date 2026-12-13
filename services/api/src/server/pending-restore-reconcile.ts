/**
 * The journal's reconciliation (DATA_BACKUP_RESTORE_PLAN wave 9, RV-2) —
 * one cohesive concern, extracted from pending-restore.ts when the durable
 * intent landed (the recorded-outcome, swap-item and merge-media extractions
 * set the precedent).
 *
 * The swap's journal is written as intent, not as hope: each item's `pending`
 * entry is saved BEFORE its first rename, each completed move and each undo
 * is saved as it lands. That still leaves states only a crash can produce —
 * a rename whose journal write never made it — and states other writers
 * leave behind (a staging sweep that deletes the staged copies mid-swap, an
 * old release's appended journal). So the beginning of EVERY run reconciles
 * the journal against the files that are actually there — which of the
 * target, the aside copy and the staged copy holds each item — BEFORE any
 * move or removal, and the rollback undoes each item from its FILES (the
 * mirror of the forward swap's existence logic), never from the journal's
 * word alone.
 *
 * The invariants this module owns:
 *  - {@link normalizeJournalInPlace} — one entry per path (the last wins);
 *    the first release appended several entries per path, and old markers
 *    must keep resuming and swapping.
 *  - {@link reconcileJournal} — rewrites each journaled item's state to what
 *    the files say, and names the items whose swap CANNOT complete (their
 *    staged copy is gone and their state proves the target holds the old
 *    bytes): the caller rolls such a swap back instead of recording `applied`
 *    over a mixed install.
 *  - {@link undoJournalItem} — the file-derived undo of one item: whatever
 *    sits at the target returns to its staged slot, the aside copy (plus DB
 *    sidecars) returns to place. Correct for every entry kind, because it
 *    reads the copies, not the entry.
 *  - {@link unaccountedAsideFiles} — the files the replaced folder holds
 *    that no journal entry names: the clean rollback tail refuses to remove
 *    the folder while any such file exists (it may be the only viable copy).
 */

import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { walkFiles } from "../domain/backup/backup-validator.js";
import { SNAPSHOT_ARCHIVE_NAME } from "../domain/backup/backup-service.js";
import { extractArchive } from "./archive-extract.js";
import { reconcileEvidenceTempRoot, sha256OfFile } from "../domain/backup/upload-staging.js";
import type { AutoBackupLog } from "../domain/backup/auto-backup-service.js";
import { mergeFileOpPaths, type PendingMergeFileOp, type PendingMergeMediaOp, type PendingRestoreJournalEntry } from "../domain/backup/restore-service.js";

/** Sidecars that travel with the DB file, wherever it goes — the forward
 *  swap moves them (pending-restore-swap-item.ts), the undo moves them back
 *  and the clean tail's account guard recognises them (both below). */
export const DB_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;

// ─── Content identity ────────────────────────────────────────────────────────

/** What the completion verification knows of an item's content: the byte
 *  size and the SHA-256 digest — of the file itself, or of a FOLDER's
 *  sorted file manifest (one `path:size:sha256` line per file, digested),
 *  so a merge's entity-folder op verifies by the same two numbers a file
 *  does. Equality of both numbers is the comparison the completion records
 *  `applied` on. */
export interface StagedContentDigest {
	readonly size: number;
	readonly sha256: string;
}

/**
 * Digest any swap item's content — file or folder (a merge's entity-folder
 * op stages and lives as a folder) — into the two verification numbers.
 * Reads bounded slices per file through the ONE file-hash derivation
 * (`sha256OfFile`); folder walks are the validator's sorted walker.
 */
export async function contentDigestOf(absolutePath: string): Promise<StagedContentDigest> {
	const entry = await stat(absolutePath);
	if (entry.isFile()) {
		return { size: entry.size, sha256: await sha256OfFile(absolutePath) };
	}
	const files = await walkFiles(absolutePath);
	const manifest = new Bun.CryptoHasher("sha256");
	let size = 0;
	for (const relativePath of files) {
		const fileAbs = join(absolutePath, ...relativePath.split("/"));
		const fileStat = await stat(fileAbs);
		const fileSha = await sha256OfFile(fileAbs);
		manifest.update(`${relativePath}:${fileStat.size}:${fileSha}\n`);
		size += fileStat.size;
	}
	return { size, sha256: manifest.digest("hex") };
}

/** The fingerprint a journal entry carries, for the verification of an item
 *  this run did not move (a resumed `swapped`/`media-swapped` entry): the
 *  numbers the ORIGINAL run captured before its move. Undefined on entries
 *  without both fields (pre-digest code, consumed-staged resume states). */
export function journalFingerprint(entry: PendingRestoreJournalEntry | undefined): StagedContentDigest | undefined {
	if (entry?.size === undefined || entry?.sha256 === undefined) return undefined;
	return { size: entry.size, sha256: entry.sha256 };
}

// ─── The journal's per-path algebra ──────────────────────────────────────────

/** The entry that names `path`'s current state, or undefined. The journal is
 *  scanned from the end: within one release each path has one entry, but an
 *  OLD marker may carry several — the last entry is the item's latest state. */
export function journalStateOf(
	journal: readonly PendingRestoreJournalEntry[],
	path: string,
): PendingRestoreJournalEntry | undefined {
	for (let index = journal.length - 1; index >= 0; index--) {
		if (journal[index]?.path === path) return journal[index];
	}
	return undefined;
}

/**
 * Replace every entry for `entry.path` with this one entry, at the position
 * of the path's FIRST entry (else appended): the journal's order stays the
 * swap order, so the rollback's reverse walk undoes items in reverse swap
 * order exactly as before.
 */
export function setJournalState(journal: PendingRestoreJournalEntry[], entry: PendingRestoreJournalEntry): void {
	const firstIndex = journal.findIndex((existing) => existing.path === entry.path);
	if (firstIndex === -1) {
		journal.push(entry);
		return;
	}
	let samePathCount = 0;
	for (const existing of journal) {
		if (existing.path === entry.path) samePathCount += 1;
	}
	journal.splice(firstIndex, samePathCount, entry);
}

/**
 * Collapse the journal to ONE entry per path in place (the last entry per
 * path wins, first-appearance order preserved). Old markers carried the
 * first release's appended entries — an item could hold `moved-aside` AND
 * `swapped` — and the reconcile and the rollback below both reason per item.
 */
export function normalizeJournalInPlace(journal: PendingRestoreJournalEntry[]): void {
	const seen = new Set<string>();
	for (let index = journal.length - 1; index >= 0; index--) {
		const entry = journal[index];
		if (entry === undefined) continue;
		if (seen.has(entry.path)) journal.splice(index, 1);
		else seen.add(entry.path);
	}
}

// ─── The reconcile at the start of a run ─────────────────────────────────────

/** Everything the reconcile reads — the hook's gated facts, narrowed to what
 *  the probes need (structural: the hook passes its own). */
export interface ReconcileInput {
	/** The journal, MUTATED in place to the states the files prove. */
	readonly journal: PendingRestoreJournalEntry[];
	readonly stagedItems: readonly string[];
	readonly mediaOps: readonly PendingMergeMediaOp[];
	/** RV-10: the merge's file-only content ops — their items reconcile like
	 *  the media ops' (same journal kinds, same file-derived truth). */
	readonly fileOps: readonly PendingMergeFileOp[];
	readonly dbPath: string;
	readonly scopeRoot: string;
	readonly dataDirAbs: string;
	readonly replacedDirAbs: string;
	/** The restore point's absolute path, or null on a recovery marker — the
	 *  byte evidence for the one ambiguous unjournaled state (see the module
	 *  doc). */
	readonly restorePointPath: string | null;
	/** The hook's injected logger — the best-effort cleanups below report
	 *  their failures through it, never in silence. */
	readonly log: AutoBackupLog;
	readonly exists: (path: string) => Promise<boolean>;
	readonly isFile: (path: string) => Promise<boolean>;
}

/**
 * Reconcile the journal with the files that are actually there, BEFORE any
 * move or removal of the run. Returns the items whose swap cannot complete
 * forward — the caller rolls the swap back and records `rolled-back` instead
 * of ever trusting a completion over them.
 *
 * Per item, the truth the three copies hold:
 *  - no entry: the item was never intended by THIS journal. With a staged
 *    copy the forward swap proceeds as usual. Without one, an aside copy
 *    present proves the forward move happened (only the swap creates aside
 *    copies) — the target holds the new bytes and the item is journaled
 *    `swapped`. With NO copy anywhere but the target, the state is an old
 *    release's unjournaled completion — the fresh-item crash window, where
 *    "already in place" is correct — or an old release's rolled-back item
 *    whose staged copy was since swept, where it is the lie; the restore
 *    point breaks the tie byte-for-byte (see
 *    {@link targetHoldsRestorePointBytes}). No restore point (a recovery
 *    marker) cannot prove either way and resumes forward, the module's
 *    standing contract. A target ABSENT with no staged copy is content
 *    nowhere on disk — unresolvable.
 *  - `swapped`/`media-swapped`: forward holds when the target is present —
 *    unless a staged copy ALSO sits in the extraction with the aside copy
 *    gone: that exact shape is the interrupted rollback whose undo journal
 *    write was lost (the undo moved the new bytes back and the old bytes in),
 *    so the entry is rewritten `rolled-back` and the forward pass re-swaps
 *    from the staged copy. A target ABSENT with a staged copy present is a
 *    rollback killed mid-undo: the entry downgrades to the `pending` intent
 *    and the forward pass completes the item from the copies.
 *  - `rolled-back`: the undo completed. A staged copy present means the
 *    forward swap can simply run again (the entry downgrades to `pending`);
 *    a staged copy GONE (swept, consumed) means the new install can never be
 *    assembled — unresolvable, no matter what stands at the target.
 *  - `pending`/`moved-aside`: the forward swap's existence logic derives the
 *    item's remaining moves from the copies — nothing to rewrite.
 */
export async function reconcileJournal(input: ReconcileInput): Promise<{ readonly unresolvable: readonly string[] }> {
	normalizeJournalInPlace(input.journal);
	const unresolvable = new Set<string>();
	const items: readonly string[] = [
		...input.stagedItems,
		...input.mediaOps.map((op) => `${op.folder}/${op.toName}`),
		...input.fileOps.map((op) => mergeFileOpPaths(op).targetRel),
	];
	// The restore point is extracted AT MOST ONCE per run, and only when the
	// ambiguous unjournaled state actually appears (old-release markers only —
	// a journal this design wrote always names its items' intent).
	const restorePointEvidence: { root: string | null } = { root: null };
	try {
		for (const item of items) {
			const isDb = item === SNAPSHOT_ARCHIVE_NAME;
			const stagedRel = stagedFromOf(input.journal, input.mediaOps, input.fileOps, item);
			const stagedAbs = join(input.scopeRoot, ...stagedRel.split("/"));
			const targetAbs = isDb ? input.dbPath : join(input.dataDirAbs, ...item.split("/"));
			const asideAbs = isDb ? join(input.replacedDirAbs, SNAPSHOT_ARCHIVE_NAME) : join(input.replacedDirAbs, ...item.split("/"));
			const entry = journalStateOf(input.journal, item);
			// Presence, not file-ness, for a merge's op targets (an
			// entity-folder op, a skill FOLDER op): BOTH their staged copies
			// and their live content are FOLDERS, and the state branches below
			// read only whether each side is there. (A theme op's target is a
			// file — the folder-probe answers it the same way.)
			const isMergeOpTarget =
				input.mediaOps.some((op) => `${op.folder}/${op.toName}` === item) ||
				input.fileOps.some((op) => mergeFileOpPaths(op).targetRel === item);
			const stagedPresent = isMergeOpTarget ? await input.exists(stagedAbs) : await input.isFile(stagedAbs);
			const targetPresent = isMergeOpTarget ? await input.exists(targetAbs) : await input.isFile(targetAbs);
			const asidePresent = await input.exists(asideAbs);
			if (entry === undefined) {
				if (stagedPresent) continue; // the forward swap places it as usual
				if (asidePresent) {
					// Only the swap creates an aside copy: the forward move
					// happened, the into-place rename consumed the staged copy,
					// and only the journal write was lost.
					setJournalState(input.journal, { path: item, kind: "swapped" });
					continue;
				}
				if (!targetPresent) {
					// Content nowhere on disk: nothing can place or restore it
					// into the new install (the rollback's restore-point
					// fallback is the old bytes' only remaining source).
					unresolvable.add(item);
					continue;
				}
				// The ambiguous unjournaled state, decided by the restore
				// point's own bytes (files and FOLDERS alike — see
				// {@link targetHoldsRestorePointBytes}).
				if (await targetHoldsRestorePointBytes(input, item, targetAbs, restorePointEvidence)) {
					// The target's bytes ARE the pre-restore bytes: an old
					// release's rollback returned this item to the old install
					// and the sweep has since taken its staged copy. The new
					// install can never be assembled — never "already in place".
					// Journal the PROVEN truth (`rolled-back`: the old content
					// stands at the target, the undo has nothing to do): a
					// synthetic intent here would send the undo's rename-back
					// after the LIVE bytes — into the staged slot of a doomed
					// extraction, which the clean tail then deletes from the
					// tree, leaving the old content only inside the restore
					// point (the audit's file-eviction class).
					setJournalState(input.journal, { path: item, kind: "rolled-back" });
					unresolvable.add(item);
				} else {
					// The fresh-item crash window: the target holds bytes the
					// restore point never carried (a file the install never had)
					// or bytes changed since — the staged copy was consumed by
					// this item's own into-place rename and only the journal
					// write was lost.
					setJournalState(input.journal, { path: item, kind: "swapped" });
				}
				continue;
			}
			if (entry.kind === "swapped" || entry.kind === "media-swapped") {
				if (!targetPresent) {
					// A rollback died mid-undo (its journal write lost): the forward
					// pass completes the item from the copies — downgrade to intent.
					setJournalState(input.journal, { path: entry.path, kind: "pending", ...(entry.from !== undefined ? { from: entry.from } : {}) });
				} else if (stagedPresent && asidePresent) {
					// All three copies at once is a state no move sequence produces —
					// external hands; the copies contradict each other.
					unresolvable.add(item);
				} else if (stagedPresent) {
					// The undo completed and its journal write was lost: the target
					// holds the OLD bytes. Name that truth, and the forward pass
					// re-swaps from the staged copy.
					setJournalState(input.journal, { path: entry.path, kind: "rolled-back", ...(entry.from !== undefined ? { from: entry.from } : {}) });
				}
				// else: the completed forward state — the staged copy consumed, the
				// old bytes aside. The journal already names it; nothing to do.
			} else if (entry.kind === "rolled-back") {
				if (stagedPresent) {
					// Resumable forward: the undo returned the staged copy to the
					// extraction — the forward pass swaps it again.
					setJournalState(input.journal, { path: entry.path, kind: "pending", ...(entry.from !== undefined ? { from: entry.from } : {}) });
				} else {
					// The staged copy is gone (swept with the extraction, consumed):
					// the new install can never be assembled over this item — even
					// though the target provably holds the old bytes.
					unresolvable.add(item);
				}
			}
			// `pending` / `moved-aside`: the forward swap derives the remaining
			// moves from file existence — no rewrite.
		}
	} finally {
		// The extracted evidence never lingers (best-effort — the start-up
		// sweep is the safety net, as for the fallback's own temp roots); a
		// failed removal is logged, never silent.
		if (restorePointEvidence.root !== null) {
			await rm(restorePointEvidence.root, { recursive: true, force: true }).catch((error) => {
				input.log("[restore] the reconcile's extracted restore-point evidence could not be removed", error);
			});
		}
	}
	return { unresolvable: [...unresolvable].sort() };
}

/**
 * Whether the item's bytes at the target ARE the pre-restore bytes — the
 * evidence that separates an old release's rolled-back item (its staged copy
 * since swept) from its fresh-item unjournaled completion. The restore point
 * is extracted once per run, lazily, on the first ambiguous item; an
 * extraction or read failure cannot prove old bytes, and the run then
 * resumes forward — the module's standing contract for an undecidable state.
 * A recovery marker (no restore point) never extracts: nothing to compare.
 */
async function targetHoldsRestorePointBytes(
	input: ReconcileInput,
	item: string,
	targetAbs: string,
	evidence: { root: string | null },
): Promise<boolean> {
	const root = await ensureRestorePointExtracted(input, evidence);
	if (root === null) return false;
	const source = join(root, ...item.split("/"));
	// Content digests, not raw file bytes: the compared item may be a FOLDER
	// (a merge's entity-folder op, a skill op) — a file-only read fails for
	// every folder item, the tie-break then answers false, and the ambiguous
	// unjournaled state is misread as the fresh-item window — `applied` over
	// a mixed install. A digest pair decides files and folders alike.
	const sourceDigest = await contentDigestOf(source).catch(() => null);
	if (sourceDigest === null) return false; // the restore point never carried it: a fresh item
	const targetDigest = await contentDigestOf(targetAbs).catch(() => null);
	if (targetDigest === null) return false;
	return sourceDigest.size === targetDigest.size && sourceDigest.sha256 === targetDigest.sha256;
}

/** Extract the restore point once (the fallback's own `.tmp-` idiom — the
 *  ONE builder, upload-staging.ts's, whose prefix the startup leftover sweep
 *  matches: a process death mid-extraction leaves the folder behind holding
 *  the unpacked restore point, and the sweep removes it at the next resolved
 *  start); null when there is nothing to extract or the extraction fails.
 *  The caller's `finally` removes the root. */
async function ensureRestorePointExtracted(input: ReconcileInput, evidence: { root: string | null }): Promise<string | null> {
	if (evidence.root !== null) return evidence.root;
	if (input.restorePointPath === null) return null;
	const tempRoot = reconcileEvidenceTempRoot(input.dataDirAbs);
	try {
		await mkdir(tempRoot, { recursive: true });
		await extractArchive(input.restorePointPath, tempRoot);
		evidence.root = tempRoot;
		return tempRoot;
	} catch (error) {
		// The evidence is unobtainable — the run resumes forward, the module's
		// standing contract for an undecidable state; the failure is logged,
		// and the temp root's best-effort removal never hides it.
		input.log("[restore] the restore point could not be extracted for the reconcile's byte comparison", error);
		await rm(tempRoot, { recursive: true, force: true }).catch((removeError) => {
			input.log("[restore] the reconcile's failed extraction root could not be removed", removeError);
		});
		return null;
	}
}

/** Where an item's staged copy lives inside the extraction: a merge op
 *  item's source (`from`) may differ from its live path — a media op's
 *  re-id'd folder, a file op's re-id'd theme or skill. */
function stagedFromOf(
	journal: readonly PendingRestoreJournalEntry[],
	mediaOps: readonly PendingMergeMediaOp[],
	fileOps: readonly PendingMergeFileOp[],
	item: string,
): string {
	const op = mediaOps.find((candidate) => `${candidate.folder}/${candidate.toName}` === item);
	if (op !== undefined) return `${op.folder}/${op.fromName}`;
	const fileOp = fileOps.find((candidate) => mergeFileOpPaths(candidate).targetRel === item);
	if (fileOp !== undefined) return mergeFileOpPaths(fileOp).fromRel;
	const entry = journalStateOf(journal, item);
	return entry?.from !== undefined ? entry.from : item;
}

// ─── The file-derived undo ───────────────────────────────────────────────────

/** One item's undo inputs — resolved by the caller from its entry and facts. */
export interface UndoItemInput {
	readonly entry: PendingRestoreJournalEntry;
	readonly targetAbs: string;
	/** Where the staged copy lives in the extraction (a media item's `from`). */
	readonly stagedSourceAbs: string;
	readonly asideAbs: string;
	readonly isDb: boolean;
	/** Whether the target's content may return to the staged slot — true for
	 *  the marker's staged items and merge ops (their extraction slot is
	 *  theirs), FALSE for a moved-aside EXTRA (renaming it into the
	 *  extraction would hand the user's only live copy to the clean tail's
	 *  extraction removal). */
	readonly allowsRenameBack: boolean;
	readonly move: (from: string, to: string) => Promise<void>;
	readonly exists: (path: string) => Promise<boolean>;
}

/**
 * Undo one item, derived from its FILES — the mirror of the forward swap's
 * existence logic, correct for every entry kind because it reads the copies,
 * never the entry's word:
 *  - an already-undone item (`rolled-back`) is skipped — unless its target
 *    vanished, which is damage the caller's restore-point fallback must
 *    repair;
 *  - when the staged slot is EMPTY and rename-backs are allowed, whatever
 *    stands at the target returns to it (the rename-back of a swapped item;
 *    a fresh item's only new copy preserved into the extraction); when the
 *    slot is OCCUPIED the rename back would clobber the staged copy, and the
 *    target already holds the old bytes (an unjournaled undo) — nothing to
 *    move. The slot probe is PRESENCE, not file-ness: a merge's op items
 *    stage and live as FOLDERS too (an entity-folder op, a skill op) — a
 *    file-only probe would read an occupied folder slot as empty, rename the
 *    live folder into it (a guaranteed failure), and turn "nothing moved" —
 *    the aside failure class — into a recovery_incomplete instead of the
 *    contractual clean rollback;
 *  - the target and the aside copy BOTH holding content after that is
 *    contradictory — the undo throws (the caller's fallback decides), it
 *    never deletes or overwrites either copy;
 *  - otherwise the aside copy (plus a DB's sidecars) returns to the free
 *    target.
 */
export async function undoJournalItem(input: UndoItemInput): Promise<void> {
	if (input.entry.kind === "rolled-back") {
		if (!(await input.exists(input.targetAbs))) {
			throw new Error(`the rolled-back item's target is gone: ${input.entry.path}`);
		}
		return;
	}
	if (input.allowsRenameBack && !(await input.exists(input.stagedSourceAbs)) && (await input.exists(input.targetAbs))) {
		await input.move(input.targetAbs, input.stagedSourceAbs);
	}
	// Contradictory copies: after the rename-back, the target AND the aside
	// copy both holding content is a state no move sequence produces (the
	// aside move empties the target; a rename-back empties it again) —
	// external hands were at the paths mid-swap. The undo moves NOTHING:
	// never delete, never overwrite blind — the caller's restore-point
	// fallback decides; when even that cannot (an occupied destination), the
	// swap stays unresolved with every copy kept.
	if ((await input.exists(input.targetAbs)) && (await input.exists(input.asideAbs))) {
		throw new Error(`contradictory copies for ${input.entry.path}: the target and the aside copy both hold content`);
	}
	if (await input.exists(input.asideAbs)) {
		await input.move(input.asideAbs, input.targetAbs);
		if (input.isDb) {
			for (const suffix of DB_SIDECAR_SUFFIXES) {
				const asideSidecar = input.asideAbs + suffix;
				if (await input.exists(asideSidecar)) await input.move(asideSidecar, input.targetAbs + suffix);
			}
		}
	}
}

// ─── The clean tail's account guard ──────────────────────────────────────────

/**
 * The files the replaced folder holds that NO journal entry names — the
 * copies a clean rollback tail must never delete. A DB item's journal entry
 * accounts for its sidecar-shaped neighbours (the swap moves them under the
 * snapshot name plus the suffix, and an intent written before the first
 * sidecar move may not name them individually yet).
 */
export async function unaccountedAsideFiles(
	replacedDirAbs: string,
	journal: readonly PendingRestoreJournalEntry[],
): Promise<readonly string[]> {
	const asideFiles = await walkFiles(replacedDirAbs).catch(() => null);
	if (asideFiles === null) return [];
	return asideFiles.filter((relativePath) => !journalNamesAside(journal, relativePath));
}

function journalNamesAside(journal: readonly PendingRestoreJournalEntry[], asideRelativePath: string): boolean {
	if (journal.some((entry) => entry.path === asideRelativePath)) return true;
	return DB_SIDECAR_SUFFIXES.some(
		(suffix) =>
			asideRelativePath.endsWith(suffix) &&
			journal.some((entry) => entry.path === asideRelativePath.slice(0, asideRelativePath.length - suffix.length)),
	);
}
