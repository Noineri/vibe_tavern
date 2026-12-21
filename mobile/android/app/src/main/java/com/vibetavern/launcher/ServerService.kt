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
import kotlin.concurrent.thread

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
         * True from the moment the service decided on an automatic restart until the
         * readiness loop sees the server ready or the service ends. MainActivity reads
         * it to keep the screen in the warming state while the server comes back.
         */
        @Volatile
        var automaticRestartWaitingForReadiness: Boolean = false
            private set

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

        startForeground(NOTIFICATION_ID, buildNotification("starting…"))
        startForegroundFlow()
        return START_NOT_STICKY
    }

    private fun startForegroundFlow() {
        synchronized(lifecycleLock) {
            if (runnerThread?.isAlive == true) return
            stopRequested = false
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
                updateNotification("warming up… ${elapsedSeconds}s")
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
                automaticRestartWaitingForReadiness = false
            }
            if (!stopRequested) {
                updateNotification(if (ready) "running at $BASE_URL" else "not ready — see server.log")
            }

            // This is deliberately the same thread that called ProcessBuilder.start(). Bun's
            // --no-orphans uses PDEATHSIG, so returning from the forking thread would kill the child.
            var restarting = false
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
                    updateNotification("server stopped (code $exitCode)")
                }
                when (val decision = decideServerRestart(exitCode, stopRequested, automaticRestartWaitingForReadiness)) {
                    RestartDecision.Restart -> {
                        automaticRestartWaitingForReadiness = true
                        launchedServer.logWriter.writeLine(
                            "server asked to restart (exit code $exitCode); starting it again on the same thread",
                        )
                        restarting = true
                    }
                    is RestartDecision.StopWithReason -> {
                        launchedServer.logWriter.writeLine(
                            "server asked to restart again before it was ready (exit code $exitCode); not starting it again",
                        )
                        updateNotification(decision.notificationText)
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
            if (!restarting) break
            appendPreviousLaunchLog = true
        }
    }

    private fun finishForegroundService() {
        synchronized(lifecycleLock) {
            stopRequested = true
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

    private fun buildNotification(text: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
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
            .addAction(0, "Stop", stopIntent)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build()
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
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Vibe Tavern Server",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Shown while your server is running"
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
