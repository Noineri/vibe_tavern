package com.vibetavern.launcher

import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.UUID
import java.util.zip.GZIPInputStream
import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.archivers.tar.TarConstants

/** Imports a user-produced Termux archive without ever accessing the Termux installation itself. */
class LegacyMigration(private val appFilesDir: File) {
    private val dataDir = File(appFilesDir, DATA_DIRECTORY)
    private val transactionFile = File(appFilesDir, TRANSACTION_FILE)

    class PreparedImport internal constructor(val stagingRoot: File, val data: File)

    /** Restores an interrupted activation, or removes debris left after a committed activation. */
    fun recoverIncompleteTransaction() = synchronized(TRANSACTION_LOCK) {
        recoverIncompleteTransactionLocked()
    }

    private fun recoverIncompleteTransactionLocked() {
        val backup = File(appFilesDir, BACKUP_DIRECTORY)
        if (!transactionFile.exists()) {
            backup.deleteRecursively()
            return
        }
        if (backup.exists()) {
            dataDir.deleteRecursivelyOrThrow()
            move(backup, dataDir, MIGRATION_COULD_NOT_RESTORE_INTERRUPTED_BACKUP)
        } else {
            dataDir.deleteRecursivelyOrThrow()
        }
        stagingDirectories().forEach { it.deleteRecursivelyOrThrow() }
        transactionFile.deleteOrThrow()
    }

    /** Validates every archive entry before extracting the validated archive into private staging. */
    @Throws(MigrationException::class)
    fun prepare(archive: File): PreparedImport = synchronized(TRANSACTION_LOCK) {
        prepareLocked(archive)
    }

    private fun prepareLocked(archive: File): PreparedImport {
        val requiredBytes = validateArchive(archive)
        if (appFilesDir.usableSpace < requiredBytes) {
            throw MigrationException(MIGRATION_NOT_ENOUGH_FREE_STORAGE)
        }
        val staging = File(appFilesDir, "$STAGING_DIRECTORY-${UUID.randomUUID()}")
        try {
            if (!staging.mkdirs()) throw MigrationException(MIGRATION_COULD_NOT_CREATE_STAGING_DIRECTORY)
            extractArchive(archive, staging)
            val extractedData = File(staging, ARCHIVE_ROOT)
            if (!File(extractedData, DATABASE_NAME).isFile) {
                throw MigrationException(missingDatabase())
            }
            return PreparedImport(staging, extractedData)
        } catch (error: Exception) {
            staging.deleteRecursively()
            throw error.asMigrationException()
        }
    }

    /** Promotes prepared data only after the caller has stopped its owned server and verified the port. */
    @Throws(MigrationException::class)
    fun activate(prepared: PreparedImport, startServer: () -> Unit, stopFailedServer: () -> Unit, apiReady: () -> Boolean) =
        synchronized(TRANSACTION_LOCK) {
            activateLocked(prepared, startServer, stopFailedServer, apiReady)
        }

    private fun activateLocked(prepared: PreparedImport, startServer: () -> Unit, stopFailedServer: () -> Unit, apiReady: () -> Boolean) {
        if (prepared.data.parentFile != prepared.stagingRoot) throw MigrationException(MIGRATION_IMPORT_FROM_ANOTHER_MANAGER)
        val backup = File(appFilesDir, BACKUP_DIRECTORY)
        try {
            writeTransactionMarker()
            backup.deleteRecursivelyOrThrow()
            if (dataDir.exists()) move(dataDir, backup, MIGRATION_COULD_NOT_BACK_UP_NATIVE_DATA)
            move(prepared.data, dataDir, MIGRATION_COULD_NOT_ACTIVATE_IMPORTED_DATA)
            prepared.stagingRoot.deleteRecursivelyOrThrow()
            startServer()
            if (!apiReady()) throw MigrationException(MIGRATION_SERVER_NOT_API_READY)
            transactionFile.deleteOrThrow()
            // Once the marker is gone, failure to remove this stale backup must not roll back healthy imported data.
            backup.deleteRecursively()
        } catch (error: Exception) {
            stopFailedServer()
            rollbackAfterFailedActivation()
            throw error.asMigrationException()
        }
    }

    fun discard(prepared: PreparedImport?) = synchronized(TRANSACTION_LOCK) {
        prepared?.stagingRoot?.deleteRecursively()
    }

    private fun rollbackAfterFailedActivation() {
        val backup = File(appFilesDir, BACKUP_DIRECTORY)
        dataDir.deleteRecursively()
        if (backup.exists()) {
            move(backup, dataDir, MIGRATION_COULD_NOT_RESTORE_NATIVE_DATA)
        }
        stagingDirectories().forEach { it.deleteRecursively() }
        transactionFile.delete()
    }

    private fun stagingDirectories(): List<File> = appFilesDir.listFiles().orEmpty()
        .filter { it.name.startsWith("$STAGING_DIRECTORY-") }

