import { Auth } from "../native";
import { db } from "./db";
import { songKey } from "./blendMixes";
import { creditedArtists } from "../components/ArtistProfile";
import { unwrapSpotifyTrack } from "./SpotifyLibrary";
import { affinity, artistKey, type Taste } from "./taste";
import { curate, songRadio, spotifySongsBy, youtubeSongsBy } from "./curator";
import { stripTitleNoise } from "./FanUploadParser";
import type { HistoryEntry, QueueItem } from "./types";

/**
 * What fills «Hecho para ti» besides the blends: each playlist looks in a different place and starts
 * from other artists every time, so the row changes instead of showing the same cards.
 *
 * All of them start from the owner's taste on both platforms (taste.ts), half from Spotify's catalogue
 * and half from YouTube Music's, and the ones that promise new music leave out what was already heard
 * on either platform, not only in MURMUR.
 */
export interface MixContext {
  taste: Taste;
  library: QueueItem[];
  history: HistoryEntry[];
  /** Songs heard or saved anywhere (songKey). */
  known: Set<string>;
  /** Songs suggested in the last weeks (songKey) and the ones already in another of these playlists. */
  shown: Set<string>;
  /** Artists whose recommendations were skipped. */
  disliked: Set<string>;
  /** When each artist last started one of these playlists (artistKey). */
  seeds: Record<string, number>;
  now: number;
  random: () => number;
}
export interface MadeMix { title: string; subtitle: string; tracks: QueueItem[] }

const settle = <T,>(p: Promise<T>) => p.catch(() => undefined);
const DAY = 86_400_000;
const lead = (artist: string) => creditedArtists(artist)[0] ?? artist;

/**
 * Draws `count` names: the stronger ones more often, and the ones that started a playlist in the last
 * days much less. That is what makes tomorrow's playlists start somewhere else.
 */
export function drawArtists(weights: Record<string, number>, count: number, ctx: Pick<MixContext, "seeds" | "now" | "random" | "disliked">): string[] {
  return Object.entries(weights)
    .filter(([key, w]) => w > 0 && !ctx.disliked.has(key))
    .map(([key, w]) => {
      const rested = Math.min(1, (ctx.now - (ctx.seeds[key] ?? 0)) / (10 * DAY));
      // Weighted draw without replacement (Efraimidis–Spirakis, in logarithms). The weight is squared:
      // hundreds of artists heard once or twice would otherwise outnumber the ones that matter.
      return { key, r: Math.log(Math.max(1e-9, ctx.random())) / Math.max(1e-4, w * w * (0.08 + 0.92 * rested)) };
    })
    .sort((a, b) => b.r - a.r).slice(0, count).map(({ key }) => key);
}

/** One song of each platform in turn, never two in a row by the same artist when there is a choice. */
export function interleave(tracks: QueueItem[]): QueueItem[] {
  const queues = [tracks.filter((t) => t.source === "spotify"), tracks.filter((t) => t.source !== "spotify")];
  if (queues[1].length > queues[0].length) queues.reverse();
  const out: QueueItem[] = [];
  let turn = 0;
  while (queues[0].length || queues[1].length) {
    const queue = queues[turn % 2].length ? queues[turn % 2] : queues[(turn + 1) % 2];
    const last = out.length ? artistKey(out[out.length - 1].artist) : "";
    const at = queue.findIndex((t) => artistKey(t.artist) !== last);
    out.push(...queue.splice(Math.max(0, at), 1));
    turn++;
  }
  return out;
}

const OFF_RECORD = /\b(karaoke|tribute|tributo|8d audio|sped up|slowed|nightcore|reaction|en el estilo de|originally performed)\b/i;

