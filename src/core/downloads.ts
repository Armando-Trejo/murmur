import { useSyncExternalStore } from "react";
import { Audio, isNative } from "../native";
import { db } from "./db";
import { stripQueueFields } from "./libraryEdit";
import { dropFile } from "./offlineFiles";
import { allowSmart, disownSmart, skipSmart } from "./smartDownloads";
import { isBlocked } from "./blockedUploads";
import { anotherVersion, youtubeTwin } from "./spotifyBridge";
import type { QueueItem } from "./types";

/**
 * Songs, playlists and albums the listener downloads. One song at a time, in the order asked; a song
 * that cannot be downloaded does not stop the rest, a lost connection waits, and what was left goes
 * on when MURMUR opens again. Spotify songs are downloaded from their YouTube Music version.
 */
export type DownloadPhase = "waiting" | "active" | "failed";
export interface DownloadsState {
  /** Songs waiting, downloading or that could not be downloaded. The ones ready have `offlinePath`. */
  songs: ReadonlyMap<string, DownloadPhase>;
  /** Of the current round. */
  done: number;
  total: number;
  title?: string;
  /** Why nothing moves right now. */
  hold?: "offline" | "wifi";
}

const QUEUE_KEY = "downloads.queue";
const RETRIES = 3;
const EMPTY: DownloadsState = { songs: new Map(), done: 0, total: 0 };
let state = EMPTY;
let queue: QueueItem[] = [];
let failed = new Map<string, QueueItem>();
let active: QueueItem | undefined;
let wifiOnly = false;
let running = false;
let wake: (() => void) | undefined;
const listeners = new Set<() => void>();
type Finished = { done: number; failed: number; reason?: string; ids: string[]; full?: boolean };
/** The owner stopped what was left: there is nothing to announce. */
let halted = false;
const finished = new Set<(result: Finished) => void>();

