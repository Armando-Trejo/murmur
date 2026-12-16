import { Auth, isNative } from "../native";
import { db } from "./db";
import { creditedArtists } from "../components/ArtistProfile";
import { rememberTwin, twinScore, youtubeTwin } from "./spotifyBridge";
import { unwrapSpotifyTrack } from "./SpotifyLibrary";
import type { QueueItem } from "./types";

/**
 * Spotify and YouTube Music side by side. What the owner picks plays from where it was picked; what
 * MURMUR adds by itself is shared between both, so the two accounts keep learning the same taste.
 */
export type Balance = "balanced" | "spotify" | "youtube";
export type Platform = "spotify" | "youtube";
const BALANCE_KEY = "murmur.platformBalance";
const PLAYED_KEY = "murmur.platformPlays";

export function platformBalance(): Balance {
  const value = typeof localStorage === "undefined" ? null : localStorage.getItem(BALANCE_KEY);
  return value === "spotify" || value === "youtube" ? value : "balanced";
}
export function setPlatformBalance(value: Balance) { localStorage.setItem(BALANCE_KEY, value); }

interface Plays { spotify: number; youtube: number; last?: Platform }
function plays(): Plays {
  try { return { spotify: 0, youtube: 0, ...JSON.parse(localStorage.getItem(PLAYED_KEY) || "{}") }; }
  catch { return { spotify: 0, youtube: 0 }; }
}
/** Counts a song heard, whoever chose it: an evening of YouTube searches is then evened out. */
export function notePlatform(source: Platform, seconds: number) {
  if (seconds < 30) return;
  try {
    const p = plays();
    p[source] += 1;
    p.last = source;
    // Only the difference matters, and only up to a few songs, or one long day would tilt a week.
    const floor = Math.min(p.spotify, p.youtube);
    p.spotify = Math.min(6, p.spotify - floor);
    p.youtube = Math.min(6, p.youtube - floor);
    localStorage.setItem(PLAYED_KEY, JSON.stringify(p));
  } catch { /* no storage */ }
}

/**
 * Where each of the next songs should play. Two in a row from the same place when both are even:
 * fewer changes of engine, and YouTube's own mix between songs still happens.
 */
export function shareOut(fixed: (Platform | undefined)[], start: Plays = plays(), balance = platformBalance()): Platform[] {
  let { spotify, youtube } = start;
  let last: Platform = start.last ?? "youtube";
  return fixed.map((given) => {
    const pick: Platform = given ?? (balance !== "balanced" ? balance
      : Math.abs(spotify - youtube) >= 2 ? (spotify < youtube ? "spotify" : "youtube") : last);
    if (pick === "spotify") spotify++; else youtube++;
    last = pick;
    return pick;
  });
}

const memory = new Map<string, QueueItem | null>();
/** The same recording on Spotify, remembered on the phone (null: there is no safe match). */
export async function spotifyTwin(track: QueueItem): Promise<QueueItem | undefined> {
  if (!isNative || !track.videoId) return;
  const key = "sptwin:v1:" + track.videoId;
  if (!memory.has(key)) {
    const cached = await db.settings.get(key).catch(() => undefined);
    if (cached) memory.set(key, cached.value as QueueItem | null);
  }
  if (memory.has(key)) return memory.get(key) ?? undefined;
  const artist = creditedArtists(track.artist)[0] ?? track.artist;
  const title = track.title.replace(/\s*[([](?:official|oficial|video|audio|lyric|letra|feat|ft|con)[^)\]]*[)\]]/gi, "").trim();
  const { data } = await Auth.spotifyRequest({ path: "/search?type=track&limit=10&q=" + encodeURIComponent(`${title} ${artist}`) });
  let best: QueueItem | undefined;
  let score = 0;
  for (const item of ((data?.tracks?.items ?? []) as unknown[]).map(unwrapSpotifyTrack)) {
    if (!item?.spotifyUri) continue;
    const s = twinScore({ ...track, title }, { videoId: item.id, title: item.title, artist: item.artist, duration: item.duration });
    if (s > score) { score = s; best = item; }
  }
  const twin = score >= 0.78 ? best! : null;
  memory.set(key, twin);
  await db.settings.put({ key, value: twin }).catch(() => {});
  return twin ?? undefined;
}

/** The queue entry playing the Spotify recording: Spotify's identity, MURMUR's place in the queue. */
export async function onSpotify(track: QueueItem): Promise<QueueItem | undefined> {
  const twin = await spotifyTwin(track).catch(() => undefined);
  if (!twin || !track.videoId) return undefined;
  // If Spotify's player fails, the song it came from is the way back.
  rememberTwin(twin.id, { videoId: track.videoId, title: track.title, artist: track.artist, duration: track.duration, artworkUrl: track.artworkUrl });
  const { queueId, smart, continuation, pickedBy, firstTime, moodKey, moodAsked } = track;
  return { ...twin, artworkUrl: twin.artworkUrl || track.artworkUrl, saved: track.saved, queueId, smart, continuation, pickedBy, firstTime, moodKey, moodAsked };
}

/**
 * The heart, on both accounts: the same song is saved in Spotify and liked in YouTube Music, so each
 * one learns it even when it was heard on the other. Returns where it was done.
 */
export async function syncLike(track: QueueItem, liked: boolean, on: { spotify?: boolean; youtube?: boolean }): Promise<string[]> {
  if (!isNative) return [];
  const spotify = async () => {
    const uri = track.spotifyUri ?? (await spotifyTwin(track))?.spotifyUri;
    if (!uri) return false;
    await Auth.spotifyRequest({ path: "/me/library?uris=" + encodeURIComponent(uri), method: liked ? "PUT" : "DELETE" });
    return true;
  };
  const youtube = async () => {
    const videoId = track.videoId ?? (track.source === "spotify" ? (await youtubeTwin(track))?.videoId : undefined);
    return !!videoId && (await Auth.youtubeLike({ videoId, liked })).done;
  };
  const [a, b] = await Promise.all([on.spotify ? spotify().catch(() => false) : false, on.youtube ? youtube().catch(() => false) : false]);
  return [a && "Spotify", b && "YouTube Music"].filter((x): x is string => !!x);
}
