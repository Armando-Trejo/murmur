import { ownPlayer, remoteChanged, setRemote, type PlayerRemote, type PlayerState } from "./AudioOrchestrator";
import { amDj, jamAsk, jamGuest, jamPosition, jamRemove, jamSeek, jamToggle, leaveJam, onJamGuestChange, refreshJam, type GuestSession, type JamSong } from "./jamGuest";
import { readSongLink, songFromLink } from "./songLink";
import { Audio, isNative } from "../native";
import type { QueueItem } from "./types";

/**
 * Being in somebody's JAM, seen as the app's own player: the mini player, the full player, the queue,
 * the voice and a tap on any song of the library all act on the phone that plays the music.
 */
type Notice = (message: string, tone?: "info" | "error" | "success") => void;
let show: Notice = () => {};
let answer = "";
const tell: Notice = (message, tone) => { answer = message; show(message, tone); };
/** Where the answers of the JAM are said (the app's notices). */
export const onJamNotice = (notice: Notice) => { show = notice; };
/** What the JAM last answered, once: the voice says it instead of guessing what happened. */
export function takeJamAnswer() {
  const said = answer;
  answer = "";
  return said;
}

export const NOT_DJ = "En esta JAM solo los DJ controlan la música. Pídele al anfitrión que te haga DJ.";
/** Songs sent at once from an album or a list: a JAM is everybody's queue. */
const AT_ONCE = 10;

const asTrack = (s: JamSong): QueueItem => ({
  id: "jam:" + s.queueId, queueId: s.queueId, source: s.source, title: s.title, artist: s.artist, album: s.album,
  duration: s.duration, artworkUrl: s.artworkUrl, tags: [],
  jamGuest: s.guest ? { id: s.guestId ?? "", name: s.guest } : undefined,
});
/** An entry of the JAM's queue, not a song of this phone. */
export const isJamEntry = (t: { id: string } | undefined) => !!t?.id.startsWith("jam:");

/** While no song of the JAM can be shown, the player says why in its place. */
export const isJamWait = (t: { id: string } | undefined) => t?.id === "jam:";
function waiting({ state, status }: GuestSession): QueueItem {
  const [title, artist] = state ? ["Nada suena todavía", "Añade la primera canción"]
    : status === "missing" ? ["No encuentro la JAM", "Puede que ya haya terminado"] : ["Entrando a la JAM…", "Buscando el teléfono con la música"];
  return { id: "jam:", queueId: "jam:" + status + !!state, source: "youtube", title, artist, duration: 0, tags: [] };
}

/** The player's state, as the phone of the JAM reports it. */
export function jamView(session: GuestSession, own: PlayerState): PlayerState {
  const { state, status } = session;
  const queue = [state?.current ? asTrack(state.current) : waiting(session), ...(state?.upcoming ?? []).map(asTrack)];
  return {
    ...own, queue, index: 0, playing: !!state?.playing, loading: !state && status === "connecting",
    position: jamPosition(state), duration: state?.duration || state?.current?.duration || 0,
    error: "", errorCode: "", shuffled: false, shuffleMode: "off",
  };
}

const songUrl = (t: QueueItem) => {
  const spotify = t.spotifyUri?.match(/track:([A-Za-z0-9]{22})/)?.[1];
  if (spotify) return "https://open.spotify.com/track/" + spotify;
  return t.videoId ? "https://www.youtube.com/watch?v=" + t.videoId : undefined;
};

/** The key of a song in the other phone: by its link, or by its name when it has none there. */
async function keyOf(track: QueueItem): Promise<string> {
  const url = songUrl(track);
  const byLink = url ? await jamAsk("search", { params: { q: url } }) : undefined;
  if (byLink?.results?.[0]) return byLink.results[0].key;
  const byName = await jamAsk("search", { params: { q: (track.title + " " + track.artist).slice(0, 120) } });
  if (!byName.results?.[0]) throw new Error("No encontré «" + track.title + "» para la JAM.");
  return byName.results[0].key;
}

