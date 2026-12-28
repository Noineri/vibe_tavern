import { z } from "zod";

/**
 * DS-11 part 1 (DATA_DIRECTORY_SWITCH_PLAN wave 4, plan lines 121–123) — the
 * data-directory switch's capability, inspect and confirm contracts.
 * Progress, cancel and recovery are the unit's part 2: they extend this
 * file's vocabulary riding the SAME operation id, so nothing here is
 * reshaped when they land.
 *
 * The corrections' line (2026-12-25) governs every refusal: each carries a
 * STABLE CODE and the FACTS its sentence's placeholders need ({path},
 * {size}, {version}, …) — never a sentence. The sentences are wave 4's
 * ui-texts.json, registered verbatim by the UI units; each code's doc names
 * the key(s) it feeds, or `station:` when no owner-agreed sentence exists
 * yet (the corrections route those to the supervisor).
 *
 * The binding rule (plan line 122): the inspect answer mints an OPAQUE
 * preview id bound server-side to the action and the inspected target's
 * baseline facts; the confirmation takes THAT id and nothing else — the
 * request schema is strict, so a body carrying a path key is refused on
 * the wire before any handler runs. Whether a preview went stale (the
 * target changed after it) is the wiring's re-inspection (DS-5's
 * sameTargetPreview), refused by name with `folder_changed`.
 *
 * Privacy (plan line 123): no tokens, keys or file contents ride these
 * answers — counts, bytes, paths and codes only. The secrets-carried facts
 * of the previews are the action's static sentences (settings_data_move_
 * carries / settings_data_portable_excludes), not per-target wire facts.
 *
 * The install-kind literal list mirrors the ONE classifier
 * (services/api/src/domain/update/install-kind.ts InstallKind) — this
 * package sits below services/api in the dependency graph and cannot
 * import it; the test pins the mirror by value.
 */

// ─── Shared vocabularies ─────────────────────────────────────────────────────

/** The three host actions the feature offers (the Data block's buttons). */
export const DATA_DIRECTORY_INSPECT_ACTIONS = ["move", "connect", "portable"] as const;
export type DataDirectoryInspectAction = (typeof DATA_DIRECTORY_INSPECT_ACTIONS)[number];
export const dataDirectoryInspectActionSchema = z.enum(DATA_DIRECTORY_INSPECT_ACTIONS);

/** The safe inspection kinds (target-inspection.ts's composition): an empty
 *  directory (or a creatable tail), a recognized Vibe Tavern library, or a
 *  folder with unrelated contents (a usable parent for a dedicated child).
 *  `unavailable` and `unsafe` arrive as refusals, never as kinds. */
export const DATA_DIRECTORY_SAFE_TARGET_KINDS = ["empty", "vt-library", "unrelated-contents"] as const;
export type DataDirectorySafeTargetKind = (typeof DATA_DIRECTORY_SAFE_TARGET_KINDS)[number];
export const dataDirectorySafeTargetKindSchema = z.enum(DATA_DIRECTORY_SAFE_TARGET_KINDS);

/** Where the data folder comes from, as the block labels it
 *  (settings_data_location_kind_*): the channel's own default, beside the
 *  program (a ZIP/standalone default or a chosen portable location), or a
 *  folder the user chose. */
export const DATA_DIRECTORY_LOCATION_KINDS = ["default", "portable", "selected"] as const;
export type DataDirectoryLocationKind = (typeof DATA_DIRECTORY_LOCATION_KINDS)[number];
export const dataDirectoryLocationKindSchema = z.enum(DATA_DIRECTORY_LOCATION_KINDS);

/** All six install kinds — the classifier's mirror (see the header). */
export const DATA_DIRECTORY_INSTALL_KINDS = ["standalone", "inno-setup", "docker", "npm", "android", "dev"] as const;
export type DataDirectoryInstallKind = (typeof DATA_DIRECTORY_INSTALL_KINDS)[number];
export const dataDirectoryInstallKindSchema = z.enum(DATA_DIRECTORY_INSTALL_KINDS);

// ─── The named refusals ──────────────────────────────────────────────────────
// One vocabulary for every surface: inspect, confirm and (part 2) the
// operation's progress and recovery answers. Doc lines carry the ui-texts
// key each code feeds and the domain source the wiring maps from.

/**
 * The refusal union — stable codes + placeholder facts, flat on the refusal
 * object. Strict per arm: a fact key beyond the code's shape is a wiring
 * bug, refused on the wire.
 */
