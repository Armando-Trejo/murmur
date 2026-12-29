import {
  Capacitor,
  registerPlugin,
  type PluginListenerHandle,
} from "@capacitor/core";
import type { QueueItem } from "./core/types";
export const isNative = Capacitor.isNativePlatform();
export interface FeedItem {
  id: string;
  title: string;
  subtitle?: string;
  artworkUrl?: string;
  track?: QueueItem;
  link?: string;
  artistId?: string;
}
export interface FeedShelf { title: string; items: FeedItem[] }
export interface ArtistPage {
  id: string;
  name: string;
  artworkUrl?: string;
  description?: string;
  audience?: string;
  shelves: FeedShelf[];
}
interface AudioBridge {
  openProviderHome(o: { provider: "youtube" | "spotify" }): Promise<void>;
  openVisualizer(): Promise<void>;
  openGeniusLyrics(o: { url: string }): Promise<void>;
  openYouTubeArtist(o: { id: string }): Promise<void>;
  openProviderSearch(o: { provider: string; query: string }): Promise<void>;
  getTrackInfo(o: { videoId: string }): Promise<{ track: QueueItem }>;
  lookupArtist(o: { artist: string }): Promise<{
    name: string;
    validated?: boolean;
    tags: string[];
    related: string[];
  }>;
  setQueue(o: {
    tracks: QueueItem[];
    previous?: QueueItem[];
    currentQueueId?: string;
  }): Promise<void>;
  searchYouTube(o: { query: string }): Promise<{ tracks: QueueItem[] }>;
  extractAndPlay(o: QueueItem & { refreshSource?: boolean; positionMs?: number; startAtMs?: number }): Promise<{
    duration: number;
    description: string;
    playing?: boolean;
    loading?: boolean;
  }>;
  preloadNextStream(o: QueueItem): Promise<void>;
  /** Resolves (never downloads) the audio links of likely next taps into the native cache. */
  prefetchAudio(o: { videoIds: string[] }): Promise<void>;
  /** Music screen over the lock screen when the display turns off during playback. */
  setLockVisualizer(o: { enabled: boolean }): Promise<void>;
  getLockVisualizer(): Promise<{ enabled: boolean }>;
  /** «Volumen parejo»: every song at the same level (YouTube's loudness, or measured). On by default. */
  setEvenVolume(o: { enabled: boolean }): Promise<void>;
  getEvenVolume(): Promise<{ enabled: boolean }>;
  /** Opciones › lock the seek bar of the music screen (pockets). */
  setVisualSeekLock(o: { locked: boolean }): Promise<void>;
  getVisualSeekLock(): Promise<{ locked: boolean }>;
  /** «Protección de bolsillo»: on by default. */
  setPocketGuard(o: { enabled: boolean }): Promise<void>;
  getPocketGuard(): Promise<{ enabled: boolean }>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seekTo(o: { positionMs: number }): Promise<void>;
  triggerManualMix(): Promise<void>;
  setAutoMixMode(o: { mode: string }): Promise<void>;
  /** [saver]: the phone is saving battery. */
  networkState(): Promise<{ online: boolean; metered: boolean; charging: boolean; saver?: boolean }>;
  /** Whether the network brings anything, asked for real: it takes 4 s at most. */
  networkReaches(): Promise<{ reaches: boolean }>;
  deleteOfflineAudio(o: { path: string }): Promise<{ deleted: boolean }>;
  downloadOfflineAudio(o: {
    videoId: string;
    fileName: string;
  }): Promise<{ path: string }>;
  /** Files really on the phone (a restored library may name files of another one). */
  offlineFiles(): Promise<{ paths: string[] }>;
  /** Quiet notification that keeps a long download alive with the screen off. */
  showDownloads(o: { title: string; done: number; total: number }): Promise<void>;
  hideDownloads(): Promise<void>;
  /** minutes > 0 stops after that time, -2 at the end of the current track, 0 cancels. */
  setSleepTimer(o: { minutes: number }): Promise<void>;
  haptic(o: { kind: "tick" | "confirm" | "reject" }): Promise<void>;
  getState(): Promise<{
    playing: boolean;
    positionMs: number;
    durationMs: number;
    track?: QueueItem;
    queue?: QueueItem[];
    loading?: boolean;
    transport?: string;
  }>;
  setDucking(o: { ducking: boolean }): Promise<void>;
  showVideo(o: { videoId: string }): Promise<void>;
  saveBackup(o: { content: string }): Promise<{ saved: boolean }>;
  saveAutoBackup(o: { content: string }): Promise<{ saved: boolean; file: string }>;
  speak(o: { text: string; force?: boolean }): Promise<void>;
  ttsVoices(): Promise<{ voices: { name: string; label: string; gender?: string; network: boolean; selected: boolean }[] }>;
  setTtsVoice(o: { name?: string; preview?: boolean; sample?: string }): Promise<void>;
  openUpdate(o: { url: string }): Promise<void>;
  /** Downloads the release APK from GitHub and opens Android's installer (progress: onUpdateProgress). */
  installUpdate(o: { url: string; reuse?: boolean }): Promise<{ installing: boolean }>;
  /** The library copy Android Auto browses (see core/autoLibrary). */
  setAutoLibrary(o: { json: string }): Promise<void>;
  /**
   * Music without signal (see core/reserve): `json` is the list of songs that may go on by themselves
   * (`{"tracks":[QueueItem]}`), `enabled` the listener's choice, and `hold` stops it while this phone
   * only follows someone else's JAM. Each field is optional and changes only what it names.
   */
  setReserve(o: { json?: string; enabled?: boolean; hold?: boolean }): Promise<void>;
  /** `songs`: how many of the list are whole on this phone right now. */
  getReserve(): Promise<{ enabled: boolean; songs: number }>;
  /**
   * A song that plays without signal: first one that already waits in the queue (`moved: true`, it is
   * one of `waiting`), then one of the reserve that is not in `recent` (ids and videoIds, oldest first).
   * Empty when nothing is saved or the listener turned it off.
   */
  pickKept(o: { waiting: QueueItem[]; recent: string[] }): Promise<{ track?: QueueItem; moved?: boolean }>;
  /**
   * A few silent seconds of a video, as a small MP4 in the app's cache, for the player's background.
   * `sharp`: 720p instead of 480p. `savedOnly`: never touches the network (empty when it is not saved).
   * `still: true`: the upload is a fixed picture, there is nothing to show.
   */
  loopClip(o: { videoId: string; sharp?: boolean; savedOnly?: boolean }): Promise<{ path?: string; still?: boolean }>;
  /** Spotify for Developers or MURMUR's GitHub pages in the browser. */
  openLink(o: { url: string }): Promise<void>;
  /** `every`: the presenter talks every song (1), every 3 or every 5; `moods`: in blocks, the endless queue changes mood. */
  voicePrefs(o?: { replies?: boolean; presenter?: boolean; host?: PresenterHost; every?: number; moods?: boolean }): Promise<{ replies: boolean; presenter: boolean; host?: PresenterHost; every?: number; moods?: boolean }>;
  /** A sample of the presenter's woman's or man's voice. */
  presenterSample(o: { gender: "mujer" | "hombre" }): Promise<void>;
  addListener(
    name: string,
    callback: (event: any) => void,
  ): Promise<PluginListenerHandle>;
}
/**
 * The service changed what comes next by itself because the signal went away or came back
 * (event `onQueueCovered`). The web layer mirrors it in its own queue: first it takes out the entries
 * in `remove` that have not played, then it puts `add` right after `afterQueueId`.
 * `start`: the first one of `add` starts now, in place of a song the connection cut (not a skip).
 */
