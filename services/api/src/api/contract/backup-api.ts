import type {
  BackupCreateRequest,
  BackupRestoreRequest,
  BackupUploadChunkRequest,
  BackupUploadCompleteRequest,
  BackupValidateRequest,
  RecoveryRestoreRequest,
} from "@vibe-tavern/api-contracts";
import type { CreatedVtBackup } from "../../domain/backup/backup-service.js";
import type { CompletedStagedUpload, StagedUploadProgress, StagedUploadStart } from "../../domain/backup/upload-staging.js";
import type { ValidatedBackup, DroppedArchiveEntry } from "../../domain/backup/backup-validator.js";
import type { MergeAnalysis } from "../../domain/backup/backup-merge-analysis.js";
import type { AppliedMergeRestore } from "../../domain/backup/live-merge-restore.js";
import type { RestorableArchive, RestorableArchiveKind, StagedReplaceRestore } from "../../domain/backup/restore-service.js";
import type { PriorInstallBlockedReason, PriorInstallEntry, PriorInstallKind } from "../../domain/backup/prior-installs.js";
import type { RestoreProgressSnapshot } from "../../domain/backup/restore-progress.js";
import type { RecoveryRestoreResponse } from "./recovery-api.js";
import type { PendingRestoreResult } from "../../server/pending-restore.js";

/**
 * The backup slice of the runtime API: the create-backup download (BR-3,
 * DATA_BACKUP_RESTORE_PLAN), the chunked restore-upload staging (BR-4,
 * wave 3.1), and the staged-archive validation with its restore preview
 * (BR-5, wave 3.2).
 *
 * The create input is the parsed `POST /api/backup` body: the two checkboxes,
 * both resolved to explicit booleans by `backupCreateRequestSchema` (each
 * defaults to false — the owner's decision). What comes back is what the
 * route streams: the archive bytes as a pull-driven stream (bounded memory on
 * a ~900 MB install), the content type, and the mechanical download name.
 *
 * The upload operations are the wave text's three routes as one slice —
 * start (the SERVER issues the upload id), chunk (index + offset, bytes
 * separate), complete (size + SHA-256 check). Result types alias the staging
 * module's own exports — one source per shape; a named rejection is thrown by
 * the staging module as a `DomainError` with a stable reason in `details`
 * (BR-10's i18n key) and reaches the route through the shared error mapping.
 */
export type BackupDownload = CreatedVtBackup;

/** A staged upload's start result: the server-issued id plus its paths. */
export type BackupUploadStarted = StagedUploadStart;

/** The staged file's size after one accepted chunk — the client's next offset. */
export type BackupUploadProgress = StagedUploadProgress;

/** The verified staged archive, left in place for BR-5's validation. */
export type BackupUploadCompleted = CompletedStagedUpload;

/**
 * One chunk append: WHO (the server-issued `uploadId`), WHERE (the declared
 * `offset` — accepted only when it equals the staged file's current size),
 * the progress metadata (`index` — carried for the wire contract; the staged
 * position is keyed on the offset alone), and the raw BYTES (`data`, never
 * base64 — the route reads the body once and hands the slice over).
 */
export type BackupUploadChunkInput = BackupUploadChunkRequest & {
  readonly uploadId: string;
  readonly data: Uint8Array;
};

/** The completion call: WHICH upload, the declared total `size` and `sha256`. */
export type BackupUploadCompleteInput = BackupUploadCompleteRequest & {
  readonly uploadId: string;
};

/**
 * The validated staged backup (BR-5): the preview the restore flow shows —
 * VT version and date (null for a legacy data-dir zip, which carries no
 * manifest), counts per ROOT_ENTITIES root table, `secretsIncluded`,
 * `tracesIncluded`, the dropped-entries list the exclusion rule reports, and
 * (BR-7 — the adapter always supplies the runtime-seam db path) the merge
 * analysis's per-root new/identical/conflict counts — ALIASED from the
 * validator's own export (one source per shape). The value also carries the
 * server-side staging facts (`extractionDir`, `dbFile`, `rootPrefix`, the
 * parsed `manifest`) BR-6's swap reads; the WIRE response exposes only the
 * preview fields and the dropped list — the staging paths stay server-side,
 * exactly as the upload start keeps its paths off the wire.
 */