export const dataDirectoryRefusalSchema = z.discriminatedUnion(
  "code",
  [
    // ── Availability (settings_data_location_unavailable_*): the whole
    //    feature is out for this launch or session. `remote` is minted by
    //    the local gate (DS-12) for a non-local client.
    z.object({ code: z.literal("unavailable_android") }).strict(),
    z.object({ code: z.literal("unavailable_docker") }).strict(),
    z.object({ code: z.literal("unavailable_dev") }).strict(),
    z.object({ code: z.literal("unavailable_remote") }).strict(),

    // ── The target refuses the inspection (settings_data_open_refused_*).
    //    `path` is the folder's REAL resolved path — the same fact the
    //    preview rendered, so the user can tell which folder spoke.
    /** self-copy (target-safety.ts: the target IS the active root). */
    z.object({ code: z.literal("current_folder"), path: z.string().min(1) }).strict(),
    /** nesting, either direction (target-safety.ts; the domain's direction
     *  fact stays in the logs — both sentences say "inside or contains"). */
    z.object({ code: z.literal("nested_folder"), path: z.string().min(1) }).strict(),
    /** an in-use root (target-safety.ts: the active/pending/previous
     *  locations the caller supplied). */
    z.object({ code: z.literal("folder_in_use"), path: z.string().min(1) }).strict(),
    /** at or inside the distribution's own program directory (target-
     *  safety.ts's application_directory family; the distribution's own
     *  `data/` child is the ONE sanctioned exception and answers safe).
     *  station: no agreed sentence yet — the supervisor is putting the
     *  three target-safety codes to the owner; their sentences land in
     *  ui-texts.json before the interface parts run. */
    z.object({ code: z.literal("application_directory"), path: z.string().min(1) }).strict(),
    /** at or inside one of the updater's rollback directories
     *  (target-safety.ts's application_rollback_directory family,
     *  update-rollback-names.ts's ONE list). Same station as
     *  application_directory. */
    z.object({ code: z.literal("application_rollback_directory"), path: z.string().min(1) }).strict(),
    /** the target's existing chain contains a symbolic link or junction
     *  (target-safety.ts's link_escape family: a link's destination can
     *  change under the recorded absolute location, so a link-mediated
     *  target is refused however safe its real end looks). Same station
     *  as application_directory. */
    z.object({ code: z.literal("link_escape"), path: z.string().min(1) }).strict(),
    /** cannot be reached at all (target-inspection.ts's unavailable family:
     *  missing_ancestor, not_a_directory, unreadable, broken_link). */
    z.object({ code: z.literal("folder_unavailable"), path: z.string().min(1) }).strict(),
    /** the library's database is damaged (library-db-preview.ts:
     *  corrupt_db | not_vt_database). */
    z.object({ code: z.literal("damaged_data"), path: z.string().min(1) }).strict(),
    /** the library's schema is NEWER than this build (library-db-preview.ts:
     *  schema_newer). `version` fills the sentence's {version} — the library
     *  stamp's appVersion (DS-3b, the version of the Vibe Tavern that last
     *  wrote the library), null where the stamp names none (a pre-DS-3b
     *  stamp, or a newer FORMAT version this build never interprets). */
    z
      .object({ code: z.literal("newer_version"), path: z.string().min(1), version: z.string().min(1).nullable() })
      .strict(),
    /** a write was refused (settings_data_open_refused_unwritable) — DS-8's
     *  library_unwritable / settings_unwritable and the access-errno family
     *  (location-refusal.ts isAccessRefusalCode). */
    z.object({ code: z.literal("folder_unwritable"), path: z.string().min(1) }).strict(),
    /** the target changed after the preview (settings_data_open_refused_
     *  changed) — sameTargetPreview's mismatch, at re-inspection or at the
     *  confirmation's recheck (the domain's target_changed_after_preview). */
    z.object({ code: z.literal("folder_changed"), path: z.string().min(1) }).strict(),
    /** the distribution's own program cannot vouch for its portable payload —
     *  the shipped manifest is missing, unreadable or malformed (windows-
     *  payload-manifest.ts's three reasons, carried verbatim as the `reason`
     *  fact: to the user they are one cause with one next step — owner,
     *  2026-12-27), or fails its structural verification at operation time
     *  (windows-payload-inventory.ts's partial_payload,
     *  mixed_version_payload, unreadable_drizzle_journal — the DS-12 wiring
     *  carries them through the composition's `source_program_refused`
     *  under this same code, each naming its own cause per the one-to-one
     *  ruling; station: no sentences for the three structural reasons yet —
     *  the supervisor puts them to the owner with the manifest family's).
     *  A portable copy cannot be built from an unverified program, so this
     *  refuses the portable preview; the composition's
     *  `source_program_refused` at operation time maps to the same code, so
     *  the failure screen reads the same sentence. Station: no sentence yet —
     *  the owner's two sentences land in ui-texts.json before the interface
     *  part runs. No path fact: the refusal is about the program, not about
     *  a folder the user chose. */
    z
      .object({
        code: z.literal("program_unverified"),
        reason: z.enum([
          "payload_manifest_missing",
          "payload_manifest_unreadable",
          "payload_manifest_malformed",
          "partial_payload",
          "mixed_version_payload",
          "unreadable_drizzle_journal",
        ]),
      })
      .strict(),

    // ── Coordination refusals (the operation cannot even start).
    /** another operation holds the stage (settings_data_open_busy) — the
     *  wiring maps copy_in_progress, restore_hold_active and
     *  update_in_progress here; station: whether an UPDATE earns the same
     *  sentence is unconfirmed. */
    z.object({ code: z.literal("busy") }).strict(),
    /** station: no agreed sentence — the confirmation's id binds nothing
     *  (unknown, consumed or expired): the malformed-confirmation refusal
     *  the plan names. */
    z.object({ code: z.literal("preview_unknown") }).strict(),
    /** station: no agreed sentence — copy-operation.ts's writers_active
     *  (the busy answer never went quiet within the drain window). */
    z.object({ code: z.literal("writers_active") }).strict(),
    /** station: no agreed sentence — copy-operation.ts's target_reserved
     *  (another operation's journal claim holds the target). */
    z.object({ code: z.literal("target_reserved") }).strict(),
    /** station: no agreed sentence — the publication's occupied target
     *  (a published package/library already at the destination). */
    z.object({ code: z.literal("target_occupied") }).strict(),
    /** The walk met a file whose name cannot exist at the destination
     *  (settings_data_refused_unmappable_path — the supervisor's provisional
     *  sentence, ui-texts.json 2026-12-27). `path` fills the sentence's
     *  {path}: the FIRST offender's data-dir-relative path — the walk
     *  answers a list of offenders, the sentence names one file, and the
     *  walk's fixed order decides which (copy-inventory.ts's refusal
     *  order: unmappable first). */
    z.object({ code: z.literal("unmappable_path"), path: z.string().min(1) }).strict(),
    /** settings_data_refused_newer_stamp — the supervisor's provisional
     *  sentence, ui-texts.json 2026-12-27 (DS-13.5): the operation's own
     *  mint at the source stamp read and the staging conflict's
     *  settleRefused. */
    z.object({ code: z.literal("newer_stamp_unreadable") }).strict(),

    // ── Operation failure causes — the {cause} slot of the move/portable
    //    failed titles (settings_data_move_cause_* /
    //    settings_data_portable_failed_title), each with its hint sentence.
    /** settings_data_move_cause_disk_full (+ hint_disk_full): `required`
     *  and `free` come from requiredBytes/freeBytes, null when the probe
     *  itself was refused. */
    z
      .object({
        code: z.literal("disk_full"),
        requiredBytes: z.number().int().nonnegative().nullable(),
        freeBytes: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    /** settings_data_move_cause_drive_removed (+ hint_drive_removed). */
    z.object({ code: z.literal("drive_removed") }).strict(),
    /** settings_data_move_cause_files_changed (+ hint_files_changed) — the
     *  domain's source_changed_during_copy. */
    z.object({ code: z.literal("files_changed") }).strict(),
    /** settings_data_move_cause_checksum (+ hint_checksum) — the
     *  verification family: staged_content_mismatch and db_check_failed
     *  (the snapshot did not survive its own check). */
    z.object({ code: z.literal("checksum") }).strict(),
    /** settings_data_move_cause_access (+ hint_access) — the access-errno
     *  family at operation time. */
    z.object({ code: z.literal("access") }).strict(),

    // ── Part 2: the lifecycle's and the recovery surface's own refusals.
    /** first_use_not_enough_space — the first-use copy's space pre-check
     *  (the chooser answers before any operation starts); `requiredBytes`
     *  fills the sentence's {size}. */
    z.object({ code: z.literal("insufficient_space"), requiredBytes: z.number().int().nonnegative() }).strict(),
    /** station: no agreed sentence — the cancel's id names no cancellable
     *  operation (unknown, already terminal, or past publication — the
     *  wiring folds DS-7's `false` answers here). */
    z.object({ code: z.literal("operation_not_cancellable") }).strict(),
    /** station: no agreed sentence — the staged-switch cancel's id binds no
     *  pending choice (applied at a boot, cancelled, or superseded). */
    z.object({ code: z.literal("switch_unknown") }).strict(),
    /** station: no agreed sentence — a confirm-demanding recovery action
     *  (DATA_DIRECTORY_RECOVERY_CONFIRM_ACTIONS) arrived with `confirm:
     *  false`. The UI never sends it; the wire refuses it by name. */
    z.object({ code: z.literal("confirmation_required") }).strict(),

    // ── The override variable's removal (settings_data_location_override_
    //    remove's action, DS-13). The supervisor's ruling of 2026-12-27: the
    //    contract shape lands with the block; the route, the adapter method
    //    and the Windows mechanism are the DS-12.4 backend part.
    /** settings_data_location_override_machine_env — the variable lives at
     *  MACHINE level in the Windows environment. The app never touches a
     *  computer-wide variable (corrections item 8), so the removal refuses
     *  by name and the block's sentence carries the manual steps (the
     *  owner's sentence, added to ui-texts.json 2026-12-27). */
    z.object({ code: z.literal("override_machine_env") }).strict(),
  ],
);

/** The stable refusal codes, derived once from the union's arms. */
export type DataDirectoryRefusalCode = z.infer<typeof dataDirectoryRefusalSchema>["code"];
export type DataDirectoryRefusal = z.infer<typeof dataDirectoryRefusalSchema>;

// ─── Capability ──────────────────────────────────────────────────────────────

/**
 * What this launch can do with the data folder — the Data block's ground
 * truth (corrections items 1, 6, 8). The managed arm carries the
 * active/pending locations (plan line 123): the active location with its
 * block kind, the staged switch awaiting the restart, the previous working
 * location, the VIBE_TAVERN_DATA_DIR override's provenance, and DS-8's
 * read-only-program-folder fallback. `portableCopyAvailable` is the
 * Windows installer and ZIP channels only (the corrections' item 1); the
 * rest of the actions are open on every managed launch, override or not
 * (item 8). The unavailable arm mirrors the unmanaged channels plus the
 * remote client (DS-12's local gate answers `remote`).
 */
export const dataDirectoryCapabilitySchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("managed"),
      /** The managed channels only (location-policy.ts MANAGED_INSTALL_
       *  KINDS: standalone = the Windows ZIP, inno-setup, npm). */
      installKind: z.enum(["standalone", "inno-setup", "npm"]),
      portableCopyAvailable: z.boolean(),
      activeLocation: z
        .object({ path: z.string().min(1), kind: dataDirectoryLocationKindSchema })
        .strict(),
      /** The staged switch (the selection record's pendingChoice) —
       *  `operationId` is the staging operation's id, the apply/cancel's
       *  key (part 2 rides it); `chosenAt` is the ISO instant. */
      pendingSwitch: z
        .object({
          location: z.string().min(1),
          operationId: z.string().min(1),
          chosenAt: z.string().min(1),
        })
        .strict()
        .nullable(),
      /** The previous working location's path, when the record keeps one. */
      previousLocation: z.string().min(1).nullable(),
      /** The data root is set by VIBE_TAVERN_DATA_DIR; `source` is where
       *  the variable lives as far as the app can tell (the corrections'
       *  item 8): the user's Windows environment (the removable one), a
       *  machine-level one, or the launching shortcut/script. */
      override: z.object({ source: z.enum(["user-env", "machine-env", "launcher"]) }).strict().nullable(),
      /** DS-8's read-only-program-folder fallback (notice_program_readonly_*):
       *  the record's file, the one reason this build fell back, and the
       *  program folder the write was refused for — the notice's {programDir}
       *  (DS-14.3's agreed fact); the notice's {dataDir} is the arm's own
       *  activeLocation.path, never a second spelling of it. */
      settingsFallback: z
        .object({
          file: z.string().min(1),
          reason: z.literal("program_dir_unwritable"),
          programDir: z.string().min(1),
        })
        .strict()
        .nullable(),
    })
    .strict(),
  z
    .object({
      status: z.literal("unavailable"),
      /** android | docker | dev = the unmanaged channels (location-policy's
       *  SwitchingUnavailableReason, the settings_data_location_unavailable_
       *  * sentences); `remote` = a non-local client (DS-12's gate). */
      reason: z.enum(["android", "docker", "dev", "remote"]),
    })
    .strict(),
]);

