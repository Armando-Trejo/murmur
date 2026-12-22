import { Audio, Auth, isNative } from "../native";
import { isBlocked } from "./blockedUploads";
import { db } from "./db";
import { normalize, parseFanUpload } from "./FanUploadParser";
import { similarity } from "./SourceResolver";
import { creditedArtists } from "../components/ArtistProfile";
import type { QueueItem } from "./types";

/**
 * Spotify refuses audio keys to librespot on many accounts, so Premium accounts play through
 * Spotify's own Web player inside MURMUR. Free accounts (and any song that player cannot start)
 * play the YouTube Music twin through MURMUR's own engine: same title, same artist, length within a
 * few seconds. MURMUR never depends on the Spotify app.
 */
export interface YouTubeSong {
  videoId: string;
  title: string;
  artist: string;
  album?: string;
  duration: number;
  artworkUrl?: string;
}

const VIA_KEY = "murmur.spotifyVia";
/**
 * Spotify songs play through their YouTube Music twin unless Spotify's own player was chosen
 * ("spotify"), automatically for Premium accounts or in Opciones.
 */
export const spotifyViaYouTube = () => typeof localStorage === "undefined" || localStorage.getItem(VIA_KEY) !== "spotify" || spotifyResting();
const REST_KEY = "murmur.spotifyRest";
const spotifyResting = (now = Date.now()) => Number(localStorage.getItem(REST_KEY) || 0) > now;
/**
 * Spotify's player could not start: the twins play for a while and then Spotify is tried again. It
 * used to be forever, so one bad moment left every Spotify song playing from YouTube.
 */
export function restSpotify(minutes = 30) {
  try { localStorage.setItem(REST_KEY, String(Date.now() + minutes * 60_000)); } catch { /* ignore */ }
}
export function setSpotifyViaYouTube(value: boolean) {
  localStorage.removeItem(REST_KEY);
  if (value) localStorage.removeItem(VIA_KEY);
  else localStorage.setItem(VIA_KEY, "spotify");
}

// Version 2: earlier versions moved to YouTube for good after any failure, so the choice is made once more.
const ROUTE_SET = "murmur.spotifyRouteSet2";
/** True once the person (or the first automatic choice) settled how Spotify sounds. */
export const spotifyRouteSettled = () => typeof localStorage !== "undefined" && localStorage.getItem(ROUTE_SET) === "1";
export function settleSpotifyRoute() {
  try { localStorage.setItem(ROUTE_SET, "1"); } catch { /* ignore */ }
}

/**
 * The first time a Spotify account is verified, Premium accounts play Spotify itself inside MURMUR
 * (the official Web player in MURMUR's own WebView: no Spotify app, works with the screen off).
 * Free accounts, or a phone without the permission for that player, keep the YouTube Music twin.
 * A choice made in Opciones is never overridden.
 */
export async function chooseSpotifyRoute(
  status: { spotify?: boolean; spotifyWebAuthorized?: boolean },
  product: () => Promise<string | undefined>,
  useWebPlayer: () => Promise<unknown>,
): Promise<"spotify" | "youtube" | undefined> {
  if (!status.spotify || spotifyRouteSettled()) return undefined;
  const plan = await product().catch(() => undefined);
  if (!plan) return undefined; // offline or unknown: decide next time
  if (plan === "premium" && status.spotifyWebAuthorized) {
    await useWebPlayer();
    setSpotifyViaYouTube(false);
    settleSpotifyRoute();
    return "spotify";
  }
  setSpotifyViaYouTube(true);
  settleSpotifyRoute();
  return "youtube";
}

const cleanTitle = (title: string) =>
  title
    .replace(/\s*[([](?:feat|ft|with|con)\.?\s[^)\]]*[)\]]/gi, "")
    .replace(/\s+-\s+(?:remaster(?:ed)?|\d{4} remaster|live|en vivo|radio edit|single version)[^-]*$/i, "")
    .replace(/\s*[([][^)\]]*(?:remaster|version|versión)[^)\]]*[)\]]/gi, "")
    .trim();

/** 0..1: how surely a YouTube Music song is the same recording as the Spotify track. */
export function twinScore(track: Pick<QueueItem, "title" | "artist" | "duration">, song: YouTubeSong) {
  const title = similarity(cleanTitle(track.title), cleanTitle(song.title));
  const wanted = creditedArtists(track.artist).map(normalize);
  const got = creditedArtists(song.artist).map(normalize);
  const artist = wanted.some((a) => got.includes(a)) ? 1 : Math.max(0, ...wanted.flatMap((a) => got.map((b) => similarity(a, b))));
  let length = 0.6;
  if (track.duration > 0 && song.duration > 0) {
    const gap = Math.abs(track.duration - song.duration);
    length = gap <= 3 ? 1 : gap <= 8 ? 0.8 : gap <= 20 ? 0.4 : 0;
  }
  // Live or alternate cuts the Spotify title does not ask for are a different recording.
  const unwanted = /\b(live|en vivo|cover|karaoke|remix|instrumental|sped up|slowed)\b/i;
  const penalty = unwanted.test(song.title) && !unwanted.test(track.title) ? 0.35 : 0;
  return Math.max(0, title * 0.45 + artist * 0.35 + length * 0.2 - penalty);
}

