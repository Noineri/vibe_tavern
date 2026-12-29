package com.vibetavern.launcher

import android.app.DownloadManager
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.net.Uri
import android.os.Environment
import android.provider.Settings
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.util.Locale
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * The update download's user-visible texts (ZH-27 of the Simplified Chinese locale plan;
 * the download start's three and the downloaded APK's rejection reasons are ZH-26b).
 * The description travels on the download manager's own notification, built at enqueue time
 * and shown while the launcher may be closed; a failed download's reason reaches the screen
 * inside MainActivity's "Download failed" line, resolved there. Each is a [LauncherText],
 * and `LauncherServiceTextsTest` sweeps this file's source for the reasons passed to
 * `failAndClear` — the English wording of every text stays as it is. The reasons `enqueue`
 * fails with before the download exists are thrown as [LauncherException]s, and
 * `MainActivity` resolves them the same way.
 */

/** The download manager notification's description. */
internal val APK_DOWNLOAD_DESCRIPTION = LauncherText(
    en = "Launcher update",
    ru = "Обновление лаунчера",
    zh = "启动器更新",
)

/** The downloaded APK's version metadata could not be read. */
internal val APK_REASON_VERSION_METADATA_MISSING = LauncherText(
    en = "Downloaded APK version metadata is missing",
    ru = "Отсутствуют метаданные версии загруженного APK",
    zh = "已下载 APK 的版本元数据缺失",
)

/** The download manager no longer knows the tracked download. */
internal val APK_REASON_DOWNLOAD_UNAVAILABLE = LauncherText(
    en = "Launcher download is no longer available",
    ru = "Загрузка лаунчера больше недоступна",
    zh = "启动器下载已不可用",
)

/** The tracked file is gone or empty. */
internal val APK_REASON_APK_MISSING = LauncherText(
    en = "Downloaded launcher APK is missing",
    ru = "Загруженный APK лаунчера отсутствует",
    zh = "已下载的启动器 APK 丢失",
)

/** The download manager reported a failure; [reason] is its own failure code (COLUMN_REASON). */
internal fun apkReasonDownloadFailed(reason: Int): LauncherText = LauncherText(
    en = "Launcher download failed ($reason)",
    ru = "Загрузка лаунчера не удалась ($reason)",
    zh = "启动器下载失败 ($reason)",
)

/** The download manager answered with a status this launcher does not know. */
internal val APK_REASON_UNKNOWN_STATE = LauncherText(
    en = "Launcher download entered an unknown state",
    ru = "Загрузка лаунчера перешла в неизвестное состояние",
    zh = "启动器下载进入未知状态",
)

/** The download manager query itself failed. */
internal val APK_REASON_QUERY_FAILED = LauncherText(
    en = "Launcher download could not be queried",
    ru = "Не удалось получить состояние загрузки лаунчера",
    zh = "无法查询启动器下载状态",
)

/** The app-specific downloads directory could not be located (enqueue). */
internal val APK_REASON_DOWNLOADS_DIRECTORY_UNAVAILABLE = LauncherText(
    en = "App-specific downloads directory is unavailable",
    ru = "Каталог загрузок приложения недоступен",
    zh = "应用的下载目录不可用",
)

/** The launcher's update directory under it could not be created (enqueue). */
internal val APK_REASON_UPDATE_DIRECTORY_NOT_CREATED = LauncherText(
    en = "Could not create the launcher update directory",
    ru = "Не удалось создать каталог обновлений лаунчера",
    zh = "无法创建启动器更新目录",
)

/** The previous download's APK could not be removed to make room (enqueue). */
internal val APK_REASON_COULD_NOT_REPLACE_PREVIOUS_APK = LauncherText(
    en = "Could not replace the previous launcher APK",
    ru = "Не удалось заменить прежний APK лаунчера",
    zh = "无法替换之前的启动器 APK",
)

/**
 * Every reason `enqueue` fails with on its own — before the download manager is asked for
 * anything. The language test reads this list to prove that each one reads in all three
 * languages, as it reads [APK_REASON_QUERY_FAILED] and its siblings.
 */
internal val APK_START_REASONS: List<LauncherText> = listOf(
    APK_REASON_DOWNLOADS_DIRECTORY_UNAVAILABLE,
    APK_REASON_UPDATE_DIRECTORY_NOT_CREATED,
    APK_REASON_COULD_NOT_REPLACE_PREVIOUS_APK,
)