    private fun validateArchive(archive: File): Long {
        var totalSize = 0L
        val entries = mutableSetOf<String>()
        try {
            tar(archive).use { tar ->
                while (true) {
                    val entry = tar.nextEntry as? TarArchiveEntry ?: break
                    val path = validateEntry(entry, entries)
                    if (entry.isFile) {
                        totalSize = Math.addExact(totalSize, entry.size)
                    }
                    if (path == "$ARCHIVE_ROOT/$DATABASE_NAME" && !entry.isFile) {
                        throw MigrationException(MIGRATION_DATABASE_ENTRY_NOT_A_FILE)
                    }
                }
            }
        } catch (error: Exception) {
            throw error.asMigrationException()
        }
        if ("$ARCHIVE_ROOT/$DATABASE_NAME" !in entries) {
            throw MigrationException(missingDatabase())
        }
        return totalSize
    }

    private fun extractArchive(archive: File, staging: File) {
        val stagingCanonical = staging.canonicalFile
        val entries = mutableSetOf<String>()
        try {
            tar(archive).use { tar ->
                while (true) {
                    val entry = tar.nextEntry as? TarArchiveEntry ?: break
                    val path = validateEntry(entry, entries)
                    val destination = File(staging, path).canonicalFile
                    if (!destination.toPath().startsWith(stagingCanonical.toPath())) {
                        throw MigrationException(MIGRATION_ARCHIVE_PATH_ESCAPES_STAGING)
                    }
                    when {
                        entry.isDirectory -> if (!destination.exists() && !destination.mkdirs()) {
                            throw MigrationException(migrationCouldNotCreateArchiveDirectory(path))
                        }
                        entry.isFile -> {
                            destination.parentFile?.let { parent ->
                                if (!parent.exists() && !parent.mkdirs()) throw MigrationException(migrationCouldNotCreateArchiveParent(path))
                            }
                            FileOutputStream(destination).use { output -> tar.copyTo(output) }
                        }
                    }
                }
            }
        } catch (error: Exception) {
            throw error.asMigrationException()
        }
    }

    private fun validateEntry(entry: TarArchiveEntry, entries: MutableSet<String>): String {
        val originalPath = entry.name
        val path = if (entry.isDirectory) originalPath.removeSuffix("/") else originalPath
        if (path.contains('\\') || path.startsWith('/') || path.startsWith("//") || path.isBlank()) {
            throw MigrationException(migrationUnsafeArchivePath(originalPath))
        }
        val segments = path.split('/')
        if (segments.any { it.isEmpty() || it == "." || it == ".." } || segments.first() != ARCHIVE_ROOT) {
            throw MigrationException(migrationArchiveEntryOutside(ARCHIVE_ROOT, originalPath))
        }
        if (path == ARCHIVE_ROOT && !entry.isDirectory) {
            throw MigrationException(MIGRATION_ARCHIVE_ROOT_NOT_A_DIRECTORY)
        }
        val supportedType = entry.linkFlag == TarConstants.LF_NORMAL ||
            entry.linkFlag == TarConstants.LF_OLDNORM ||
            entry.linkFlag == TarConstants.LF_DIR
        if (!supportedType || entry.isSymbolicLink || entry.isLink || (!entry.isFile && !entry.isDirectory)) {
            throw MigrationException(migrationUnsupportedArchiveEntry(originalPath))
        }
        if (!entries.add(path)) throw MigrationException(migrationDuplicateArchiveEntry(originalPath))
        return path
    }

    private fun tar(archive: File): TarArchiveInputStream = TarArchiveInputStream(
        BufferedInputStream(GZIPInputStream(FileInputStream(archive))),
    )

    private fun writeTransactionMarker() {
        FileOutputStream(transactionFile).use { it.write("incomplete".toByteArray()) }
    }

    private fun File.deleteRecursivelyOrThrow() {
        if (exists() && !deleteRecursively()) throw MigrationException(migrationCouldNotDelete(name))
    }

    private fun File.deleteOrThrow() {
        if (exists() && !delete()) throw MigrationException(migrationCouldNotDelete(name))
    }

    private fun move(from: File, to: File, failure: LauncherText) {
        if (!from.renameTo(to)) throw MigrationException(failure)
    }

    /** The archive without its database — the one entry a migration cannot do without. */
    private fun missingDatabase(): LauncherText = migrationArchiveDoesNotContain("$ARCHIVE_ROOT/$DATABASE_NAME")

    private fun Exception.asMigrationException(): MigrationException = when (this) {
        is MigrationException -> this
        is IOException -> MigrationException(MIGRATION_COULD_NOT_READ_ARCHIVE, this)
        // Another library's own message, passed through as it is in every language: there is
        // no text of ours in it to translate. A failure that says nothing reads as the bare
        // failure.
        else -> message?.let { MigrationException(LauncherText(en = it, ru = it, zh = it), this) }
            ?: MigrationException(MIGRATION_FAILED, this)
    }

    companion object {
        private val TRANSACTION_LOCK = Any()

        const val DATA_DIRECTORY = "data"
        const val DATABASE_NAME = "vibe-tavern.db"
        private const val ARCHIVE_ROOT = "vibe-tavern"
        private const val STAGING_DIRECTORY = ".migration-staging"
        private const val BACKUP_DIRECTORY = ".migration-backup"
        private const val TRANSACTION_FILE = ".migration-transaction"
    }
}

/**
 * A migration's failure. [reason] is what the screen shows — `MainActivity` resolves the
 * launcher's language where it builds the line (MigrationReasons.kt carries every reason);
 * [message] is its English, what a log line and a plain-JVM test read.
 */
internal class MigrationException(val reason: LauncherText, cause: Throwable? = null) : Exception(reason.en, cause)
