package com.abbashz.nexaid

import android.content.Context
import android.content.res.AssetManager
import android.os.Build
import java.io.File
import java.io.FileOutputStream
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

object NodeRuntime {
    const val BOOT_LOG_FILE = "node-boot.log"
    const val PREVIOUS_BOOT_LOG_FILE = "node-boot.prev.log"
    const val STATUS_FILE = "node-status.txt"

    private const val EXTRACTED_STAMP_FILE = ".extracted-stamp"

    private val started = AtomicBoolean(false)
    private val libsLoaded = AtomicBoolean(false)

    @Volatile
    var lastError: String? = null
        private set

    private external fun startNodeNative(
        arguments: Array<String>,
        homeDir: String,
        cacheDir: String,
        sessionDir: String,
        webDistDir: String,
        sessionSecret: String,
        logFilePath: String
    ): Int

    private fun ensureLibrariesLoaded(): Boolean {
        if (libsLoaded.get()) return true
        return try {
            try {
                System.loadLibrary("c++_shared")
            } catch (_: UnsatisfiedLinkError) {
                // Ignore if already preloaded by linker namespace
            }
            System.loadLibrary("node")
            System.loadLibrary("nexaid-node-bridge")
            libsLoaded.set(true)
            true
        } catch (err: Throwable) {
            lastError = "Native engine load error: ${err.message ?: err.javaClass.simpleName}"
            false
        }
    }

    /**
     * Starts the embedded Node.js runtime once per process.
     *
     * [onStopped] is invoked with a human readable reason when the runtime could not start or
     * when Node exits (any exit code: the embedded server is never expected to exit on its own).
     * `restartable` is false when retrying in a fresh process cannot help (native libraries
     * missing from the APK). node::Start cannot be re-entered in the same process, so callers
     * should end the :node process when `restartable` is true; [started] is reset either way so
     * the runtime is never left marked as running after it stopped.
     */
    fun ensureStarted(context: Context, onStopped: (reason: String, restartable: Boolean) -> Unit) {
        val appContext = context.applicationContext

        if (!ensureLibrariesLoaded()) {
            val msg = lastError ?: "Failed to load native runtime."
            writeStatus(appContext, msg)
            onStopped(msg, false)
            return
        }

        if (!started.compareAndSet(false, true)) {
            return
        }

        val runtimeThread = Thread(
            null,
            {
                try {
                    val projectDir = File(appContext.filesDir, "nodejs-project")
                    writeStatus(appContext, "Checking engine files...")
                    syncAssetsIfNeeded(appContext, "nodejs-project", projectDir)

                    val sessionDir = File(appContext.filesDir, "nexaid-sessions").apply { mkdirs() }
                    val webDistDir = File(projectDir, "web-dist")
                    val entryScript = File(projectDir, "main.cjs")
                    val logFile = File(appContext.filesDir, BOOT_LOG_FILE)
                    rotateBootLog(appContext, logFile)
                    val secret = getOrCreateSessionSecret(appContext)

                    writeStatus(appContext, "Starting Node.js engine...")
                    val exitCode = startNodeNative(
                        arrayOf("node", entryScript.absolutePath),
                        projectDir.absolutePath,
                        appContext.cacheDir.absolutePath,
                        sessionDir.absolutePath,
                        webDistDir.absolutePath,
                        secret,
                        logFile.absolutePath
                    )
                    val msg = "Node runtime exited with code $exitCode"
                    lastError = msg
                    started.set(false)
                    writeStatus(appContext, msg)
                    onStopped(msg, true)
                } catch (err: Throwable) {
                    val msg = "Runtime start error: ${err.message ?: err.javaClass.simpleName}"
                    lastError = msg
                    started.set(false)
                    writeStatus(appContext, msg)
                    onStopped(msg, true)
                }
            },
            "nexaid-node-runtime",
            4 * 1024 * 1024L
        )

        runtimeThread.isDaemon = true
        runtimeThread.start()
    }

    fun writeStatus(context: Context, status: String) {
        try {
            File(context.filesDir, STATUS_FILE).writeText(status)
        } catch (_: Exception) {
            // Status is best-effort UI feedback only
        }
    }

    fun readStatus(context: Context): String? {
        return try {
            val file = File(context.filesDir, STATUS_FILE)
            if (!file.exists()) null else file.readText().trim().ifBlank { null }
        } catch (_: Exception) {
            null
        }
    }

