package com.personal.murmur

import android.content.Intent
import androidx.core.content.ContextCompat
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import kotlinx.coroutines.*
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.search.SearchInfo
import org.schabi.newpipe.extractor.stream.StreamInfoItem
import org.json.JSONObject
import org.json.JSONArray
import java.io.File

@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
@CapacitorPlugin(name = "YouTubeAudio")
class YouTubeAudioPlugin : Plugin() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    override fun load() { NativeEvents.attach(this); NativeNetwork.init(); OpenConnections.watch(context) }
    fun emit(event: String, data: JSObject) { notifyListeners(event, data, event in setOf("onSharedUrlReceived", "onVoiceCommandCaptured", "onVoiceError", "onShortcutReceived", "onAuthChanged", "onAuthError", "onSpotifyEngineAuthorized","onOpenPlayer","onAppBackground")) }
    private fun async(call: PluginCall, block: suspend () -> JSObject?) { scope.launch { try { val result = block(); call.resolve(result ?: JSObject()) } catch (e: ProviderFailure) { call.reject(e.message ?: "No se pudo abrir el audio", e.code) }
        catch (e: Exception) { call.reject(e.message ?: "No se pudo completar la operación", e) } } }
    private suspend fun service(): HybridMediaService { HybridMediaService.instance?.let { return it }; ContextCompat.startForegroundService(context, Intent(context, HybridMediaService::class.java)); repeat(60) { HybridMediaService.instance?.let { return it }; delay(50) }; error("El servicio de audio no inició") }
    private fun data(call: PluginCall) = JSONObject(call.data.toString())
    @PluginMethod fun setLockVisualizer(call: PluginCall) { LockVisualizer.set(context, call.getBoolean("enabled") ?: true); call.resolve() }
    @PluginMethod fun getLockVisualizer(call: PluginCall) { call.resolve(JSObject().put("enabled", LockVisualizer.enabled(context))) }
    @PluginMethod fun setEvenVolume(call: PluginCall) { Loudness.setEnabled(context, call.getBoolean("enabled") ?: true); HybridMediaService.instance?.refreshLoudness(); call.resolve() }
    @PluginMethod fun getEvenVolume(call: PluginCall) { Loudness.init(context); call.resolve(JSObject().put("enabled", Loudness.enabled())) }
    @PluginMethod fun setVisualSeekLock(call: PluginCall) { VisualSeekLock.set(context, call.getBoolean("locked") ?: false); call.resolve() }
    @PluginMethod fun setPocketGuard(call: PluginCall) { PocketGuard.set(context, call.getBoolean("enabled") ?: true); call.resolve() }
    @PluginMethod fun getPocketGuard(call: PluginCall) { call.resolve(JSObject().put("enabled", PocketGuard.enabled(context))) }
    @PluginMethod fun getVisualSeekLock(call: PluginCall) { call.resolve(JSObject().put("locked", VisualSeekLock.locked(context))) }
    @PluginMethod fun openVisualizer(call: PluginCall) { activity.startActivity(Intent(context, MusicVisualActivity::class.java)); call.resolve() }
    @PluginMethod fun openGeniusLyrics(call: PluginCall) {
        val uri = android.net.Uri.parse(call.getString("url").orEmpty())
        if (uri.scheme != "https" || uri.encodedAuthority != "genius.com" || uri.path != "/search") {
            call.reject("Enlace de Genius inválido.")
            return
        }
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, uri))
            call.resolve()
        } catch (_: android.content.ActivityNotFoundException) {
            call.reject("No se pudo abrir Genius en el navegador.")
        }
    }

    @PluginMethod fun openProviderHome(call: PluginCall) {
        val url = if (call.getString("provider") == "spotify") "https://open.spotify.com/" else "https://music.youtube.com/"
        activity.startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(url)))
        call.resolve()
    }
    @PluginMethod fun openYouTubeArtist(call: PluginCall) {
        val id = call.getString("id").orEmpty()
        if (!id.matches(Regex("UC[A-Za-z0-9_-]{10,120}"))) {
            call.reject("Identificador de artista inválido.")
            return
        }
        try {
            activity.startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse("https://music.youtube.com/channel/$id")))
            call.resolve()
        } catch (_: android.content.ActivityNotFoundException) {
            call.reject("No se pudo abrir YouTube Music.")
        }
    }
    @PluginMethod fun openProviderSearch(call: PluginCall) {
        val query=android.net.Uri.encode(call.getString("query").orEmpty().take(250))
        val url=if(call.getString("provider")=="spotify") "https://open.spotify.com/search/$query" else "https://www.youtube.com/results?search_query=$query"
        activity.startActivity(Intent(Intent.ACTION_VIEW,android.net.Uri.parse(url)));call.resolve()
    }
    @PluginMethod fun searchYouTube(call: PluginCall) = async(call) {
        val query = call.getString("query")?.trim()?.take(250) ?: error("Escribe una búsqueda")
        val tracks = withContext(Dispatchers.IO) {
            NativeNetwork.init(); val info = SearchInfo.getInfo(ServiceList.YouTube, ServiceList.YouTube.searchQHFactory.fromQuery(query, emptyList(), "")); val list = JSArray()
            info.relatedItems.filterIsInstance<StreamInfoItem>().forEach { t ->
                val id = android.net.Uri.parse(t.url).getQueryParameter("v") ?: t.url.substringAfterLast('/')
                if (id.matches(Regex("[A-Za-z0-9_-]{11}"))) list.put(JSObject().put("id", "yt:$id").put("videoId", id).put("source", "youtube").put("title", t.name).put("artist", "Artista por identificar").put("channelTitle", t.uploaderName).put("duration", t.duration).put("artworkUrl", t.thumbnails.maxByOrNull { it.height }?.url ?: "").put("viewCount",t.viewCount.takeIf{it>=0}).put("tags", JSArray()))
            }; list
        }; JSObject().put("tracks", tracks)
    }
    @PluginMethod fun getTrackInfo(call: PluginCall) = async(call) { val id = call.getString("videoId") ?: error("Falta ID"); val info = withContext(Dispatchers.IO) { NativeNetwork.extract(id) }; JSObject().put("track", JSObject().put("id", "yt:$id").put("videoId", id).put("source", "youtube").put("title", info.name).put("artist", "Artista por identificar").put("duration", info.duration).put("description", info.description.content).put("artworkUrl", info.thumbnails.maxByOrNull { it.height }?.url ?: "").put("tags", JSArray())) }
    @PluginMethod fun lookupArtist(call: PluginCall) = async(call) { val name = call.getString("artist")?.take(200) ?: error("Falta artista"); val result = withContext(Dispatchers.IO) { MusicMetadata.artist(name) }; JSObject(result.toString()) }
    @PluginMethod fun extractAndPlay(call: PluginCall) = async(call) {
        val generation = PlaybackRequests.next()
        val currentService = HybridMediaService.instance
        currentService?.beginSelection(generation)
        try {
            val refresh = call.getBoolean("refreshSource") == true
            // startAtMs: resuming the song MURMUR was playing when it was closed, at the same second.
            val startAt = (call.getDouble("startAtMs") ?: 0.0).toLong().coerceAtLeast(0)
            val position = if (refresh) (call.getDouble("positionMs") ?: 0.0).toLong().coerceAtLeast(0) else startAt
            val data = data(call).apply { remove("refreshSource"); remove("positionMs"); remove("startAtMs") }
            val local = call.getString("offlinePath")?.let(::File)
            val root = File(context.filesDir, "offline_tracks").canonicalPath + File.separator
            var duration = data.optDouble("duration", 0.0)
            var description = data.optString("description")
            val playerService = if (!refresh && startAt == 0L && currentService?.playPrepared(data) == true) currentService else {
                val sources = if (local != null && local.canonicalPath.startsWith(root) && local.isFile) {
                    listOf(PlaybackSource(local.absolutePath))
                } else {
                    // A whole copy on the phone opens at once and needs no signal; a retry asks the network when there is one.
                    val kept = if (refresh && NetworkState.online(context)) null
                        else withContext(Dispatchers.IO) { MediaCache.complete(context, call.getString("videoId").orEmpty()) }
                    if (kept != null) listOf(kept) else {
                        val info = withContext(Dispatchers.IO) {
                            NativeNetwork.resolveAudio(call.getString("videoId") ?: error("Falta el ID"), forceRefresh = refresh)
                        }
                        duration = info.duration.toDouble()
                        description = info.description
                        info.sources
                    }
                }
                check(PlaybackRequests.isCurrent(generation)) { "Reproducción sustituida por otra solicitud" }
                service().also {
                    check(PlaybackRequests.isCurrent(generation)) { "Solicitud sustituida" }
                    it.playSources(sources, data, startPosition = position)
                }
            }
            val player = playerService.primaryPlayer
            JSObject().put("duration", duration).put("description", description)
                .put("playing", player.isPlaying)
                .put("loading", player.playWhenReady && !player.isPlaying)
        } catch (failure: Exception) {
            if (PlaybackRequests.isCurrent(generation)) currentService?.pausePlayback()
            throw failure
        } finally {
            currentService?.finishSelection(generation)
        }
    }
    @PluginMethod fun preloadNextStream(call: PluginCall) = async(call) { val ticket=PlaybackRequests.snapshot(); val d = data(call); val source = withContext(Dispatchers.IO) { OfflineReserve.source(context, d) ?: NativeNetwork.resolveAudio(call.getString("videoId") ?: error("Falta el ID")).sources.first() }; if(PlaybackRequests.isCurrent(ticket)) service().preloadSource(source, d); null }
    /** Warms the link cache for likely next taps. Links only, at most 3, never audio bytes; only a blocked upload is told («onAudioBlocked»). */
    @PluginMethod fun prefetchAudio(call: PluginCall) {
        val array = call.getArray("videoIds") ?: JSArray()
        val ids = (0 until array.length()).mapNotNull { array.optString(it).takeIf { id -> id.matches(Regex("[A-Za-z0-9_-]{11}")) } }
            .distinct().take(3)
        call.resolve()
        if (ids.isEmpty()) return
        scope.launch(Dispatchers.IO) { ids.forEach { id ->
            val failure = runCatching { NativeNetwork.resolveAudio(id) }.exceptionOrNull() as? ProviderFailure ?: return@forEach
            // Only what YouTube says for sure: the queue then looks for the song elsewhere before its turn.
            if (failure.code == "AUDIO_BLOCKED") NativeEvents.emit("onAudioBlocked", JSObject().put("videoId", id).put("code", failure.code))
        } }
    }
    @PluginMethod fun setQueue(call: PluginCall) = async(call) { val array = call.getArray("tracks") ?: JSArray(); val tracks = (0 until array.length()).map { array.getJSONObject(it) }; val previous=call.getArray("previous");val s=service();val expected=call.getString("currentQueueId");if(expected!=null && expected!=s.track?.optString("queueId"))return@async null;s.setUpcoming(tracks,previous?.let{(0 until it.length()).map{index->it.getJSONObject(index)}}); null }
    @PluginMethod fun pause(call: PluginCall) = async(call) { PlaybackRequests.next(); HybridMediaService.instance?.pausePlayback(); null }
    @PluginMethod fun resume(call: PluginCall) = async(call) { val s = HybridMediaService.instance ?: error("Elige una canción"); s.primaryPlayer.play(); null }
    @PluginMethod fun seekTo(call: PluginCall) = async(call) { HybridMediaService.instance?.seekYouTube((call.getDouble("positionMs") ?: 0.0).toLong()); null }
    @PluginMethod fun setAutoMixMode(call: PluginCall) = async(call) { val mode = call.getString("mode") ?: "off"; context.getSharedPreferences("playback", 0).edit().putString("mix_mode", mode).apply(); HybridMediaService.instance?.setMode(mode); null }
    @PluginMethod fun triggerManualMix(call: PluginCall) = async(call) { service().manualMix(); null }
    @PluginMethod fun setSleepTimer(call: PluginCall) = async(call) { service().sleep(call.getInt("minutes") ?: 0); null }
    @PluginMethod fun haptic(call: PluginCall) {
        val view = bridge?.webView ?: return call.resolve()
        val feedback = HapticPatterns.constant(call.getString("kind") ?: "tick", android.os.Build.VERSION.SDK_INT)
        view.post { view.performHapticFeedback(feedback) }
        call.resolve()
    }
    @PluginMethod fun setDucking(call: PluginCall) = async(call) { HybridMediaService.instance?.setDucking(call.getBoolean("ducking") ?: false); null }
    @PluginMethod fun getState(call: PluginCall) = async(call) { val s = HybridMediaService.instance; val integrated=if(s?.spotifyActive==true)s.integratedState()else null; val result = JSObject().put("playing", integrated?.optBoolean("is_playing") ?: s?.primaryPlayer?.isPlaying ?: false).put("positionMs", integrated?.optLong("progress_ms") ?: s?.youtubePositionMs ?: 0).put("durationMs", integrated?.optJSONObject("item")?.optLong("duration_ms") ?: s?.primaryPlayer?.duration ?: 0).put("loading",integrated?.optBoolean("loading")?:(s?.youtubeLoading ?: false)).put("transport",if(integrated!=null)"integrated" else "youtube"); s?.track?.let { result.put("track", it); result.put("queue", s.snapshotQueue()) }; result }
    @PluginMethod fun showVideo(call: PluginCall) { val id = call.getString("videoId") ?: return call.reject("Falta ID"); activity.startActivity(Intent(context, VideoActivity::class.java).putExtra("videoId", id)); call.resolve() }
    /** Smart downloads only run on an unmetered network (Wi-Fi/Ethernet), never on mobile data. */
    @PluginMethod fun networkState(call: PluginCall) {
        val manager = context.getSystemService(android.net.ConnectivityManager::class.java)
        val caps = manager?.getNetworkCapabilities(manager.activeNetwork)
        call.resolve(JSObject().put("online", caps != null).put("metered", manager?.isActiveNetworkMetered ?: true)
            .put("saver", context.getSystemService(android.os.PowerManager::class.java)?.isPowerSaveMode ?: false)
            .put("charging", context.registerReceiver(null, android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                ?.getIntExtra(android.os.BatteryManager.EXTRA_PLUGGED, 0)?.let { it != 0 } ?: false))
    }
    /** There is a network, and nothing arrives: a signal too weak, a Wi-Fi without internet. */
    @PluginMethod fun networkReaches(call: PluginCall) = async(call) {
        JSObject().put("reaches", withContext(Dispatchers.IO) { NetworkState.reaches(context) })
    }
    /** Deletes one downloaded file, only inside MURMUR's own offline folder. */
    @PluginMethod fun deleteOfflineAudio(call: PluginCall) {
        val root = File(context.filesDir, "offline_tracks").canonicalFile
        val file = call.getString("path")?.let { File(it).canonicalFile }
        if (file == null || file.parentFile != root) return call.reject("Ruta de descarga inválida.")
        call.resolve(JSObject().put("deleted", !file.exists() || file.delete()))
    }
    @PluginMethod fun downloadOfflineAudio(call: PluginCall) = async(call) {
        val id = call.getString("videoId") ?: error("Falta ID")
        val file = withContext(Dispatchers.IO) { OfflineDownload.save(OfflineDownload.directory(context.filesDir), id, call.getString("fileName") ?: id) }
        JSObject().put("path", file.absolutePath)
    }
    /** What is really on the phone: a restored library may name files that were on another one. */
    @PluginMethod fun offlineFiles(call: PluginCall) = async(call) {
        val paths = withContext(Dispatchers.IO) {
            OfflineDownload.directory(context.filesDir).listFiles().orEmpty().filter { it.isFile && it.extension != "part" && it.length() > 0 }.map { it.absolutePath }
        }
        JSObject().put("paths", com.getcapacitor.JSArray(paths))
    }
    /** The quiet notification that keeps a long download alive with the screen off. */
    @PluginMethod fun showDownloads(call: PluginCall) {
        DownloadService.show(context, call.getString("title").orEmpty(), call.getInt("done") ?: 0, call.getInt("total") ?: 1)
        call.resolve()
    }
    @PluginMethod fun hideDownloads(call: PluginCall) { DownloadService.stop(context); call.resolve() }
    @PluginMethod fun saveBackup(call: PluginCall) {
        val content = call.getString("content") ?: return call.reject("Respaldo vacío")
        if(BackupWriter.pending != null) return call.reject("Ya hay una exportación abierta")
        BackupWriter.pending = content
        BackupWriter.completion = { saved, error -> if(error != null) call.reject(error) else call.resolve(JSObject().put("saved",saved)) }
        try { activity.startActivity(Intent(context,BackupWriter::class.java)) } catch(e: Exception) { BackupWriter.pending = null; BackupWriter.completion = null; call.reject("No se pudo abrir el selector de archivos") }
    }
    /** Opens a new MURMUR version from the project's GitHub releases in the browser (download, then install). */
    @PluginMethod fun openUpdate(call: PluginCall) {
        val url = call.getString("url") ?: return call.reject("Sin enlace")
        val uri = android.net.Uri.parse(url)
        val allowed = uri.scheme == "https" && uri.host in setOf("github.com", "objects.githubusercontent.com") &&
            (uri.path ?: "").startsWith("/Armando-Trejo/murmur/")
        if (!allowed) return call.reject("Enlace de actualización no permitido")
        try { activity.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); call.resolve() }
        catch (e: Exception) { call.reject("No se encontró un navegador para descargar la actualización") }
    }
    /** The library copy Android Auto browses; written by the app, read by HybridMediaService. */
    @PluginMethod fun setAutoLibrary(call: PluginCall) = async(call) {
        val json = call.getString("json") ?: error("Sin biblioteca")
        require(json.length < 4_000_000) { "Biblioteca demasiado grande" }
        withContext(Dispatchers.IO) { AutoLibrary.save(context, json) }
        HybridMediaService.instance?.libraryChanged()
        null
    }
    /** The songs that keep the music going without signal, the most listened first; the phone uses the ones it holds whole. */
    @PluginMethod fun setReserve(call: PluginCall) = async(call) {
        val json = call.getString("json")
        require(json == null || json.length < 2_000_000) { "Reserva demasiado grande" }
        call.getBoolean("enabled")?.let { OfflineReserve.setEnabled(context, it) }
        call.getBoolean("hold")?.let { OfflineReserve.held = it }
        if (json != null) { withContext(Dispatchers.IO) { OfflineReserve.save(context, json) }; Covers.keep(context) }
        null
    }
    @PluginMethod fun getReserve(call: PluginCall) = async(call) {
        val songs = withContext(Dispatchers.IO) { OfflineReserve.ready(context) }
        JSObject().put("enabled", OfflineReserve.enabled(context)).put("songs", songs)
    }
    /** A song picked on screen could not be brought: one that is on the phone can sound meanwhile. */
    @PluginMethod fun pickKept(call: PluginCall) = async(call) {
        if (OfflineReserve.held || !OfflineReserve.enabled(context)) return@async JSObject()
        val waiting = call.getArray("waiting") ?: JSArray()
        val recent = call.getArray("recent") ?: JSArray()
        val choice = withContext(Dispatchers.IO) {
            OfflineReserve.choose(context, (0 until waiting.length()).mapNotNull { waiting.optJSONObject(it) },
                (0 until recent.length()).map { recent.optString(it) })
        } ?: return@async JSObject()
        HybridMediaService.instance?.reserveGiven()
        JSObject().put("track", choice.track).put("moved", choice.moved)
    }
    /** A few seconds of the song's video, without sound, for the player's background. */
    @PluginMethod fun loopClip(call: PluginCall) = async(call) {
        val clip = withContext(Dispatchers.IO) {
            LoopClip.get(context, call.getString("videoId") ?: error("Falta el ID"),
                call.getBoolean("sharp") ?: false, call.getBoolean("savedOnly") ?: false)
        }
        JSObject().put("path", clip.file?.absolutePath).put("still", clip.still)
    }
    /** Opens a help page in the browser: Spotify for Developers (guided setup) or MURMUR's own pages. */
    @PluginMethod fun openLink(call: PluginCall) {
        val uri = android.net.Uri.parse(call.getString("url") ?: return call.reject("Sin enlace"))
        val allowed = uri.scheme == "https" && (uri.host == "developer.spotify.com" ||
            uri.host == "armando-trejo.github.io" ||
            (uri.host == "github.com" && (uri.path ?: "").startsWith("/Armando-Trejo/murmur")))
        if (!allowed) return call.reject("Enlace no permitido")
        try { activity.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); call.resolve() }
        catch (_: Exception) { call.reject("No hay un navegador para abrir el enlace") }
    }
    private var updateFile: File? = null
    /**
     * Downloads the release APK from GitHub (progress in onUpdateProgress) and opens Android's
     * installer. Rejects with UPDATE_SIGNATURE when the APK is signed with another key (Android would
     * refuse to install it over this one) and UPDATE_PERMISSION after opening the "install unknown
     * apps" setting the first time.
     */
    @PluginMethod fun installUpdate(call: PluginCall) = async(call) {
        val url = call.getString("url") ?: error("Sin enlace")
        if (!UpdateInstaller.allowed(url)) error("Enlace de actualización no permitido")
        val apk = updateFile?.takeIf { it.exists() && call.getBoolean("reuse") == true } ?: withContext(Dispatchers.IO) {
            UpdateInstaller.download(context, url) { pct -> notifyListeners("onUpdateProgress", JSObject().put("percent", pct)) }
        }
        updateFile = apk
        when (val problem = withContext(Dispatchers.IO) { UpdateInstaller.verify(context, apk) }) {
            null -> {}
            "SIGNATURE" -> throw ProviderFailure("UPDATE_SIGNATURE", 409, "github", "update", "Esta versión está firmada con otra llave. Exporta tu respaldo, desinstala MURMUR e instala el APK nuevo; después importa el respaldo.")
            else -> error(problem)
        }
        if (!UpdateInstaller.canInstall(context)) {
            activity.startActivity(UpdateInstaller.permissionIntent(context))
            throw ProviderFailure("UPDATE_PERMISSION", 403, "github", "update", "Permite a MURMUR instalar apps y vuelve a tocar Instalar.")
        }
        activity.startActivity(UpdateInstaller.installIntent(context, apk))
        JSObject().put("installing", true)
    }
    /** MURMUR speaks a short answer or line (text-to-speech in Spanish; the music dips meanwhile). */
    @PluginMethod fun speak(call: PluginCall) {
        val text = call.getString("text") ?: return call.reject("Sin texto")
        if (call.getBoolean("force") == true || SpokenReplies.repliesEnabled(context)) SpokenReplies.speak(context, text)
        call.resolve()
    }
    /** Spanish voices for MURMUR's speech, most natural first, with the one in use marked. */
    @PluginMethod fun ttsVoices(call: PluginCall) {
        SpokenReplies.voices(context) { list -> call.resolve(JSObject().put("voices", JSArray(list))) }
    }
    /** Chooses MURMUR's voice (null = automatic) and says a short sample with it. */
    @PluginMethod fun setTtsVoice(call: PluginCall) {
        val name = call.getString("name")?.takeIf { it.isNotBlank() }
        SpokenReplies.setVoice(context, name)
        if (call.getBoolean("preview") != false)
            SpokenReplies.speak(context, call.getString("sample") ?: "Hola, así sueno. Ahora suena Afuera, de Caifanes.")
        call.resolve()
    }
    /** Says a sample with the presenter's woman's or man's voice. */
    @PluginMethod fun presenterSample(call: PluginCall) {
        SpokenReplies.sample(context, call.getString("gender") ?: VoiceGender.FEMALE)
        call.resolve()
    }
    /** Spoken answers to voice commands (on by default) and the presenter between songs (off by default). */
    @PluginMethod fun voicePrefs(call: PluginCall) {
        call.getBoolean("replies")?.let { SpokenReplies.setReplies(context, it) }
        call.getBoolean("presenter")?.let { SpokenReplies.setPresenter(context, it) }
        call.getString("host")?.let { SpokenReplies.setHost(context, it) }
        call.getInt("every")?.let { SpokenReplies.setEvery(context, it) }
        call.getBoolean("moods")?.let { SpokenReplies.setMoods(context, it) }
        call.resolve(JSObject().put("replies", SpokenReplies.repliesEnabled(context)).put("presenter", SpokenReplies.presenterEnabled(context))
            .put("host", SpokenReplies.host(context)).put("every", SpokenReplies.every(context)).put("moods", SpokenReplies.moodsEnabled(context)))
    }
    /** Silent copy of the backup in Descargas/MURMUR (survives uninstalling); no picker, no permission. */
    @PluginMethod fun saveAutoBackup(call: PluginCall) = async(call) {
        val content = call.getString("content") ?: error("Respaldo vacío")
        val saved = withContext(Dispatchers.IO) { AutoBackup.write(context, content) }
        JSObject().put("saved", saved).put("file", "Descargas/MURMUR/" + AutoBackup.NAME)
    }
    override fun handleOnDestroy() { scope.cancel(); if (NativeEvents.plugin === this) NativeEvents.plugin = null; super.handleOnDestroy() }
}
