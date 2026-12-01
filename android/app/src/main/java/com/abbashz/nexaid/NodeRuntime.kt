package com.abbashz.nexaid

import android.content.Context
import android.content.res.AssetManager
import java.io.File
import java.io.FileOutputStream
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Boots the embedded Node.js runtime that serves the NexaID UI and API on 127.0.0.1:4000.
 *
 * The native runtime can only be started once per process, so a fatal exit is reported to the
 * caller which lets Android restart the (sticky) service in a fresh process.
 */
object NodeRuntime {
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
                // Ignore if already preloaded by the linker namespace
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

    fun ensureStarted(context: Context, onFatalError: (String) -> Unit) {
        if (!ensureLibrariesLoaded()) {
            onFatalError(lastError ?: "Failed to load the native runtime.")
            return
        }

        if (!started.compareAndSet(false, true)) {
            return
        }

        val appContext = context.applicationContext
        val runtimeThread = Thread(
            null,
            {
                try {
                    val projectDir = File(appContext.filesDir, "nodejs-project")
                    syncAssetsIfNeeded(appContext.assets, "nodejs-project", projectDir)

                    val sessionDir = File(appContext.filesDir, "nexaid-sessions").apply { mkdirs() }
                    val webDistDir = File(projectDir, "web-dist")
                    val entryScript = File(projectDir, "main.cjs")
                    val logFile = File(appContext.filesDir, "node-boot.log")
                    val secret = getOrCreateSessionSecret(appContext)

                    val exitCode = startNodeNative(
                        arrayOf("node", entryScript.absolutePath),
                        projectDir.absolutePath,
                        appContext.cacheDir.absolutePath,
                        sessionDir.absolutePath,
                        webDistDir.absolutePath,
                        secret,
                        logFile.absolutePath
                    )
                    if (exitCode != 0) {
                        val message = "Node runtime exited with code $exitCode"
                        lastError = message
                        onFatalError(message)
                    }
                } catch (err: Throwable) {
                    val message = "Runtime start error: ${err.message ?: err.javaClass.simpleName}"
                    lastError = message
                    onFatalError(message)
                }
            },
            "nexaid-node-runtime",
            4 * 1024 * 1024L
        )

        runtimeThread.isDaemon = true
        runtimeThread.start()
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
     * Assets are re-extracted whenever the packaged build id changes. Keying this on the app
     * version alone left devices running stale JavaScript after an in-place app update.
     */
    private fun syncAssetsIfNeeded(assets: AssetManager, assetRoot: String, targetRoot: File) {
        val packagedBuildId =
            readAssetText(assets, "$assetRoot/build-id.txt")
                ?: readAssetText(assets, "$assetRoot/version.txt")
                ?: "0"
        val installedBuildId = readFileText(File(targetRoot, "build-id.txt"))
            ?: readFileText(File(targetRoot, "version.txt"))

        val entryFile = File(targetRoot, "main.cjs")
        val whatsappChunk = File(targetRoot, "connector-whatsapp.cjs")
        val telegramChunk = File(targetRoot, "connector-telegram.cjs")
        val webIndex = File(targetRoot, "web-dist/index.html")

        val upToDate =
            entryFile.isFile &&
                whatsappChunk.isFile &&
                telegramChunk.isFile &&
                webIndex.isFile &&
                installedBuildId == packagedBuildId

        if (upToDate) return

        if (targetRoot.exists()) {
            targetRoot.deleteRecursively()
        }
        targetRoot.mkdirs()
        copyAssetFolder(assets, assetRoot, targetRoot)

        // Persist the id so the next launch can skip the copy.
        if (!File(targetRoot, "build-id.txt").isFile) {
            writeFileText(File(targetRoot, "build-id.txt"), packagedBuildId)
        }
    }

    private fun readAssetText(assets: AssetManager, path: String): String? {
        return try {
            assets.open(path).bufferedReader().use { it.readText().trim() }
        } catch (_: Exception) {
            null
        }
    }

    private fun readFileText(file: File): String? {
        return try {
            if (file.isFile) file.readText().trim() else null
        } catch (_: Exception) {
            null
        }
    }

    private fun writeFileText(file: File, value: String) {
        try {
            file.writeText(value)
        } catch (_: Exception) {
            // A failed marker only costs one extra asset copy on the next launch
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
