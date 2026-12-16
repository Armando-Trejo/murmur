import { Auth, isNative } from "../native";
import { db } from "./db";
import { sameUpload, songKey } from "./blendMixes";
import { unwrapSpotifyTrack } from "./SpotifyLibrary";
import { youtubeTwin } from "./spotifyBridge";
import { affinity, artistKey, getTaste, relatedTo, type Taste } from "./taste";
import { creditedArtists } from "../components/ArtistProfile";
import type { HistoryEntry, QueueItem } from "./types";

/**
 * The curator: what MURMUR puts on by itself (the endless queue, «aleatorio», «aleatorio mágico»).
 *
 * It starts from a song the owner chose and looks in different places each time: that song's radio,
 * more of the artist (not only the hits), artists close to it, and the radio of another song of the
 * same world. Every candidate is scored by how close it is, how much it fits the owner's taste on
 * Spotify and YouTube together, and whether it is new. What was heard or suggested lately waits.
 *
 * It learns: each place keeps a record of how its songs went (heard or skipped), and the ones that
 * do well bring more next time.
 */
export type Bucket = "artist" | "radio" | "branch" | "related" | "habit";
export interface Candidate { track: QueueItem; bucket: Bucket; /** 0..1 */ close: number }

/* ---------- What was suggested lately ---------- */
const SUGGESTED_KEY = "murmur.radioSuggested";
const SUGGESTED_DAYS = 21;
export function suggestedLately(now = Date.now()): Map<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(SUGGESTED_KEY) || "{}") as Record<string, number>;
    return new Map(Object.entries(raw).filter(([, at]) => now - at < SUGGESTED_DAYS * 86_400_000));
  } catch { return new Map(); }
}
export function rememberSuggested(tracks: QueueItem[], now = Date.now()) {
  try {
    const all = suggestedLately(now);
    for (const t of tracks) all.set(songKey(t), now);
    const kept = [...all.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2500);
    localStorage.setItem(SUGGESTED_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch { /* no storage (tests): nothing to remember */ }
}

/* ---------- Learning from what happened with each pick ---------- */
const LEARNED_KEY = "murmur.curatorLearned";
type Record2 = { good: number; bad: number };
type Learned = Partial<Record<Bucket | "new" | "known", Record2>>;
function learned(): Learned {
  try { return JSON.parse(localStorage.getItem(LEARNED_KEY) || "{}") as Learned; } catch { return {}; }
}
/** How well something does: 1 with no record, 0.55 when always skipped, up to 1.45 when always heard. */
export const trust = (r?: Record2) => 0.55 + 0.9 * (((r?.good ?? 0) + 3) / ((r?.good ?? 0) + (r?.bad ?? 0) + 6));
export function learnFrom(track: QueueItem, seconds: number, skipped: boolean) {
  if (!track.pickedBy) return;
  const bad = skipped && seconds < 30;
  const good = !bad && (seconds >= 60 || (track.duration > 0 && seconds >= track.duration * 0.6));
  if (!bad && !good) return;
  try {
    const all = learned();
    for (const key of [track.pickedBy, track.firstTime ? "new" : "known"] as (Bucket | "new" | "known")[]) {
      const r = all[key] ?? { good: 0, bad: 0 };
      // Older results fade, so a change of taste shows within a few dozen songs.
      all[key] = { good: r.good * 0.97 + (good ? 1 : 0), bad: r.bad * 0.97 + (bad ? 1 : 0) };
    }
    localStorage.setItem(LEARNED_KEY, JSON.stringify(all));
  } catch { /* nothing to learn without storage */ }
}

/* ---------- Choosing ---------- */
const OFF_RECORD = /\b(karaoke|tribute|tributo|cover version|8d audio|sped up|slowed|nightcore|instrumental version|reaction|1 hour|1 hora)\b/i;
export interface Context {
  seed: QueueItem;
  taste: Taste;
  /** Last time each song was heard (songKey). */
  heardAt: Map<string, number>;
  /** Recent quick skips per artist. */
  skips: Map<string, number>;
  suggested: Map<string, number>;
  used: Set<string>;
  now: number;
  random?: () => number;
}
export interface Scored extends Candidate { score: number; isNew: boolean; own: number }

/** Scores every candidate, one per song; drops what does not belong. */
export function rank(candidates: Candidate[], ctx: Context): Scored[] {
  const random = ctx.random ?? Math.random;
  const record = learned();
  const seedArtist = artistKey(ctx.seed.artist);
  const elsewhere = new Set(ctx.taste.heard);
  const merged = new Map<string, Candidate & { times: number }>();
  for (const c of candidates) {
    const key = songKey(c.track);
    const seen = merged.get(key);
    if (!seen) merged.set(key, { ...c, times: 1 });
    else if (seen.bucket !== c.bucket) { seen.times++; seen.close = Math.max(seen.close, c.close); }
  }
  const out: Scored[] = [];
  const used = [...ctx.used];
  for (const [key, c] of merged) {
    const { track } = c;
    if (ctx.used.has(key) || ctx.suggested.has(key) || track.deleted || used.some((u) => sameUpload(u, key))) continue;
    if (OFF_RECORD.test(track.title) && !OFF_RECORD.test(ctx.seed.title)) continue;
    if (track.duration > 0 && (track.duration < 60 || track.duration > 900)) continue;
    const at = ctx.heardAt.get(key);
    const days = at ? (ctx.now - at) / 86_400_000 : Infinity;
    if (days < 4) continue;
    const own = affinity(ctx.taste, track.artist);
    const same = artistKey(track.artist) === seedArtist;
    // Far from the song and from the owner's taste: that is how a shuffle drifts to anything.
    if (!same && own === 0 && c.close < 0.6 && c.times < 2) continue;
    const isNew = !at && !elsewhere.has(key);
    const score = (0.42 * c.close + 0.33 * (same ? Math.max(own, 0.6) : own)) * trust(record[c.bucket])
      + (isNew ? 0.2 * trust(record.new) : days < 14 ? -0.2 : 0.05 * trust(record.known))
      + Math.min(0.2, (c.times - 1) * 0.1)
      - Math.min(0.6, (ctx.skips.get(artistKey(track.artist)) ?? 0) * 0.2)
      + random() * 0.18;
    out.push({ track, bucket: c.bucket, close: c.close, score, isNew, own });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** The best of the list with limits: not all of one artist, of one place, or of songs already known. */
export function compose(list: Scored[], count: number, seedArtist: string): Scored[] {
  const limit = { seed: Math.max(1, Math.round(count * 0.2)), artist: count >= 10 ? 2 : 1,
    known: Math.ceil(count * 0.35), habit: count >= 10 ? 2 : 1, stranger: Math.max(1, Math.round(count * 0.3 * trust(learned().new))) };
  const chosen: Scored[] = [];
  const perArtist = new Map<string, number>();
  let known = 0, habit = 0, stranger = 0;
  for (const c of list) {
    if (chosen.length >= count) break;
    const artist = artistKey(c.track.artist);
    const n = perArtist.get(artist) ?? 0;
    if (n >= (artist === seedArtist ? limit.seed : limit.artist)) continue;
    if (!c.isNew && known >= limit.known) continue;
    if (c.bucket === "habit" && habit >= limit.habit) continue;
    const unknown = c.own === 0 && artist !== seedArtist;
    if (unknown && stranger >= limit.stranger) continue;
    perArtist.set(artist, n + 1);
    if (!c.isNew) known++;
    if (c.bucket === "habit") habit++;
    if (unknown) stranger++;
    chosen.push(c);
  }
  return chosen;
}

/* ---------- Where the songs come from ---------- */
const settle = <T,>(p: Promise<T>) => p.catch(() => undefined);
const leadName = (artist: string) => creditedArtists(artist)[0] ?? artist;
const pick = <T,>(list: T[], n: number) => [...list].sort(() => Math.random() - 0.5).slice(0, n);

export async function songRadio(videoId?: string): Promise<QueueItem[]> {
  if (!videoId) return [];
  return ((await settle(Auth.youtubeCollection({ id: "RDAMVM" + videoId })))?.tracks ?? []).filter((t) => t.videoId !== videoId);
}
export async function spotifySongsBy(artist: string, offset = 0): Promise<QueueItem[]> {
  const found = await settle(Auth.spotifyRequest({ path: `/search?type=track&limit=10&offset=${offset}&q=` + encodeURIComponent(`artist:"${artist}"`) }));
  return ((found?.data?.tracks?.items ?? []) as unknown[]).map(unwrapSpotifyTrack)
    .filter((t): t is QueueItem => !!t && creditedArtists(t.artist).some((a) => artistKey(a) === artistKey(artist)));
}
export async function youtubeSongsBy(artist: string): Promise<QueueItem[]> {
  return ((await settle(Auth.youtubeSongs({ query: artist })))?.songs ?? [])
    .map((s): QueueItem => ({ id: "yt:" + s.videoId, videoId: s.videoId, source: "youtube", title: s.title, artist: s.artist || artist,
      album: s.album, duration: s.duration > 0 ? s.duration : 0, artworkUrl: s.artworkUrl, tags: [] }))
    .filter((t) => creditedArtists(t.artist).some((a) => artistKey(a) === artistKey(artist)));
}

async function gather(seed: QueueItem, other: QueueItem | undefined, taste: Taste): Promise<Candidate[]> {
  const artist = leadName(seed.artist);
  const out: Candidate[] = [];
  const put = (tracks: QueueItem[], bucket: Bucket, from: number, to: number) =>
    tracks.forEach((track, i) => out.push({ track, bucket, close: from + (to - from) * (i / Math.max(1, tracks.length - 1)) }));
  const twinOf = async (t: QueueItem) => t.videoId ?? (t.source === "spotify" ? (await settle(youtubeTwin(t)))?.videoId : undefined);

  const own = (async () => {
    const [yt, sp] = await Promise.all([youtubeSongsBy(artist), spotifySongsBy(artist, Math.floor(Math.random() * 5) * 10)]);
    put(pick(yt, 8), "artist", 0.85, 0.8);
    put(pick(sp, 8), "artist", 0.85, 0.8);
    // A radio from another song of the same world: the seed's own one answers nearly the same each time.
    const branch = other ?? pick(yt, 1)[0];
    if (branch) put(await songRadio(await twinOf(branch)), "branch", other ? 0.7 : 0.8, 0.4);
  })();
  const radio = twinOf(seed).then(songRadio).then((tracks) => put(tracks, "radio", 1, 0.55));
  const near = (async () => {
    const related = await relatedTo(artist);
    // Close artists, those that also fit the owner first; another handful each time.
    const chosen = related.map((name, i) => ({ name, i, r: affinity(taste, name) + (1 - i / 25) * 0.5 + Math.random() * 0.7 }))
      .sort((a, b) => b.r - a.r).slice(0, 6);
    await Promise.all(chosen.map(async ({ name, i }, n) => {
      const songs = n % 2 ? await youtubeSongsBy(name) : await spotifySongsBy(name, Math.random() < 0.5 ? 0 : 10);
      put(pick(songs.length ? songs : await youtubeSongsBy(name), 4), "related", 0.85 - i / 60, 0.8 - i / 60);
    }));
  })();
  await Promise.all([own, radio, near]);
  return out;
}

/**
 * `count` songs (or fewer) that go with the seed. `other` is a second song of the same session, for
 * variety; `habits` are songs the owner usually plays after the seed.
 */
export async function curate(seed: QueueItem, options: {
  count: number; used: Set<string>; other?: QueueItem; habits?: QueueItem[]; history?: HistoryEntry[]; library?: Map<string, QueueItem>;
  /** What was suggested lately and waits its turn; the stored record when not given. */
  suggested?: Map<string, number>;
}): Promise<QueueItem[]> {
  if (!isNative || options.count <= 0) return [];
  const now = Date.now();
  const taste = await getTaste();
  const history = options.history ?? await db.history.orderBy("at").reverse().limit(3000).toArray().catch(() => [] as HistoryEntry[]);
  const library = options.library ?? new Map((await db.tracks.toArray().catch(() => [] as QueueItem[])).map((t) => [t.id, t]));
  const heardAt = new Map<string, number>();
  const skips = new Map<string, number>();
  for (const entry of history) {
    const track = library.get(entry.trackId);
    if (!track) continue;
    const key = songKey(track);
    heardAt.set(key, Math.max(heardAt.get(key) ?? 0, entry.at));
    if (!entry.guest && entry.skipped && entry.seconds < 30 && now - entry.at < 14 * 86_400_000)
      skips.set(artistKey(track.artist), (skips.get(artistKey(track.artist)) ?? 0) + 1);
  }
  const candidates = await gather(seed, options.other, taste);
  for (const track of options.habits ?? []) candidates.push({ track, bucket: "habit", close: 0.9 });
  const ranked = rank(candidates, { seed, taste, heardAt, skips, suggested: options.suggested ?? suggestedLately(now), used: options.used, now });
  return compose(ranked, options.count, artistKey(seed.artist))
    // The closest ones open, but the order is never the same twice.
    .map((c) => ({ c, r: (1 - c.close) + Math.random() * 0.8 })).sort((a, b) => a.r - b.r)
    .map(({ c }) => ({ ...c.track, pickedBy: c.bucket, firstTime: c.isNew || undefined }));
}
