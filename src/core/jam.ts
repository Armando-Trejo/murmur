import { Audio, Auth, isNative, Jam, type JamRequest } from "../native";
import type { PluginListenerHandle } from "@capacitor/core";
import { player } from "./AudioOrchestrator";
import type { QueueItem } from "./types";
import { parseFanUpload, unknownArtist } from "./FanUploadParser";
import { getLyrics, spotifyTrack } from "./DiscoveryEngine";
import { songKey } from "./blendMixes";
import { correctedSearch, rankSearch } from "./jamSearch";
import { shareLinks } from "./share";
import { readSongLink, songFromLink } from "./songLink";

/**
 * JAM: guests scan a QR and, from their browser (no MURMUR needed, on any network), search, paste
 * links, add and order songs in this phone's queue, read the lyrics and keep the song for themselves. Their songs carry `jamGuest`, so they never teach the owner's taste
 * unless the owner saves or likes them (DiscoveryEngine.recordListening, tasteGuard).
 */
/** `dj`: the owner let this guest pause, skip, put songs first and play one right away. */
export interface JamGuest { id: string; name: string; added: number; lastSeen: number; dj?: boolean }
export interface JamSession { url: string; localUrl?: string; online: boolean; startedAt: number; guests: JamGuest[] }

const VIDEO = /^[A-Za-z0-9_-]{11}$/;
const MAX_ADDS = 25; // per guest, every 10 minutes
const MAX_DJ_ADDS = 80;
const clean = (text: unknown, max = 200) => (typeof text === "string" ? text.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, max) : "");

let session: JamSession | undefined;
let listeners: PluginListenerHandle[] = [];
let unsubscribe: (() => void) | undefined;
let publishTimer: ReturnType<typeof setTimeout> | undefined;
/** What the guests last got over the internet. */
let sent = { body: "", position: 0, at: 0 };
let lastLocal = 0;
/** Songs shown to guests: they add one by its key, so a guest can not slip anything else in. */
const offered = new Map<string, QueueItem>();
const bursts = new Map<string, number[]>();
const adds = new Map<string, number[]>();
const watchers = new Set<() => void>();

export const jamSession = () => session;
export function onJamChange(fn: () => void) { watchers.add(fn); return () => { watchers.delete(fn); }; }
const changed = () => watchers.forEach((fn) => fn());

/** Who is asking: the id and name the guest's browser keeps ("id|name"). */
function guestOf(request: JamRequest): { id: string; name: string } {
  const [id = "", name = ""] = request.guest.split("|");
  const safeId = /^[a-z0-9]{6,24}$/i.test(id) ? id : "ip" + request.ip.replace(/\D/g, "").slice(-6);
  let readable = name;
  try { readable = decodeURIComponent(name); } catch { /* as it came */ }
  return { id: safeId, name: clean(readable, 24) || "Invitado" };
}

function seen(guest: { id: string; name: string }) {
  if (!session) return;
  const known = session.guests.find((g) => g.id === guest.id);
  // A new object each time, so the owner's panel redraws (useSyncExternalStore compares references).
  const isNew = !known;
  session = {
    ...session,
    guests: known
      ? session.guests.map((g) => (g.id === guest.id ? { ...g, name: guest.name, lastSeen: Date.now() } : g))
      : [...session.guests, { ...guest, added: 0, lastSeen: Date.now() }],
  };
  if (isNew || known?.name !== guest.name) changed();
}

/** A queue entry as the guest page shows it (no local paths, nothing private). */
const shown = (t: QueueItem) => ({
  queueId: t.queueId, title: t.title, artist: t.artist, duration: Math.round(t.duration || 0),
  album: t.album || undefined, artworkUrl: /^https:/.test(t.artworkUrl ?? "") ? t.artworkUrl : undefined, source: t.source,
  guest: t.jamGuest?.name, guestId: t.jamGuest?.id,
});

function snapshot() {
  const state = player.getSnapshot();
  const current = state.queue[state.index];
  return {
    active: true,
    playing: state.playing,
    position: Math.round(state.position),
    duration: Math.round(state.duration || current?.duration || 0),
    current: current ? shown(current) : null,
    upcoming: state.queue.slice(state.index + 1, state.index + 51).map(shown),
    guests: session?.guests.length ?? 0,
    // A DJ's tap plays the song: the page only offers it when the app knows how.
    play: 1,
    // It can also move the song to another second.
    seek: 1,
    djs: session?.guests.filter((g) => g.dj).map((g) => g.id) ?? [],
    at: Date.now(),
  };
}

