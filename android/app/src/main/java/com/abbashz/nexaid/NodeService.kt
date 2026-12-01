package com.abbashz.nexaid

import android.app.Service
import android.content.Intent
import android.os.Binder
import android.os.IBinder

class NodeService : Service() {
    private val localBinder = Binder()

    override fun onBind(intent: Intent?): IBinder {
        NodeRuntime.ensureStarted(this) { err ->
            val logFile = java.io.File(filesDir, "node-boot.log")
            try {
                logFile.appendText("[FATAL] $err\n")
            } catch (_: Exception) {
                // Ignore log write failures
            }
        }
        return localBinder
    }
}