/** The playlist's songs: one per song key, limited per artist, best first, then interleaved. */
export function assemble(pool: QueueItem[], count: number, perArtist: number, ctx: MixContext, options: { onlyNew?: boolean; score?: (t: QueueItem) => number } = {}): QueueItem[] {
  const seen = new Set<string>();
  const perCount = new Map<string, number>();
  const ranked = pool
    .filter((t) => {
      const key = songKey(t);
      if (seen.has(key) || ctx.shown.has(key) || OFF_RECORD.test(t.title) || ctx.disliked.has(artistKey(t.artist))) return false;
      if (options.onlyNew !== false && ctx.known.has(key)) return false;
      if (t.duration > 0 && (t.duration < 60 || t.duration > 1200)) return false;
      seen.add(key);
      return true;
    })
    .map((t) => ({ t, r: (options.score?.(t) ?? affinity(ctx.taste, t.artist)) + ctx.random() * 0.5 }))
    .sort((a, b) => b.r - a.r);
  const out: QueueItem[] = [];
  for (const { t } of ranked) {
    const artist = artistKey(t.artist);
    const n = perCount.get(artist) ?? 0;
    if (n >= perArtist || out.length >= count) continue;
    perCount.set(artist, n + 1);
    out.push(t);
  }
  return interleave(out);
}

const nameOf = (ctx: MixContext, key: string) => ctx.taste.names[key] ?? key;
/** Songs by several artists, half of them from each platform. `depth`: how far past the hits to look. */
async function songsBy(ctx: MixContext, keys: string[], depth: number): Promise<QueueItem[]> {
  const lists = await Promise.all(keys.map(async (key, i) => {
    const name = nameOf(ctx, key);
    ctx.seeds[key] = ctx.now;
    const offset = Math.floor(ctx.random() * (depth + 1)) * 10;
    const first = i % 2 ? await youtubeSongsBy(name) : await spotifySongsBy(name, offset);
    return first.length ? first : i % 2 ? spotifySongsBy(name, 0) : youtubeSongsBy(name);
  }));
  return lists.flat();
}

/** Radios after a few of the owner's songs: what YouTube Music's algorithm puts next to them. */
async function radios(ctx: MixContext, count: number): Promise<QueueItem[]> {
  const liked = ctx.library.filter((t) => t.videoId && !t.deleted && affinity(ctx.taste, t.artist) >= 0.5);
  const seeds = liked.map((t) => ({ t, r: ctx.random() + affinity(ctx.taste, t.artist) * 0.4 })).sort((a, b) => b.r - a.r)
    .filter(({ t }, i, all) => all.findIndex((x) => artistKey(x.t.artist) === artistKey(t.artist)) === i).slice(0, count);
  const lists = await Promise.all(seeds.map(({ t }) => songRadio(t.videoId)));
  // Only what stays near: a radio drifts to what is popular after the first songs.
  return lists.flatMap((list) => list.filter((t, i) => i < 12 || affinity(ctx.taste, t.artist) > 0));
}

export async function discovery(ctx: MixContext, count: number): Promise<QueueItem[]> {
  const near = drawArtists(ctx.taste.near, Math.ceil(count * 0.45), ctx);
  const own = drawArtists(ctx.taste.artists, Math.ceil(count * 0.25), ctx);
  const [a, b, c] = await Promise.all([songsBy(ctx, near, 1), songsBy(ctx, own, 4), radios(ctx, 3)]);
  const close = new Set(near);
  return assemble([...a, ...b, ...c], count, count > 20 ? 2 : 1, ctx, {
    // New artists first, then unheard songs of the known ones.
    score: (t) => (close.has(artistKey(t.artist)) ? 0.55 : 0.35) + affinity(ctx.taste, t.artist) * 0.4,
  });
}

export async function newArtists(ctx: MixContext): Promise<MadeMix> {
  const keys = drawArtists(ctx.taste.near, 12, ctx);
  const tracks = assemble(await songsBy(ctx, keys, 0), 20, 2, ctx);
  const names = [...new Set(tracks.map((t) => lead(t.artist)))].slice(0, 3);
  return { title: "Artistas que te faltan", subtitle: names.length ? `Cercanos a los tuyos: ${names.join(", ")}` : "Cercanos a los tuyos", tracks };
}

export async function hiddenGems(ctx: MixContext): Promise<MadeMix> {
  const keys = drawArtists(ctx.taste.artists, 12, ctx);
  const tracks = assemble(await songsBy(ctx, keys, 6), 20, 2, ctx);
  return { title: "Joyas que no has oído", subtitle: "De tus artistas, lejos de los éxitos", tracks };
}

