import { Audio, isNative } from "../native";
import { tasteHistory } from "./tasteGuard";
import { db } from "./db";
import { listeningStats } from "./musicOrder";
import { dropFile } from "./offlineFiles";
import { youtubeTwin } from "./spotifyBridge";
import type { QueueItem } from "./types";

/**
 * "Descargas inteligentes": your most played songs are kept on the phone so they play without
 * network, start instantly and cost no data again. Runs only on an unmetered network (Wi-Fi),
 * one song at a time; songs that leave your top are removed, but only the ones this feature
 * downloaded (manual downloads are never touched). Spotify songs use their YouTube Music twin.
 */
export const SMART_LIMIT = 30;
const ENABLED_KEY = "smartDownloads.enabled";
const OWNED_KEY = "smartDownloads.owned"; // trackId -> path, only what this feature downloaded

export async function smartDownloadsEnabled() {
  return ((await db.settings.get(ENABLED_KEY))?.value as boolean | undefined) ?? true;
}
export async function setSmartDownloads(value: boolean) {
  await db.settings.put({ key: ENABLED_KEY, value });
  if (!value) await clearSmartDownloads();
}

async function owned() {
  return ((await db.settings.get(OWNED_KEY))?.value as Record<string, string> | undefined) ?? {};
}

/** Changes the list in one step: a run and a download by hand may write it at the same time. */
async function changeOwned(change: (files: Record<string, string>) => void) {
  await db.transaction("rw", db.settings, async () => {
    const files = { ...(await owned()) };
    change(files);
    await db.settings.put({ key: OWNED_KEY, value: files });
  });
}
/** These songs were downloaded by hand (or removed): they are no longer this feature's. */
export const disownSmart = async (ids: string[]) => { if (ids.length) await changeOwned((files) => ids.forEach((id) => { delete files[id]; })); };

const SKIP_KEY = "smartDownloads.skip"; // downloads the listener removed: not brought back
const skipped = async () => ((await db.settings.get(SKIP_KEY))?.value as string[] | undefined) ?? [];
export const skipSmart = async (ids: string[]) => db.settings.put({ key: SKIP_KEY, value: [...new Set([...(await skipped()), ...ids])].slice(-2000) });
export async function allowSmart(ids: string[]) {
  const all = await skipped();
  const left = all.filter((id) => !ids.includes(id));
  if (left.length !== all.length) await db.settings.put({ key: SKIP_KEY, value: left });
}

/** Removes everything this feature downloaded (turning it off frees the space). */
export async function clearSmartDownloads() {
  const files = await owned();
  for (const [trackId, path] of Object.entries(files)) await dropFile(trackId, path);
  await db.settings.put({ key: OWNED_KEY, value: {} });
}

/** The songs that deserve a local copy: most played, saved or not, at least 2 full listens. */
export function topSongs(tracks: QueueItem[], stats: ReturnType<typeof listeningStats>, limit = SMART_LIMIT) {
  return tracks
    .filter((t) => (stats[t.id]?.plays ?? 0) >= 2)
    .sort((a, b) => (stats[b.id]?.plays ?? 0) - (stats[a.id]?.plays ?? 0))
    .slice(0, limit);
}

let running = false;

export async function runSmartDownloads(onProgress?: (done: number, total: number) => void) {
  if (!isNative || running || !(await smartDownloadsEnabled())) return;
  running = true;
  try {
    const network = await Audio.networkState().catch(() => undefined);
    if (!network?.online || network.metered) return;
    const [tracks, history] = await Promise.all([db.tracks.toArray(), db.history.toArray()]);
    const top = topSongs(tracks.filter((t) => !t.deleted), listeningStats(tasteHistory(history, tracks)));
    const files = await owned();
    const keep = new Set(top.map((t) => t.id));

    // Free the space of songs that left the top (only our own downloads).
    for (const [trackId, path] of Object.entries(files)) {
      if (keep.has(trackId)) continue;
      // Asked by hand in the meantime: it stays.
      if ((await owned())[trackId] !== path) continue;
      await changeOwned((all) => { delete all[trackId]; });
      await dropFile(trackId, path);
    }

    const removed = new Set(await skipped());
    const pending = top.filter((t) => !t.offlinePath && !removed.has(t.id));
    let done = 0;
    for (const track of pending) {
      // Stop as soon as the phone leaves Wi-Fi.
      const now = await Audio.networkState().catch(() => undefined);
      if (!now?.online || now.metered) break;
      const videoId = track.videoId ?? (track.source === "spotify" ? (await youtubeTwin(track).catch(() => undefined))?.videoId : undefined);
      if (!videoId) continue;
      try {
        if ((await db.tracks.get(track.id))?.offlinePath) continue;
        const { path } = await Audio.downloadOfflineAudio({ videoId, fileName: track.title });
        const now = await db.tracks.get(track.id);
        if (!now || now.offlinePath || now.deleted) continue;
        await db.tracks.update(track.id, { offlinePath: path });
        await changeOwned((all) => { all[track.id] = path; });
        onProgress?.(++done, pending.length);
      } catch {
        /* One failed song does not stop the rest. */
      }
    }
  } finally {
    running = false;
  }
}
