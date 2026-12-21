package com.vibetavern.launcher

/**
 * What the launch screen shows while the Termux choice is pending (the fix of
 * ANDROID_TERMUX_START_REPORT.md, run unit AT-1).
 *
 * The replaced collapsed accordion hid the only actions that unblock the start
 * button under the management controls and collapsed its content on every refresh.
 * The fix stands the block above the Start button — the supervisor's reading of
 * the report's "at the normal launch position" — with the explanation and both
 * actions (import from Termux, start fresh) open at once, while the import
 * instructions, the archive command and the archive picker stay behind the
 * "Import from Termux" press. The block never claims Termux files were found and
 * promises no later import; start fresh still dismisses the choice for good.
 */
internal data class MigrationChoiceUi(
    /** The block with the explanation and both actions. */
    val blockVisible: Boolean,
    /** The import instructions, the command, its copy button and the archive picker. */
    val detailsVisible: Boolean,
    /** Both actions and the details' controls are pressable. */
    val actionsEnabled: Boolean,
)

/**
 * The pending legacy candidate: an old installation recorded, no native database
 * and neither migration decision recorded. It is not evidence that readable Termux
 * files exist — only that the choice has never been made.
 */
internal fun hasPendingLegacyCandidate(
    legacyInstalledOnce: Boolean,
    nativeDatabaseExists: Boolean,
    migrationDecisionRecorded: Boolean,
): Boolean = legacyInstalledOnce && !nativeDatabaseExists && !migrationDecisionRecorded

/**
 * Pure decision for the pending Termux choice — carries no Android type, so the
 * launcher's plain-JVM unit tests exercise every rule:
 * - a fresh install (no legacy preference) shows nothing;
 * - an existing native database shows nothing;
 * - the legacy case shows the block with the explanation and both actions and
 *   hides the details;
 * - a recovery in progress and a failed recovery hide the block, and an import
 *   in progress disables its actions — exactly as the replaced accordion's
 *   eligibility did;
 * - a pressed import shows the details, and a failed import keeps them shown.
 */
internal fun decideMigrationChoiceUi(
    legacyInstalledOnce: Boolean,
    nativeDatabaseExists: Boolean,
    migrationDecisionRecorded: Boolean,
    recoveryInProgress: Boolean,
    recoveryFailed: Boolean,
    importInProgress: Boolean,
    importDetailsRequested: Boolean,
): MigrationChoiceUi {
    val blockVisible = hasPendingLegacyCandidate(
        legacyInstalledOnce = legacyInstalledOnce,
        nativeDatabaseExists = nativeDatabaseExists,
        migrationDecisionRecorded = migrationDecisionRecorded,
    ) && !recoveryInProgress && !recoveryFailed
    val actionsEnabled = blockVisible && !importInProgress && !recoveryInProgress
    val detailsVisible = blockVisible && importDetailsRequested
    return MigrationChoiceUi(blockVisible, detailsVisible, actionsEnabled)
}