async function send(track: QueueItem, play: boolean) {
  // Tapped in the JAM's own queue.
  if (isJamEntry(track)) {
    if (!play) return { already: true };
    return jamAsk("play", { body: { queueId: track.id.slice(4) } });
  }
  return jamAsk("add", { body: { key: await keyOf(track), play } });
}

const canPlay = () => amDj() && !!jamGuest()?.state?.play;
export const canSeek = () => amDj() && !!jamGuest()?.state?.seek;

let sending = false;
/** One tap, one song: a second one while the phone answers does nothing. */
async function once(task: () => Promise<void>) {
  if (sending) return;
  sending = true;
  try { await task(); }
  finally { sending = false; refreshJam(); }
}
const say = (e: unknown) => tell((e as Error)?.message || "No se pudo. Intenta de nuevo.", "error");

/** A DJ's tap plays the song at once; anybody else's adds it to the queue. Throws what went wrong. */
async function choose(track: QueueItem) {
  const play = canPlay();
  tell(play ? "Poniendo «" + track.title + "» en la JAM…" : "Añadiendo «" + track.title + "» a la JAM…");
  const sent = await send(track, play);
  if (sent.playing) tell("«" + track.title + "» suena en la JAM", "success");
  else if (sent.already) tell("«" + track.title + "» ya estaba en la cola de la JAM");
  else tell("«" + track.title + "» se añadió a la JAM", "success");
}

async function sendAll(tracks: QueueItem[]) {
  const chosen = tracks.slice(0, AT_ONCE);
  if (!chosen.length) return;
  tell(chosen.length > 1 ? "Añadiendo " + chosen.length + " canciones a la JAM…" : "Añadiendo «" + chosen[0].title + "» a la JAM…");
  let added = 0, failure: unknown;
  for (const track of chosen) {
    try { if (!(await send(track, false)).already) added++; }
    catch (e) { failure = e; if (!jamGuest()) return; }
  }
  if (!added) return failure ? say(failure) : tell(chosen.length > 1 ? "Ya estaban en la cola de la JAM" : "«" + chosen[0].title + "» ya estaba en la cola de la JAM");
  if (chosen.length === 1) return tell("«" + chosen[0].title + "» se añadió a la JAM", "success");
  tell(added + (added === 1 ? " canción añadida" : " canciones añadidas") + " a la JAM" + (tracks.length > AT_ONCE ? " (van de " + AT_ONCE + " en " + AT_ONCE + ")" : ""), "success");
}

/** Pause, skip and the rest: only a DJ's. */
async function control(action: () => Promise<unknown>) {
  if (!amDj()) return tell(NOT_DJ);
  try { await action(); }
  catch (e) { say(e); }
  finally { refreshJam(); }
}
const press = (action: string) => () => jamAsk("control", { body: { action } });

let view: PlayerState | undefined;
const remote: PlayerRemote = {
  view: () => (view ??= jamView(jamGuest()!, ownPlayer.getSnapshot())),
  playList: async (queue, index = 0) => { const t = queue[index]; if (t) await once(() => choose(t).catch(say)); },
  enqueue: (tracks) => void once(() => sendAll(Array.isArray(tracks) ? tracks : [tracks])),
  toggle: () => control(jamToggle),
  pause: () => control(async () => { if (jamGuest()?.state?.playing) await jamToggle(); }),
  playCurrent: () => control(async () => { if (!jamGuest()?.state?.playing) await jamToggle(); }),
  next: () => control(press("next")),
  previous: () => control(press("previous")),
  previousSong: () => { void control(press("previous")); return amDj(); },
  seek: (seconds) => control(() => {
    if (!canSeek()) throw new Error("El anfitrión necesita actualizar MURMUR para adelantar desde aquí.");
    return jamSeek(seconds);
  }),
  playQueueEntry: async (queueId) => {
    if (!canPlay()) return tell(NOT_DJ);
    await once(() => jamAsk("play", { body: { queueId } }).catch(say));
  },
  reorderUpcoming: (ids) => void move(ids),
  mixNow: () => control(press("next")),
  cycleShuffle: async () => "El aleatorio lo controla el anfitrión de la JAM.",
};

