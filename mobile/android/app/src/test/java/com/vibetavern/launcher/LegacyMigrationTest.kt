package com.vibetavern.launcher

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.GZIPOutputStream
import kotlin.concurrent.thread
import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveOutputStream
import org.apache.commons.compress.archivers.tar.TarConstants
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LegacyMigrationTest {
    private val repoRoot = findRepoRoot(File(requireNotNull(System.getProperty("user.dir"))).canonicalFile)

    @Test
    fun `valid nested archive extracts only under private staging`() = withTempFiles { filesDir ->
        val archive = archive(filesDir, file("vibe-tavern/vibe-tavern.db", "database"), file("vibe-tavern/assets/avatar.png", "image"))

        val prepared = LegacyMigration(filesDir).prepare(archive)

        assertEquals("database", File(prepared.data, "vibe-tavern.db").readText())
        assertEquals("image", File(prepared.data, "assets/avatar.png").readText())
        assertTrue(prepared.data.canonicalPath.startsWith(filesDir.canonicalPath))
    }

    @Test
    fun `missing database and corrupt gzip are rejected without staging leftovers`() = withTempFiles { filesDir ->
        val manager = LegacyMigration(filesDir)
        val missingDb = archive(filesDir, file("vibe-tavern/settings.json", "{}"))
        val corrupt = File(filesDir, "corrupt.tar.gz").apply { writeBytes(byteArrayOf(1, 2, 3)) }

        assertFails { manager.prepare(missingDb) }
        assertFails { manager.prepare(corrupt) }
        assertFalse(filesDir.listFiles().orEmpty().any { it.name.startsWith(".migration-staging-") })
    }

    @Test
    fun `truncated gzip and unsafe paths are rejected`() = withTempFiles { filesDir ->
        val source = archive(filesDir, file("vibe-tavern/vibe-tavern.db", "database"))
        val truncated = File(filesDir, "truncated.tar.gz").apply { writeBytes(source.readBytes().dropLast(8).toByteArray()) }
        val manager = LegacyMigration(filesDir)

        assertFails { manager.prepare(truncated) }
        listOf("../vibe-tavern/vibe-tavern.db", "/vibe-tavern/vibe-tavern.db", "vibe-tavern\\vibe-tavern.db").forEachIndexed { index, path ->
            assertFails { manager.prepare(archive(filesDir, file(path, "database", "unsafe-$index.tar.gz"))) }
        }
    }

    @Test
    fun `links special entries and duplicates are rejected`() = withTempFiles { filesDir ->
        val manager = LegacyMigration(filesDir)
        val symlink = TarArchiveEntry("vibe-tavern/link", TarConstants.LF_SYMLINK).apply { linkName = "target" }
        val hardlink = TarArchiveEntry("vibe-tavern/link", TarConstants.LF_LINK).apply { linkName = "target" }
        val fifo = TarArchiveEntry("vibe-tavern/pipe", TarConstants.LF_FIFO)

        assertFails { manager.prepare(archive(filesDir, file("vibe-tavern/vibe-tavern.db", "database"), raw(symlink, ""), name = "symlink.tar.gz")) }
        assertFails { manager.prepare(archive(filesDir, file("vibe-tavern/vibe-tavern.db", "database"), raw(hardlink, ""), name = "hardlink.tar.gz")) }
        assertFails { manager.prepare(archive(filesDir, file("vibe-tavern/vibe-tavern.db", "database"), raw(fifo, ""), name = "fifo.tar.gz")) }
        assertFails { manager.prepare(archive(filesDir, file("vibe-tavern/vibe-tavern.db", "one"), file("vibe-tavern/vibe-tavern.db", "two"), name = "duplicate.tar.gz")) }
    }

    @Test
    fun `successful swap replaces native data only after health readiness`() = withTempFiles { filesDir ->
        val oldData = File(filesDir, "data").apply { mkdirs() }
        File(oldData, "vibe-tavern.db").writeText("old")
        val manager = LegacyMigration(filesDir)
        val prepared = manager.prepare(archive(filesDir, file("vibe-tavern/vibe-tavern.db", "new")))
        var started = false

        manager.activate(prepared, { started = true }, {}, { true })

        assertTrue(started)
        assertEquals("new", File(filesDir, "data/vibe-tavern.db").readText())
        assertFalse(File(filesDir, ".migration-backup").exists())
    }

    @Test
    fun `health failure restores old data and no-data state`() = withTempFiles { filesDir ->
        val oldData = File(filesDir, "data").apply { mkdirs() }
        File(oldData, "vibe-tavern.db").writeText("old")
        val manager = LegacyMigration(filesDir)
        var stopped = false
        assertFails {
            manager.activate(manager.prepare(archive(filesDir, file("vibe-tavern/vibe-tavern.db", "new"))), {}, { stopped = true }, { false })
        }
        assertTrue(stopped)
        assertEquals("old", File(filesDir, "data/vibe-tavern.db").readText())

        File(filesDir, "data").deleteRecursively()
        assertFails {
            manager.activate(manager.prepare(archive(filesDir, file("vibe-tavern/vibe-tavern.db", "new"))), {}, {}, { false })
        }
        assertFalse(File(filesDir, "data").exists())
    }

    @Test
    fun `recovery waits for an active migration transaction`() = withTempFiles { filesDir ->
        File(filesDir, "data").apply { mkdirs() }.resolve("vibe-tavern.db").writeText("old")
        val manager = LegacyMigration(filesDir)
        val prepared = manager.prepare(archive(filesDir, file("vibe-tavern/vibe-tavern.db", "new")))
        val healthCheckEntered = CountDownLatch(1)
        val allowHealthCheck = CountDownLatch(1)
        val recoveryStarted = CountDownLatch(1)
        val recoveryFinished = CountDownLatch(1)
        val activationFailure = AtomicReference<Throwable?>(null)
        val recoveryFailure = AtomicReference<Throwable?>(null)

        val activation = thread {
            try {
                manager.activate(prepared, {}, {}, {
                    healthCheckEntered.countDown()
                    allowHealthCheck.await(5, TimeUnit.SECONDS)
                })
            } catch (error: Throwable) {
                activationFailure.set(error)
            }
        }
        assertTrue(healthCheckEntered.await(5, TimeUnit.SECONDS))
        val recovery = thread {
            recoveryStarted.countDown()
            try {
                LegacyMigration(filesDir).recoverIncompleteTransaction()
            } catch (error: Throwable) {
                recoveryFailure.set(error)
            } finally {
                recoveryFinished.countDown()
            }
        }

        assertTrue(recoveryStarted.await(5, TimeUnit.SECONDS))
        val recoveryCompletedDuringActivation = recoveryFinished.await(200, TimeUnit.MILLISECONDS)
        allowHealthCheck.countDown()
        activation.join(5_000)
        recovery.join(5_000)

        assertFalse(recoveryCompletedDuringActivation)
        assertEquals(null, activationFailure.get())
        assertEquals(null, recoveryFailure.get())
        assertEquals("new", File(filesDir, "data/vibe-tavern.db").readText())
    }

    @Test
    fun `completed transaction keeps promoted data and removes stale backup`() = withTempFiles { filesDir ->
        File(filesDir, ".migration-backup").apply { mkdirs() }.resolve("vibe-tavern.db").writeText("old")
        File(filesDir, "data").apply { mkdirs() }.resolve("vibe-tavern.db").writeText("new")

        LegacyMigration(filesDir).recoverIncompleteTransaction()

        assertEquals("new", File(filesDir, "data/vibe-tavern.db").readText())
        assertFalse(File(filesDir, ".migration-backup").exists())
    }

    @Test
    fun `interrupted transaction conservatively restores backup`() = withTempFiles { filesDir ->
        File(filesDir, ".migration-transaction").writeText("incomplete")
        File(filesDir, ".migration-backup").apply { mkdirs() }.resolve("vibe-tavern.db").writeText("old")
        File(filesDir, "data").apply { mkdirs() }.resolve("vibe-tavern.db").writeText("new")

        LegacyMigration(filesDir).recoverIncompleteTransaction()

        assertEquals("old", File(filesDir, "data/vibe-tavern.db").readText())
        assertFalse(File(filesDir, ".migration-transaction").exists())
    }

    @Test
    fun `every reason a migration fails with reads in all three languages`() {
        // The English is the one the launcher has always shown; a Russian and a Chinese text
        // stand beside it, so a reason added with one language alone fails here.
        for (reason in MIGRATION_REASONS) {
            assertTrue(reason.en.isNotBlank())
            assertTrue(reason.ru.any { it in '\u0400'..'\u04FF' })
            assertTrue(reason.zh.any { it in '\u4e00'..'\u9fff' })
            assertFalse(reason.zh == reason.en)
        }
    }

    @Test
    fun `every reason declared for a migration is in the list the language test reads`() {
        val source = migrationSource("MigrationReasons.kt")
        val declared = Regex("""(?:val|fun) ((?:MIGRATION_[A-Z_]+)|migration[A-Z][A-Za-z]*)""")
            .findAll(source).map { it.groupValues[1] }.toSet() - "MIGRATION_REASONS"
        val listed = Regex("""MIGRATION_REASONS: List<LauncherText> = listOf\((.*?)\n\)""", RegexOption.DOT_MATCHES_ALL)
            .find(source)?.groupValues?.get(1)
        assertNotNull("MIGRATION_REASONS is not a list in MigrationReasons.kt", listed)
        for (name in declared) {
            assertTrue("$name is declared but not listed in MIGRATION_REASONS", Regex("\\b$name\\b").containsMatchIn(listed!!))
        }
    }

    @Test
    fun `no migration reason is a bare literal any more`() {
        assertEquals(emptyList<String>(), englishOnlyReasons(migrationSources()))
    }

    @Test
    fun `the sweep for bare reasons is red on a source with an English literal put back`() {
        // The sweep is proved to fire on a copy in memory; the real tree is never edited for it.
        val real = migrationSources()
        val migration = real.getValue("LegacyMigration.kt")
        val withLiteral = real + ("LegacyMigration.kt" to migration + "\nthrow MigrationException(\"Port 8787 is in use\")\n")
        val withCheck = real + ("LegacyMigration.kt" to migration + "\ncheck(staging.exists()) { \"Staging is gone\" }\n")

        assertEquals(listOf("LegacyMigration.kt: a MigrationException carries a string literal"), englishOnlyReasons(withLiteral))
        assertEquals(listOf("LegacyMigration.kt: a failed check carries its own message"), englishOnlyReasons(withCheck))
    }

    @Test
    fun `a failed migration carries its reason in three languages and reads in English in a log`() {
        withTempFiles { filesDir ->
            val manager = LegacyMigration(filesDir)
            val missingDb = archive(filesDir, file("vibe-tavern/settings.json", "{}"))
            val error = try {
                manager.prepare(missingDb)
                throw AssertionError("Expected migration operation to fail")
            } catch (expected: MigrationException) {
                expected
            }

            // The exception's own message is the English; the launcher resolves the language
            // of the reason where it builds the line that shows it (MainActivity).
            assertEquals("Archive does not contain vibe-tavern/vibe-tavern.db", error.message)
            assertEquals("Archive does not contain vibe-tavern/vibe-tavern.db", error.reason.get("en"))
            assertEquals("Архив не содержит vibe-tavern/vibe-tavern.db", error.reason.get("ru"))
            assertEquals("归档中不包含 vibe-tavern/vibe-tavern.db", error.reason.get("zh"))
        }
    }

    private fun migrationSources(): Map<String, String> =
        listOf("MigrationReasons.kt", "LegacyMigration.kt", "MainActivity.kt").associateWith(::migrationSource)

    private fun migrationSource(name: String): String =
        File(repoRoot, "mobile/android/app/src/main/java/com/vibetavern/launcher/$name").readText()

    /**
     * What the sweep refuses: a `MigrationException` built from a string literal — an
     * English-only reason come back — and, inside the migration, a failed check carrying a
     * message of its own, which reaches the screen the way a thrown reason does.
     */
    private fun englishOnlyReasons(sources: Map<String, String>): List<String> = buildList {
        for ((name, source) in sources) {
            if (Regex("MigrationException\\(\\s*\"").containsMatchIn(source)) add("$name: a MigrationException carries a string literal")
            if (name == "LegacyMigration.kt" && Regex("\\b(check|require|error)\\(.*\\)\\s*\\{\\s*\"").containsMatchIn(source)) {
                add("$name: a failed check carries its own message")
            }
        }
    }

    private fun archive(filesDir: File, vararg entries: FixtureEntry, name: String = "migration.tar.gz"): File {
        val archive = File(filesDir, name)
        GZIPOutputStream(FileOutputStream(archive)).use { gzip ->
            TarArchiveOutputStream(gzip).use { tar ->
                tar.setLongFileMode(TarArchiveOutputStream.LONGFILE_POSIX)
                entries.forEach { fixture ->
                    fixture.entry.size = fixture.content.toByteArray().size.toLong()
                    tar.putArchiveEntry(fixture.entry)
                    if (fixture.content.isNotEmpty()) tar.write(fixture.content.toByteArray())
                    tar.closeArchiveEntry()
                }
                tar.finish()
            }
        }
        return archive
    }

    private fun file(path: String, content: String, name: String = path): FixtureEntry = FixtureEntry(TarArchiveEntry(name), content)
    private fun raw(entry: TarArchiveEntry, content: String): FixtureEntry = FixtureEntry(entry, content)
    private data class FixtureEntry(val entry: TarArchiveEntry, val content: String)

    private fun assertFails(action: () -> Unit) {
        try {
            action()
            throw AssertionError("Expected migration operation to fail")
        } catch (_: MigrationException) {
            // Expected boundary failure.
        }
    }

    private fun withTempFiles(action: (File) -> Unit) {
        val filesDir = Files.createTempDirectory("legacy-migration-test").toFile()
        try {
            action(filesDir)
        } finally {
            filesDir.deleteRecursively()
        }
    }
}