/**
 * The phone's own page gets every change, clock included. Over the internet only what matters
 * travels: another song, the queue, pause, a jump; guests move the clock themselves in between.
 */
function publish(now = false) {
  const send = () => {
    clearTimeout(publishTimer);
    publishTimer = undefined;
    if (!session) return;
    const state = snapshot();
    const at = Date.now();
    const body = JSON.stringify({ ...state, at: 0, position: 0 });
    const expected = sent.position + (state.playing ? (at - sent.at) / 1000 : 0);
    const relay = body !== sent.body || Math.abs(state.position - expected) > 3 || at - sent.at > 20_000;
    if (relay) sent = { body, position: state.position, at };
    lastLocal = at;
    void Jam.publish({ state: JSON.stringify(state), relay }).catch(() => {});
  };
  // Android slows the timers of a hidden app down to one a minute: never wait for one there.
  const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
  if (now || (hidden && Date.now() - lastLocal > 300)) send();
  else publishTimer ??= setTimeout(send, 350);
}

const tidy = (t: QueueItem): QueueItem => {
  if (t.source !== "youtube") return t;
  const parsed = parseFanUpload(t.title);
  const artist = parsed.candidateArtist ?? (unknownArtist.test(t.artist) ? "YouTube" : t.artist);
  return { ...t, title: parsed.title.replace(/\s*[([][^)\]]*[)\]]/g, "").trim() || t.title, artist };
};
function offer(tracks: QueueItem[]) {
  return tracks.map((t) => {
    offered.delete(t.id);
    offered.set(t.id, t);
    if (offered.size > 1500) offered.delete(offered.keys().next().value!);
    return { key: t.id, title: t.title, artist: t.artist, album: t.album, duration: Math.round(t.duration || 0), artworkUrl: t.artworkUrl, source: t.source };
  });
}

async function search(query: string): Promise<{ results: ReturnType<typeof offer>; link?: boolean; error?: string }> {
  const link = readSongLink(query);
  if (link) {
    if (link === "list") return { results: [], error: "Ese enlace es de una lista, un álbum o un artista. Pega el enlace de una canción." };
    if (link === "short") return { results: [], error: "Ese enlace corto no se puede leer aquí. Ábrelo y copia el que empieza con open.spotify.com." };
    if (link === "other") return { results: [], error: "Solo se pueden usar enlaces de canciones de Spotify o YouTube." };
    const track = await songFromLink(link).catch(() => undefined);
    return track ? { results: offer([tidy(track)]), link: true } : { results: [], error: "No se pudo abrir ese enlace. Prueba a buscar la canción por su nombre." };
  }
  const q = clean(query, 120);
  if (q.length < 2) return { results: [] };
  // YouTube's videos understand vague requests ("intro 2 de naruto"); Spotify and YouTube Music bring
  // the clean recordings. `rankSearch` puts what was asked for first.
  const onSpotify = (text: string) => Auth.spotifyRequest({ path: "/search?type=track&limit=10&q=" + encodeURIComponent(text) })
    .then((r) => ((r.data?.tracks?.items ?? []) as { id?: string }[]).filter((t) => t?.id).map(spotifyTrack)).catch(() => [] as QueueItem[]);
  const [videos, spotify, music] = await Promise.all([
    Audio.searchYouTube({ query: q }).then((r) => r.tracks).catch(() => [] as QueueItem[]),
    onSpotify(q),
    Auth.youtubeSongs({ query: q }).then((r) => r.songs).catch(() => []),
  ]);
  const songs = music.filter((s) => VIDEO.test(s.videoId)).map((s): QueueItem => ({
    id: "yt:" + s.videoId, videoId: s.videoId, source: "youtube", title: s.title, artist: s.artist, album: s.album,
    duration: s.duration, artworkUrl: s.artworkUrl, tags: [],
  }));
  // A misspelt name can leave the song itself out of Spotify: ask again, written properly.
  const again = spotify.length ? correctedSearch(q, spotify, songs) : undefined;
  const better = again ? await Promise.race([onSpotify(again), new Promise<QueueItem[]>((done) => setTimeout(() => done([]), 2500))]) : [];
  return { results: offer(rankSearch(q, {
    videos: videos.filter((t) => VIDEO.test(t.videoId ?? "") && (!t.duration || t.duration <= 900)),
    spotify: [...better, ...spotify], songs,
  })) };
}

