/**
 * Legacy WAL reconciliation (DATA_BACKUP_RESTORE_PLAN wave 9 item 5, first
 * half — RV-5a). A LEGACY data-dir zip of a RUNNING install carries the
 * SQLite database together with its `-wal` sidecar, and the install's last
 * committed transactions may live ONLY in that log (the main file holds the
 * state as of its last checkpoint). For the snapshots Vibe Tavern makes
 * itself the sidecar is superseded — `VACUUM INTO` writes one file — but for
 * a legacy pair the log must be folded into the database BEFORE exclusion
 * and validation, so the preview, the merge analysis and the replace swap
 * all read the same committed data over the one extracted file.
 *
 * The fold runs on an ISOLATED copy (`.tmp-`-named inside the upload
 * directory, the same rule the DB inspection copy follows): the extracted
 * database is never opened in place — opening next to the extracted set
 * would materialize sidecars there. The copy carries the database bytes and
 * the log's bytes; SQLite itself recovers and checkpoints the log into the
 * copy (`PRAGMA wal_checkpoint(PASSIVE)` first — see the probing note below
 * — then `TRUNCATE`, never a hand-written replay of frames), the copy passes
 * `PRAGMA integrity_check`, and only then does the copy replace the
 * extracted database. The `-shm` sidecar is never copied: it is the
 * log index's volatile shared memory, not data, and SQLite rebuilds it from
 * the log on open.
 *
 * What the log HOLDS is learned from the log's own bytes (the WAL file
 * format's header and frame chain: magic, page size, salts, the cumulative
 * frame checksums, and the commit marker in each frame header); what the
 * recovery DID is learned from the checkpoint's answer plus the database's
 * bytes. Probed facts this module is built on (bun 1.4.4 / its SQLite):
 *   - `PRAGMA wal_checkpoint(...)` reports real frame counts ONLY when it is
 *     the connection's first checkpoint; afterwards the wal-index reset has
 *     every later checkpoint answer `log: 0, checkpointed: 0`. The fold
 *     therefore runs PASSIVE first (read the counts) and TRUNCATE second
 *     (complete the backfill, shrink the log out of the copy).
 *   - A log the database already contains (a passive checkpoint backfilled
 *     the frames, the file kept them) re-folds with byte-identical database
 *     pages — the pragma cannot distinguish it from a fresh fold, the byte
 *     comparison can. Such a log is dropped with the ORDINARY exclusion
 *     report; the extracted database stays the archive's own bytes.
 *   - A log whose frame chain breaks (a torn write) folds whatever the
 *     chain holds up to its last commit frame, exactly like an aborted
 *     transaction — SQLite's own model — and the scan below reads the same
 *     chain the same way.
 *   - A log that belongs to ANOTHER database is the dangerous pair: with a
 *     different page size SQLite folds it anyway and silently REPLACES the
 *     database's pages with the log source's; the pair is guarded here by
 *     comparing the database header's page size (and its WAL-mode version
 *     bytes) against the log header's. With the SAME page size a foreign
 *     log is indistinguishable from this database's own log — SQLite folds
 *     it and even `PRAGMA integrity_check` answers ok; that limit is
 *     SQLite's own and is documented, not worked around.
 *   - `integrity_check` answers ok over some folded states that are still
 *     wrong (the foreign-log case above); it is checked as a guard, never
 *     trusted as proof of identity.
 *
 * A log that cannot be folded in NEVER refuses the restore (owner,
 * 2026-12-12: the user is never blocked from trying to repair an install —
 * restoring the database as it stands is the repair that is possible here).
 * Every failure of the fold — an unreadable header, a mismatched pair, a
 * copy or pragma failure — keeps the extracted database exactly as the
 * archive carried it, and the disposition tells the validator which report
 * the sidecar's dropped entry carries: folded, or a warning that the last
 * changes before the backup may be missing. OF-1 (owner decision
 * 2026-12-13) adds the log's own READ to the same contract: a log the
 * process cannot open or read at all takes the may-be-missing disposition
 * instead of surfacing a raw error (an unnamed 500) above the fold, and the
 * read is BOUNDED — a log larger than {@link LEGACY_WAL_READ_BUDGET_BYTES}
 * is never folded (its chain cannot be proven complete, so a fold of the
 * readable prefix could report "folded" while the unread tail's commits
 * were dropped) and takes the same may-be-missing disposition.
 */

