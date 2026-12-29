import { db } from "./db";
import { magicPicks } from "./magicShuffle";
import { sameUpload, songKey } from "./blendMixes";
import { curate, suggestedLately } from "./curator";
import { affinity, getTaste } from "./taste";
import { normalize } from "./FanUploadParser";
import { creditedArtists } from "../components/ArtistProfile";
import type { HistoryEntry, QueueItem } from "./types";
import type { Mood } from "./moods";

/** There are always at least this many songs waiting after the one that plays. */
export const QUEUE_MIN = 30;
/** More are looked for a little before that, so the list is never seen below QUEUE_MIN. */
export const QUEUE_REFILL = QUEUE_MIN + 6;
/** Songs found at a time (and each time "aleatorio" asks for a new selection). */
export const CONTINUE_BATCH = 15;
/** Songs this close to the one that plays count as suggested; the ones further back may never be heard. */
export const SUGGESTED_AHEAD = 8;

const lead = (artist: string) => normalize(creditedArtists(artist)[0] ?? artist);
/** A JAM guest's song (not saved by the owner) never decides what MURMUR picks next. */
const fromGuest = (t?: QueueItem) => !!t?.jamGuest && !t.saved;

/**
 * "Las que sueles escuchar después": songs the owner played (≥ 30 s, not skipped, not as a guest)
 * right after this song, or after a song by the same artist, with how many times.
 */
export function habitsAfter(seed: QueueItem, history: HistoryEntry[], library: Map<string, QueueItem>): { track: QueueItem; times: number }[] {
  const ordered = [...history].filter((e) => !e.guest).sort((a, b) => a.at - b.at);
  const artist = lead(seed.artist);
  const counts = new Map<string, { track: QueueItem; times: number }>();
  for (let i = 0; i < ordered.length - 1; i++) {
    const here = library.get(ordered[i].trackId);
    if (!here || ordered[i].skipped) continue;
    const same = here.id === seed.id || songKey(here) === songKey(seed);
    if (!same && lead(here.artist) !== artist) continue;
    const next = ordered[i + 1];
    // What MURMUR put on by itself is not a habit: counting it made the same songs come back forever.
    if (next.by === "murmur") continue;
    if (next.skipped || next.seconds < 30 || next.at - ordered[i].at > 20 * 60_000) continue;
    const track = library.get(next.trackId);
    if (!track || track.deleted || songKey(track) === songKey(seed)) continue;
    const key = songKey(track);
    const weight = same ? 2 : 1;
    const seen = counts.get(key);
    counts.set(key, { track, times: (seen?.times ?? 0) + weight });
  }
  return [...counts.values()].sort((a, b) => b.times - a.times);
}

/** A random pick of the list that still leans to its first songs (the closest to the seed). */
function sampleLeaning<T>(list: T[], count: number): T[] {
  return list
    .map((item, i) => ({ item, r: Math.random() * (1 + i / 12) }))
    .sort((a, b) => a.r - b.r)
    .slice(0, count)
    .map((x) => x.item);
}

/**
 * Orders a selection so the same artist never plays twice in a row when there is another choice,
 * and no artist takes more than `perArtist` places. `after`: the song the selection follows.
 */
export function spread(tracks: QueueItem[], limit: number, perArtist = 2, after?: QueueItem): QueueItem[] {
  const pool = [...tracks];
  const out: QueueItem[] = [];
  const count = new Map<string, number>();
  while (out.length < limit && pool.length) {
    const before = out[out.length - 1] ?? after;
    const last = before ? lead(before.artist) : "";
    let at = pool.findIndex((t) => lead(t.artist) !== last && (count.get(lead(t.artist)) ?? 0) < perArtist);
    if (at < 0) at = pool.findIndex((t) => (count.get(lead(t.artist)) ?? 0) < perArtist);
    if (at < 0) break;
    const [track] = pool.splice(at, 1);
    out.push(track);
    count.set(lead(track.artist), (count.get(lead(track.artist)) ?? 0) + 1);
  }
  return out;
}