export type DataDirectoryCapability = z.infer<typeof dataDirectoryCapabilitySchema>;

// ─── Inspect ─────────────────────────────────────────────────────────────────

/** The inspect request: WHICH action the user started and the folder the
 *  selection returned (absolute; the wiring validates the shape —
 *  target-inspection.ts refuses a relative path loudly). Strict. */
export const dataDirectoryInspectRequestSchema = z
  .object({
    action: dataDirectoryInspectActionSchema,
    path: z.string().min(1),
  })
  .strict();

export type DataDirectoryInspectRequest = z.infer<typeof dataDirectoryInspectRequestSchema>;

/** The target facts every inspected answer carries — the normalized
 *  spelling and the REAL resolved path (aliases folded), existence and the
 *  top-level entry count (target-inspection.ts InspectedTargetFacts' wire
 *  slice; the dbStamp baseline stays server-side inside the preview id's
 *  binding, never on the wire). */
export const dataDirectoryInspectedTargetSchema = z
  .object({
    spelled: z.string().min(1),
    real: z.string().min(1),
    exists: z.boolean(),
    topLevelEntryCount: z.number().int().nonnegative(),
  })
  .strict();

export type DataDirectoryInspectedTarget = z.infer<typeof dataDirectoryInspectedTargetSchema>;