export function pickTwin(track: Pick<QueueItem, "title" | "artist" | "duration">, songs: YouTubeSong[]) {
  let best: YouTubeSong | undefined;
  let score = 0;
  for (const song of songs) {
    const s = twinScore(track, song);
    if (s > score) { score = s; best = song; }
  }
  return score >= 0.72 ? best : undefined;
}

const memory = new Map<string, YouTubeSong | null>();

/** A twin already known (the YouTube song a Spotify entry came from). */
export function rememberTwin(id: string, song: YouTubeSong) {
  if (!memory.get(id)) memory.set(id, song);
}

/** YouTube Music twin of a Spotify track, cached on the device (null means "no safe match"). */
export async function youtubeTwin(track: QueueItem): Promise<YouTubeSong | undefined> {
  if (!isNative) return;
  const usable = (song?: YouTubeSong | null) => !isBlocked(song?.videoId);
  if (memory.has(track.id) && usable(memory.get(track.id))) return memory.get(track.id) ?? undefined;
  const key = "twin:v1:" + track.id;
  const cached = await db.settings.get(key);
  if (cached && usable(cached.value as YouTubeSong | null)) {
    memory.set(track.id, cached.value as YouTubeSong | null);
    return (cached.value as YouTubeSong | null) ?? undefined;
  }
  const query = [cleanTitle(track.title), creditedArtists(track.artist)[0] ?? track.artist].filter(Boolean).join(" ");
  const { songs } = await Auth.youtubeSongs({ query });
  const twin = pickTwin(track, (songs ?? []).filter(usable)) ?? null;
  memory.set(track.id, twin);
  await db.settings.put({ key, value: twin }).catch(() => {});
  return twin ?? undefined;
}

/**
 * The queue entry played from YouTube Music: same queue identity and Spotify metadata, YouTube
 * audio. `bridged` keeps the Spotify origin for the UI and for switching back later.
 */
export function bridged(track: QueueItem, twin: YouTubeSong): QueueItem {
  return {
    ...track,
    source: "youtube",
    videoId: twin.videoId,
    duration: track.duration || twin.duration,
    artworkUrl: track.artworkUrl || twin.artworkUrl,
    bridgedFrom: "spotify",
  };
}

/**
 * The same song when nobody knows who plays it: same title, same length, and a title of more than one
 * word. Many songs are called «Beretta»: the next song is better than somebody else's.
 */
export function sameUnsigned(track: Pick<QueueItem, "title" | "duration">, song: Pick<QueueItem, "title" | "duration">) {
  return normalize(track.title).includes(" ") && track.duration > 0 && Math.abs(track.duration - song.duration) <= 2 &&
    similarity(track.title, song.title) >= 0.9;
}

/**
 * Any YouTube upload of the same song (YouTube Music song, official video, lyric video), for when
 * YouTube Music has no twin of a Spotify track or its copy is blocked here. `exclude` skips the
 * uploads that already failed. Stricter than nothing, looser than the twin: 0.6.
 */
export async function anotherVersion(track: Pick<QueueItem, "title" | "artist" | "duration">, exclude: (videoId: string) => boolean = isBlocked): Promise<YouTubeSong | undefined> {
  if (!isNative) return;
  const query = [cleanTitle(track.title), creditedArtists(track.artist)[0] ?? track.artist].filter(Boolean).join(" ");
  const [songs, videos] = await Promise.allSettled([Auth.youtubeSongs({ query }), Audio.searchYouTube({ query })]);
  // Without signal nobody knows whether there is another version: the song waits instead of being skipped.
  if (songs.status === "rejected" && videos.status === "rejected" &&
      [songs.reason, videos.reason].some((e) => /^(NETWORK_ERROR|AUDIO_NETWORK)$/.test(e?.code ?? "")))
    throw Object.assign(new Error("Sin conexión. La canción sigue en cuanto vuelva la señal."), { code: "AUDIO_NETWORK" });
  const candidates: (YouTubeSong & { said?: string })[] = [
    ...(songs.status === "fulfilled" ? songs.value.songs ?? [] : []),
    ...(videos.status === "fulfilled" ? videos.value.tracks ?? [] : []).flatMap((video) => {
      if (!video.videoId) return [];
      const parsed = parseFanUpload(video.title);
      return [{ videoId: video.videoId, title: parsed.title || video.title, artist: parsed.candidateArtist ?? video.channelTitle ?? video.artist,
        said: video.title + " " + (video.channelTitle ?? ""),
        duration: video.duration, artworkUrl: video.artworkUrl }];
    }),
  ].filter((song) => song.videoId && !exclude(song.videoId));
  if (!track.artist) return candidates.find((song) => sameUnsigned(track, song));
  let best: YouTubeSong | undefined;
  let score = 0;
  // Same title and length by somebody else is another song: the artist has to be named somewhere.
  const tight = (text: string) => normalize(text).replace(/\s+/g, "");
  const wanted = creditedArtists(track.artist);
  const theirs = (song: YouTubeSong & { said?: string }) => wanted.some((name) => tight(song.artist + " " + (song.said ?? "")).includes(tight(name)) ||
    creditedArtists(song.artist).some((got) => similarity(got, name) >= 0.7));
  for (const song of candidates.filter(theirs)) {
    const s = twinScore(track, song);
    if (s > score) { score = s; best = song; }
  }
  return score >= 0.6 ? best : undefined;
}