/**
 * The song the next ones should go with: the last one the OWNER chose, not MURMUR's own last pick.
 * Following its own picks, one after another, is how the music used to drift away.
 */
export function anchorOf(queue: QueueItem[], current?: QueueItem): QueueItem | undefined {
  // Nobody chose a song that only covers a lost signal.
  const chosen = (t?: QueueItem) => !!t && !fromGuest(t) && !t.reserve && (!!t.userQueued || !(t.smart || t.continuation));
  if (chosen(current)) return current;
  const at = current ? queue.findIndex((t) => (current.queueId ? t.queueId === current.queueId : t.id === current.id)) : -1;
  const before = at >= 0 ? queue.slice(0, at + 1) : queue;
  return [...before].reverse().find(chosen) ?? (fromGuest(current) ? [...before].reverse().find((t) => !fromGuest(t)) : undefined)
    // The song chosen without signal gave its place to a kept one: it waits right after it.
    ?? (current?.reserve ? queue.slice(at + 1).find((t) => !fromGuest(t) && !t.reserve) : undefined) ?? current;
}

/**
 * The songs of this session that were heard well, newest first: they say how the night is going (its
 * mood, its energy, its artists). Only what already played, never what is still waiting.
 */
export function goingWell(queue: QueueItem[], current: QueueItem | undefined, history: HistoryEntry[]): QueueItem[] {
  const at = current ? queue.findIndex((t) => (current.queueId ? t.queueId === current.queueId : t.id === current.id)) : -1;
  const played = new Map((at >= 0 ? queue.slice(0, at + 1) : queue).filter((t) => !fromGuest(t)).map((t) => [t.id, t]));
  const out: QueueItem[] = [];
  for (const e of history.slice(0, 60)) {
    const track = played.get(e.trackId);
    if (!track || e.guest || out.includes(track)) continue;
    if (!e.skipped && (e.seconds >= 90 || (track.duration > 0 && e.seconds >= track.duration * 0.6))) out.push(track);
  }
  return out;
}

/**
 * "La música no se detiene": what plays after a song on its own, a search, a voice request, an album
 * or a playlist, 15 songs at a time, chosen by the curator (curator.ts) around the last song the
 * owner chose. Every second block (`round`) starts from a song of this session that was heard well
 * instead, so the queue follows how the session goes and comes back to what was chosen before it
 * drifts away. Never a song already in the queue (nor another version of it), nor one heard in the
 * last days or suggested in the last weeks unless nothing else is left.
 */
