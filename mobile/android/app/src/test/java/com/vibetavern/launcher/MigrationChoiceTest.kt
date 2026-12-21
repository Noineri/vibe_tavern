package com.vibetavern.launcher

import org.junit.Assert.assertEquals
import org.junit.Test

class MigrationChoiceTest {
    /** The legacy-case baseline: pending candidate, nothing running, details hidden. */
    private fun decide(
        legacyInstalledOnce: Boolean = true,
        nativeDatabaseExists: Boolean = false,
        migrationDecisionRecorded: Boolean = false,
        recoveryInProgress: Boolean = false,
        recoveryFailed: Boolean = false,
        importInProgress: Boolean = false,
        importDetailsRequested: Boolean = false,
    ): MigrationChoiceUi = decideMigrationChoiceUi(
        legacyInstalledOnce = legacyInstalledOnce,
        nativeDatabaseExists = nativeDatabaseExists,
        migrationDecisionRecorded = migrationDecisionRecorded,
        recoveryInProgress = recoveryInProgress,
        recoveryFailed = recoveryFailed,
        importInProgress = importInProgress,
        importDetailsRequested = importDetailsRequested,
    )

    @Test
    fun `a fresh install with no legacy preference shows nothing`() {
        assertEquals(
            MigrationChoiceUi(blockVisible = false, detailsVisible = false, actionsEnabled = false),
            decide(legacyInstalledOnce = false),
        )
    }

    @Test
    fun `an existing native database shows nothing`() {
        assertEquals(
            MigrationChoiceUi(blockVisible = false, detailsVisible = false, actionsEnabled = false),
            decide(nativeDatabaseExists = true),
        )
    }

    @Test
    fun `a recorded decision shows nothing after start fresh or a successful import`() {
        assertEquals(
            MigrationChoiceUi(blockVisible = false, detailsVisible = false, actionsEnabled = false),
            decide(migrationDecisionRecorded = true),
        )
    }

    @Test
    fun `the legacy case shows the block with both actions and hides the details`() {
        assertEquals(
            MigrationChoiceUi(blockVisible = true, detailsVisible = false, actionsEnabled = true),
            decide(),
        )
    }

    @Test
    fun `a recovery in progress hides the block`() {
        assertEquals(
            MigrationChoiceUi(blockVisible = false, detailsVisible = false, actionsEnabled = false),
            decide(recoveryInProgress = true),
        )
    }

    @Test
    fun `a failed recovery hides the block`() {
        assertEquals(
            MigrationChoiceUi(blockVisible = false, detailsVisible = false, actionsEnabled = false),
            decide(recoveryFailed = true),
        )
    }

    @Test
    fun `an import in progress keeps the block and the details shown but disables the actions`() {
        assertEquals(
            MigrationChoiceUi(blockVisible = true, detailsVisible = true, actionsEnabled = false),
            decide(importInProgress = true, importDetailsRequested = true),
        )
    }

    @Test
    fun `a pressed import shows the details`() {
        assertEquals(
            MigrationChoiceUi(blockVisible = true, detailsVisible = true, actionsEnabled = true),
            decide(importDetailsRequested = true),
        )
    }

    @Test
    fun `a failed import keeps the details shown with its actions re-enabled`() {
        // An ended import reads as importInProgress = false again; the details stay
        // requested, so the retry is one press away.
        assertEquals(
            MigrationChoiceUi(blockVisible = true, detailsVisible = true, actionsEnabled = true),
            decide(importDetailsRequested = true),
        )
    }
}
