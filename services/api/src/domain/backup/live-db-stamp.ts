/**
 * The live database's write stamp (DATA_BACKUP_RESTORE_PLAN wave 9, RV-6):
 * the ONE answer to "did anything write the live database since that
 * moment", consumed by the restore stagings — a replace and a merge each
 * take a snapshot of the live database early (the restore point; the merge
 * engine's copy) and a write that lands after that snapshot is absent from
 * what the next start puts in place. The staging reads the stamp right
 * after its first snapshot and again right before its marker; a change
 * makes it take its copy again, never refuse the restore (the owner's rule
 * of 2026-12-12 — the user is never blocked from trying to repair an
 * install).
 *
 * The stamp is the database file and its write-ahead log, each with its
 * size and its modification time. Why it cannot miss a write made through
 * the application's own connection: Vibe Tavern runs SQLite in WAL
 * (createDb's pragmas), and every transaction the application commits
 * APPENDS its frames to `<dbPath>-wal` before the commit is acknowledged —
 * an append strictly grows that file, so the WAL's size (or, at the same
 * size, its mtime) changes with every committed write. A WAL checkpoint
 * writes the frames' pages into the main database file, changing ITS size
 * or mtime instead; between them, every committed write moves at least one
 * of the four numbers, and a write a checkpoint folded into the main file
 * moves the main file's numbers.
 *
 * What the READER itself does is named separately, because the snapshot's
 * first probe got it wrong: a readonly connection writes neither the
 * database file nor the WAL's FRAMES, but opening a WAL database whose
 * `-wal` does not exist yet CREATES the empty `-wal` (and the `-shm`)
 * when the directory is writable — the empty file is the reader's own
 * initialization, never a write, and the comparison
 * (`liveDbStampEquals`) counts it as no change. A committed write's WAL
 * file is non-empty (the frames append at commit), so any non-empty WAL
 * where none stood is a change; under an existing `-wal` the comparison
 * stays strict on its size and mtime.
 *
 * The writers no request drives (RV-6 item 5's survey, kept beside the
 * stamp whose retakes they can trigger): the provider QUOTA POLLER writes
 * `quota.upsertSnapshot` once per poll, and polls are no closer than
 * QUOTA_MIN_POLL_INTERVAL_MS = 60 s apart (quota-service.ts) — never on
 * every staging; the trace-storage v1→v2 CONVERSION is a one-shot,
 * marker-gated background pass that converges and then stays silent on
 * later boots (server/trace-storage-maintenance.ts); the experience TIMER
 * SCHEDULER polls every second but writes only when timer effects are
 * actually pending (domain/interactive/experience-timer-scheduler.ts).
 * A write from any of them landing inside a staging triggers the designed
 * single retake (and the changed-after-copy fact if it happens again) —
 * nothing refuses, and no writer makes stagings retake every time.
 */

import { stat } from "node:fs/promises";

/** The live database's write stamp at one moment — see the module doc. */
export interface LiveDbStamp {
	readonly dbSize: number;
	readonly dbModifiedMs: number;
	/** The `-wal` sidecar's size; -1 when the file does not exist. */
	readonly walSize: number;
	/** The `-wal` sidecar's modification time; 0 when the file does not exist. */
	readonly walModifiedMs: number;
}

/** The stat seam's shape — what the reader actually calls (a path), so a
 *  test can inject the whole reading the way it injects `now`. */
export type ReadLiveDbStamp = (dbPath: string) => Promise<LiveDbStamp>;

/** The ONE real reading: both files' size and mtime, absent WAL as -1/0.
 *  A stat that fails on the DATABASE itself propagates — the staging cannot
 *  stamp what it cannot see, and every staging phase already treats an
 *  unreadable live database as its own named refusal. A missing `-wal` is
 *  the ordinary checkpointed state, not an error. */
export async function readLiveDbStamp(dbPath: string): Promise<LiveDbStamp> {
	const db = await stat(dbPath);
	const wal = await stat(`${dbPath}-wal`).catch(() => null);
	return {
		dbSize: db.size,
		dbModifiedMs: db.mtimeMs,
		walSize: wal === null ? -1 : wal.size,
		walModifiedMs: wal === null ? 0 : wal.mtimeMs,
	};
}

/** Two stamps read equal — no write landed between them. Strict on every
 *  component: any single moved number is a change. The one exception is
 *  the reader's own WAL initialization (see the module doc): a `-wal`
 *  absent at the earlier reading and present EMPTY at the later one is
 *  what the readonly snapshot's own open creates, never a committed
 *  write. A non-empty WAL where none stood is a write (the frames append
 *  at commit); under an existing `-wal` the size and mtime stay strict;
 *  the main database file's numbers stay strict in every case. */
export function liveDbStampEquals(a: LiveDbStamp, b: LiveDbStamp): boolean {
	if (a.dbSize !== b.dbSize || a.dbModifiedMs !== b.dbModifiedMs) return false;
	if (a.walSize === -1) return b.walSize === -1 || b.walSize === 0;
	return a.walSize === b.walSize && a.walModifiedMs === b.walModifiedMs;
}
