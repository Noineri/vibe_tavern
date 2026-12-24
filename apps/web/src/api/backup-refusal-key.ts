/**
 * A refused restore's ONE plain-sentence key (the recovery seam's precedent,
 * `recovery-restore-failure-key.ts`): the Data section's failed states
 * render `t(key)` of what this function returns — never the server's raw
 * code, never the technical English line. Table-driven over the stable
 * refusal codes the landed layers name (BR-4's staging reasons, BR-5's
 * validator reasons, BR-6/BR-8's staging reasons — each documented on the
 * contract slice's operations). Where the recovery
 * screen's owner-approved sentence already says the right thing (a damaged
 * archive, a newer VT, no room on the volume), its KEY is reused — one copy
 * of the sentence. OF-5 (owner 2026-12-13: asked where the way-back button
 * came from at all) moved the vanished-archive and busy-staging rows to the
 * section's OWN sentences: the recovery screen's ones instruct pressing
 * "Back", a button the Data section does not have — here the followable
 * state is the list itself (a failed delete re-reads it; the Restore buttons
 * stay beside the sentence).
 * Since RV-0 no STATUS is special: the BR-10 direct-local gate is gone
 * (every backup operation answers every authorized device), so a 403 falls
 * to the fallback like any unknown refusal. Since RV-12 every refusal of the
 * ninth wave has a sentence of its own (see {@link backupRefusalKey});
 * anything this build still does not know falls back to the generic
 * technical-error sentence. RV-13 adds the two client-synthesized codes the
 * upload flow answers with when NO server answer carried the failure — the
 * bounded retries' exhausted connection and the picked file that could not
 * be read — both retryable states with a sentence of their own. RV-16 adds
 * the prior-install removal's pair (`prior_install_not_found`,
 * `unsafe_prior_install_path`); the surface's `protected_by_pending_restore`
 * keeps the archive protection's sentence (one situation, one code, one
 * sentence), and its `invalid_prior_install_name` — unreachable from a
 * listed row — stays with the fallback. BR-12a adds the merge refusal over a
 * kept branch's lost anchor — the first sentence with a named fact: the
 * branch's label rides beside the key ({@link backupRefusalParams}).
 *
 * Pure and DOM-free on purpose — the mapping is pinned by its own module
 * test (`backup-refusal-key.test.ts`), one case per table row. The keys are
 * static literals — never a built key (i18n extraction).
 */

/** The refused result's mapping facts — the seam's refused shape, read
 *  structurally so this module stays import-free (the seam lives next door:
 *  `backup-api.ts`). */
interface RefusedFacts {
  /** The HTTP status of the refusal; null when no answer came. */
  readonly status: number | null;
  /** The server's stable code (`error.details.reason`); null when none. */
  readonly code: string | null;
  /** A sentence's named fact from the refusal's details, when its code's
   *  sentence carries one (BR-12a: the anchor refusal names the kept
   *  branch) — absent for every other code and when no answer came. */
  readonly branch?: string | null;
}

/** BR-4's upload staging reasons — the file never became a usable upload. */
const UPLOAD_CODES = [
  "invalid_upload_id",
  "invalid_offset",
  "empty_chunk",
  "chunk_too_large",
  "invalid_declared_size",
  "invalid_checksum",
  "unknown_upload",
  "offset_mismatch",
  "size_mismatch",
  "checksum_mismatch",
] as const;

/** The damaged-archive family (BR-5): the file is not a full, valid Vibe
 *  Tavern backup — or one this build cannot read (`db_upgrade_failed`,
 *  BR-7). */
const DAMAGED_CODES = [
  "corrupt_archive",
  "invalid_manifest",
  "not_a_backup",
  "unlisted_entry",
  "missing_entry",
  "checksum_mismatch",
  "db_missing",
  "corrupt_db",
  "db_upgrade_failed",
] as const;

