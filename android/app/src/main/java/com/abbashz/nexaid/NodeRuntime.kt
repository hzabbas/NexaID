package com.abbashz.nexaid

import android.content.Context
import android.content.res.AssetManager
import java.io.File
import java.io.FileOutputStream
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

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

    fun ensureStarted(context: Context, onFatalError: (String) -> Unit) {
        if (!ensureLibrariesLoaded()) {
            onFatalError(lastError ?: "Failed to load native runtime.")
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
                        val msg = "Node runtime exited with code $exitCode"
                        lastError = msg
                        onFatalError(msg)
                    }
                } catch (err: Throwable) {
                    val msg = "Runtime start error: ${err.message ?: err.javaClass.simpleName}"
                    lastError = msg
                    onFatalError(msg)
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

    private fun syncAssetsIfNeeded(assets: AssetManager, assetRoot: String, targetRoot: File) {
        val packagedVersion = readAssetText(assets, "$assetRoot/version.txt") ?: "1.0.0"
        val installedVersionFile = File(targetRoot, "version.txt")
        val entryFile = File(targetRoot, "main.cjs")
        val tgChunk = File(targetRoot, "connector-telegram.cjs")
        val waChunk = File(targetRoot, "connector-whatsapp.cjs")

        if (entryFile.exists() && tgChunk.exists() && waChunk.exists() && installedVersionFile.exists()) {
            val installedVersion = installedVersionFile.readText().trim()
            if (installedVersion == packagedVersion.trim()) {
                return
            }
        }

        if (targetRoot.exists()) {
            targetRoot.deleteRecursively()
        }
        targetRoot.mkdirs()
        copyAssetFolder(assets, assetRoot, targetRoot)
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
