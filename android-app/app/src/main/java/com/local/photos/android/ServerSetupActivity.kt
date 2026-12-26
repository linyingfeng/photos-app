package com.local.photos.android

import android.content.Intent
import android.os.Bundle
import android.text.InputType
import android.view.View
import android.webkit.CookieManager
import android.widget.LinearLayout
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.lifecycle.lifecycleScope
import com.google.android.material.checkbox.MaterialCheckBox
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import com.local.photos.android.databinding.ActivityServerSetupBinding
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class ServerSetupActivity : AppCompatActivity() {

    private lateinit var binding: ActivityServerSetupBinding
    private var addMode: Boolean = false
    private var pendingTrustedSha256: String = ""

    companion object {
        const val EXTRA_ADD_MODE = "extra_add_mode"
        const val EXTRA_PREFILL_ACCOUNT_ID = "extra_prefill_account_id"
        const val EXTRA_ERROR_MESSAGE = "extra_error_message"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        binding = ActivityServerSetupBinding.inflate(layoutInflater)
        setContentView(binding.root)

        ViewCompat.setOnApplyWindowInsetsListener(binding.root) { v, insets ->
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(sys.left, sys.top, sys.right, sys.bottom)
            WindowInsetsCompat.CONSUMED
        }

        addMode = intent.getBooleanExtra(EXTRA_ADD_MODE, false)
        if (addMode) {
            binding.toolbar.title = "添加账号"
            binding.toolbar.setNavigationIcon(androidx.appcompat.R.drawable.abc_ic_ab_back_material)
            binding.toolbar.setNavigationOnClickListener { finish() }
        }

        val prefillId = intent.getStringExtra(EXTRA_PREFILL_ACCOUNT_ID)
        if (!prefillId.isNullOrBlank()) {
            AccountStore.list(this).firstOrNull { it.id == prefillId }?.let { prefill(it) }
        } else if (!addMode) {
            AccountStore.active(this)?.let { prefill(it) }
        }

        val errMsg = intent.getStringExtra(EXTRA_ERROR_MESSAGE)
        if (!errMsg.isNullOrBlank()) {
            showError(errMsg)
        }

        binding.btnConnect.setOnClickListener {
            submitLogin(challengeToken = null, totpCode = "", trustDevice = true)
        }
    }

    private fun prefill(acc: SavedAccount) {
        binding.etHost.setText(acc.host)
        binding.etPort.setText(acc.port.toString())
        binding.etUsername.setText(acc.username)
        binding.swKeepLogin.isChecked = acc.keepLoggedIn
        pendingTrustedSha256 = acc.trustedCertSha256
    }

    private fun showError(msg: String?) {
        if (msg.isNullOrBlank()) {
            binding.tvError.visibility = View.GONE
        } else {
            binding.tvError.text = msg
            binding.tvError.visibility = View.VISIBLE
        }
    }

    private fun setBusy(busy: Boolean) {
        binding.btnConnect.isEnabled = !busy
        binding.progress.visibility = if (busy) View.VISIBLE else View.GONE
    }

    private fun parseHostAndPort(): Pair<String, Int>? {
        var rawHost = binding.etHost.text?.toString()?.trim().orEmpty()
        if (rawHost.isEmpty()) {
            showError("请输入域名")
            return null
        }
        if (rawHost.startsWith("http://", ignoreCase = true)) {
            showError("仅支持 HTTPS 连接，不支持 HTTP")
            return null
        }
        if (rawHost.startsWith("https://", ignoreCase = true)) {
            rawHost = rawHost.substring(8)
        }
        rawHost = rawHost.substringBefore('/').substringBefore('?').trim()

        var portText = binding.etPort.text?.toString()?.trim().orEmpty()
        if (rawHost.startsWith("[")) {
            val endBracket = rawHost.indexOf(']')
            if (endBracket > 1) {
                val after = rawHost.substring(endBracket + 1)
                if (after.startsWith(":")) {
                    val p = after.substring(1)
                    if (p.all { it.isDigit() } && p.isNotEmpty()) portText = p
                }
                rawHost = rawHost.substring(1, endBracket)
            }
        } else if (rawHost.count { it == ':' } == 1) {
            val parts = rawHost.split(':')
            if (parts[1].all { it.isDigit() } && parts[1].isNotEmpty()) {
                rawHost = parts[0]
                portText = parts[1]
            }
        }

        val port = portText.toIntOrNull() ?: 27183
        if (port !in 1..65535) {
            showError("端口范围应为 1–65535")
            return null
        }
        binding.etHost.setText(rawHost)
        binding.etPort.setText(port.toString())
        return rawHost to port
    }

    private fun buildAccountFromForm(): Pair<SavedAccount, String>? {
        showError(null)
        val hp = parseHostAndPort() ?: return null
        val (host, port) = hp
        val username = binding.etUsername.text?.toString()?.trim().orEmpty()
        val password = binding.etPassword.text?.toString().orEmpty()
        if (username.isEmpty()) {
            showError("请输入账号")
            return null
        }
        if (password.isEmpty()) {
            showError("请输入密码")
            return null
        }

        val existing = AccountStore.list(this).firstOrNull {
            it.host.equals(host, true) && it.port == port && it.username == username
        }
        val acc = SavedAccount(
            id = existing?.id ?: java.util.UUID.randomUUID().toString(),
            host = host,
            port = port,
            username = username,
            proxyEnabled = false,
            proxyType = "HTTPS",
            proxyHost = "",
            proxyPort = 0,
            proxyUser = "",
            proxyPass = "",
            trustedCertSha256 = pendingTrustedSha256.ifBlank { existing?.trustedCertSha256.orEmpty() },
            sessionCookies = existing?.sessionCookies.orEmpty(),
            keepLoggedIn = binding.swKeepLogin.isChecked
        )
        return acc to password
    }

    private fun submitLogin(challengeToken: String?, totpCode: String, trustDevice: Boolean) {
        val pair = buildAccountFromForm() ?: return
        val (acc, password) = pair
        setBusy(true)

        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                if (challengeToken.isNullOrBlank()) {
                    TlsPinningHelper.login(acc, password)
                } else {
                    TlsPinningHelper.verify2fa(acc, challengeToken, totpCode, trustDevice)
                }
            }
            setBusy(false)

            when (result) {
                is LoginResult.Success -> {
                    val finalAcc = acc.copy(sessionCookies = mergeCookies(acc.sessionCookies, result.cookies))
                    AccountStore.upsert(this@ServerSetupActivity, finalAcc, makeActive = true)
                    syncCookiesToWebView(finalAcc)
                    if (addMode) {
                        setResult(RESULT_OK)
                        finish()
                    } else {
                        startActivity(Intent(this@ServerSetupActivity, MainActivity::class.java).apply {
                            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK
                        })
                        finish()
                    }
                }

                is LoginResult.Require2FA -> {
                    show2faDialog(result.challengeToken, result.message)
                }

                is LoginResult.UntrustedCert -> {
                    showTrustCertDialog(result.info, challengeToken, totpCode, trustDevice)
                }

                is LoginResult.Error -> {
                    showError(result.message)
                }
            }
        }
    }

    private fun showTrustCertDialog(
        info: UntrustedCertException,
        challengeToken: String?,
        totpCode: String,
        trustDevice: Boolean
    ) {
        val detail = buildString {
            append("该服务器使用未受系统信任的 HTTPS 证书（如局域网自签证书）。请核对指纹后决定是否信任：\n\n")
            if (info.subject.isNotBlank()) append("主体：${info.subject}\n")
            if (info.validUntil.isNotBlank()) append("有效期至：${info.validUntil}\n")
            append("SHA-256 指纹：\n${info.sha256}")
        }
        MaterialAlertDialogBuilder(this)
            .setTitle("信任服务器证书？")
            .setMessage(detail)
            .setNegativeButton("取消", null)
            .setPositiveButton("信任并继续") { _, _ ->
                pendingTrustedSha256 = info.sha256
                submitLogin(challengeToken, totpCode, trustDevice)
            }
            .show()
    }

    private fun show2faDialog(challengeToken: String, hint: String) {
        val pad = (20 * resources.displayMetrics.density).toInt()
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
        }
        val til = TextInputLayout(this, null, com.google.android.material.R.attr.textInputOutlinedStyle).apply {
            this.hint = "6 位动态验证码"
        }
        val et = TextInputEditText(til.context).apply {
            inputType = InputType.TYPE_CLASS_NUMBER
            maxLines = 1
        }
        til.addView(et)
        val cbTrust = MaterialCheckBox(this).apply {
            text = "信任当前设备（下次免输验证码）"
            isChecked = true
        }
        container.addView(til)
        container.addView(cbTrust)

        MaterialAlertDialogBuilder(this)
            .setTitle("二次验证")
            .setMessage(hint)
            .setView(container)
            .setNegativeButton("取消", null)
            .setPositiveButton("验证并登录") { _, _ ->
                val code = et.text?.toString()?.trim().orEmpty()
                if (code.length < 6) {
                    showError("请输入 6 位二次验证码")
                    return@setPositiveButton
                }
                submitLogin(challengeToken, code, cbTrust.isChecked)
            }
            .show()
    }

    private fun mergeCookies(oldRaw: String, newRaw: String): String {
        val map = linkedMapOf<String, String>()
        listOf(oldRaw, newRaw).forEach { raw ->
            raw.lineSequence().map { it.trim() }.filter { it.contains('=') }.forEach { line ->
                val name = line.substringBefore('=').trim()
                if (name.isNotEmpty()) map[name] = line
            }
        }
        return map.values.joinToString("\n")
    }

    private fun syncCookiesToWebView(acc: SavedAccount) {
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.removeAllCookies(null)
        val base = acc.baseUrl()
        acc.sessionCookies.lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.forEach { cookie ->
            cm.setCookie(base, cookie)
        }
        cm.flush()
    }
}
