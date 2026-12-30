package com.vibetavern.launcher

import android.Manifest
import android.app.DownloadManager
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.ImageView
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class MainActivity : AppCompatActivity() {

    private lateinit var statusText: TextView
    private lateinit var progressText: TextView
    private lateinit var progressBar: ProgressBar
    private lateinit var openBtn: Button
    private lateinit var launchBtn: Button
    private lateinit var uninstallBtn: Button
    private lateinit var languageBtn: Button
    private lateinit var migrationChoiceBlock: View
    private lateinit var migrationChoiceDetails: View
    private lateinit var launcherUpdateBtn: Button
    private lateinit var launcherVersionText: TextView
    private lateinit var migrationInstructions: TextView
    private lateinit var migrationCommand: TextView
    private lateinit var copyMigrationCommandBtn: Button
    private lateinit var importFromTermuxBtn: Button
    private lateinit var importMigrationArchiveBtn: Button
    private lateinit var startFreshBtn: Button

    private val migrationManager by lazy { LegacyMigration(filesDir) }
    private var migrationJob: Job? = null
    private var migrationInProgress = false
    private var migrationRecoveryInProgress = true
    private var migrationRecoveryFailed = false
    private val migrationArchivePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val uri = result.data?.data ?: return@registerForActivityResult
        importMigrationArchive(uri)
    }

    private val mainScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val releaseClient = GitHubReleaseClient(
        endpointUrl = BuildConfig.RELEASE_API_URL,
        allowInsecureHttp = BuildConfig.ALLOW_INSECURE_RELEASE_URL,
    )
    private val apkUpdateManager by lazy { ApkUpdateManager(this) }
    private var pollingJob: Job? = null
    private var payloadExtractionJob: Job? = null
    private var updateCheckJob: Job? = null
    private var downloadPollingJob: Job? = null
    private var downloadReceiverRegistered = false
    private var installerHandoffInProgress = false
    private var activityStarted = false
    private var pendingUpdateRelease: PublishedRelease? = null
    private var launcherUpdateAction = LauncherUpdateAction.CHECK
    private var nativeStartRequested = false
    private var extractingPayload = false
    private var serverActionStops = false

    // The progress line's last message as its source — the tr(...) call that painted it —
    // so a language switch repaints the line with every other static text
    // (applyLaunchTexts). A null leaves nothing remembered, as after the no-message call.
    private var progressMessage: (() -> String)? = null

    private val serverUrl = ServerService.BASE_URL

    private val downloadReceiver = object : android.content.BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action != DownloadManager.ACTION_DOWNLOAD_COMPLETE) return
            val downloadId = intent.getLongExtra(DownloadManager.EXTRA_DOWNLOAD_ID, -1L)
            if (apkUpdateManager.isTrackedDownload(downloadId) && ::launcherUpdateBtn.isInitialized) {
                observeLauncherDownload(installWhenReady = true)
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        showLaunchScreen()
        maybeRequestNotificationPermission()
    }

    override fun onStart() {
        super.onStart()
        activityStarted = true
        if (!downloadReceiverRegistered) {
            ContextCompat.registerReceiver(
                this,
                downloadReceiver,
                IntentFilter(DownloadManager.ACTION_DOWNLOAD_COMPLETE),
                ContextCompat.RECEIVER_EXPORTED,
            )
            downloadReceiverRegistered = true
        }
    }

    override fun onResume() {
        super.onResume()
        installerHandoffInProgress = false
        pendingUpdateRelease?.let { release ->
            pendingUpdateRelease = null
            showLauncherUpdateConsent(release)
        }
        if (::statusText.isInitialized && !extractingPayload) refreshServerStatus(showChecking = false)
        if (::launcherUpdateBtn.isInitialized) {
            if (apkUpdateManager.isAwaitingInstallPermission() && apkUpdateManager.canInstallPackages()) {
                beginDownloadedApkInstall()
            } else {
                observeLauncherDownload(installWhenReady = false)
            }
        }
    }

    override fun onStop() {
        activityStarted = false
        if (downloadReceiverRegistered) {
            unregisterReceiver(downloadReceiver)
            downloadReceiverRegistered = false
        }
        super.onStop()
    }

    override fun onDestroy() {
        pollingJob?.cancel()
        payloadExtractionJob?.cancel()
        updateCheckJob?.cancel()
        downloadPollingJob?.cancel()
        migrationJob?.cancel()
        mainScope.cancel()
        super.onDestroy()
    }

    private fun preferences() = getSharedPreferences(PREFS, MODE_PRIVATE)

    private fun installedPayloadVersion(): String? = preferences().getString(PREF_PAYLOAD_VERSION, null)

    private fun payloadUpdateRequired(): Boolean = installedPayloadVersion() != BuildConfig.VERSION_NAME

    // The language rule and the preferences' names live in LauncherLanguage.kt; the system
    // tag arrives as Locale writes it ("zh-Hans-CN"), and the rule lower-cases it.
    private fun currentLanguage(): String =
        resolveLauncherLanguage(preferences().getString(PREF_LANGUAGE, null), Locale.getDefault().toLanguageTag())

    private fun setLanguage(language: String) {
        preferences().edit().putString(PREF_LANGUAGE, language).apply()
    }

    // Three arguments, always: the compiler is the completeness check — a call with two does
    // not build — and LauncherText.get is the one place a language picks its text.
    private fun tr(en: String, ru: String, zh: String): String = LauncherText(en, ru, zh).get(currentLanguage())

    // A failure that carries its reason in the three languages — a migration's
    // (MigrationReasons.kt) or the launcher's own checks' (LauncherException.kt) — resolves
    // the launcher's language here, where the line is built. Any other error shows its own
    // message, as it always did: an IOException's text is the system's message, not ours.
    private fun failureText(error: Exception): String? = when (error) {
        is MigrationException -> error.reason.get(currentLanguage())
        is LauncherException -> error.reason.get(currentLanguage())
        else -> error.message
    }

    private fun showLaunchScreen() {
        setContentView(R.layout.screen_launch)
        applySystemInsets()
        statusText = findViewById(R.id.status_text)
        progressText = findViewById(R.id.progress_text)
        progressBar = findViewById(R.id.progress_bar)
        openBtn = findViewById(R.id.btn_open_browser)
        launchBtn = findViewById(R.id.btn_launch_server)
        migrationChoiceBlock = findViewById(R.id.migration_choice_block)
        migrationChoiceDetails = findViewById(R.id.migration_choice_details)
        migrationInstructions = findViewById(R.id.migration_instructions_slot)
        migrationCommand = findViewById(R.id.migration_command)
        copyMigrationCommandBtn = findViewById(R.id.btn_copy_migration_command)
        importFromTermuxBtn = findViewById(R.id.btn_import_from_termux)
        importMigrationArchiveBtn = findViewById(R.id.btn_import_migration_archive)
        startFreshBtn = findViewById(R.id.btn_start_fresh)
        uninstallBtn = findViewById(R.id.btn_uninstall)
        languageBtn = findViewById(R.id.btn_language)
        launcherUpdateBtn = findViewById(R.id.btn_check_launcher_update)
        launcherVersionText = findViewById(R.id.launcher_version_status)

        launchBtn.setOnClickListener { handleServerAction() }
        openBtn.setOnClickListener { openBrowserWhenReady() }
        uninstallBtn.setOnClickListener { confirmUninstall() }
        languageBtn.setOnClickListener { showLanguageDialog() }
        launcherUpdateBtn.setOnClickListener { handleLauncherUpdateAction() }
        findViewById<Button>(R.id.btn_help).setOnClickListener { showHelpDialog() }
        findViewById<Button>(R.id.btn_copy_server_log).setOnClickListener { copyServerLog() }
        findViewById<Button>(R.id.btn_clear_server_log).setOnClickListener { clearServerLog() }
        importFromTermuxBtn.setOnClickListener { toggleImportDetails() }
        copyMigrationCommandBtn.setOnClickListener { copyMigrationCommand() }
        importMigrationArchiveBtn.setOnClickListener { chooseMigrationArchive() }
        startFreshBtn.setOnClickListener { startFresh() }

        apkUpdateManager.cleanupStaleDownload()
        applyLaunchTexts()
        configureMigrationUi()
        setProgress(visible = true) { tr("Checking migration state…", "Проверяю состояние миграции…", "正在检查迁移状态…") }
        recoverMigrationState()
        observeLauncherDownload(installWhenReady = false)
        if (!automaticUpdateCheckStarted && !apkUpdateManager.hasTrackedDownload()) {
            automaticUpdateCheckStarted = true
            checkForLauncherUpdate(manual = false)
        }
    }

    private fun recoverMigrationState() {
        migrationRecoveryInProgress = true
        migrationRecoveryFailed = false
        configureMigrationUi()
        migrationJob?.cancel()
        migrationJob = mainScope.launch(Dispatchers.IO) {
            val recoveryError = try {
                migrationManager.recoverIncompleteTransaction()
                null
            } catch (error: Exception) {
                error
            }
            withContext(Dispatchers.Main) {
                migrationRecoveryInProgress = false
                migrationRecoveryFailed = recoveryError != null
                configureMigrationUi()
                if (recoveryError != null) {
                    setServerState(ServerUiState.STOPPED)
                    setProgress(visible = false) {
                        tr(
                            "Could not recover the previous migration: ${failureText(recoveryError)}. Restart the launcher to retry.",
                            "Не удалось восстановить предыдущую миграцию: ${failureText(recoveryError)}. Перезапустите лаунчер для повторной попытки.",
                            "无法恢复上一次迁移：${failureText(recoveryError)}。请重启启动器以重试。",
                        )
                    }
                } else {
                    setProgress(visible = false, message = null)
                    refreshServerStatus(showChecking = true)
                    ensurePayloadExtracted()
                }
            }
        }
    }

    private fun hasLegacyMigrationCandidate(): Boolean = hasPendingLegacyCandidate(
        legacyInstalledOnce = preferences().getBoolean(PREF_LEGACY_INSTALLED_ONCE, false),
        nativeDatabaseExists = nativeDatabaseExists(),
        migrationDecisionRecorded = migrationDecisionRecorded(),
    )

    private fun nativeDatabaseExists(): Boolean =
        File(File(filesDir, LegacyMigration.DATA_DIRECTORY), LegacyMigration.DATABASE_NAME).exists()

    private fun migrationDecisionRecorded(): Boolean =
        preferences().getBoolean(PREF_MIGRATION_COMPLETED, false) || preferences().getBoolean(PREF_MIGRATION_DISMISSED, false)

    private fun importDetailsRequested(): Boolean =
        preferences().getBoolean(PREF_MIGRATION_DETAILS_SHOWN, false)

    // Renders only what decideMigrationChoiceUi answers. The replaced accordion
    // collapsed its content on every call and hid the retry after a failed import;
    // the details now persist behind the import toggle.
    private fun configureMigrationUi() {
        val ui = decideMigrationChoiceUi(
            legacyInstalledOnce = preferences().getBoolean(PREF_LEGACY_INSTALLED_ONCE, false),
            nativeDatabaseExists = nativeDatabaseExists(),
            migrationDecisionRecorded = migrationDecisionRecorded(),
            recoveryInProgress = migrationRecoveryInProgress,
            recoveryFailed = migrationRecoveryFailed,
            importInProgress = migrationInProgress,
            importDetailsRequested = importDetailsRequested(),
        )
        migrationChoiceBlock.visibility = if (ui.blockVisible) View.VISIBLE else View.GONE
        migrationChoiceDetails.visibility = if (ui.detailsVisible) View.VISIBLE else View.GONE
        importFromTermuxBtn.isEnabled = ui.actionsEnabled
        copyMigrationCommandBtn.isEnabled = ui.actionsEnabled
        importMigrationArchiveBtn.isEnabled = ui.actionsEnabled
        startFreshBtn.isEnabled = ui.actionsEnabled
    }

    // Pressing "Import from Termux" again hides the details again — the unit's named
    // choice. The flag persists in preferences so a rotation and a language change
    // find the block in the same state.
    private fun toggleImportDetails() {
        preferences().edit().putBoolean(PREF_MIGRATION_DETAILS_SHOWN, !importDetailsRequested()).apply()
        configureMigrationUi()
    }

    private fun migrationBlocksStart(): Boolean =
        hasLegacyMigrationCandidate() || migrationInProgress || migrationRecoveryInProgress || migrationRecoveryFailed

    private fun copyMigrationCommand() {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("vt-migration-command", MIGRATION_COMMAND))
        setProgress(visible = false) { tr("Migration command copied. Run it in Termux, then choose the archive.", "Команда миграции скопирована. Выполните её в Termux, затем выберите архив.", "迁移命令已复制。请在 Termux 中运行它，然后选择归档。") }
    }

    private fun chooseMigrationArchive() {
        if (!hasLegacyMigrationCandidate() || migrationInProgress) return
        migrationArchivePicker.launch(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "application/gzip"
            putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("application/gzip", "application/octet-stream"))
        })
    }

    private fun importMigrationArchive(uri: Uri) {
        if (!hasLegacyMigrationCandidate() || migrationInProgress) return
        migrationInProgress = true
        configureMigrationUi()
        setServerState(ServerUiState.STOPPED)
        setProgress(visible = true) { tr("Validating and importing migration archive…", "Проверяю и импортирую архив миграции…", "正在校验并导入迁移归档…") }
        migrationJob = mainScope.launch(Dispatchers.IO) {
            var prepared: LegacyMigration.PreparedImport? = null
            var cachedArchive: File? = null
            try {
                if (ServerService.apiReady() && !ServerService.hasOwnedServerProcess()) {
                    throw MigrationException(MIGRATION_PORT_IN_USE)
                }
                val archive = File(cacheDir, "vt-migration-${UUID.randomUUID()}.tar.gz")
                cachedArchive = archive
                contentResolver.openInputStream(uri)?.use { input ->
                    FileOutputStream(archive).use(input::copyTo)
                } ?: throw MigrationException(MIGRATION_COULD_NOT_OPEN_ARCHIVE)
                prepared = migrationManager.prepare(archive)
                if (ServerService.hasOwnedServerProcess()) {
                    ServerService.stop(this@MainActivity)
                    var remainingSeconds = SERVER_STOP_WAIT_SECONDS
                    while (ServerService.hasOwnedServerProcess() && remainingSeconds-- > 0) delay(1_000)
                    if (ServerService.hasOwnedServerProcess()) throw MigrationException(MIGRATION_SERVER_DID_NOT_STOP)
                }
                if (ServerService.apiReady()) throw MigrationException(MIGRATION_PORT_IN_USE)
                migrationManager.activate(
                    prepared = prepared,
                    startServer = { ServerService.start(this@MainActivity) },
                    stopFailedServer = {
                        ServerService.stop(this@MainActivity)
                        var remainingSeconds = SERVER_STOP_WAIT_SECONDS
                        while (ServerService.hasOwnedServerProcess() && remainingSeconds-- > 0) Thread.sleep(1_000)
                    },
                    apiReady = readiness@{
                        repeat(SERVER_READY_WAIT_SECONDS) {
                            if (ServerService.hasOwnedServerProcess() && ServerService.apiReady()) {
                                return@readiness true
                            }
                            Thread.sleep(1_000)
                        }
                        false
                    },
                )
                preferences().edit()
                    .putBoolean(PREF_MIGRATION_COMPLETED, true)
                    .putBoolean(PREF_MIGRATION_DETAILS_SHOWN, false)
                    .apply()
                withContext(Dispatchers.Main) {
                    migrationInProgress = false
                    configureMigrationUi()
                    setProgress(visible = false) { tr("✅ Migration complete. Your native server is ready; Termux data was not changed.", "✅ Миграция завершена. Нативный сервер готов; данные Termux не изменялись.", "✅ 迁移完成。您的原生服务器已就绪；Termux 数据未更改。") }
                    refreshServerStatus(showChecking = false)
                }
            } catch (error: Exception) {
                ServerService.stop(this@MainActivity)
                migrationManager.discard(prepared)
                withContext(Dispatchers.Main) {
                    migrationInProgress = false
                    configureMigrationUi()
                    setProgress(visible = false) { tr("❌ Migration failed: ${failureText(error)}. Existing native data was restored. ${readLogTail(8_000)}", "❌ Миграция не удалась: ${failureText(error)}. Прежние нативные данные восстановлены. ${readLogTail(8_000)}", "❌ 迁移失败：${failureText(error)}。原有原生数据已恢复。${readLogTail(8_000)}") }
                    refreshServerStatus(showChecking = false)
                }
            } finally {
                cachedArchive?.delete()
            }
        }
    }

    private fun startFresh() {
        preferences().edit()
            .putBoolean(PREF_MIGRATION_DISMISSED, true)
            .putBoolean(PREF_MIGRATION_DETAILS_SHOWN, false)
            .apply()
        configureMigrationUi()
        setProgress(visible = false) { tr("Migration skipped. Termux data was not changed; you can start a fresh native server.", "Миграция пропущена. Данные Termux не изменялись; можно запустить новый нативный сервер.", "已跳过迁移。Termux 数据未更改；您可以启动全新的原生服务器。") }
        refreshServerStatus(showChecking = false)
    }

    private fun applySystemInsets() {
        val root = findViewById<ScrollView>(R.id.launch_root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            view.setPadding(0, bars.top, 0, bars.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    private fun applyLaunchTexts() {
        // The logo's description for a screen reader joins the language pass like the
        // thirteen texts beside it: the layout keeps the English resource as what inflation
        // shows first, and this pass replaces it.
        findViewById<ImageView>(R.id.launch_logo).contentDescription =
            tr("Vibe Tavern book and stars", "Книга и звёзды Vibe Tavern", "Vibe Tavern 的书与星星")
        findViewById<TextView>(R.id.launch_intro).text = tr(
            "The launcher manages the embedded local server; Vibe Tavern opens in your browser.",
            "Лаунчер управляет встроенным локальным сервером, а Vibe Tavern открывается в браузере.",
            "启动器管理内置的本地服务器；Vibe Tavern 在您的浏览器中打开。",
        )
        // The explanation and both actions the user sees first — the report's texts,
        // verbatim; no sentence claims Termux files were found or promises a later import.
        findViewById<TextView>(R.id.migration_choice_explanation).text = tr(
            "Vibe Tavern can now run without Termux. Import your data from Termux or start fresh.",
            "Vibe Tavern теперь может работать без Termux. Импортируйте данные из Termux или начните заново.",
            "Vibe Tavern 现在无需 Termux 即可运行。请导入您在 Termux 中的数据，或全新开始。",
        )
        migrationInstructions.text = tr(
            "Previously used the old Termux launcher? Stop its server first. In Termux run termux-setup-storage and grant storage access if Android asks. Then run the command below in the Ubuntu guest, select vt-migration.tar.gz, and import it. The Termux data is not modified.",
            "Пользовались старым лаунчером Termux? Сначала остановите его сервер. В Termux выполните termux-setup-storage и предоставьте доступ к хранилищу, если Android попросит. Затем выполните команду ниже в Ubuntu-госте, выберите vt-migration.tar.gz и импортируйте его. Данные Termux не изменяются.",
            "以前用过旧的 Termux 启动器？请先停止其服务器。在 Termux 中运行 termux-setup-storage，如果 Android 请求存储权限，请授予。然后在 Ubuntu 客体系统中运行下面的命令，选择 vt-migration.tar.gz 并导入。Termux 数据不会被修改。",
        )
        migrationCommand.text = MIGRATION_COMMAND
        copyMigrationCommandBtn.text = tr("Copy archive command", "Скопировать команду архива", "复制归档命令")
        importFromTermuxBtn.text = tr("Import from Termux", "Импортировать из Termux", "从 Termux 导入")
        importMigrationArchiveBtn.text = tr("Choose archive and import", "Выбрать архив и импортировать", "选择归档并导入")
        startFreshBtn.text = tr("Start fresh instead", "Начать заново", "改为全新开始")
        findViewById<TextView>(R.id.management_label).text = tr(
            "Launcher and server management",
            "Управление лаунчером и сервером",
            "启动器与服务器管理",
        )
        openBtn.text = tr("🌐 Open in Browser", "🌐 Открыть в браузере", "🌐 在浏览器中打开")
        findViewById<Button>(R.id.btn_copy_server_log).text = tr("📋 Copy server log", "📋 Скопировать журнал сервера", "📋 复制服务器日志")
        findViewById<Button>(R.id.btn_clear_server_log).text = tr("🧹 Clear server log", "🧹 Очистить журнал сервера", "🧹 清空服务器日志")
        uninstallBtn.text = tr("🗑 Uninstall", "🗑 Удалить", "🗑 卸载")
        // The button names the chosen language in the interface's own language: the label is
        // a text of the interface, the name is the language's own.
        languageBtn.text = tr("🌐 Language: ", "🌐 Язык: ", "🌐 语言：") + launcherLanguageEntry(currentLanguage()).name
        findViewById<Button>(R.id.btn_help).text = tr("❓ Help / Troubleshooting", "❓ Справка / проблемы", "❓ 帮助 / 故障排除")
        // The battery texts' Chinese follows the system's own dialog term for the
        // exemption — one term for one thing (the supervisor's reading of ZH-26); the
        // Russian of these three sentences stays as it is.
        findViewById<TextView>(R.id.help_hint).text = tr(
            "Tip: if the web UI lags after switching apps, disable battery optimization for Vibe Tavern.",
            "Совет: если веб-интерфейс лагает после сворачивания, отключите оптимизацию батареи для Vibe Tavern.",
            "提示：如果切换应用后网页界面卡顿，请允许 Vibe Tavern 忽略电池优化。",
        )
        // The progress line joins the pass: the remembered message re-resolves in the
        // chosen language, and nothing remembered — a fresh activity — leaves the line
        // alone. Only the text repaints; the visibility stays as setProgress left it.
        progressMessage?.let { progressText.text = it() }
        updateLauncherActionUi()
        updateVersionStatus()
    }

    private fun updateVersionStatus() {
        if (!::launcherVersionText.isInitialized) return
        val serverVersion = installedPayloadVersion()?.let { "v$it" }
            ?: tr("extracting on first launch", "извлекается при первом запуске", "首次启动时解压")
        launcherVersionText.text = tr(
            "Launcher v${BuildConfig.VERSION_NAME} • Server payload $serverVersion",
            "Лаунчер v${BuildConfig.VERSION_NAME} • Серверная часть $serverVersion",
            "启动器 v${BuildConfig.VERSION_NAME} • 服务器文件 ${serverVersion}",
        )
    }

    private fun hasRequiredPayload(): Boolean {
        val payload = File(filesDir, PAYLOAD_DIRECTORY)
        return File(payload, "web/index.html").isFile &&
            hasFiles(File(payload, "drizzle")) &&
            hasFiles(File(payload, "tokenizers")) &&
            hasFiles(File(payload, "prompts"))
    }

    private fun hasFiles(directory: File): Boolean =
        directory.isDirectory && directory.walkTopDown().any { it.isFile }

    private fun ensurePayloadExtracted() {
        if (extractingPayload || (!payloadUpdateRequired() && hasRequiredPayload())) return
        payloadExtractionJob?.cancel()
        extractingPayload = true
        pollingJob?.cancel()
        setPayloadExtractionUi()
        payloadExtractionJob = mainScope.launch(Dispatchers.IO) {
            try {
                extractPayloadFromAssets { copied, total ->
                    if (copied == 1 || copied == total || copied % 25 == 0) {
                        runOnUiThread {
                            // Through setProgress so the remembered source tracks the
                            // ticking count — a switch re-resolves it.
                            setProgress(visible = true) {
                                tr(
                                    "Extracting bundled server files… $copied/$total",
                                    "Извлекаю встроенные файлы сервера… $copied/$total",
                                    "正在解压内置的服务器文件… ${copied}/${total}",
                                )
                            }
                        }
                    }
                }
                preferences().edit().putString(PREF_PAYLOAD_VERSION, BuildConfig.VERSION_NAME).apply()
                withContext(Dispatchers.Main) {
                    extractingPayload = false
                    updateVersionStatus()
                    setProgress(visible = false) { tr("✅ Server files are ready.", "✅ Файлы сервера готовы.", "✅ 服务器文件已就绪。") }
                    refreshServerStatus(showChecking = false)
                }
            } catch (error: Exception) {
                withContext(Dispatchers.Main) {
                    extractingPayload = false
                    setProgress(visible = false) {
                        tr(
                            "❌ Could not extract server files: ${failureText(error)}. Try Start again.",
                            "❌ Не удалось извлечь файлы сервера: ${failureText(error)}. Повторите Start.",
                            "❌ 无法解压服务器文件：${failureText(error)}。请再次点击“启动服务器”。",
                        )
                    }
                    setServerState(ServerUiState.STOPPED)
                }
            }
        }
    }

    // The four failures of our own carry their reason in the three languages
    // (LauncherException.kt), and the line that shows them resolves the launcher's
    // language through failureText — the way a migration failure's reason is. Everything
    // else this loop throws (an IOException from the assets) is the system's, and its own
    // message shows, as it always did.
    private fun extractPayloadFromAssets(onProgress: (Int, Int) -> Unit) {
        val files = listAssetFiles(PAYLOAD_DIRECTORY)
        if (files.isEmpty()) throw LauncherException(PAYLOAD_REASON_MISSING)
        val temporary = File(filesDir, "$PAYLOAD_DIRECTORY-copy-${UUID.randomUUID()}")
        val destination = File(filesDir, PAYLOAD_DIRECTORY)
        try {
            if (!temporary.mkdirs()) throw LauncherException(PAYLOAD_REASON_STAGING_DIRECTORY)
            files.forEachIndexed { index, relativePath ->
                val output = File(temporary, relativePath.removePrefix("$PAYLOAD_DIRECTORY/"))
                output.parentFile?.mkdirs()
                assets.open(relativePath).use { input ->
                    FileOutputStream(output).use { outputStream -> input.copyTo(outputStream) }
                }
                onProgress(index + 1, files.size)
            }
            if (!hasRequiredPayload(temporary)) throw LauncherException(PAYLOAD_REASON_INCOMPLETE)
            if (destination.exists()) destination.deleteRecursively()
            if (!temporary.renameTo(destination)) throw LauncherException(PAYLOAD_REASON_NOT_ACTIVATED)
        } catch (error: Exception) {
            temporary.deleteRecursively()
            throw error
        }
    }

    private fun hasRequiredPayload(payload: File): Boolean =
        File(payload, "web/index.html").isFile &&
            hasFiles(File(payload, "drizzle")) &&
            hasFiles(File(payload, "tokenizers")) &&
            hasFiles(File(payload, "prompts"))

    private fun listAssetFiles(path: String): List<String> {
        val children = assets.list(path).orEmpty()
        if (children.isEmpty()) return listOf(path)
        return children.flatMap { child -> listAssetFiles("$path/$child") }
    }

    private fun setPayloadExtractionUi() {
        setServerState(ServerUiState.EXTRACTING)
        openBtn.isEnabled = false
        setProgress(visible = true) { tr("Extracting bundled server files…", "Извлекаю встроенные файлы сервера…", "正在解压内置的服务器文件…") }
    }

    private fun handleServerAction() {
        if (serverActionStops) stopServer() else launchServer()
    }

    private fun launchServer() {
        if (migrationBlocksStart()) {
            setProgress(visible = false) { tr("Import old Termux data or choose Start fresh before starting the native server.", "Импортируйте старые данные Termux или выберите «Начать заново» перед запуском нативного сервера.", "请先导入旧的 Termux 数据或选择“改为全新开始”，再启动原生服务器。") }
            return
        }
        if (extractingPayload) {
            setPayloadExtractionUi()
            return
        }
        if (!hasRequiredPayload()) {
            ensurePayloadExtracted()
            return
        }
        nativeStartRequested = true
        maybeOfferBatteryOptimizationExemption()
        setProgress(visible = true) { tr("🚀 Starting native server…", "🚀 Запускаю нативный сервер…", "🚀 正在启动原生服务器…") }
        setServerState(ServerUiState.WARMING)
        ServerService.start(this)
        startPolling()
    }

    private fun stopServer() {
        pollingJob?.cancel()
        nativeStartRequested = false
        setProgress(visible = true) { tr("⏹ Stopping native server…", "⏹ Останавливаю нативный сервер…", "⏹ 正在停止原生服务器…") }
        ServerService.stop(this)
        mainScope.launch {
            delay(500)
            setProgress(visible = false) { tr("🛑 Server stopped", "🛑 Сервер остановлен", "🛑 服务器已停止") }
            refreshServerStatus(showChecking = false)
        }
    }

    private fun startPolling() {
        pollingJob?.cancel()
        pollingJob = mainScope.launch(Dispatchers.IO) {
            var seconds = 0
            while (isActive) {
                // The screen follows the server while it comes back — the supervisor's
                // reading of the restart plan: the launcher has no page to reload, the
                // browser page reloads by itself. A restart waiting for readiness reads
                // as the warming state, never as the failed one; the bound ends the
                // wait during a restart exactly as during an ordinary warm-up (RS-2F).
                val verdict = decidePollingVerdict(
                    owned = ServerService.hasOwnedServerProcess(),
                    ready = ServerService.apiReady(),
                    seconds = seconds,
                    restartWaiting = ServerService.automaticRestartWaitingForReadiness,
                )
                withContext(Dispatchers.Main) {
                    when (verdict) {
                        PollingVerdict.READY -> setProgress(visible = false) {
                            tr("✅ Server is ready. Tap Open to use Vibe Tavern.", "✅ Сервер готов. Нажмите «Открыть», чтобы перейти в Vibe Tavern.", "✅ 服务器已就绪。点击“在浏览器中打开”即可使用 Vibe Tavern。")
                        }
                        PollingVerdict.FOREIGN -> setProgress(visible = false) {
                            tr("⚠️ An old Termux server is using port 8787.", "⚠️ Старый сервер Termux использует порт 8787.", "⚠️ 旧的 Termux 服务器正在使用端口 8787。")
                        }
                        PollingVerdict.PROCESS_EXITED -> setProgress(visible = false) {
                            tr("❌ Native server exited. Copy the server log or open Help.", "❌ Нативный сервер завершился. Скопируйте журнал сервера или откройте справку.", "❌ 原生服务器已退出。请复制服务器日志或打开帮助。")
                        }
                        // Through setProgress so the remembered source tracks the ticking
                        // text — a switch re-resolves it with the current count.
                        PollingVerdict.WARMING -> setProgress(visible = true) { tr("Warming up… ${seconds}s", "Запуск… ${seconds}с", "正在预热… ${seconds} 秒") }
                        PollingVerdict.TIMED_OUT -> Unit
                    }
                    setServerState(
                        when (verdict) {
                            PollingVerdict.WARMING -> ServerUiState.WARMING
                            PollingVerdict.READY -> ServerUiState.READY
                            PollingVerdict.FOREIGN -> ServerUiState.FOREIGN
                            PollingVerdict.PROCESS_EXITED, PollingVerdict.TIMED_OUT -> ServerUiState.FAILED
                        },
                    )
                }
                if (verdict != PollingVerdict.WARMING) {
                    // The bound's end is the ordinary "did not become ready" failure;
                    // any other end renders its own state's message above.
                    if (verdict == PollingVerdict.TIMED_OUT) break
                    return@launch
                }
                delay(1_000)
                seconds++
            }
            withContext(Dispatchers.Main) {
                setProgress(visible = false) {
                    tr("⚠️ Native server did not become ready. Copy the log or open Help.", "⚠️ Нативный сервер не стал готов. Скопируйте журнал или откройте справку.", "⚠️ 原生服务器未能就绪。请复制日志或打开帮助。")
                }
                setServerState(ServerUiState.FAILED)
            }
        }
    }

    private fun refreshServerStatus(showChecking: Boolean) {
        if (extractingPayload) return
        if (showChecking) {
            statusText.text = tr("🔎 Checking local server…", "🔎 Проверяю локальный сервер…", "🔎 正在检查本地服务器…")
        }
        mainScope.launch(Dispatchers.IO) {
            val owned = ServerService.hasOwnedServerProcess()
            val ready = ServerService.apiReady()
            withContext(Dispatchers.Main) {
                if (extractingPayload) return@withContext
                setServerState(
                    when {
                        ready && owned -> ServerUiState.READY
                        ready -> ServerUiState.FOREIGN
                        owned -> ServerUiState.WARMING
                        // An automatic restart waiting for readiness reads as warming,
                        // never as failed or stopped (the restart-after-restore plan).
                        ServerService.automaticRestartWaitingForReadiness -> ServerUiState.WARMING
                        nativeStartRequested -> ServerUiState.FAILED
                        else -> ServerUiState.STOPPED
                    },
                )
                // The restart plan's supervisor reading: the launcher has no page to
                // reload — the browser page reloads by itself — so while a restart is
                // in flight the screen follows the server by polling until it is ready.
                if (ServerService.automaticRestartWaitingForReadiness) startPolling()
            }
        }
    }

    private fun setServerState(state: ServerUiState) {
        serverActionStops = state == ServerUiState.WARMING || state == ServerUiState.READY
        openBtn.isEnabled = state == ServerUiState.READY || state == ServerUiState.FOREIGN
        launchBtn.text = when (state) {
            ServerUiState.WARMING, ServerUiState.READY -> tr("⏹ Stop Server", "⏹ Остановить сервер", "⏹ 停止服务器")
            ServerUiState.EXTRACTING -> tr("📦 Preparing server…", "📦 Подготавливаю сервер…", "📦 正在准备服务器…")
            ServerUiState.FOREIGN -> tr("⚠️ Port 8787 is in use", "⚠️ Порт 8787 занят", "⚠️ 端口 8787 已被占用")
            ServerUiState.STOPPED, ServerUiState.FAILED -> tr("🚀 Start Server", "🚀 Запустить сервер", "🚀 启动服务器")
        }
        launchBtn.isEnabled = !extractingPayload && !migrationBlocksStart() && state != ServerUiState.FOREIGN
        statusText.text = when (state) {
            ServerUiState.EXTRACTING -> tr("📦 Extracting server payload", "📦 Извлекаю серверную часть", "📦 正在解压服务器文件")
            ServerUiState.STOPPED -> tr("⏹ Server is stopped", "⏹ Сервер остановлен", "⏹ 服务器已停止")
            ServerUiState.WARMING -> tr("⏳ Native server is warming up", "⏳ Нативный сервер запускается", "⏳ 原生服务器正在预热")
            ServerUiState.READY -> tr("✅ Native server is ready\n$serverUrl", "✅ Нативный сервер готов\n$serverUrl", "✅ 原生服务器已就绪\n${serverUrl}")
            ServerUiState.FAILED -> tr("❌ Native server exited or failed. See server log.", "❌ Нативный сервер завершился с ошибкой. Смотрите журнал сервера.", "❌ 原生服务器已退出或发生故障。请查看服务器日志。")
            ServerUiState.FOREIGN -> tr(
                "⚠️ API is ready on port 8787, but it is not this app's server. Stop the old Termux server before starting Vibe Tavern here.",
                "⚠️ API готов на порту 8787, но это не сервер этого приложения. Остановите старый сервер Termux перед запуском Vibe Tavern здесь.",
                "⚠️ 端口 8787 上的 API 已就绪，但它不是本应用的服务器。请先停止旧的 Termux 服务器，再在这里启动 Vibe Tavern。",
            )
        }
    }

    // The message arrives as its source, not as a painted string: the field keeps it, so
    // a language switch re-renders the line in the chosen language (applyLaunchTexts), and
    // the tr(...) calls stay the one place a message picks its words. Null means no
    // message — nothing remembered, the line hidden when blank, as before. The source is
    // the last parameter so every call site passes it as Kotlin's trailing lambda.
    private fun setProgress(visible: Boolean, message: (() -> String)?) {
        progressMessage = message
        progressBar.visibility = if (visible) View.VISIBLE else View.GONE
        progressBar.isIndeterminate = true
        val text = message?.invoke().orEmpty()
        progressText.visibility = if (text.isBlank()) View.GONE else View.VISIBLE
        progressText.text = text
    }

    private fun openBrowserWhenReady() {
        mainScope.launch(Dispatchers.IO) {
            val ready = ServerService.apiReady()
            withContext(Dispatchers.Main) {
                if (!ready) {
                    setProgress(visible = false) {
                        tr("⏳ Server is not API-ready yet. Wait for the ready status before opening the browser.", "⏳ Сервер ещё не готов для API. Дождитесь статуса готовности перед открытием браузера.", "⏳ 服务器的 API 尚未就绪。请等待就绪状态后再打开浏览器。")
                    }
                    refreshServerStatus(showChecking = false)
                    return@withContext
                }
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(serverUrl)))
            }
        }
    }

    private fun copyServerLog() {
        mainScope.launch(Dispatchers.IO) {
            val log = readLogTail(MAX_LOG_CLIPBOARD_BYTES)
            withContext(Dispatchers.Main) {
                val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
                clipboard.setPrimaryClip(ClipData.newPlainText("vt-server-log", log))
                setProgress(visible = false) {
                    tr("Server log copied to clipboard.", "Журнал сервера скопирован в буфер обмена.", "服务器日志已复制到剪贴板。")
                }
            }
        }
    }

    private fun readLogTail(maxBytes: Long): String {
        val log = File(filesDir, "server.log")
        if (!log.isFile) return tr("(No server log yet.)", "(Журнала сервера пока нет.)", "（暂无服务器日志。）")
        return try {
            RandomAccessFile(log, "r").use { file ->
                val length = file.length()
                val count = minOf(length, maxBytes).toInt()
                file.seek(length - count)
                ByteArray(count).also(file::readFully).toString(StandardCharsets.UTF_8)
            }
        } catch (error: Exception) {
            tr("(Could not read server log: ${error.message})", "(Не удалось прочитать журнал сервера: ${error.message})", "（无法读取服务器日志：${error.message}）")
        }
    }

    private fun clearServerLog() {
        val cleared = ServerService.requestLogClear(this)
        setProgress(visible = false) {
            if (cleared) {
                tr("Server log cleared.", "Журнал сервера очищен.", "服务器日志已清空。")
            } else {
                tr("Could not clear the server log.", "Не удалось очистить журнал сервера.", "无法清空服务器日志。")
            }
        }
    }

    private fun maybeRequestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_PERMISSION_REQUEST)
        }
    }

    private fun maybeOfferBatteryOptimizationExemption() {
        if (preferences().getBoolean(PREF_BATTERY_EXEMPTION_PROMPTED, false)) return
        val powerManager = getSystemService(PowerManager::class.java)
        if (powerManager.isIgnoringBatteryOptimizations(packageName)) return
        preferences().edit().putBoolean(PREF_BATTERY_EXEMPTION_PROMPTED, true).apply()
        AlertDialog.Builder(this)
            .setTitle(tr("Keep Vibe Tavern running", "Не закрывайте Vibe Tavern", "让 Vibe Tavern 保持运行"))
            .setMessage(tr(
                "Some phones pause local servers after you switch apps. Allow Vibe Tavern to ignore battery optimization to keep browser requests working. You can also keep Vibe Tavern in your recent-apps list and disable aggressive battery saver modes.",
                "Некоторые телефоны приостанавливают локальные серверы после переключения приложений. Разрешите Vibe Tavern игнорировать оптимизацию батареи, чтобы запросы из браузера продолжали работать. Также оставьте Vibe Tavern в списке недавних приложений и отключите агрессивный режим энергосбережения.",
                "某些手机会在您切换应用后暂停本地服务器。请允许 Vibe Tavern 忽略电池优化，以便浏览器请求继续正常工作。您也可以让 Vibe Tavern 保留在最近任务列表中，并关闭激进的省电模式。",
            ))
            .setPositiveButton(tr("Allow", "Разрешить", "允许")) { _, _ -> requestBatteryOptimizationExemption() }
            .setNegativeButton(tr("Not now", "Не сейчас", "暂不"), null)
            .show()
    }

    private fun requestBatteryOptimizationExemption() {
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:$packageName")
            })
        } catch (error: Exception) {
            AlertDialog.Builder(this)
                .setTitle(tr("Battery settings", "Настройки батареи", "电池设置"))
                .setMessage(tr(
                    "Android could not open the battery-exemption request. Open Vibe Tavern's app settings and set its battery use to unrestricted if your phone provides that option.",
                    "Android не смог открыть запрос на исключение из оптимизации батареи. Откройте настройки Vibe Tavern и выберите неограниченное использование батареи, если телефон предоставляет эту возможность.",
                    "Android 无法打开忽略电池优化的请求窗口。请打开 Vibe Tavern 的应用设置；如果您的手机提供该选项，请将其电池用量设为“不受限制”。",
                ))
                .setPositiveButton(tr("Open app settings", "Открыть настройки приложения", "打开应用设置")) { _, _ -> openAppSettings() }
                .setNegativeButton(tr("Cancel", "Отмена", "取消"), null)
                .show()
        }
    }

    private fun openAppSettings() {
        startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.fromParts("package", packageName, null)
        })
    }

    private fun showLanguageDialog() {
        // Russian and English keep the places they had and Chinese is the third entry (the
        // plan's supervisor reading); a language is named in itself, whatever the interface
        // language is. Every language the rule answers has its entry — LauncherLanguageTest.
        val checked = LAUNCHER_LANGUAGE_ENTRIES.indexOfFirst { it.code == currentLanguage() }
        AlertDialog.Builder(this)
            .setTitle(tr("Language", "Язык", "语言"))
            .setSingleChoiceItems(
                LAUNCHER_LANGUAGE_ENTRIES.map { it.name }.toTypedArray(),
                checked,
            ) { dialog, which ->
                setLanguage(LAUNCHER_LANGUAGE_ENTRIES[which].code)
                applyLaunchTexts()
                refreshServerStatus(showChecking = false)
                dialog.dismiss()
            }
            .setNegativeButton(tr("Cancel", "Отмена", "取消"), null)
            .show()
    }

    private fun showHelpDialog() {
        val help = tr(
            "If Start does not make the server ready:\n• Copy the server log and check the last lines for the error.\n• Stop the old Termux server if it is still using port 8787.\n• Try Start again after the bundled files finish extracting.\n\nIf the web UI lags or freezes after switching apps:\n• Disable battery optimization for Vibe Tavern.\n• Keep Vibe Tavern in your recent-apps list while using it.\n• Disable aggressive vendor battery-saver modes.\n\nOpen in Browser works only after the local API is ready at $serverUrl.",
            "Если Start не делает сервер готовым:\n• Скопируйте журнал сервера и проверьте последние строки с ошибкой.\n• Остановите старый сервер Termux, если он всё ещё использует порт 8787.\n• Повторите Start после завершения извлечения встроенных файлов.\n\nЕсли веб-интерфейс лагает или зависает после переключения приложений:\n• Отключите оптимизацию батареи для Vibe Tavern.\n• Оставьте Vibe Tavern в списке недавних приложений во время работы.\n• Отключите агрессивные режимы энергосбережения производителя.\n\n«Открыть в браузере» работает только после готовности локального API по адресу $serverUrl.",
            "如果点击“启动服务器”后服务器没有就绪：\n• 复制服务器日志，查看最后几行以找出错误。\n• 如果旧的 Termux 服务器仍在使用端口 8787，请将其停止。\n• 等内置文件解压完成后，再次点击“启动服务器”。\n\n如果切换应用后网页界面卡顿或冻结：\n• 允许 Vibe Tavern 忽略电池优化。\n• 使用期间让 Vibe Tavern 保留在最近任务列表中。\n• 关闭厂商激进的省电模式。\n\n只有当本地 API 在 ${serverUrl} 上就绪后，“在浏览器中打开”才能使用。",
        )
        AlertDialog.Builder(this)
            .setTitle(tr("Help / Troubleshooting", "Справка / проблемы", "帮助 / 故障排除"))
            .setMessage(help)
            .setPositiveButton(tr("Open app settings", "Открыть настройки приложения", "打开应用设置")) { _, _ -> openAppSettings() }
            .setNegativeButton(tr("Copy URL", "Скопировать URL", "复制 URL")) { _, _ -> copyServerUrl() }
            .show()
    }

    private fun copyServerUrl() {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("Vibe Tavern URL", serverUrl))
        setProgress(visible = false) { tr("Copied: $serverUrl", "Скопировано: $serverUrl", "已复制：${serverUrl}") }
    }

    private fun confirmUninstall() {
        AlertDialog.Builder(this)
            .setTitle(tr("Uninstall Vibe Tavern", "Удалить Vibe Tavern", "卸载 Vibe Tavern"))
            .setMessage(tr(
                "Uninstalling Vibe Tavern removes this app and its native server files, chats, and settings from this device. It does not change any old Termux installation.",
                "Удаление Vibe Tavern удалит это приложение, его нативные файлы сервера, чаты и настройки с устройства. Старая установка Termux не изменится.",
                "卸载 Vibe Tavern 会从此设备中移除本应用及其原生服务器文件、聊天和设置。这不会更改任何旧的 Termux 安装。",
            ))
            .setPositiveButton(tr("Uninstall Vibe Tavern", "Удалить Vibe Tavern", "卸载 Vibe Tavern")) { _, _ ->
                ServerService.stop(this)
                startActivity(Intent(Intent.ACTION_DELETE, Uri.parse("package:$packageName")))
            }
            .setNegativeButton(tr("Cancel", "Отмена", "取消"), null)
            .show()
    }

    private fun updateLauncherActionUi() {
        if (!::launcherUpdateBtn.isInitialized) return
        launcherUpdateBtn.text = when (launcherUpdateAction) {
            LauncherUpdateAction.CHECK -> tr("Check for launcher update", "Проверить обновление лаунчера", "检查启动器更新")
            LauncherUpdateAction.DOWNLOADING -> tr("Downloading launcher update…", "Загрузка обновления лаунчера…", "正在下载启动器更新…")
            LauncherUpdateAction.INSTALL -> tr("Install downloaded launcher update", "Установить загруженное обновление лаунчера", "安装已下载的启动器更新")
        }
        launcherUpdateBtn.isEnabled = launcherUpdateAction != LauncherUpdateAction.DOWNLOADING
    }

    private fun setLauncherUpdateStatus(message: String) {
        if (!::launcherVersionText.isInitialized) return
        updateVersionStatus()
        launcherVersionText.append("\n$message")
    }

    private fun handleLauncherUpdateAction() {
        when (launcherUpdateAction) {
            LauncherUpdateAction.CHECK -> checkForLauncherUpdate(manual = true)
            LauncherUpdateAction.DOWNLOADING -> Unit
            LauncherUpdateAction.INSTALL -> beginDownloadedApkInstall()
        }
    }

    private fun checkForLauncherUpdate(manual: Boolean) {
        updateCheckJob?.cancel()
        if (manual) {
            launcherUpdateBtn.isEnabled = false
            setLauncherUpdateStatus(tr("Checking GitHub Releases…", "Проверяю GitHub Releases…", "正在检查 GitHub Releases…"))
        }
        updateCheckJob = mainScope.launch {
            when (val decision = releaseClient.checkForUpdate(BuildConfig.VERSION_NAME)) {
                is ReleaseUpdateDecision.UpdateAvailable -> {
                    setLauncherUpdateStatus(tr(
                        "Launcher v${decision.release.version} is available.",
                        "Доступен лаунчер v${decision.release.version}.",
                        "启动器 v${decision.release.version} 已可用。",
                    ))
                    if (activityStarted) showLauncherUpdateConsent(decision.release) else pendingUpdateRelease = decision.release
                }
                is ReleaseUpdateDecision.UpToDate -> if (manual) setLauncherUpdateStatus(tr("Launcher is up to date.", "Лаунчер уже обновлён.", "启动器已是最新。"))
                is ReleaseUpdateDecision.Unavailable -> if (manual) setLauncherUpdateStatus(tr("No compatible Android launcher release was found.", "Совместимый Android-релиз лаунчера не найден.", "未找到兼容的 Android 启动器版本。"))
                is ReleaseUpdateDecision.Error -> if (manual) {
                    // The decision's reason reads in the launcher's language here, where the
                    // line is built (ReleaseUpdate.kt): a system message inside it stands
                    // verbatim in every language, a fallback of ours is translated.
                    val detail = decision.reason.get(currentLanguage())
                    setLauncherUpdateStatus(tr("Update check failed: $detail", "Не удалось проверить обновление: $detail", "检查更新失败：$detail"))
                }
            }
            updateLauncherActionUi()
        }
    }

    private fun showLauncherUpdateConsent(release: PublishedRelease) {
        if (isFinishing || isDestroyed) return
        val padding = (20 * resources.displayMetrics.density).toInt()
        val notes = TextView(this).apply {
            text = tr(
                "Launcher v${release.version}\n\n${release.notes.ifBlank { "No release notes." }}\n\nThe APK will download only if you confirm. Android will then ask you to approve installation.",
                "Лаунчер v${release.version}\n\n${release.notes.ifBlank { "Без примечаний к релизу." }}\n\nAPK загрузится только после подтверждения. Затем Android отдельно попросит разрешить установку.",
                "启动器 v${release.version}\n\n${release.notes.ifBlank { "暂无版本说明。" }}\n\n只有在您确认后才会下载 APK。随后 Android 会请求您批准安装。",
            )
            setPadding(padding, padding / 2, padding, padding / 2)
            textSize = 15f
        }
        AlertDialog.Builder(this)
            .setTitle(tr("Launcher update available", "Доступно обновление лаунчера", "启动器有可用更新"))
            .setView(ScrollView(this).apply { addView(notes) })
            .setPositiveButton(tr("Download APK", "Скачать APK", "下载 APK")) { _, _ -> startLauncherDownload(release) }
            .setNegativeButton(tr("Later", "Позже", "稍后"), null)
            .show()
    }

    private fun startLauncherDownload(release: PublishedRelease) {
        try {
            apkUpdateManager.enqueue(release)
            launcherUpdateAction = LauncherUpdateAction.DOWNLOADING
            updateLauncherActionUi()
            setLauncherUpdateStatus(tr("Downloading launcher v${release.version}…", "Загружаю лаунчер v${release.version}…", "正在下载启动器 v${release.version}…"))
            observeLauncherDownload(installWhenReady = true)
        } catch (error: Exception) {
            launcherUpdateAction = LauncherUpdateAction.CHECK
            updateLauncherActionUi()
            // The download start's own failures carry their reason in the three languages
            // (ApkUpdateManager.kt); the download manager's and the file system's read as
            // they did.
            setLauncherUpdateStatus(tr("Could not start download: ${failureText(error)}", "Не удалось начать загрузку: ${failureText(error)}", "无法开始下载：${failureText(error)}"))
        }
    }

    private fun observeLauncherDownload(installWhenReady: Boolean) {
        downloadPollingJob?.cancel()
        downloadPollingJob = mainScope.launch {
            while (isActive) {
                when (val state = apkUpdateManager.reconcile()) {
                    ApkDownloadState.Idle -> {
                        launcherUpdateAction = LauncherUpdateAction.CHECK
                        updateLauncherActionUi()
                        return@launch
                    }
                    is ApkDownloadState.Downloading -> {
                        launcherUpdateAction = LauncherUpdateAction.DOWNLOADING
                        updateLauncherActionUi()
                        val progress = state.progressPercent?.let { "$it%" } ?: tr("in progress", "в процессе", "进行中")
                        setLauncherUpdateStatus(tr("Downloading launcher update: $progress", "Загрузка обновления лаунчера: $progress", "正在下载启动器更新：${progress}"))
                        delay(750)
                    }
                    is ApkDownloadState.Ready -> {
                        launcherUpdateAction = LauncherUpdateAction.INSTALL
                        updateLauncherActionUi()
                        setLauncherUpdateStatus(tr(
                            "Launcher v${state.expectedVersionName} downloaded; ready for Android's installer.",
                            "Лаунчер v${state.expectedVersionName} загружен; можно открыть установщик Android.",
                            "启动器 v${state.expectedVersionName} 已下载，可以交给 Android 安装器。",
                        ))
                        if (installWhenReady) beginDownloadedApkInstall()
                        return@launch
                    }
                    is ApkDownloadState.Failed -> {
                        launcherUpdateAction = LauncherUpdateAction.CHECK
                        updateLauncherActionUi()
                        // The reason is a LauncherText (ApkUpdateManager.kt), resolved here
                        // where the line that shows it is built — as the migration failure's
                        // reason is.
                        val reason = state.reason.get(currentLanguage())
                        setLauncherUpdateStatus(tr("Download failed: $reason", "Ошибка загрузки: $reason", "下载失败：$reason"))
                        return@launch
                    }
                }
            }
        }
    }

    private fun beginDownloadedApkInstall() {
        if (installerHandoffInProgress) return
        installerHandoffInProgress = true
        mainScope.launch {
            when (val handoff = apkUpdateManager.prepareInstall()) {
                is ApkInstallHandoff.LaunchInstaller -> {
                    setLauncherUpdateStatus(tr("Confirm the launcher update in Android's installer.", "Подтвердите обновление лаунчера в установщике Android.", "请在 Android 安装器中确认启动器更新。"))
                    startActivity(handoff.intent)
                }
                is ApkInstallHandoff.PermissionRequired -> {
                    installerHandoffInProgress = false
                    setLauncherUpdateStatus(tr("Allow installs from Vibe Tavern, then return here.", "Разрешите установку из Vibe Tavern, затем вернитесь сюда.", "请允许从 Vibe Tavern 安装应用，然后返回此处。"))
                    startActivity(handoff.settingsIntent)
                }
                is ApkInstallHandoff.Rejected -> {
                    installerHandoffInProgress = false
                    launcherUpdateAction = LauncherUpdateAction.CHECK
                    updateLauncherActionUi()
                    // The rejection reason is a LauncherText (ApkUpdateManager.kt), resolved
                    // here where the line that shows it is built — as the download failure's
                    // reason is.
                    val reason = handoff.reason.text.get(currentLanguage())
                    setLauncherUpdateStatus(tr("Downloaded APK rejected: $reason", "Загруженный APK отклонён: $reason", "已下载的 APK 被拒绝：$reason"))
                }
                ApkInstallHandoff.MissingDownload -> {
                    installerHandoffInProgress = false
                    launcherUpdateAction = LauncherUpdateAction.CHECK
                    updateLauncherActionUi()
                    setLauncherUpdateStatus(tr("Downloaded launcher APK is no longer available.", "Загруженный APK лаунчера больше недоступен.", "已下载的启动器 APK 已不可用。"))
                }
            }
        }
    }

    private enum class ServerUiState {
        EXTRACTING,
        STOPPED,
        WARMING,
        READY,
        FAILED,
        FOREIGN,
    }

    private enum class LauncherUpdateAction {
        CHECK,
        DOWNLOADING,
        INSTALL,
    }

    // PREFS and PREF_LANGUAGE live in LauncherLanguage.kt, where the service reads them too.
    private companion object {
        const val PREF_PAYLOAD_VERSION = "installed_payload_version"
        const val PREF_LEGACY_INSTALLED_ONCE = "installed_once"
        const val PREF_MIGRATION_COMPLETED = "legacy_migration_completed"
        const val PREF_MIGRATION_DISMISSED = "legacy_migration_dismissed"
        const val PREF_MIGRATION_DETAILS_SHOWN = "legacy_migration_details_shown"
        const val PREF_BATTERY_EXEMPTION_PROMPTED = "battery_exemption_prompted"
        const val PAYLOAD_DIRECTORY = "payload"
        const val MAX_LOG_CLIPBOARD_BYTES = 400_000L
        const val NOTIFICATION_PERMISSION_REQUEST = 1
        const val SERVER_STOP_WAIT_SECONDS = 10
        const val SERVER_READY_WAIT_SECONDS = 120
        const val MIGRATION_COMMAND = "proot-distro login ubuntu -- bash -lc 'set -eu; test -f \"\$HOME/.local/share/vibe-tavern/vibe-tavern.db\"; tar -czf /sdcard/Download/vt-migration.tar.gz -C \"\$HOME/.local/share\" vibe-tavern'"
        private var automaticUpdateCheckStarted = false
    }
}