export interface QueueCovered {
  afterQueueId?: string;
  afterId?: string;
  add: QueueItem[];
  remove: string[];
  start: boolean;
}
export interface ConnectionStatus {
  spotify: boolean;
  youtube: boolean;
  oauth: boolean;
  spotifySession?: boolean;
  spotifyRevision?: number;
  youtubeRevision?: number;
  preview?: boolean;
  youtubeSession?: boolean;
  spotifyMessage?: string;
  spotifyCode?: string;
  spotifyState?: string;
  clientId?: string;
  spotifyEngineAuthorized?: boolean;
  spotifyEngineAuthorizing?: boolean;
  spotifyPlaybackMode?: "integrated" | "web" | "connect";
  spotifyWebAuthorized?: boolean;
}
interface AuthBridge {
  login(o: { provider: string }): Promise<{ connected: boolean }>;
  status(): Promise<ConnectionStatus>;
  verifySpotify(): Promise<ConnectionStatus>;
  playSpotify(o: { uri: string } & Partial<QueueItem>): Promise<{
    deviceName?: string;
    deviceType?: string;
    transport?: string;
    playing?: boolean;
    loading?: boolean;
  }>;
  authorizeSpotifyEngine(): Promise<{ started: boolean }>;
  completeSpotifyEngineAuthorization(o: {
    url: string;
  }): Promise<ConnectionStatus>;
  setSpotifyPlaybackMode(o: {
    mode: "integrated" | "web" | "connect";
  }): Promise<ConnectionStatus>;
  openSpotify(): Promise<void>;
  spotifyAndroidSetup(): Promise<{
    packageName: string;
    sha1: string;
    redirectUri: string;
  }>;
  logout(o: { provider: string }): Promise<void>;
  spotifyRequest(o: {
    path: string;
    method?: string;
    body?: string;
  }): Promise<{ data: any }>;
  youtubeCollection(o: { id: string; personalized?: boolean }): Promise<{
    title: string; artworkUrl?: string; artist?: string; year?: string; subtitle?: string; tracks: QueueItem[];
  }>;
  /** YouTube Music artist page; resolves the channel by name when no id is known. */
  youtubeArtist(o: { id?: string; name?: string }): Promise<ArtistPage>;
  /** Songs tab of YouTube Music search. */
  youtubeSongs(o: { query: string }): Promise<{ songs: { videoId: string; title: string; artist: string; album?: string; duration: number; artworkUrl?: string }[] }>;
  /** Albums tab of YouTube Music search. */
  youtubeAlbums(o: { query: string }): Promise<{ albums: { id: string; title: string; artist?: string; year?: string; artworkUrl?: string }[] }>;
  /** Playlists tab of YouTube Music search (YouTube's own first, then community). */
  youtubePlaylists(o: { query: string }): Promise<{ playlists: { id: string; title: string; artist?: string; artworkUrl?: string }[] }>;
  /** Plain lyrics as YouTube Music shows them, by video or by a "title artist" query. */
  youtubeLyrics(o: { videoId?: string; query?: string }): Promise<{ found: boolean; text?: string; source?: string }>;
  /** Inicio; with `params` (a chip's), Inicio filtered by that chip ("Triste", "Fiesta"…). */
  youtubeHome(o?: { params?: string }): Promise<{ shelves: FeedShelf[] }>;
  /** The mood chips above Inicio. */
  youtubeHomeChips(): Promise<{ chips: { title: string; params: string }[] }>;
  /** What the owner played lately in YouTube Music, on any device. */
  youtubeHistory(): Promise<{ shelves: FeedShelf[] }>;
  youtubeShelves(o: { page: "FEmusic_new_releases" | "FEmusic_explore" }): Promise<{ shelves: FeedShelf[] }>;
  youtubeLike(o: { videoId: string; liked: boolean }): Promise<{ done: boolean }>;
  /** Whether songs that play from YouTube are written in the YouTube Music history. */
  setYouTubeHistorySync(o: { enabled: boolean }): Promise<{ last: string; lastOk: boolean }>;
  /** Up to 20 artists close to one. */
  relatedArtists(o: { artist: string }): Promise<{ related: string[] }>;
  youtubeLibrary(): Promise<{ playlists: any[] }>;
  youtubePlaylist(o: { id: string }): Promise<{ tracks: QueueItem[] }>;
  oauthLogin(o: { clientId: string }): Promise<void>;
}
interface VoiceBridge {
  listen(): Promise<{ text: string }>;
  status(): Promise<{
    available: boolean;
    onDevice: boolean;
    model: boolean;
    microphone: string;
  }>;
  openSettings(): Promise<void>;
  downloadModel(): Promise<{ available: boolean; message: string }>;
  /** "Ok MURMUR" wake phrase (offline listener in a microphone foreground service). */
  wakeWordStatus(): Promise<{ enabled: boolean; running: boolean; model: boolean; mode?: "music" | "screen" }>;
  setWakeMode(o: { mode: "music" | "screen" }): Promise<{ mode: "music" | "screen" }>;
  /** Report of the last unexpected close, once (null when there was none). */
  lastCrash(): Promise<{ report: string | null; version: string }>;
  /** Android's share sheet with a text. */
  shareText(o: { text: string; title?: string; html?: string }): Promise<void>;
  /** The phone's media volume: a few steps, or a percentage. Returns the new level. */
  adjustVolume(o: { direction?: "up" | "down"; percent?: number }): Promise<{ percent: number }>;
  /** Names the speech recognizer should expect (artists, playlists). */
  setVoiceHints(o: { hints: string[] }): Promise<void>;
  setWakeWord(o: { enabled: boolean }): Promise<{ enabled: boolean; model?: boolean }>;
  /** "Solo mi voz": speaker check for "Ok MURMUR"; the enrolled voice stays on the phone. */
  voiceMatchStatus(): Promise<{ enabled: boolean; enrolled: boolean; model: boolean }>;
  /** Downloads (first time, ~13 MB) and loads what "Entrena tu voz" needs. */
  prepareVoiceMatch(): Promise<{ model: boolean }>;
  /** One take (1-3) of "Ok MURMUR"; ok:false with a message when it was not usable. Events: "onVoiceEnrollment". */
  enrollVoiceTake(o: { take: number }): Promise<{ ok: boolean; take: number; done: boolean; restart?: boolean; message?: string }>;
  setVoiceMatch(o: { enabled: boolean }): Promise<{ enabled: boolean }>;
  clearVoiceProfile(): Promise<{ enabled: boolean; enrolled: boolean }>;
  rankTags(o: {
    query: string;
    tags: string[];
  }): Promise<{ ranked: { text: string; score: number }[] }>;
}
export const Audio = registerPlugin<AudioBridge>("YouTubeAudio");
export const Auth = registerPlugin<AuthBridge>("AuthBridge");
/** Who presents the songs: a woman and a man taking turns, or one of them. */
export type PresenterHost = "duo" | "mujer" | "hombre";
export const Voice = registerPlugin<VoiceBridge>("LocalIntent");

