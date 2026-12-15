import { Auth, isNative } from "../native";
import { db } from "./db";
import { normalize, unknownArtist } from "./FanUploadParser";
import { creditedArtists } from "../components/ArtistProfile";
import { songKey } from "./blendMixes";
import { unwrapSpotifyTrack } from "./SpotifyLibrary";
import { judgeHistory } from "./tasteGuard";
import type { HistoryEntry, QueueItem } from "./types";

/**
 * One taste out of two platforms. Spotify's favourites, YouTube Music's history and what is heard in
 * MURMUR weigh artists in very different numbers, so each one is scaled to 0..1 first and then
 * averaged: an artist loved on both comes first, one loved on a single platform still counts.
 * Around them, the artists close to the favourites (up to half a point): that ring is where new
 * music comes from, instead of "popular everywhere".
 */
export interface Taste {
  at: number;
  /** Artists the owner listens to: 0..1. */
  artists: Record<string, number>;
  /** Artists close to them that the owner does not listen to yet: 0..0.5. */
  near: Record<string, number>;
  /** How each key is written. */
  names: Record<string, string>;
  /** Songs already heard on Spotify or YouTube Music outside MURMUR (songKey). */
  heard: string[];
}
const KEY = "taste:v2";
const FRESH_MS = 20 * 3_600_000;
const empty = (): Taste => ({ at: 0, artists: {}, near: {}, names: {}, heard: [] });

/** Empty for an upload whose artist nobody knows: "artista por identificar" is not a taste. */
export const artistKey = (artist: string) => unknownArtist.test(artist.trim()) ? "" : normalize(creditedArtists(artist)[0] ?? artist);
const settle = <T,>(p: Promise<T>) => p.catch(() => undefined);

type Weights = Map<string, number>;
const add = (map: Weights, key: string, value: number) => { if (key) map.set(key, (map.get(key) ?? 0) + value); };

/** Scales a platform to 0..1. The square root keeps one obsession from hiding everything else. */
export function scaled(weights: Weights): Weights {
  const top = Math.max(0, ...weights.values());
  return top <= 0 ? new Map() : new Map([...weights].filter(([, w]) => w > 0).map(([k, w]) => [k, Math.sqrt(w / top)]));
}
/** The platforms' average, leaning to the one where the artist is strongest. */
export function blendPlatforms(platforms: Weights[]): Record<string, number> {
  const used = platforms.filter((p) => p.size);
  const out: Record<string, number> = {};
  for (const key of new Set(used.flatMap((p) => [...p.keys()]))) {
    const values = used.map((p) => p.get(key) ?? 0);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    out[key] = Math.min(1, 0.5 * mean + 0.5 * Math.max(...values));
  }
  return out;
}

async function fromSpotify(names: Map<string, string>, heard: Set<string>): Promise<Weights> {
  const weights: Weights = new Map();
  const terms = [["short_term", 1.2], ["medium_term", 1], ["long_term", 0.7]] as const;
  await Promise.all(terms.map(async ([term, weight]) => {
    const [artists, tracks] = await Promise.all([
      settle(Auth.spotifyRequest({ path: `/me/top/artists?time_range=${term}&limit=50` })),
      settle(Auth.spotifyRequest({ path: `/me/top/tracks?time_range=${term}&limit=50` })),
    ]);
    (artists?.data?.items ?? []).forEach((a: { name?: string }, i: number) => {
      const key = artistKey(a?.name ?? "");
      if (key) names.set(key, a.name!);
      add(weights, key, weight * (1 - i / 60) * 3);
    });
    (tracks?.data?.items ?? []).map(unwrapSpotifyTrack).forEach((t: QueueItem | undefined, i: number) => {
      if (!t) return;
      heard.add(songKey(t));
      names.set(artistKey(t.artist), creditedArtists(t.artist)[0] ?? t.artist);
      add(weights, artistKey(t.artist), weight * (1 - i / 60));
    });
  }));
  return weights;
}
async function fromYouTube(names: Map<string, string>, heard: Set<string>): Promise<Weights> {
  const weights: Weights = new Map();
  const shelves = (await settle(Auth.youtubeHistory()))?.shelves ?? [];
  shelves.flatMap((s) => s.items).forEach((item, i) => {
    const track = item.track;
    if (!track || track.artist === "YouTube Music") return;
    heard.add(songKey(track));
    names.set(artistKey(track.artist), creditedArtists(track.artist)[0] ?? track.artist);
    add(weights, artistKey(track.artist), 1 / (1 + i / 120));
  });
  return weights;
}
function fromMurmur(history: HistoryEntry[], library: QueueItem[], names: Map<string, string>, now: number) {
  const here: Weights = new Map();
  const spotify: Weights = new Map();
  const youtube: Weights = new Map();
  const byId = new Map(library.map((t) => [t.id, t]));
  for (const entry of judgeHistory(history, library, { now }).trusted) {
    const track = byId.get(entry.trackId);
    if (!track) continue;
    const recency = 1 / (1 + Math.max(0, now - entry.at) / (42 * 86_400_000));
    // What MURMUR put on by itself says less than what the owner chose, or it would feed on itself.
    const own = entry.by === "murmur" ? 0.35 : 1;
    if (entry.skipped && entry.seconds < 30) add(here, artistKey(track.artist), -1.2 * recency * own);
    else if (entry.seconds >= 60) add(here, artistKey(track.artist), recency * own);
  }
  for (const track of library) {
    if (track.deleted || track.unliked || !(track.saved || track.tags?.includes("top"))) continue;
    const key = artistKey(track.artist);
    if (!names.has(key)) names.set(key, creditedArtists(track.artist)[0] ?? track.artist);
    add(track.source === "spotify" ? spotify : youtube, key, 1);
  }
  return { here, spotify, youtube };
}