/** A recognized library's facts (library-db-preview.ts's ok row) — counts
 *  and stamps, never contents. `version` is the sentence's {version} fact —
 *  the library stamp's appVersion (DS-3b), null where the stamp names none
 *  (see the newer_version refusal's doc). `schemaOlder` is the older-note
 *  fact (settings_data_open_older_note — an upgrade note, not a refusal).
 *  `libraryToken` is the library's identity when it carries a stamp;
 *  inspecting never writes one. */
export const dataDirectoryLibraryFactsSchema = z
  .object({
    chatCount: z.number().int().nonnegative(),
    characterCount: z.number().int().nonnegative(),
    lastActivityAt: z.string().min(1).nullable(),
    version: z.string().min(1).nullable(),
    schemaOlder: z.boolean(),
    libraryToken: z.string().min(1).nullable(),
  })
  .strict();

export type DataDirectoryLibraryFacts = z.infer<typeof dataDirectoryLibraryFactsSchema>;

/**
 * One backup the portable copy leaves behind — the owner's decision of
 * 2026-12-27: a portable copy proceeds WITHOUT the backups the copy
 * inventory cannot vouch for (copy-inventory.ts's three verification
 * families, named verbatim as the `reason`), and the preview tells the
 * user which ones stay behind and why; a refused backup never fails the
 * preview. `path` is the file's path inside the data tree (the walk's
 * `/`-joined relative spelling). Empty when the copy carries every
 * backup. The same array rides the completed operation status (what
 * actually stayed); the sentences are ui-texts', registered before the
 * interface part runs.
 */
