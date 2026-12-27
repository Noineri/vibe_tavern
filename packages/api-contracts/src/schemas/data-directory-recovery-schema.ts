import { z } from "zod";
import { dataDirectoryLibraryFactsSchema, dataDirectoryRefusalSchema } from "./data-directory-schema.js";

/**
 * The pre-store recovery surface's contracts (DATA_DIRECTORY_SWITCH_PLAN
 * DS-11 part 2), extracted from data-directory-schema.ts when the owner's
 * 2026-12-27 additions pushed that file over the size ratchet — the barrel
 * (schemas/index.ts) re-exports every name here beside the main file's, so
 * no import path changed and the ONE vocabulary lives on. The states the
 * boot serves when it refuses to open a library (DS-8's startup-failure.ts
 * causes and boot-resolution.ts's unresolved kinds) and the first-use
 * choice — the two pre-store screens wave 4 owns (DS-14), wired with
 * process-scoped authorization by DS-12. NOT the backup recovery's own
 * surface (recovery-schema.ts, SU-11/B2) — the data-directory location
 * recovery beside it. Facts only: paths, codes, counts; the sentences are
 * ui-texts.json's recovery_* / first_use_* families, registered verbatim
 * by the UI units.
 */


/**
 * The recovery actions — the buttons the states' sentences name. `retry`
 * and `find_folder` reuse the app's existing keys (retry /
 * recovery_find_folder); the rest are recovery_return_previous,
 * recovery_start_over (+ its confirm dialog), recovery_open_this_folder
 * (+ its confirm dialog), and the first-use choices (first_use_copy_title,
 * first_use_connect_title, first_use_fresh_title).
 */
export const DATA_DIRECTORY_RECOVERY_ACTIONS = [
  "retry",
  "find_folder",
  "return_previous",
  "start_over",
  "open_this_folder",
  "copy_here",
  "connect_in_place",
  "start_fresh",
] as const;
export type DataDirectoryRecoveryAction = (typeof DATA_DIRECTORY_RECOVERY_ACTIONS)[number];
export const dataDirectoryRecoveryActionSchema = z.enum(DATA_DIRECTORY_RECOVERY_ACTIONS);

/**
 * The actions that demand the two-step confirmation (the corrections'
 * item 5 and the changed-folder's open): their dialogs are
 * recovery_start_over_confirm_* and recovery_open_this_confirm_*. A
 * request carrying one of these with `confirm: false` is refused by name
 * (`confirmation_required`).
 */
export const DATA_DIRECTORY_RECOVERY_CONFIRM_ACTIONS = ["start_over", "open_this_folder"] as const;

/**
 * The pre-store recovery status — one arm per named state, strict, with
 * exactly the facts its sentences' placeholders need:
 *
 * - location_missing (recovery_location_missing_*): the boot resolved to
 *   a library that is not there (startup-failure.ts's `location_missing`).
 *   Carries the data dir ({path} of _what), the settings file, the
 *   previous working location ({path} of _step_return, null when the
 *   record keeps none), the channel's default folder ({path} of the
 *   start-over confirm's _default — required, the action needs it), and
 *   the actions [retry, find_folder, return_previous, start_over].
 * - location_changed (recovery_location_changed_*): a different library
 *   under the same path (the identity pass's `location_changed`).
 *   `open_this_folder` acts on the data dir the arm carries. Actions
 *   [find_folder, return_previous, open_this_folder].
 * - location_unwritable (recovery_location_unwritable_*): the write
 *   probes refused (the pass's `location_unwritable`; DS-8's typed
 *   `library_unwritable`/`settings_unwritable` map here). Actions
 *   [retry, find_folder].
 * - settings_damaged (recovery_settings_damaged_*): the record is
 *   rejected (selection-store.ts's unreadable/malformed) — the boot never
 *   resolved a root, so only the settings file ({path} of _what) rides.
 *   Actions [find_folder].
 * - settings_newer (recovery_settings_newer_*): the record is from a
 *   newer build (unsupported_version). The sentence names no version — no
 *   version fact. Actions [find_folder].
 *
 * The per-state action lists are tuples — the wiring cannot offer an
 * action a state's sentences do not name, and the render order is the
 * contract's.
 * - first_use (first_use_*): the first-use choice the machine never makes
 *   (boot-resolution.ts's FirstUseChoiceRequiredBoot): the detected
 *   library ({date} of first_use_last_opened rides in `library`'s facts),
 *   where a copy would land (`portableDataDir`), the sizes ({size} of
 *   first_use_copy_hint / first_use_not_enough_space — `requiredBytes`,
 *   null when not yet probed), and the actions [copy_here, connect_in_
 *   place, start_fresh]. `copy_here` mints an operation id — the SAME
 *   lifecycle above rides it.
 *
 * The per-state action lists are the mapping's contract; the tests pin
 * them as exact arrays.
 */
export const dataDirectoryRecoveryStatusSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("location_missing"),
      dataDir: z.string().min(1),
      settingsFile: z.string().min(1),
      previousLocation: z.string().min(1).nullable(),
      defaultLocation: z.string().min(1),
      actions: z.tuple([z.literal("retry"), z.literal("find_folder"), z.literal("return_previous"), z.literal("start_over")]),
    })
    .strict(),
  z
    .object({
      state: z.literal("location_changed"),
      dataDir: z.string().min(1),
      settingsFile: z.string().min(1),
      previousLocation: z.string().min(1).nullable(),
      actions: z.tuple([z.literal("find_folder"), z.literal("return_previous"), z.literal("open_this_folder")]),
    })
    .strict(),
  z
    .object({
      state: z.literal("location_unwritable"),
      dataDir: z.string().min(1),
      settingsFile: z.string().min(1),
      previousLocation: z.string().min(1).nullable(),
      actions: z.tuple([z.literal("retry"), z.literal("find_folder")]),
    })
    .strict(),
  z.object({ state: z.literal("settings_damaged"), settingsFile: z.string().min(1), actions: z.tuple([z.literal("find_folder")]) }).strict(),
  z.object({ state: z.literal("settings_newer"), settingsFile: z.string().min(1), actions: z.tuple([z.literal("find_folder")]) }).strict(),
  z
    .object({
      state: z.literal("first_use"),
      legacyDataDir: z.string().min(1),
      portableDataDir: z.string().min(1),
      settingsFile: z.string().min(1),
      library: dataDirectoryLibraryFactsSchema.nullable(),
      requiredBytes: z.number().int().nonnegative().nullable(),
      actions: z.tuple([z.literal("copy_here"), z.literal("connect_in_place"), z.literal("start_fresh")]),
    })
    .strict(),
]);

export type DataDirectoryRecoveryStatus = z.infer<typeof dataDirectoryRecoveryStatusSchema>;

/**
 * The recovery action's request: WHICH action and whether its
 * confirmation step is done. Strict — a path key is refused on the wire:
 * `find_folder` resolves through the host's own picker (DS-12), the
 * first-use choices act on the status's server-side facts, never on a
 * second arbitrary path (plan line 122's discipline).
 */
export const dataDirectoryRecoveryActionRequestSchema = z
  .object({
    action: dataDirectoryRecoveryActionSchema,
    confirm: z.boolean(),
  })
  .strict();

export type DataDirectoryRecoveryActionRequest = z.infer<typeof dataDirectoryRecoveryActionRequestSchema>;

/**
 * The recovery action's answer:
 * - accepted: `operationId` minted when the action starts an operation
 *   (`copy_here` — the move beside the program); null otherwise.
 *   `restartRequired` — true when the action hands control to a fresh
 *   boot (the location actions and the first-use choices); false for
 *   `retry`, which re-runs the boot in this process (the recovery app's
 *   retry pattern) — the status then answers with the next state.
 * - no_selection: `find_folder` with a cancelled chooser — no work was
 *   done, nothing changed (a quiet state, not a refusal).
 * - refused: the shared vocabulary — the target families
 *   (folder_unavailable, damaged_data, newer_version, folder_unwritable)
 *   for the location actions, `insufficient_space` for a first-use copy
 *   whose room check failed, `confirmation_required` for a two-step
 *   action without its confirmation.
 */
export const dataDirectoryRecoveryActionAnswerSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("accepted"),
      action: dataDirectoryRecoveryActionSchema,
      operationId: z.string().min(1).nullable(),
      restartRequired: z.boolean(),
    })
    .strict(),
  z.object({ status: z.literal("no_selection") }).strict(),
  z.object({ status: z.literal("refused"), refusal: dataDirectoryRefusalSchema }).strict(),
]);

export type DataDirectoryRecoveryActionAnswer = z.infer<typeof dataDirectoryRecoveryActionAnswerSchema>;
