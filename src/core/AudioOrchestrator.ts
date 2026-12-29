import { Audio, Auth, isNative, type QueueCovered } from "../native";
import type { QueueItem, MixMode } from "./types";
import { recordListening } from "./DiscoveryEngine";
import { parseChapters } from "./FanUploadParser";
import { db } from "./db";
import { SelectionTimer } from "./PlaybackMetrics";
import { blockUpload, isBlocked } from "./blockedUploads";
import { otherSource } from "./otherSource";
import { videoIdFromPath } from "./offlineFiles";
import { prefetchAudio } from "./prefetch";
import { anotherVersion, bridged, restSpotify, spotifyViaYouTube, youtubeTwin } from "./spotifyBridge";
import { notePlatform, onSpotify, shareOut } from "./platforms";
import { interleaveMagic, isTail } from "./magicShuffle";
import { CONTINUE_BATCH, QUEUE_MIN, QUEUE_REFILL, SUGGESTED_AHEAD, continuationPicks, moodPicks } from "./continuation";
import { rememberSuggested } from "./curator";
import { songKey } from "./blendMixes";
import { moodByKey, nextMood } from "./moods";
export interface PlayerState {
  queue: QueueItem[];
  index: number;
  playing: boolean;
  loading: boolean;
  position: number;
  /** Real length of what is playing, in seconds, as the engine reports it; 0 until known. */
  duration: number;
  mode: MixMode;
  error: string;
  errorCode: string;
  deviceName: string;
  carMode: boolean;
  shuffled: boolean;
  /** off → on (shuffle) → magic (shuffle + related songs) → off, like the shuffle button cycles. */
  shuffleMode: "off" | "on" | "magic";
}
/** Native errors that mean "this upload will never play here" (not a network hiccup). */
const SESSION_KEY = "murmur.session";
const UNPLAYABLE = new Set(["AUDIO_BLOCKED", "AUDIO_RATE_LIMIT", "AUDIO_UNAVAILABLE", "YOUTUBE_CONTENT_UNAVAILABLE", "YOUTUBE_PRIVATE_ACCESS_DENIED"]);
/** A song the phone put on by itself for lack of signal, and the copy of the one the lost signal cut short. */
const isKept = (t?: QueueItem) => !!t?.reserve;
const isAgain = (t?: QueueItem) => !!t?.queueId?.startsWith("again-");
const idsOf = (t?: QueueItem) => [t?.id, t?.videoId].filter((id): id is string => !!id);
/** Kept songs tried in the place of one that does not open, before saying so. */
const KEPT_TRIES = 2;
/** How many ids of what was heard the phone is told, so it does not repeat them. */
const RECENT = 120;
/** A chosen song that takes this long: is the network bringing anything? */
const DOUBT_MS = 6_000;
const noSignal = () => typeof navigator !== "undefined" && navigator.onLine === false;
let tell = (_message: string) => {};
/** What the player has to say by itself; the screen shows it like the phone's own notices. */
export const onPlayerNotice = (notice: (message: string) => void) => { tell = notice; };
/**
 * A song that did not open without signal lends its place to a kept one and waits right after it,
 * untouched. If no kept song opens either, it comes back to its place and [giveUp] says so.
 */