const LIVE = /\b(live|en vivo|vivo|directo|session|sessions|sesi[oó]n|sesiones|unplugged|ac[uú]stic[oa]?|acoustic|tiny desk|kexp|concierto|concert|lunario|auditorio)\b/i;
export const isLive = (t: Pick<QueueItem, "title" | "album">) => LIVE.test(t.title) || LIVE.test(t.album ?? "");
/** Live versions, sessions and acoustic takes by the owner's own artists, instead of "live session" in general. */
export async function liveByYours(ctx: MixContext): Promise<MadeMix> {
  const keys = drawArtists(ctx.taste.artists, 12, ctx);
  const lists = await Promise.all(keys.map(async (key, i) => {
    const name = nameOf(ctx, key);
    ctx.seeds[key] = ctx.now;
    const youtube = async () => ((await settle(Auth.youtubeSongs({ query: `${name} ${i % 3 ? "en vivo" : "live session"}` })))?.songs ?? [])
      .map((s): QueueItem => ({ id: "yt:" + s.videoId, videoId: s.videoId, source: "youtube", title: s.title, artist: s.artist || name,
        album: s.album, duration: s.duration > 0 ? s.duration : 0, artworkUrl: s.artworkUrl, tags: [] }));
    const spotify = async () => ((await settle(Auth.spotifyRequest({ path: "/search?type=track&limit=10&q=" + encodeURIComponent(`artist:"${name}" live`) })))?.data?.tracks?.items ?? [])
      .map(unwrapSpotifyTrack).filter((t: QueueItem | undefined): t is QueueItem => !!t);
    const mine = (list: QueueItem[]) => list.filter((t) => isLive(t) && creditedArtists(t.artist).some((a) => artistKey(a) === key));
    const first = mine(await (i % 2 ? spotify() : youtube()));
    return first.length ? first : mine(await (i % 2 ? youtube() : spotify()));
  }));
  // A live take of a song already known is precisely the point here.
  return { title: "En vivo, de los tuyos", subtitle: "Conciertos y sesiones de tus artistas", tracks: assemble(lists.flat(), 20, 3, ctx, { onlyNew: false }) };
}

const REISSUE = /\b(remaster(ed|izad[oa])?|re-?issue|reedici[oó]n|anniversary|aniversario|deluxe|expanded|greatest hits|best of|lo mejor|[eé]xitos|grandes|collection|colecci[oó]n|anthology|antolog[ií]a|box set|essentials?|hits)\b/i;
/** The same song again: live, longer, acoustic. Not what «lo nuevo» promises. */
const VERSION = /[-–(\[]\s*(live|en vivo|en directo|extended|acoustic|ac[uú]stic[oa]|instrumental|demo|sped up|slowed)\b/i;
/** An old song inside a new record: a hits compilation, an anniversary edition, a remaster. Its date says nothing about the song. */
export const isReissue = (title: string, album: { name?: string; album_type?: string } = {}) =>
  album.album_type === "compilation" || REISSUE.test(title) || REISSUE.test(album.name ?? "") || VERSION.test(title);

/** What the owner's artists released in the last months. */
export async function releases(ctx: MixContext): Promise<MadeMix> {
  const since = ctx.now - 150 * DAY;
  const years = [...new Set([new Date(ctx.now).getFullYear(), new Date(since).getFullYear()])];
  // Many artists have nothing new: ask for more of them, the favourites first.
  const keys = [...new Set([...Object.entries(ctx.taste.artists).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k]) => k),
    ...drawArtists(ctx.taste.artists, 10, ctx), ...drawArtists(ctx.taste.near, 4, ctx)])];
  const pool: { track: QueueItem; at: number }[] = [];
  for (let i = 0; i < keys.length; i += 6)
    await Promise.all(keys.slice(i, i + 6).map(async (key) => {
      const name = nameOf(ctx, key);
      const found = await settle(Auth.spotifyRequest({ path: "/search?type=track&limit=10&q=" + encodeURIComponent(`artist:"${name}" year:${years.length > 1 ? `${Math.min(...years)}-${Math.max(...years)}` : years[0]}`) }));
      for (const item of found?.data?.tracks?.items ?? []) {
        const at = Date.parse(item?.album?.release_date ?? "");
        const track = unwrapSpotifyTrack(item);
        if (track && at >= since && !isReissue(track.title, item.album) && creditedArtists(track.artist).some((a) => artistKey(a) === key)) pool.push({ track, at });
      }
    }));
  const when = new Map(pool.map(({ track, at }) => [track.id, at]));
  const tracks = assemble(pool.map((p) => p.track), 25, 3, ctx, {
    onlyNew: false, score: (t) => affinity(ctx.taste, t.artist) + 1 - (ctx.now - (when.get(t.id) ?? since)) / (150 * DAY),
  });
  return { title: "Lo nuevo de tus artistas", subtitle: "Lanzamientos de los últimos meses", tracks };
}

