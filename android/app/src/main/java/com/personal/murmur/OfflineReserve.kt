package com.personal.murmur

import android.content.Context
import androidx.media3.common.util.UnstableApi
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import kotlin.random.Random

/**
 * What sounds when the signal goes away, so the music does not stop: the songs the person plays most,
 * written by the screen (core/reserve.ts) in order of preference. Only those whose sound is really on
 * the phone count: a download, or a song the cache holds to its last byte.
 */
@UnstableApi
object OfflineReserve {
    private const val FILE = "offline-reserve.json"
    private const val KEY = "keep_playing_offline"
    private const val MAX = 300
    /** The draw is made among the first ones: what is heard most, without the same order every time. */
    private const val DRAW = 12
    /** How far into the queue it looks for a song that is already here. */
    private const val WAITING = 40

    /** [moved]: it was already waiting in the queue and only goes first. */
    data class Choice(val track: JSONObject, val moved: Boolean)

    @Volatile private var cache: Pair<Long, List<JSONObject>>? = null

    private fun prefs(context: Context) = context.getSharedPreferences("playback", Context.MODE_PRIVATE)
    /** A guest in a JAM hears what the host plays: nothing of its own may sound over it. */
    @Volatile var held = false
    fun enabled(context: Context) = prefs(context).getBoolean(KEY, true)
    fun setEnabled(context: Context, on: Boolean) = prefs(context).edit().putBoolean(KEY, on).apply()

    fun save(context: Context, json: String) {
        val tracks = JSONObject(json).optJSONArray("tracks")
        require(tracks != null) { "Reserva inválida" }
        val target = File(context.filesDir, FILE)
        val temp = File(context.filesDir, "$FILE.tmp")
        temp.writeText(json)
        if (!temp.renameTo(target)) { target.delete(); temp.renameTo(target) }
        cache = null
    }

    fun list(context: Context): List<JSONObject> {
        val file = File(context.filesDir, FILE)
        val stamp = file.lastModified()
        cache?.takeIf { it.first == stamp }?.let { return it.second }
        val tracks = runCatching { JSONObject(file.readText()).optJSONArray("tracks") }.getOrNull() ?: JSONArray()
        val list = (0 until minOf(tracks.length(), MAX)).mapNotNull { tracks.optJSONObject(it) }
        cache = stamp to list
        return list
    }

    /** A download of this app that is still in its folder. */
    fun localFile(context: Context, path: String): File? {
        if (path.isBlank()) return null
        val file = File(path)
        val root = File(context.filesDir, "offline_tracks").canonicalPath + File.separator
        return file.takeIf { it.canonicalPath.startsWith(root) && it.isFile }
    }

    /** The sound of [data] without touching the network, or null. Reads the disk: never on the main thread. */
    fun source(context: Context, data: JSONObject): PlaybackSource? =
        localFile(context, data.optString("offlinePath"))?.let { PlaybackSource(it.absolutePath) }
            ?: data.optString("videoId").takeIf { it.isNotBlank() }?.let { MediaCache.complete(context, it) }

    /** How many songs could sound right now without signal. Reads the disk: never on the main thread. */
    fun ready(context: Context): Int {
        val known = MediaCache.known(context)
        return list(context).count { youtube(it) && here(context, it, known) }
    }

    private fun here(context: Context, track: JSONObject, known: Set<String>) =
        localFile(context, track.optString("offlinePath")) != null || track.optString("videoId") in known && source(context, track) != null
    private fun youtube(track: JSONObject) = track.optString("source", "youtube") == "youtube"
    private fun ids(track: JSONObject) = listOf(track.optString("id"), track.optString("videoId")).filter { it.isNotBlank() }

    /**
     * The next song that can sound without signal: first what the person already had waiting, in its order;
     * then the reserve, without what was heard lately ([recent], oldest first) and favouring the top of the
     * list. If everything was heard, the one heard longest ago. Reads the disk: never on the main thread.
     */
    fun choose(context: Context, waiting: List<JSONObject>, recent: List<String>, random: Random = Random.Default): Choice? {
        val known = MediaCache.known(context)
        waiting.take(WAITING).firstOrNull { youtube(it) && here(context, it, known) }?.let { return Choice(it, true) }
        val kept = list(context).filter { youtube(it) && here(context, it, known) }
        if (kept.isEmpty()) return null
        fun heard(track: JSONObject) = ids(track).maxOf(recent::lastIndexOf)
        val fresh = kept.filter { heard(it) < 0 }.take(DRAW)
        if (fresh.isEmpty()) return Choice(kept.minBy(::heard), false)
        val weights = fresh.indices.map { 1.0 / (it + 2) }
        var draw = random.nextDouble() * weights.sum()
        val index = weights.indexOfFirst { draw -= it; draw <= 0 }
        return Choice(fresh[if (index < 0) fresh.lastIndex else index], false)
    }
}
