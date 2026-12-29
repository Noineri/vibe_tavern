package com.vibetavern.launcher

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import kotlin.concurrent.thread

/**
 * The service's user-visible texts (ZH-27 of the Simplified Chinese locale plan). Each is a
 * [LauncherText], and the service resolves the launcher's language where a text is built —
 * the service runs while the activity is closed, so it reads the saved choice itself
 * ([ServerService.currentLanguage]), and a language chosen later reaches the next
 * notification. The notification's title "Vibe Tavern", `BASE_URL`, `server.log` and every
 * file name stay as they are; `LauncherServiceTextsTest` sweeps this file's source, so a
 * text added later cannot be passed here as a bare literal.
 */

/** The foreground notification's text while the native server is starting. */
internal val SERVICE_NOTIFICATION_STARTING = LauncherText(
    en = "starting…",
    ru = "запускается…",
    zh = "启动中…",
)

/** The readiness wait's per-second text; [seconds] counts from the wait's start. */
internal fun serviceNotificationWarmingUp(seconds: Int): LauncherText = LauncherText(
    en = "warming up… ${seconds}s",
    ru = "запуск… ${seconds}с",
    zh = "正在预热… ${seconds} 秒",
)

/** The text once the mounted API has answered. */
internal val SERVICE_NOTIFICATION_RUNNING = LauncherText(
    en = "running at ${ServerService.BASE_URL}",
    ru = "работает по адресу ${ServerService.BASE_URL}",
    zh = "正在 ${ServerService.BASE_URL} 上运行",
)

/** The text when the readiness wait ran out without an answer. */
internal val SERVICE_NOTIFICATION_NOT_READY = LauncherText(
    en = "not ready — see server.log",
    ru = "не готов — см. server.log",
    zh = "未就绪——请查看 server.log",
)

/** The text after the server process has exited on its own. */
internal fun serviceNotificationStopped(code: Int): LauncherText = LauncherText(
    en = "server stopped (code $code)",
    ru = "сервер остановлен (код $code)",
    zh = "服务器已停止（代码 $code）",
)

/** The notification action that stops the server. */
internal val SERVICE_NOTIFICATION_STOP_ACTION = LauncherText(
    en = "Stop",
    ru = "Остановить",
    zh = "停止",
)

/**
 * The notification channel's name and description. The channel is created again with its id
 * at every start, which updates the existing channel's name and description in the launcher's
 * language of that start.
 */
internal val SERVICE_CHANNEL_NAME = LauncherText(
    en = "Vibe Tavern Server",
    ru = "Сервер Vibe Tavern",
    zh = "Vibe Tavern 服务器",
)

internal val SERVICE_CHANNEL_DESCRIPTION = LauncherText(
    en = "Shown while your server is running",
    ru = "Показывается, пока работает ваш сервер",
    zh = "服务器运行期间显示",
)

internal fun clearInactiveServerLog(logFile: File) {
    FileOutputStream(logFile, false).use { }
}

/** Foreground owner for the native Vibe Tavern server child process. */
class ServerService : Service() {

