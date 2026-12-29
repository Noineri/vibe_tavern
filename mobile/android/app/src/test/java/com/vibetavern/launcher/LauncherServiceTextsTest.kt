package com.vibetavern.launcher

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The source sweep of ZH-27 (the Simplified Chinese locale plan): the service's notifications
 * with their Stop action and channel, the update download's notice and a failed download's
 * reasons are [LauncherText]s, resolved in the launcher's language where they are built. A
 * bare string literal passed to one of the calls that take a user-visible text fails this
 * test, so a text added later cannot stay English alone.
 *
 * A plain-JVM test cannot reach an Android Service, so the fact is pinned on the source text,
 * as [MobilePackagingTest] pins its contracts. The sweep's call list is the plan's own, and
 * since ZH-26b it covers both description setters too: the download manager's `setDescription`
 * is an entry of the list, and the channel's `description` needs none — it is already inside
 * the `NotificationChannel(` argument span. What the sweep covers is no longer carried by
 * review: a bare literal in either setter fails it, as in every swept call.
 */
class LauncherServiceTextsTest {
    private val repoRoot = findRepoRoot(File(requireNotNull(System.getProperty("user.dir"))).canonicalFile)

    @Test
    fun `no bare string literal reaches the service's and the download's user-visible texts`() {
        assertEquals(emptyList<String>(), bareLiterals(serviceSources()))
    }

    @Test
    fun `the sweep is red on a source with an English literal put back`() {
        // The sweep is proved to fire on a copy in memory; the real tree is never edited for it.
        val real = serviceSources()
        val service = real.getValue(SERVER_SERVICE)
        val withLiteral = real +
            (
                SERVER_SERVICE to
                    service + "\nstartForeground(NOTIFICATION_ID, buildNotification(\"starting…\"))\n"
                )

        val offenders = bareLiterals(withLiteral)
        assertEquals(1, offenders.size)
        assertTrue(offenders.single().startsWith("$SERVER_SERVICE: buildNotification"))
    }

    /** The three files the service texts live in, as the plan names them. */
    private fun serviceSources(): Map<String, String> =
        listOf(SERVER_SERVICE, APK_UPDATE_MANAGER, RESTART_DECISION).associateWith { name ->
            File(repoRoot, "mobile/android/app/src/main/java/com/vibetavern/launcher/$name").readText()
        }

    /** The calls whose argument a user-visible text travels in (the plan's list, plus the download manager's `setDescription`). */
    private val textTakingCalls =
        listOf(
            "buildNotification",
            "updateNotification",
            "postStopReasonNotification",
            "NotificationChannel",
            "addAction",
            "setContentText",
            "setDescription",
            "failAndClear",
        )

    /** Every bare string literal passed to one of [textTakingCalls], as `file: call: snippet`. */
    private fun bareLiterals(sources: Map<String, String>): List<String> {
        val offenders = mutableListOf<String>()
        for ((name, source) in sources) {
            for (call in textTakingCalls) {
                val callSite = Regex("""(?<![A-Za-z0-9_])${Regex.escape(call)}\s*\(""")
                for (match in callSite.findAll(source)) {
                    val span = argumentSpan(source, match.range.last)
                    if ('"' in span) offenders.add("$name: $call: ${span.trim().take(100)}")
                }
            }
        }
        return offenders
    }

    /** The balanced-paren argument text that follows [openParen], string literals kept whole. */
    private fun argumentSpan(source: String, openParen: Int): String {
        var depth = 0
        var index = openParen
        while (index < source.length) {
            when (source[index]) {
                '"' -> index = closingQuote(source, index)
                '(' -> depth++
                ')' -> {
                    depth--
                    if (depth == 0) return source.substring(openParen + 1, index)
                }
            }
            index++
        }
        return source.substring(openParen + 1)
    }

    /** The index just past the string literal that opens at [openQuote], escapes included. */
    private fun closingQuote(source: String, openQuote: Int): Int {
        var index = openQuote + 1
        while (index < source.length) {
            when (source[index]) {
                '\\' -> index++
                '"' -> return index + 1
            }
            index++
        }
        return index
    }

    private companion object {
        const val SERVER_SERVICE = "ServerService.kt"
        const val APK_UPDATE_MANAGER = "ApkUpdateManager.kt"
        const val RESTART_DECISION = "RestartDecision.kt"
    }
}