/** The archive is fine but this build cannot restore it — a newer schema or format. */
const NEWER_CODES = ["newer_format_version", "schema_newer"] as const;

/** One key per sentence of the section's copy; the recovery keys are the
 *  recovery screen's owner-approved sentences reused (one copy each) — since
 *  OF-5 only where the sentence says the right thing on THIS surface (the
 *  vanished-archive and busy-staging rows below moved to the section's own
 *  sentences: the recovery ones instruct pressing "Back"). */
const CODE_KEYS = {
  upload: "settings_data_restore_fail_upload",
  damaged: "recovery_restore_fail_damaged",
  newer: "recovery_restore_fail_newer",
  /** OF-5 (owner 2026-12-13): the section's own sentence — the recovery
   *  screen's one told the user to press "Back", a button this surface does
   *  not have; here the followable state is the refreshed list itself (a
   *  failed delete re-reads it). */
  gone: "settings_data_restore_fail_gone",
  /** OF-5 (owner 2026-12-13): the section's own sentence — "wait a moment and
   *  try again", with the Restore buttons staying beside it, never the
   *  recovery screen's press-"Back" instruction. */
  busy: "settings_data_restore_fail_busy",
  /** RV-5b: the volume has no room — the recovery screen already owns this
   *  sentence, so the section reuses it verbatim. */
  diskFull: "recovery_restore_fail_disk_full",
  /** RV-6: a COMPLETED staging still holds the process for its exit grace. */
  alreadyStaged: "settings_data_restore_fail_already_staged",
  /** RV-6: every data-changing request inside the exit grace. */
  awaitingRestart: "settings_data_restore_fail_awaiting_restart",
  /** RV-4: the archive is named by a live pending-restore marker. */
  protectedArchive: "settings_data_restore_fail_protected_archive",
  /** RV-5b: the volume failed otherwise than for want of room. */
  storage: "settings_data_restore_fail_storage",
  /** BR-8: the merge engine refused — nothing live was written. */
  merge: "settings_data_restore_fail_merge",
  /** RV-13: the connection died inside the upload's bounded retries — no
   *  attempt was answered (client-synthesized code, see `backup-api.ts`). */
  connectionLost: "settings_data_restore_fail_connection",
  /** RV-13: the picked file could not be read (client-synthesized code). */
  fileRead: "settings_data_restore_fail_read",
  /** RV-16: the prior-install copy was already removed (RV-15's named
   *  refusal) — the removal refusal's own sentence. */
  priorInstallGone: "settings_data_prior_installs_fail_gone",
  /** RV-16: the replaced-named entry is not a real folder (a plain file or a
   *  symbolic link — foreign state). Serves both the row's reason line and
   *  the removal refusal — one situation, one sentence. */
  priorInstallUnsafe: "settings_data_prior_installs_reason_unsafe",
  /** BR-13: the server is busy (a generation or a run in flight) and
   *  refuses a merge before any long work — the followable state is the
   *  wait, then the merge again. */
  mergeWhileBusy: "settings_data_restore_fail_merge_while_busy",
  /** BR-13: a live merge is applying and the hold refuses every write with
   *  the named `503` — the followable state is waiting for it to end. */
  mergeInProgress: "settings_data_restore_fail_merge_in_progress",
  /** BR-12a: a merge refused before anything was written because a branch
   *  only the current side has forks from a message the backup's version of
   *  its branch does not have — the sentence names the branch and the two
   *  ways out ("Keep both", or delete that branch first). */
  mergeBranchAnchorLost: "settings_data_restore_fail_merge_branch_anchor_lost",
} as const;

const FALLBACK_KEY = "settings_data_restore_fail_generic";

export type BackupRefusalKey =
  | (typeof CODE_KEYS)[keyof typeof CODE_KEYS]
  | typeof FALLBACK_KEY;