/** Lyrics and links of a song, looked up once however many guests ask. */
const extras = new Map<string, Promise<unknown>>();
function once<T>(key: string, make: () => Promise<T>): Promise<T> {
  const known = extras.get(key) as Promise<T> | undefined;
  if (known) return known;
  const made = make();
  extras.set(key, made);
  made.catch(() => extras.delete(key));
  if (extras.size > 80) extras.delete(extras.keys().next().value!);
  return made;
}
const queued = (queueId: string) => {
  const { queue, index } = player.getSnapshot();
  return queueId ? queue.find((t) => t.queueId === queueId) : queue[index];
};

/** A tap that reaches the app later than this (the phone was asleep) no longer cuts the music. */
const PLAY_WITHIN = 15_000;
const NOT_DJ = "Solo los DJ de la JAM pueden hacer esto. Pídele al anfitrión que te haga DJ.";
const isDj = (id: string) => !!session?.guests.find((g) => g.id === id)?.dj;

/** The owner turns a guest into a DJ (pause, skip, put songs first, play one now) or back. */
export function setGuestDj(id: string, dj: boolean) {
  if (!session) return;
  session = { ...session, guests: session.guests.map((g) => (g.id === id ? { ...g, dj } : g)) };
  changed();
  publish(true);
}

async function handle(request: JamRequest): Promise<{ status: number; body: unknown }> {
  const guest = guestOf(request);
  seen(guest);
  const recentAsks = (bursts.get(guest.id) ?? []).filter((at) => Date.now() - at < 10_000);
  if (recentAsks.length > 40) return { status: 429, body: { error: "Vas muy rápido. Espera unos segundos." } };
  bursts.set(guest.id, [...recentAsks, Date.now()]);
  const body = (() => { try { return request.body ? JSON.parse(request.body) : {}; } catch { return {}; } })();
  switch (request.name) {
    case "hello":
      changed();
      return { status: 200, body: { ok: true, name: guest.name, now: Date.now() } };
    case "search":
      return { status: 200, body: await search(request.params.q ?? "") };
    case "lyrics": {
      const track = queued(clean(request.params.id, 60));
      if (!track) return { status: 400, body: { error: "Esa canción ya no está en la cola." } };
      const found = await once("lyrics:" + track.id, () => getLyrics(track));
      return { status: 200, body: { id: track.queueId, timed: found.timed.slice(0, 400), plain: found.plain.slice(0, 9000), instrumental: !!found.instrumental, source: found.source } };
    }
    case "links": {
      const track = queued(clean(request.params.id, 60));
      if (!track) return { status: 400, body: { error: "Esa canción ya no está en la cola." } };
      return { status: 200, body: { id: track.queueId, links: (await once("links:" + track.id, () => shareLinks(track))).map(({ platform, url }) => ({ platform, url })) } };
    }
    case "add": {
      const song = offered.get(clean(body.key, 80));
      if (!song) return { status: 400, body: { error: "Busca esa canción otra vez y añádela." } };
      const now = Date.now();
      const recent = (adds.get(guest.id) ?? []).filter((at) => now - at < 10 * 60_000);
      const dj = isDj(guest.id);
      if (recent.length >= (dj ? MAX_DJ_ADDS : MAX_ADDS)) return { status: 429, body: { error: "Ya añadiste muchas canciones. Espera unos minutos." } };
      const state = player.getSnapshot();
      const wanted = body.play === true;
      if (wanted && !dj) return { status: 403, body: { error: NOT_DJ } };
      // Held back while the phone slept: the moment passed, so it waits its turn as the next song.
      const play = wanted && now - request.at < PLAY_WITHIN;
      const waiting = state.queue.slice(state.index).find((t) => t.id === song.id || songKey(t) === songKey(song));
      if (waiting) {
        if (play) { player.playNow(waiting.queueId!); publish(true); return { status: 200, body: { ok: true, playing: true } }; }
        return { status: 200, body: { ok: true, already: true } };
      }
      adds.set(guest.id, [...recent, now]);
      const track: QueueItem = { ...song, tags: [], jamGuest: guest };
      // A DJ can put it first, right after the song that is playing, or play it this very moment.
      if (!state.queue.length) void player.playList([{ ...track }]);
      else if (dj && (wanted || body.next === true)) {
        const queueId = crypto.randomUUID();
        const queue = [...state.queue];
        queue.splice(state.index + 1, 0, { ...track, queueId, userQueued: true });
        player.reorder(queue);
        if (play) player.playNow(queueId);
      } else player.enqueue(track);
      if (session) session = { ...session, guests: session.guests.map((g) => (g.id === guest.id ? { ...g, added: g.added + 1 } : g)) };
      changed();
      publish(true);
      return { status: 200, body: { ok: true, ...(play ? { playing: true } : {}) } };
    }
    case "play": {
      if (!isDj(guest.id)) return { status: 403, body: { error: NOT_DJ } };
      if (Date.now() - request.at >= PLAY_WITHIN) return { status: 409, body: { error: "El teléfono tardó en responder. Tócala otra vez." } };
      const queueId = clean(body.queueId, 60);
      if (!queueId || !player.playNow(queueId, true)) return { status: 400, body: { error: "Esa canción ya no está en la cola." } };
      publish(true);
      return { status: 200, body: { ok: true, playing: true } };
    }
    case "move": {
      const queueId = clean(body.queueId, 60);
      const to = Number(body.to);
      const state = player.getSnapshot();
      const upcoming = state.queue.slice(state.index + 1);
      const from = upcoming.findIndex((t) => t.queueId === queueId);
      if (from < 0 || !Number.isInteger(to) || to < 0 || to >= upcoming.length) return { status: 400, body: { error: "Esa canción ya no está en la cola." } };
      // What plays next is a DJ's call.
      if ((to === 0 || from === 0) && !isDj(guest.id)) return { status: 403, body: { error: NOT_DJ } };
      const [item] = upcoming.splice(from, 1);
      upcoming.splice(to, 0, item);
      player.reorder([...state.queue.slice(0, state.index + 1), ...upcoming]);
      publish(true);
      return { status: 200, body: { ok: true } };
    }
    case "remove": {
      const queueId = clean(body.queueId, 60);
      const state = player.getSnapshot();
      const at = state.queue.findIndex((t, i) => i > state.index && t.queueId === queueId);
      // A guest only takes out what a guest added; the owner's songs stay.
      if (at < 0 || !state.queue[at].jamGuest) return { status: 403, body: { error: "Solo puedes quitar canciones que añadió la JAM." } };
      player.reorder(state.queue.filter((_, i) => i !== at));
      publish(true);
      return { status: 200, body: { ok: true } };
    }
    case "control": {
      if (!isDj(guest.id)) return { status: 403, body: { error: NOT_DJ } };
      // Held back by Android while the phone slept: JamPlugin already did it natively.
      if (Date.now() - request.at > 3500) return { status: 200, body: { ok: true } };
      const action = clean(body.action, 12);
      if (action === "toggle") await player.toggle();
      else if (action === "next") await player.next();
      else if (action === "previous") await player.previous();
      else if (action === "seek" && Number.isFinite(body.position)) await player.seek(Math.max(0, body.position));
      else return { status: 400, body: { error: "Acción desconocida" } };
      publish(true);
      return { status: 200, body: { ok: true } };
    }
    default:
      return { status: 404, body: { error: "No encontrado" } };
  }
}

