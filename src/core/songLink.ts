import { Audio, Auth } from "../native";
import { spotifyTrack } from "./DiscoveryEngine";
import type { QueueItem } from "./types";

/**
 * A link to one song on Spotify or YouTube, as people paste it: with the sentence the app adds
 * when sharing, with tracking parameters, short or from another country's site.
 */
export type SongLink = { platform: "spotify" | "youtube"; id: string };
export type LinkKind = SongLink | "list" | "short" | "other" | undefined;

export function readSongLink(text: string): LinkKind {
  const uri = text.match(/\bspotify:track:([A-Za-z0-9]{22})\b/);
  if (uri) return { platform: "spotify", id: uri[1] };
  const found = text.match(/(?:https?:\/\/|\b(?=(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\/|open\.spotify\.com\/|spotify\.link\/))[^\s<>"']+/i);
  if (!found) return undefined;
  let url: URL;
  try { url = new URL(/^https?:/i.test(found[0]) ? found[0] : "https://" + found[0]); } catch { return "other"; }
  const host = url.hostname.toLowerCase();
  if (host === "spotify.link" || host === "spotify.app.link") return "short";
  if (host === "open.spotify.com") {
    const id = url.pathname.match(/\/track\/([A-Za-z0-9]{22})/)?.[1];
    return id ? { platform: "spotify", id } : "list";
  }
  if (host === "youtu.be" || /(^|\.)youtube\.com$/.test(host)) {
    const id = host === "youtu.be" ? url.pathname.slice(1)
      : url.searchParams.get("v") ?? url.pathname.match(/\/(?:shorts|live|embed)\/([\w-]+)/)?.[1];
    return id && /^[\w-]{11}$/.test(id) ? { platform: "youtube", id } : "list";
  }
  return "other";
}

export async function songFromLink(link: SongLink): Promise<QueueItem> {
  return link.platform === "spotify"
    ? spotifyTrack((await Auth.spotifyRequest({ path: "/tracks/" + link.id })).data)
    : (await Audio.getTrackInfo({ videoId: link.id })).track;
}
