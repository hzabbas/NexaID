package com.abbashz.nexaid

import android.app.Service
import android.content.Intent
import android.os.Binder
import android.os.IBinder
import android.os.Process

class NodeService : Service() {
    private val localBinder = Binder()

    override fun onBind(intent: Intent?): IBinder {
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
        return localBinder
    }
}