import { Database } from "bun:sqlite";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { FILESYSTEM_IS_CASE_INSENSITIVE } from "./backup-service.js";
import { removeTempCopyPaths } from "./backup-merge-analysis.js";
import { STAGING_SPACE_MARGIN_BYTES, assertStagingRoom, type StatFreeBytes } from "./storage-errors.js";

// ─── Public vocabulary ───────────────────────────────────────────────────────

/**
 * The dropped-entry reason for a legacy log whose committed frames were
 * folded into the restored database (replaces the sidecar's ordinary
 * exclusion reason — the restore DID read the log).
 */
export const FOLDED_WAL_SIDECAR_REASON =
	"live DB WAL sidecar — its committed frames were folded into the restored database";

/**
 * The dropped-entry reason for a legacy log that carried committed frames
 * but whose frames did not land in the restored database (an unreconcilable
 * pair, or a fold that failed). Never a refusal: the database stands as the
 * archive carried it and the report says what may be missing.
 */
export const LOST_WAL_SIDECAR_REASON =
	"live DB WAL sidecar — carried committed changes that could not be folded into the database; the restored install may be missing the last changes made before the backup";

/** What the fold did with a legacy log. */
export type LegacyWalDisposition =
	/** No `-wal` sidecar sits next to the extracted database. */
	| "no-sidecar"
	/** Committed frames were folded in; the extracted database was replaced. */
	| "folded"
	/** The log's frames were already in the database (byte-identical fold) —
	 *  dropped with the ordinary exclusion report. */
	| "already-contained"
	/** The log holds no committed frame (absent header, zero length, a chain
	 *  with no commit frame) — dropped with the ordinary exclusion report. */
	| "nothing-to-fold"
	/** The log carried committed frames and they did not land in the restored
	 *  database — dropped with the may-be-missing report. Also the answer for
	 *  a log the process could not read (at all, or only within the read's
	 *  budget): what the log holds is unknown, so the warning is the honest
	 *  report. */
	| "lost";

export interface LegacyWalReconcileResult {
	readonly disposition: LegacyWalDisposition;
	/** The extracted `-wal` sidecar's path (forward slashes, as extracted) —
	 *  present for every disposition except `no-sidecar`. */
	readonly sidecarPath?: string;
	/** Committed frames the log's own chain holds (the scan's count). */
	readonly committedFrames?: number;
	/** Frames the checkpoint reported folding (its PASSIVE answer). */
	readonly logFrames?: number;
	readonly foldedFrames?: number;
}

// ─── The log's bounded read (OF-1) ───────────────────────────────────────────

/**
 * The bound on the log's own read (OF-1, owner decision 2026-12-13): the
 * fold reads AT MOST this many bytes of the sidecar, whatever the file
 * holds — a log larger than the budget is never folded (its chain cannot be
 * proven complete) and takes the may-be-missing disposition instead. Sized
 * far above any plausible real log of a single-user install (SQLite
 * auto-checkpoints; even the closing review's 695 MiB database is the
 * ceiling of reality) and at the scale the archive reader already bounds
 * its central directory to. Pinned by backup-validator-legacy-wal.test.ts
 * so a "safer-feeling" change is a deliberate decision: a shrink takes real
 * logs' folds away (their committed frames would be restored only as a
 * warning), a growth un-bounds this process's memory.
 */
export const LEGACY_WAL_READ_BUDGET_BYTES = 256 * 1024 * 1024;

/** The log read's shape: at most `byteCount` bytes of the file at `path`. */
export type ReadLegacyWalBytes = (path: string, byteCount: number) => Promise<Uint8Array>;

/**
 * The ONE bounded log read: at most `byteCount` bytes, whatever the file
 * holds (an ask beyond the file's size is clamped to the file). A read that
 * fails throws raw — the fold catches it and answers the warned
 * disposition, never a refusal (the owner's rule of 2026-12-12).
 */
export async function readLegacyWalBytes(path: string, byteCount: number): Promise<Uint8Array> {
	return new Uint8Array(await Bun.file(path).slice(0, byteCount).arrayBuffer());
}

// ─── The log's own bytes: header + frame chain ───────────────────────────────

export interface LegacyWalScan {
	/** The header parses (magic, page size, self-checksum). */
	readonly validHeader: boolean;
	/** The log's page size; 0 when the header is invalid. */
	readonly pageSize: number;
	/** Frames in the valid salt/checksum chain (including an uncommitted
	 *  tail — SQLite writes spilled frames before the commit frame lands). */
	readonly frames: number;
	/** Commit frames in the valid chain — the transactions a recovery folds. */
	readonly committedFrames: number;
}