/**
 * Maps a refused call to the ONE key the section renders. Order: the named
 * codes — upload family before the damaged family (`checksum_mismatch`
 * names a failed upload verification on BR-4's seam) — then the fallback.
 * No status is special: the direct-local gate's 403 mapping is gone with
 * the gate itself (RV-0). Since RV-12 every refusal of the wave carries its
 * own sentence: `restore_already_staged` / `restore_staged_awaiting_restart`
 * (RV-6's holds), `protected_by_pending_restore` (RV-4's delete protection),
 * the RV-5b storage pair (`insufficient_space` reuses the recovery screen's
 * disk-full sentence — one copy of the owner-approved words), and BR-8's
 * `merge_apply_failed`. BR-13 adds the live merge's pair: `merge_while_busy`
 * (a busy server refuses a merge with the named `409`) and
 * `restore_merge_in_progress` (the hold's named `503` for every write while
 * a merge applies). A code this build does not know still falls back —
 * the generic sentence never lies, it just says less.
 */
export function backupRefusalKey(refusal: RefusedFacts): BackupRefusalKey {
  if (refusal.code !== null) {
    if ((UPLOAD_CODES as readonly string[]).includes(refusal.code)) return CODE_KEYS.upload;
    if ((DAMAGED_CODES as readonly string[]).includes(refusal.code)) return CODE_KEYS.damaged;
    if ((NEWER_CODES as readonly string[]).includes(refusal.code)) return CODE_KEYS.newer;
    if (refusal.code === "archive_not_found") return CODE_KEYS.gone;
    if (refusal.code === "staging_in_progress") return CODE_KEYS.busy;
    if (refusal.code === "insufficient_space") return CODE_KEYS.diskFull;
    if (refusal.code === "restore_already_staged") return CODE_KEYS.alreadyStaged;
    if (refusal.code === "restore_staged_awaiting_restart") return CODE_KEYS.awaitingRestart;
    if (refusal.code === "protected_by_pending_restore") return CODE_KEYS.protectedArchive;
    if (refusal.code === "storage_failure") return CODE_KEYS.storage;
    if (refusal.code === "merge_apply_failed") return CODE_KEYS.merge;
    if (refusal.code === "upload_connection_lost") return CODE_KEYS.connectionLost;
    if (refusal.code === "upload_file_read_failed") return CODE_KEYS.fileRead;
    // RV-16: the prior-install removal's named refusals. The fourth stable
    // code of the surface, `invalid_prior_install_name`, is unreachable from
    // a listed row (the server only lists names its own gate accepts) and
    // stays with the generic fallback — a sentence that never lies.
    if (refusal.code === "prior_install_not_found") return CODE_KEYS.priorInstallGone;
    if (refusal.code === "unsafe_prior_install_path") return CODE_KEYS.priorInstallUnsafe;
    // BR-13: the live merge's pair — a busy server refuses a merge before
    // any long work, and every write inside a running merge is refused with
    // the in-progress sentence.
    if (refusal.code === "merge_while_busy") return CODE_KEYS.mergeWhileBusy;
    if (refusal.code === "restore_merge_in_progress") return CODE_KEYS.mergeInProgress;
    // BR-12a: the kept branch's lost anchor — the sentence carries the
    // branch's label, read beside the key by {@link backupRefusalParams}.
    if (refusal.code === "merge_branch_anchor_lost") return CODE_KEYS.mergeBranchAnchorLost;
  }
  return FALLBACK_KEY;
}

/**
 * The refused sentence's interpolation parameters (BR-12a): the anchor
 * refusal's sentence names the branch, the way the files-failed outcome
 * carries `{count}` — {@link backupRefusalKey} answers the key, this
 * answers what the section passes to `t` beside it. Undefined for every
 * sentence with no named fact. A body without the label (the server always
 * sends it) renders the sentence with an empty name — never a crash.
 */
export function backupRefusalParams(refusal: RefusedFacts): Record<string, string> | undefined {
  if (refusal.code === "merge_branch_anchor_lost") return { branch: refusal.branch ?? "" };
  return undefined;
}
