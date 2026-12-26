package com.local.photos.android

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.net.http.SslError
import android.os.Bundle
import android.os.Environment
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.local.photos.android.databinding.ActivityMainBinding
import com.local.photos.android.databinding.BottomSheetAccountsBinding
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private var activeAccount: SavedAccount? = null
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var customView: View? = null
    private var customViewCallback: WebChromeClient.CustomViewCallback? = null
    private var redirectingToSetup = false

    private val addAccountLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { res ->
        if (res.resultCode == RESULT_OK) {
            val next = AccountStore.active(this)
            if (next != null) switchToAccount(next)
        }
    }

    private val pickFilesLauncher = registerForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments()
    ) { uris ->
        val cb = fileUploadCallback
        fileUploadCallback = null
        if (cb != null) {
            cb.onReceiveValue(if (uris.isNullOrEmpty()) null else uris.toTypedArray())
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        // 原生容器统一处理系统栏/键盘内边距并消费 insets，避免 WebView 内 CSS env(safe-area-inset-*) 重复叠加导致顶部/底部大留白
        ViewCompat.setOnApplyWindowInsetsListener(binding.rootContainer) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        val acc = AccountStore.active(this)
        if (acc == null) {
            openSetup(addMode = false)
            return
        }
        activeAccount = acc

        setupWebView()
        setupErrorControls()
        setupBackPressed()
        clearProxyAndLoad(acc)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun setupWebView() {
        val wv = binding.webView
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, false)

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            allowFileAccess = false
            allowContentAccess = true
            useWideViewPort = true
            loadWithOverviewMode = true
            builtInZoomControls = false
            displayZoomControls = false
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = "$userAgentString PhotosAndroidApp/1.0"
        }

        wv.addJavascriptInterface(AndroidBridge(), "AndroidBridge")

        wv.setDownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
            try {
                if (!url.startsWith("https://")) {
                    Toast.makeText(this, "仅允许通过 HTTPS 下载", Toast.LENGTH_SHORT).show()
                    return@setDownloadListener
                }
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                val fileName = URLUtil.guessFileName(url, contentDisposition, mimeType)
                val req = DownloadManager.Request(Uri.parse(url)).apply {
                    setMimeType(mimeType)
                    val cookie = CookieManager.getInstance().getCookie(url)
                    if (!cookie.isNullOrBlank()) addRequestHeader("Cookie", cookie)
                    if (!userAgent.isNullOrBlank()) addRequestHeader("User-Agent", userAgent)
                    setTitle(fileName)
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                }
                dm.enqueue(req)
                Toast.makeText(this, "开始下载：$fileName", Toast.LENGTH_SHORT).show()
            } catch (e: Throwable) {
                Toast.makeText(this, "下载失败：${e.localizedMessage}", Toast.LENGTH_SHORT).show()
            }
        }

        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val uri = request.url ?: return true
                val scheme = uri.scheme?.lowercase().orEmpty()
                if (scheme == "blob" || scheme == "data") return false
                if (scheme != "https") {
                    if (scheme == "http") {
                        redirectToSetupWithError("仅支持 HTTPS 连接，不支持 HTTP")
                    }
                    return true
                }
                val accOrigin = activeAccount?.baseUrl()?.let { Uri.parse(it) }
                val sameOrigin = accOrigin != null &&
                    uri.host.equals(accOrigin.host, true) &&
                    uri.port == accOrigin.port
                if (!sameOrigin) {
                    try { startActivity(Intent(Intent.ACTION_VIEW, uri)) } catch (_: Throwable) {}
                    return true
                }
                // 若服务端重定向至 /login，说明账号密码失效或会话过期：直接退回原生配置登录页并明确提示
                val path = uri.path.orEmpty()
                if (path == "/login" || path.startsWith("/login/")) {
                    redirectToSetupWithError("账号或密码错误，或登录已过期，请重新登录")
                    return true
                }
                return false
            }

            override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
                val u = url?.let { try { Uri.parse(it) } catch (_: Throwable) { null } }
                val path = u?.path.orEmpty()
                if (path == "/login" || path.startsWith("/login/")) {
                    view.stopLoading()
                    redirectToSetupWithError("账号或密码错误，或登录已过期，请重新登录")
                    return
                }
                binding.errorCard.visibility = View.GONE
                binding.pageProgress.visibility = View.VISIBLE
                injectAndroidFlag(view)
            }

            override fun onPageFinished(view: WebView, url: String?) {
                binding.pageProgress.visibility = View.GONE
                injectAndroidFlag(view)
                saveCurrentCookies()
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError
            ) {
                if (request.isForMainFrame) {
                    val desc = error.description?.toString().orEmpty()
                    val msg = if (desc.isNotBlank()) "无法连接服务器：$desc" else "无法连接服务器，请检查域名、端口或网络"
                    redirectToSetupWithError(msg)
                }
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                errorResponse: WebResourceResponse
            ) {
                if (!request.isForMainFrame) return
                when (errorResponse.statusCode) {
                    401 -> redirectToSetupWithError("账号或密码错误，或登录已过期，请重新登录")
                    403 -> redirectToSetupWithError("无法连接服务器：访问被白名单拒绝 (403)")
                    502, 503, 504 -> redirectToSetupWithError("无法连接服务器：服务暂不可用 (${errorResponse.statusCode})")
                }
            }

            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                val pinned = activeAccount?.trustedCertSha256?.trim().orEmpty()
                val actualFp = TlsPinningHelper.extractSha256(error.certificate)
                if (pinned.isNotEmpty() && actualFp != null && actualFp.equals(pinned, ignoreCase = true)) {
                    handler.proceed()
                } else {
                    handler.cancel()
                    redirectToSetupWithError("无法连接服务器：HTTPS 证书校验未通过，请重新连接确认")
                }
            }
        }

        wv.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                if (newProgress in 1..99) {
                    binding.pageProgress.visibility = View.VISIBLE
                    binding.pageProgress.progress = newProgress
                } else {
                    binding.pageProgress.visibility = View.GONE
                }
            }

            override fun onShowFileChooser(
                webView: WebView,
                filePathCallback: ValueCallback<Array<Uri>>,
                fileChooserParams: FileChooserParams
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                fileUploadCallback = filePathCallback
                return try {
                    pickFilesLauncher.launch(arrayOf("image/*", "video/*"))
                    true
                } catch (_: Throwable) {
                    fileUploadCallback = null
                    false
                }
            }

            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                customView = view
                customViewCallback = callback
                binding.fullscreenContainer.removeAllViews()
                binding.fullscreenContainer.addView(view)
                binding.fullscreenContainer.visibility = View.VISIBLE
                binding.webView.visibility = View.GONE
            }

            override fun onHideCustomView() {
                binding.fullscreenContainer.removeAllViews()
                binding.fullscreenContainer.visibility = View.GONE
                binding.webView.visibility = View.VISIBLE
                customViewCallback?.onCustomViewHidden()
                customView = null
                customViewCallback = null
            }
        }
    }

    private fun injectAndroidFlag(view: WebView) {
        view.evaluateJavascript(
            "window.__ANDROID_APP__ = true; document.documentElement.classList.add('android-app');",
            null
        )
    }

    private fun setupErrorControls() {
        binding.btnRetry.setOnClickListener {
            binding.errorCard.visibility = View.GONE
            activeAccount?.let { clearProxyAndLoad(it) }
        }
        binding.btnSwitchServer.setOnClickListener {
            redirectToSetupWithError("")
        }
    }

    private fun redirectToSetupWithError(message: String) {
        if (redirectingToSetup) return
        redirectingToSetup = true
        runOnUiThread {
            val intent = Intent(this, ServerSetupActivity::class.java).apply {
                putExtra(ServerSetupActivity.EXTRA_ADD_MODE, false)
                activeAccount?.id?.let { putExtra(ServerSetupActivity.EXTRA_PREFILL_ACCOUNT_ID, it) }
                if (message.isNotBlank()) putExtra(ServerSetupActivity.EXTRA_ERROR_MESSAGE, message)
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
            }
            startActivity(intent)
            finish()
        }
    }

    private fun setupBackPressed() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (customView != null) {
                    customViewCallback?.onCustomViewHidden()
                    return
                }
                binding.webView.evaluateJavascript(
                    "(function(){ try { return !!(window.__androidBack && window.__androidBack()); } catch(e){ return false; } })()"
                ) { res ->
                    if (res == "true") return@evaluateJavascript
                    if (binding.webView.canGoBack()) {
                        binding.webView.goBack()
                    } else {
                        moveTaskToBack(true)
                    }
                }
            }
        })
    }

    private fun saveCurrentCookies() {
        val acc = activeAccount ?: return
        val raw = CookieManager.getInstance().getCookie(acc.baseUrl()).orEmpty()
        if (raw.isNotBlank()) {
            val formatted = raw.split(';').map { it.trim() }.filter { it.contains('=') }.joinToString("\n")
            AccountStore.updateCookies(this, acc.id, formatted)
        }
    }

    private fun applyCookies(acc: SavedAccount) {
        val cm = CookieManager.getInstance()
        cm.removeAllCookies {
            val base = acc.baseUrl()
            acc.sessionCookies.lineSequence().map { it.trim() }.filter { it.contains('=') }.forEach { line ->
                cm.setCookie(base, line)
            }
            cm.flush()
            runOnUiThread {
                if (!redirectingToSetup) binding.webView.loadUrl(base)
            }
        }
    }

    private fun clearProxyAndLoad(acc: SavedAccount) {
        activeAccount = acc
        redirectingToSetup = false
        binding.errorCard.visibility = View.GONE
        val hasProxyOverride = WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)
        if (hasProxyOverride) {
            val exec = Executors.newSingleThreadExecutor()
            ProxyController.getInstance().clearProxyOverride(exec) {
                runOnUiThread { applyCookies(acc) }
            }
        } else {
            applyCookies(acc)
        }
    }

    private fun switchToAccount(target: SavedAccount) {
        saveCurrentCookies()
        AccountStore.setActive(this, target.id)
        val refreshed = AccountStore.active(this) ?: target
        clearProxyAndLoad(refreshed)
    }

    private fun openSetup(addMode: Boolean) {
        val intent = Intent(this, ServerSetupActivity::class.java).apply {
            putExtra(ServerSetupActivity.EXTRA_ADD_MODE, addMode)
        }
        if (addMode) {
            addAccountLauncher.launch(intent)
        } else {
            startActivity(intent)
            finish()
        }
    }

    private fun showAccountSwitcherSheet() {
        val dialog = BottomSheetDialog(this)
        val sb = BottomSheetAccountsBinding.inflate(layoutInflater)
        dialog.setContentView(sb.root)

        fun renderList() {
            sb.accountListContainer.removeAllViews()
            val accounts = AccountStore.list(this)
            val currentId = activeAccount?.id
            val dp = resources.displayMetrics.density

            accounts.forEach { acc ->
                val row = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding((14 * dp).toInt(), (12 * dp).toInt(), (8 * dp).toInt(), (12 * dp).toInt())
                    isClickable = true
                    isFocusable = true
                    setBackgroundColor(
                        if (acc.id == currentId) Color.argb(24, 37, 99, 235) else Color.TRANSPARENT
                    )
                    setOnClickListener {
                        dialog.dismiss()
                        if (acc.id != currentId) switchToAccount(acc)
                    }
                }

                val infoCol = LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                }
                val title = TextView(this).apply {
                    text = if (acc.id == currentId) "${acc.username}  （当前）" else acc.username
                    textSize = 15f
                    setTypeface(null, if (acc.id == currentId) android.graphics.Typeface.BOLD else android.graphics.Typeface.NORMAL)
                }
                val sub = TextView(this).apply {
                    text = "https://${acc.displayAddress()}"
                    textSize = 12f
                    alpha = 0.68f
                }
                infoCol.addView(title)
                infoCol.addView(sub)

                val btnDel = MaterialButton(this, null, com.google.android.material.R.attr.materialButtonOutlinedStyle).apply {
                    text = "移除"
                    textSize = 12f
                    minimumWidth = 0
                    minWidth = (56 * dp).toInt()
                    setOnClickListener {
                        MaterialAlertDialogBuilder(this@MainActivity)
                            .setTitle("移除账号")
                            .setMessage("确定从本机移除 ${acc.username}（${acc.displayAddress()}）吗？")
                            .setNegativeButton("取消", null)
                            .setPositiveButton("移除") { _, _ ->
                                AccountStore.remove(this@MainActivity, acc.id)
                                val next = AccountStore.active(this@MainActivity)
                                if (next == null) {
                                    dialog.dismiss()
                                    openSetup(addMode = false)
                                } else if (acc.id == currentId) {
                                    dialog.dismiss()
                                    switchToAccount(next)
                                } else {
                                    renderList()
                                }
                            }
                            .show()
                    }
                }

                row.addView(infoCol)
                row.addView(btnDel)
                sb.accountListContainer.addView(row)
            }
        }

        renderList()
        sb.btnAddAccount.setOnClickListener {
            dialog.dismiss()
            openSetup(addMode = true)
        }
        dialog.show()
    }

    inner class AndroidBridge {
        @JavascriptInterface
        fun openAccountSwitcher() {
            runOnUiThread { showAccountSwitcherSheet() }
        }

        @JavascriptInterface
        fun onLogout() {
            runOnUiThread {
                activeAccount?.let { acc ->
                    AccountStore.updateCookies(this@MainActivity, acc.id, "")
                    activeAccount = acc.copy(sessionCookies = "")
                }
            }
        }

        @JavascriptInterface
        fun setSystemBarTheme(isDark: Boolean) {
            runOnUiThread {
                val ctrl = WindowInsetsControllerCompat(window, window.decorView)
                ctrl.isAppearanceLightStatusBars = !isDark
                ctrl.isAppearanceLightNavigationBars = !isDark
                val bg = if (isDark) Color.parseColor("#000000") else Color.parseColor("#FFFFFF")
                window.statusBarColor = bg
                window.navigationBarColor = bg
                binding.rootContainer.setBackgroundColor(bg)
            }
        }
    }

    override fun onPause() {
        saveCurrentCookies()
        super.onPause()
    }
}
