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
 * OF-6 (the owner's decision of 2026-12-13, with the explicit confirmation):
 * the damaged marker's choice over a start the disk cannot explain. The
 * status carries the choice as the screen may offer it right now:
 * `available` is true exactly while a pending-restore marker stands at the
 * boot's path that the hook cannot act on (unreadable, unparseable, or
 * refused by the gate), swap material stands unexplained in `backups/`, the
 * live database file stands, no exit is pending and the failed attempt never
 * opened the store — the same preconditions the start-anyway action route
 * re-verifies from the disk before it acts. `evidence` names the unexplained
 * fact (the disk-truth scan's own sentence) — a technical string for the
 * record (the start-anyway outcome's technical detail carries it to the Data
 * section); the dialog's plain words are translated. The read-only app (no
 * actions) answers `available: false` — it has no data dir to read.
 */
export interface RecoveryStartAnywayChoice {
	readonly available: boolean;
	readonly evidence: string | null;
}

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
 * start. `startAnyway` (OF-6) is the damaged marker's choice as the screen
 * may offer it right now, and `refusedOverDamagedMarker` (OF-9) is the fact
 * that start's own refusal was over a damaged marker — the fact the screen's
 * steps read. A non-local peer gets a 403 Forbidden whose body
 * carries none of this.
 */
export interface RecoveryStatusResponse {
	ok: false;
	recovery: {
		failure: StartupFailure;
		appVersion: string | null;
		bootStartedAt: string;
		actionToken: string;
		lastRestore: PendingRestoreResult | null;
		/**
		 * OF-9: true when THIS start was refused over a damaged pending-restore
		 * marker — `failure.restoreAtThisStart` recorded a failed outcome whose
		 * reason is one of the damaged-marker kinds. The kinds are the server's
		 * ONE list (`DAMAGED_MARKER_REFUSAL_REASONS` in
		 * `services/api/src/server/pending-restore-damaged-marker.ts`), read on
		 * the server; the web never re-derives them. The recovery screen keys
		 * its steps on this fact: over such a refusal the retry cannot help
		 * (the start refuses over the same note again), so the first step names
		 * the restore and — while `startAnyway.available` stands — the start
		 * without restoring. Derived from the failure alone, so both branches
		 * send it (the read-only app included).
		 */
		refusedOverDamagedMarker: boolean;
		startAnyway: RecoveryStartAnywayChoice;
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

/**
 * POST /api/recovery/start-anyway — the damaged marker's Start anyway (OF-6,
 * the owner's decision of 2026-12-13 with the explicit confirmation): set
 * the damaged pending-restore marker aside by a RENAME (never deleted,
 * through the ONE set-aside the boot's own damaged-marker rule uses —
 * exactly one thing moves), write the record the Data section renders as
 * "the replacement may have reached the database — check your data" (the
 * recorded outcome's reason `damaged_marker_start_anyway`, declared in
 * `services/api/src/server/pending-restore-damaged-marker.ts`), then run the
 * start again in this same process through the retry seam. The answer is an
 * ACCEPTANCE that goes out BEFORE the rerun — the retry's own contract: the
 * start takes seconds to minutes and the loading page is already the
 * progress display. Every refusal answers BEFORE anything moves, in the
 * order the route checks them: 403 (the local gate, or the token mismatch
 * `token_mismatch`), 409 `exit_scheduled` (a staging completed and the exit
 * is pending), 409 `retry_not_safe` (the failed attempt opened the store),
 * 409 `retry_in_progress` (one rerun at a time — the retry route's own flag,
 * shared), 409 `start_anyway_unavailable` (the choice no longer stands on
 * the disk — the screen's fact was stale), 422 `set_aside_failed` (the
 * rename failed — the marker stays at its path and the boot refuses exactly
 * as before). The request's body is not read.
 */
export interface RecoveryStartAnywayResponse {
	accepted: true;
}
