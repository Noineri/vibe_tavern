package com.vibetavern.launcher

/**
 * Every reason a migration can fail with, in the launcher's three languages (ZH-26 of the
 * Simplified Chinese locale plan). A `MigrationException` carries one as its reason, and
 * `MainActivity` resolves the launcher's language where it builds the line that shows it —
 * the exception's own message stays the English, what a log line and a plain-JVM test read.
 *
 * The English wording is the one the launcher has shown since the migration existed. A
 * reason that carries a value — a path, a file name — is a function that takes it; the
 * value keeps its place in each language. [MIGRATION_REASONS] lists every reason for
 * `LegacyMigrationTest`, which proves that each one reads in all three languages.
 */

internal val MIGRATION_PORT_IN_USE = LauncherText(
    en = "Port 8787 is in use by another server. Stop the old Termux server first.",
    ru = "Порт 8787 занят другим сервером. Сначала остановите старый сервер Termux.",
    zh = "端口 8787 已被其他服务器占用。请先停止旧的 Termux 服务器。",
)

internal val MIGRATION_COULD_NOT_OPEN_ARCHIVE = LauncherText(
    en = "Could not open the selected archive",
    ru = "Не удалось открыть выбранный архив",
    zh = "无法打开所选的归档",
)

internal val MIGRATION_SERVER_DID_NOT_STOP = LauncherText(
    en = "Native server did not stop before migration",
    ru = "Нативный сервер не остановился до миграции",
    zh = "原生服务器在迁移前未能停止",
)

internal val MIGRATION_NOT_ENOUGH_FREE_STORAGE = LauncherText(
    en = "Not enough free storage for the archive's declared uncompressed size",
    ru = "Недостаточно свободного места для заявленного несжатого размера архива",
    zh = "存储空间不足，无法容纳归档声明的未压缩大小",
)

internal fun migrationArchiveDoesNotContain(entry: String) = LauncherText(
    en = "Archive does not contain $entry",
    ru = "Архив не содержит $entry",
    zh = "归档中不包含 ${entry}",
)

internal val MIGRATION_SERVER_NOT_API_READY = LauncherText(
    en = "Native server did not become API-ready after migration",
    ru = "Нативный сервер не стал готов к API после миграции",
    zh = "迁移后原生服务器的 API 未能就绪",
)

internal val MIGRATION_DATABASE_ENTRY_NOT_A_FILE = LauncherText(
    en = "Database entry must be a regular file",
    ru = "Запись базы данных должна быть обычным файлом",
    zh = "数据库条目必须是普通文件",
)

internal val MIGRATION_ARCHIVE_PATH_ESCAPES_STAGING = LauncherText(
    en = "Archive path escapes the migration staging directory",
    ru = "Путь архива выходит за пределы промежуточного каталога миграции",
    zh = "归档路径超出了迁移暂存目录",
)

internal fun migrationCouldNotCreateArchiveDirectory(path: String) = LauncherText(
    en = "Could not create archive directory $path",
    ru = "Не удалось создать каталог архива $path",
    zh = "无法创建归档目录 ${path}",
)

internal fun migrationCouldNotCreateArchiveParent(path: String) = LauncherText(
    en = "Could not create archive parent for $path",
    ru = "Не удалось создать родительский каталог для $path",
    zh = "无法为 ${path} 创建上级目录",
)

internal fun migrationUnsafeArchivePath(originalPath: String) = LauncherText(
    en = "Unsafe archive path: $originalPath",
    ru = "Небезопасный путь в архиве: $originalPath",
    zh = "不安全的归档路径：${originalPath}",
)

internal fun migrationArchiveEntryOutside(root: String, originalPath: String) = LauncherText(
    en = "Archive entry is outside $root/: $originalPath",
    ru = "Запись архива находится вне $root/: $originalPath",
    zh = "归档条目位于 ${root}/ 之外：${originalPath}",
)

internal val MIGRATION_ARCHIVE_ROOT_NOT_A_DIRECTORY = LauncherText(
    en = "Archive root must be a directory",
    ru = "Корень архива должен быть каталогом",
    zh = "归档的根必须是目录",
)

internal fun migrationUnsupportedArchiveEntry(originalPath: String) = LauncherText(
    en = "Unsupported archive entry: $originalPath",
    ru = "Неподдерживаемая запись архива: $originalPath",
    zh = "不支持的归档条目：${originalPath}",
)

internal fun migrationDuplicateArchiveEntry(originalPath: String) = LauncherText(
    en = "Duplicate archive entry: $originalPath",
    ru = "Повторяющаяся запись архива: $originalPath",
    zh = "重复的归档条目：${originalPath}",
)

