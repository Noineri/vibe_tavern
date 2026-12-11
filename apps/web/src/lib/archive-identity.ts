/**
 * What an archive row says about its content — ONE derivation for every
 * archive row (the recovery screen's dialog and the Data section's list).
 * Moved VERBATIM from RecoveryRestoreDialog.tsx (BR-10): both surfaces render
 * the same identity rules over the same facts, so the rules live in one
 * module, not a second hand-written copy.
 */

/** The archive's own name-kind from the wire's list
 *  (`RestorableArchive["kind"]`; the recovery status's restore point is
 *  matched by NAME — the wire kind cannot tell it apart). */
export interface ArchiveRowFacts {
  readonly name: string;
  readonly kind: "auto-backup" | "pre-restore" | "other";
}

/** Static literals only — never a dynamic key (i18n extraction). */
export const ARCHIVE_IDENTITY_KEYS = {
  updatePoint: "recovery_backup_update_point",
  preRestore: "recovery_backup_pre_restore",
} as const;

export const ARCHIVE_CONTENT_KEYS = {
  full: "recovery_backup_full",
  dbOnly: "recovery_backup_db_only",
  unknown: "recovery_backup_unknown_content",
} as const;

export interface ArchiveIdentity {
  readonly identityKey: keyof typeof ARCHIVE_IDENTITY_KEYS | null;
  readonly contentKey: keyof typeof ARCHIVE_CONTENT_KEYS;
}

/**
 * The approved rules in their order of precedence (SU-11/C2, owner-approved
 * copy of 2026-12-07): the update's own copy wins BY NAME (`restorePointName`
 * — null outside the recovery screen, which is the only surface that knows
 * one), then a pre-restore copy by kind, then the automatic backups (database
 * alone, without pictures), and anything else is checked only when chosen.
 */
export function archiveIdentity(archive: ArchiveRowFacts, restorePointName: string | null): ArchiveIdentity {
  if (restorePointName !== null && archive.name === restorePointName) {
    return { identityKey: "updatePoint", contentKey: "full" };
  }
  if (archive.kind === "pre-restore") return { identityKey: "preRestore", contentKey: "full" };
  if (archive.kind === "auto-backup") return { identityKey: null, contentKey: "dbOnly" };
  return { identityKey: null, contentKey: "unknown" };
}