export const DATA_DIRECTORY_LEFT_BEHIND_BACKUP_REASONS = [
  "unrecognized_backup_file",
  "unverifiable_backup_archive",
  "backup_archive_access_material",
] as const;
export const dataDirectoryLeftBehindBackupSchema = z
  .object({
    path: z.string().min(1),
    reason: z.enum(DATA_DIRECTORY_LEFT_BEHIND_BACKUP_REASONS),
  })
  .strict();
export type DataDirectoryLeftBehindBackup = z.infer<typeof dataDirectoryLeftBehindBackupSchema>;

/**
 * The inspect answer. Safe kinds mint the preview id — opaque, bound
 * server-side to THIS action and the target's baseline facts; refusals
 * answer the named code. One arm per action, so each carries exactly the
 * facts its preview renders:
 *
 * - move: from (`source`, the active root) and to, the sizes the preview
 *   states (sourceBytes, requiredBytes, freeBytes — null free when the
 *   target volume's probe refused), the dedicated subfolder when the
 *   destination holds other files (the corrections' item 3 — the preview
 *   says so), and the recognized library when the destination IS one (the
 *   preview then offers connection only — the plan's line).
 * - connect: the target's kind, the recognized library's facts, and
 *   `parentCandidate` — true exactly for unrelated contents, the fact the
 *   dedicated-child offer builds on (the plan's line).
 * - portable: the program's and data's bytes (the {program} and {data} of
 *   settings_data_portable_required), the room ask and the free probe, and
 *   `leftBehindBackups` — the backups the copy leaves behind (the owner's
 *   decision of 2026-12-27: the inventory cannot vouch for them, the copy
 *   proceeds without them, and the preview says which stay and why; a
 *   refused backup never fails the preview).
 *
 * A plain union of strict arms: three arms share the `inspected` status
 * literal, and zod's discriminated union needs unique literals — the
 * action/status pair discriminates at the type level all the same.
 */