/** Two-complement WAL checksum (the file format's `s1 += x[i] + s2; s2 +=
 *  x[i+1] + s1` over 32-bit words, byte order chosen by the magic's low
 *  bit), seeded with the running checksum of the previous segment. */
function walChecksum(data: Uint8Array, s1In: number, s2In: number, bigEndian: boolean): [number, number] {
	let s1 = s1In;
	let s2 = s2In;
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	for (let offset = 0; offset + 8 <= data.length; offset += 8) {
		const x0 = bigEndian ? view.getUint32(offset) : view.getUint32(offset, true);
		const x1 = bigEndian ? view.getUint32(offset + 4) : view.getUint32(offset + 4, true);
		s1 = (s1 + x0 + s2) >>> 0;
		s2 = (s2 + x1 + s1) >>> 0;
	}
	return [s1, s2];
}

/**
 * Read what the log's own bytes hold: header validity, page size, and how
 * many committed transactions the valid frame chain carries. A chain that
 * breaks (salts or cumulative checksums stop matching) ends the count — the
 * same rule SQLite's recovery applies, so the scan and the fold agree on
 * what the log holds even for a torn write.
 */
export function scanLegacyWal(bytes: Uint8Array): LegacyWalScan {
	const invalid: LegacyWalScan = { validHeader: false, pageSize: 0, frames: 0, committedFrames: 0 };
	if (bytes.length < 32) return invalid;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const magic = view.getUint32(0);
	if ((magic & 0xfffffffe) !== 0x377f0682) return invalid;
	const bigEndian = (magic & 1) === 1;
	const pageSize = view.getUint32(8);
	if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return invalid;
	let [s1, s2] = walChecksum(bytes.subarray(0, 24), 0, 0, bigEndian);
	if (s1 !== view.getUint32(24) || s2 !== view.getUint32(28)) return invalid;
	const salt1 = view.getUint32(16);
	const salt2 = view.getUint32(20);
	const frameSize = 24 + pageSize;
	let frames = 0;
	let committedFrames = 0;
	let position = 32;
	while (position + frameSize <= bytes.length) {
		const frame = bytes.subarray(position, position + frameSize);
		if (view.getUint32(position + 8) !== salt1 || view.getUint32(position + 12) !== salt2) break;
		[s1, s2] = walChecksum(frame.subarray(0, 8), s1, s2, bigEndian);
		[s1, s2] = walChecksum(frame.subarray(24), s1, s2, bigEndian);
		if (s1 !== view.getUint32(position + 16) || s2 !== view.getUint32(position + 20)) break;
		frames += 1;
		if (view.getUint32(position + 4) !== 0) committedFrames += 1;
		position += frameSize;
	}
	return { validHeader: true, pageSize, frames, committedFrames };
}

// ─── The fold ────────────────────────────────────────────────────────────────

interface WalCheckpointRow {
	readonly busy: number;
	readonly log: number;
	readonly checkpointed: number;
}

/** SHA-256 of a file, streamed (large databases must not load whole). */
async function sha256File(path: string): Promise<string> {
	const hasher = new Bun.CryptoHasher("sha256");
	const stream = Bun.file(path).stream();
	const reader = stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value) hasher.update(value);
	}
	return hasher.digest("hex");
}

/** The database header facts the pair guard reads: page size (big-endian
 *  uint16 at 16, value 1 meaning 65536) and the WAL-mode version bytes
 *  (18/19). Null when the file is unreadable or too short. */
async function readDbHeader(dbPath: string): Promise<{ pageSize: number; writeVersion: number; readVersion: number } | null> {
	let header: Uint8Array;
	try {
		header = new Uint8Array(await Bun.file(dbPath).slice(0, 100).arrayBuffer());
	} catch {
		return null;
	}
	if (header.length < 100) return null;
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	const rawPageSize = view.getUint16(16);
	return {
		pageSize: rawPageSize === 1 ? 65536 : rawPageSize,
		writeVersion: header[18],
		readVersion: header[19],
	};
}

/**
 * Fold a legacy extraction's write-ahead log into its database, on an
 * isolated copy, before the exclusion drop and every later read. `scopeRoot`
 * is the extraction root the database sits at (the legacy zip's data-dir
 * root), `dbRelativePath` the database's path inside it (top-level — the
 * sidecar is looked up beside it with the same letter-case fold the
 * exclusion walk uses), `uploadDir` the directory the `.tmp-` fold copy
 * lives in (outside the extracted set).
 *
 * The extracted database is replaced ONLY when the copy folded the log's
 * committed frames (the checkpoint's own answer), the copy passed
 * `integrity_check`, AND the fold actually changed the database's bytes — a
 * byte-identical fold is the log the database already contains, and the
 * extracted file stays untouched. Everything else keeps the archive's own
 * database and answers a disposition the caller reports.
 */