/** JAM: a web page where guests add songs to the queue, over the internet or the local network (JamPlugin.kt). */
export interface JamRequest {
  id: string;
  name: string;
  method: string;
  params: Record<string, string>;
  body: string;
  /** The guest's own id and name, as their browser sends them. */
  guest: string;
  ip: string;
  /** When the phone received it. */
  at: number;
}
export interface JamAddress {
  running: boolean;
  /** The relay answers: guests on any network can join. */
  online: boolean;
  /** The public page, for any network. */
  url?: string;
  /** The phone's own page, for its Wi-Fi or hotspot. */
  localUrl?: string;
}
interface JamBridge {
  start(): Promise<JamAddress>;
  stop(): Promise<void>;
  address(): Promise<JamAddress>;
  /** `relay` false: only the clock moved, nothing worth sending over the internet. */
  publish(o: { state: string; relay: boolean }): Promise<void>;
  respond(o: { id: string; status: number; body: string }): Promise<void>;
  /** This phone as a guest: one request to a JAM on the same Wi-Fi or hotspot. */
  guestRequest(o: { url: string; guest: string; body?: string }): Promise<{ status: number; body: string }>;
  addListener(event: "jamRequest", listener: (request: JamRequest) => void): Promise<PluginListenerHandle>;
  addListener(event: "jamOnline", listener: (e: { online: boolean }) => void): Promise<PluginListenerHandle>;
}
export const Jam = registerPlugin<JamBridge>("Jam");
