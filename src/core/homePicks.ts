import { AUTO_PREFIX, DAILY_ID, WEEKLY_ID } from "./autoMixes";
import { artworkFor } from "./artwork";
import type { HistoryEntry, Playlist, QueueItem } from "./types";

/** One square of Inicio: a song that plays, or a list that opens. */
export interface HomePick {
  id: string;
  title: string;
  subtitle: string;
  cover: { artworkUrl?: string; videoId?: string; customArtwork?: string };
  track?: QueueItem;
  playlistId?: string;
}
interface Source { history: HistoryEntry[]; tracks: QueueItem[]; playlists: Playlist[]; now?: number }
const DAY = 86_400_000;

const heard = (entry: HistoryEntry) => !entry.skipped && !entry.guest && entry.seconds >= 20;
const songPick = (track: QueueItem): HomePick => ({ id: track.id, title: track.title, subtitle: track.artist, cover: track, track });

/** Your songs from the most to the least played, where a play weighs half every two weeks; then the newest saved. */
export function favouriteSongs({ history, tracks, now = Date.now() }: Omit<Source, "playlists">): QueueItem[] {
  const weight = new Map<string, number>();
  for (const entry of history) if (heard(entry))
    weight.set(entry.trackId, (weight.get(entry.trackId) ?? 0) + 0.5 ** (Math.max(0, now - entry.at) / (14 * DAY)));
  return tracks.filter((track) => weight.has(track.id) || track.saved !== false)
    .sort((a, b) => (weight.get(b.id) ?? 0) - (weight.get(a.id) ?? 0) || (b.addedAt ?? 0) - (a.addedAt ?? 0));
}

function lists({ history, tracks, playlists, now = Date.now() }: Source): HomePick[] {
  const byId = new Map(tracks.map((track) => [track.id, track]));
  const plays = new Set(history.filter((entry) => heard(entry) && now - entry.at < 30 * DAY).map((entry) => entry.trackId));
  const rank = (list: Playlist) => list.trackIds.filter((id) => plays.has(id)).length / Math.sqrt(Math.max(12, list.trackIds.length));
  const pick = (list: Playlist): HomePick => ({
    id: list.id, title: list.title, playlistId: list.id,
    subtitle: list.kind === "album" ? list.artist ?? "Álbum" : `${list.trackIds.length} canciones`,
    cover: list.artworkUrl || list.customArtwork ? list
      : { artworkUrl: list.trackIds.slice(0, 40).map((id) => artworkFor(byId.get(id))).find(Boolean) },
  });
  const mine = playlists.filter((list) => list.trackIds.length && !list.id.startsWith(AUTO_PREFIX))
    .sort((a, b) => rank(b) - rank(a) || (b.addedAt ?? 0) - (a.addedAt ?? 0));
  const discoveries = [DAILY_ID, WEEKLY_ID].flatMap((id) => playlists.find((list) => list.id === id && list.trackIds.length) ?? []);
  return [...mine.slice(0, 5), ...discoveries, ...mine.slice(5)].map(pick);
}

/** «Tu cuadrícula»: up to two pages of nine, songs with a list here and there. Only full rows. */
export function dialPicks(source: Source): HomePick[] {
  const songs = favouriteSongs(source).slice(0, 18).map(songPick);
  const picks = [...songs];
  lists(source).slice(0, 4).forEach((list, index) => picks.splice([1, 5, 11, 15][index], 0, list));
  const page = picks.slice(0, 18);
  // A second page with a single row looks unfinished: complete pages, or full rows of the first one.
  const count = page.length >= 15 ? page.length - page.length % 3 : Math.min(9, page.length - page.length % 3);
  return page.slice(0, count);
}

/** «Accesos directos»: eight at most, your lists first. Always an even number. */
export function tilePicks(source: Source): HomePick[] {
  const found = lists(source).slice(0, 5);
  const picks = [...found, ...favouriteSongs(source).slice(0, 8 - found.length).map(songPick)];
  return picks.slice(0, picks.length - picks.length % 2);
}

/** «Redescubre lo tuyo»: yours that have not played for two days, another choice each day, with a discovery in each column. */
export function quickPicks(source: Source): QueueItem[] {
  const { history, tracks, playlists, now = Date.now() } = source;
  const recent = new Set(history.filter((entry) => now - entry.at < 2 * DAY).map((entry) => entry.trackId));
  const day = Math.floor(now / DAY);
  const turn = (id: string) => [...id + day].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 99_991, 7);
  const all = favouriteSongs(source);
  const rested = all.filter((track) => !recent.has(track.id));
  const own = (rested.length >= 8 ? rested : all).slice(0, 120).sort((a, b) => turn(a.id) - turn(b.id));
  const daily = playlists.find((list) => list.id === DAILY_ID)?.trackIds ?? [];
  const ownIds = new Set(own.map((track) => track.id));
  const fresh = daily.flatMap((id) => (ownIds.has(id) ? [] : tracks.find((track) => track.id === id) ?? []));
  const picks: QueueItem[] = [];
  for (const track of own) {
    if (picks.length >= 16) break;
    if (picks.length % 4 === 2 && fresh.length) picks.push(fresh.shift()!);
    picks.push(track);
  }
  return picks.length > 4 ? picks.slice(0, Math.min(16, picks.length - picks.length % 4)) : picks;
}
