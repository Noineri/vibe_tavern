package com.vibetavern.launcher

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AutomaticRestartWaitTest {
    @Test
    fun `a restart decision sets the flag when no stop was requested`() {
        val wait = AutomaticRestartWait()
        assertFalse(wait.waiting)
        wait.markRestartRequested(stopRequested = false)
        assertTrue(wait.waiting)
    }

    @Test
    fun `a set under a stop request leaves the flag false`() {
        val wait = AutomaticRestartWait()
        wait.markRestartRequested(stopRequested = true)
        assertFalse(wait.waiting)
    }

    @Test
    fun `a stop requested clears the flag the moment it lands`() {
        val wait = AutomaticRestartWait()
        wait.markRestartRequested(stopRequested = false)
        assertTrue(wait.waiting)
        wait.markStopRequested()
        assertFalse(wait.waiting)
    }

    @Test
    fun `the service's end clears the flag`() {
        val wait = AutomaticRestartWait()
        wait.markRestartRequested(stopRequested = false)
        assertTrue(wait.waiting)
        wait.markServiceEnded()
        assertFalse(wait.waiting)
    }

    @Test
    fun `a new flow begins with no restart waiting`() {
        val wait = AutomaticRestartWait()
        wait.markRestartRequested(stopRequested = false)
        assertTrue(wait.waiting)
        wait.markNewFlowStarted()
        assertFalse(wait.waiting)
    }

    @Test
    fun `readiness clears the flag`() {
        val wait = AutomaticRestartWait()
        wait.markRestartRequested(stopRequested = false)
        assertTrue(wait.waiting)
        wait.markReady()
        assertFalse(wait.waiting)
    }

    @Test
    fun `a second decision after a clear is a fresh restart`() {
        val wait = AutomaticRestartWait()
        wait.markRestartRequested(stopRequested = false)
        assertTrue(wait.waiting)
        wait.markServiceEnded()
        assertFalse(wait.waiting)
        wait.markRestartRequested(stopRequested = false)
        assertTrue(wait.waiting)
    }
}