    companion object {
        const val PORT = 8787
        const val BASE_URL = "http://127.0.0.1:$PORT"
        const val CHANNEL_ID = "vibe_tavern_server"
        const val NOTIFICATION_ID = 1

        /**
         * The stop-with-reason news posts under its own id, after the foreground
         * state has ended: posted under the foreground notification's id it would
         * be removed by the teardown's stopForeground(REMOVE) the moment it
         * appears (RS-2F).
         */
        const val STOP_REASON_NOTIFICATION_ID = 2
        const val ACTION_STOP = "com.vibetavern.launcher.STOP_SERVER"

        /**
         * The one exit code a staged restore leaves the server with — its restart request.
         * Source of the number: RESTART_REQUESTED_EXIT_CODE in
         * services/api/src/domain/update/update-orchestrator.ts, declared there once; the
         * service restarts on this code and on no other. MobilePackagingTest reads that
         * source file and keeps the two constants equal.
         */
        const val RESTART_REQUESTED_EXIT_CODE = 75

        private const val TAG = "ServerService"
        private const val READINESS_CONNECT_TIMEOUT_MS = 1_000
        private const val READINESS_READ_TIMEOUT_MS = 1_000
        private const val READINESS_TIMEOUT_SECONDS = 120
        private const val SERVER_LOG_FILE = "server.log"

        /** The process started by this service, never a process discovered by port probing. */
        @Volatile
        var serverProcess: Process? = null
            private set

        /**
         * The transitions of the restart-wait flag live in [AutomaticRestartWait]
         * (RS-2F): before them, a stop pressed while a restart waited — or a stop
         * with a reason — left the flag true forever, and the launcher showed its
         * warming state until it was restarted itself.
         */
        private val automaticRestartWait = AutomaticRestartWait()

        /**
         * True from the moment the service decided on an automatic restart until the
         * server is ready, a stop is requested or the service ends. MainActivity reads
         * it to keep the screen in the warming state while the server comes back.
         */
        val automaticRestartWaitingForReadiness: Boolean
            get() = automaticRestartWait.waiting

        private val logWriterLock = Any()

        @Volatile
        private var activeLogWriter: ServerLogWriter? = null

        fun start(context: Context) {
            val intent = Intent(context, ServerService::class.java)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, ServerService::class.java))
        }

        fun hasOwnedServerProcess(): Boolean = serverProcess?.isAlive == true

        /** True only after the mounted API, rather than the bind-first web placeholder, answers. */
        fun apiReady(): Boolean {
            var connection: HttpURLConnection? = null
            return try {
                connection = URL("$BASE_URL/api/runtime/version").openConnection() as HttpURLConnection
                connection.connectTimeout = READINESS_CONNECT_TIMEOUT_MS
                connection.readTimeout = READINESS_READ_TIMEOUT_MS
                connection.useCaches = false
                connection.responseCode in 200..299
            } catch (e: IOException) {
                false
            } finally {
                connection?.disconnect()
            }
        }

        /** Clears either the active writer or the persisted log from the most recent launch. */
        fun requestLogClear(context: Context): Boolean = synchronized(logWriterLock) {
            activeLogWriter?.clear() ?: try {
                clearInactiveServerLog(File(context.filesDir, SERVER_LOG_FILE))
                true
            } catch (e: IOException) {
                Log.w(TAG, "Could not clear inactive server log", e)
                false
            }
        }

        private fun replaceActiveLogWriter(writer: ServerLogWriter) {
            synchronized(logWriterLock) {
                activeLogWriter?.close()
                activeLogWriter = writer
            }
        }

        private fun releaseActiveLogWriter(writer: ServerLogWriter) {
            synchronized(logWriterLock) {
                if (activeLogWriter === writer) activeLogWriter = null
            }
        }
    }

    private val lifecycleLock = Any()
    private var runnerThread: Thread? = null

    @Volatile
    private var stopRequested = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopOwnedServer()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        startForeground(NOTIFICATION_ID, buildNotification(SERVICE_NOTIFICATION_STARTING.get(currentLanguage())))
        // A reason notification from a past stop is news of that stop; next to the
        // fresh start it would contradict the screen (RS-2F).
        dismissStopReasonNotification()
        startForegroundFlow()
        return START_NOT_STICKY
    }

    private fun startForegroundFlow() {
        synchronized(lifecycleLock) {
            if (runnerThread?.isAlive == true) return
            stopRequested = false
            // A new flow begins with no restart waiting: the previous flow's wait
            // ended with that flow (RS-2F).
            automaticRestartWait.markNewFlowStarted()
            runnerThread = thread(name = "vt-native-server-owner") {
                runServer()
            }
        }
    }

    private fun runServer() {
        if (stopRequested) {
            finishForegroundService()
            return
        }

        // An automatic restart relaunches on this same thread and appends to the
        // previous launch's log, so the exit code and the restart decision above it
        // stay in server.log as the owner's evidence on the phone.
        var appendPreviousLaunchLog = false
        while (true) {
            val launchedServer = try {
                launchServer(appendPreviousLaunchLog)
            } catch (e: Exception) {
                Log.e(TAG, "Failed to launch native server", e)
                finishForegroundService()
                return
            }
            val process = launchedServer.process

            if (stopRequested) {
                process.destroy()
            }

            var ready = false
            for (elapsedSeconds in 0..READINESS_TIMEOUT_SECONDS) {
                if (!process.isAlive) break
                if (apiReady()) {
                    ready = true
                    break
                }
                updateNotification(serviceNotificationWarmingUp(elapsedSeconds).get(currentLanguage()))
                try {
                    Thread.sleep(1_000)
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                    Log.i(TAG, "Server readiness wait interrupted")
                    break
                }
            }
            // The automatic-restart count resets here: the server reported ready, so a
            // later restart request is a fresh one.
            if (ready) {
                automaticRestartWait.markReady()
            }
            if (!stopRequested) {
                updateNotification(
                    (if (ready) SERVICE_NOTIFICATION_RUNNING else SERVICE_NOTIFICATION_NOT_READY).get(currentLanguage()),
                )
            }

            // This is deliberately the same thread that called ProcessBuilder.start(). Bun's
            // --no-orphans uses PDEATHSIG, so returning from the forking thread would kill the child.
            var restarting = false
            var stopReasonText: String? = null
            try {
                val exitCode = process.waitFor()
                try {
                    launchedServer.logPump.join()
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                    Log.i(TAG, "Server log pump join interrupted", e)
                }
                launchedServer.logWriter.writeLine("server exited with code $exitCode")
                if (!stopRequested) {
                    updateNotification(serviceNotificationStopped(exitCode).get(currentLanguage()))
                }
                when (val decision = decideServerRestart(exitCode, stopRequested, automaticRestartWait.waiting)) {
                    RestartDecision.Restart -> {
                        // The set re-reads stopRequested under the lifecycle lock — the
                        // same lock the stop's clear takes — so a stop that landed
                        // between the decision and here is not overridden (RS-2F).
                        synchronized(lifecycleLock) {
                            automaticRestartWait.markRestartRequested(stopRequested = stopRequested)
                        }
                        launchedServer.logWriter.writeLine(
                            "server asked to restart (exit code $exitCode); starting it again on the same thread",
                        )
                        restarting = true
                    }
                    is RestartDecision.StopWithReason -> {
                        launchedServer.logWriter.writeLine(
                            "server asked to restart again before it was ready (exit code $exitCode); not starting it again",
                        )
                        // The reason is held, not posted: posted here it rides the
                        // foreground notification's id, and finishForegroundService()
                        // below removes it the moment it appears (RS-2F). It goes out
                        // after the foreground state has ended, under its own id. The
                        // decision stays pure and carries no text (RestartDecision.kt);
                        // the text is built here, in the launcher's language.
                        stopReasonText = restartTwiceNotificationText(currentLanguage())
                    }
                    RestartDecision.Nothing -> Unit
                }
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                Log.i(TAG, "Server owner wait interrupted", e)
            } finally {
                if (serverProcess === process) {
                    serverProcess = null
                }
                launchedServer.logWriter.close()
                releaseActiveLogWriter(launchedServer.logWriter)
                // The restart relaunch skips the finish: this same runner thread continues
                // the loop above and starts the server again.
                if (!restarting) finishForegroundService()
            }
            if (!restarting) {
                // Posted only now — after finishForegroundService() has ended the
                // foreground state above: under its own id the reason survives the
                // teardown and stays until the server is started again (RS-2F).
                stopReasonText?.let { postStopReasonNotification(it) }
                break
            }
            appendPreviousLaunchLog = true
        }
    }

    private fun finishForegroundService() {
        synchronized(lifecycleLock) {
            stopRequested = true
            // The service ends here — the wait cannot outlive it (RS-2F).
            automaticRestartWait.markServiceEnded()
            if (runnerThread === Thread.currentThread()) runnerThread = null
        }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    private fun launchServer(appendToPreviousLaunch: Boolean): LaunchedServer {
        val binary = File(applicationInfo.nativeLibraryDir, "libvibetavern.so")
        check(binary.exists()) { "libvibetavern.so missing in ${applicationInfo.nativeLibraryDir}" }

        val logWriter = ServerLogWriter(File(filesDir, SERVER_LOG_FILE), appendToPreviousLaunch)
        replaceActiveLogWriter(logWriter)

        val payloadDir = File(filesDir, "payload")
        val processBuilder = ProcessBuilder(binary.absolutePath).apply {
            directory(filesDir)
            redirectErrorStream(true)
        }
        val environment = processBuilder.environment()
        environment["VIBE_TAVERN_HOST"] = "127.0.0.1"
        environment["VIBE_TAVERN_PORT"] = PORT.toString()
        environment["VIBE_TAVERN_DATA_DIR"] = File(filesDir, "data").absolutePath
        environment["VIBE_TAVERN_WEB_DIR"] = File(payloadDir, "web").absolutePath
        environment["VIBE_TAVERN_MIGRATIONS_DIR"] = File(payloadDir, "drizzle").absolutePath
        environment["VIBE_TAVERN_TOKENIZER_DIR"] = File(payloadDir, "tokenizers").absolutePath
        environment["VIBE_TAVERN_AI_ASSISTANT_PROMPTS_DIR"] = File(payloadDir, "prompts").absolutePath
        environment["VIBE_TAVERN_ROOT_DIR"] = payloadDir.absolutePath
        environment["VIBE_TAVERN_OPEN_BROWSER"] = "0"
        environment["BUN_OPTIONS"] = "--no-orphans"
        environment["HOME"] = filesDir.absolutePath
        environment["TMPDIR"] = cacheDir.absolutePath
        // Android's seccomp filter kills the server on syscalls Bun uses: close_range at
        // startup on Android 10-12 (issue #47) and openat2 in Bun.serve {dir} routes on
        // every version. The shim turns those traps into ENOSYS. Removal trigger: AD-026.
        val seccompShim = File(applicationInfo.nativeLibraryDir, "libseccompshim.so")
        if (seccompShim.exists()) {
            environment["LD_PRELOAD"] = seccompShim.absolutePath
        } else {
            logWriter.writeLine("warning: libseccompshim.so missing; starting without the seccomp shim")
        }

        // Do not move this start() into a helper thread: runServer() remains parked on waitFor().
        val process = try {
            processBuilder.start()
        } catch (e: IOException) {
            logWriter.writeLine("failed to start server: ${e.message}")
            logWriter.close()
            releaseActiveLogWriter(logWriter)
            throw e
        }
        serverProcess = process
        return LaunchedServer(process, logWriter, startLogPump(process, logWriter))
    }

    private fun startLogPump(process: Process, logWriter: ServerLogWriter): Thread {
        return thread(name = "vt-native-server-log") {
            try {
                process.inputStream.bufferedReader().useLines { lines ->
                    lines.forEach(logWriter::writeLine)
                }
            } catch (e: IOException) {
                Log.w(TAG, "Server log pump failed", e)
                logWriter.writeLine("log pump failed: ${e.message}")
            }
        }
    }

    private data class LaunchedServer(
        val process: Process,
        val logWriter: ServerLogWriter,
        val logPump: Thread,
    )

    private fun stopOwnedServer() {
        val process = synchronized(lifecycleLock) {
            stopRequested = true
            // The stop clears the wait the moment it is requested — long before the
            // runner thread ends. The activity looks again 500 ms after a stop; with
            // the flag still true it would answer the warming state and start a
            // polling that later reports the server as failed after a stop the
            // person pressed herself (RS-2F).
            automaticRestartWait.markStopRequested()
            serverProcess
        }
        if (process != null && process.isAlive) {
            process.destroy()
        }
    }

    override fun onDestroy() {
        stopOwnedServer()
        super.onDestroy()
    }

    /** Opens the launcher on a tap — shared by the foreground and the reason notification. */
    private fun launcherOpenIntent(): PendingIntent = PendingIntent.getActivity(
        this,
        0,
        Intent(this, MainActivity::class.java),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    // The launcher's language is resolved where a text is built: the service runs while the
    // activity is closed, and a language chosen later reaches the next notification (ZH-27).
    // The rule and the preference names live in LauncherLanguage.kt, as MainActivity's tr
    // reads them too; the system tag arrives as Locale writes it ("zh-Hans-CN").
    private fun currentLanguage(): String =
        resolveLauncherLanguage(getSharedPreferences(PREFS, MODE_PRIVATE).getString(PREF_LANGUAGE, null), Locale.getDefault().toLanguageTag())

    private fun buildNotification(text: String): Notification {
        val openIntent = launcherOpenIntent()
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, ServerService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Vibe Tavern")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openIntent)
            .addAction(0, SERVICE_NOTIFICATION_STOP_ACTION.get(currentLanguage()), stopIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
    }

    /**
     * The stop-with-reason news: not ongoing, no Stop action, dismissed by a tap
     * that opens the launcher. It posts under its own id only after the foreground
     * state has ended — under the foreground id the teardown's
     * stopForeground(REMOVE) would erase it the moment it appears (RS-2F).
     */
    private fun buildStopReasonNotification(text: String): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Vibe Tavern")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setOngoing(false)
            .setAutoCancel(true)
            .setContentIntent(launcherOpenIntent())
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()

    private fun postStopReasonNotification(text: String) {
        getSystemService(NotificationManager::class.java).notify(
            STOP_REASON_NOTIFICATION_ID,
            buildStopReasonNotification(text),
        )
    }

    private fun dismissStopReasonNotification() {
        getSystemService(NotificationManager::class.java).cancel(STOP_REASON_NOTIFICATION_ID)
    }

    private fun updateNotification(text: String) {
        synchronized(lifecycleLock) {
            if (!stopRequested) {
                getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification(text))
            }
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            // The channel is created again with its id at every start, which updates the
            // existing channel's name and description in the launcher's language of that
            // start; the id and the importance stay as they are.
            val language = currentLanguage()
            val channel = NotificationChannel(
                CHANNEL_ID,
                SERVICE_CHANNEL_NAME.get(language),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = SERVICE_CHANNEL_DESCRIPTION.get(language)
                setShowBadge(false)
            }
            getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
    }

    private class ServerLogWriter(private val logFile: File, appendToPreviousLaunch: Boolean) {
        private val lock = Any()
        private var stream = FileOutputStream(logFile, appendToPreviousLaunch).also {
            // An automatic restart appends to the previous launch's log: the exit code
            // and the restart decision above it are the owner's evidence on the phone,
            // so the relaunched server must not truncate them away.
            val banner = if (appendToPreviousLaunch) {
                "==== automatic restart at ${System.currentTimeMillis()} ===="
            } else {
                "==== launch at ${System.currentTimeMillis()} ===="
            }
            it.write("\n$banner\n".toByteArray())
            it.flush()
        }

        fun writeLine(line: String) {
            synchronized(lock) {
                try {
                    stream.write((line + "\n").toByteArray())
                    stream.flush()
                } catch (e: IOException) {
                    Log.w(TAG, "Could not write server log", e)
                }
            }
        }

        fun clear(): Boolean = synchronized(lock) {
            try {
                stream.close()
                stream = FileOutputStream(logFile, false)
                true
            } catch (e: IOException) {
                Log.w(TAG, "Could not clear server log", e)
                false
            }
        }

        fun close() {
            synchronized(lock) {
                try {
                    stream.close()
                } catch (e: IOException) {
                    Log.w(TAG, "Could not close server log", e)
                }
            }
        }
    }
}
