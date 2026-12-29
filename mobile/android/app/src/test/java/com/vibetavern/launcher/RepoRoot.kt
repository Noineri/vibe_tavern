package com.vibetavern.launcher

import java.io.File

/**
 * The code repository's root, found from the directory the Gradle test task runs in — for the
 * plain-JVM tests that read the repository's files: [MobilePackagingTest] reads the packaging
 * contract, and [LauncherLanguageTest] holds the launcher's language rule against the web
 * registry's source.
 */
internal fun findRepoRoot(start: File): File {
    var current: File? = start
    while (current != null) {
        if (File(current, "package.json").isFile) return current
        current = current.parentFile
    }
    error("Could not locate the Vibe Tavern repository root from $start")
}