export const dataDirectoryInspectAnswerSchema = z.union([
  z
    .object({
      status: z.literal("inspected"),
      action: z.literal("move"),
      previewId: z.string().min(1),
      source: z.string().min(1),
      target: dataDirectoryInspectedTargetSchema,
      kind: dataDirectorySafeTargetKindSchema,
      subfolder: z
        .object({ name: z.string().min(1), path: z.string().min(1) })
        .strict()
        .nullable(),
      library: dataDirectoryLibraryFactsSchema.nullable(),
      sourceBytes: z.number().int().nonnegative(),
      requiredBytes: z.number().int().nonnegative(),
      freeBytes: z.number().int().nonnegative().nullable(),
    })
    .strict(),
  z
    .object({
      status: z.literal("inspected"),
      action: z.literal("connect"),
      previewId: z.string().min(1),
      target: dataDirectoryInspectedTargetSchema,
      kind: dataDirectorySafeTargetKindSchema,
      library: dataDirectoryLibraryFactsSchema.nullable(),
      parentCandidate: z.boolean(),
    })
    .strict(),
  z
    .object({
      status: z.literal("inspected"),
      action: z.literal("portable"),
      previewId: z.string().min(1),
      target: dataDirectoryInspectedTargetSchema,
      kind: dataDirectorySafeTargetKindSchema,
      programBytes: z.number().int().nonnegative(),
      dataBytes: z.number().int().nonnegative(),
      requiredBytes: z.number().int().nonnegative(),
      freeBytes: z.number().int().nonnegative().nullable(),
      leftBehindBackups: z.array(dataDirectoryLeftBehindBackupSchema),
    })
    .strict(),
  z
    .object({
      status: z.literal("refused"),
      action: dataDirectoryInspectActionSchema,
      refusal: dataDirectoryRefusalSchema,
    })
    .strict(),
]);

export type DataDirectoryInspectAnswer = z.infer<typeof dataDirectoryInspectAnswerSchema>;

// ─── Confirm ─────────────────────────────────────────────────────────────────

/**
 * THE binding rule (plan line 122): the confirmation takes the preview id
 * and NOTHING else. Strict — a body carrying a `path` (or any other key)
 * is refused on the wire: the user confirms what she was shown, never a
 * second arbitrary path. The server resolves the id to its bound action
 * and target; an id that binds nothing (unknown, consumed, expired) is the
 * named `preview_unknown` refusal.
 */
export const dataDirectoryConfirmRequestSchema = z
  .object({
    previewId: z.string().min(1),
  })
  .strict();

export type DataDirectoryConfirmRequest = z.infer<typeof dataDirectoryConfirmRequestSchema>;

/**
 * The confirm answer. `accepted` mints the operation id — the lifecycle's
 * key that part 2's progress, cancel and recovery contracts ride — and
 * carries the EXPLICIT restart requirement (plan line 123): true when the
 * operation stages a switch the next start applies (move and connect, the
 * corrections' item 2 — the app closes and the user starts it again),
 * false for the portable assembly (the source stays; the user closes and
 * travels). `refused` answers the shared vocabulary — a stale preview is
 * `folder_changed`, a malformed or foreign id is `preview_unknown`, a held
 * stage is `busy`.
 */
export const dataDirectoryConfirmAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("accepted"),
      action: dataDirectoryInspectActionSchema,
      operationId: z.string().min(1),
      restartRequired: z.boolean(),
    })
    .strict(),
  z
    .object({
      status: z.literal("refused"),
      refusal: dataDirectoryRefusalSchema,
    })
    .strict(),
]);

