package com.vibetavern.launcher

/**
 * What [ServerService] does after the server process has exited.
 *
 * The restart-after-restore plan's constraint: Android restarts on request only,
 * and once — the server's exit code is the one request, a stop the person pressed
 * is never overridden, and a second request with no readiness in between stops the
 * server and says so, never a restart loop.
 */
internal sealed interface RestartDecision {
    /** Start the server again on the same thread — the one automatic restart per request. */
    data object Restart : RestartDecision

    /** End the service the way a stop ends it; the reason is [restartTwiceNotificationText] in the launcher's language. */
    data object StopWithReason : RestartDecision

    /** An ordinary exit: the service behaves exactly as before the request existed. */
    data object Nothing : RestartDecision
}

/**
 * The notification for a server that asks to restart again before it came back — the restart
 * plan's text, verbatim in English (pinned by `RestartDecisionTest`), with a literal Russian
 * and a Chinese beside it. The decision itself stays pure and carries no text:
 * [restartTwiceNotificationText] resolves the language where the service builds the
 * notification, and the launcher's plain-JVM tests exercise the rule without Android.
 */
internal val RESTART_TWICE_NOTIFICATION_TEXT = LauncherText(
    en = "server stopped — it asked to restart twice without coming back. See server.log.",
    ru = "сервер остановлен — он дважды запросил перезапуск и не вернулся. См. server.log.",
    zh = "服务器已停止——它两次请求重启均未恢复。请查看 server.log。",
)

/** The text in [language] — a code of [resolveLauncherLanguage]; one it does not know reads English. */
internal fun restartTwiceNotificationText(language: String): String = RESTART_TWICE_NOTIFICATION_TEXT.get(language)

/**
 * Pure decision for the server process's exit — carries no Android type, so the
 * launcher's plain-JVM unit tests exercise every rule:
 * - the dedicated exit code, no stop requested, no restart waiting → [RestartDecision.Restart];
 * - any other exit code → [RestartDecision.Nothing];
 * - the dedicated exit code after a stop was requested → [RestartDecision.Nothing];
 * - the dedicated exit code while a restart is still waiting for readiness →
 *   [RestartDecision.StopWithReason].
 */
internal fun decideServerRestart(
    exitCode: Int,
    stopRequested: Boolean,
    restartWaitingForReadiness: Boolean,
): RestartDecision = when {
    stopRequested -> RestartDecision.Nothing
    exitCode != ServerService.RESTART_REQUESTED_EXIT_CODE -> RestartDecision.Nothing
    restartWaitingForReadiness -> RestartDecision.StopWithReason
    else -> RestartDecision.Restart
}