export const getDownloads = () => state;
export function subscribeDownloads(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
export const useDownloads = () => useSyncExternalStore(subscribeDownloads, getDownloads);
/** Once per round, when nothing is left waiting. */
export function onDownloadsFinished(listener: (result: Finished) => void) { finished.add(listener); return () => { finished.delete(listener); }; }

function publish(change: Partial<DownloadsState> = {}) {
  const songs = new Map<string, DownloadPhase>();
  for (const id of failed.keys()) songs.set(id, "failed");
  for (const t of queue) songs.set(t.id, "waiting");
  if (active) songs.set(active.id, "active");
  state = { ...state, ...change, songs };
  listeners.forEach((listener) => listener());
}
const remember = () =>
  db.settings.put({ key: QUEUE_KEY, value: { tracks: active ? [active, ...queue] : queue, wifiOnly } }).catch(() => {});

/** A Spotify song waiting in the queue with its YouTube audio is stored as the Spotify song it is. */
const original = (track: QueueItem): QueueItem => {
  const song = stripQueueFields(track);
  return song.bridgedFrom === "spotify" && song.spotifyUri
    ? { ...song, source: "spotify", videoId: undefined, bridgedFrom: undefined } : song;
};

/** Adds songs to the downloads. Returns how many were not on the phone yet. */
export async function downloadSongs(tracks: QueueItem[]): Promise<number> {
  if (!isNative) throw new Error("La descarga de audio requiere MURMUR en Android.");
  const ids = [...new Set(tracks.map((t) => t.id))];
  const rows = new Map((await db.tracks.bulkGet(ids)).flatMap((t) => (t ? [[t.id, t] as const] : [])));
  const ready = ids.filter((id) => rows.get(id)?.offlinePath);
  // Asked by hand: from now on the smart downloads never remove them.
  await Promise.all([disownSmart(ready), allowSmart(ids)]);
  const busy = new Set([...queue.map((t) => t.id), ...(active ? [active.id] : [])]);
  let added = 0;
  for (const track of tracks) {
    if (busy.has(track.id) || rows.get(track.id)?.offlinePath) continue;
    busy.add(track.id);
    failed.delete(track.id);
    queue.push(original(rows.get(track.id) ?? track));
    added++;
  }
  if (added) {
    halted = false;
    publish({ total: state.total + added });
    await remember();
    void work();
  }
  return added;
}

/** Stops the songs given, or everything waiting. What is already on the phone stays. */
export async function cancelDownloads(ids?: Iterable<string>) {
  const gone = ids && new Set(ids);
  const out = (t: QueueItem) => !gone || gone.has(t.id);
  const before = queue.length + (active ? 1 : 0);
  queue = queue.filter((t) => !out(t));
  if (active && out(active)) active = undefined;
  if (!gone) failed.clear(); else gone.forEach((id) => failed.delete(id));
  if (!queue.length && !active) { wifiOnly = false; halted = before > 0; }
  publish({ total: Math.max(state.done, state.total - (before - queue.length - (active ? 1 : 0))) });
  wake?.();
  await remember();
}

export function retryFailed(ids?: Iterable<string>) {
  const wanted = ids && new Set(ids);
  const again = [...failed.values()].filter((t) => !wanted || wanted.has(t.id));
  return downloadSongs(again);
}
export function dismissFailed() { failed.clear(); publish(); }

/** Only over Wi-Fi from here on, until this round ends. */
export async function waitForWifi(value = true) {
  if (!queue.length && !active) return;
  wifiOnly = value;
  wake?.();
  await remember();
}

/** Frees the space of these songs. They stay in the library and play online. */
export async function removeDownloads(ids: string[]) {
  await cancelDownloads(ids);
  // Otherwise the smart downloads would bring back the most played ones in an hour.
  await Promise.all([disownSmart(ids), skipSmart(ids)]);
  for (const track of await db.tracks.bulkGet(ids))
    if (track?.offlinePath) await dropFile(track.id, track.offlinePath);
}

const pause = (ms: number) => new Promise<void>((resolve) => {
  const timer = setTimeout(end, ms);
  function end() { clearTimeout(timer); if (wake === end) wake = undefined; resolve(); }
  wake = end;
});

/** Waits here while there is no signal, or no Wi-Fi when that was asked. */
async function connected() {
  while (active) {
    const network = await Audio.networkState().catch(() => ({ online: true, metered: false }));
    const hold = !network.online ? "offline" as const : wifiOnly && network.metered ? "wifi" as const : undefined;
    if (hold !== state.hold) publish({ hold });
    if (!hold) return;
    await pause(8000);
  }
}

const codeOf = (error: unknown) => (error as { code?: string })?.code ?? "";
const stopped = () => Object.assign(new Error("Descarga detenida"), { code: "CANCELLED" });

/** The upload to download, skipping the ones YouTube does not play here. */
async function videoFor(track: QueueItem, refused: Set<string>) {
  const bad = (id?: string) => !id || refused.has(id) || isBlocked(id);
  if (track.source === "youtube" && !bad(track.videoId)) return track.videoId!;
  const twin = track.source === "spotify" ? await youtubeTwin(track) : undefined;
  if (twin && !bad(twin.videoId)) return twin.videoId;
  const other = await anotherVersion(track, (id) => bad(id));
  if (!other) throw Object.assign(new Error("No encontré esta canción en YouTube."), { code: "NO_VERSION" });
  return other.videoId;
}

async function fetchSong(track: QueueItem) {
  const refused = new Set<string>();
  let tries = 0;
  for (;;) {
    await connected();
    if (active !== track) throw stopped();
    let videoId = "";
    try {
      videoId = await videoFor(track, refused);
      if (active !== track) throw stopped();
      return (await Audio.downloadOfflineAudio({ videoId, fileName: track.title })).path;
    } catch (error) {
      const code = codeOf(error);
      if (code === "CANCELLED" || code === "NO_VERSION" || code === "STORAGE_FULL") throw error;
      if (videoId && /^(AUDIO_BLOCKED|AUDIO_UNAVAILABLE|AUDIO_NOT_DOWNLOADABLE)$/.test(code) && refused.size < 3) {
        refused.add(videoId);
        continue;
      }
      // Without signal the wait does not count: it goes on when the connection is back.
      const online = (await Audio.networkState().catch(() => undefined))?.online ?? true;
      if (!online) continue;
      if (++tries >= RETRIES) throw error;
      await pause(code === "AUDIO_RATE_LIMIT" ? 30_000 * tries : 2000 * tries);
    }
  }
}

/** False when the song was deleted from the library while it downloaded. */
async function keep(track: QueueItem, path: string, wasDeleted: boolean) {
  return db.transaction("rw", db.tracks, async () => {
    const stored = await db.tracks.get(track.id);
    if (stored?.deleted && !wasDeleted) return false;
    // Downloading a song does not mark it in Guardadas.
    if (stored && !stored.deleted) await db.tracks.update(track.id, { offlinePath: path });
    else await db.tracks.put({ ...track, offlinePath: path, saved: false, deleted: undefined });
    return true;
  });
}

async function work() {
  if (running) return;
  running = true;
  let reason: string | undefined;
  let full: true | undefined;
  const ids: string[] = [];
  let lost = 0;
  try {
    while (queue.length) {
      const track = (active = queue.shift()!);
      publish({ title: track.title });
      void Audio.showDownloads({ title: track.title, done: state.done, total: state.total }).catch(() => {});
      try {
        const stored = await db.tracks.get(track.id);
        const path = stored?.offlinePath ?? (await fetchSong(track));
        if (active !== track) {
          // Stopped while the last bytes were arriving: nothing is left on the phone.
          if (!stored?.offlinePath) await dropFile(track.id, path);
          continue;
        }
        if (!(await keep(track, path, !!stored?.deleted))) { await dropFile(track.id, path); active = undefined; publish({ total: Math.max(state.done, state.total - 1) }); continue; }
        // The smart downloads may have been on this same song.
        await disownSmart([track.id]);
        ids.push(track.id);
        active = undefined;
        publish({ done: state.done + 1 });
      } catch (error) {
        if (active !== track) continue;
        active = undefined;
        lost++;
        reason = (error as Error)?.message;
        failed.set(track.id, track);
        if (codeOf(error) === "STORAGE_FULL") {
          full = true;
          for (const rest of queue) { failed.set(rest.id, rest); lost++; }
          queue = [];
        }
        publish({ total: Math.max(state.done, state.total - 1) });
      }
      await remember();
    }
  } finally {
    running = false;
    active = undefined;
    wifiOnly = false;
    publish({ done: 0, total: 0, title: undefined, hold: undefined });
    await remember();
    if (!running) void Audio.hideDownloads().catch(() => {});
    if (!halted && (ids.length || lost)) finished.forEach((listener) => listener({ done: ids.length, failed: lost, reason, ids, ...(full && { full }) }));
  }
}

/**
 * On start: songs whose file is not on this phone (a restored library) are no longer marked, and what
 * was left waiting goes on.
 */
export async function resumeDownloads() {
  if (!isNative) return;
  const there = await Audio.offlineFiles().catch(() => undefined);
  if (Array.isArray(there?.paths)) {
    const paths = new Set(there!.paths);
    const missing = await db.tracks.filter((t) => !!t.offlinePath && !paths.has(t.offlinePath)).toArray();
    for (const t of missing) await db.tracks.update(t.id, { offlinePath: undefined });
    await disownSmart(missing.map((t) => t.id));
  }
  const left = (await db.settings.get(QUEUE_KEY))?.value as { tracks?: QueueItem[]; wifiOnly?: boolean } | undefined;
  if (!Array.isArray(left?.tracks) || !left!.tracks.length || running) return;
  await downloadSongs(left!.tracks);
  if (left!.wifiOnly) await waitForWifi();
}
if (typeof window !== "undefined") window.addEventListener("online", () => wake?.());

/** For tests. */
export function resetDownloads() {
  queue = []; failed = new Map(); active = undefined; wifiOnly = false; wake?.(); state = EMPTY;
}

/** How much of a playlist or an album is on the phone. */
export function downloadStatus(tracks: QueueItem[], onPhone: (id: string) => boolean, downloads: DownloadsState) {
  const ids = [...new Set(tracks.map((t) => t.id))];
  const ready = ids.filter(onPhone).length;
  let pending = 0;
  let missed = 0;
  for (const id of ids) {
    if (onPhone(id)) continue;
    const phase = downloads.songs.get(id);
    if (phase === "failed") missed++;
    else if (phase) pending++;
  }
  return { total: ids.length, ready, pending, missed, complete: ids.length > 0 && ready === ids.length };
}