async function build(now = Date.now()): Promise<Taste> {
  const names = new Map<string, string>();
  const heard = new Set<string>();
  const [history, library, spotify, youtube] = await Promise.all([
    db.history.orderBy("at").reverse().limit(6000).toArray().catch(() => [] as HistoryEntry[]),
    db.tracks.toArray().catch(() => [] as QueueItem[]),
    fromSpotify(names, heard), fromYouTube(names, heard),
  ]);
  const local = fromMurmur(history, library, names, now);
  for (const [k, w] of scaled(local.spotify)) add(spotify, k, w * 2);
  for (const [k, w] of scaled(local.youtube)) add(youtube, k, w * 2);
  const artists = blendPlatforms([scaled(spotify), scaled(youtube), scaled(local.here)]);
  // The ring around the favourites.
  const near: Record<string, number> = {};
  const favourites = Object.entries(artists).sort((a, b) => b[1] - a[1]).slice(0, 24);
  for (let i = 0; i < favourites.length; i += 6)
    await Promise.all(favourites.slice(i, i + 6).map(async ([key, weight]) => {
      const list = await relatedTo(names.get(key) ?? key);
      list.forEach((name, rank) => {
        const other = artistKey(name);
        if (!other || artists[other]) return;
        names.set(other, name);
        near[other] = Math.min(0.5, (near[other] ?? 0) + 0.4 * weight * (1 - rank / 30));
      });
    }));
  return { at: now, artists, near, names: Object.fromEntries(names), heard: [...heard].slice(0, 4000) };
}

const relatedMemory = new Map<string, string[]>();
/** Artists close to one, remembered for a month. */
export async function relatedTo(artist: string): Promise<string[]> {
  if (!isNative) return [];
  const key = "related:v1:" + artistKey(artist);
  const known = relatedMemory.get(key);
  if (known) return known;
  const stored = (await settle(db.settings.get(key)))?.value as { at: number; names: string[] } | undefined;
  if (stored && Date.now() - stored.at < 30 * 86_400_000) { relatedMemory.set(key, stored.names); return stored.names; }
  const found = await settle(Auth.relatedArtists({ artist }));
  if (!found) return stored?.names ?? [];
  relatedMemory.set(key, found.related);
  await settle(db.settings.put({ key, value: { at: Date.now(), names: found.related } }));
  return found.related;
}

let current: Taste | undefined;
let building: Promise<Taste> | undefined;
/** The owner's taste. An old one answers at once while the new one is made. */
export async function getTaste(force = false): Promise<Taste> {
  if (!isNative) return current ?? empty();
  current ??= (await settle(db.settings.get(KEY)))?.value as Taste | undefined;
  if (current && !force && Date.now() - current.at < FRESH_MS) return current;
  building ??= build().then(async (next) => {
    // Without any source (offline) the last good taste stays.
    if (Object.keys(next.artists).length) { current = next; await settle(db.settings.put({ key: KEY, value: next })); }
    return current ?? next;
  }).catch(() => current ?? empty()).finally(() => { building = undefined; });
  return current && !force ? current : building;
}

/** 0..1: how much an artist is the owner's. Any credited artist counts ("X feat. Y"). */
export function affinity(taste: Taste, artist: string): number {
  let best = 0;
  for (const name of creditedArtists(artist).length ? creditedArtists(artist) : [artist]) {
    const key = normalize(name);
    const own = taste.artists[key];
    best = Math.max(best, own ? 0.4 + 0.6 * own : taste.near[key] ?? 0);
  }
  return best;
}
/** Favourite artists, strongest first, as they are written. */
export const favouriteArtists = (taste: Taste, limit = 20) =>
  Object.entries(taste.artists).sort((a, b) => b[1] - a[1]).slice(0, limit).map(([key]) => taste.names[key] ?? key);
