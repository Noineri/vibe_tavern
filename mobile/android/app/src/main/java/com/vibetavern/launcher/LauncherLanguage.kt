package com.vibetavern.launcher

/**
 * The launcher's language and the shape of every launcher text (ZH-26 of the Simplified
 * Chinese locale plan). Pure Kotlin — no Android import — so the launcher's plain-JVM unit
 * tests exercise the rule, and a service reads the same saved choice: the service runs while
 * the activity is closed.
 *
 * The rule is the web registry's (`apps/web/src/i18n/registry.ts`, the `zh-cn` entry): a phone
 * set to Simplified Chinese starts in Chinese, a Traditional-Chinese phone and a bare `zh`
 * start in English — the owner chose English for a Traditional-Chinese browser (2026-12-25)
 * — and Russian keeps the prefix it always had. `LauncherLanguageTest` reads that file and
 * holds [SIMPLIFIED_CHINESE_PREFIXES] against its `match` list, so the two rules cannot drift
 * apart.
 */

/** What the language dialog saves and what [resolveLauncherLanguage] answers. */
internal const val LANGUAGE_RU = "ru"
internal const val LANGUAGE_EN = "en"
internal const val LANGUAGE_ZH = "zh"

/** The Russian prefix, as the web registry's `ru` entry matches it. */
private const val RUSSIAN_PREFIX = "ru"

/** The web registry's Simplified-Chinese prefixes, lower-cased as a system tag arrives. */
internal val SIMPLIFIED_CHINESE_PREFIXES = listOf("zh-cn", "zh-hans", "zh-sg")

/**
 * The launcher's language: a saved choice wins — the dialog writes [LANGUAGE_RU],
 * [LANGUAGE_EN] or [LANGUAGE_ZH] — and otherwise the system tag, lower-cased, selects
 * Russian by its [RUSSIAN_PREFIX] and Chinese by one of [SIMPLIFIED_CHINESE_PREFIXES];
 * everything else, a bare `zh` included, is English.
 *
 * A saved value the dialog never writes (an older installation's, a corrupted one) reads as
 * no choice at all: the system language decides.
 */
internal fun resolveLauncherLanguage(saved: String?, systemTag: String): String {
    if (saved != null && saved in SAVED_LANGUAGES) return saved
    val tag = systemTag.lowercase()
    if (tag.startsWith(RUSSIAN_PREFIX)) return LANGUAGE_RU
    if (SIMPLIFIED_CHINESE_PREFIXES.any(tag::startsWith)) return LANGUAGE_ZH
    return LANGUAGE_EN
}

/** One entry of the language dialog: the code it saves and the language's name in itself. */
internal data class LauncherLanguageEntry(val code: String, val name: String)

/**
 * The language dialog's entries in display order. A language is named in itself — no
 * interface language translates it — and Russian and English keep the places they had before
 * Chinese joined as the third entry (the plan's supervisor reading).
 */
internal val LAUNCHER_LANGUAGE_ENTRIES: List<LauncherLanguageEntry> = listOf(
    LauncherLanguageEntry(code = LANGUAGE_RU, name = "Русский"),
    LauncherLanguageEntry(code = LANGUAGE_EN, name = "English"),
    LauncherLanguageEntry(code = LANGUAGE_ZH, name = "简体中文"),
)

/** The codes the dialog saves — the one derivation of them, from its entries. */
private val SAVED_LANGUAGES: Set<String> = LAUNCHER_LANGUAGE_ENTRIES.map { it.code }.toSet()

/** The dialog entry of a language [resolveLauncherLanguage] answers; it has one for each. */
internal fun launcherLanguageEntry(language: String): LauncherLanguageEntry =
    LAUNCHER_LANGUAGE_ENTRIES.first { it.code == language }

/**
 * One launcher text in the launcher's three languages — the shape a text takes when it
 * leaves `MainActivity` (the service's notifications of ZH-27): a text built while the
 * activity is closed is resolved in the language of that moment.
 */
internal data class LauncherText(val en: String, val ru: String, val zh: String) {
    /** The text in [language] — a code of [resolveLauncherLanguage]; one it does not know reads English. */
    fun get(language: String): String = when (language) {
        LANGUAGE_RU -> ru
        LANGUAGE_ZH -> zh
        else -> en
    }
}

/**
 * A failure's text when its message is the system's own — the update check's fallbacks
 * resolve through it (ReleaseUpdate.kt): the message shows verbatim in every language,
 * there being no text of ours in it to translate, the same rule `LegacyMigration` applies
 * to a library error passed through; only when there is no message does the translated
 * [fallback] show. The one place for the rule — the check's fallback sites do not repeat it.
 */
internal fun systemMessageOr(message: String?, fallback: LauncherText): LauncherText =
    message?.let { LauncherText(en = it, ru = it, zh = it) } ?: fallback

/**
 * The launcher's preferences file and its key for the language the dialog saved. They moved
 * here from `MainActivity` unchanged — a different value would orphan every saved choice
 * and every other saved preference of the launcher.
 */
internal const val PREFS = "vibe_tavern_launcher"
internal const val PREF_LANGUAGE = "language"