data class DownloadedApkIdentity(
    val packageName: String,
    val versionCode: Long,
    val versionName: String?,
)

/**
 * Why a downloaded APK was rejected, in the launcher's three languages (ZH-26b): the bare
 * enum name the screen showed before could not translate. `MainActivity` resolves
 * [text] in the launcher's language where it builds the "Downloaded APK rejected" line,
 * the way it resolves a download failure's reason. The constructor keeps the entries equal
 * by identity, as the update tests compare them.
 */
enum class ApkRejectionReason(internal val text: LauncherText) {
    INVALID_APK(
        LauncherText(
            en = "Downloaded file is not a valid APK",
            ru = "Загруженный файл не является корректным APK",
            zh = "已下载的文件不是有效的 APK",
        ),
    ),
    WRONG_PACKAGE(
        LauncherText(
            en = "Downloaded APK belongs to another app",
            ru = "Загруженный APK принадлежит другому приложению",
            zh = "已下载的 APK 属于其他应用",
        ),
    ),
    VERSION_NOT_NEWER(
        LauncherText(
            en = "Downloaded APK is not newer than the installed launcher",
            ru = "Версия загруженного APK не новее установленного лаунчера",
            zh = "已下载的 APK 不比已安装的启动器新",
        ),
    ),
    VERSION_NAME_MISMATCH(
        LauncherText(
            en = "Downloaded APK's version name differs from the release's",
            ru = "Имя версии загруженного APK не совпадает с релизом",
            zh = "已下载的 APK 的版本名称与发布版本不一致",
        ),
    ),
}

sealed interface ApkIdentityDecision {
    data object Accepted : ApkIdentityDecision

    data class Rejected(
        val reason: ApkRejectionReason,
    ) : ApkIdentityDecision
}

fun validateDownloadedApkIdentity(
    expectedPackageName: String,
    currentVersionCode: Long,
    expectedVersionName: String,
    downloaded: DownloadedApkIdentity,
): ApkIdentityDecision {
    return when {
        downloaded.packageName != expectedPackageName ->
            ApkIdentityDecision.Rejected(ApkRejectionReason.WRONG_PACKAGE)
        downloaded.versionCode <= currentVersionCode ->
            ApkIdentityDecision.Rejected(ApkRejectionReason.VERSION_NOT_NEWER)
        downloaded.versionName != expectedVersionName ->
            ApkIdentityDecision.Rejected(ApkRejectionReason.VERSION_NAME_MISMATCH)
        else -> ApkIdentityDecision.Accepted
    }
}

// The states carry [LauncherText]s (an internal type), so the hierarchy is internal like
// RestartDecision and MigrationException — everything here lives inside the app module.
internal sealed interface ApkDownloadState {
    data object Idle : ApkDownloadState

    data class Downloading(
        val downloadId: Long,
        val progressPercent: Int?,
    ) : ApkDownloadState

    data class Ready(
        val downloadId: Long,
        val expectedVersionName: String,
    ) : ApkDownloadState

    /** A failed download carries its reason in the launcher's three languages. */
    data class Failed(
        val reason: LauncherText,
    ) : ApkDownloadState
}

sealed interface ApkInstallHandoff {
    data class LaunchInstaller(
        val intent: Intent,
    ) : ApkInstallHandoff

    data class PermissionRequired(
        val settingsIntent: Intent,
    ) : ApkInstallHandoff

    data class Rejected(
        val reason: ApkRejectionReason,
    ) : ApkInstallHandoff

    data object MissingDownload : ApkInstallHandoff
}