internal fun migrationCouldNotDelete(name: String) = LauncherText(
    en = "Could not delete $name",
    ru = "Не удалось удалить $name",
    zh = "无法删除 ${name}",
)

internal val MIGRATION_COULD_NOT_RESTORE_INTERRUPTED_BACKUP = LauncherText(
    en = "Could not restore the interrupted migration backup",
    ru = "Не удалось восстановить резервную копию прерванной миграции",
    zh = "无法恢复中断迁移的备份",
)

internal val MIGRATION_COULD_NOT_BACK_UP_NATIVE_DATA = LauncherText(
    en = "Could not back up existing native data",
    ru = "Не удалось создать резервную копию существующих нативных данных",
    zh = "无法备份现有的原生数据",
)

internal val MIGRATION_COULD_NOT_ACTIVATE_IMPORTED_DATA = LauncherText(
    en = "Could not activate imported data",
    ru = "Не удалось активировать импортированные данные",
    zh = "无法激活导入的数据",
)

internal val MIGRATION_COULD_NOT_RESTORE_NATIVE_DATA = LauncherText(
    en = "Could not restore native data after failed migration",
    ru = "Не удалось восстановить нативные данные после неудачной миграции",
    zh = "迁移失败后无法恢复原生数据",
)

internal val MIGRATION_COULD_NOT_READ_ARCHIVE = LauncherText(
    en = "Could not read migration archive",
    ru = "Не удалось прочитать архив миграции",
    zh = "无法读取迁移归档",
)

internal val MIGRATION_FAILED = LauncherText(
    en = "Migration failed",
    ru = "Миграция не удалась",
    zh = "迁移失败",
)

internal val MIGRATION_COULD_NOT_CREATE_STAGING_DIRECTORY = LauncherText(
    en = "Could not create migration staging directory",
    ru = "Не удалось создать промежуточный каталог миграции",
    zh = "无法创建迁移暂存目录",
)

internal val MIGRATION_IMPORT_FROM_ANOTHER_MANAGER = LauncherText(
    en = "Prepared import is not from this migration manager",
    ru = "Подготовленный импорт не принадлежит этому диспетчеру миграции",
    zh = "准备好的导入并非来自此迁移管理器",
)

/**
 * Every reason above — the functions with the values the migration meets: the archive's
 * root and database, a path it refused. `LegacyMigrationTest` reads this list to prove that
 * each reason reads in all three languages, and that every reason declared above is here.
 */
internal val MIGRATION_REASONS: List<LauncherText> = listOf(
    MIGRATION_PORT_IN_USE,
    MIGRATION_COULD_NOT_OPEN_ARCHIVE,
    MIGRATION_SERVER_DID_NOT_STOP,
    MIGRATION_NOT_ENOUGH_FREE_STORAGE,
    migrationArchiveDoesNotContain(entry = "vibe-tavern/vibe-tavern.db"),
    MIGRATION_SERVER_NOT_API_READY,
    MIGRATION_DATABASE_ENTRY_NOT_A_FILE,
    MIGRATION_ARCHIVE_PATH_ESCAPES_STAGING,
    migrationCouldNotCreateArchiveDirectory(path = "vibe-tavern/assets"),
    migrationCouldNotCreateArchiveParent(path = "vibe-tavern/assets/avatar.png"),
    migrationUnsafeArchivePath(originalPath = "../vibe-tavern/vibe-tavern.db"),
    migrationArchiveEntryOutside(root = "vibe-tavern", originalPath = "other/file.db"),
    MIGRATION_ARCHIVE_ROOT_NOT_A_DIRECTORY,
    migrationUnsupportedArchiveEntry(originalPath = "vibe-tavern/link"),
    migrationDuplicateArchiveEntry(originalPath = "vibe-tavern/vibe-tavern.db"),
    migrationCouldNotDelete(name = ".migration-backup"),
    MIGRATION_COULD_NOT_RESTORE_INTERRUPTED_BACKUP,
    MIGRATION_COULD_NOT_BACK_UP_NATIVE_DATA,
    MIGRATION_COULD_NOT_ACTIVATE_IMPORTED_DATA,
    MIGRATION_COULD_NOT_RESTORE_NATIVE_DATA,
    MIGRATION_COULD_NOT_READ_ARCHIVE,
    MIGRATION_FAILED,
    MIGRATION_COULD_NOT_CREATE_STAGING_DIRECTORY,
    MIGRATION_IMPORT_FROM_ANOTHER_MANAGER,
)