export type BackupValidated = ValidatedBackup;

/**
 * The validate call: WHICH completed upload to validate. The wire body IS the
 * input — `backupValidateRequestSchema` carries the upload id (`uploadId` in
 * the JSON body, per the route's contract; the id is handed to the validator
 * as-is and the validator's staging-layout guard is what refuses a hostile
 * value with a named rejection) — so the runtime input aliases the parsed
 * body type.
 */
export type BackupValidateInput = BackupValidateRequest;

/**
 * The restore request (BR-6 wave 4 + BR-8): WHICH validated upload to
 * restore, the mode the user chose, and — for `merge` — the ONE conflict
 * choice for all conflicts. The domain re-gates behind the schema, so a
 * hostile value reaches its named `unsupported_restore_mode` (or a merge
 * without a choice its named `missing_conflict_policy`) rejection instead of
 * a generic 400. A REPLACE stages and writes nothing live: the restore
 * point, the marker and the staged set all land under the excluded backups/
 * tree, and the swap itself is the NEXT start's hook. A MERGE (BR-13)
 * applies to the working installation while the server runs — no marker, no
 * restart.
 */
export type BackupRestoreInput = BackupRestoreRequest;

/**
 * What the restore route answers (BR-6 + BR-13c): a REPLACE's staging answer
 * carries `restartRequired: true` (the non-dismissable restart notice is
 * BR-10's), the mode, the restore point's file name, the staging nonce, and
 * the restore points retention removed; a MERGE's answer (BR-13c) carries
 * `restartRequired: false` — it applied to the working installation, no
 * restart — with the same echo fields. ALIASED from the staging modules' and
 * the live apply's own exports (one source per shape). The route may expose
 * the subset it answers with; the shape is this union.
 */
export type BackupRestoreAnswer = StagedReplaceRestore | AppliedMergeRestore;

/**
 * The last restore's recorded outcome (BR-6): what the live merge (BR-13c)
 * or the start-up hook's swap wrote to `backups/restore-result.json` — ok,
 * or failed with its stable reason code
 * (`swap_failed`, `recovery_incomplete`, or a gate refusal such as
 * `corrupt_marker` / `unsupported_marker_version`) plus the human `detail` —
 * ALIASED from the hook module's own export (one source per shape). Null when
 * no outcome is recorded: no restore has ever run, or the file is unreadable
 * (the next restore rewrites it) — the safe reading for a status display.
 *
 * RV-11 — the merge's accounting rides an APPLIED merge outcome as
 * `mergeAccounting` (`MergeAccounting`, one shape from
 * `domain/backup/merge-accounting.ts`): `conflictPolicy` (the ONE choice the
 * merge ran under), `applied` (`inserted` / `overwritten` /
 * `keptBoth`, unit: entities), the per-table skip records —
 * `skippedEntities` (entities skipped whole: a family FK points into a
 * family that does not arrive), `skippedRows` (rows whose rewritten
 * identity still collides with a current row; an overwritten root's own
 * insert refusal is NOT a skip), `skippedJsonDocuments` (documents carried
 * unparseable as they came, keyed `<table>.<column>`),
 * `promotedDependents` / `restoredTraceRows` / `lostDependentRows` (RV-8's
 * dependent accounting, per root table / per table), `missingFileItems`
 * (per root+id list), `fileItems` (the file plan's counts, unit: items) —
 * and `previewDrift`, the stable reason codes for WHY the result may
 * differ from the confirmed preview (`library_changed_during_staging`,
 * `library_changed_after_copy`), present only when it may (BR-13c: the live
 * merge records no drift — no copy can be overtaken; the field survives for
 * the records older builds wrote).
 *
 * BR-13c — the live merge's failed file operations ride an APPLIED outcome
 * as `failedFiles`, one `{ name, reason }` per operation that did not land
 * (the data-dir-relative target path and the failure's message): the
 * database's half is whole by the engine's one transaction, and a failed
 * operation is never absorbed into a clean answer. Absent when every
 * operation landed.
 */
export type BackupRestoreStatus = PendingRestoreResult | null;

