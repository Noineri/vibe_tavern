package com.vibetavern.launcher

import org.junit.Assert.assertEquals
import org.junit.Test

class RestartDecisionTest {
    @Test
    fun `the dedicated exit code restarts when no stop was requested and no restart is waiting`() {
        assertEquals(
            RestartDecision.Restart,
            decideServerRestart(
                exitCode = ServerService.RESTART_REQUESTED_EXIT_CODE,
                stopRequested = false,
                restartWaitingForReadiness = false,
            ),
        )
    }

    @Test
    fun `any other exit code does nothing`() {
        assertEquals(
            RestartDecision.Nothing,
            decideServerRestart(
                exitCode = ServerService.RESTART_REQUESTED_EXIT_CODE - 1,
                stopRequested = false,
                restartWaitingForReadiness = false,
            ),
        )
    }

    @Test
    fun `the dedicated exit code does nothing once a stop was requested`() {
        assertEquals(
            RestartDecision.Nothing,
            decideServerRestart(
                exitCode = ServerService.RESTART_REQUESTED_EXIT_CODE,
                stopRequested = true,
                restartWaitingForReadiness = false,
            ),
        )
    }

    @Test
    fun `the dedicated exit code while a restart is still waiting stops with a reason`() {
        assertEquals(
            RestartDecision.StopWithReason(RESTART_TWICE_NOTIFICATION_TEXT),
            decideServerRestart(
                exitCode = ServerService.RESTART_REQUESTED_EXIT_CODE,
                stopRequested = false,
                restartWaitingForReadiness = true,
            ),
        )
    }

    @Test
    fun `the second-request notification keeps the restart plan's verbatim text`() {
        assertEquals(
            "server stopped — it asked to restart twice without coming back. See server.log.",
            RESTART_TWICE_NOTIFICATION_TEXT,
        )
    }
}
