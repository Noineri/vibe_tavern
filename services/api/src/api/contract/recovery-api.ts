import type { BackupManifestKind } from "../../domain/backup/backup-manifest.js";
import type { RestorableArchive } from "../../domain/backup/restore-service.js";
import type { PendingRestoreResult } from "../../server/pending-restore.js";
import type { StartupFailure } from "../../server/startup-failure.js";

/**
 * The recovery slice's wire shapes (SU-11/B2, owner decision 2026-12-07;
 * SU-11/B3 added the retry operation and the copy button's status facts) —
 * declared here where `backup-api.ts` declares its own, forked from the same
 * conventions. There is NO runtime API adapter to register these on: the
 * recovery app has no runtime (the database is never opened in recovery
 * mode), so `createRecoveryApp` answers these shapes directly and this module
 * is their ONE declaration. Every response carries `Cache-Control: no-store`.
 */

/**
 * GET /api/recovery/status — what a refused or failed start serves to a LOCAL
 * peer: the typed failure (SU-11/A's `StartupFailure`, carrying its stable
 * `cause` code since SU-11/B3), the action token the action endpoints demand,
 * and `lastRestore` — the recorded outcome of the swap at the last start
 * (`backups/restore-result.json`), or `null` when no outcome is recorded.
 * `appVersion` (the running server's version, through the backup manifest's
 * `getCurrentVersion`) and `bootStartedAt` (ISO UTC, when THIS process began
 * its start) are the copied error description's facts — and `bootStartedAt`
 * is how the screen tells that a recorded restore outcome belongs to THIS
 * start. A non-local peer gets a 403 Forbidden whose body carries none of
 * this.
 */
export interface RecoveryStatusResponse {
	ok: false;
	recovery: {
		failure: StartupFailure;
		appVersion: string | null;
		bootStartedAt: string;
		actionToken: string;
		lastRestore: PendingRestoreResult | null;
	};
}

/**
 * GET /api/recovery/backups — the recovery screen's list of what can be
 * staged from `backups/` right now: every `.vtbackup` FILE directly in the
 * folder, newest first, NOT validated here (the chosen one is validated in
 * full when it is staged). Local-only: a non-local peer gets a 403 Forbidden.
 */
export interface RecoveryBackupsResponse {
	backups: RestorableArchive[];
}

/**
 * POST /api/recovery/restore — the staging completed (the archive validated
 * in full, the pending-restore marker written last): the NEXT start performs
 * the swap, and the server schedules its own exit so the answer flushes
 * first. `restartRequired` is the non-dismissable restart notice; `kind` and
 * `createdAt` are the staged archive's own facts (from its manifest; null
 * `createdAt` for a legacy data-dir zip). A staging that fails OUTSIDE the
 * named refusals (the disk filled, a refused permission, a held file)
 * answers the named 422 `staging_failed` whose `details.cause` is one of the
 * startup causes, classified by `classifyStartupCause` (SU-11/P).
 */
export interface RecoveryRestoreResponse {
	restartRequired: true;
	/** The staged archive's file NAME, directly in `backups/`. */
	name: string;
	kind: BackupManifestKind;
	createdAt: string | null;
}

/**
 * POST /api/recovery/retry — the start is being run again in this same
 * process (SU-11/B3). The answer is an ACCEPTANCE, not the result: a start
 * takes seconds to minutes, and the loading page is already the progress
 * display — it polls `/health`, reloads into the app when the start
 * succeeds, and reloads into recovery mode when the answer carries
 * `recovery`. The retry is refused with a 409 Conflict whose `details.reason`
 * is `retry_not_safe` (the failed attempt already opened the store — start
 * the application again) or `retry_in_progress` (one retry at a time); the
 * request's body is not read.
 */
export interface RecoveryRetryResponse {
	accepted: true;
}