internal class ApkUpdateManager(
    context: Context,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
    private val appContext = context.applicationContext
    private val downloadManager = appContext.getSystemService(DownloadManager::class.java)
    private val preferences = appContext.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)

    // The launcher's language is resolved where a text is built (LauncherLanguage.kt): the
    // download manager's notification outlives the activity, so the description is resolved
    // from the same saved choice the services read, at the moment it is built.
    private fun currentLanguage(): String =
        resolveLauncherLanguage(appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(PREF_LANGUAGE, null), Locale.getDefault().toLanguageTag())

    fun cleanupStaleDownload() {
        val expectedVersion = preferences.getString(KEY_EXPECTED_VERSION, null) ?: return
        val isStale = try {
            SemanticVersion.parse(expectedVersion) <= SemanticVersion.parse(BuildConfig.VERSION_NAME)
        } catch (_: IllegalArgumentException) {
            true
        }
        if (isStale) clearTrackedDownload(removeFromDownloadManager = true)
    }

    fun enqueue(release: PublishedRelease): ApkDownloadState.Downloading {
        clearTrackedDownload(removeFromDownloadManager = true)

        val relativePath = "updates/${release.asset.name}"
        // The three failures of our own below carry their reason in the three languages
        // (LauncherException): the line that shows them resolves the launcher's language,
        // the way the download failure's reason is resolved. Everything the download
        // manager or the file system throws past them is the system's, and reads as it did.
        val externalDownloads = appContext.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS)
            ?: throw LauncherException(APK_REASON_DOWNLOADS_DIRECTORY_UNAVAILABLE)
        val updatesDirectory = File(externalDownloads, "updates")
        if (!(updatesDirectory.exists() || updatesDirectory.mkdirs())) {
            throw LauncherException(APK_REASON_UPDATE_DIRECTORY_NOT_CREATED)
        }
        val destination = File(updatesDirectory, release.asset.name)
        if (destination.exists() && !destination.delete()) {
            throw LauncherException(APK_REASON_COULD_NOT_REPLACE_PREVIOUS_APK)
        }

        val request = DownloadManager.Request(Uri.parse(release.asset.downloadUrl))
            .setTitle("Vibe Tavern v${release.version}")
            .setDescription(APK_DOWNLOAD_DESCRIPTION.get(currentLanguage()))
            .setMimeType(APK_MIME_TYPE)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setAllowedOverMetered(true)
            .setAllowedOverRoaming(true)
            .setDestinationInExternalFilesDir(
                appContext,
                Environment.DIRECTORY_DOWNLOADS,
                relativePath,
            )

        val downloadId = downloadManager.enqueue(request)
        preferences.edit()
            .putLong(KEY_DOWNLOAD_ID, downloadId)
            .putString(KEY_DOWNLOAD_PATH, destination.absolutePath)
            .putString(KEY_EXPECTED_VERSION, release.version.toString())
            .putBoolean(KEY_AWAITING_INSTALL_PERMISSION, false)
            .apply()
        return ApkDownloadState.Downloading(downloadId, progressPercent = null)
    }

    fun hasTrackedDownload(): Boolean =
        preferences.getLong(KEY_DOWNLOAD_ID, INVALID_DOWNLOAD_ID) != INVALID_DOWNLOAD_ID

    fun isTrackedDownload(downloadId: Long): Boolean =
        downloadId != INVALID_DOWNLOAD_ID &&
            downloadId == preferences.getLong(KEY_DOWNLOAD_ID, INVALID_DOWNLOAD_ID)

    suspend fun reconcile(): ApkDownloadState = withContext(ioDispatcher) {
        reconcileBlocking()
    }

    suspend fun prepareInstall(): ApkInstallHandoff = withContext(ioDispatcher) {
        val state = reconcileBlocking()
        if (state !is ApkDownloadState.Ready) return@withContext ApkInstallHandoff.MissingDownload

        val file = trackedFile() ?: return@withContext ApkInstallHandoff.MissingDownload
        val identity = readApkIdentity(file)
        if (identity == null) {
            clearTrackedDownload(removeFromDownloadManager = true)
            return@withContext ApkInstallHandoff.Rejected(ApkRejectionReason.INVALID_APK)
        }
        val decision = validateDownloadedApkIdentity(
            expectedPackageName = appContext.packageName,
            currentVersionCode = BuildConfig.VERSION_CODE.toLong(),
            expectedVersionName = state.expectedVersionName,
            downloaded = identity,
        )
        if (decision is ApkIdentityDecision.Rejected) {
            clearTrackedDownload(removeFromDownloadManager = true)
            return@withContext ApkInstallHandoff.Rejected(decision.reason)
        }

        if (!appContext.packageManager.canRequestPackageInstalls()) {
            preferences.edit().putBoolean(KEY_AWAITING_INSTALL_PERMISSION, true).apply()
            return@withContext ApkInstallHandoff.PermissionRequired(
                Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${appContext.packageName}"),
                ),
            )
        }

        preferences.edit().putBoolean(KEY_AWAITING_INSTALL_PERMISSION, false).apply()
        val contentUri = FileProvider.getUriForFile(
            appContext,
            "${appContext.packageName}.fileprovider",
            file,
        )
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(contentUri, APK_MIME_TYPE)
            clipData = ClipData.newRawUri("Vibe Tavern launcher update", contentUri)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        ApkInstallHandoff.LaunchInstaller(installIntent)
    }

    fun isAwaitingInstallPermission(): Boolean =
        preferences.getBoolean(KEY_AWAITING_INSTALL_PERMISSION, false)

    fun canInstallPackages(): Boolean = appContext.packageManager.canRequestPackageInstalls()

    private fun reconcileBlocking(): ApkDownloadState {
        val downloadId = preferences.getLong(KEY_DOWNLOAD_ID, INVALID_DOWNLOAD_ID)
        if (downloadId == INVALID_DOWNLOAD_ID) return ApkDownloadState.Idle
        val expectedVersion = preferences.getString(KEY_EXPECTED_VERSION, null)
            ?: return failAndClear(APK_REASON_VERSION_METADATA_MISSING)

        val query = DownloadManager.Query().setFilterById(downloadId)
        downloadManager.query(query)?.use { cursor ->
            if (!cursor.moveToFirst()) return failAndClear(APK_REASON_DOWNLOAD_UNAVAILABLE)
            return when (cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS))) {
                DownloadManager.STATUS_PENDING,
                DownloadManager.STATUS_RUNNING,
                DownloadManager.STATUS_PAUSED,
                -> ApkDownloadState.Downloading(downloadId, downloadProgress(cursor))
                DownloadManager.STATUS_SUCCESSFUL -> {
                    val file = trackedFile()
                    if (file?.isFile == true && file.length() > 0L) {
                        ApkDownloadState.Ready(downloadId, expectedVersion)
                    } else {
                        failAndClear(APK_REASON_APK_MISSING)
                    }
                }
                DownloadManager.STATUS_FAILED -> {
                    val reason = cursor.getInt(
                        cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_REASON),
                    )
                    failAndClear(apkReasonDownloadFailed(reason))
                }
                else -> failAndClear(APK_REASON_UNKNOWN_STATE)
            }
        }
        return failAndClear(APK_REASON_QUERY_FAILED)
    }

    private fun downloadProgress(cursor: android.database.Cursor): Int? {
        val total = cursor.getLong(
            cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES),
        )
        if (total <= 0L) return null
        val downloaded = cursor.getLong(
            cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR),
        )
        return ((downloaded.coerceIn(0L, total) * 100L) / total).toInt()
    }

    private fun readApkIdentity(file: File): DownloadedApkIdentity? {
        @Suppress("DEPRECATION")
        val packageInfo: PackageInfo = appContext.packageManager.getPackageArchiveInfo(file.absolutePath, 0)
            ?: return null
        return DownloadedApkIdentity(
            packageName = packageInfo.packageName,
            versionCode = PackageInfoCompat.getLongVersionCode(packageInfo),
            versionName = packageInfo.versionName,
        )
    }

    private fun trackedFile(): File? =
        preferences.getString(KEY_DOWNLOAD_PATH, null)?.let(::File)

    private fun failAndClear(reason: LauncherText): ApkDownloadState.Failed {
        clearTrackedDownload(removeFromDownloadManager = true)
        return ApkDownloadState.Failed(reason)
    }

    private fun clearTrackedDownload(removeFromDownloadManager: Boolean) {
        val downloadId = preferences.getLong(KEY_DOWNLOAD_ID, INVALID_DOWNLOAD_ID)
        if (removeFromDownloadManager && downloadId != INVALID_DOWNLOAD_ID) {
            downloadManager.remove(downloadId)
        }
        trackedFile()?.takeIf(File::exists)?.delete()
        preferences.edit().clear().apply()
    }

    companion object {
        private const val PREFERENCES = "vibe_tavern_launcher_update"
        private const val KEY_DOWNLOAD_ID = "download_id"
        private const val KEY_DOWNLOAD_PATH = "download_path"
        private const val KEY_EXPECTED_VERSION = "expected_version"
        private const val KEY_AWAITING_INSTALL_PERMISSION = "awaiting_install_permission"
        private const val APK_MIME_TYPE = "application/vnd.android.package-archive"
        private const val INVALID_DOWNLOAD_ID = -1L
    }
}
