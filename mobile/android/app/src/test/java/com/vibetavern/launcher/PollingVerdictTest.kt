package com.vibetavern.launcher

import org.junit.Assert.assertEquals
import org.junit.Test

class PollingVerdictTest {
    @Test
    fun `a restart waiting and a live process read as warming`() {
        assertEquals(
            PollingVerdict.WARMING,
            decidePollingVerdict(owned = true, ready = false, seconds = 5, restartWaiting = true),
        )
    }

    @Test
    fun `a gone process reads as failed once more than a second has passed and no restart is waiting`() {
        assertEquals(
            PollingVerdict.PROCESS_EXITED,
            decidePollingVerdict(owned = false, ready = false, seconds = 2, restartWaiting = false),
        )
    }

    @Test
    fun `a gone process reads as warming while a restart is waiting`() {
        assertEquals(
            PollingVerdict.WARMING,
            decidePollingVerdict(owned = false, ready = false, seconds = 2, restartWaiting = true),
        )
    }

    @Test
    fun `a gone process in its first second still reads as warming`() {
        assertEquals(
            PollingVerdict.WARMING,
            decidePollingVerdict(owned = false, ready = false, seconds = 1, restartWaiting = false),
        )
    }

    @Test
    fun `the bound is 120 seconds whether or not a restart is waiting`() {
        assertEquals(
            PollingVerdict.TIMED_OUT,
            decidePollingVerdict(owned = true, ready = false, seconds = POLLING_BOUND_SECONDS, restartWaiting = true),
        )
        assertEquals(
            PollingVerdict.TIMED_OUT,
            decidePollingVerdict(owned = true, ready = false, seconds = POLLING_BOUND_SECONDS, restartWaiting = false),
        )
    }

    @Test
    fun `a process gone at the bound reads as exited, not timed out, when no restart is waiting`() {
        // Rule order: the gone-process failure comes before the bound — a process
        // that is gone for more than a second with no restart waiting is the
        // "server exited" failure whatever the clock says, never "did not become ready".
        assertEquals(
            PollingVerdict.PROCESS_EXITED,
            decidePollingVerdict(owned = false, ready = false, seconds = POLLING_BOUND_SECONDS, restartWaiting = false),
        )
    }

    @Test
    fun `a restart waiting still reads as warming one second under the bound`() {
        assertEquals(
            PollingVerdict.WARMING,
            decidePollingVerdict(owned = true, ready = false, seconds = POLLING_BOUND_SECONDS - 1, restartWaiting = true),
        )
    }

    @Test
    fun `readiness wins over the bound`() {
        assertEquals(
            PollingVerdict.READY,
            decidePollingVerdict(owned = true, ready = true, seconds = POLLING_BOUND_SECONDS, restartWaiting = false),
        )
    }

    @Test
    fun `a ready api without an owned process reads as foreign`() {
        assertEquals(
            PollingVerdict.FOREIGN,
            decidePollingVerdict(owned = false, ready = true, seconds = 0, restartWaiting = false),
        )
    }
}