export async function startJam(): Promise<JamSession> {
  if (!isNative) throw new Error("El JAM funciona en la app de MURMUR para Android.");
  const started = await Jam.start();
  if (!session) {
    session = { url: started.url!, localUrl: started.localUrl, online: started.online, startedAt: Date.now(), guests: [] };
    listeners = await Promise.all([
      Jam.addListener("jamRequest", (request) => {
        void handle(request)
          .catch(() => ({ status: 500, body: { error: "Algo falló en MURMUR. Intenta de nuevo." } }))
          .then(({ status, body }) => Jam.respond({ id: request.id, status, body: JSON.stringify(body) }).catch(() => {}));
      }),
      Jam.addListener("jamOnline", ({ online }) => { if (session && session.online !== online) { session = { ...session, online }; changed(); } }),
      // "Terminar JAM" in the notification.
      Audio.addListener("onJamEnd", () => void stopJam()),
    ]);
    unsubscribe = player.subscribe(() => publish());
  } else session = { ...session, url: started.url!, localUrl: started.localUrl, online: started.online };
  sent = { body: "", position: 0, at: 0 };
  publish(true);
  changed();
  return session;
}

/** The local address changes when the phone moves to another Wi-Fi or turns its hotspot on. */
export async function refreshJamAddress() {
  if (!session) return;
  const found = await Jam.address().catch(() => undefined);
  if (!session || !found?.url) return;
  if (found.online === session.online && found.localUrl === session.localUrl) return;
  session = { ...session, online: found.online, localUrl: found.localUrl };
  changed();
}

export async function stopJam() {
  await Jam.stop().catch(() => {});
  await Promise.all(listeners.map((l) => l.remove().catch(() => {})));
  listeners = [];
  unsubscribe?.();
  unsubscribe = undefined;
  clearTimeout(publishTimer);
  publishTimer = undefined;
  session = undefined;
  adds.clear();
  bursts.clear();
  offered.clear();
  extras.clear();
  changed();
}