export async function reconcileLegacyWalSidecars(input: {
	readonly scopeRoot: string;
	readonly dbRelativePath: string;
	readonly uploadDir: string;
	/** RV-5b: the free-space probe seam the fold copy's room ask goes
	 *  through. Defaults to the ONE real probe; a test answers "not
	 *  enough". */
	readonly statFree?: StatFreeBytes;
	/** OF-1: the bound on the log's own read. Defaults to the ONE constant
	 *  ({@link LEGACY_WAL_READ_BUDGET_BYTES}); a test answers a small one to
	 *  exercise the oversized disposition with a real-sized fixture. */
	readonly logReadBudgetBytes?: number;
	/** OF-1 test seam at the real read boundary: defaults to the ONE bounded
	 *  read ({@link readLegacyWalBytes}); a test throws the system's error
	 *  here to pin the warned disposition through the real validator — an
	 *  unreadable log never refuses the restore. */
	readonly readLog?: ReadLegacyWalBytes;
}): Promise<LegacyWalReconcileResult> {
	const dbPath = join(input.scopeRoot, ...input.dbRelativePath.split("/"));
	const sidecarName = `${input.dbRelativePath}-wal`;
	const dirents = await readdir(input.scopeRoot, { withFileTypes: true });
	const sidecarDirent = dirents.find(
		(dirent) =>
			dirent.isFile() &&
			(FILESYSTEM_IS_CASE_INSENSITIVE
				? dirent.name.toLowerCase() === sidecarName.toLowerCase()
				: dirent.name === sidecarName),
	);
	if (sidecarDirent === undefined) return { disposition: "no-sidecar" };
	const sidecarPath = sidecarDirent.name;
	// OF-1 (owner decision 2026-12-13): the log's own read is bounded and
	// never refuses. An open or read failure and a log larger than the read's
	// budget keep the archive's own database and answer the may-be-missing
	// disposition — the restore is never blocked by the log, and an
	// unclassifiable raw read error never reaches the route as an unnamed
	// 500. The budget is enforced at the ask: the read itself is bounded by
	// {@link readLegacyWalBytes}'s clamp.
	const walPath = join(input.scopeRoot, sidecarDirent.name);
	const budget = input.logReadBudgetBytes ?? LEGACY_WAL_READ_BUDGET_BYTES;
	const sidecarStat = await stat(walPath).catch(() => null);
	if (sidecarStat === null) {
		// The log cannot even be sized — the same unreadable-log contract.
		console.warn(`[backup] legacy WAL reconciliation: the log could not be sized (${walPath}) — the fold goes on with the may-be-missing report`);
		return { disposition: "lost", sidecarPath };
	}
	let walBytes: Uint8Array = new Uint8Array(0);
	let logUnreadable = false;
	try {
		walBytes = await (input.readLog ?? readLegacyWalBytes)(walPath, Math.min(sidecarStat.size, budget));
	} catch (error) {
		logUnreadable = true;
		console.warn(`[backup] legacy WAL reconciliation: the log could not be read (${error instanceof Error ? error.message : String(error)}) — the fold goes on with the may-be-missing report`);
	}
	const scan = scanLegacyWal(walBytes);
	if (logUnreadable) {
		// What the log holds is unknown (it could carry committed frames), so
		// the may-be-missing warning is the honest report — never
		// "nothing-to-fold", which would tell the user nothing of a possible
		// loss.
		return { disposition: "lost", sidecarPath };
	}
	if (sidecarStat.size > budget && scan.validHeader) {
		// A log larger than the process reads: its chain cannot be proven
		// complete, so a fold of the readable prefix could report "folded"
		// while the unread tail's commits were dropped. The may-be-missing
		// disposition is the honest answer — never a fold of a partial log.
		return { disposition: "lost", sidecarPath, committedFrames: scan.committedFrames };
	}

	// The pair guard (probed facts in the header comment): a log is folded
	// only when the header parses, the database is a WAL-mode database, and
	// both sides agree on the page size — the one detectable signal of a log
	// that belongs to another database (SQLite would fold such a pair anyway
	// and silently replace the database's pages with the log source's).
	const dbHeader = await readDbHeader(dbPath);
	const pairConsistent =
		scan.validHeader && dbHeader !== null && dbHeader.writeVersion === 2 && dbHeader.readVersion === 2 && dbHeader.pageSize === scan.pageSize;
	if (!pairConsistent) {
		return {
			disposition: scan.committedFrames > 0 ? "lost" : "nothing-to-fold",
			sidecarPath,
			committedFrames: scan.committedFrames,
		};
	}

	// The isolated fold copy: the database's bytes plus the log's bytes under
	// `.tmp-` names in the upload dir — never inside the extracted set.
	const tmpDbPath = join(input.uploadDir, `.tmp-wal-fold-${crypto.randomUUID()}.db`);
	let db: Database | null = null;
	try {
		// RV-5b: the fold copy costs the database's AND the log's own bytes —
		// asked before its first byte, like every heavy staging step. The
		// ask's named `insufficient_space` refusal lands in the catch below
		// with every other fold failure: the fold NEVER refuses (the owner's
		// rule of 2026-12-12) — a volume without the room answers the same
		// may-be-missing disposition a fold that failed mid-copy gets.
		await assertStagingRoom({
			path: input.uploadDir,
			requiredBytes: (await stat(dbPath)).size + walBytes.byteLength + STAGING_SPACE_MARGIN_BYTES,
			statFree: input.statFree,
		});
		await Bun.write(tmpDbPath, Bun.file(dbPath));
		await Bun.write(`${tmpDbPath}-wal`, walBytes);
		db = new Database(tmpDbPath);
		// PASSIVE first — the only checkpoint whose answer still carries frame
		// counts (probed: after any checkpoint the wal-index reset makes every
		// later answer `0/0`) — then TRUNCATE to complete the backfill and
		// shrink the log out of the copy.
		const passive = db.query("PRAGMA wal_checkpoint(PASSIVE)").get() as WalCheckpointRow | null;
		db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
		const logFrames = passive === null ? 0 : Number(passive.log);
		const foldedFrames = passive === null ? 0 : Number(passive.checkpointed);
		const fullyFolded = passive !== null && Number(passive.busy) === 0 && logFrames > 0 && foldedFrames === logFrames;
		let integrity = "not read";
		try {
			integrity = String((db.query("PRAGMA integrity_check").get() as Record<string, unknown>)["integrity_check"]);
		} catch (error) {
			integrity = error instanceof Error ? error.message : String(error);
		}
		db.close();
		db = null;
		if (!fullyFolded || integrity !== "ok") {
			return {
				disposition: scan.committedFrames > 0 ? "lost" : "nothing-to-fold",
				sidecarPath,
				committedFrames: scan.committedFrames,
				logFrames,
				foldedFrames,
			};
		}
		// "The database already contains": the fold rewrote byte-identical
		// pages. (A database the fold only truncates to its logical size
		// reports folded — the fold did change the file, and its content
		// contribution was nothing to report separately.)
		const changed = (await sha256File(tmpDbPath)) !== (await sha256File(dbPath));
		if (!changed) {
			return { disposition: "already-contained", sidecarPath, committedFrames: scan.committedFrames, logFrames, foldedFrames };
		}
		// The copy carries the fold's result: it replaces the extracted
		// database, and every later read (inspection copy, merge analysis,
		// replace swap) sees the committed data.
		await Bun.write(dbPath, Bun.file(tmpDbPath));
		return { disposition: "folded", sidecarPath, committedFrames: scan.committedFrames, logFrames, foldedFrames };
	} catch {
		// Any failure of the copy, the open, the pragmas — or the room ask
		// above (RV-5b: a volume without the room for the fold copy) — keeps
		// the archive's own database, never a refusal (the owner's rule of
		// 2026-12-12). The failure itself needs no details beyond the
		// disposition: the restore goes on, and the report's may-be-missing
		// warning carries the meaning.
		return {
			disposition: scan.committedFrames > 0 ? "lost" : "nothing-to-fold",
			sidecarPath,
			committedFrames: scan.committedFrames,
		};
	} finally {
		// Sidecars first, then the copy — the merge analysis's removal order,
		// with its async handle-release backoff (FIX-V1); non-fatal by
		// contract, the start-up sweep reaches `.tmp-` leftovers. A close that
		// itself throws must not mask the disposition or skip the removal.
		if (db !== null) {
			try {
				db.close();
			} catch (error) {
				console.warn(`[backup] legacy WAL reconciliation: the fold copy's handle resisted close — ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		await removeTempCopyPaths([`${tmpDbPath}-wal`, `${tmpDbPath}-shm`, tmpDbPath]);
	}
}
