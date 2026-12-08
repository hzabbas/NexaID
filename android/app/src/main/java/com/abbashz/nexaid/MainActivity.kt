package com.abbashz.nexaid

import android.Manifest
import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.IBinder
import android.os.Process
import android.os.SystemClock
import android.provider.MediaStore
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.annotation.RequiresApi
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class MainActivity : AppCompatActivity() {

    private var webView: WebView? = null
    private lateinit var webContainer: ViewGroup
    private lateinit var splashContainer: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var splashProgress: ProgressBar
    private lateinit var logScroll: ScrollView
    private lateinit var logText: TextView
    private lateinit var splashActions: LinearLayout

    @Volatile
    private var destroyed = false

    @Volatile
    private var serviceBound = false

    /** Prevents a late WebView error from replacing a healthy UI with the boot-failure screen. */
    @Volatile
    private var pageLoaded = false

    @Volatile
    private var bindRequested = false

    /** Set when the :node process dies (crash, kill, or Node exiting) while we are bound. */
    private val nodeProcessDied = AtomicBoolean(false)

    /** Bumped on every boot attempt so a stale health-poll thread stops touching the UI. */
    private val bootGeneration = AtomicInteger(0)

    /** Only one watchdog thread may ever run for this activity. */
    private val watchdogStarted = AtomicBoolean(false)

    /** The engine is only probed while the UI is actually visible. */
    @Volatile
    private var activityResumed = false

    /** Only one engine recovery may run at a time. */
    private val recovering = AtomicBoolean(false)

    private val nodeConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            serviceBound = true
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            // The :node process is gone. Recover right away instead of leaving the user on
            // "Cannot reach the local NexaID engine" until the 15s watchdog notices.
            onEngineLost()
        }

        override fun onBindingDied(name: ComponentName?) {
            // The binding itself is dead and cannot be reused; it has to be recreated.
            onEngineLost()
        }
    }

    /**
     * Restarts the embedded engine after the `:node` process died.
     *
     * The web client already reconnects on its own once the engine answers again, so this only
     * has to bring the process back - no page reload, which would drop the dialog the user is in.
     */
    private fun onEngineLost() {
        serviceBound = false
        nodeProcessDied.set(true)
        if (destroyed || !pageLoaded) return
        if (!recovering.compareAndSet(false, true)) return

        Thread({
            try {
                // Give the system a moment to finish tearing the old process down.
                Thread.sleep(250)
                if (destroyed) return@Thread
                restartEngineBlocking()

                val deadline = SystemClock.elapsedRealtime() + ENGINE_RECOVERY_TIMEOUT_MS
                while (!destroyed && SystemClock.elapsedRealtime() < deadline) {
                    if (probeHealth()) return@Thread
                    Thread.sleep(300)
                }
            } catch (_: InterruptedException) {
                // Activity is going away
            } finally {
                recovering.set(false)
            }
        }, "nexaid-engine-recovery").start()
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        window.statusBarColor = Color.parseColor("#050A14")
        window.navigationBarColor = Color.parseColor("#050A14")

        setContentView(R.layout.activity_main)

        splashContainer = findViewById(R.id.splash_container)
        statusText = findViewById(R.id.splash_status_text)
        splashProgress = findViewById(R.id.splash_progress)
        logScroll = findViewById(R.id.splash_log_scroll)
        logText = findViewById(R.id.splash_log_text)
        splashActions = findViewById(R.id.splash_actions)

        findViewById<Button>(R.id.splash_retry_button).setOnClickListener {
            restartEngineAsync()
        }
        findViewById<Button>(R.id.splash_copy_button).setOnClickListener {
            copyBootLogToClipboard()
        }

        val wv = findViewById<WebView>(R.id.nexaid_webview)
        webView = wv
        webContainer = wv.parent as ViewGroup
        configureWebView(wv)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val currentWebView = webView
                if (currentWebView != null && currentWebView.canGoBack()) {
                    currentWebView.goBack()
                } else {
                    finish()
                }
            }
        })

        Thread({ recordNodeExitInfo() }, "nexaid-exit-info").start()
        NodeRuntime.clearStatus(this)
        requestNotificationPermissionIfNeeded()
        bindNodeService()
        waitForEmbeddedServer()
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configureWebView(wv: WebView) {
        wv.setBackgroundColor(Color.parseColor("#050A14"))
        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            // The web UI uses this marker to prefer link-code pairing on a phone.
            userAgentString = "$userAgentString NexaIDAndroid/${appVersionName()}"
        }

        // Only local content is ever loaded in this WebView (external links are handed to the
        // system browser), so the bridge is not reachable from arbitrary web pages.
        wv.addJavascriptInterface(AndroidBridge(), "NexaIDAndroid")

        wv.webChromeClient = WebChromeClient()
        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val uri = request?.url ?: return false
                val host = uri.host ?: ""
                if (host == "127.0.0.1" || host == "localhost") {
                    return false
                }
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(uri.toString())))
                return true
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url?.contains("127.0.0.1:4000") != true) return
                pageLoaded = true
                splashContainer.animate()
                    .alpha(0f)
                    .setDuration(220)
                    .withEndAction {
                        splashContainer.visibility = View.GONE
                    }
                    .start()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true && !pageLoaded && !destroyed) {
                    showBootFailure(error?.description?.toString() ?: getString(R.string.boot_failed))
                }
            }

            override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?
            ): Boolean {
                // A WebView whose renderer died can never be reused: drop it, build a fresh one
                // and let the normal boot path load the UI again.
                if (destroyed) return true
                replaceWebView(view)
                showBooting(getString(R.string.booting_runtime))
                waitForEmbeddedServer()
                return true
            }
        }
    }

    /**
     * Small JS bridge used by the web UI for the actions a WebView cannot do on its own:
     * opening the system share sheet and saving images to Downloads.
     */
    inner class AndroidBridge {
        @JavascriptInterface
        fun shareText(title: String, text: String) {
            runOnUiThread {
                val intent = Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, title)
                    putExtra(Intent.EXTRA_TEXT, text)
                }
                startActivity(Intent.createChooser(intent, "Share profile"))
            }
        }

        @JavascriptInterface
        fun shareImage(fileName: String, dataUrl: String) {
            val file = writeSharedImage(fileName, dataUrl) ?: return
            runOnUiThread {
                try {
                    val uri = FileProvider.getUriForFile(
                        this@MainActivity,
                        "$packageName.fileprovider",
                        file
                    )
                    val intent = Intent(Intent.ACTION_SEND).apply {
                        type = "image/*"
                        putExtra(Intent.EXTRA_STREAM, uri)
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }
                    startActivity(Intent.createChooser(intent, "Share photo"))
                } catch (_: Exception) {
                    Toast.makeText(this@MainActivity, "Could not share the image", Toast.LENGTH_SHORT).show()
                }
            }
        }

        @JavascriptInterface
        fun saveImage(fileName: String, dataUrl: String) {
            val message = saveImageToDownloads(fileName, dataUrl) ?: "Could not save the image"
            runOnUiThread { Toast.makeText(this@MainActivity, message, Toast.LENGTH_SHORT).show() }
        }
    }

    private fun decodeDataUrl(dataUrl: String): Pair<String, ByteArray>? {
        val comma = dataUrl.indexOf(',')
        if (comma <= 0) return null
        val meta = dataUrl.substring(0, comma)
        if (!meta.contains(";base64")) return null
        val mime = meta.removePrefix("data:").substringBefore(';').ifBlank { "image/jpeg" }
        val bytes = try {
            Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
        } catch (_: Exception) {
            return null
        }
        return mime to bytes
    }

    private fun imageExtension(mime: String): String = when (mime.lowercase(Locale.US)) {
        "image/png" -> "png"
        "image/webp" -> "webp"
        "image/gif" -> "gif"
        else -> "jpg"
    }

    private fun safeFileName(fileName: String, mime: String): String {
        val cleaned = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").take(80)
        val base = cleaned.ifBlank { "nexaid-profile" }
        return if (base.contains('.')) base else "$base.${imageExtension(mime)}"
    }

    private fun writeSharedImage(fileName: String, dataUrl: String): File? {
        val (mime, bytes) = decodeDataUrl(dataUrl) ?: return null
        return try {
            val dir = File(cacheDir, "shared").apply { mkdirs() }
            File(dir, safeFileName(fileName, mime)).apply { writeBytes(bytes) }
        } catch (_: Exception) {
            null
        }
    }

    /** Saves to the public Downloads collection on Android 10+, app storage below that. */
    private fun saveImageToDownloads(fileName: String, dataUrl: String): String? {
        val (mime, bytes) = decodeDataUrl(dataUrl) ?: return null
        val name = safeFileName(fileName, mime)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(MediaStore.MediaColumns.MIME_TYPE, mime)
                    put(
                        MediaStore.MediaColumns.RELATIVE_PATH,
                        "${Environment.DIRECTORY_DOWNLOADS}/NexaID"
                    )
                    put(MediaStore.Images.Media.IS_PENDING, 1)
                }
                val uri = contentResolver.insert(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    values
                ) ?: return null
                contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: return null
                values.clear()
                values.put(MediaStore.Images.Media.IS_PENDING, 0)
                contentResolver.update(uri, values, null, null)
                "Saved to Downloads/NexaID/$name"
            } else {
                val dir = File(
                    getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: filesDir,
                    "NexaID"
                ).apply { mkdirs() }
                val file = File(dir, name)
                file.writeBytes(bytes)
                "Saved to ${file.absolutePath}"
            }
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Swaps the dead WebView for a new one in the same slot of the layout. Called on the UI
     * thread, only after the renderer process is gone.
     */
    private fun replaceWebView(dead: WebView?) {
        if (destroyed) return
        val container = webContainer
        val slot = if (dead != null) container.indexOfChild(dead) else -1
        if (dead != null) {
            container.removeView(dead)
            dead.destroy()
        }
        val fresh = WebView(this)
        configureWebView(fresh)
        if (slot >= 0) container.addView(fresh, slot) else container.addView(fresh, 0)
        webView = fresh
        pageLoaded = false
    }

    private fun bindNodeService() {
        nodeProcessDied.set(false)
        // Promote the :node process to a foreground service *before* binding. A bound-only
        // service lives in a cached process, which Android reclaims as soon as the user switches
        // to WhatsApp to type the link code.
        startEngineForeground()
        bindRequested = bindService(
            Intent(this, NodeService::class.java),
            nodeConnection,
            Context.BIND_AUTO_CREATE
        )
    }

    private fun startEngineForeground() {
        val intent = Intent(this, NodeService::class.java)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(intent)
            } else {
                startService(intent)
            }
        } catch (_: Exception) {
            // Binding still starts the engine even when the promotion is refused (for example
            // when Android blocks a background start); the app keeps working in the foreground.
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) return
        try {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1001)
        } catch (_: Exception) {
            // Without the permission the service still runs, the notification is just hidden.
        }
    }

    private fun unbindNodeService() {
        if (bindRequested) {
            try {
                unbindService(nodeConnection)
            } catch (_: Exception) {
                // Ignore if already unbound
            }
        }
        bindRequested = false
        serviceBound = false
    }

    /** Kills the :node process (if alive) so the next bind starts a fresh Node runtime. */
    private fun killNodeProcess() {
        val am = getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return
        val nodeProcessName = "$packageName:node"
        try {
            am.runningAppProcesses
                ?.filter { it.processName == nodeProcessName }
                ?.forEach { Process.killProcess(it.pid) }
        } catch (_: Exception) {
            // Best effort
        }
    }

    /** Must be called off the UI thread. */
    private fun restartEngineBlocking() {
        runOnUiThreadBlocking { unbindNodeService() }
        killNodeProcess()
        NodeRuntime.clearStatus(this)
        Thread.sleep(400)
        runOnUiThreadBlocking { if (!destroyed) bindNodeService() }
    }

    private fun restartEngineAsync() {
        bootGeneration.incrementAndGet()
        showBooting(getString(R.string.booting_runtime))
        Thread({
            restartEngineBlocking()
            runOnUiThread { if (!destroyed) waitForEmbeddedServer() }
        }, "nexaid-engine-restart").start()
    }

    private fun runOnUiThreadBlocking(action: () -> Unit) {
        val done = java.util.concurrent.CountDownLatch(1)
        runOnUiThread {
            try {
                action()
            } finally {
                done.countDown()
            }
        }
        done.await(5, java.util.concurrent.TimeUnit.SECONDS)
    }

    private fun appVersionName(): String = try {
        packageManager.getPackageInfo(packageName, 0).versionName?.takeIf { it.isNotBlank() }
            ?: "1.0.0"
    } catch (_: Exception) {
        "1.0.0"
    }

    private fun readLogFile(name: String, maxChars: Int = 64 * 1024): String? {
        return try {
            val logFile = File(filesDir, name)
            if (!logFile.exists()) return null
            val text = logFile.readText()
            if (text.isBlank()) null else if (text.length > maxChars) "...(truncated)\n" + text.takeLast(maxChars) else text
        } catch (_: Exception) {
            null
        }
    }

    private fun readLastBootError(): String? {
        val text = readLogFile(NodeRuntime.BOOT_LOG_FILE)
            ?: readLogFile(NodeRuntime.PREVIOUS_BOOT_LOG_FILE)
            ?: return null
        return text.lines().filter { it.isNotBlank() }.takeLast(3).joinToString("\n").ifBlank { null }
    }

    private fun probeHealth(): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(HEALTH_URL).openConnection() as HttpURLConnection).apply {
                connectTimeout = 1_000
                readTimeout = 2_000
                requestMethod = "GET"
            }
            conn.responseCode == 200
        } catch (_: Exception) {
            // Embedded Node.js server is still booting
            false
        } finally {
            conn?.disconnect()
        }
    }

    private fun showBooting(status: String) {
        splashContainer.animate().cancel()
        splashContainer.alpha = 1f
        splashContainer.visibility = View.VISIBLE
        splashProgress.visibility = View.VISIBLE
        logScroll.visibility = View.GONE
        splashActions.visibility = View.GONE
        statusText.text = status
    }

    private fun showBootFailure(summary: String) {
        splashContainer.animate().cancel()
        splashContainer.alpha = 1f
        splashContainer.visibility = View.VISIBLE
        splashProgress.visibility = View.GONE
        statusText.text = summary
        logText.text = getString(R.string.boot_collecting_log)
        logScroll.visibility = View.VISIBLE
        splashActions.visibility = View.VISIBLE
        Thread({
            recordNodeExitInfo()
            val report = buildDiagnosticReport(summary)
            runOnUiThread {
                if (!destroyed) logText.text = report
            }
        }, "nexaid-diagnostics").start()
    }

    /**
     * Polls the embedded server patiently (up to [BOOT_TIMEOUT_MS] per attempt, with backoff),
     * shows live progress, and restarts the :node process up to [MAX_AUTO_RESTARTS] times when it
     * dies. On final failure the full boot log, exit reasons, and a Copy button are shown.
     */
    private fun waitForEmbeddedServer() {
        val generation = bootGeneration.incrementAndGet()
        showBooting(NodeRuntime.readStatus(this) ?: getString(R.string.booting_runtime))

        Thread({
            var attemptStartedAt = SystemClock.elapsedRealtime()
            var delayMs = 200L
            var restarts = 0
            var ready = false
            var failure: String? = null

            fun current() = !destroyed && bootGeneration.get() == generation

            while (current()) {
                if (probeHealth()) {
                    ready = true
                    break
                }

                if (nodeProcessDied.getAndSet(false)) {
                    recordNodeExitInfo()
                    if (restarts >= MAX_AUTO_RESTARTS) {
                        failure = readLastBootError() ?: lastNodeExitSummary() ?: getString(R.string.boot_failed)
                        break
                    }
                    restarts++
                    val msg = getString(R.string.boot_restarting, restarts, MAX_AUTO_RESTARTS)
                    runOnUiThread { if (current()) statusText.text = msg }
                    restartEngineBlocking()
                    attemptStartedAt = SystemClock.elapsedRealtime()
                    delayMs = 200L
                    continue
                }

                val elapsedMs = SystemClock.elapsedRealtime() - attemptStartedAt
                if (elapsedMs >= BOOT_TIMEOUT_MS) {
                    failure = readLastBootError()
                        ?: getString(R.string.boot_timed_out, (BOOT_TIMEOUT_MS / 1000).toInt())
                    break
                }

                val stage = NodeRuntime.readStatus(this) ?: getString(R.string.booting_runtime)
                val status = getString(R.string.boot_waiting, stage, (elapsedMs / 1000).toInt())
                runOnUiThread { if (current()) statusText.text = status }

                try {
                    Thread.sleep(delayMs)
                } catch (_: InterruptedException) {
                    break
                }
                delayMs = (delayMs * 3 / 2).coerceAtMost(1_500L)
            }

            runOnUiThread {
                if (!current()) return@runOnUiThread
                if (ready) {
                    webView?.loadUrl("http://127.0.0.1:4000")
                    startEngineWatchdog()
                } else {
                    showBootFailure(failure ?: getString(R.string.boot_failed))
                }
            }
        }, "nexaid-health-poll").start()
    }

    /**
     * Keeps the embedded engine alive for as long as the app is on screen.
     *
     * Android can reclaim the `:node` process while the app is in the background, and a crash
     * inside libnode ends it too. Without this the UI keeps showing "reconnecting" forever and
     * only a force-close recovers it.
     *
     * A slow health probe is *not* a dead engine: Android freezes cached processes (the probe
     * then times out) and a busy Node event loop answers late. Restarting in those cases throws
     * away every live session, so a restart only happens when the process is actually gone, and
     * only while the app is in the foreground.
     */
    private fun startEngineWatchdog() {
        if (!watchdogStarted.compareAndSet(false, true)) return

        Thread({
            var deadProbes = 0
            var unhealthySince = 0L
            while (!destroyed) {
                try {
                    Thread.sleep(WATCHDOG_INTERVAL_MS)
                } catch (_: InterruptedException) {
                    break
                }
                if (destroyed) break

                if (!activityResumed) {
                    // Backgrounded: the OS is free to freeze the process, so a failed probe here
                    // says nothing about the engine's health.
                    deadProbes = 0
                    unhealthySince = 0L
                    continue
                }

                if (probeHealth()) {
                    deadProbes = 0
                    unhealthySince = 0L
                    continue
                }

                val processAlive = isNodeProcessAlive()
                if (processAlive) {
                    deadProbes = 0
                    val now = SystemClock.elapsedRealtime()
                    if (unhealthySince == 0L) unhealthySince = now
                    if (now - unhealthySince < WATCHDOG_HUNG_MS) continue
                } else {
                    deadProbes += 1
                    if (deadProbes < WATCHDOG_DEAD_PROBES) continue
                }

                deadProbes = 0
                unhealthySince = 0L
                runOnUiThread {
                    if (!destroyed) {
                        showBooting(getString(R.string.booting_runtime))
                        webView?.loadUrl("about:blank")
                    }
                }
                restartEngineBlocking()

                var waited = 0L
                var recovered = false
                while (!destroyed && waited < BOOT_TIMEOUT_MS) {
                    if (probeHealth()) {
                        recovered = true
                        break
                    }
                    try {
                        Thread.sleep(500)
                    } catch (_: InterruptedException) {
                        break
                    }
                    waited += 500
                }

                if (recovered) {
                    runOnUiThread {
                        if (!destroyed) {
                            pageLoaded = false
                            webView?.loadUrl("http://127.0.0.1:4000")
                        }
                    }
                } else if (!destroyed) {
                    runOnUiThread { if (!destroyed) showBootFailure(getString(R.string.boot_failed)) }
                }
            }
        }, "nexaid-engine-watchdog").start()
    }

    /** True while the `:node` process exists, even if it is too busy to answer HTTP. */
    private fun isNodeProcessAlive(): Boolean {
        val am = getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            ?: return serviceBound
        return try {
            val name = "$packageName:node"
            am.runningAppProcesses?.any { it.processName == name } == true
        } catch (_: Exception) {
            serviceBound
        }
    }

    /**
     * Appends any new ApplicationExitInfo records for the :node process to node-exit.log, so
     * native crashes (SIGSEGV/SIGABRT inside libnode) are visible even when Node logged nothing.
     */
    @Synchronized
    private fun recordNodeExitInfo() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
        try {
            val am = getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager ?: return
            val prefs = getSharedPreferences("nexaid_runtime_prefs", Context.MODE_PRIVATE)
            val lastSeen = prefs.getLong("last_node_exit_ts", 0L)
            val exits = am.getHistoricalProcessExitReasons(packageName, 0, 16)
                .filter { it.processName.endsWith(":node") && it.timestamp > lastSeen }
                .sortedBy { it.timestamp }
            if (exits.isEmpty()) return
            val lines = exits.joinToString("") { formatExitInfo(it) + "\n" }
            File(filesDir, NODE_EXIT_LOG_FILE).appendText(lines)
            prefs.edit().putLong("last_node_exit_ts", exits.last().timestamp).apply()
        } catch (_: Exception) {
            // Diagnostics are best effort
        }
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun formatExitInfo(info: ApplicationExitInfo): String {
        val reason = when (info.reason) {
            ApplicationExitInfo.REASON_EXIT_SELF -> "EXIT_SELF"
            ApplicationExitInfo.REASON_SIGNALED -> "SIGNALED"
            ApplicationExitInfo.REASON_LOW_MEMORY -> "LOW_MEMORY"
            ApplicationExitInfo.REASON_CRASH -> "CRASH"
            ApplicationExitInfo.REASON_CRASH_NATIVE -> "CRASH_NATIVE"
            ApplicationExitInfo.REASON_ANR -> "ANR"
            ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "INITIALIZATION_FAILURE"
            ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "EXCESSIVE_RESOURCE_USAGE"
            ApplicationExitInfo.REASON_USER_REQUESTED -> "USER_REQUESTED"
            ApplicationExitInfo.REASON_USER_STOPPED -> "USER_STOPPED"
            ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "DEPENDENCY_DIED"
            ApplicationExitInfo.REASON_OTHER -> "OTHER"
            else -> "REASON_${info.reason}"
        }
        val time = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date(info.timestamp))
        return "[EXIT] $time pid=${info.pid} reason=$reason status=${info.status} " +
            "pss=${info.pss}kB rss=${info.rss}kB desc=${info.description ?: "-"}"
    }

    private fun lastNodeExitSummary(): String? {
        val line = readLogFile(NODE_EXIT_LOG_FILE)?.lines()?.lastOrNull { it.isNotBlank() } ?: return null
        return "Engine process ended: " + line.removePrefix("[EXIT] ")
    }

    private fun buildDiagnosticReport(summary: String): String {
        val versionInfo = try {
            val info = packageManager.getPackageInfo(packageName, 0)
            val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                info.longVersionCode
            } else {
                @Suppress("DEPRECATION")
                info.versionCode.toLong()
            }
            "${info.versionName} ($code)"
        } catch (_: Exception) {
            "unknown"
        }
        val bundleStamp = try {
            File(filesDir, "nodejs-project/.extracted-stamp").takeIf { it.exists() }?.readText()?.trim()
        } catch (_: Exception) {
            null
        }
        return buildString {
            appendLine("NexaID boot diagnostics")
            appendLine("Time: ${SimpleDateFormat("yyyy-MM-dd HH:mm:ss Z", Locale.US).format(Date())}")
            appendLine("App: $versionInfo")
            appendLine("Extracted bundle: ${bundleStamp ?: "none"}")
            appendLine("Android: ${Build.VERSION.RELEASE} (SDK ${Build.VERSION.SDK_INT})")
            appendLine("Device: ${Build.MANUFACTURER} ${Build.MODEL}, ABIs ${Build.SUPPORTED_ABIS.joinToString()}")
            appendLine("Summary: $summary")
            appendLine("Engine status: ${NodeRuntime.readStatus(this@MainActivity) ?: "-"}")
            appendLine()
            appendLine("--- :node process exits ---")
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                appendLine("(exit reasons need Android 11+)")
            }
            appendLine(readLogFile(NODE_EXIT_LOG_FILE, 8 * 1024) ?: "(none recorded)")
            appendLine()
            appendLine("--- ${NodeRuntime.BOOT_LOG_FILE} ---")
            appendLine(readLogFile(NodeRuntime.BOOT_LOG_FILE) ?: "(empty)")
            appendLine()
            appendLine("--- ${NodeRuntime.PREVIOUS_BOOT_LOG_FILE} (previous start) ---")
            appendLine(readLogFile(NodeRuntime.PREVIOUS_BOOT_LOG_FILE, 32 * 1024) ?: "(empty)")
        }
    }

    private fun copyBootLogToClipboard() {
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
        clipboard.setPrimaryClip(ClipData.newPlainText("NexaID boot log", logText.text))
        Toast.makeText(this, R.string.boot_log_copied, Toast.LENGTH_SHORT).show()
    }

    override fun onResume() {
        super.onResume()
        activityResumed = true
    }

    override fun onPause() {
        activityResumed = false
        super.onPause()
    }

    override fun onDestroy() {
        destroyed = true
        activityResumed = false
        bootGeneration.incrementAndGet()
        unbindNodeService()
        webView?.destroy()
        webView = null
        super.onDestroy()
    }

    companion object {
        private const val HEALTH_URL = "http://127.0.0.1:4000/api/health"
        private const val BOOT_TIMEOUT_MS = 90_000L
        private const val MAX_AUTO_RESTARTS = 2
        private const val NODE_EXIT_LOG_FILE = "node-exit.log"

        /** How often the watchdog probes a running app. */
        private const val WATCHDOG_INTERVAL_MS = 15_000L

        /** Consecutive failed probes before a missing `:node` process is restarted. */
        private const val WATCHDOG_DEAD_PROBES = 2

        /** How long a still-existing process may stay unresponsive before it is restarted. */
        private const val WATCHDOG_HUNG_MS = 180_000L

        /** How long an engine restart triggered by a lost binding may take to answer. */
        private const val ENGINE_RECOVERY_TIMEOUT_MS = 45_000L
    }
}
