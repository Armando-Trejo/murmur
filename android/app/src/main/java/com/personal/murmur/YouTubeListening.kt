package com.personal.murmur

import android.content.Context
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * What plays from YouTube inside MURMUR is written in the owner's YouTube Music history, as if it had
 * played in the official app, so YouTube's recommendations keep learning. Spotify needs nothing of
 * this: its own player reports what it plays.
 *
 * One note per queue entry, after 30 real seconds. Never a JAM guest's song, nor with «Modo invitado».
 */
object YouTubeListening {
    private const val KEY = "youtube_history_sync"
    const val AFTER_MS = 30_000L
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    @Volatile private var enabled: Boolean? = null
    @Volatile private var noted = ""
    @Volatile var last = ""; private set
    @Volatile var lastOk = false; private set

    fun setEnabled(context: Context, value: Boolean) {
        enabled = value
        context.getSharedPreferences("murmur_listening", Context.MODE_PRIVATE).edit().putBoolean(KEY, value).apply()
    }
    private fun on(context: Context) = enabled
        ?: context.getSharedPreferences("murmur_listening", Context.MODE_PRIVATE).getBoolean(KEY, true).also { enabled = it }

    /** Called while a song plays; cheap until the moment it counts. */
    fun tick(context: Context, track: JSONObject?, positionMs: Long) {
        if (track == null || positionMs < AFTER_MS || track.optString("source") != "youtube") return
        val video = track.optString("videoId")
        val entry = track.optString("queueId").ifBlank { video } + video
        if (entry == noted || video.length != 11) return
        noted = entry
        if (!on(context) || track.optJSONObject("jamGuest") != null) return
        val app = context.applicationContext
        scope.launch {
            last = video
            lastOk = runCatching {
                val prefs = SecurePrefs.open(app, "hybrid_sessions")
                val cookie = prefs.getString("youtube_cookie", "").orEmpty()
                if (cookie.isBlank()) false
                else YouTubeLibraryReader(cookie, runCatching { JSONObject(prefs.getString("youtube_config", "{}")!!) }.getOrDefault(JSONObject())).registerPlay(video)
            }.getOrDefault(false)
        }
    }
}
