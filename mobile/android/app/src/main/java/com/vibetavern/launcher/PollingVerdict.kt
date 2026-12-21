package com.vibetavern.launcher

/**
 * What one polling iteration of the launcher's status loop concludes about the
 * server. The loop's old inline decision had no 120-second bound while an
 * automatic restart was waiting: the seconds grew without limit and the screen
 * never reported the failure. The bound now ends the wait during a restart
 * exactly as during an ordinary warm-up — the service's own readiness wait is
 * bounded the same way, so the screen and the notification agree (RS-2F).
 *
 * Pure — carries no Android type, so the launcher's plain-JVM unit tests exercise
 * every rule:
 * - a restart waiting for readiness reads as warming while the process is alive,
 *   never as the failed one (the restart-after-restore plan);
 * - a gone process reads as failed once more than a second has passed, unless a
 *   restart is waiting;
 * - the 120-second bound ends the wait whether or not a restart is waiting.
 */
internal enum class PollingVerdict {
    /** Keep polling: the server is still coming up, or a restart is pending. */
    WARMING,

    /** The owned server's API answers. */
    READY,

    /** The API answers, but the process is not this launcher's. */
    FOREIGN,

    /** The owned process is gone — the ordinary "server exited" failure. */
    PROCESS_EXITED,

    /** The bound fired — the ordinary "did not become ready" failure. */
    TIMED_OUT,
}

/**
 * The polling bound in seconds — the same wait the service's readiness loop
 * allows before it reports the server as not ready.
 */
internal const val POLLING_BOUND_SECONDS = 120

internal fun decidePollingVerdict(
    owned: Boolean,
    ready: Boolean,
    seconds: Int,
    restartWaiting: Boolean,
): PollingVerdict = when {
    ready && owned -> PollingVerdict.READY
    ready -> PollingVerdict.FOREIGN
    !owned && seconds > 1 && !restartWaiting -> PollingVerdict.PROCESS_EXITED
    seconds >= POLLING_BOUND_SECONDS -> PollingVerdict.TIMED_OUT
    else -> PollingVerdict.WARMING
}