/**
 * The running restore preparation's step facts (OF-13), aliased from the
 * progress module's own export (one source per shape) — the wire answer of
 * `GET /api/backup/restore/progress` (and of the recovery app's
 * `/api/recovery/restore/progress` twin, which answers the same record).
 *
 * `active` — a preparation is running RIGHT NOW (the validating facts, the
 * staging facts or a live merge's facts ride: which restore (`operation`),
 * the mode when it is known (null while a preview is being validated), the
 * phase, and the step). `staged` — the preparation completed and the process
 * is inside its exit grace for the swap (the facts are already cleared; the
 * surfaces show their completion notices, not the steps). Both false —
 * nothing is going on, every fact null. (BR-13c removed the old `repeated`
 * second-pass flag: its producers were the merge's freshness pass — gone
 * with the staged copy — and the restore point's retake, which now just
 * moves the running mark back.)
 *
 * The step codes are the progress module's stable vocabulary
 * (`RestoreProgressStep`): `extract`, `checks`, `database`,
 * `merge-analysis` (the validating four), `merge`, `media-ops`,
 * `restore-point`, `retention`, `marker` (the stagers' and the live
 * apply's). The interface's sentence keys map from them.
 */
export type RestoreProgressWireResponse = RestoreProgressSnapshot;

/**
 * The wire preview the validate route answers (BR-10 reads it): exactly the
 * preview fields plus the dropped-entries list — the server-side staging
 * facts (`extractionDir`, `dbFile`, `rootPrefix`, the parsed `manifest`)
 * stay off the wire. Declared HERE so the route and the web client share one
 * declaration of the shape (the recovery contract's precedent).
 */
export interface BackupValidateWireResponse {
  /** The VT version that produced the backup; null for a legacy zip. */
  readonly vtVersion: string | null;
  /** When the backup was created; null for a legacy zip. */
  readonly createdAt: string | null;
  /** Rows per ROOT_ENTITIES root table in the extracted DB. */
  readonly entityCounts: Readonly<Record<string, number>>;
  /** Per-root new/identical/conflict counts against THIS install (BR-7).
   *  Never-analysed roots carry zeros. Since RV-9 the keys also name the
   *  file-only content roots (merge-file-plan.ts's MERGE_FILE_ROOTS —
   *  `themes` and one key per supported user skill root), so file-backed
   *  themes and skills participate in the preview and the conflict choice
   *  like every other content. Since BR-12c the `chats` entry additionally
   *  always carries `added` (chats the backup merely adds to — a branch only
   *  it has, unused rerolls; not a conflict, no policy asked for them),
   *  `branchConflicts` and `chatWideConflicts` (the conflicting chats split
   *  by where their difference lies — a branch changed on both sides vs the
   *  chat's own row, a chat-wide row or a binding; a chat carrying both
   *  scopes counts in both and once in `conflict`), and its `identical`
   *  absorbs the no-op chats (rows differ, nothing to bring: `identical` =
   *  both − conflict − added). Every other root keeps its three buckets. */
  readonly mergeAnalysis: MergeAnalysis;
  readonly secretsIncluded: boolean;
  readonly tracesIncluded: boolean;
  /** Every extracted entry the exclusion list removed, with its reason. */
  readonly droppedEntries: readonly DroppedArchiveEntry[];
  /** Whether THIS request reaches the server directly from the machine it
   *  runs on — the ONE `isDirectLocalRequest` derivation, answered per
   *  request (RV-0). The section's confirm warns from it: a restore
   *  confirmed from ANOTHER device closes Vibe Tavern and it must be started
   *  again on the device it runs on. */
  readonly directLocal: boolean;
}

/**
 * The Data section's archive surface (BR-10): the list of what lies in
 * `backups/`, the staging of one of those archives for the restore swap, and
 * the per-row delete — the recovery mode's machinery reused, not rebuilt.
 * Since RV-0 (the owner's remote-boundary decision of 2026-12-12: Vibe
 * Tavern is single-user) every one of the three answers EVERY device the
 * owner authorized — the BR-10 direct-local gate is gone; a staged restore
 * ends the process whoever confirmed it, and the LIST carries the per-request
 * `directLocal` fact (the ONE `isDirectLocalRequest` derivation) so a
 * restore confirmed from another device warns, in its confirm, that Vibe
 * Tavern will close and must be started again on the device it runs on.
 * Refusals are the staging's named `DomainError`s (`invalid_archive_name`,
 * `archive_not_found`, `staging_in_progress`, and — RV-4, the delete's
 * protection — `protected_by_pending_restore`) and the validator's stable
 * reasons, through the shared error mapping.
 */