interface StandIn {
  chosen: string;
  title: string;
  position: number;
  giveUp: () => void;
  /** The kept song in its place and, if it was already waiting in the queue, the entry it came after. */
  entry?: string;
  follows?: string;
  tries: number;
  failed: string[];
}
export class AudioOrchestrator {
  private state: PlayerState = {
    queue: [],
    index: 0,
    playing: false,
    loading: false,
    position: 0,
    duration: 0,
    mode: "smooth",
    error: "",
    errorCode: "",
    deviceName: "",
    carMode: false,
    shuffled: false,
    shuffleMode: "off",
  };
  /** Upcoming order before shuffling, to put it back when shuffle is turned off. */
  private originalOrder: string[] = [];
  /**
   * The shuffle button: 1st tap shuffles, 2nd adds related songs ("Aleatorio mágico"), 3rd restores
   * the original order and removes the added songs. Returns a short message for the UI.
   */
  async cycleShuffle(pickMagic: (queue: QueueItem[], current: QueueItem | undefined, count: number) => Promise<QueueItem[]>) {
    const mode = this.state.shuffleMode;
    // What follows was chosen by MURMUR (a song on its own, or the end of a list): shuffling it would
    // only reorder the same songs, so each press brings a new selection instead.
    if (mode !== "magic" && this.autoUpcoming()) {
      const count = await this.freshSelection();
      this.update({ shuffleMode: mode === "off" ? "on" : "magic", shuffled: true });
      return count ? `Nueva selección: ${count} canciones` : "No encontré otras canciones afines ahora.";
    }
    if (mode === "off") {
      this.originalOrder = this.state.queue.slice(this.state.index + 1).map((t) => t.queueId!);
      this.reshuffle();
      this.update({ shuffleMode: "on", shuffled: true });
      return "Aleatorio activado";
    }
    if (mode === "on") {
      this.update({ shuffleMode: "magic" });
      const generation = this.generation;
      const upcoming = this.state.queue.slice(this.state.index + 1).filter((t) => !isTail(t));
      const wanted = Math.min(30, Math.max(3, Math.ceil(upcoming.length / 3)));
      const picks = (await pickMagic(this.state.queue, this.current, wanted).catch(() => []))
        .map((t) => ({ ...t, queueId: crypto.randomUUID(), smart: true }));
      if (this.state.shuffleMode !== "magic") return "";
      if (!picks.length) return "Aleatorio mágico activado: no encontré canciones afines ahora.";
      const live = this.state.queue.slice(this.state.index + 1);
      const mixed = [...interleaveMagic(live.filter((t) => !isTail(t)), picks), ...live.filter(isTail)];
      this.update({ queue: [...this.state.queue.slice(0, this.state.index + 1), ...mixed] });
      this.syncQueue();
      void generation;
      return `Aleatorio mágico: agregué ${picks.length} canciones afines.`;
    }
    // Back to normal: drop the added songs and restore the original order of what remains.
    const head = this.state.queue.slice(0, this.state.index + 1);
    const upcoming = this.state.queue.slice(this.state.index + 1).filter((t) => !t.smart || t.continuation);
    // What covers a lost signal stays right after the song that plays.
    const held = upcoming.filter((t) => this.held(t));
    const rest = upcoming.filter((t) => !this.held(t));
    const position = new Map(this.originalOrder.map((id, i) => [id, i]));
    const known = rest.filter((t) => position.has(t.queueId!)).sort((a, b) => position.get(a.queueId!)! - position.get(b.queueId!)!);
    const added = rest.filter((t) => !position.has(t.queueId!));
    this.update({ queue: [...head, ...held, ...known, ...added], shuffleMode: "off", shuffled: false });
    this.syncQueue();
    return "Aleatorio desactivado";
  }
  /** True when every song after the current one was added by MURMUR (none chosen by the listener). */
  autoUpcoming() {
    if (!this.current) return false;
    return this.state.queue.slice(this.state.index + 1).every((t) => isTail(t) || isKept(t));
  }
  /** Replaces MURMUR's songs after the current one with a new selection, never the same songs. */
  async freshSelection(): Promise<number> {
    const current = this.current;
    if (!current) return 0;
    const head = this.state.queue.slice(0, this.state.index + 1);
    const previous = this.state.queue.slice(this.state.index + 1);
    const picks = await continuationPicks(head, current, CONTINUE_BATCH, undefined, previous, this.round++).catch(() => [] as QueueItem[]);
    if (this.current?.queueId !== current.queueId || !picks.length) return 0;
    // A block that was still being looked for followed the selection this one replaces.
    this.context++;
    // Songs a guest or the listener queued meanwhile stay.
    const kept = this.state.queue.slice(this.state.index + 1).filter((t) => !t.continuation || t.userQueued || t.jamGuest);
    this.update({ queue: [...this.state.queue.slice(0, this.state.index + 1), ...kept, ...picks.map((t) => ({ ...t, queueId: crypto.randomUUID() }))] });
    this.syncQueue();
    void this.bridgeUpcoming();
    this.noteSuggested();
    void this.ensureContinuation();
    return picks.length;
  }
  /** Entry the lost signal cut short: going on from it is not a skip. */
  private cut = "";
  /** Ids of what was already heard, oldest first: the queue forgets it when another list starts. */
  private heard: string[] = [];
  /** When the listener was last told that kept music plays: once each time the signal goes away. */
  private toldAt = 0;
  private standIn?: StandIn;
  /** The song on screen had stopped and is tried again by itself: kept music nobody asked for does not start then. */
  private retrying = false;
  /** What covers a lost signal, and the chosen song that waits for it: their place is right after the current one. */
  private held(t: QueueItem) {
    return isKept(t) || isAgain(t) || (!!t.queueId && t.queueId === this.standIn?.chosen);
  }
  private listeners = new Set<() => void>();
  private generation = 0;
  private poll?: ReturnType<typeof setInterval>;
  private initialized = false;
  private loadedId = "";
  private loadedSource: "youtube" | "spotify" | undefined;
  private spotifyTransport = "connect";
  /** Queue entry whose Spotify player failed: it plays its YouTube Music twin this one time. */
  private twinOnce = "";
  private queueTimer?: ReturnType<typeof setTimeout>;
  private loadingTimer?: ReturnType<typeof setTimeout>;
  private doubtTimer?: ReturnType<typeof setTimeout>;
  /** The signal dropped and the engine goes on by itself when it is back: no time limit meanwhile. */
  private waitingNetwork = false;
  private polling = false;
  private seekTimer?: ReturnType<typeof setTimeout>;
  private finishSeek?: () => void;
  /** Target of the last seek: progress ticks far from it are stale until it lands (or 1.5 s pass). */
  private seekGuard?: { to: number; until: number };
  private pausedAt = 0;
  /**
   * Paused in MURMUR, then resumed from the notification, headphones or lock screen: the engine
   * says it plays this same song again. Events are trusted again, or the slider would stay frozen.
   */
  private externalResume(e: { playing?: boolean; queueId?: string; trackId?: string }) {
    if (!this.ignoreNative || !e.playing || Date.now() - this.pausedAt < 800) return;
    if ((e.queueId && e.queueId !== this.current?.queueId) || (e.trackId && e.trackId !== this.current?.id)) return;
    this.ignoreNative = false;
    if (this.current) this.loadedId = this.current.id;
  }
  private ignoreNative = false;
  /** Measures tap-to-playback for the newest explicit selection only. */
  readonly selection = new SelectionTimer();
  private clearLoadingTimer() {
    clearTimeout(this.loadingTimer);
    clearTimeout(this.doubtTimer);
    this.loadingTimer = undefined;
  }
  private accepts(event: { trackId?: string; queueId?: string }) {
    return (
      !this.ignoreNative &&
      (!event.queueId || event.queueId === this.current?.queueId) &&
      (!event.trackId || event.trackId === this.current?.id)
    );
  }
  private syncQueue(immediate = false) {
    clearTimeout(this.queueTimer);
    const sync = () => {
      if (isNative && this.current)
        void Audio.setQueue({
          tracks: this.state.queue.slice(this.state.index + 1),
          previous: this.state.queue.slice(0, this.state.index),
          currentQueueId: this.current.queueId,
        }).catch(() => {});
    };
    if (immediate) sync();
    else this.queueTimer = setTimeout(sync, 100);
    this.noteSuggested();
    // Songs taken out, or a short list: never fewer than QUEUE_MIN waiting.
    if (this.ahead < QUEUE_REFILL && !this.continuationTimer) this.scheduleContinuation();
  }
  reshuffle(random = Math.random) {
    const start = this.state.index + 1;
    const held = this.state.queue.slice(start).filter((t) => this.held(t));
    // Only what the listener chose: MURMUR's songs stay after it, or they would get into the album.
    const tail = this.state.queue.slice(start).filter((t) => isTail(t) && !this.held(t));
    const upcoming = this.state.queue.slice(start).filter((t) => !isTail(t) && !this.held(t));
    if (!upcoming.length) upcoming.push(...tail.splice(0));
    if (upcoming.length < 2) return;
    const before = upcoming.map((t) => t.queueId || t.id).join("|");
    for (let i = upcoming.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [upcoming[i], upcoming[j]] = [upcoming[j], upcoming[i]];
    }
    if (upcoming.map((t) => t.queueId || t.id).join("|") === before)
      upcoming.push(upcoming.shift()!);
    this.reorder([...this.state.queue.slice(0, start), ...held, ...upcoming, ...tail]);
    this.update({ shuffled: true });
  }
  reorderUpcoming(ids: string[]) {
    const upcoming = this.state.queue.slice(this.state.index + 1);
    if (ids.length !== upcoming.length || new Set(ids).size !== ids.length)
      return;
    const byId = new Map(upcoming.map((t) => [t.queueId!, t]));
    if (ids.some((id) => !byId.has(id))) return;
    this.reorder([
      ...this.state.queue.slice(0, this.state.index + 1),
      ...ids.map((id) => byId.get(id)!),
    ]);
  }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  update(patch: Partial<PlayerState>) {
    if (patch.loading === false || patch.playing === true || patch.error) this.clearLoadingTimer();
    const before = this.current?.queueId ?? this.current?.id;
    this.state = { ...this.state, ...patch };
    const after = this.current?.queueId ?? this.current?.id;
    if (patch.playing) this.retrying = false;
    if (before !== after) {
      if (patch.duration === undefined) this.state.duration = 0;
      this.heard = [...this.heard, ...idsOf(this.current)].slice(-RECENT);
      if (this.standIn && after !== this.standIn.entry && after !== this.standIn.chosen) this.standIn = undefined;
    }
    if (this.state.loading && !this.loadingTimer) {
      const generation = this.generation;
      this.doubtTimer = setTimeout(() => void this.doubtNetwork(generation), DOUBT_MS);
      this.loadingTimer = setTimeout(() => {
        this.loadingTimer = undefined;
        if (generation !== this.generation || !this.state.loading) return;
        if (this.waitingNetwork) return this.update({});
        if (!this.rescueStuck()) this.timedOut();
      }, 30000);
    }
    this.selection.observe({
      queueId: this.current?.queueId,
      playing: this.state.playing,
      loading: this.state.loading,
      error: this.state.error,
      errorCode: this.state.errorCode,
    });
    this.listeners.forEach((l) => l());
    this.scheduleSessionSave();
  }
  /**
   * The phone says there is a network and the chosen song does not arrive: if the network brings nothing
   * at all it is the same as no signal, and there is no point in waiting for the rest of the thirty seconds.
   */
  private async doubtNetwork(generation: number) {
    const waits = () => generation === this.generation && this.state.loading && !this.state.error && !this.waitingNetwork;
    // Already covered, or a stopped song that is only tried again.
    if (!isNative || !waits() || this.retrying || this.standIn) return;
    if (await this.networkBrings() || !waits() || this.standIn) return;
    void this.withoutSignal(() => {
      this.update({
        loading: false,
        playing: false,
        error: "La conexión no responde. La canción empieza sola en cuanto vuelva.",
        errorCode: "AUDIO_NETWORK",
      });
      this.retryLater("AUDIO_NETWORK", true);
    });
  }
  /** Asked for real: a signal too weak or a Wi-Fi without internet say they are there, and nothing arrives. */
  private async networkBrings() {
    if (noSignal()) return false;
    try { return (await Audio.networkReaches()).reaches; } catch { return true; }
  }
  private timedOut() {
    void this.pause();
    this.update({
      error: "La fuente tardó demasiado. Revisa tu conexión y pulsa Reintentar.",
      errorCode: "PLAYBACK_TIMEOUT",
    });
  }
  private sessionTimer?: ReturnType<typeof setTimeout>;
  /** Saved at most every 4 s (and right away when MURMUR goes to the background). */
  private scheduleSessionSave() {
    if (this.sessionTimer || !this.current) return;
    this.sessionTimer = setTimeout(() => { this.sessionTimer = undefined; this.saveSession(); }, 4000);
  }
  /**
   * "Where I left off": the queue around the current song, the song and the second, kept on the
   * phone so reopening MURMUR (even after Android closed it) shows the same song ready to continue.
   */
  saveSession() {
    if (typeof localStorage === "undefined" || !this.current) return;
    const start = Math.max(0, this.state.index - 30);
    const queue = this.state.queue.slice(start, this.state.index + 120)
      .map(({ description: _d, chapters: _c, ...rest }) => rest);
    try {
      localStorage.setItem(SESSION_KEY, JSON.stringify({
        queue, index: this.state.index - start, position: Math.floor(this.state.position), mode: this.state.shuffleMode, at: Date.now(),
      }));
    } catch { /* Storage full: the next save will try again with less. */ }
  }
  private restoreSession() {
    try {
      const saved = JSON.parse(localStorage.getItem(SESSION_KEY) || "null") as
        { queue: QueueItem[]; index: number; position: number } | null;
      if (!saved?.queue?.length || !saved.queue[saved.index]) return;
      // Kept songs that were still waiting covered another moment: the phone puts them again if needed.
      saved.queue = saved.queue.filter((t, i) => i <= saved.index || !isKept(t));
      const current = saved.queue[saved.index];
      // Near the end of the song: start the next one instead of its last seconds.
      const nearEnd = current.duration > 0 && saved.position > current.duration - 8;
      const index = nearEnd && saved.queue[saved.index + 1] ? saved.index + 1 : saved.index;
      const position = index === saved.index && !nearEnd ? saved.position : 0;
      this.resumeAt = { queueId: saved.queue[index].queueId, ms: position * 1000 };
      this.loadedId = "";
      this.update({ queue: saved.queue, index, position, playing: false, loading: false });
      this.syncQueue();
      this.scheduleContinuation();
    } catch { /* A damaged save is ignored. */ }
  }
  /** Second to start from on the next play of the restored song. */
  private resumeAt?: { queueId?: string; ms: number };
  get current() {
    return this.state.queue[this.state.index];
  }
  /** Songs waiting after the one that plays. */
  get ahead() {
    return Math.max(0, this.state.queue.length - 1 - this.state.index);
  }
  get nextTrack() {
    return this.state.queue[this.state.index + 1];
  }
  async init() {
    if (this.initialized) return;
    this.initialized = true;
    const restoreGeneration = this.generation;
    const mode = (await db.settings.get("mixMode"))?.value as
      MixMode | undefined;
    if (mode) this.update({ mode });
    if (!isNative) return;
    if (mode) await Audio.setAutoMixMode({ mode }).catch(() => {});
    await Audio.addListener("onPlaybackProgress", (e) => {
      if (this.current?.source === "youtube" && !this.state.error && this.accepts(e)) {
        const position = e.positionMs / 1000;
        // A tick sent before the seek reached the engine would pull the thumb back to the old spot.
        if (this.seekGuard) {
          if (Date.now() < this.seekGuard.until && Math.abs(position - this.seekGuard.to) > 1.5) return;
          this.seekGuard = undefined;
        }
        this.update({ position, ...(e.durationMs > 0 ? { duration: e.durationMs / 1000 } : {}) });
      }
    });
    await Audio.addListener("onPlaybackStateChanged", (e) => {
      this.externalResume(e);
      if (this.current?.source === "youtube" && !this.state.error && this.accepts(e))
        {
          this.waitingNetwork = !!e.waiting && !e.playing;
          this.update({ playing: e.playing, loading: e.loading || false });
        }
    });
    await Audio.addListener("onTrackEnded", (event) => {
      if (this.accepts(event ?? {}) && !this.state.error) void this.next(false);
    });
    await Audio.addListener("onSpotifyEngineState", (event) => {
      if (
        this.state.error || !this.accepts(event) || this.current?.source !== "spotify"
      ) return;
      this.waitingNetwork = !!event.waiting && !event.playing;
      this.update({
        playing: event.playing,
        loading: event.loading,
        position: event.positionMs / 1000,
      });
    });
    await Audio.addListener("onSpotifyEngineError", (event) => {
      if (
        !this.accepts(event) ||
        this.current?.source !== "spotify" ||
        (event.trackId && event.trackId !== this.current.id)
      )
        return;
      this.loadedId = "";
      // Spotify refused its own playback here: play the YouTube Music twin with MURMUR's engine
      // for now (no Spotify app needed), starting with this same song.
      if (event.code === "SPOTIFY_RETRY_YOUTUBE") {
        // A player that cannot start rests for a while; a single failing song plays its twin once.
        this.twinOnce = this.current.queueId ?? "";
        if (event.permanent !== false) restSpotify();
        this.update({ error: "", errorCode: "", loading: true, playing: false });
        void this.playCurrent();
        return;
      }
      // Any other failure of Spotify's player: the twin plays this song instead of silence.
      const queueId = this.current.queueId;
      if (queueId && this.twinOnce !== queueId) {
        this.twinOnce = queueId;
        this.update({ error: "", errorCode: "", loading: true, playing: false });
        void this.playCurrent();
        return;
      }
      this.update({
        playing: false,
        loading: false,
        error:
          event.message || "El motor integrado no pudo reproducir esta pista.",
        errorCode: event.code || "SPOTIFY_ENGINE_FAILED",
      });
    });
    await Audio.addListener("onNativeTrackChanged", (e) => {
      if (this.ignoreNative && Date.now() - this.pausedAt > 800) this.ignoreNative = false;
      const index = this.state.queue.findIndex((t) =>
        e.queueId ? t.queueId === e.queueId : t.id === e.id,
      );
      if (index >= 0 && !this.ignoreNative) {
        if (index === this.state.index && e.prepared !== false && this.state.error) return;
        this.generation++;
        this.waitingNetwork = false;
        this.clearLoadingTimer();
        const previous = this.current;
        const position = this.state.position;
        // Passed on from the notification, the headphones or the lock screen: that is a skip too.
        if (previous && previous.queueId !== this.state.queue[index].queueId)
          this.finished(previous, position, position < 30 && previous.duration > 45 && index > this.state.index);
        this.loadedId = e.prepared === false ? "" : e.id;
        this.loadedSource = this.state.queue[index].source;
        if (e.transport) this.spotifyTransport = e.transport;
        this.update({
          index,
          position: typeof e.positionMs === "number" && e.positionMs > 0 ? e.positionMs / 1000 : 0,
          duration: typeof e.durationMs === "number" && e.durationMs > 0 ? e.durationMs / 1000 : 0,
          error: "",
          errorCode: "",
          playing: e.playing ?? true,
          loading: e.loading ?? false,
          deviceName: e.transport === "integrated" ? "MURMUR · Integrado" : "",
        });
        this.scheduleContinuation();
        void this.bridgeUpcoming();
      }
    });
    await Audio.addListener("onTrackError", (event) => {
      if (this.current?.source !== "youtube" || !this.accepts(event)) return;
      if (event.trackId && event.trackId !== this.current.id) return;
      this.loadedId = "";
      const at = typeof event.positionMs === "number" ? { position: event.positionMs / 1000 } : {};
      const sounding = (this.state.playing || this.state.loading) && !this.retrying;
      // The kept song in the place of the chosen one failed as well: another one, or the chosen one says why.
      if (sounding && this.standIn?.entry && this.standIn.entry === this.current.queueId) {
        this.update(at);
        if (this.withoutSignal()) return;
      }
      // Blocked or removed upload: the same song from Spotify or another upload, else the next song.
      if (UNPLAYABLE.has(event.code)) {
        void this.replaceUnplayable(this.current, event.code, event.message, event.positionMs);
        return;
      }
      // The downloaded file is gone: the same song opens online by itself, once.
      if (event.code === "AUDIO_NOT_FOUND" && this.reopened !== this.current.queueId) {
        this.reopened = this.current.queueId ?? "";
        this.update({ errorCode: "AUDIO_NOT_FOUND", ...(typeof event.positionMs === "number" ? { position: event.positionMs / 1000 } : {}) });
        void this.playCurrent();
        return;
      }
      // Anything else that is not the connection: with more music waiting, another version or the next song.
      if (event.code !== "AUDIO_NETWORK" && this.nextTrack) {
        void this.replaceUnplayable(this.current, event.code, event.message, event.positionMs);
        return;
      }
      const fail = () => this.update({
        error:
          event.message || "No se pudo abrir el audio. Prueba otra versión.",
        errorCode: event.code || "AUDIO_PLAYBACK_FAILED",
        ...at,
        playing: false,
        loading: false,
      });
      // The signal did not come back: the music this phone keeps goes on in its place.
      if (event.code === "AUDIO_NETWORK" && sounding) {
        this.update(at);
        if (this.withoutSignal(() => { fail(); this.retryLater(event.code, true); })) return;
      }
      fail();
      this.retryLater(event.code, !sounding);
    });
    // A song still waiting turned out to be blocked: it changes source before its turn comes.
    await Audio.addListener("onAudioBlocked", (event) => {
      blockUpload(event.videoId, event.code);
      void this.replaceBlockedAhead();
    });
    await Audio.addListener("onQueueCovered", (event) => this.covered(event));
    if (typeof window !== "undefined") window.addEventListener("online", () => { this.toldAt = 0; });
    await Audio.addListener("onRequestNext", () => void this.next());
    await Audio.addListener("onRequestPrevious", () => void this.previous());
    await Audio.addListener("onCarModeChanged", (e) =>
      this.update({ carMode: e.connected }),
    );
    const native = await Audio.getState().catch(() => undefined);
    if (native?.track && restoreGeneration === this.generation && !this.current) {
      const restoredQueue = native.queue?.length
        ? native.queue
        : [native.track];
      const restoredIndex = Math.max(
        0,
        restoredQueue.findIndex((t) =>
          native.track?.queueId
            ? t.queueId === native.track.queueId
            : t.id === native.track?.id,
        ),
      );
      this.spotifyTransport = native.transport || "connect";
      this.loadedId = native.track.id;
      this.loadedSource = native.track.source;
      this.update({
        queue: restoredQueue,
        index: restoredIndex,
        position: native.positionMs / 1000,
        duration: native.durationMs > 0 ? native.durationMs / 1000 : 0,
        playing: native.playing,
        loading: native.loading || false,
      });
      this.scheduleContinuation();
    } else if (restoreGeneration === this.generation && !this.current) this.restoreSession();
    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") this.saveSession(); });
    this.poll = setInterval(() => {
      // A paused Spotify track in a hidden app has nothing to sync: skip the request (data and battery).
      const idle = !this.state.playing && !this.state.loading &&
        typeof document !== "undefined" && document.visibilityState === "hidden";
      if (this.current?.source === "spotify") { if (!idle) void this.pollSpotify(); }
      else if (this.state.loading && !this.ignoreNative) void this.reconcile();
    }, 2000);
    await Audio.setAutoMixMode({ mode: this.state.mode });
  }
  async playList(queue: QueueItem[], index = 0) {
    this.generation++;
    this.context++;
    this.round = 0;
    // What JAM guests added and has not played yet stays: it plays right after the new song,
    // whether the owner chose it by voice, a search or an album.
    const guests = this.state.queue.slice(this.state.index + 1).filter((t) => t.jamGuest);
    const fresh = queue.map((track) => ({ ...track, userQueued: undefined, reserve: undefined, queueId: crypto.randomUUID() }));
    this.update({
      queue: guests.length ? [...fresh.slice(0, index + 1), ...guests, ...fresh.slice(index + 1)] : fresh,
      index,
      position: 0,
      playing: false,
      shuffled: false,
      shuffleMode: "off",
      error: "",
      errorCode: "",
    });
    this.originalOrder = [];
    await this.playCurrent();
  }
  /** Files on this phone, by song (the library tells it): the queue may have been made before the download. */
  private downloaded: ReadonlyMap<string, string> = new Map();
  setDownloads(files: ReadonlyMap<string, string>) {
    this.downloaded = files;
    if (this.localUpcoming()) this.syncQueue();
  }
  /** The entry as it plays with its file: a downloaded song sounds from the phone, whatever its platform. */
  private local(entry: QueueItem): QueueItem {
    const path = this.downloaded.get(entry.id) ?? (entry.source === "spotify" ? entry.offlinePath : undefined);
    const videoId = videoIdFromPath(path);
    if (!path || !videoId || this.reopened === entry.queueId) return entry;
    if (entry.source === "spotify") return { ...bridged(entry, { videoId, title: entry.title, artist: entry.artist, duration: entry.duration }), offlinePath: path };
    // Another upload chosen for this entry is not the downloaded one.
    if (entry.offlinePath === path || (entry.videoId && entry.videoId !== videoId && !isBlocked(entry.videoId))) return entry;
    return { ...entry, offlinePath: path };
  }
  private localUpcoming() {
    const ending = this.state.duration > 0 && this.state.duration - this.state.position < 25;
    const from = this.state.index + (ending ? 2 : 1);
    let changed = false;
    const queue = this.state.queue.map((entry, i) => {
      if (i < from) return entry;
      // The file was removed: it plays online again.
      const gone = entry.source === "youtube" && entry.offlinePath && !this.downloaded.has(entry.id);
      const next = gone ? { ...entry, offlinePath: undefined } : this.local(entry);
      changed ||= next !== entry;
      return next;
    });
    if (changed) this.update({ queue });
    return changed;
  }
  /**
   * Gets the next songs ready. Without Spotify's player, its songs get their YouTube Music twin. With
   * it, what MURMUR added is shared between both platforms; what the listener chose stays as it is.
   */
  private async bridgeUpcoming(count = 4) {
    const localized = this.downloaded.size > 0 && this.localUpcoming();
    const generation = this.generation;
    const start = this.state.index + 1;
    // The next song may already be loading for the mix: it is left alone near the end of this one.
    const ending = this.state.duration > 0 && this.state.duration - this.state.position < 25;
    const upcoming = this.state.queue.slice(start + (ending ? 1 : 0), start + count);
    const viaYouTube = spotifyViaYouTube();
    const movable = (t: QueueItem) => !!(t.smart || t.continuation) && !t.userQueued && !t.jamGuest && !t.saved && !t.offlinePath && !t.platformSet;
    const wanted = viaYouTube ? upcoming.map(() => "youtube" as const)
      : shareOut(upcoming.map((t) => movable(t) ? undefined : t.source === "spotify" ? "spotify" : "youtube"));
    let changed = localized;
    for (const [i, entry] of upcoming.entries()) {
      if (!viaYouTube && !movable(entry)) continue;
      if (viaYouTube && entry.source !== "spotify") continue;
      let next: QueueItem | undefined = entry;
      if (entry.source !== wanted[i]) {
        if (wanted[i] === "spotify") next = await onSpotify(entry).catch(() => undefined);
        else {
          const twin = await youtubeTwin(entry).catch(() => undefined);
          next = twin && bridged(entry, twin);
        }
      }
      if (generation !== this.generation) return;
      const at = this.state.queue.findIndex((t) => t.queueId === entry.queueId);
      if (at <= this.state.index || this.state.queue[at].source !== entry.source) continue;
      // Settled once, so a song does not go back and forth while the queue advances.
      const queue = [...this.state.queue];
      queue[at] = { ...(next ?? entry), ...(viaYouTube ? {} : { platformSet: true }) };
      this.update({ queue });
      changed ||= !!next && next !== entry;
    }
    if (changed) this.syncQueue();
    // Opening the links ahead of time also tells which songs YouTube will refuse.
    prefetchAudio(this.state.queue.slice(this.state.index + 1, this.state.index + 4));
    void this.replaceBlockedAhead();
  }
  private replacingAhead = false;
  /** The next songs YouTube refuses get their other source now, so the change is never heard. */
  private async replaceBlockedAhead() {
    if (this.replacingAhead) return;
    this.replacingAhead = true;
    let changed = false;
    try {
      const start = this.state.index + 1;
      for (const entry of this.state.queue.slice(start, start + 4)) {
        // A kept song plays from the phone, whatever YouTube answers.
        if (entry.source !== "youtube" || entry.offlinePath || isKept(entry) || !isBlocked(entry.videoId)) continue;
        const other = await otherSource(entry, new Set(this.twinOnce === entry.queueId ? ["spotify"] : [])).catch(() => undefined);
        const at = this.state.queue.findIndex((t) => t.queueId === entry.queueId);
        if (!other || at <= this.state.index || this.state.queue[at].videoId !== entry.videoId) continue;
        const queue = [...this.state.queue];
        queue[at] = other;
        this.update({ queue });
        changed = true;
      }
    } finally { this.replacingAhead = false; }
    if (changed) this.syncQueue();
  }
  /** [quiet]: a song that had already stopped, tried again by itself. */
  async playCurrent(quiet = false) {
    let track = this.current;
    if (!track) {
      this.update({ playing: false, loading: false });
      return;
    }
    this.scheduleContinuation();
    const retry = this.state.errorCode === "AUDIO_NOT_FOUND"
      ? { refreshSource: true, positionMs: Math.round(this.state.position * 1000), offlinePath: undefined }
      : this.state.error ? { refreshSource: true, positionMs: Math.round(this.state.position * 1000) } : undefined;
    const generation = ++this.generation;
    this.waitingNetwork = false;
    this.ignoreNative = false;
    this.retrying = quiet;
    this.loadedId = "";
    this.clearLoadingTimer();
    // A kept song was chosen by nobody: it plays from the phone as it is and measures no tap.
    const kept = isKept(track) || (!!track.queueId && track.queueId === this.standIn?.entry);
    if (kept) this.selection.cancel();
    else this.selection.start(track.queueId, track.source);
    this.update({ loading: true, playing: false, error: "", errorCode: "" });
    try {
      if (!isNative)
        throw new Error(
          "La reproducción requiere la app Android. Puedes explorar y gestionar tu biblioteca aquí.",
        );
      if (!retry || !("offlinePath" in retry)) {
        const file = this.local(track);
        if (file !== track) {
          track = file;
          const queue = [...this.state.queue];
          queue[this.state.index] = track;
          this.update({ queue });
          if (!kept) this.selection.start(track.queueId, track.source);
        }
      }
      if (track.source === "spotify" && (spotifyViaYouTube() || this.twinOnce === track.queueId)) {
        // YouTube Music's twin first, then any other upload of the same song.
        const twin = (await youtubeTwin(track).catch(() => undefined)) ?? (await anotherVersion(track));
        if (generation !== this.generation) return;
        if (!twin)
          throw Object.assign(new Error("No encontré esta canción de Spotify en YouTube. Sigo con la siguiente."), { code: "SPOTIFY_NO_TWIN" });
        track = bridged(track, twin);
        const queue = [...this.state.queue];
        queue[this.state.index] = track;
        this.update({ queue });
      }
      // Refused before: straight to its other source, without waiting for YouTube to refuse it again.
      if (!kept && track.source === "youtube" && !track.offlinePath && isBlocked(track.videoId) && !this.triedFor(track).has(track.videoId!)) {
        const other = await otherSource(track, this.triedFor(track)).catch(() => undefined);
        if (generation !== this.generation) return;
        if (other) {
          track = other;
          const queue = [...this.state.queue];
          queue[this.state.index] = track;
          this.update({ queue });
          this.selection.start(track.queueId, track.source);
        }
      }
      if (track.source === "spotify") {
        // The native Spotify load switches and pauses the previous source atomically.
        if (generation !== this.generation) return;
        if (!track.spotifyUri)
          throw new Error("Esta canción no tiene un enlace de Spotify válido.");
        const device = await Auth.playSpotify({
          ...track,
          uri: track.spotifyUri,
        });
        if (generation !== this.generation || this.state.error) return;
        this.spotifyTransport = device?.transport || "connect";
        this.update({
          deviceName: device?.deviceName || "",
          playing: device?.playing ?? true,
          loading: device?.loading ?? false,
        });
      } else {
        if (
          this.loadedSource === "spotify" &&
          this.spotifyTransport !== "integrated"
        ) {
          void Auth.spotifyRequest({
            path: "/me/player/pause",
            method: "PUT",
          }).catch(() => {});
        }
        const resume = this.resumeAt && this.resumeAt.queueId === track.queueId && this.resumeAt.ms > 3000 ? this.resumeAt.ms : 0;
        this.resumeAt = undefined;
        const info = await Audio.extractAndPlay(retry ? { ...track, ...retry } : resume ? { ...track, startAtMs: resume } : track);
        if (generation !== this.generation || this.state.error) return;
        this.update({ deviceName: "" });
        const updated = {
          ...track,
          duration: info.duration || track.duration,
          description: info.description,
          chapters: parseChapters(
            info.description,
            info.duration || track.duration,
          ),
        };
        const queue = [...this.state.queue];
        queue[this.state.index] = updated;
        this.update({ queue, ...(info.duration > 0 ? { duration: info.duration } : {}) });
        this.update({
          playing: info.playing ?? true,
          loading: info.loading ?? false,
        });
      }
      if (generation === this.generation) {
        this.unplayableRun = 0;
        this.loadedId = track.id;
        this.loadedSource = track.source;
        this.update({
          ...(track.source === "spotify" &&
          this.spotifyTransport !== "integrated"
            ? { playing: true, loading: false }
            : {}),
        });
        this.syncQueue(true);
        void this.bridgeUpcoming();
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      const original = this.state.queue[this.state.index];
      const live = generation === this.generation && !this.state.error;
      // The kept song in the place of the chosen one does not open: another one, or the chosen one says why.
      if (live && original?.queueId && original.queueId === this.standIn?.entry) {
        const another = this.withoutSignal();
        if (another) return another;
      }
      // Spotify's player could not start this song (account signed out, a permission missing, no
      // Premium): play its YouTube Music twin instead of stopping, once per queue entry.
      if (generation === this.generation && original?.source === "spotify" && original.queueId &&
          this.twinOnce !== original.queueId && !spotifyViaYouTube()) {
        this.twinOnce = original.queueId;
        this.update({ error: "", errorCode: "" });
        void this.playCurrent(quiet);
        return;
      }
      const show = () => this.update({
        loading: false,
        playing: false,
        error: (error as Error).message,
        errorCode: code || "PLAYBACK_FAILED",
      });
      // Chosen without signal: the music this phone keeps plays first and the chosen song waits its turn.
      // A Spotify song only says that its YouTube copy was not found, also when nothing could be searched.
      const lost = live && !quiet && (code === "AUDIO_NETWORK" || (original?.source === "spotify" && !(await this.networkBrings())));
      // Another song was chosen while the phone was being asked: this failure is no longer anybody's.
      if (live && generation !== this.generation) return;
      if (lost && generation === this.generation && !this.state.error) {
        const other = this.withoutSignal(() => {
          if (code === "SPOTIFY_NO_TWIN" && this.skipUnplayable()) return;
          show();
          this.retryLater(code, true);
        });
        if (other) return other;
      }
      // A song with no playable version anywhere is skipped, so the music doesn't stop.
      if (generation === this.generation && code === "SPOTIFY_NO_TWIN" && this.skipUnplayable()) return;
      // YouTube refused it on opening: the same song from its other source, without asking anybody.
      if (generation === this.generation && !this.state.error && original?.source === "youtube" && code &&
          // Any other failure that is not the connection, with more music waiting: the same as in onTrackError.
          (UNPLAYABLE.has(code) || (code !== "AUDIO_NETWORK" && this.nextTrack))) {
        void this.replaceUnplayable(original, code, (error as Error).message);
        return;
      }
      if (live) show();
      this.retryLater(code, quiet);
    }
  }
  /** The song whose missing download was already opened online. */
  private reopened = "";
  /**
   * Thirty seconds and the song never started. With music waiting, silence is the worst answer:
   * a Spotify song plays its YouTube twin, a YouTube one another version, or else the next song.
   */
  private rescueStuck(): boolean {
    const track = this.current;
    if (!track || this.state.error || !isNative) return false;
    // Without signal neither another version nor the next song would open, but a kept one does.
    if (noSignal() || (track.queueId && track.queueId === this.standIn?.entry)) {
      // Already asked and still no answer, or a stopped song that is only tried again.
      if (this.retrying || (this.standIn && !this.standIn.entry)) return false;
      return !!this.withoutSignal(() => this.timedOut());
    }
    if (!this.nextTrack) return false;
    if (track.source === "spotify") {
      if (!track.queueId || this.twinOnce === track.queueId || spotifyViaYouTube()) return false;
      this.twinOnce = track.queueId;
      void this.playCurrent();
      return true;
    }
    void this.replaceUnplayable(track, "PLAYBACK_TIMEOUT");
    return true;
  }
  private retries = { queueId: "", times: 0 };
  /** No signal, or YouTube asking to wait: the song is tried again by itself instead of staying stopped. */
  private retryLater(code?: string, quiet = false) {
    const network = code === "AUDIO_NETWORK";
    if (!network && code !== "AUDIO_RATE_LIMIT") return;
    const queueId = this.current?.queueId ?? "";
    if (this.retries.queueId !== queueId) this.retries = { queueId, times: 0 };
    if (this.retries.times >= (network ? 20 : 3)) return;
    const generation = this.generation;
    const wait = network ? 15_000 : 30_000 * 2 ** this.retries.times;
    this.retries.times++;
    setTimeout(() => {
      if (generation === this.generation && this.state.errorCode === code && this.current?.queueId === queueId) void this.playCurrent(quiet);
    }, wait);
  }
  /** Songs skipped in a row because no version could play: stops after a few to avoid a loop. */
  private unplayableRun = 0;
  private skipUnplayable() {
    if (++this.unplayableRun > 4) { this.unplayableRun = 0; return false; }
    this.update({ loading: true, error: "", errorCode: "" });
    void this.next(false);
    return true;
  }
  /**
   * The phone changed its own queue because the signal went away (a kept song goes next, or one that
   * waited and is whole goes first) or came back (it takes the kept song out). This queue mirrors it;
   * what plays is not touched.
   */
  private covered({ afterQueueId, afterId, add = [], remove = [], start }: QueueCovered) {
    const { queue, index } = this.state;
    const current = queue[index];
    if (!current) return;
    // The signal is back: the song goes on, and losing it again is another story.
    if (!add.length) { this.toldAt = 0; this.cut = ""; }
    const head = queue.slice(0, index + 1);
    // The screen already moved on from that song: only what was taken out still counts.
    const late = !!afterQueueId && head.some((t) => t !== current && t.queueId === afterQueueId);
    const fresh = late ? [] : add
      .filter((t) => t.queueId && !head.some((h) => h.queueId === t.queueId))
      // One that was already waiting only changes its place.
      .map((t) => queue.find((own) => own.queueId === t.queueId) ?? { ...t, tags: t.tags ?? [] });
    const gone = new Set([...remove, ...fresh.map((t) => t.queueId)]);
    const rest = queue.slice(index + 1).filter((t) => !gone.has(t.queueId) && !(isKept(t) && fresh.some(isKept)));
    const entry = rest.findIndex((t) => !!afterQueueId && t.queueId === afterQueueId);
    const song = entry < 0 && afterQueueId !== current.queueId && !!afterId && afterId !== current.id
      ? rest.findIndex((t) => t.id === afterId) : -1;
    rest.splice(Math.max(entry, song) + 1, 0, ...fresh);
    // It stopped for lack of signal, or will: whatever comes after it is not a skip.
    if (!late && (start || fresh.some((t) => isAgain(t) && t.id === current.id))) this.cut = current.queueId ?? "";
    const next = [...head, ...rest];
    if (next.length === queue.length && next.every((t, i) => t === queue[i])) return;
    this.update({ queue: next });
    this.syncQueue();
  }
  /**
   * The current song does not open without signal: one this phone keeps plays in its place and the
   * song waits right after it. Without [giveUp] only the kept song that failed is changed for another.
   * Undefined when it does not apply, for example while this phone follows somebody else's JAM.
   */
  private withoutSignal(giveUp?: () => void): Promise<void> | undefined {
    const current = this.current;
    if (!isNative || remote || !current?.queueId) return;
    const { index } = this.state;
    const queue = [...this.state.queue];
    let position = this.state.position;
    let stand = this.standIn;
    if (stand?.entry === current.queueId) {
      const { chosen, follows } = stand;
      // The chosen song comes back to its place, and a kept one that was already waiting to its own.
      queue.splice(index, 1);
      if (follows) queue.splice(Math.max(index, queue.findIndex((t) => t.queueId === follows)) + 1, 0, current);
      const at = queue.findIndex((t, i) => i >= index && t.queueId === chosen);
      if (at < 0) { this.standIn = undefined; return; }
      queue.splice(index, 0, ...queue.splice(at, 1));
      // It did sound for a while: this is another failure, not the same one going round.
      if (position > 5) stand.tries = 0;
      stand.failed.push(...idsOf(current));
      stand.entry = stand.follows = undefined;
      position = stand.position;
    } else if (giveUp) {
      stand = { chosen: current.queueId, title: current.edits?.title || current.title, position, giveUp, tries: 0, failed: [] };
      this.standIn = stand;
    } else return;
    this.generation++;
    this.clearLoadingTimer();
    this.update({ queue, position, loading: true, playing: false, error: "", errorCode: "" });
    return this.bringKept(stand);
  }
  private async bringKept(stand: StandIn): Promise<void> {
    const generation = this.generation;
    const failed = (t: QueueItem) => idsOf(t).some((id) => stand.failed.includes(id));
    const found: { track?: QueueItem; moved?: boolean } = stand.tries < KEPT_TRIES
      ? await this.askKept(this.state.queue.slice(this.state.index + 1).filter((t) => !failed(t)), stand.failed) : {};
    // Paused, or something else chosen meanwhile.
    if (generation !== this.generation) {
      if (this.standIn === stand && !stand.entry) this.standIn = undefined;
      return;
    }
    if (!found.track || failed(found.track)) {
      this.standIn = undefined;
      return stand.giveUp();
    }
    stand.tries++;
    const { queue, index } = this.state;
    const at = found.moved ? queue.findIndex((t, i) => i > index && t.queueId === found.track!.queueId) : -1;
    const kept = at < 0 ? this.asKept(found.track) : queue[at];
    stand.follows = at < 0 ? undefined : queue[at - 1].queueId;
    stand.entry = kept.queueId;
    const next = queue.filter((_, i) => i !== at);
    next.splice(index, 0, kept);
    this.update({ queue: next, position: 0 });
    await this.playCurrent();
    if (this.current?.queueId !== stand.entry || this.state.error || !(this.state.playing || this.state.loading)) return;
    if (this.toldAt && (noSignal() || Date.now() - this.toldAt < 600_000)) return;
    this.toldAt = Date.now();
    tell(`${noSignal() ? "Sin señal" : "La conexión no responde"}: suena tu música guardada. “${stand.title}” queda como siguiente.`);
  }
  /** A song that plays without signal, from the ones waiting or from the reserve; empty if there is none. */
  private async askKept(waiting: QueueItem[], failed: string[] = []): Promise<{ track?: QueueItem; moved?: boolean }> {
    try {
      return await Audio.pickKept({
        waiting: waiting.slice(0, 100).map(({ description: _d, chapters: _c, customArtwork: _a, ...t }) => t),
        recent: this.recentIds(failed),
      });
    } catch { return {}; }
  }
  private asKept(track: QueueItem): QueueItem {
    return { ...track, tags: track.tags ?? [], reserve: true, platformSet: true, queueId: "kept-" + crypto.randomUUID() };
  }
  /** Ids of what was heard, oldest first, ending with the current song and [last]. */
  private recentIds(last: string[]) {
    const { queue, index } = this.state;
    const ids = [...queue.slice(0, index).flatMap(idsOf), ...this.heard, ...idsOf(queue[index]), ...last];
    return [...new Set(ids.reverse())].slice(0, RECENT).reverse();
  }
  /** What already failed for the song that plays: "spotify" and the uploads tried. */
  private tried = { queueId: "", sources: new Set<string>() };
  private triedFor(track: QueueItem) {
    const queueId = track.queueId ?? "";
    if (!queueId || this.tried.queueId !== queueId) this.tried = { queueId, sources: new Set() };
    // Its Spotify recording already failed here: this is the YouTube copy.
    if (this.twinOnce && this.twinOnce === queueId) this.tried.sources.add("spotify");
    return this.tried.sources;
  }
  /** The same song from its other source (Spotify, or another upload) when YouTube refuses it; otherwise the next song. */
  private async replaceUnplayable(track: QueueItem, code = "AUDIO_UNAVAILABLE", message = "", positionMs = 0) {
    const generation = this.generation;
    // With YouTube limiting this connection another upload would fail too, and the upload is fine.
    const limited = code === "AUDIO_RATE_LIMIT";
    if (!limited && UNPLAYABLE.has(code)) blockUpload(track.videoId, code);
    this.update({ loading: true, playing: false, error: "", errorCode: "" });
    const other = await otherSource(track, this.triedFor(track), limited).catch(() => undefined);
    if (generation !== this.generation || this.current?.queueId !== track.queueId) return;
    if (!other) {
      if (limited) {
        this.update({ loading: false, error: message || "YouTube limitó las solicitudes de audio. Lo intento otra vez en un momento.", errorCode: code });
        this.retryLater(code);
      }
      else if (!this.skipUnplayable()) this.update({ loading: false, error: "No encontré otra versión que se pueda reproducir.", errorCode: "AUDIO_UNAVAILABLE" });
      return;
    }
    const queue = [...this.state.queue];
    queue[this.state.index] = other;
    // The same recording goes on at the second where it stopped.
    if (other.source === "youtube" && positionMs > 15_000) this.resumeAt = { queueId: other.queueId, ms: positionMs };
    this.update({ queue });
    await this.playCurrent();
  }
  /** Changes only when a new list starts, so a late continuation never lands in another context. */
  private context = 0;
  private extending?: Promise<void>;
  /** Turned off by tests and by "pause at the end of this song". */
  continueAutomatically = true;
  private continuationTimer?: ReturnType<typeof setTimeout>;
  /** Blocks added to this list: they alternate what they follow (continuation.ts). */
  private round = 0;
  /** Searches in a row that found almost nothing: no connection, or a song nobody knows. */
  private dry = 0;
  /** A few seconds after a song starts, so finding more music never competes with starting this one. */
  private scheduleContinuation(delay = 4000) {
    if (delay === 4000) this.dry = 0;
    clearTimeout(this.continuationTimer);
    this.continuationTimer = setTimeout(() => { this.continuationTimer = undefined; void this.ensureContinuation(); }, delay);
  }
  private noted = new Set<string>();
  /** A song of MURMUR's counts as suggested when its turn is near, not when it enters a long queue. */
  private noteSuggested() {
    const near = this.state.queue.slice(this.state.index + 1, this.state.index + 1 + SUGGESTED_AHEAD)
      .filter((t) => (t.smart || t.continuation) && !isAgain(t) && !this.noted.has(t.queueId ?? t.id));
    if (!near.length) return;
    if (this.noted.size > 1000) this.noted.clear();
    near.forEach((t) => this.noted.add(t.queueId ?? t.id));
    rememberSuggested(near);
  }
  /**
   * What the endless queue adds next. A mood the listener asked for ("pon algo triste") goes on;
   * with the presenter talking in blocks and "cambiar de ambiente" on, each block is a new mood;
   * otherwise songs related to what played.
   */
  private async nextBlock(): Promise<QueueItem[]> {
    const { queue, index } = this.state;
    // While a JAM guest's song or a kept one plays, the mood is still the one of the owner's music around it.
    const aside = (t?: QueueItem) => !!t?.jamGuest || isKept(t);
    const current = aside(this.current)
      ? queue.slice(0, index).reverse().find((t) => !aside(t))
        ?? (isKept(this.current) ? queue.slice(index + 1).find((t) => !aside(t)) : undefined) ?? this.current
      : this.current;
    const asked = current?.moodAsked ? moodByKey(current.moodKey) : undefined;
    if (asked) {
      const picks = await moodPicks(asked, this.state.queue, CONTINUE_BATCH, true).catch(() => []);
      if (picks.length) return picks;
    } else {
      const prefs = await Audio.voicePrefs().catch(() => undefined);
      const every = prefs?.every ?? 1;
      // Mood blocks only go on when what plays already comes from a mood: after a song the listener
      // chose (a search, a voice request, an album), the endless queue follows that song instead.
      if (prefs?.presenter && every > 1 && prefs.moods !== false && current?.moodKey) {
        const last = [...this.state.queue].reverse().find((t) => t.moodKey)?.moodKey;
        const picks = await moodPicks(nextMood(last), this.state.queue, Math.max(every, CONTINUE_BATCH), false).catch(() => []);
        if (picks.length) return picks;
      }
    }
    return continuationPicks(this.state.queue, this.current, CONTINUE_BATCH, undefined, [], this.round++, this.dry > 0);
  }
  /**
   * "La música no se detiene": keeps at least QUEUE_MIN songs waiting, one block after another,
   * never repeating a song that is already in the queue. Resolves when the first block is in.
   */
  ensureContinuation(rounds = 5): Promise<void> | undefined {
    if (!isNative || !this.continueAutomatically || this.extending || !this.current) return this.extending;
    if (this.ahead >= QUEUE_REFILL) return;
    const context = this.context;
    let added = 0;
    this.extending = (async () => {
      const found = await this.nextBlock();
      if (context !== this.context) return;
      // Somebody may have queued the same song while this block was being looked for.
      const waiting = new Set(this.state.queue.map(songKey));
      const picks = found.filter((t) => !waiting.has(songKey(t)));
      if (!picks.length) return;
      added = picks.length;
      this.update({ queue: [...this.state.queue, ...picks.map((t) => ({ ...t, queueId: crypto.randomUUID() }))] });
      this.syncQueue();
      void this.bridgeUpcoming();
    })().catch(() => {}).finally(() => {
      this.extending = undefined;
      if (context !== this.context) return this.scheduleContinuation();
      const before = this.dry;
      this.dry = added >= 4 ? 0 : before + 1;
      // Found almost nothing: once more right away, accepting songs suggested lately, then with time.
      if (this.dry < 2 && rounds > 1) void this.ensureContinuation(rounds - 1);
      else if (this.dry && this.dry < 5 && this.ahead < QUEUE_MIN) this.scheduleContinuation(15_000 * 2 ** this.dry);
    });
    return this.extending;
  }
  /**
   * Queues a track right after the current one and after everything the user already queued,
   * so several additions play in the order they were added (like "Añadir a la cola" elsewhere).
   */
  enqueue(tracks: QueueItem | QueueItem[]) {
    const added = (Array.isArray(tracks) ? tracks : [tracks])
      .map((track) => ({ ...track, queueId: crypto.randomUUID(), userQueued: true, reserve: undefined }));
    if (!added.length) return;
    const queue = [...this.state.queue];
    if (!queue.length) {
      this.update({ queue: added, index: 0 });
      return;
    }
    let at = this.state.index + 1;
    // Also after a song that waits for the signal, but before a kept one: what somebody asks for goes first.
    for (let i = at; i < queue.length && (queue[i].userQueued || this.held(queue[i])); i++)
      if (!isKept(queue[i])) at = i + 1;
    queue.splice(at, 0, ...added);
    this.update({ queue });
    this.syncQueue();
  }
  reorder(queue: QueueItem[]) {
    const used = new Set<string>();
    queue = queue.map((track) => {
      if (track.queueId) {
        used.add(track.queueId);
        return track;
      }
      const old = this.state.queue.find(
        (entry) =>
          entry.id === track.id && entry.queueId && !used.has(entry.queueId),
      );
      const key = old?.queueId || crypto.randomUUID();
      used.add(key);
      return { ...track, queueId: key };
    });
    const current = this.current;
    const id = current?.queueId;
    this.update({
      queue,
      index: Math.max(
        0,
        queue.findIndex((t) => (id ? t.queueId === id : t.id === current?.id)),
      ),
    });
    this.syncQueue();
  }
  async playQueueEntry(queueId: string) {
    const index = this.state.queue.findIndex((t) => t.queueId === queueId);
    if (index < 0) return;
    if (this.current)
      void recordListening(this.current, this.state.position, this.passed(this.current, true)).catch(
        () => {},
      );
    const [tapped, ...after] = this.state.queue.slice(index);
    // What JAM guests asked for and has not played yet is not lost: it goes right after.
    // Neither is what the listener added by hand. Everything else before it goes, and new music comes in.
    const kept = this.passedOver(index);
    this.update({
      // Tapped by the listener: from here on it is their choice, and what comes next follows it.
      queue: [tapped.smart || tapped.continuation || tapped.reserve
        ? { ...tapped, smart: undefined, continuation: undefined, reserve: undefined } : tapped, ...kept, ...after],
      index: 0,
      position: 0,
      error: "",
      errorCode: "",
    });
    await this.playCurrent();
  }
  /** Between the song that plays and the one tapped: only what somebody added (the owner or the JAM). */
  private passedOver(at: number) {
    return this.state.queue.slice(this.state.index + 1, Math.max(at, this.state.index + 1)).filter((t) => t.jamGuest || t.userQueued);
  }
  /**
   * A DJ of the JAM plays a song right now; it teaches nothing about the owner. With [discard] (a tap
   * on the queue) the songs before it leave, as with the owner's tap, except the ones somebody added.
   * A song just found in a search jumps to the front and the rest waits.
   */
  playNow(queueId: string, discard = false): boolean {
    const { queue, index, playing, loading } = this.state;
    const at = queue.findIndex((t) => t.queueId === queueId);
    if (at < 0) return false;
    if (at === index) {
      if (!playing && !loading) void this.toggle();
      return true;
    }
    const previous = this.current;
    if (previous) this.finished(previous, this.state.position, false);
    const kept = discard && at > index ? new Set(this.passedOver(at)) : undefined;
    const rest = queue.filter((t, i) => i !== at && !(kept && i > index && i < at && !kept.has(t)));
    const here = at < index ? index - 1 : index;
    rest.splice(here + 1, 0, queue[at]);
    this.update({ queue: rest, index: here + 1, position: 0, error: "", errorCode: "" });
    void this.playCurrent();
    return true;
  }
  /** MURMUR's own songs skipped one after another: what it was adding is not what the owner wants now. */
  private skipRun = 0;
  /** Leaving a kept song, or one the lost signal cut short, says nothing about whether it is liked. */
  private passed(track: QueueItem, skipped: boolean) {
    return skipped && !isKept(track) && !(this.cut && this.cut === track.queueId);
  }
  private finished(track: QueueItem, seconds: number, skipped: boolean) {
    skipped = this.passed(track, skipped);
    this.cut = "";
    const recorded = recordListening(track, seconds, skipped).catch(() => {});
    // The platform of a kept song was not a choice.
    if (!isKept(track)) notePlatform(track.source === "spotify" ? "spotify" : "youtube", seconds);
    const own = (track.smart || track.continuation) && !track.userQueued && !track.jamGuest;
    if (!own || seconds >= 30) { this.skipRun = 0; return; }
    if (!skipped || ++this.skipRun < 2) return;
    this.skipRun = 0;
    // Other songs from here on, once these skips are in the history the curator reads.
    void recorded.then(() => setTimeout(() => {
      if (this.state.queue.slice(this.state.index + 1).some((t) => t.continuation && !t.userQueued && !t.moodAsked))
        void this.freshSelection();
    }, 1500));
  }
  async next(skipped = true) {
    const previous = this.current;
    const position = this.state.position;
    if (previous) this.finished(previous, position, skipped);
    // End of the queue: wait for the continuation instead of stopping.
    if (!this.nextTrack) {
      const generation = this.generation;
      await this.ensureContinuation();
      // Nothing yet: once more, accepting songs heard lately.
      if (!this.nextTrack && generation === this.generation) { this.dry ||= 1; await this.ensureContinuation(); }
      // Without signal nothing new turns up: a song this phone keeps.
      if (!this.nextTrack && generation === this.generation && isNative && !remote && noSignal()) {
        const { track } = await this.askKept([]);
        if (track && !this.nextTrack && generation === this.generation)
          this.update({ queue: [...this.state.queue, this.asKept(track)] });
      }
      // Somebody chose, paused or changed the song meanwhile.
      if (generation !== this.generation) return;
    }
    if (!this.nextTrack) return this.pause();
    this.update({ index: this.state.index + 1, position: 0, error: "", errorCode: "" });
    await this.playCurrent();
  }
  /**
   * A swipe towards «anterior»: the song before this one, or nothing. Unlike the button it never restarts
   * the song playing. Returns false when there is none.
   */
  previousSong(): boolean {
    if (this.state.index <= 0) return false;
    this.update({ index: this.state.index - 1, position: 0, error: "", errorCode: "" });
    void this.playCurrent().catch(() => {});
    return true;
  }
  async previous() {
    if (this.state.position > 3 && !this.state.loading) return this.seek(0);
    if (this.state.index === 0) return this.seek(0);
    this.update({ index: this.state.index - 1, position: 0, error: "", errorCode: "" });
    await this.playCurrent();
  }
  async pause() {
    const generation = ++this.generation;
    const remoteSpotify = this.loadedSource === "spotify" && this.spotifyTransport !== "integrated";
    this.ignoreNative = true;
    this.pausedAt = Date.now();
    this.clearLoadingTimer();
    this.selection.cancel();
    // Paused while a song that was already playing waits for the signal: play goes on at the same
    // second. One still opening is opened again, from where it was going to start.
    const ms = Math.round(this.state.position * 1000);
    if (this.state.loading && !(ms > 3000 && this.loadedId && this.loadedId === this.current?.id)) {
      this.loadedId = "";
      if (ms > 3000) this.resumeAt = { queueId: this.current?.queueId, ms };
    }
    this.update({ playing: false, loading: false });
    try {
      if (isNative) {
        await Audio.pause();
        if (generation === this.generation && remoteSpotify)
          await Auth.spotifyRequest({
            path: "/me/player/pause",
            method: "PUT",
          });
      }
    } catch (error) {
      if (generation === this.generation && !this.state.error)
        this.update({ error: (error as Error).message });
    }
  }
  async refreshNativeState() {
    if (!isNative) return;
    const generation = this.generation;
    const native = await Audio.getState().catch(() => undefined);
    if (!native?.track || generation !== this.generation) return;
    const isIt = (t: QueueItem) =>
      native.track?.queueId
        ? t.queueId === native.track.queueId
        : t.id === native.track?.id;
    const index = this.state.queue.findIndex(isIt);
    // During an explicit load the service may still be finishing playback of the outgoing entry. A song
    // that only waits for the signal is not one: the phone may have gone on with a kept song meanwhile.
    if (this.state.loading && !this.waitingNetwork && index !== this.state.index) return;
    if (!native.playing && !native.loading) return;
    // The screen was asleep when the phone changed the queue by itself: the good queue is the phone's.
    // In somebody else's JAM this phone follows the host instead.
    const adopted = index < 0 && !remote ? native.queue ?? [] : undefined;
    const at = adopted ? adopted.findIndex(isIt) : index;
    if (at < 0) return;
    this.ignoreNative = false;
    this.loadedId = native.track.id;
    this.loadedSource = native.track.source;
    if (adopted || at !== this.state.index) this.waitingNetwork = false;
    if (adopted) this.spotifyTransport = native.transport || "connect";
    this.update({
      ...(adopted ? { queue: adopted, error: "", errorCode: "" } : {}),
      index: at,
      position: native.positionMs / 1000,
      ...(native.durationMs > 0 ? { duration: native.durationMs / 1000 } : {}),
      playing: native.playing,
      loading: native.loading ?? false,
    });
    if (adopted) this.scheduleContinuation();
  }
  private async reconcile() {
    const generation = this.generation;
    const native = await Audio.getState().catch(() => undefined);
    if (!native || generation !== this.generation || this.ignoreNative || this.state.error) return;
    if (
      native.track &&
      (native.track.queueId
        ? native.track.queueId === this.current?.queueId
        : native.track.id === this.current?.id)
    )
      this.update({
        playing: native.playing,
        loading: native.loading ?? false,
        position: native.positionMs / 1000,
        ...(native.durationMs > 0 ? { duration: native.durationMs / 1000 } : {}),
      });
  }
  async toggle() {
    const generation = this.generation;
    try {
      if (this.state.playing || this.state.loading) return await this.pause();
      if (!isNative || this.state.error || this.loadedId !== this.current?.id)
        return await this.playCurrent();
      this.ignoreNative = false;
      if (this.current?.source === "spotify")
        await Auth.spotifyRequest({ path: "/me/player/play", method: "PUT" });
      else await Audio.resume();
      if (generation === this.generation && !this.state.error)
        this.update({ playing: true, loading: false, error: "", errorCode: "" });
    } catch (e) {
      if (generation !== this.generation || this.state.error) return;
      this.update({
        error: (e as Error).message,
        loading: false,
        playing: false,
      });
    }
  }
  async seek(seconds: number) {
    if (!isNative || !this.current) return;
    const length = this.state.duration || this.current.duration || seconds;
    const position = Math.max(0, Math.min(seconds, length));
    this.seekGuard = { to: position, until: Date.now() + 1500 };
    this.update({ position });
    clearTimeout(this.seekTimer);
    this.finishSeek?.();
    const generation = this.generation;
    return new Promise<void>((resolve, reject) => {
      this.finishSeek = resolve;
      this.seekTimer = setTimeout(() => {
        this.finishSeek = undefined;
        if (generation !== this.generation) {
          resolve();
          return;
        }
        const operation =
          this.current?.source === "youtube"
            ? Audio.seekTo({ positionMs: position * 1000 })
            : Auth.spotifyRequest({
                path:
                  "/me/player/seek?position_ms=" + Math.round(position * 1000),
                method: "PUT",
              });
        void operation.then(() => resolve(), reject);
      }, 80);
    });
  }
  async setMode(mode: MixMode) {
    this.update({ mode });
    if (isNative) await Audio.setAutoMixMode({ mode });
    await db.settings.put({ key: "mixMode", value: mode });
  }
  async mixNow() {
    if (!this.nextTrack) return;
    if (this.state.mode === "off" || this.current?.source !== "youtube" ||
        this.nextTrack.source !== "youtube" || !isNative) {
      await this.next();
      return;
    }
    await Audio.triggerManualMix();
  }
  private async pollSpotify() {
    if (this.polling || this.ignoreNative || this.state.error) return;
    this.polling = true;
    const generation = this.generation;
    try {
      const { data } = await Auth.spotifyRequest({ path: "/me/player" });
      if (generation !== this.generation || this.ignoreNative || this.state.error || !data?.item)
        return;
      if (this.current?.spotifyUri !== data.item.uri) return;
      this.update({
        position: (data.progress_ms || 0) / 1000,
        deviceName: data.device?.name || this.state.deviceName,
        playing: data.is_playing,
        ...(typeof data.loading === "boolean"
          ? { loading: data.loading }
          : data.is_playing
            ? { loading: false }
            : {}),
      });
      if (
        this.current &&
        this.current.duration > 0 &&
        data.is_playing && this.current.duration - this.state.position <= 2 &&
        this.spotifyTransport !== "integrated" &&
        this.nextTrack
      )
        await this.next(false);
    } catch {
      /* Poll failures must not corrupt queue or invent playback. */
    } finally {
      this.polling = false;
    }
  }
}
const engine = new AudioOrchestrator();

/**
 * Somebody else's player seen through this one. While you are in a JAM the music plays on another
 * phone, but the app has a single player: what it shows and what its buttons do is that phone's.
 */
export interface PlayerRemote {
  view(): PlayerState;
  playList(queue: QueueItem[], index?: number): Promise<void>;
  enqueue(tracks: QueueItem | QueueItem[]): void;
  toggle(): Promise<void>;
  pause(): Promise<void>;
  playCurrent(): Promise<void>;
  next(): Promise<void>;
  previous(): Promise<void>;
  previousSong(): boolean;
  seek(seconds: number): Promise<void>;
  playQueueEntry(queueId: string): Promise<void>;
  reorderUpcoming(ids: string[]): void;
  mixNow(): Promise<void>;
  cycleShuffle(): Promise<string>;
}
let remote: PlayerRemote | undefined;
const watchers = new Set<() => void>();
export const remoteChanged = () => watchers.forEach((l) => l());
export function setRemote(next: PlayerRemote | undefined) {
  remote = next;
  remoteChanged();
}
/** This phone's own music, also while a JAM is on screen. */
export const ownPlayer = engine;

const shownState = () => (remote ? remote.view() : engine.getSnapshot());
const subscribeShown = (listener: () => void) => {
  const off = engine.subscribe(listener);
  watchers.add(listener);
  return () => { off(); watchers.delete(listener); };
};
const bound = new Map<unknown, unknown>();
/**
 * What the screens, the voice and the gestures use. The engine never goes through here: its own
 * calls (a song that ends, the notification) always mean this phone's music.
 */
export const player = new Proxy(engine, {
  get(target, key) {
    if (key === "getSnapshot") return shownState;
    if (key === "subscribe") return subscribeShown;
    if (remote) {
      const state = remote.view();
      if (key === "current") return state.queue[state.index];
      if (key === "nextTrack") return state.queue[state.index + 1];
      if (key === "ahead") return Math.max(0, state.queue.length - 1 - state.index);
      if (key === "autoUpcoming") return () => false;
      if (key in remote) return remote[key as keyof PlayerRemote].bind(remote);
    }
    const value = Reflect.get(target, key, target);
    if (typeof value !== "function") return value;
    if (!bound.has(value)) bound.set(value, value.bind(target));
    return bound.get(value);
  },
  set: (target, key, value) => Reflect.set(target, key, value, target),
});
