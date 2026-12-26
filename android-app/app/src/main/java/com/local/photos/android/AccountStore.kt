package com.local.photos.android

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

data class SavedAccount(
    val id: String = UUID.randomUUID().toString(),
    val host: String,
    val port: Int = 27183,
    val username: String,
    val proxyEnabled: Boolean = false,
    val proxyType: String = "HTTP", // HTTP | HTTPS | SOCKS
    val proxyHost: String = "",
    val proxyPort: Int = 0,
    val proxyUser: String = "",
    val proxyPass: String = "",
    val trustedCertSha256: String = "",
    val sessionCookies: String = "",
    val keepLoggedIn: Boolean = true,
    val lastUsedAt: Long = System.currentTimeMillis()
) {
    /** 自动适配 IPv4、域名与原生 IPv6 地址（IPv6 自动加方括号），严格强制 HTTPS 协议。 */
    fun baseUrl(): String {
        val clean = host.trim().removeSurrounding("[", "]")
        val authorityHost = if (clean.contains(":") && !clean.startsWith("[")) "[$clean]" else clean
        return "https://$authorityHost:$port"
    }

    fun displayAddress(): String {
        val clean = host.trim().removeSurrounding("[", "]")
        return if (clean.contains(":")) "[$clean]:$port" else "$clean:$port"
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("host", host)
        put("port", port)
        put("username", username)
        put("proxyEnabled", proxyEnabled)
        put("proxyType", proxyType)
        put("proxyHost", proxyHost)
        put("proxyPort", proxyPort)
        put("proxyUser", proxyUser)
        put("proxyPass", proxyPass)
        put("trustedCertSha256", trustedCertSha256)
        put("sessionCookies", sessionCookies)
        put("keepLoggedIn", keepLoggedIn)
        put("lastUsedAt", lastUsedAt)
    }

    companion object {
        fun fromJson(o: JSONObject): SavedAccount = SavedAccount(
            id = o.optString("id", UUID.randomUUID().toString()),
            host = o.optString("host", ""),
            port = o.optInt("port", 27183),
            username = o.optString("username", ""),
            proxyEnabled = o.optBoolean("proxyEnabled", false),
            proxyType = o.optString("proxyType", "HTTP"),
            proxyHost = o.optString("proxyHost", ""),
            proxyPort = o.optInt("proxyPort", 0),
            proxyUser = o.optString("proxyUser", ""),
            proxyPass = o.optString("proxyPass", ""),
            trustedCertSha256 = o.optString("trustedCertSha256", ""),
            sessionCookies = o.optString("sessionCookies", ""),
            keepLoggedIn = o.optBoolean("keepLoggedIn", true),
            lastUsedAt = o.optLong("lastUsedAt", 0L)
        )
    }
}

object AccountStore {
    private const val PREF_NAME = "photos_secure_accounts"
    private const val KEY_LIST = "accounts_json"
    private const val KEY_ACTIVE = "active_id"

    private fun prefs(ctx: Context) = try {
        val mk = MasterKey.Builder(ctx)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            ctx, PREF_NAME, mk,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    } catch (_: Throwable) {
        ctx.getSharedPreferences(PREF_NAME + "_fb", Context.MODE_PRIVATE)
    }

    fun list(ctx: Context): List<SavedAccount> {
        val raw = prefs(ctx).getString(KEY_LIST, "[]") ?: "[]"
        return try {
            val arr = JSONArray(raw)
            (0 until arr.length()).map { SavedAccount.fromJson(arr.getJSONObject(it)) }
                .sortedByDescending { it.lastUsedAt }
        } catch (_: Throwable) {
            emptyList()
        }
    }

    fun activeId(ctx: Context): String? = prefs(ctx).getString(KEY_ACTIVE, null)

    fun active(ctx: Context): SavedAccount? {
        val all = list(ctx)
        val aid = activeId(ctx)
        return all.firstOrNull { it.id == aid } ?: all.firstOrNull()
    }

    fun upsert(ctx: Context, acc: SavedAccount, makeActive: Boolean = true) {
        val all = list(ctx).toMutableList()
        val idx = all.indexOfFirst {
            it.id == acc.id || (it.host.equals(acc.host, true) && it.port == acc.port && it.username == acc.username)
        }
        val saved = acc.copy(lastUsedAt = System.currentTimeMillis())
        if (idx >= 0) all[idx] = saved else all.add(0, saved)
        val arr = JSONArray()
        all.forEach { arr.put(it.toJson()) }
        prefs(ctx).edit().apply {
            putString(KEY_LIST, arr.toString())
            if (makeActive) putString(KEY_ACTIVE, saved.id)
            apply()
        }
    }

    fun setActive(ctx: Context, id: String) {
        val all = list(ctx).map { if (it.id == id) it.copy(lastUsedAt = System.currentTimeMillis()) else it }
        val arr = JSONArray()
        all.forEach { arr.put(it.toJson()) }
        prefs(ctx).edit().putString(KEY_LIST, arr.toString()).putString(KEY_ACTIVE, id).apply()
    }

    fun updateCookies(ctx: Context, id: String, cookies: String) {
        val all = list(ctx).map { if (it.id == id) it.copy(sessionCookies = cookies) else it }
        val arr = JSONArray()
        all.forEach { arr.put(it.toJson()) }
        prefs(ctx).edit().putString(KEY_LIST, arr.toString()).apply()
    }

    fun remove(ctx: Context, id: String) {
        val remain = list(ctx).filterNot { it.id == id }
        val arr = JSONArray()
        remain.forEach { arr.put(it.toJson()) }
        val curActive = activeId(ctx)
        prefs(ctx).edit().apply {
            putString(KEY_LIST, arr.toString())
            if (curActive == id) putString(KEY_ACTIVE, remain.firstOrNull()?.id)
            apply()
        }
    }
}