/** One song changed place: the queue of the JAM moves one at a time. */
export function movedSong(before: string[], after: string[]) {
  if (before.length !== after.length) return undefined;
  const first = before.findIndex((id, i) => id !== after[i]);
  if (first < 0) return undefined;
  // Moved down, the next one takes its place; moved up, it is the one that shows there now.
  const id = after[first] === before[first + 1] ? before[first] : after[first];
  return { queueId: id, to: after.indexOf(id) };
}
async function move(ids: string[]) {
  const before = (jamGuest()?.state?.upcoming ?? []).map((s) => s.queueId);
  const moved = movedSong(before, ids);
  if (!moved) return;
  if (!amDj() && (moved.to === 0 || before[0] === moved.queueId)) {
    tell("Solo un DJ puede cambiar la canción que sigue.");
    return remoteChanged();
  }
  await jamAsk("move", { body: moved }).catch(say);
  refreshJam();
  refreshView();
}
export async function removeFromJam(queueId: string) {
  try { await jamRemove(queueId); tell("Quitada de la cola de la JAM", "success"); }
  catch (e) { say(e); }
  finally { refreshJam(); }
}

/* -------------- The same song in this phone: to keep it, share it or see its album -------------- */

const known = new Map<string, Promise<QueueItem>>();
export function resolveJamTrack(track: QueueItem): Promise<QueueItem> {
  if (!isJamEntry(track)) return Promise.resolve(track);
  const ready = known.get(track.id);
  if (ready) return ready;
  const finding = (async () => {
    const { links } = (await jamAsk("links", { params: { id: track.id.slice(4) } })) as { links?: { platform: string; url: string }[] };
    // The same song can be on both; if one cannot be read here, the other does.
    for (const link of [...(links ?? [])].sort((a, b) => +(b.platform === track.source) - +(a.platform === track.source))) {
      const ref = readSongLink(link.url);
      if (!ref || typeof ref === "string") continue;
      const found = await songFromLink(ref).catch(() => undefined);
      if (found) return found;
    }
    throw new Error("No encontré un enlace de esta canción.");
  })();
  known.set(track.id, finding);
  finding.catch(() => known.delete(track.id));
  if (known.size > 100) known.delete(known.keys().next().value!);
  return finding;
}

/* ------------------------------------ Entering and leaving ------------------------------------ */

let ticking: ReturnType<typeof setInterval> | undefined;
let active = false;
function refreshView() { view = undefined; remoteChanged(); }
/** What the service was last told. It can outlive the screens, so the first time it always hears it. */
let held: boolean | undefined;
/** The music of the JAM sounds on the other phone: this one must not go on with its kept songs by itself. */
function holdReserve() {
  if (!isNative || held === active) return;
  held = active;
  void Audio.setReserve({ hold: active }).catch(() => {});
}

function follow() {
  const session = jamGuest();
  if (session?.status === "ended") {
    // Back to this phone's music, where it was; it does not start on its own.
    leaveJam();
    return tell("La JAM terminó. Lo que guardaste está en tu biblioteca.");
  }
  if (!!session !== active) {
    active = !!session;
    holdReserve();
    clearInterval(ticking);
    view = undefined;
    setRemote(active ? remote : undefined);
    if (active) {
      quiet();
      ticking = setInterval(() => { if (!document.hidden && jamGuest()?.state?.playing) refreshView(); }, 500);
    }
    return;
  }
  if (active) refreshView();
}
/** The JAM sounds on the other phone: two songs at once would be noise. */
function quiet() {
  holdReserve();
  const own = ownPlayer.getSnapshot();
  if (active && (own.playing || own.loading)) void ownPlayer.pause();
}
onJamGuestChange(follow);
ownPlayer.subscribe(quiet);
