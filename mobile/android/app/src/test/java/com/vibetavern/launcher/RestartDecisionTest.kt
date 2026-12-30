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
            RestartDecision.StopWithReason,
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
            RESTART_TWICE_NOTIFICATION_TEXT.en,
        )
    }

    @Test
    fun `the second-request notification reads in Russian and Chinese`() {
        // The English stays verbatim above; the two texts beside it are resolved by the same
        // function the service builds the notification with.
        assertEquals(
            "сервер остановлен — он дважды запросил перезапуск и не вернулся. См. server.log.",
            restartTwiceNotificationText(LANGUAGE_RU),
        )
        assertEquals(
            "服务器已停止——它两次请求重启均未恢复。请查看 server.log。",
            restartTwiceNotificationText(LANGUAGE_ZH),
        )
    }
}