/** The body of the archive restore and the archive delete: the ONE wire name
 *  schema (`recoveryRestoreRequestSchema` — the recovery screen's shape). */
export type BackupArchiveNameRequest = RecoveryRestoreRequest;

/** Re-exported under the contract's names — the wire item shapes the web client reads.
 *  The archive restore's ANSWER is not re-declared here: it IS the recovery
 *  contract's `RecoveryRestoreResponse` (one declaration, imported above).
 *  The merge accounting rides `BackupRestoreStatus` (`mergeAccounting`) and
 *  the live merge's answer — re-exported with its drift-reason vocabulary
 *  so the client renders the record from the ONE declaration. */
export type { RestorableArchive, RestorableArchiveKind };
export type { MergeAccounting, MergePreviewDriftReason } from "../../domain/backup/merge-accounting.js";

/**
 * The Data section's surface of the folders completed restores moved aside
 * (RV-15, plan item 15 — the owner's decision of 2026-12-12: show the disk
 * space occupied by prior installs in `backups/replaced-<timestamp>/` in
 * Settings → Data and offer manual removal of completed copies; protect any
 * copy still required for recovery; the owner's decision of 2026-12-23: the
 * list carries two kinds of rows — "Prior install" and "Files overwritten
 * by a merge" — under the two folder names, `replaced-<timestamp>` and
 * `replaced-by-merge-<timestamp>`). The inventory lists EVERY entry
 * directly in `backups/` whose WHOLE name matches either folder pattern the
 * writers themselves write — with the recursive size, the name's own moment
 * (identity), the row's `kind`, and per-entry `removable` answered through
 * the ONE classifier the domain's manual removal rechecks at deletion time.
 * NO automatic deletion exists anywhere on this surface: the removal is the
 * user's explicit, confirmed choice (the confirmation dialog is RV-16's),
 * one named folder at a time. Refusals are the domain's named
 * `DomainError`s through the shared error mapping, with the stable reasons
 * documented on the operations below.
 */
/** One moved-aside row — aliased from the domain module's own export (one
 *  source per shape). The fields RV-16 renders: `name` (the folder's whole
 *  name, the identity the delete names), `kind` (the row's two kinds —
 *  "install", the copy a replace's swap set aside, or "merge", the files a
 *  live merge overwrote), `replacedAt` (ISO UTC — the stamp encoded in the
 *  name, the moment the folder's name says), `bytes` (the recursive size,
 *  links never followed), `removable` (may be removed NOW), and
 *  `blockedReason` — null when removable, else one of the stable codes
 *  below. */
export type { PriorInstallEntry, PriorInstallBlockedReason, PriorInstallKind };

/** The body of the prior-install delete: the folder's whole NAME directly in
 *  `<dataDir>/backups/` — it travels as the DELETE path parameter, and the
 *  domain's ONE name-pattern gate refuses anything else before any path is
 *  built. */
export interface PriorInstallNameRequest {
	readonly name: string;
}

