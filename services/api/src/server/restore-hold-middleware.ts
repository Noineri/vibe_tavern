/**
 * The restore hold's grace window (DATA_BACKUP_RESTORE_PLAN wave 9, RV-6):
 * the ONE middleware between a staged restore and the writes it would
 * lose. Once a staging completes, its process is scheduled to exit within
 * `RESTORE_EXIT_GRACE_MS` for the swap (api/routes/backup.ts) — a
 * data-changing request answered inside that window would be accepted and
 * then live in NO library at all: the replace swap moves the live database
 * aside, and the merge's staged copy was taken before the write. So while
 * the hold (restore-hold.ts) is `staged`, this middleware answers every
 * request that would change data with the named 503
 * `restore_staged_awaiting_restart` — the write is refused with a word,
 * never silently lost, and the client retries after the restart.
 *
 * What passes:
 * - reads — GET, HEAD, OPTIONS (the health check and
 *   `GET /api/backup/restore/status` are reads; the section's
 *   waiting-for-return poll rides them);
 * - the backup STAGING routes (`POST /api/backup/restore`,
 *   `POST /api/backup/archives/restore`) — they pass to the domain, whose
 *   hold gate answers the named Conflict `restore_already_staged`, so a
 *   second staging superseding the first is a named refusal, never the
 *   generic 503;
 * - the backup UPLOAD routes (`POST /api/backup/upload…`) — they write
 *   only into the excluded `backups/staging` tree, never into the library,
 *   and they are the path by which the user stages a repair; the owner's
 *   rule of 2026-12-12: the user is never blocked from launching Vibe
 *   Tavern or from trying to repair an install.
 *
 * Everything else with a write method (POST, PUT, PATCH, DELETE — anything
 * that is not a read) is refused while the hold is `staged`. BR-13: the
 * same refusal — under the reason of its own, `restore_merge_in_progress`
 * — covers the hold's `applying` state: a live merge is writing into the
 * database RIGHT NOW, and a write accepted beside it would land in a
 * library the merge is concurrently rewriting. The pass list is the same
 * as under `staged` (reads, the health check, the staging and upload
 * routes). During `preparing` the middleware does nothing: a staging runs
 * within one request, and blocking writes while it prepares would refuse
 * the very generation finish the staging then retakes its copy for.
 */

import type { Context, Next } from "hono";
import { getRestoreHold } from "../domain/backup/restore-hold.js";
import { unavailable } from "../shared/errors.js";

/** The methods that can change data. Everything else — GET, HEAD, OPTIONS
 *  — passes: reads cannot write a library. */
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The stable refusal reason of the grace window — the client maps it to
 *  its retry-after-restart sentence (the sentence itself is RV-12's). */
export const RESTORE_STAGED_AWAITING_RESTART = "restore_staged_awaiting_restart";

/** The stable refusal reason of the live-merge window (BR-13) — the
 *  applying hold's own answer, never the staged one: what is happening is
 *  a merge in progress, not a pending restart. */
export const RESTORE_MERGE_IN_PROGRESS = "restore_merge_in_progress";

/** The backup staging routes the hold gate owns: the domain answers them
 *  with its own named refusals, so the middleware never preempts them. */
function isBackupStagingRoute(pathname: string): boolean {
	return pathname === "/api/backup/restore" || pathname === "/api/backup/archives/restore";
}

/** The backup upload routes (start, chunk, complete, validate): writes
 *  into the excluded staging tree only — always let through. */
function isBackupUploadRoute(pathname: string): boolean {
	return pathname === "/api/backup/upload" || pathname.startsWith("/api/backup/upload/");
}

export function createRestoreHoldMiddleware() {
	return async (c: Context, next: Next): Promise<Response | void> => {
		const hold = getRestoreHold();
		if (hold !== "staged" && hold !== "applying") return next();
		if (!WRITE_METHODS.has(c.req.method)) return next();
		const pathname = new URL(c.req.url).pathname;
		if (isBackupStagingRoute(pathname) || isBackupUploadRoute(pathname)) return next();
		if (hold === "applying") {
			throw unavailable("Vibe Tavern is merging a backup and does not accept changes right now.", {
				reason: RESTORE_MERGE_IN_PROGRESS,
			});
		}
		throw unavailable("A restore has been staged and Vibe Tavern is about to restart to apply it. Try again after it comes back.", {
			reason: RESTORE_STAGED_AWAITING_RESTART,
		});
	};
}
