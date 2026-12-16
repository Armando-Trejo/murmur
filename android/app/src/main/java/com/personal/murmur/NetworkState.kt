package com.personal.murmur

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.SystemClock
import kotlinx.coroutines.delay

object NetworkState {
    fun online(context: Context): Boolean = runCatching {
        val manager = context.getSystemService(ConnectivityManager::class.java)
        manager.getNetworkCapabilities(manager.activeNetwork)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    }.getOrDefault(true)

    /** Returns true when the phone was offline and had to be waited for. */
    suspend fun awaitOnline(context: Context, limitMs: Long): Boolean {
        val started = SystemClock.elapsedRealtime()
        var waited = false
        while (!online(context) && SystemClock.elapsedRealtime() - started < limitMs) { waited = true; delay(1_000) }
        return waited
    }
}
