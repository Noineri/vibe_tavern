/**
 * The prior-install inventory and its manual removal (DATA_BACKUP_RESTORE_
 * PLAN wave 9, item 15 — the owner's decision on the closing review's
 * choice 5 of 2026-12-12: show the disk space occupied by prior installs in
 * `backups/replaced-<timestamp>/` in Settings → Data and offer manual
 * removal of completed copies; protect any copy still required for
 * recovery).
 *
 * A `replaced-<timestamp>` folder is written by exactly one writer — the
 * startup swap (pending-restore.ts), which creates it before its first move
 * and names it on the live marker (`replacedDir`) BEFORE moving the old
 * install into it. From that moment until a finished outcome the folder is
 * recovery material: a swap that fails rolls back FROM it, and a rollback
 * that cannot account for its content keeps the folder AND the live marker.
 * That lifecycle is what makes the verification below honest:
 *
 *   a replaced-named entry, directly in `backups/`, is a COMPLETED copy —
 *   removable by hand — exactly when NO live pending-restore marker exists
 *   (a resolved or removed marker: the swap reached a finished outcome, and
 *   the folder is that swap's leftover) and the entry is a REAL directory
 *   (never a plain file — the name alone proves nothing — never a symbolic
 *   link, which a removal must never follow). A live marker — including one
 *   this reader cannot parse at all — protects EVERY folder: the need is
 *   unknown, never proven absent (RV-3's rule, the ONE liveness reader).
 *
 * Both operations share ONE derivation of that removability (the classifier
 * below) — the list answers it per entry, the delete re-reads the marker and
 * re-classes the named entry at deletion time (the recheck: a restore staged
 * after the list still refuses). There is NO automatic deletion anywhere in
 * this module — the inventory and the named removal are the whole surface;
 * retention (restore-point-retention.ts) and the start-up sweep never touch
 * a replaced folder, and a test pins that.
 *
 * Refusals carry the stable reason codes the interface maps (RV-16's i18n
 * keys), documented on the contract slice's operations:
 *   - `invalid_prior_install_name` — the name is not the whole
 *     `replaced-<stamp>` pattern (checked before ANY path is built);
 *   - `prior_install_not_found` — no such entry;
 *   - `unsafe_prior_install_path` — the entry exists but is not a real
 *     directory (a plain file, or a symbolic link);
 *   - `protected_by_pending_restore` — a live pending-restore marker exists
 *     (the same reason the archive delete answers; one situation, one code).
 */