    fun clearStatus(context: Context) {
        try {
            File(context.filesDir, STATUS_FILE).delete()
        } catch (_: Exception) {
            // Ignore
        }
    }

    /** Keeps the previous run's log (the native bridge truncates node-boot.log on every start). */
    private fun rotateBootLog(context: Context, logFile: File) {
        try {
            if (logFile.exists() && logFile.length() > 0) {
                val previous = File(context.filesDir, PREVIOUS_BOOT_LOG_FILE)
                previous.delete()
                logFile.renameTo(previous)
            }
        } catch (_: Exception) {
            // Losing the previous log is not fatal
        }
    }

    private fun getOrCreateSessionSecret(context: Context): String {
        val prefs = context.getSharedPreferences("nexaid_runtime_prefs", Context.MODE_PRIVATE)
        val existing = prefs.getString("session_secret", null)
        if (!existing.isNullOrBlank() && existing.length >= 32) {
            return existing
        }

        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        val generated = bytes.joinToString("") { "%02x".format(it) }
        prefs.edit().putString("session_secret", generated).apply()
        return generated
    }

    /**
     * Identifies exactly which bundle is extracted in filesDir: the bundle's own version/content
     * hash (version.txt from build-android-bundle.mjs) plus this APK's versionCode and install
     * time, so every APK update or reinstall replaces main.cjs and the connector chunks.
     */
    private fun expectedExtractionStamp(context: Context, packagedVersion: String): String {
        var versionCode = 0L
        var lastUpdateTime = 0L
        try {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            versionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                info.versionCode.toLong()
            }
            lastUpdateTime = info.lastUpdateTime
        } catch (_: Exception) {
            // Fall back to the bundle version alone
        }
        return "bundle=$packagedVersion;versionCode=$versionCode;installed=$lastUpdateTime"
    }

    private fun syncAssetsIfNeeded(context: Context, assetRoot: String, targetRoot: File) {
        val assets = context.assets
        val packagedVersion = (readAssetText(assets, "$assetRoot/version.txt") ?: "unknown").trim()
        val expectedStamp = expectedExtractionStamp(context, packagedVersion)
        val stampFile = File(targetRoot, EXTRACTED_STAMP_FILE)
        val entryFile = File(targetRoot, "main.cjs")
        val tgChunk = File(targetRoot, "connector-telegram.cjs")
        val waChunk = File(targetRoot, "connector-whatsapp.cjs")

        if (entryFile.exists() && tgChunk.exists() && waChunk.exists() && stampFile.exists()) {
            val installedStamp = stampFile.readText().trim()
            if (installedStamp == expectedStamp) {
                return
            }
        }

        writeStatus(context, "Preparing engine files...")

        // Extract into a staging directory and swap it in only once complete, so an
        // interrupted extraction can never look like a valid, up-to-date install.
        val stagingRoot = File(targetRoot.parentFile, "${targetRoot.name}.staging")
        if (stagingRoot.exists()) {
            stagingRoot.deleteRecursively()
        }
        stagingRoot.mkdirs()
        copyAssetFolder(assets, assetRoot, stagingRoot)

        if (!File(stagingRoot, "main.cjs").exists()) {
            throw IllegalStateException("main.cjs is missing from the APK assets ($assetRoot)")
        }
        File(stagingRoot, EXTRACTED_STAMP_FILE).writeText(expectedStamp)

        if (targetRoot.exists()) {
            targetRoot.deleteRecursively()
        }
        if (!stagingRoot.renameTo(targetRoot)) {
            throw IllegalStateException("Could not move extracted engine files into ${targetRoot.absolutePath}")
        }
    }

    private fun readAssetText(assets: AssetManager, path: String): String? {
        return try {
            assets.open(path).bufferedReader().use { it.readText() }
        } catch (_: Exception) {
            null
        }
    }

    private fun copyAssetFolder(assets: AssetManager, assetPath: String, targetDir: File) {
        val children = assets.list(assetPath) ?: return
        if (children.isEmpty()) {
            targetDir.parentFile?.mkdirs()
            assets.open(assetPath).use { input ->
                FileOutputStream(targetDir).use { output ->
                    input.copyTo(output)
                }
            }
            return
        }

        targetDir.mkdirs()
        for (child in children) {
            copyAssetFolder(assets, "$assetPath/$child", File(targetDir, child))
        }
    }
}
