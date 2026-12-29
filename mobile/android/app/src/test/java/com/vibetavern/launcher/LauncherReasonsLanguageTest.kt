package com.vibetavern.launcher

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The launcher's remaining failure reasons read in all three languages (ZH-26b of the
 * Simplified Chinese locale plan), the way [LegacyMigrationTest] proves `MIGRATION_REASONS`:
 * the payload extraction's four (`MainActivity`, LauncherException.kt), the update check's
 * five fallbacks (ReleaseUpdate.kt), the downloaded APK's four rejections and the download
 * start's three (ApkUpdateManager.kt). A reason added with one language alone fails here.
 *
 * The update check's fallbacks are what a failure with no message of its own shows. When a
 * failure carries a system message, [systemMessageOr] folds that message verbatim into all
 * three languages — a [LauncherText] whose values may equal another by the rule's own
 * doing, and whose rule [LauncherLanguageTest] pins separately.
 */
class LauncherReasonsLanguageTest {
    @Test
    fun `every payload extraction reason reads in all three languages`() {
        for (reason in PAYLOAD_REASONS) {
            assertThreeLanguages(reason)
        }
    }

    @Test
    fun `every update check fallback reason reads in all three languages`() {
        for (reason in RELEASE_REASONS) {
            assertThreeLanguages(reason)
        }
    }

    @Test
    fun `every downloaded APK rejection reason reads in all three languages`() {
        for (reason in ApkRejectionReason.entries) {
            assertThreeLanguages(reason.text)
        }
    }

    @Test
    fun `every download start reason reads in all three languages`() {
        for (reason in APK_START_REASONS) {
            assertThreeLanguages(reason)
        }
    }

    @Test
    fun `a launcher exception reads its English in a log and its reason in the launcher`() {
        // The exception's own message is the English (MigrationException's shape); the
        // launcher resolves the language of the reason where it builds the line that
        // shows it (MainActivity).
        val error = LauncherException(PAYLOAD_REASON_MISSING)
        assertEquals(PAYLOAD_REASON_MISSING.en, error.message)
        assertEquals(PAYLOAD_REASON_MISSING.en, error.reason.get(LANGUAGE_EN))
        assertEquals(PAYLOAD_REASON_MISSING.ru, error.reason.get(LANGUAGE_RU))
        assertEquals(PAYLOAD_REASON_MISSING.zh, error.reason.get(LANGUAGE_ZH))
    }

    /** The three-language proof, as `LegacyMigrationTest` states it for `MIGRATION_REASONS`. */
    private fun assertThreeLanguages(reason: LauncherText) {
        assertTrue(reason.en.isNotBlank())
        assertTrue(reason.ru.any { it in '\u0400'..'\u04FF' })
        assertTrue(reason.zh.any { it in '\u4e00'..'\u9fff' })
        assertFalse(reason.zh == reason.en)
    }
}
