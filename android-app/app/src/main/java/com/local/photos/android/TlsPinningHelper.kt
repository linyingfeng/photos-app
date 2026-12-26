package com.local.photos.android

import android.net.http.SslCertificate
import android.os.Build
import okhttp3.Authenticator
import okhttp3.Credentials
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.InetSocketAddress
import java.net.Proxy
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.text.SimpleDateFormat
import java.util.Locale
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

class UntrustedCertException(
    val sha256: String,
    val subject: String,
    val issuer: String,
    val validUntil: String,
    cause: Throwable? = null
) : CertificateException("服务器证书未受系统信任: $sha256", cause)

sealed class LoginResult {
    data class Success(val cookies: String) : LoginResult()
    data class Require2FA(val challengeToken: String, val message: String) : LoginResult()
    data class UntrustedCert(val info: UntrustedCertException) : LoginResult()
    data class Error(val message: String) : LoginResult()
}

object TlsPinningHelper {

    fun sha256Hex(cert: X509Certificate): String {
        val md = MessageDigest.getInstance("SHA-256")
        val digest = md.digest(cert.encoded)
        return digest.joinToString(":") { "%02X".format(it) }
    }

    fun extractSha256(sslCert: SslCertificate?): String? {
        if (sslCert == null) return null
        return try {
            val x509: X509Certificate? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                sslCert.x509Certificate
            } else {
                val bundle = SslCertificate.saveState(sslCert)
                val bytes = bundle.getByteArray("x509-certificate") ?: return null
                val cf = CertificateFactory.getInstance("X.509")
                cf.generateCertificate(ByteArrayInputStream(bytes)) as? X509Certificate
            }
            x509?.let { sha256Hex(it) }
        } catch (_: Throwable) {
            null
        }
    }

    private fun systemTrustManager(): X509TrustManager {
        val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        tmf.init(null as KeyStore?)
        return tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
    }

    private fun formatDate(cert: X509Certificate): String {
        return try {
            SimpleDateFormat("yyyy-MM-dd", Locale.US).format(cert.notAfter)
        } catch (_: Throwable) {
            ""
        }
    }

    private fun findUntrustedCert(err: Throwable?): UntrustedCertException? {
        var cur = err
        var depth = 0
        while (cur != null && depth++ < 8) {
            if (cur is UntrustedCertException) return cur
            cur = cur.cause
        }
        return null
    }

    fun buildClient(account: SavedAccount): OkHttpClient {
        val sysTm = systemTrustManager()
        val pinned = account.trustedCertSha256.trim().uppercase(Locale.US)

        val customTm = object : X509TrustManager {
            override fun getAcceptedIssuers(): Array<X509Certificate> = sysTm.acceptedIssuers

            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) {
                sysTm.checkClientTrusted(chain, authType)
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                if (chain.isEmpty()) throw CertificateException("服务器未返回证书")
                try {
                    sysTm.checkServerTrusted(chain, authType)
                } catch (sysErr: CertificateException) {
                    val leaf = chain[0]
                    val fp = sha256Hex(leaf)
                    if (pinned.isNotEmpty() && fp.equals(pinned, ignoreCase = true)) {
                        return
                    }
                    throw UntrustedCertException(
                        sha256 = fp,
                        subject = leaf.subjectX500Principal?.name ?: "",
                        issuer = leaf.issuerX500Principal?.name ?: "",
                        validUntil = formatDate(leaf),
                        cause = sysErr
                    )
                }
            }
        }

        val sslCtx = SSLContext.getInstance("TLS")
        sslCtx.init(null, arrayOf(customTm), null)

        val defaultHv = HostnameVerifier { hostname, session ->
            val ok = javax.net.ssl.HttpsURLConnection.getDefaultHostnameVerifier().verify(hostname, session)
            if (ok) return@HostnameVerifier true
            // 仅当用户显式信任了该服务器证书 SHA-256 指纹（TOFU 自签局域网/IPv6 证书）时才放行主机名差异
            if (pinned.isNotEmpty()) {
                val peer = try {
                    session.peerCertificates.firstOrNull() as? X509Certificate
                } catch (_: Throwable) {
                    null
                }
                if (peer != null && sha256Hex(peer).equals(pinned, ignoreCase = true)) {
                    return@HostnameVerifier true
                }
            }
            false
        }

        val builder = OkHttpClient.Builder()
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .sslSocketFactory(sslCtx.socketFactory, customTm)
            .hostnameVerifier(defaultHv)
            .followRedirects(false)
            .followSslRedirects(false)

        if (account.proxyEnabled && account.proxyHost.isNotBlank() && account.proxyPort in 1..65535) {
            val cleanProxyHost = account.proxyHost.trim().removeSurrounding("[", "]")
            val proxyType = when (account.proxyType.uppercase(Locale.US)) {
                "SOCKS", "SOCKS5" -> Proxy.Type.SOCKS
                else -> Proxy.Type.HTTP // HTTP / HTTPS 代理隧道统一走 HTTP CONNECT
            }
            val addr = InetSocketAddress(cleanProxyHost, account.proxyPort)
            builder.proxy(Proxy(proxyType, addr))
            if (account.proxyUser.isNotBlank()) {
                val cred = Credentials.basic(account.proxyUser, account.proxyPass)
                builder.proxyAuthenticator(Authenticator { _, response ->
                    if (response.request.header("Proxy-Authorization") != null) return@Authenticator null
                    response.request.newBuilder()
                        .header("Proxy-Authorization", cred)
                        .build()
                })
            }
        }

        return builder.build()
    }

    fun login(account: SavedAccount, password: String): LoginResult {
        val baseUrl = account.baseUrl()
        if (!baseUrl.startsWith("https://")) {
            return LoginResult.Error("仅支持 HTTPS 连接")
        }
        val payload = JSONObject().apply {
            put("username", account.username)
            put("password", password)
            put("keepLoggedIn", account.keepLoggedIn)
        }
        val reqBuilder = Request.Builder()
            .url("$baseUrl/api/auth/login")
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
            .header("Accept", "application/json")
            .header("X-Client-Scope", "mobile")
        // 如果该账号之前保存过信任设备 Cookie，则一并带上以跳过二次验证
        val cookieHeader = buildCookieHeader(account.sessionCookies)
        if (cookieHeader.isNotBlank()) reqBuilder.header("Cookie", cookieHeader)

        return executeAuthRequest(account, reqBuilder.build(), is2fa = false)
    }

    fun verify2fa(
        account: SavedAccount,
        challengeToken: String,
        code: String,
        trustDevice: Boolean
    ): LoginResult {
        val baseUrl = account.baseUrl()
        if (!baseUrl.startsWith("https://")) {
            return LoginResult.Error("仅支持 HTTPS 连接")
        }
        val payload = JSONObject().apply {
            put("challengeToken", challengeToken)
            put("code", code.trim())
            put("trustDevice", trustDevice)
        }
        val req = Request.Builder()
            .url("$baseUrl/api/auth/verify-2fa")
            .post(payload.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
            .header("Accept", "application/json")
            .header("X-Client-Scope", "mobile")
            .build()
        return executeAuthRequest(account, req, is2fa = true)
    }

    private fun buildCookieHeader(savedSetCookies: String): String {
        if (savedSetCookies.isBlank()) return ""
        return savedSetCookies.lineSequence()
            .map { it.substringBefore(';').trim() }
            .filter { it.contains('=') }
            .joinToString("; ")
    }

    private fun executeAuthRequest(account: SavedAccount, req: Request, is2fa: Boolean): LoginResult {
        return try {
            val client = buildClient(account)
            client.newCall(req).execute().use { resp ->
                val text = resp.body?.string().orEmpty()
                val json = try { JSONObject(text) } catch (_: Throwable) { JSONObject() }
                if (resp.isSuccessful && json.optBoolean("ok", false)) {
                    if (!is2fa && json.optBoolean("require2fa", false)) {
                        val token = json.optString("challengeToken", "")
                        return LoginResult.Require2FA(token, "请输入验证器 App 中的 6 位动态码")
                    }
                    val cookies = resp.headers("Set-Cookie").joinToString("\n")
                    return LoginResult.Success(cookies)
                }
                val err = json.optString("error").ifBlank { json.optString("message") }
                    .ifBlank { if (is2fa) "验证码错误 (HTTP ${resp.code})" else "登录失败 (HTTP ${resp.code})" }
                LoginResult.Error(err)
            }
        } catch (e: SSLHandshakeException) {
            val info = findUntrustedCert(e)
            if (info != null) LoginResult.UntrustedCert(info)
            else LoginResult.Error("TLS 握手失败：${e.localizedMessage ?: "证书校验失败"}")
        } catch (e: Throwable) {
            val info = findUntrustedCert(e)
            if (info != null) LoginResult.UntrustedCert(info)
            else LoginResult.Error("无法连接服务器：${e.localizedMessage ?: e.javaClass.simpleName}")
        }
    }
}