export interface BackupRuntimeApi {
  createBackup: (input: BackupCreateRequest) => Promise<BackupDownload>;
  /**
   * Every `.vtbackup` FILE directly in `<dataDir>/backups/`, newest first,
   * with size, date and the name's kind (auto-backup / pre-restore / other)
   * — NOT validated here; the chosen archive is validated in full when it is
   * staged. ALIASED from the staging module's export (one source per shape).
   */
  listBackupArchives: () => Promise<readonly RestorableArchive[]>;
  /**
   * Stage ONE archive already in `backups/` for the replace-restore swap —
   * since RV-4 (plan item 4, the owner's decisions of 2026-12-12) through
   * `stageHealthyArchiveRestore`: the way an uploaded replace is staged —
   * the archive hard-linked into the validator's layout and validated IN
   * FULL first (a refused archive never costs a restore point), then a
   * fresh, verified restore point of the current state, then its retention,
   * then the marker LAST — naming the restore point and the source archive,
   * with no `origin`. The owner's rule bounds it: a restore point that
   * cannot be written or verified NEVER refuses the restore — the staging
   * goes on without one and the marker takes the recovery variant's own
   * form (`origin: "recovery"`, `restorePoint: null` — that form means
   * exactly this, a current state that could not be archived); the fact
   * rides the recorded outcome's null `restorePoint` after the restart. The
   * swap never deletes — every current item moves aside into
   * `backups/replaced-<timestamp>/`. The marker's `kind` travels (`full` /
   * `db-only` — a db-only archive swaps the DB alone and leaves every file
   * as it is). The caller schedules the updater-path exit ONLY after a
   * completed staging. The RECOVERY screen's restore keeps
   * `stageRecoveryRestore` — no restore point by definition.
   */
  restoreBackupArchive: (input: BackupArchiveNameRequest) => Promise<RecoveryRestoreResponse>;
  /**
   * Delete ONE named archive directly in `backups/`; a vanished archive is
   * the named NotFound. Since RV-4 an archive a LIVE pending-restore marker
   * still names — its restore point or its staged-from source archive — is
   * the named Conflict with the stable reason `protected_by_pending_restore`
   * (the sentence the interface shows for it is RV-12's), as is any archive
   * while a live marker cannot be read at all.
   */
  deleteBackupArchive: (input: BackupArchiveNameRequest) => Promise<void>;
  /** Begin one staged upload; the id is generated server-side. */
  startBackupUpload: () => Promise<BackupUploadStarted>;
  /** Append one chunk at its declared offset (the resume point on mismatch). */
  appendBackupUploadChunk: (input: BackupUploadChunkInput) => Promise<BackupUploadProgress>;
  /** Verify size + SHA-256; any mismatch removes the staged upload. */
  completeBackupUpload: (input: BackupUploadCompleteInput) => Promise<BackupUploadCompleted>;
  /**
   * Validate one completed staged upload: extract, check in the wave's order
   * (safe unzip → manifest-or-legacy shape → exclusion drop → checksums →
   * `PRAGMA integrity_check` → schema-version comparison → BR-7's merge
   * analysis), and return the preview or refuse. The adapter supplies the
   * running install's migration journal through the stores seam (routes
   * never run SQL; the validator never opens the live DB) and the runtime
   * db path the merge analysis reads the current install through (opened
   * read-only there). A newer schema or formatVersion is refused as needing
   * a newer Vibe Tavern.
   *
   * The preview carries the merge analysis (BR-7): per ROOT_ENTITIES root,
   * how many backup entities are new (only in the backup), identical (on
   * both sides with no differing row) and in conflict (on both sides with
   * at least one differing row). Never-analysed roots — the traces family,
   * the `assets` pseudo-root — carry zeros: the current install wins there.
   * Since BR-12c the chats entry carries the three extra fields documented
   * on `mergeAnalysis` above: a chat is a conflict only for a branch
   * changed on both sides or a chat-wide difference, and what the backup
   * merely adds to an existing chat counts under `added` — the preview asks
   * for a policy only for the conflicts.
   *
   * Stable refusal reasons in `details.reason` (BR-10's i18n keys):
   * `invalid_staging_path`, `unknown_upload`, `unsafe_entry`,
   * `duplicate_entry`, `corrupt_archive`, `invalid_manifest`,
   * `newer_format_version`, `not_a_backup`, `unlisted_entry`,
   * `missing_entry`, `checksum_mismatch`, `db_missing`, `corrupt_db`,
   * `schema_newer`, `db_upgrade_failed` (the backup's database cannot be
   * brought to this VT's shape).
   */
  validateBackupUpload: (input: BackupValidateInput) => Promise<BackupValidated>;
  /**
   * Restore one validated upload (BR-6's staging, BR-13's live apply):
   * validate the staged archive IN FULL again (a refused archive never
   * costs the user a restore point). `mode: "replace"` stages as BR-6
   * staged it: write and verify the COMPLETE restore point of the current
   * state (secrets and traces included — it exists to lose nothing), apply
   * its retention (the newest `RESTORE_POINT_KEEP_COUNT`), write the
   * pending-restore marker LAST — nothing live is written, the live DB is
   * opened read-only at most, and the swap is the NEXT start's hook.
   * `mode: "merge"` (BR-8) applies to the working installation since BR-13
   * (`applyLiveMergeRestore`, no marker, no restart): validate with the
   * kept upgraded snapshot copy, take the restore point and its retention,
   * merge into the working database under the ONE conflict choice, then
   * apply the media/file operations at once (a re-id'd character's media
   * lands under a folder carrying its NEW identity). Refusals carry the
   * stable reasons documented on `validateBackupUpload` plus
   * `unsupported_restore_mode`, `missing_conflict_policy`,
   * `merge_apply_failed`, `staging_in_progress` (BR-10's i18n keys) and
   * `merge_branch_anchor_lost` (BR-12a — a merge refused before anything
   * was written because a branch only the current side has forks from a
   * message the backup's version of its branch does not have; the details
   * name the branch).
   */
  /**
   * Restore one validated upload (BR-6's staging, BR-13's live apply):
   * validate the staged archive IN FULL again (a refused archive never
   * costs the user a restore point). `mode: "replace"` stages as BR-6
   * staged it: write and verify the COMPLETE restore point of the current
   * state (secrets and traces included — it exists to lose nothing), apply
   * its retention (the newest `RESTORE_POINT_KEEP_COUNT`), write the
   * pending-restore marker LAST — nothing live is written, the live DB is
   * opened read-only at most, and the swap is the NEXT start's hook.
   * `mode: "merge"` (BR-8) applies to the working installation since BR-13
   * (`applyLiveMergeRestore`, no marker, no restart): validate with the
   * kept upgraded snapshot copy, take the restore point and its retention,
   * merge into the working database under the ONE conflict choice, then
   * apply the media/file operations at once (a re-id'd character's media
   * lands under a folder carrying its NEW identity). Refusals carry the
   * stable reasons documented on `validateBackupUpload` plus
   * `unsupported_restore_mode`, `missing_conflict_policy`,
   * `merge_apply_failed`, `staging_in_progress` (BR-10's i18n keys) and
   * `merge_branch_anchor_lost` (BR-12a — a merge refused before anything
   * was written because a branch only the current side has forks from a
   * message the backup's version of its branch does not have; the details
   * name the branch).
   * RV-6: a staging refused because a COMPLETED staging
   * still holds the process for its exit grace carries
   * `restore_already_staged` — a reason of its own, never the in-flight
   * one; and a write that overtook the staging's snapshot is answered by
   * taking the copy again (the marker's `libraryChangedAfterCopy` names a
   * write that overtook even the retaken copy), never by refusing the
   * restore (the owner's rule of 2026-12-12).
   */
  restoreBackup: (input: BackupRestoreInput) => Promise<BackupRestoreAnswer>;
  /** Read the last swap's recorded outcome (see {@link BackupRestoreStatus}). */
  readRestoreStatus: () => Promise<BackupRestoreStatus>;
  /**
   * The prior-install inventory (RV-15): every `backups/replaced-<timestamp>`
   * and `backups/replaced-by-merge-<timestamp>` entry with its recursive
   * size, the name's moment, the row's `kind`, and per-entry
   * `removable`/`blockedReason` — see {@link PriorInstallEntry}. Read-only;
   * nothing here deletes.
   */
  listPriorInstalls: () => Promise<readonly PriorInstallEntry[]>;
  /**
   * Remove ONE completed moved-aside folder BY HAND (RV-15) — the user's
   * explicit choice, one named folder at a time, never automatic. The
   * domain re-gates the name behind either whole folder pattern
   * (`replaced-<timestamp>` or `replaced-by-merge-<timestamp>`) and
   * rechecks recovery ownership at deletion time. Stable refusal reasons in
   * `details.reason` (RV-16's i18n keys):
   * `invalid_prior_install_name` (the name is not a whole
   * `replaced-<timestamp>` or `replaced-by-merge-<timestamp>` folder
   * directly in the backups folder), `prior_install_not_found`,
   * `unsafe_prior_install_path` (the entry is a plain file or a symbolic
   * link — never followed, never removed), `protected_by_pending_restore`
   * (a live pending-restore marker exists — the same code the archive
   * delete answers; an unreadable marker refuses under it too).
   */
  deletePriorInstall: (input: PriorInstallNameRequest) => Promise<void>;
}