export type DataDirectoryConfirmAnswer = z.infer<typeof dataDirectoryConfirmAnswerSchema>;

// ─── The operation lifecycle (part 2) ────────────────────────────────────────
// Progress, cancel and the staged-switch cancel ride the operation id the
// confirm minted (`accepted.operationId`); the staged switch's key is the
// capability arm's `pendingSwitch.operationId`. ONE request schema serves
// all three — the id and nothing else (the same binding discipline as the
// confirm's preview id, plan line 122).

/**
 * The lifecycle's key request. Strict: a body carrying a path (or any other
 * key) is refused on the wire.
 */
export const dataDirectoryOperationRequestSchema = z
  .object({
    operationId: z.string().min(1),
  })
  .strict();

export type DataDirectoryOperationRequest = z.infer<typeof dataDirectoryOperationRequestSchema>;

/**
 * The progress phases — the wire names for the journal phases DS-7's copy
 * (copy-journal.ts) and DS-10's composition record, each naming the
 * ui-texts step key it feeds:
 *
 * - move (settings_data_move_step_*): `preparing` ← claimed/rechecked,
 *   `snapshot` ← snapshotted, `copying` ← streamed, `verifying` ←
 *   verified, `switching` ← publishing/published/choice-staged (the tail
 *   where the switch is staged for the restart).
 * - portable (settings_data_portable_step_*): `program` ← program-staged,
 *   `data` ← data-staged, `verify` ← rechecked/publishing/published (the
 *   combined verification and the rename).
 *
 * The mapping from the journal phases is the wiring's (DS-12); the phase
 * vocabulary is the ONE list both actions draw from — a move never reports
 * `program`, a portable never `switching`.
 */
export const DATA_DIRECTORY_OPERATION_PHASES = [
  "preparing",
  "snapshot",
  "copying",
  "verifying",
  "switching",
  "program",
  "data",
  "verify",
] as const;
export type DataDirectoryOperationPhase = (typeof DATA_DIRECTORY_OPERATION_PHASES)[number];
export const dataDirectoryOperationPhaseSchema = z.enum(DATA_DIRECTORY_OPERATION_PHASES);

/**
 * The operation's answer, polled by id. Every arm carries the action; the
 * running and completed arms carry the active/pending locations and the
 * EXPLICIT restart requirement (plan line 123). No tokens, keys or file
 * contents — counts, bytes, paths and codes only.
 *
 * - running: the phase and the counters. The totals are nullable until the
 *   walk's boundary fixes them (the journal's filesWalked/walkedBytes);
 *   `pendingLocation` is null until the tail stages the switch.
 * - completed: `restartRequired` true when a switch is staged for the next
 *   start (move — the corrections' item 2), false for the portable
 *   assembly (the source stays). `pendingChoiceRefusal` carries the named
 *   refusal when the copy stands published but the switch's staging was
 *   refused (DS-7's PendingChoiceStaging — a launch under an environment
 *   override whose record was never written; station: no agreed sentence for
 *   that state's own line). `leftBehindBackups` is what actually stayed
 *   behind (the owner's decision of 2026-12-27): the backups the portable
 *   copy carried out without, empty for a move — a move carries every
 *   backup. `publishedLocation` — the folder the copy published: a portable
 *   package folder, or a new library folder after a move; null in every
 *   other state. Required-nullable since DS-12.5: the server sends it on
 *   every running and completed answer (null while nothing is published),
 *   so a done screen restored after re-opening settings always knows
 *   whether its open-copy button has a folder.
 * - stopped: the cancellation honored (settings_data_move_stopped_* — both
 *   folders unchanged).
 * - failed: the {cause} refusal (the move/portable failed titles' slot)
 *   and `partialCopyPath` — null when nothing remained
 *   (settings_data_move_failed_untouched), the path when a partial copy
 *   does (settings_data_move_failed_remains's {path}).
 * - unknown: the id binds no operation of this process (never minted, or
 *   the process restarted — the operations are process-scoped). A quiet
 *   state, not a refusal.
 */
export const dataDirectoryOperationStatusAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("running"),
      action: dataDirectoryInspectActionSchema,
      phase: dataDirectoryOperationPhaseSchema,
      filesDone: z.number().int().nonnegative(),
      filesTotal: z.number().int().nonnegative().nullable(),
      bytesDone: z.number().int().nonnegative(),
      bytesTotal: z.number().int().nonnegative().nullable(),
      activeLocation: z.string().min(1),
      pendingLocation: z.string().min(1).nullable(),
      publishedLocation: z.string().min(1).nullable(),
      restartRequired: z.boolean(),
    })
    .strict(),
  z
    .object({
      status: z.literal("completed"),
      action: dataDirectoryInspectActionSchema,
      filesCopied: z.number().int().nonnegative(),
      bytesCopied: z.number().int().nonnegative(),
      activeLocation: z.string().min(1),
      pendingLocation: z.string().min(1).nullable(),
      pendingChoiceRefusal: dataDirectoryRefusalSchema.nullable(),
      leftBehindBackups: z.array(dataDirectoryLeftBehindBackupSchema),
      publishedLocation: z.string().min(1).nullable(),
      restartRequired: z.boolean(),
    })
    .strict(),
  z.object({ status: z.literal("stopped"), action: dataDirectoryInspectActionSchema }).strict(),
  z
    .object({
      status: z.literal("failed"),
      action: dataDirectoryInspectActionSchema,
      refusal: dataDirectoryRefusalSchema,
      partialCopyPath: z.string().min(1).nullable(),
    })
    .strict(),
  z.object({ status: z.literal("unknown") }).strict(),
]);

export type DataDirectoryOperationStatusAnswer = z.infer<typeof dataDirectoryOperationStatusAnswerSchema>;

/**
 * The cancel answer. `cancel_requested` — DS-7's requestCopyCancellation
 * `true`: the operation stops at the next phase boundary or file stream,
 * and nothing changes until it does (settings_data_move_progress_stop's
 * fact); the status poll then answers `stopped`. `refused` — the id names
 * no cancellable operation (`operation_not_cancellable`).
 */
export const dataDirectoryCancelAnswerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("cancel_requested") }).strict(),
  z.object({ status: z.literal("refused"), refusal: dataDirectoryRefusalSchema }).strict(),
]);

export type DataDirectoryCancelAnswer = z.infer<typeof dataDirectoryCancelAnswerSchema>;

/**
 * The staged switch's cancel answer (settings_data_switch_cancel — the
 * block's button for the waiting switch). `cancelled`: the pending choice
 * is cleared, the active location stands untouched. `refused` — the id
 * binds no pending choice (`switch_unknown`).
 */
export const dataDirectorySwitchCancelAnswerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("cancelled") }).strict(),
  z.object({ status: z.literal("refused"), refusal: dataDirectoryRefusalSchema }).strict(),
]);

export type DataDirectorySwitchCancelAnswer = z.infer<typeof dataDirectorySwitchCancelAnswerSchema>;

// ─── Remove the override variable ────────────────────────────────────────────

/**
 * The remove-override action (settings_data_location_override_remove): the
 * request takes NOTHING — the action is bound to this installation's own
 * (the capability arm's `override`), never to a path; a body carrying any
 * key is refused on the wire, the confirm request's strictness law. The
 * supervisor's ruling of 2026-12-27: this shape lands with the DS-13 block;
 * the route, the adapter method and the Windows mechanism (record first —
 * the override's root becomes the record's active location through
 * `anchorRecordToBootedRoot` with the identity read from the library's
 * stamp — then VIBE_TAVERN_DATA_DIR out of the USER-level environment only)
 * are the DS-12.4 backend part, run before wave 5's checks.
 */
export const dataDirectoryRemoveOverrideRequestSchema = z.object({}).strict();
export type DataDirectoryRemoveOverrideRequest = z.infer<typeof dataDirectoryRemoveOverrideRequestSchema>;

/**
 * The removal's answer. `accepted` carries the recorded active location —
 * the override's root, written into the selection record BEFORE the variable
 * left the USER-level environment, so the acceptance IS the fact that the
 * variable is gone and the same folder (or a staged switch) reopens at the
 * next start (corrections item 8). `refused` names the cause from the shared
 * vocabulary: `override_machine_env` for a machine-level variable (never
 * touched), the record's own refusals keeping their existing codes.
 */
export const dataDirectoryRemoveOverrideAnswerSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("accepted"), recordedLocation: z.string().min(1) }).strict(),
  z.object({ status: z.literal("refused"), refusal: dataDirectoryRefusalSchema }).strict(),
]);

export type DataDirectoryRemoveOverrideAnswer = z.infer<typeof dataDirectoryRemoveOverrideAnswerSchema>;
