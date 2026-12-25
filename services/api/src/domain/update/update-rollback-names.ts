/**
 * The updater's rollback-directory names — the ONE home of the names the
 * update machinery owns beside the executable. Extracted from
 * server/updater.ts (which had them as module-private constants) when
 * DS-5's data-directory inspection began reading them
 * (DATA_DIRECTORY_SWITCH_PLAN, "reject … application payload/rollback
 * directories"): the names the updater writes and the names the
 * inspection refuses are one list, never two copies that can drift — the
 * same leaf-both-consumers-read shape DS-1 gave the install-kind
 * classifier (domain/update/install-kind.ts).
 *
 * What each name is (moved from updater.ts, extended with the new
 * reader):
 *   - `.old` — the legacy single rollback directory (still protected even
 *     though every modern attempt backs up into its own `.old-<epoch>/`,
 *     because a disk may still carry one from an old build).
 *   - `.next` — the staged new build, renamed into place by the swap.
 *   - `.update-pending` — written into the install dir the moment a swap
 *     completes, removed once the NEW build has answered a request; while
 *     it exists the startup sweep leaves backups alone.
 *   - `.old-<epoch>` — every swap attempt backs up into its OWN
 *     `.old-<epoch>/` directory. The previous design reused a single
 *     `.old/`, which meant a backup left undeletable by an earlier update
 *     (a Windows lock on the old .exe is the common case) either aborted
 *     the next update outright or, worse, let it rename into a directory
 *     that was not empty. A fresh directory per attempt cannot collide
 *     with anything. Read through {@link OLD_BACKUP_PREFIX}, never
 *     re-spelled.
 *
 * The inspection refuses a target AT or INSIDE any of them: a library
 * published into a rollback directory would ride the next swap's
 * replace-or-retain semantics, and a published library must survive
 * updates. The distribution's own `data/` — the one SANCTIONED adjacent
 * root — is the location policy's name (location-policy.ts's
 * channelDefaultDataDir for the ZIP channel), not this list.
 *
 * server/updater.ts builds its swap-protection set (PROTECTED_NAMES) from
 * this list plus `data`, `logs` and ZIP_SETTINGS_FILENAME: one derivation,
 * the same three names it has always protected.
 */

/** Written into the install dir the moment a swap completes, and removed
 *  only once the NEW build has answered a request; while it exists the
 *  startup sweep leaves backups alone — otherwise the first boot after an
 *  update would delete the only way back at exactly the moment it might be
 *  needed. (Moved from server/updater.ts with the two names below it.) */
export const UPDATE_PENDING_MARKER = ".update-pending";

/** The rollback-directory names the updater owns beside the executable —
 *  the list the data-directory inspection (DS-5) refuses a target at or
 *  inside, and the list server/updater.ts's PROTECTED_NAMES is built
 *  from. */
export const ROLLBACK_DIR_NAMES: readonly string[] = [".old", ".next", UPDATE_PENDING_MARKER];

/** Every swap attempt backs up into its own `.old-<epoch>/` directory —
 *  the prefix a per-attempt directory name carries. */
export const OLD_BACKUP_PREFIX = ".old-";
