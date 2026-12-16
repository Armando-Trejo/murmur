import { Audio, Auth, isNative } from "../native";
import { creditedArtists } from "../components/ArtistProfile";
import { isBlocked } from "./blockedUploads";
import { normalize, parseFanUpload, stripTitleNoise, unknownArtist } from "./FanUploadParser";
import { onSpotify } from "./platforms";
import { unwrapSpotifyTrack } from "./SpotifyLibrary";
import { anotherVersion, sameUnsigned, spotifyViaYouTube } from "./spotifyBridge";
import type { QueueItem } from "./types";

/** Uploads of one song tried before going on with the next one. */
const MAX_UPLOADS = 3;
const LOOKUP_MS = 8_000;
const inTime = <T,>(work: Promise<T>) => Promise.race([work.catch(() => undefined), new Promise<undefined>((done) => setTimeout(() => done(undefined), LOOKUP_MS))]);

/** The song as it would be looked for elsewhere: «Artista - Canción» split, and no made-up artist. */
export function lookedFor(track: QueueItem): { song: QueueItem; known: boolean } {
  const nobody = !track.artist || unknownArtist.test(track.artist) || /^youtube(?: music)?$/i.test(track.artist);
  const channel = normalize(creditedArtists(track.channelTitle ?? "")[0] ?? "");
  const parsed = parseFanUpload(track.title);
  if (nobody && parsed.candidateArtist) return { song: { ...track, title: parsed.title, artist: parsed.candidateArtist }, known: true };
  const title = stripTitleNoise(track.title) || track.title;
  // An uploader such as «fresh music» is not the artist: nothing is compared against it.
  if (nobody || (channel && channel === normalize(track.artist))) return { song: { ...track, title, artist: nobody ? "" : track.artist }, known: false };
  return { song: { ...track, title }, known: true };
}

/**
 * A song without an artist: the upload's full title comes from the search, and the artist from other
 * uploads of the very same song («El De Las R's - Beretta (De Los Cerros La Escuela)»).
 */
async function identify(track: QueueItem): Promise<{ song: QueueItem; known: boolean }> {
  const first = lookedFor(track);
  if (first.known) return first;
  const search = (query: string) => Audio.searchYouTube({ query }).then((r) => r.tracks ?? []).catch(() => [] as QueueItem[]);
  let rows = await search(track.title);
  let meant = first;
  const own = rows.find((t) => t.videoId === track.videoId);
  if (own && normalize(own.title) !== normalize(track.title)) {
    meant = lookedFor({ ...track, title: own.title, artist: "", channelTitle: own.channelTitle });
    if (meant.known) return meant;
    rows = await search(meant.song.title);
  }
  for (const row of rows) {
    const other = parseFanUpload(row.title);
    if (row.videoId !== track.videoId && other.candidateArtist && sameUnsigned(meant.song, { title: other.title, duration: row.duration }))
      return { song: { ...meant.song, artist: other.candidateArtist }, known: true };
  }
  return meant;
}

/** Without an artist to compare, only the same title with the same length counts. */
async function byTitleOnSpotify(song: QueueItem): Promise<QueueItem | undefined> {
  if (!song.duration || !normalize(song.title).includes(" ")) return undefined;
  const { data } = await Auth.spotifyRequest({ path: "/search?type=track&limit=10&q=" + encodeURIComponent(song.title) });
  return ((data?.tracks?.items ?? []) as unknown[]).map(unwrapSpotifyTrack)
    .find((item) => !!item?.spotifyUri && sameUnsigned(song, item));
}

async function fromSpotify(track: QueueItem, { song, known }: { song: QueueItem; known: boolean }): Promise<QueueItem | undefined> {
  // A Spotify song that was playing its YouTube copy goes back to Spotify itself.
  if (track.bridgedFrom === "spotify" && track.spotifyUri) return { ...track, source: "spotify", videoId: undefined, bridgedFrom: undefined };
  const found = (song.artist ? await onSpotify(song).catch(() => undefined) : undefined) ?? (known ? undefined : await byTitleOnSpotify(song));
  if (!found) return undefined;
  const { queueId, smart, continuation, pickedBy, firstTime, moodKey, moodAsked, jamGuest, userQueued } = track;
  return { ...found, artworkUrl: found.artworkUrl || track.artworkUrl, saved: track.saved, queueId, smart, continuation, pickedBy, firstTime, moodKey, moodAsked, jamGuest, userQueued };
}

/**
 * Where else a song that will not open can play: Spotify's own recording when this account plays it,
 * else another YouTube upload of the same song. `tried` collects what already failed («spotify» and
 * video ids), so a song never goes round in circles.
 */
export async function otherSource(track: QueueItem, tried: Set<string>, onlySpotify = false): Promise<QueueItem | undefined> {
  if (!isNative) return undefined;
  if (track.videoId) tried.add(track.videoId);
  const meant = (await inTime(identify(track))) ?? lookedFor(track);
  if (!tried.has("spotify")) {
    tried.add("spotify");
    if (!spotifyViaYouTube()) {
      const found = await inTime(fromSpotify(track, meant));
      if (found) return { ...found, platformSet: true };
    }
  }
  if (onlySpotify || [...tried].filter((x) => x !== "spotify").length > MAX_UPLOADS) return undefined;
  const { song } = meant;
  // «YouTube» was never the artist: the one just found takes its place.
  const credit = lookedFor(track).known || !song.artist ? {} : { title: song.title, artist: song.artist };
  const other = await inTime(anotherVersion(song, (id) => tried.has(id) || isBlocked(id)));
  return other && { ...track, ...credit, videoId: other.videoId, duration: track.duration || other.duration, offlinePath: undefined, platformSet: true };
}