/** Songs the owner chose lately, one per artist: each starts a «Porque escuchaste…». */
export function recentSeeds(ctx: Pick<MixContext, "library" | "history" | "taste" | "seeds" | "now">, count: number): QueueItem[] {
  const byId = new Map(ctx.library.map((t) => [t.id, t]));
  const seen = new Set<string>();
  const out: QueueItem[] = [];
  for (const entry of [...ctx.history].sort((a, b) => b.at - a.at)) {
    if (out.length >= count || ctx.now - entry.at > 14 * DAY) break;
    const track = byId.get(entry.trackId);
    if (!track || entry.by === "murmur" || entry.guest || entry.skipped || entry.seconds < 60) continue;
    const key = artistKey(track.artist);
    if (seen.has(key) || affinity(ctx.taste, track.artist) < 0.35) continue;
    // Not the same card two days in a row.
    if (ctx.now - (ctx.seeds["because:" + key] ?? 0) < 3 * DAY) continue;
    seen.add(key);
    out.push(track);
  }
  return out;
}
export async function because(ctx: MixContext, seed: QueueItem): Promise<MadeMix> {
  ctx.seeds["because:" + artistKey(seed.artist)] = ctx.now;
  const tracks = await curate(seed, { count: 20, used: new Set([...ctx.shown, songKey(seed)]), history: ctx.history });
  return { title: `Porque escuchaste ${stripTitleNoise(seed.title) || seed.title}`, subtitle: `A partir de ${lead(seed.artist)}`,
    tracks: interleave(tracks.map(({ pickedBy: _by, firstTime: _first, ...t }) => t as QueueItem)) };
}

/** Songs the owner loved and has not heard in two months. Local: works without the network. */
export function rediscover(ctx: MixContext): MadeMix {
  const last = new Map<string, number>();
  const plays = new Map<string, number>();
  for (const e of ctx.history) {
    last.set(e.trackId, Math.max(last.get(e.trackId) ?? 0, e.at));
    if (e.seconds >= 60 && e.by !== "murmur") plays.set(e.trackId, (plays.get(e.trackId) ?? 0) + 1);
  }
  const pool = ctx.library.filter((t) => !t.deleted && !t.unliked && (t.saved || (plays.get(t.id) ?? 0) >= 2)
    && ctx.now - (last.get(t.id) ?? 0) > 60 * DAY);
  return { title: "Hace mucho que no suenan", subtitle: "Tuyas y sin oír desde hace dos meses",
    tracks: assemble(pool, 25, 2, ctx, { onlyNew: false, score: (t) => affinity(ctx.taste, t.artist) * 0.4 + Math.min(1, (plays.get(t.id) ?? 0) / 8) * 0.4 }) };
}

export async function mixContext(taste: Taste, disliked: Set<string>, suggested: Set<string>, seeds: Record<string, number>, now = Date.now()): Promise<MixContext> {
  const [library, history] = await Promise.all([db.tracks.toArray(), db.history.toArray()]);
  const byId = new Map(library.map((t) => [t.id, t]));
  const known = new Set<string>(taste.heard);
  for (const t of library) if (t.saved) known.add(songKey(t));
  for (const e of history) { const t = byId.get(e.trackId); if (t) known.add(songKey(t)); }
  return { taste, library, history, known, shown: suggested, disliked, seeds, now, random: Math.random };
}
