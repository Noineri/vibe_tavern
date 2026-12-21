package com.vibetavern.launcher

/**
 * The lifetime of the launcher's "an automatic restart is waiting for readiness"
 * flag — true exactly while a restart is in progress: never while a stop is
 * requested, never after the service has ended. This is the restart-after-restore
 * plan's "a server stopped by hand stays stopped" — and can be started again.
 *
 * Before this class the flag lived in ServerService's companion and was reset only
 * when the readiness loop saw the server ready, so a stop pressed while a restart
 * waited — or a stop with a reason — left it true forever: the screen kept the
 * warming state, the button read "Stop Server" and stopped nothing, and the server
 * could not be started again until the launcher itself was restarted (RS-2F).
 *
 * Carries no Android type, so the launcher's plain-JVM unit tests exercise every
 * transition on their own instance.
 */
internal class AutomaticRestartWait {

    /** True from the moment a restart is decided until readiness, a stop or the service's end. */
    @Volatile
    var waiting: Boolean = false
        private set

    /**
     * The restart decision sets the flag — but only when no stop was requested:
     * a stop that landed between the decision and this set must not be overridden.
     * The caller reads its stop state at the moment of the set, under the same
     * lock the stop's clear takes.
     */
    fun markRestartRequested(stopRequested: Boolean) {
        if (!stopRequested) waiting = true
    }

    /** The server reported ready — the wait is over, and a later request is a fresh restart. */
    fun markReady() {
        waiting = false
    }

    /**
     * A stop was requested — the wait is over the moment it is requested, long
     * before the runner thread ends. The activity looks again 500 ms after a stop;
     * with the flag still true it would answer the warming state and start a
     * polling that later reports the server as failed after a stop the person
     * pressed herself.
     */
    fun markStopRequested() {
        waiting = false
    }

    /** The service has ended — nothing is left to wait for. */
    fun markServiceEnded() {
        waiting = false
    }

    /** A new foreground flow begins — no restart is waiting in it. */
    fun markNewFlowStarted() {
        waiting = false
    }
}