import { lstat, readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { AutoBackupLog } from "./auto-backup-service.js";
import { readLiveRestoreMarker, type LiveRestoreMarker } from "./pending-restore-marker-live.js";
import { isReplacedDirName, parseReplacedDirTimestamp } from "./restore-point-retention.js";
import { DomainError, conflict, unprocessable, validation } from "../../shared/errors.js";

/** The stable reason codes a non-removable entry carries. */
export type PriorInstallBlockedReason = "protected_by_pending_restore" | "unsafe_prior_install_path";

/**
 * One entry of the Data section's prior-install inventory (RV-16 renders
 * these fields). `replacedAt` is the moment the swap took the old install
 * aside — the stamp encoded in the folder's name, derived through the ONE
 * parser of the pattern (the archive list's FIX-V1 principle: render the
 * name's moment, never re-derive it in a component). `bytes` is the
 * recursive size of the folder's tree (never following links). `removable`
 * answers whether the copy may be removed NOW; a `blockedReason` names the
 * stable reason when not.
 */
export interface PriorInstallEntry {
	readonly name: string;
	readonly replacedAt: string;
	readonly bytes: number;
	readonly removable: boolean;
	readonly blockedReason: PriorInstallBlockedReason | null;
}

/**
 * The three facts the entry classification reads off one filesystem entry —
 * the structural slice of `lstat` this module needs. The ONE seam shape of
 * both operations' `lstatEntry` option: a test injects its own answers to
 * force a linked entry deterministically (no OS privileges, no platform
 * quirks); production maps node's real `lstat` onto it.
 */
export interface PriorInstallEntryStat {
	readonly isDirectory: boolean;
	readonly isSymbolicLink: boolean;
	readonly size: number;
}

async function realEntryStat(path: string): Promise<PriorInstallEntryStat> {
	const entry = await lstat(path);
	return { isDirectory: entry.isDirectory(), isSymbolicLink: entry.isSymbolicLink(), size: entry.size };
}

/**
 * The ONE removability derivation both operations answer through (see the
 * module header for why this IS the verification of a completed copy). The
 * rule, in rank order: a live marker outranks everything (even a
 * non-directory entry answers `protected_by_pending_restore` while the need
 * is unknown); then the shape — a real directory or nothing, where
 * `unsafe_prior_install_path` covers a symbolic link (a removal must never
 * follow one) and a plain file (the name alone proves nothing).
 */
function removableStateOf(
	entryStat: PriorInstallEntryStat,
	liveMarker: LiveRestoreMarker | null,
): { readonly removable: true } | { readonly removable: false; readonly reason: PriorInstallBlockedReason } {
	if (liveMarker !== null) return { removable: false, reason: "protected_by_pending_restore" };
	if (entryStat.isSymbolicLink || !entryStat.isDirectory) return { removable: false, reason: "unsafe_prior_install_path" };
	return { removable: true };
}

/**
 * Recursive byte size of a directory tree — lstat-based, so a nested
 * symbolic link is COUNTED (its own size) and never FOLLOWED. A read error
 * at any level (a locked file, a subtree vanished mid-walk) is logged and
 * the walk continues with what was readable: the size is a display figure,
 * and one locked file must not fail the whole list.
 */
async function treeBytes(dir: string, log: AutoBackupLog, lstatEntry: (path: string) => Promise<PriorInstallEntryStat>): Promise<number> {
	let dirents;
	try {
		dirents = await readdir(dir, { withFileTypes: true });
	} catch (error) {
		log(`[backup] the prior-install folder ${dir} could not be read while its size was measured`, error);
		return 0;
	}
	let total = 0;
	for (const dirent of dirents) {
		const path = join(dir, dirent.name);
		if (dirent.isSymbolicLink()) {
			const entryStat = await lstatEntry(path).catch(() => null);
			total += entryStat?.size ?? 0;
			continue;
		}
		if (dirent.isDirectory()) {
			total += await treeBytes(path, log, lstatEntry);
			continue;
		}
		const entryStat = await lstatEntry(path).catch(() => null);
		total += entryStat?.size ?? 0;
	}
	return total;
}

/**
 * The Data section's prior-install inventory (RV-15): every entry directly
 * in `<dataDir>/backups/` whose WHOLE name matches the replaced-folder
 * pattern — the ONE pattern the startup swap itself writes, parsed through
 * the retention module's ONE parser. Files and links with a replaced name
 * are LISTED too (the section shows the anomaly), never removable. Newest
 * first, then by name — the archives list's order, filesystem-independent.
 * An absent backups folder answers an empty list. An entry that vanishes
 * between the `readdir` and its `lstat` is skipped with one log line — the
 * restorable-archive list's vanished-file skip, never a failed list.
 */
export async function listPriorInstalls(
	dataDir: string,
	options: {
		readonly log?: AutoBackupLog;
		readonly lstatEntry?: (path: string) => Promise<PriorInstallEntryStat>;
	} = {},
): Promise<PriorInstallEntry[]> {
	const log = options.log ?? (() => {});
	const lstatEntry = options.lstatEntry ?? realEntryStat;
	const resolvedDataDir = resolve(dataDir);
	const backupsDir = join(resolvedDataDir, "backups");
	// The ONE reading of the marker file — the same liveness reader the
	// retention, the sweep and the boot refusal consume.
	const liveMarker = await readLiveRestoreMarker(resolvedDataDir);
	const dirents = await readdir(backupsDir, { withFileTypes: true }).catch(() => []);
	const entries: PriorInstallEntry[] = [];
	for (const dirent of dirents) {
		if (!isReplacedDirName(dirent.name)) continue;
		const timestamp = parseReplacedDirTimestamp(dirent.name);
		if (timestamp === null) continue; // Unreachable while the pattern gates both — kept total.
		const entryPath = join(backupsDir, dirent.name);
		const entryStat = await lstatEntry(entryPath).catch(() => null);
		if (entryStat === null) {
			log(`[backup] the prior-install folder ${dirent.name} vanished while the list was being read — skipped`);
			continue;
		}
		const state = removableStateOf(entryStat, liveMarker);
		entries.push({
			name: dirent.name,
			replacedAt: new Date(timestamp).toISOString(),
			bytes: entryStat.isDirectory && !entryStat.isSymbolicLink ? await treeBytes(entryPath, log, lstatEntry) : entryStat.size,
			removable: state.removable,
			blockedReason: state.removable ? null : state.reason,
		});
	}
	entries.sort((a, b) => {
		if (a.replacedAt !== b.replacedAt) return a.replacedAt < b.replacedAt ? 1 : -1;
		return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
	});
	return entries;
}

export interface DeletePriorInstallInput {
	/** The folder's NAME directly in `<dataDir>/backups/` — it comes from the
	 *  wire, so the ONE pattern gates it before any path is built. */
	readonly name: string;
	/** The install's data directory. */
	readonly dataDir: string;
	readonly log?: AutoBackupLog;
	/** The lstat seam — see {@link PriorInstallEntryStat}. */
	readonly lstatEntry?: (path: string) => Promise<PriorInstallEntryStat>;
}

/**
 * Remove ONE prior-install folder BY HAND (RV-15) — never automatic: the
 * only caller is the Data section's delete route, and the removal is the
 * user's explicit, confirmed choice (the confirmation is RV-16's). The
 * order of the gates IS the safety, each refusing before the next acts:
 *   1. the name is the WHOLE replaced-folder pattern — anything else (a
 *      traversal, a separator, a foreign shape) refuses before any path is
 *      built;
 *   2. the entry must exist (a vanished folder is the named NotFound);
 *   3. the DELETION-TIME recheck through the ONE classifier, from FRESH
 *      facts: the live pending-restore marker is read again, right before
 *      the removal — a restore staged after the list still refuses, and an
 *      unreadable marker refuses everything (the need is unknown); a plain
 *      file or a symbolic link refuses through the same derivation — a
 *      removal must never follow a link;
 *   4. the ONE recursive removal, whose errors propagate (a vanished or
 *      held folder surfaces, never a silent no-op).
 */
export async function deletePriorInstall(input: DeletePriorInstallInput): Promise<void> {
	const log = input.log ?? (() => {});
	// 1. The name — the whole pattern, before any path is built.
	if (!isReplacedDirName(input.name)) {
		throw validation("The name must be a replaced-<timestamp> folder directly in the backups folder.", {
			reason: "invalid_prior_install_name",
		});
	}
	const resolvedDataDir = resolve(input.dataDir);
	const entryPath = join(resolvedDataDir, "backups", input.name);
	// 2. The entry — must exist.
	const entryStat = await (input.lstatEntry ?? realEntryStat)(entryPath).catch(() => null);
	if (entryStat === null) {
		throw new DomainError({
			kind: "NotFound",
			resource: "Prior install",
			message: "No prior-install folder with this name exists in the backups folder.",
			details: { reason: "prior_install_not_found" },
		});
	}
	// 3. The deletion-time recheck — the marker read and the classification
	// happen NOW, after every other gate passed and immediately before the
	// removal. The classifier is the same ONE derivation the list answers
	// through; its documented rank holds (a live marker outranks the shape),
	// and its every refusal lands before step 4.
	const liveMarker = await readLiveRestoreMarker(resolvedDataDir);
	const state = removableStateOf(entryStat, liveMarker);
	if (!state.removable) {
		if (state.reason === "unsafe_prior_install_path") {
			throw unprocessable("The entry with this name is not a prior-install folder that can be removed.", {
				reason: state.reason,
			});
		}
		throw conflict("A pending restore may still need this prior install — let the restore finish or roll back first.", {
			reason: state.reason,
		});
	}
	// 4. The ONE removal — its errors propagate.
	await rm(entryPath, { recursive: true });
	log(`[backup] prior install ${input.name} removed by hand`);
}
