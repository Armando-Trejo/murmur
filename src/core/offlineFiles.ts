import { Audio } from "../native";
import { db } from "./db";

/** The video a downloaded file holds: the app names them «título-<videoId>.m4a|webm». */
export const videoIdFromPath = (path?: string) => /-([A-Za-z0-9_-]{11})\.(?:m4a|webm)$/.exec(path ?? "")?.[1];

/** Takes the file from a song; it leaves the phone when no other song plays from it. */
export async function dropFile(trackId: string, path: string) {
  const track = await db.tracks.get(trackId);
  if (track?.offlinePath === path) await db.tracks.update(trackId, { offlinePath: undefined });
  const shared = await db.tracks.filter((t) => t.id !== trackId && t.offlinePath === path).count();
  if (!shared) await Audio.deleteOfflineAudio({ path }).catch(() => {});
}
