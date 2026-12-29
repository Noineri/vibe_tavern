package com.vibetavern.launcher

/**
 * The payload extraction's four reasons (ZH-26b of the Simplified Chinese locale plan) and
 * the one exception that carries them: `MainActivity`'s `extractPayloadFromAssets` used to
 * throw bare English `check` messages, and the line that shows a failure could not
 * translate a text that had no reason of its own. The reasons sit beside the exception the
 * way `MigrationReasons.kt` sits beside `MigrationException`, folded into one file.
 *
 * The update download's start failures (`ApkUpdateManager.enqueue`) throw the same
 * exception; their reasons live in ApkUpdateManager.kt beside the download's other texts.
 * [LauncherReasonsLanguageTest] proves that every reason of all three kinds reads in the
 * launcher's three languages.
 */

/** Every payload file of the bundled server payload is missing from the installed APK's assets. */
internal val PAYLOAD_REASON_MISSING = LauncherText(
    en = "Bundled server payload is missing",
    ru = "Встроенная серверная часть отсутствует",
    zh = "内置服务器文件缺失",
)

/** The private staging directory the payload extracts into could not be created. */
internal val PAYLOAD_REASON_STAGING_DIRECTORY = LauncherText(
    en = "Could not create payload staging directory",
    ru = "Не удалось создать промежуточный каталог серверной части",
    zh = "无法创建服务器文件的暂存目录",
)

/** The extracted staging copy does not hold everything the server needs. */
internal val PAYLOAD_REASON_INCOMPLETE = LauncherText(
    en = "Bundled payload is incomplete",
    ru = "Встроенная серверная часть неполная",
    zh = "内置服务器文件不完整",
)

/** The validated staging copy could not replace the active payload directory. */
internal val PAYLOAD_REASON_NOT_ACTIVATED = LauncherText(
    en = "Could not activate extracted payload",
    ru = "Не удалось активировать извлечённую серверную часть",
    zh = "无法激活已解压的服务器文件",
)

/**
 * Every reason above — the list is the completeness check: the language test reads it to
 * prove that each reason reads in all three languages, and that every reason declared in
 * this file is on it, as `MIGRATION_REASONS` does for the migration's.
 */
internal val PAYLOAD_REASONS: List<LauncherText> = listOf(
    PAYLOAD_REASON_MISSING,
    PAYLOAD_REASON_STAGING_DIRECTORY,
    PAYLOAD_REASON_INCOMPLETE,
    PAYLOAD_REASON_NOT_ACTIVATED,
)

/**
 * A failure of the launcher's own checks — the payload extraction's ([PAYLOAD_REASONS]) and
 * the update download's start's (ApkUpdateManager.kt) — that is neither a migration's
 * ([MigrationException] carries those) nor a system's. [reason] is what the screen shows —
 * `MainActivity` resolves the launcher's language where it builds the line, as it does for
 * a migration failure's reason; [message] is the reason's English, what a log line and a
 * plain-JVM test read.
 */
internal class LauncherException(val reason: LauncherText, cause: Throwable? = null) : Exception(reason.en, cause)
