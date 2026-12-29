import { db } from "./db";
import { Audio, isNative } from "../native";
import { artworkOptions, bringPicture } from "./artwork";
import { carTrack, savedTwins, type AutoTrack } from "./autoLibrary";
import { songKey } from "./blendMixes";
import { isBlocked } from "./blockedUploads";
import { isLiked } from "./libraryEdit";
import { listeningStats } from "./musicOrder";
import { videoIdFromPath } from "./offlineFiles";
import { topSongs } from "./smartDownloads";
import type { YouTubeSong } from "./spotifyBridge";
import { tasteHistory } from "./tasteGuard";
import type { HistoryEntry, QueueItem } from "./types";

/**
 * «Seguir sin señal»: what the phone may put on by itself when the connection goes away, in order of
 * preference. The list lives on the phone, so it also works with MURMUR's screen closed; the native
 * side (OfflineReserve.kt) only uses the songs whose sound is whole on the phone at that moment.
 */
export interface KeptSong extends AutoTrack { tags: string[] }

export const RESERVE_LIMIT = 200;
/**
 * The room each group is sure of, in the order it is heard: most played, favourites, recent and
 * downloads. Without it a long history of played songs would leave out what was heard today, which is
 * what the phone is most likely to still hold. What a group does not use goes to the others.
 */
const SHARES = [80, 40, 40, 40];
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** The song as the phone's own player starts it, or nothing if it would need the network to find out. */
function playable(t: QueueItem, twin?: YouTubeSong | null): KeptSong | undefined {
  const song = carTrack(t, true, twin);
  const videoId = song?.videoId ?? videoIdFromPath(song?.offlinePath);
  if (!song || !videoId || !YOUTUBE_ID.test(videoId)) return undefined;
  // YouTube refuses it on this phone: only its download sounds.
  if (isBlocked(videoId) && !song.offlinePath) return undefined;
  return { ...song, source: "youtube", videoId, bridgedFrom: song.bridgedFrom ?? t.bridgedFrom, tags: t.tags ?? [] };
}

export async function buildReserve(): Promise<KeptSong[]> {
  const [tracks, history] = await Promise.all([db.tracks.toArray(), db.history.toArray()]);
  const own = tracks.filter((t) => !t.deleted && !t.unliked);
  const byId = new Map(own.map((t) => [t.id, t]));
  const twins = await savedTwins(own);
  const trusted = tasteHistory(history, tracks);
  /** «Siguiente» past the middle of a song is not turning it down: it was heard. */
  const enough = (e: HistoryEntry) =>
    e.seconds >= 30 && (!e.skipped || e.seconds >= (byId.get(e.trackId)?.duration || 240) / 2);
  /** Really heard, newest first. */
  const heard = (entries: HistoryEntry[]) =>
    [...new Set(entries.filter((e) => !e.guest && enough(e)).sort((a, b) => b.at - a.at).map((e) => e.trackId))]
      .flatMap((id) => byId.get(id) ?? []);
  const groups = [
    topSongs(own, listeningStats(trusted), RESERVE_LIMIT),
    own.filter(isLiked).sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0)),
    // What is not your taste yet (the first days, a song somebody asked for) only after what already is.
    [...heard(trusted), ...heard(history)],
    own.filter((t) => t.offlinePath),
  ];
  // The same song may be here twice, and only one of them downloaded: that one surely sounds.
  const files = new Map(own.filter((t) => t.offlinePath).map((t) => [songKey(t), t]));
  const lists = groups.map((): KeptSong[] => []);
  const used = new Set<string>();
  let room = RESERVE_LIMIT;
  const fill = (share: (group: number) => number) => groups.forEach((group, i) => {
    for (const listed of group) {
      if (!room || lists[i].length >= share(i)) return;
      const t = files.get(songKey(listed)) ?? listed;
      const song = playable(t, twins.get(t.id));
      if (!song) continue;
      const keys = [song.id, song.videoId!, songKey(t)];
      if (keys.some((key) => used.has(key))) continue;
      keys.forEach((key) => used.add(key));
      lists[i].push(song);
      room--;
    }
  });
  fill((i) => SHARES[i]);
  fill(() => RESERVE_LIMIT);
  return lists.flat();
}

/** The covers of the first ones, so that they also have a face without signal; only where the data is free. */
async function bringCovers(tracks: KeptSong[]) {
  for (const track of tracks.slice(0, 60)) {
    const { online, metered } = await Audio.networkState();
    if (!online || metered) return;
    await bringPicture(artworkOptions(track, "small"));
  }
}

let pending: ReturnType<typeof setTimeout> | undefined;
let sent = "";
/** Hands the list to the phone (at most every 30 s and only when it changed). */
export function syncReserve(delayMs = 30_000) {
  if (!isNative || pending) return;
  pending = setTimeout(() => {
    pending = undefined;
    void buildReserve().then(async (tracks) => {
      const json = JSON.stringify({ tracks });
      if (json === sent) return;
      await Audio.setReserve({ json });
      sent = json;
      await bringCovers(tracks);
    }).catch(() => { /* the phone keeps the list it had */ });
  }, delayMs);
}
