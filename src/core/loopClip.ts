import { Capacitor } from "@capacitor/core";
import { Audio, isNative } from "../native";
import { creditedArtists } from "../components/ArtistProfile";
import { isBlocked } from "./blockedUploads";
import { db } from "./db";
import { normalize } from "./FanUploadParser";
import type { Bars } from "./letterbox";
import { lookedFor } from "./otherSource";
import { similarity } from "./SourceResolver";
import { youtubeTwin, type YouTubeSong } from "./spotifyBridge";
import type { QueueItem } from "./types";

/**
 * «Video de fondo»: a few silent seconds of the song's video, looping behind the big player. This decides
 * which upload they come from and when the phone may fetch them; the native side cuts and keeps the file.
 * Nothing here is worth a notice: whatever goes wrong, the cover simply stays.
 */

/* ------------------------------------------ Opciones ------------------------------------------ */

export type ClipMode = "always" | "wifi" | "never";
const MODE_KEY = "murmur.playerVideo";
const listeners = new Set<() => void>();

export function clipMode(): ClipMode {
  const saved = typeof localStorage === "undefined" ? null : localStorage.getItem(MODE_KEY);
  return saved === "wifi" || saved === "never" ? saved : "always";
}
export function setClipMode(mode: ClipMode) {
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* no storage */ }
  if (mode === "never") releaseClips();
  listeners.forEach((listener) => listener());
}
export const onClipMode = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/* --------------------------------------- Which video it is --------------------------------------- */

/** Uploads that are not the song's own video, unless the song itself is called that way. */
const UNWANTED = /\b(?:lyrics?|lyric|letras?|karaoke|audio|visuali[sz]er|visualizador|cover|instrumental|live|en vivo|en directo|directo|concert|concierto|acoustic|acustic[oa]|unplugged|sessions?|sesion(?:es)?|tour|festival|remix|mix|mashup|version|sped up|speed up|slowed|reverb|8d|nightcore|loop|1 hour|una hora|teaser|trailer|adelanto|making of|behind the scenes|detras de camaras|reaction|reaccion|tutorial|parody|parodia|dance practice|choreography|coreografia|fan ?made|unofficial|no oficial|full album|album completo)\b/g;
/** What names a real music video in a title. */
const OFFICIAL = /\b(?:official|oficial|officiel)\b.*\b(?:video|videoclip|clip|mv)\b|\b(?:video|videoclip|clip|mv)\b.*\b(?:official|oficial|officiel)\b|\b(?:videoclip|video clip|music video|m v|mv)\b/;
/** Words around the title that say nothing about which song it is. */
const DRESSING = /\b(?:official|oficial|officiel|music|video ?clip|video|clip|mv|m v|hd|hq|uhd|4k|1080p|720p|explicit|explicita?|remaster(?:ed|izad[oa])?|original|(?:19|20)\d\d)\b/g;

/** YouTube's automatic channel: its uploads are the cover and nothing else. */
const TOPIC = /-\s*topic\s*$/i;
/** A lyric video repeats one verse on screen while the song goes on. A channel may write it all together: «LETRAS4K». */
const WRITTEN = /\b(?:lyrics?|letras?|karaoke)\b/;
const WRITTEN_CHANNEL = /lyrics?(?!al)|letras|karaoke/;

const words = (text: string) => normalize(text);
const tight = (text: string) => normalize(text).replace(/ /g, "");
const bare = (text: string) => words(text).replace(DRESSING, " ").replace(/\s+/g, " ").trim() || words(text);

