package com.vibetavern.launcher

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The launcher's language rule — the cases of the web registry's `registry.test.ts` on the
 * launcher's own [resolveLauncherLanguage], and the one assertion that reads the web
 * registry's source and finds the three Simplified prefixes there, so the two rules cannot
 * drift apart (ZH-26 of the Simplified Chinese locale plan).
 *
 * [MobilePackagingTest] reads the repository's files the same way: a plain-JVM test cannot
 * reach an Android activity, so the facts that cross from the web application are pinned on
 * the source text.
 */
class LauncherLanguageTest {
    private val repoRoot = findRepoRoot(File(requireNotNull(System.getProperty("user.dir"))).canonicalFile)

    @Test
    fun `a Simplified Chinese system tag selects Chinese`() {
        assertEquals("zh", resolveLauncherLanguage(saved = null, systemTag = "zh-CN"))
        assertEquals("zh", resolveLauncherLanguage(saved = null, systemTag = "zh-Hans-CN"))
        assertEquals("zh", resolveLauncherLanguage(saved = null, systemTag = "zh-SG"))
    }

    @Test
    fun `a Traditional Chinese tag, a bare zh and an unrelated language select English`() {
        assertEquals("en", resolveLauncherLanguage(saved = null, systemTag = "zh-TW"))
        assertEquals("en", resolveLauncherLanguage(saved = null, systemTag = "zh-HK"))
        assertEquals("en", resolveLauncherLanguage(saved = null, systemTag = "zh-Hant"))
        assertEquals("en", resolveLauncherLanguage(saved = null, systemTag = "zh"))
        assertEquals("en", resolveLauncherLanguage(saved = null, systemTag = "fr-FR"))
    }

    @Test
    fun `a Russian system tag selects Russian`() {
        assertEquals("ru", resolveLauncherLanguage(saved = null, systemTag = "ru-RU"))
        assertEquals("ru", resolveLauncherLanguage(saved = null, systemTag = "ru"))
    }

    @Test
    fun `the system tag is matched without regard to case, as a language tag is written`() {
        assertEquals("zh", resolveLauncherLanguage(saved = null, systemTag = "ZH-hans-CN"))
        assertEquals("ru", resolveLauncherLanguage(saved = null, systemTag = "RU"))
        assertEquals("en", resolveLauncherLanguage(saved = null, systemTag = "EN"))
    }

    @Test
    fun `a saved choice beats the system language`() {
        assertEquals("en", resolveLauncherLanguage(saved = "en", systemTag = "zh-CN"))
        assertEquals("ru", resolveLauncherLanguage(saved = "ru", systemTag = "zh-CN"))
        assertEquals("zh", resolveLauncherLanguage(saved = "zh", systemTag = "ru-RU"))
        assertEquals("zh", resolveLauncherLanguage(saved = "zh", systemTag = "fr-FR"))
    }

    @Test
    fun `a saved value the dialog never writes falls back to the system language`() {
        assertEquals("zh", resolveLauncherLanguage(saved = "klingon", systemTag = "zh-CN"))
        assertEquals("ru", resolveLauncherLanguage(saved = "zh-CN", systemTag = "ru-RU"))
        assertEquals("en", resolveLauncherLanguage(saved = "", systemTag = "zh-TW"))
    }

    @Test
    fun `the dialog lists Russian, English and Chinese in that order, each with the code it saves`() {
        assertEquals(
            listOf(
                LauncherLanguageEntry(code = "ru", name = "Русский"),
                LauncherLanguageEntry(code = "en", name = "English"),
                LauncherLanguageEntry(code = "zh", name = "简体中文"),
            ),
            LAUNCHER_LANGUAGE_ENTRIES,
        )
    }

    @Test
    fun `every language the rule answers names itself through the dialog's entries`() {
        val systemTags = listOf("zh-CN", "zh-Hans-CN", "zh-SG", "zh-TW", "zh-HK", "zh-Hant", "zh", "ru-RU", "fr-FR")
        val savedValues = listOf<String?>(null, "ru", "en", "zh", "zh-CN", "")
        for (systemTag in systemTags) {
            for (saved in savedValues) {
                val language = resolveLauncherLanguage(saved = saved, systemTag = systemTag)
                assertEquals(language, launcherLanguageEntry(language).code)
            }
        }
    }

    @Test
    fun `LauncherText gives each language its own text`() {
        val text = LauncherText(en = "Start", ru = "Старт", zh = "启动")
        assertEquals("Start", text.get("en"))
        assertEquals("Старт", text.get("ru"))
        assertEquals("启动", text.get("zh"))
    }

    @Test
    fun `LauncherText reads its English for a language it does not know`() {
        assertEquals("Start", LauncherText(en = "Start", ru = "Старт", zh = "启动").get("fr"))
    }

    @Test
    fun `a system message reads verbatim in every language and the fallback only when there is none`() {
        // systemMessageOr's rule: the system's own message has no text of ours in it to
        // translate, so its three values are the message itself — equal by the rule's own
        // doing — and the translated fallback shows only when there is no message.
        val offline = systemMessageOr(message = "offline", fallback = RELEASE_REASON_CHECK_FAILED)
        assertEquals("offline", offline.get(LANGUAGE_EN))
        assertEquals("offline", offline.get(LANGUAGE_RU))
        assertEquals("offline", offline.get(LANGUAGE_ZH))
        assertEquals(RELEASE_REASON_CHECK_FAILED, systemMessageOr(message = null, fallback = RELEASE_REASON_CHECK_FAILED))
    }

    @Test
    fun `the preferences file and the language key are the ones every installation already has`() {
        // The constants moved here from MainActivity: a changed value would orphan every
        // saved choice and every other saved preference of the launcher.
        assertEquals("vibe_tavern_launcher", PREFS)
        assertEquals("language", PREF_LANGUAGE)
    }

    @Test
    fun `the web registry names the Simplified prefixes the launcher matches`() {
        val registry = File(repoRoot, "apps/web/src/i18n/registry.ts").readText()
        assertEquals(SIMPLIFIED_CHINESE_PREFIXES, registryMatchPrefixes(registry, id = "zh-cn"))
    }

    /** The `match` prefixes of one locale entry of the web registry, as its source writes them. */
    private fun registryMatchPrefixes(registry: String, id: String): List<String> {
        val entry = Regex("""\{[^{}]*id:\s*"$id"[^{}]*\}""").find(registry)?.value
            ?: error("the web registry has no entry for $id")
        val match = Regex("""match:\s*\[([^\]]*)\]""").find(entry)?.groupValues?.get(1)
            ?: error("the web registry's $id entry has no match list")
        return Regex(""""([^"]+)"""").findAll(match).map { it.groupValues[1] }.toList()
    }
}
