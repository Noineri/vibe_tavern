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
  /** What the row's own manifest says it carries, as the wire read it from
   *  the archive (`RestorableArchive["manifestKind"]`, OF-7); null when the
   *  manifest could not be read or could not be trusted. */
  readonly manifestKind: "full" | "db-only" | "db-and-files" | "db-files-and-avatars" | null;
}

/** Static literals only — never a dynamic key (i18n extraction). */
export const ARCHIVE_IDENTITY_KEYS = {
  updatePoint: "recovery_backup_update_point",
  preRestore: "recovery_backup_pre_restore",
} as const;

export const ARCHIVE_CONTENT_KEYS = {
  full: "recovery_backup_full",
  dbAndFiles: "recovery_backup_db_and_files",
  dbFilesAndAvatars: "recovery_backup_db_files_and_avatars",
  dbOnly: "recovery_backup_db_only",
  unknown: "recovery_backup_unknown_content",
} as const;

export interface ArchiveIdentity {
  readonly identityKey: keyof typeof ARCHIVE_IDENTITY_KEYS | null;
  readonly contentKey: keyof typeof ARCHIVE_CONTENT_KEYS;
}

/**
 * The approved rules in their order of precedence (SU-11/C2, owner-approved
 * copy of 2026-12-07; the automatic rows made per-copy by OF-7): the update's
 * own copy wins BY NAME (`restorePointName` — null outside the recovery
 * screen, which is the only surface that knows one), then a pre-restore copy
 * by kind, then the automatic backups — each says what ITS OWN manifest says
 * it carries (a copy since OF-4: the database with the themes and the
 * skills; one from before OF-4: the database alone), and anything else — an
 * automatic copy with an unreadable manifest included — is checked only when
 * chosen.
 */
export function archiveIdentity(archive: ArchiveRowFacts, restorePointName: string | null): ArchiveIdentity {
  if (restorePointName !== null && archive.name === restorePointName) {
    return { identityKey: "updatePoint", contentKey: "full" };
  }
  if (archive.kind === "pre-restore") return { identityKey: "preRestore", contentKey: "full" };
  if (archive.kind === "auto-backup") {
    // OF-7: the row says what THIS copy carries — the kind its own manifest
    // declares, read from the archive on the wire. A copy since OF-4 carries
    // the database WITH the file-based themes and skills (db-and-files); one
    // from before OF-4 the database alone (db-only). A manifest that could
    // not be read or trusted (null) keeps the checked-when-chosen sentence;
    // a manifest that parses says what it says — a `full` kind on an
    // auto-named file (a renamed full backup) renders the everything
    // sentence.
    if (archive.manifestKind === "db-and-files") return { identityKey: null, contentKey: "dbAndFiles" };
    if (archive.manifestKind === "db-files-and-avatars") return { identityKey: null, contentKey: "dbFilesAndAvatars" };
    if (archive.manifestKind === "db-only") return { identityKey: null, contentKey: "dbOnly" };
    if (archive.manifestKind === "full") return { identityKey: null, contentKey: "full" };
    return { identityKey: null, contentKey: "unknown" };
  }
  return { identityKey: null, contentKey: "unknown" };
}