/** The song's name inside an upload's title: «Artista - Canción (Video Oficial) ft. Otra» → «cancion». */
function songName(title: string, artists: string[]) {
  const plain = title.replace(/\s*[([{][^)\]}]*[)\]}]/g, " ").replace(/\s(?:feat|ft|featuring)\b\.?.*$/i, "");
  const parts = (plain.trim() ? plain : title).split(/\s+[-–—]\s+|\s*[–—|•·:"“”«»]\s*/).map(bare).filter((part) => /[a-z]/.test(part) || /^\d+$/.test(part));
  const names = artists.map(words).filter(Boolean);
  const signed = (part: string) => names.some((name) => (" " + part + " ").includes(" " + name + " "));
  if (parts.length > 1) {
    const name = parts.find((part) => !signed(part));
    if (name) return name;
  }
  // One piece («Caifanes Afuera Video Oficial»), or a song called like its artist.
  const whole = parts.at(-1) ?? bare(title);
  const rest = names.reduce((text, name) => (" " + text + " ").replace(" " + name + " ", " ").trim(), whole);
  return rest || whole;
}

const ownChannel = (channel: string, artist: string) => {
  const base = (text: string) => tight(text).replace(/(?:vevo|official|oficial|music|musica|tv|channel|canal|videos?)+$/, "");
  return !!base(artist) && base(channel) === base(artist);
};
/** Whether an upload names the artist. Short names need their own word, and other alphabets are compared as written. */
function named(text: string, artist: string) {
  const name = tight(artist);
  if (!name) return text.toLowerCase().includes(artist.trim().toLowerCase());
  return name.length > 3 ? tight(text).includes(name) : (" " + words(text) + " ").includes(" " + words(artist) + " ");
}

/** Uploads that are never the picture behind the player, as their title or their channel already tells. */
const pictureless = ({ title, channelTitle = "" }: QueueItem) =>
  TOPIC.test(channelTitle) || WRITTEN.test(words(title)) || WRITTEN_CHANNEL.test(words(channelTitle));

/** Everything a title says besides the song's name: «Live Forever (Live at Knebworth)» → «live at knebworth». */
const besides = (title: string, name: string) => (" " + words(title) + " ").replace(" " + name + " ", " ");

/** The song's official videos among the results of a search, the surest first; none when no one is surely it. `not`: uploads already seen. */
export function officialVideos(track: Pick<QueueItem, "title" | "artist" | "duration">, rows: QueueItem[], not: (string | undefined)[] = []): QueueItem[] {
  const artists = creditedArtists(track.artist);
  const wanted = songName(track.title, artists);
  if (!artists.length || !wanted) return [];
  const asked = besides(track.title, wanted);
  const found: { row: QueueItem; score: number }[] = [];
  for (const row of rows) {
    const channel = row.channelTitle ?? row.artist ?? "";
    if (!row.videoId || not.includes(row.videoId) || isBlocked(row.videoId) || TOPIC.test(channel)) continue;
    const said = besides(row.title, wanted);
    if ((said.match(UNWANTED) ?? []).some((word) => !asked.includes(word))) continue;
    const own = artists.some((name) => ownChannel(channel, name));
    if (!own && !artists.some((name) => named(row.title + " " + channel, name))) continue;
    if (similarity(songName(row.title, artists), wanted) < 0.82) continue;
    // A video brings its intro and its ending, a different song or a whole film does not fit.
    const gap = track.duration > 0 && row.duration > 0 ? Math.abs(track.duration - row.duration) : Infinity;
    const room = Math.max(30, track.duration * 0.3);
    if (gap > room) continue;
    const official = OFFICIAL.test(said);
    if (!own && !official) continue;
    // The song's bare name on the artist's channel is most often an automatic upload: the cover for as long as the song lasts.
    const automatic = own && !said.trim();
    const score = (own ? 2 : 0) + (official ? 1.5 : 0) - (automatic ? 1.5 : 0) + (1 - gap / room) + Math.log10((row.viewCount ?? 0) + 1) / 10;
    found.push({ row, score });
  }
  return found.sort((a, b) => b.score - a.score).map(({ row }) => row);
}

/* ------------------------------------ When, and what is kept ------------------------------------ */

/** Skipping through songs must not fetch anything: only the one that stays gets its video. */
export const SETTLE_MS = 1500;
/** Its video is still in memory: just let the player or the new cover land first. */
export const READY_MS = 420;
const DECISION_DAYS = 60;
/** Official videos opened for a song: the first may turn out to be a fixed picture too. */
const TRIES = 2;
const IN_MEMORY = 2;

/** `bars`: the black bars found in it, kept so they are looked for only once (see core/letterbox). */
export interface LoopClip { url: string; videoId: string; bars?: Bars }
interface Decision { videoId: string | null; at: number }

const ready = new Map<string, LoopClip>();
/** Songs whose video failed: not asked again until this time, so a bad signal is not hammered. */
const resting = new Map<string, number>();
function rest(id: string, minutes: number) {
  if (resting.size > 200) resting.clear();
  resting.set(id, Date.now() + minutes * 60_000);
}
const rests = (id: string) => (resting.get(id) ?? 0) > Date.now();

/** Frees the oldest videos in memory. With the player closed one stays, so it is back at once when it opens again. */
export function releaseClips(keep = 0) {
  for (const [id, { url }] of ready) {
    if (ready.size <= keep) break;
    ready.delete(id);
    URL.revokeObjectURL(url);
  }
}

/** The phone could not play this song's video: the cover stays and it is not asked for again in a while. */
export function dropClip(id: string) {
  const clip = ready.get(id);
  if (clip) URL.revokeObjectURL(clip.url);
  ready.delete(id);
  rest(id, 30);
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((done) => {
  const end = () => { clearTimeout(timer); signal.removeEventListener("abort", end); done(); };
  const timer = setTimeout(end, ms);
  signal.addEventListener("abort", end);
});

type Network = Awaited<ReturnType<typeof Audio.networkState>>;
/** What the phone may spend on it right now. Anything unknown counts as mobile data. */
function allowance(mode: ClipMode, net?: Network) {
  const link = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  const metered = net?.metered !== false;
  return {
    sharp: !metered,
    // On a very slow signal the music needs all of it.
    savedOnly: net?.online === false || !!link?.saveData || /2g$/.test(link?.effectiveType ?? "") || (mode === "wifi" && metered),
  };
}

const decisionKey = (id: string) => "clip:v1:" + id;
async function decided(id: string): Promise<Decision | undefined> {
  const saved = (await db.settings.get(decisionKey(id)).catch(() => undefined))?.value as Decision | undefined;
  return saved && Date.now() - saved.at < DECISION_DAYS * 86_400_000 ? saved : undefined;
}
const decide = (id: string, videoId: string | null) =>
  db.settings.put({ key: decisionKey(id), value: { videoId, at: Date.now() } satisfies Decision }).catch(() => {});

/** The song's own upload; for a Spotify song, its YouTube copy. */
async function ownUpload(song: QueueItem, savedOnly: boolean): Promise<string | undefined> {
  if (song.videoId || song.source !== "spotify") return song.videoId;
  if (savedOnly) return ((await db.settings.get("twin:v1:" + song.id))?.value as YouTubeSong | null | undefined)?.videoId;
  return (await youtubeTwin(song))?.videoId;
}

async function officialUploads(song: QueueItem, seen: (string | undefined)[]): Promise<string[]> {
  const { song: known } = lookedFor(song);
  // A bare title that names nobody is most often on the artist's own channel. Any other channel finds no official video of its own.
  const meant = { ...known, artist: known.artist || (song.channelTitle ?? "").replace(/(?:\s*-\s*topic|vevo)\s*$/i, "").trim() };
  if (!meant.artist || !meant.title) return [];
  const { tracks } = await Audio.searchYouTube({ query: [meant.title, creditedArtists(meant.artist)[0], "video oficial"].join(" ") });
  return officialVideos(meant, tracks ?? [], seen).slice(0, TRIES).map((video) => video.videoId!);
}

/** `still`: nothing to show in that upload. `unsure`: it could not be opened, which may be only for today. */
async function cut(videoId: string, allowed: { sharp: boolean; savedOnly: boolean }): Promise<{ path?: string; still?: boolean; unsure?: boolean }> {
  try { return await Audio.loopClip({ videoId, ...allowed }); }
  catch (e) {
    const code = (e as { code?: string })?.code ?? "";
    if (/_BLOCKED$/.test(code)) return { still: true };
    if (/_UNAVAILABLE$/.test(code)) return { still: true, unsure: true };
    throw e;
  }
}

async function fetchClip(path: string): Promise<string> {
  const response = await fetch(Capacitor.convertFileSrc(path));
  if (!response.ok) throw new Error("clip " + response.status);
  const file = await response.blob();
  if (!file.size) throw new Error("empty clip");
  return URL.createObjectURL(file.type.startsWith("video/") ? file : file.slice(0, file.size, "video/mp4"));
}

/** The song's clip on the phone. Which upload it comes from is decided once every two months. */
async function clipOf(song: QueueItem, signal: AbortSignal, net?: Network): Promise<{ path: string; videoId: string } | undefined> {
  const allowed = allowance(clipMode(), net);
  const known = await decided(song.id);
  if (signal.aborted || known?.videoId === null) return undefined;
  const own = known?.videoId ?? (await ownUpload(song, allowed.savedOnly));
  if (signal.aborted) return undefined;
  const refused = isBlocked(own);
  // Once decided, that upload is the one to show, whatever the song's own one was.
  const first = own && !refused && (known || !pictureless(song)) ? await cut(own, allowed) : { still: true, unsure: refused };
  if (own && first.path) {
    if (!known) await decide(song.id, own);
    return { path: first.path, videoId: own };
  }
  // Only an upload with nothing to show, or that does not open here, is worth looking for another one.
  if (!first.still || allowed.savedOnly || signal.aborted) return undefined;
  let unsure = !!first.unsure;
  for (const official of await officialUploads(song, [own, song.videoId])) {
    if (signal.aborted) return undefined;
    const next = await cut(official, allowed);
    if (next.path) {
      await decide(song.id, official);
      return { path: next.path, videoId: official };
    }
    unsure ||= !!next.unsure;
  }
  if (signal.aborted) return undefined;
  if (unsure) rest(song.id, 30);
  else await decide(song.id, null);
  return undefined;
}

/**
 * The looping video of the song on screen, as a Blob URL ready for a `<video>`, or nothing. It waits a moment
 * first (the music always starts before it) and stops at the next step when `signal` says the song is gone.
 * `find` turns an entry of somebody's JAM into the song behind it.
 */
export async function loopClip(track: QueueItem, signal: AbortSignal, find: (track: QueueItem) => Promise<QueueItem> = async (t) => t): Promise<LoopClip | undefined> {
  if (!isNative || clipMode() === "never" || rests(track.id)) return undefined;
  await wait(ready.has(track.id) ? READY_MS : SETTLE_MS, signal);
  if (signal.aborted) return undefined;
  const net = await Audio.networkState().catch(() => undefined);
  // A phone that is saving battery shows no video, not even one it has. That says nothing about the song: the next time it looks again.
  if (net?.saver || signal.aborted) return undefined;
  const kept = ready.get(track.id);
  if (kept) {
    ready.delete(track.id);
    ready.set(track.id, kept);
    return kept;
  }
  try {
    const song = await find(track);
    if (signal.aborted || rests(song.id)) return undefined;
    const found = await clipOf(song, signal, net);
    if (!found || signal.aborted) return undefined;
    const clip = { videoId: found.videoId, url: await fetchClip(found.path) };
    if (signal.aborted) { URL.revokeObjectURL(clip.url); return undefined; }
    ready.set(track.id, clip);
    releaseClips(IN_MEMORY);
    return clip;
  } catch (e) {
    rest(track.id, /NETWORK/.test((e as { code?: string })?.code ?? "") ? 2 : 30);
    return undefined;
  }
}
