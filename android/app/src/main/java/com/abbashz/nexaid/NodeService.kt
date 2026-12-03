package com.abbashz.nexaid

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.Process

/**
 * Hosts the embedded Node.js engine in its own `:node` process.
 *
 * This is a *foreground* service on purpose. A plain bound service lives in a cached process,
 * and Android reclaims cached processes within seconds of the user switching away - which is
 * precisely what happens while typing the WhatsApp link code in the WhatsApp app. The engine
 * would die mid-pairing, the UI would fall back to "Cannot reach the local NexaID engine", and
 * every messenger session would be dropped. Running in the foreground keeps the process alive
 * for as long as the app is in use.
 */
class NodeService : Service() {
    private val localBinder = Binder()

    override fun onCreate() {
        super.onCreate()
        startAsForeground(getString(R.string.engine_notification_text))
        // Start the engine here rather than in onBind: START_STICKY can recreate this service
        // with no client bound at all, and the engine still has to come back.
        startEngine()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // startForegroundService() requires a foreground promotion within a few seconds even if
        // the process was already alive, so promote again on every start command.
        startAsForeground(intent?.getStringExtra(EXTRA_STATUS) ?: getString(R.string.engine_notification_text))
        startEngine()
        // START_STICKY: if Android does reclaim the process, it recreates the service and the
        // engine comes back without the user reopening the app.
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder {
        startEngine()
        return localBinder
    }

    private fun startEngine() {
        NodeRuntime.ensureStarted(this) { reason, restartable ->
            val logFile = java.io.File(filesDir, NodeRuntime.BOOT_LOG_FILE)
            try {
                logFile.appendText("[FATAL] $reason\n")
            } catch (_: Exception) {
                // Ignore log write failures
            }
            if (restartable) {
                // node::Start cannot run twice in one process. End this :node process so the
                // next bind from MainActivity gets a fresh process and a fresh Node runtime.
                Process.killProcess(Process.myPid())
            }
        }
    }

    /**
     * The engine stays alive while the app is in the background (that is what makes switching to
     * WhatsApp to type the link code work), but it must not outlive the app: once the user
     * dismisses NexaID from recents, the process is released.
     */
    override fun onTaskRemoved(rootIntent: Intent?) {
        stopSelf()
        super.onTaskRemoved(rootIntent)
    }

    private fun startAsForeground(text: String) {
        createChannel()
        val notification = buildNotification(text)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (_: Exception) {
            // A rejected promotion must not stop the engine from starting; the app still works
            // while it stays in the foreground.
        }
    }

    private fun buildNotification(text: String): Notification {
        val openApp = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
        }

        return builder
            .setContentTitle(getString(R.string.engine_notification_title))
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_engine)
            .setContentIntent(openApp)
            .setOngoing(true)
            .setShowWhen(false)
            .setPriority(Notification.PRIORITY_LOW)
            .build()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return

        val channel = NotificationChannel(
            CHANNEL_ID,
            getString(R.string.engine_channel_name),
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = getString(R.string.engine_channel_description)
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    companion object {
        const val EXTRA_STATUS = "status"
        private const val CHANNEL_ID = "nexaid_engine"
        private const val NOTIFICATION_ID = 1001
    }
}
