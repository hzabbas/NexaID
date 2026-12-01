package com.abbashz.nexaid

import android.app.Service
import android.content.Intent
import android.os.Binder
import android.os.IBinder
import java.io.File

/**
 * Hosts the embedded Node.js runtime in its own `:node` process so a native crash cannot take
 * the UI down with it. `START_STICKY` lets Android respawn the process after a fatal exit.
 */
class NodeService : Service() {
    private val localBinder = Binder()

    override fun onCreate() {
        super.onCreate()
        ensureEngineStarted()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureEngineStarted()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder {
        ensureEngineStarted()
        return localBinder
    }

    private fun ensureEngineStarted() {
        NodeRuntime.ensureStarted(this) { error ->
            try {
                File(filesDir, "node-boot.log").appendText("[FATAL] $error\n")
            } catch (_: Exception) {
                // Ignore log write failures
            }
        }
    }
}