export async function continuationPicks(
  queue: QueueItem[],
  current: QueueItem | undefined,
  count = CONTINUE_BATCH,
  recent: () => Promise<QueueItem[]> = recentlyPlayed,
  avoid: QueueItem[] = [],
  round = 0,
  /** Nothing new turned up: songs suggested lately are welcome again. */
  relaxed = false,
): Promise<QueueItem[]> {
  const used = new Set([...queue, ...avoid].map(songKey));
  const anchor = anchorOf(queue, current);
  const own = queue.filter((t) => !fromGuest(t));
  const [history, library] = await Promise.all([
    db.history.orderBy("at").reverse().limit(3000).toArray().catch(() => [] as HistoryEntry[]),
    db.tracks.toArray().catch(() => [] as QueueItem[]),
  ]);
  const byId = new Map(library.map((t) => [t.id, t]));
  const well = goingWell(queue, current, history).filter((t) => t !== anchor);
  const seed = round % 2 && well.length ? well[Math.floor(Math.random() * Math.min(4, well.length))] : anchor;
  const lately = relaxed ? new Map<string, number>() : suggestedLately();
  const fresh = (t: QueueItem) => !lately.has(songKey(t));
  const habits = seed ? sampleLeaning(habitsAfter(seed, history, byId).map((h) => h.track).filter((t) => !used.has(songKey(t))), 4) : [];
  // Another song of what the owner was playing (the playlist, the album) widens the search.
  const chosen = own.filter((t) => t !== seed && !t.smart && !t.continuation && !t.reserve && songKey(t) !== (seed ? songKey(seed) : "")).slice(-12);
  // After a long while on one song, a pick that was heard to the end opens the next branch.
  const welcomed = well.filter((t) => t !== seed && (t.smart || t.continuation));
  const branches = chosen.length ? chosen : welcomed;
  const other = seed !== anchor ? anchor : branches[Math.floor(Math.random() * branches.length)];

  const picks: QueueItem[] = [];
  const add = (track: QueueItem) => {
    const key = songKey(track);
    if (picks.length >= count || [...used].some((u) => sameUpload(u, key))) return;
    used.add(key);
    picks.push(track);
  };
  if (seed) (await curate(seed, { count, used: new Set(used), other, habits, history, library: byId, suggested: lately }).catch(() => [])).forEach(add);
  // Offline or a seed nobody knows: the owner's habits, related artists and what was heard lately.
  if (picks.length < count) habits.filter(fresh).forEach(add);
  if (picks.length < count) (await magicPicks(own.slice(-12), seed, count - picks.length).catch(() => [])).filter(fresh).forEach(add);
  if (picks.length < (relaxed ? count : Math.min(count, 3))) (await recent().catch(() => [])).filter(fresh).forEach(add);
  const result = spread(picks, count, 3, queue[queue.length - 1]);
  return result.map((track) => ({ ...track, smart: true, continuation: true, userQueued: undefined, jamGuest: undefined }));
}

/** Songs heard for more than 30 s lately (not as a guest), newest first, one entry per song. */
export async function recentlyPlayed(limit = 40): Promise<QueueItem[]> {
  const entries = await db.history.orderBy("at").reverse().limit(400).toArray();
  const ids: string[] = [];
  for (const entry of entries) {
    if (entry.guest || entry.skipped || entry.seconds < 30 || ids.includes(entry.trackId)) continue;
    ids.push(entry.trackId);
    if (ids.length >= limit) break;
  }
  const tracks = (await db.tracks.bulkGet(ids)).filter((t): t is QueueItem => !!t && !t.deleted);
  // A light shuffle so the same order doesn't come back every time.
  return tracks.map((t, i) => ({ t, r: i + Math.random() * 8 })).sort((a, b) => a.r - b.r).map((x) => x.t);
}

/**
 * A block of songs for a mood, from your own YouTube Music Inicio for it (moodForYou), never one already in the queue. Each song carries the mood, so the presenter can name it.
 * `asked`: the listener asked for this mood, and the next blocks keep it.
 */
export async function moodPicks(mood: Mood, queue: QueueItem[], count: number, asked: boolean): Promise<QueueItem[]> {
  // Loaded on demand: the voice router depends on the player.
  const { moodForYou } = await import("./VoiceCommandRouter");
  const used = new Set(queue.map(songKey));
  const [{ tracks }, taste] = await Promise.all([moodForYou(mood).catch(() => ({ tracks: [] as QueueItem[] })), getTaste()]);
  const lately = suggestedLately();
  // The owner's artists and the ones close to them first, and what was not suggested lately; the
  // mood's popular songs only when there is nothing else.
  const ranked = tracks.map((t, i) => ({ t, r: affinity(taste, t.artist) * 1.4 - i / Math.max(60, tracks.length) - (lately.has(songKey(t)) ? 1 : 0) + Math.random() * 0.35 }))
    .sort((a, b) => b.r - a.r);
  const out: QueueItem[] = [];
  const perArtist = new Map<string, number>();
  for (const { t } of ranked) {
    const key = songKey(t);
    const n = perArtist.get(lead(t.artist)) ?? 0;
    if (used.has(key) || n >= 3 || out.length >= count) continue;
    used.add(key);
    perArtist.set(lead(t.artist), n + 1);
    out.push({ ...t, mood: mood.spoken, moodKey: mood.key, moodAsked: asked || undefined, continuation: true });
  }
  return out;
}
