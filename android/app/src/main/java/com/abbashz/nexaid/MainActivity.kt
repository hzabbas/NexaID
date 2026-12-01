package com.abbashz.nexaid

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import java.net.HttpURLConnection
import java.net.URL

class MainActivity : AppCompatActivity() {

    private var webView: WebView? = null
    private lateinit var splashContainer: LinearLayout
    private lateinit var statusText: TextView

    @Volatile
    private var destroyed = false

    @Volatile
    private var startupAborted = false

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
                if (!startupAborted) {
                    splashContainer.animate()
                        .alpha(0f)
                        .setDuration(220)
                        .withEndAction {
                            splashContainer.visibility = View.GONE
                        }
                        .start()
                }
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

        NodeRuntime.ensureStarted(this) { errorMsg ->
            startupAborted = true
            runOnUiThread {
                if (!destroyed) {
                    statusText.text = errorMsg
                }
            }
        }

        if (!startupAborted) {
            waitForEmbeddedServer()
        }
    }

    private fun waitForEmbeddedServer() {
        Thread({
            val deadlineMs = System.currentTimeMillis() + 25_000L
            var ready = false

            while (!destroyed && !startupAborted && System.currentTimeMillis() < deadlineMs) {
                try {
                    val conn = (URL("http://127.0.0.1:4000/api/health").openConnection() as HttpURLConnection).apply {
                        connectTimeout = 500
                        readTimeout = 500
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
                Thread.sleep(150)
            }

            runOnUiThread {
                if (destroyed || startupAborted) return@runOnUiThread
                if (ready) {
                    webView?.loadUrl("http://127.0.0.1:4000")
                } else {
                    statusText.text = NodeRuntime.lastError ?: getString(R.string.boot_failed)
                }
            }
        }, "nexaid-health-poll").start()
    }

    override fun onDestroy() {
        destroyed = true
        webView?.destroy()
        webView = null
        super.onDestroy()
    }
}
