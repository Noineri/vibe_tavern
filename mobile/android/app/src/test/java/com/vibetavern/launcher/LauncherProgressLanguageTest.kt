package com.vibetavern.launcher

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The progress line follows a language switch like every other static text. The defect it
 * pins (seen three times on the emulator, both directions): `setProgress` painted the line
 * from an already-resolved string, and `applyLaunchTexts` re-rendered every text of the
 * screen but the line's — so after a switch the line read alone in the old language until
 * the next progress event. The contract: `setProgress` takes the message as its source — a
 * `() -> String`, nullable for the no-message call — and remembers the last source in a
 * field; `applyLaunchTexts` re-resolves that field into the view, so a switch repaints the
 * line with the texts beside it; a call site never resolves the message before
 * `setProgress` sees it; and the pass repaints the text only — the line's visibility stays
 * exactly as `setProgress` left it.
 *
 * A plain-JVM test cannot instantiate an Activity, so the contract is pinned on the source
 * text, as [LauncherServiceTextsTest] pins the service's texts and [LauncherLanguageTest]
 * pins the web registry's prefixes. What the pin cannot see: the rendered result itself —
 * that the view really repaints and an interpolated count reads correctly — stays with the
 * emulator's live check; and the sweeps are a net, not a proof, so an exotic eager shape a
 * regex does not name can slip through.
 */
class LauncherProgressLanguageTest {
    private val repoRoot = findRepoRoot(File(requireNotNull(System.getProperty("user.dir"))).canonicalFile)

    private fun mainActivity(): String =
        File(repoRoot, "mobile/android/app/src/main/java/com/vibetavern/launcher/$MAIN_ACTIVITY").readText()

    @Test
    fun `the progress line's language contract holds on the real source`() {
        assertEquals(emptyList<String>(), progressLanguageViolations(mainActivity()))
    }

    @Test
    fun `the checks fire on the eager shapes put back`() {
        // Each check is proved to fire on an in-memory copy; the real tree is never edited
        // for it.
        val source = mainActivity()

        // The signature accepts an already-resolved string again:
        val eagerSignature = source.replace("message: (() -> String)?", "message: String?")
        assertTrue(
            progressLanguageViolations(eagerSignature).any { it.contains("nullable source") },
        )

        // setProgress stops remembering the message's source (no newline in the mutation:
        // the source carries Windows line endings):
        val withoutRememberedSource = source.replace("progressMessage = message", "")
        assertTrue(
            progressLanguageViolations(withoutRememberedSource).any { it.contains("remember") },
        )

        // applyLaunchTexts stops repainting the line:
        val withoutReresolve = source.replace(Regex("""progressMessage\?\.let[^\n]*\n"""), "")
        assertTrue(
            progressLanguageViolations(withoutReresolve).any { it.contains("re-resolve") },
        )

        // A call site resolves the message before setProgress sees it:
        val eagerCall = source + "\nsetProgress(tr(\"eager\", \"нетерпеливый\", \"急\"), visible = false)\n"
        assertTrue(
            progressLanguageViolations(eagerCall).any { it.contains("passes setProgress an already-resolved") },
        )

        // A direct write paints the line from an already-resolved message:
        val eagerWrite = source + "\nprogressText.text = tr(\"eager\", \"нетерпеливый\", \"急\")\n"
        assertTrue(
            progressLanguageViolations(eagerWrite).any { it.contains("direct write") },
        )
    }

    /**
     * Every way [source] breaks the progress line's language contract, as one line each —
     * the real source must produce none.
     */
    private fun progressLanguageViolations(source: String): List<String> {
        val violations = mutableListOf<String>()

        // (a) The message's source is remembered: a field of `() -> String` sources, and a
        // setProgress that receives the message as one and paints the view from resolving
        // it — never from an argument string.
        if (!Regex("""private var progressMessage:\s*\(\(\) -> String\)\?""").containsMatchIn(source)) {
            violations.add("no field remembers the message's source: private var progressMessage: (() -> String)?")
        }
        if (!Regex("""fun setProgress\(\s*visible:\s*Boolean,\s*message:\s*\(\(\) -> String\)\?\)""").containsMatchIn(source)) {
            violations.add("setProgress does not take the message as a nullable source (a () -> String)")
        }
        val setProgressBody = functionBody(source, "private fun setProgress(")
        if (!setProgressBody.contains("progressMessage = message")) {
            violations.add("setProgress does not remember the message's source in the field")
        }
        if (!Regex("""message\?\.invoke\(\)""").containsMatchIn(setProgressBody) ||
            Regex("""progressText\.text\s*=\s*message\b""").containsMatchIn(setProgressBody)
        ) {
            violations.add("setProgress paints the view from an already-resolved string, not from the source")
        }

        // (b) The language pass re-resolves the remembered source into the line — and only
        // the text: the pass never changes the progress views' visibility.
        val applyBody = functionBody(source, "private fun applyLaunchTexts()")
        if (!Regex("""progressMessage\?\.let""").containsMatchIn(applyBody)) {
            violations.add("applyLaunchTexts does not re-resolve the remembered source")
        }
        if (!Regex("""progressText\.text\s*=\s*(source\(\)|it\(\))""").containsMatchIn(applyBody)) {
            violations.add("applyLaunchTexts does not paint the progress line from the re-resolved source")
        }
        if (Regex("""progress(Bar|Text)\.visibility""").containsMatchIn(applyBody)) {
            violations.add("applyLaunchTexts changes the progress views' visibility")
        }

        // No call site resolves the message before setProgress sees it, and no direct write
        // paints the line from an already-resolved message.
        if (Regex("""setProgress\s*\(\s*tr\(""").containsMatchIn(source)) {
            violations.add("a call site passes setProgress an already-resolved tr(...) string")
        }
        if (Regex("""progressText\.text\s*=\s*tr\(""").containsMatchIn(source)) {
            violations.add("a direct write paints the progress line from an already-resolved tr(...) string")
        }

        return violations
    }

    /**
     * The text of the function whose definition begins with [signature], its braces
     * included. The launcher's Kotlin is four-space indented and holds no multiline
     * strings, so the first line that is exactly `    }` after the signature closes the
     * function — a line no string literal can carry.
     */
    private fun functionBody(source: String, signature: String): String {
        val lines = source.lines()
        val signatureIndex = lines.indexOfFirst { it.contains(signature) }
        require(signatureIndex >= 0) { "the source has no `$signature`" }
        val openIndex = lines.withIndex().firstOrNull { (index, line) -> index >= signatureIndex && '{' in line }
            ?.index ?: error("the signature `$signature` has no body")
        val closeIndex = lines.withIndex().firstOrNull { (index, line) -> index > openIndex && line == "    }" }
            ?.index ?: error("the braces of `$signature` never balance")
        return lines.subList(openIndex, closeIndex + 1).joinToString("\n")
    }

    private companion object {
        const val MAIN_ACTIVITY = "MainActivity.kt"
    }
}
