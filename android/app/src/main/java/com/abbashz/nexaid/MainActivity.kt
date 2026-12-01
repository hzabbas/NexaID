package com.abbashz.nexaid

import android.annotation.SuppressLint
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

class MainActivity : AppCompatActivity() {

    private var webView: WebView? = null
    private lateinit var splashContainer: LinearLayout
    private lateinit var statusText: TextView
    private lateinit var retryButton: Button

    @Volatile
    private var destroyed = false

    @Volatile
    private var serviceBound = false

    @Volatile
    private var pageLoaded = false

    private val nodeConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            serviceBound = true
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            serviceBound = false
            runOnUiThread {
                if (!destroyed && !pageLoaded) {
                    showBootFailure(readLastBootError())
                }
            }
        }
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
        retryButton = findViewById(R.id.splash_retry_button)

        retryButton.setOnClickListener { restartApp() }

        val wv = findViewById<WebView>(R.id.nexaid_webview)
        webView = wv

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
            // Lets the web UI tailor copy for the embedded Android shell.
            userAgentString = "$userAgentString NexaIDAndroid/1.0"
        }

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
                hideSplash()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true && !pageLoaded) {
                    showBootFailure(error?.description?.toString())
                }
            }

            override fun onRenderProcessGone(
                view: WebView?,
                detail: RenderProcessGoneDetail?
            ): Boolean {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    showBootFailure(getString(R.string.boot_failed))
                }
                return true
            }
        }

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

        // Started (not only bound) so Android restarts the engine after a native crash.
        startService(Intent(this, NodeService::class.java))
        bindService(Intent(this, NodeService::class.java), nodeConnection, Context.BIND_AUTO_CREATE)
        waitForEmbeddedServer()
    }

    private fun hideSplash() {
        if (splashContainer.visibility != View.VISIBLE) return
        splashContainer.animate()
            .alpha(0f)
            .setDuration(220)
            .withEndAction { splashContainer.visibility = View.GONE }
            .start()
    }

    private fun showBootFailure(detail: String?) {
        if (destroyed) return
        statusText.text = detail ?: getString(R.string.boot_failed)
        retryButton.visibility = View.VISIBLE
        splashContainer.alpha = 1f
        splashContainer.visibility = View.VISIBLE
    }

    private fun readLastBootError(): String? {
        return try {
            val logFile = File(filesDir, "node-boot.log")
            if (!logFile.exists()) return null
            val lines = logFile.readLines().filter { it.isNotBlank() }
            lines.takeLast(3).joinToString("\n").ifBlank { null }
        } catch (_: Exception) {
            null
        }
    }

    private fun restartApp() {
        val intent = Intent(this, MainActivity::class.java)
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK)
        startActivity(intent)
        finish()
        Runtime.getRuntime().exit(0)
    }

    private fun waitForEmbeddedServer() {
        Thread({
            val deadlineMs = System.currentTimeMillis() + 60_000L
            var ready = false

            while (!destroyed && System.currentTimeMillis() < deadlineMs) {
                try {
                    val conn = (URL("http://127.0.0.1:4000/api/health").openConnection() as HttpURLConnection).apply {
                        connectTimeout = 700
                        readTimeout = 700
                        requestMethod = "GET"
                    }
                    if (conn.responseCode == 200) {
                        ready = true
                        conn.disconnect()
                        break
                    }
                    conn.disconnect()
                } catch (_: Exception) {
                    // Embedded Node.js server is still booting
                }
                Thread.sleep(250)
            }

            runOnUiThread {
                if (destroyed) return@runOnUiThread
                if (ready) {
                    webView?.loadUrl("http://127.0.0.1:4000")
                } else {
                    showBootFailure(readLastBootError() ?: getString(R.string.boot_failed))
                }
            }
        }, "nexaid-health-poll").start()
    }

    override fun onDestroy() {
        destroyed = true
        if (serviceBound) {
            try {
                unbindService(nodeConnection)
            } catch (_: Exception) {
                // Ignore if already unbound
            }
            serviceBound = false
        }
        webView?.destroy()
        webView = null
        super.onDestroy()
    }
}
