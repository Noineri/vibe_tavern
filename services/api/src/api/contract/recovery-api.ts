import type { BackupManifestKind } from "../../domain/backup/backup-manifest.js";
import type { RestorableArchive } from "../../domain/backup/restore-service.js";
import type { PendingRestoreResult } from "../../server/pending-restore.js";
import type { StartupFailure } from "../../server/startup-failure.js";

/**
 * The recovery slice's wire shapes (SU-11/B2, owner decision 2026-12-07) —
 * declared here where `backup-api.ts` declares its own, forked from the same
 * conventions. There is NO runtime API adapter to register these on: the
 * recovery app has no runtime (the database is never opened in recovery
 * mode), so `createRecoveryApp` answers these shapes directly and this module
 * is their ONE declaration. Every response carries `Cache-Control: no-store`.
 */

/**
 * GET /api/recovery/status — what a refused or failed start serves to a LOCAL
 * peer: the typed failure (SU-11/A's `StartupFailure`), the action token the
 * restore endpoint demands, and `lastRestore` — the recorded outcome of the
 * swap at the last start (`backups/restore-result.json`), or `null` when no
 * outcome is recorded. `lastRestore` is how the screen says that the restore
 * tried at the last start did not go through, and why. A non-local peer gets
 * a 403 Forbidden whose body carries none of this.
 */
export interface RecoveryStatusResponse {
	ok: false;
	recovery: {
		failure: StartupFailure;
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
 * `createdAt` for a legacy data-dir zip).
 */
export interface RecoveryRestoreResponse {
	restartRequired: true;
	/** The staged archive's file NAME, directly in `backups/`. */
	name: string;
	kind: BackupManifestKind;
	createdAt: string | null;
}
