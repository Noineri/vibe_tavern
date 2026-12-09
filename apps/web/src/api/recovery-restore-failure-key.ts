/**
 * The refused staging's ONE plain-sentence key (SU-11/P part B, owner
 * decision of 2026-12-07): the dialog's failed state renders `t(key)` of
 * what this function returns — never the server's raw code or its technical
 * English line as the sentence the user reads. Table-driven over the stable
 * refusal codes the staging layer names
 * (`services/api/src/domain/backup/{restore-service,backup-validator}.ts`)
 * and the recovery server's own `staging_failed` cause
 * (`recovery-app.ts`, classified by `classifyStartupCause`); the remote
 * gate's 403 is the recovery screen's notice sentence. Anything this build
 * does not know falls back to the generic technical-error sentence.
 *
 * Pure and DOM-free on purpose — the mapping is pinned by its own module
 * test (`recovery-restore-failure-key.test.ts`), one case per table row.
 * The keys are static literals (`as const` maps, like RecoveryScreen's
 * CAUSE_KEYS) — never a built key (i18n extraction). SU-12/B item 2 added
 * the two rows the owner approved on 2026-12-08 (no answer at all; the
 * local 403 `token_mismatch`) before the remote gate's 403 row.
 */

/** The refused result's mapping facts — the seam's refused shape, read
 *  structurally so this module stays import-free (the seam lives next door:
 *  `recovery-api.ts`). */
interface RefusedRestoreFacts {
	/** The HTTP status of the refusal; null when no answer came. */
	readonly status: number | null;
	/** The server's stable code (`error.details.reason`); null when none. */
	readonly code: string | null;
	/** The staging_failed classifier's cause (`error.details.cause`); null when none. */
	readonly cause: string | null;
}

/** The damaged-archive family: the archive is not a full, valid Vibe Tavern backup. */
const DAMAGED_CODES = [
	"corrupt_archive",
	"invalid_manifest",
	"not_a_backup",
	"unlisted_entry",
	"missing_entry",
	"checksum_mismatch",
	"db_missing",
	"corrupt_db",
] as const;

/** The archive is fine but this build cannot restore it — a newer schema. */
const NEWER_CODES = ["newer_format_version", "schema_newer"] as const;

/** One key per sentence of the owner-approved copy (SU-11/P B5). */
const CODE_KEYS = {
	damaged: "recovery_restore_fail_damaged",
	newer: "recovery_restore_fail_newer",
	currentDb: "recovery_restore_fail_current_db",
	gone: "recovery_restore_fail_gone",
	busy: "recovery_restore_fail_busy",
} as const;

const STAGING_CAUSE_KEYS = {
	disk_full: "recovery_restore_fail_disk_full",
	access_denied: "recovery_restore_fail_access_denied",
	file_locked: "recovery_restore_fail_file_locked",
} as const;

const FALLBACK_KEY = "recovery_failed_body";
const REMOTE_KEY = "recovery_remote_body";
/** SU-12/B item 2 (owner-approved sentences of 2026-12-08): no answer came,
 *  so nobody knows whether the copy was prepared — the only safe step is
 *  starting the application again. Also answers when the request schema
 *  refuses the name before any fetch: unreachable from the dialog (a listed
 *  archive's name is a non-empty file name), so it stays under the same row. */
const NO_ANSWER_KEY = "recovery_restore_fail_no_answer";
/** SU-12/B item 2: a LOCAL peer with the wrong or missing token — this
 *  machine, an outdated page holding an earlier process's token (the server
 *  names `token_mismatch` since SU-12/A2). */
const STALE_PAGE_KEY = "recovery_restore_fail_stale_page";

export type RecoveryRestoreFailureKey =
	| (typeof CODE_KEYS)[keyof typeof CODE_KEYS]
	| (typeof STAGING_CAUSE_KEYS)[keyof typeof STAGING_CAUSE_KEYS]
	| typeof FALLBACK_KEY
	| typeof REMOTE_KEY
	| typeof NO_ANSWER_KEY
	| typeof STALE_PAGE_KEY;

/**
 * Maps a refused staging to the ONE key the dialog's failed state renders.
 * Order of the checks: no answer at all first (SU-12/B item 2 — a staging
 * that succeeded on the server whose answer never reached the page must not
 * read as a technical error with advice that needs a live server), then the
 * local 403 `token_mismatch` (an outdated page on the right machine — not
 * the remote viewer), then the 403 gate (the remote sentence, whatever else
 * the body says — the gate answers no code by design), then the
 * `staging_failed` cause, then the named codes, then the fallback.
 */
export function recoveryRestoreFailureKey(refusal: RefusedRestoreFacts): RecoveryRestoreFailureKey {
	if (refusal.status === null) return NO_ANSWER_KEY;
	if (refusal.status === 403) {
		if (refusal.code === "token_mismatch") return STALE_PAGE_KEY;
		return REMOTE_KEY;
	}
	if (refusal.code === "staging_failed") {
		const byCause = STAGING_CAUSE_KEYS[refusal.cause as keyof typeof STAGING_CAUSE_KEYS];
		return byCause ?? FALLBACK_KEY;
	}
	if (refusal.code !== null) {
		if ((DAMAGED_CODES as readonly string[]).includes(refusal.code)) return CODE_KEYS.damaged;
		if ((NEWER_CODES as readonly string[]).includes(refusal.code)) return CODE_KEYS.newer;
		if (refusal.code === "running_journal_unreadable") return CODE_KEYS.currentDb;
		if (refusal.code === "archive_not_found") return CODE_KEYS.gone;
		if (refusal.code === "staging_in_progress") return CODE_KEYS.busy;
	}
	return FALLBACK_KEY;
}
