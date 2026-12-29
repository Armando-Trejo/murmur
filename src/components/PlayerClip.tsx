import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion, type MotionValue } from "framer-motion";
import { useForeground } from "../core/foreground";
import { resolveJamTrack } from "../core/jamPlayer";
import { findBars, fitClip, isUpright, NO_BARS, SAMPLE } from "../core/letterbox";
import { clipMode, dropClip, loopClip, onClipMode, releaseClips, type LoopClip } from "../core/loopClip";
import { motionMs, release, settle } from "../core/motion";
import type { QueueItem } from "../core/types";
import { Audio } from "../native";

/** How far under the cover the video goes on, dissolving behind the title (px). */
const TAIL = 62;
/** Video kept past each side of the screen: a sideways swipe uncovers more of it instead of its edge (px). */
const SPARE = 72;
/** The end of the clip dissolves into its beginning (ms). */
const JOINT = 400;
/** Lost more than this part of its frames, twice in a row: the phone cannot afford it. */
const TOO_MANY_LOST = 0.4;
/** It may be a passing rush, such as an update in the background: the video rests a while. The second time, until the app starts again. */
const REST_MS = 10 * 60_000;
let restsUntil = 0;

/** Two columns (v228.css): the song stays put beside the lyrics, so its video stays inside the cover. */
const twoColumns = () => matchMedia("(min-width: 1180px) and (min-height: 600px)");
const onColumns = (listener: () => void) => {
  const query = twoColumns();
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
};

/** The cover on screen: during a song change the one leaving comes first. */
const coverStage = (player: HTMLElement) => [...player.querySelectorAll<HTMLElement>(".art-stage")].at(-1);
/** Where the cover ends, from the top of the player's content. Not a rect: the player may be under a finger. */
function coverEnd(cover: HTMLElement, player: HTMLElement) {
  let end = cover.offsetHeight;
  for (let el: Element | null = cover; el instanceof HTMLElement && el !== player; el = el.offsetParent) end += el.offsetTop;
  return end;
}

export interface ClipProps {
  /** The song on screen; none while a JAM is still looking for it. */
  track?: QueueItem;
  /** The music is really sounding (not paused, not loading). */
  playing: boolean;
  /** Something hides the player: the lyrics screen, a sheet. */
  covered: boolean;
  /** Which way the next song comes in (AmbientCover's direction). */
  direction: number;
  /** How far the finger has taken the cover sideways: the video goes with it. */
  x: MotionValue<number>;
}

/**
 * «Video de fondo»: the song's silent looping video, edge to edge where the cover goes and dissolving behind the
 * title. It is asked for, and moves, only while somebody can see it with the music on; until its first frame
 * is painted, and whenever anything fails, there is the cover. core/loopClip decides which video and when.
 */
export function PlayerClip({ track, playing, covered, direction, x, open, panel }: ClipProps & { open: boolean; panel: RefObject<HTMLElement> }) {
  const reduced = useReducedMotion();
  const front = useForeground();
  const mode = useSyncExternalStore(onClipMode, clipMode);
  const columns = useSyncExternalStore(onColumns, () => twoColumns().matches);
  const [inView, setInView] = useState(true);
  const [found, setFound] = useState<{ id: string; clip: LoopClip }>();
  const allowed = !reduced && Date.now() >= restsUntil && mode !== "never";
  const watched = open && front && inView && !covered && allowed;
  const clip = allowed && found?.id === track?.id ? found?.clip : undefined;
  const wanted = watched && playing ? track?.id : undefined;

  // Also for one already on screen, each time it is back in sight: it comes from memory, and a phone that has
  // started to save battery meanwhile goes back to the cover.
  useEffect(() => {
    if (!wanted || !track) return;
    const asked = new AbortController();
    void loopClip(track, asked.signal, resolveJamTrack).then((clip) => {
      if (!asked.signal.aborted) setFound(clip && { id: wanted, clip });
    });
    return () => asked.abort();
  }, [wanted, mode]);
  // The phone may start to save battery with the video on screen.
  useEffect(() => {
    if (!clip || !wanted) return;
    const timer = setInterval(() => void Audio.networkState().then((net) => { if (net.saver) setFound(undefined); }).catch(() => {}), 15_000);
    return () => clearInterval(timer);
  }, [clip, wanted]);
  // Coming back to a song asks again, so skipping back and forth never shows a video.
  useEffect(() => setFound((last) => (last?.id === track?.id ? last : undefined)), [track?.id]);
  // Further down, reading the lyrics or the queue, the video has left the screen.
  useEffect(() => {
    const root = panel.current, cover = root?.querySelector(".ambient-cover");
    if (!open || !cover) return;
    const watch = new IntersectionObserver((entries) => setInView(entries.at(-1)!.intersectionRatio > 0.12), { root, threshold: [0, 0.12] });
    watch.observe(cover);
    return () => watch.disconnect();
  }, [open, !track]);
  // One stays in memory with the player closed, so it is back at once when it opens again.
  useEffect(() => () => releaseClips(1), []);

  const loop = (
    <AnimatePresence custom={direction}>
      {clip && track && (
        <ClipLoop key={clip.url} clip={clip} run={watched && playing} open={open} direction={direction} inCover={columns}
          stage={track.queueId || track.id} panel={panel}
          onFail={(broken) => { if (broken) dropClip(track.id); setFound(undefined); }} />
      )}
    </AnimatePresence>
  );
  if (!columns) return <motion.div className="player-clip" aria-hidden="true" style={{ x }}>{loop}</motion.div>;
  const cover = panel.current?.querySelector(".ambient-cover");
  return cover ? createPortal(<div className="player-clip in-cover" aria-hidden="true">{loop}</div>, cover) : null;
}

function ClipLoop({ clip, run, open, direction, inCover, stage, panel, onFail }: {
  clip: LoopClip;
  run: boolean;
  open: boolean;
  direction: number;
  inCover: boolean;
  /** Key of the cover it stands in for: the same song twice in a row is another cover with the same video. */
  stage: string;
  panel: RefObject<HTMLElement>;
  /** `broken`: this video does not play, as opposed to a phone that cannot keep up. */
  onFail: (broken: boolean) => void;
}) {
  const layer = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const beginning = useRef<HTMLCanvasElement>(null);
  const fail = useRef(onFail);
  fail.current = onFail;
  /** Loaded and measured. */
  const [ready, setReady] = useState(false);
  /** One of its frames is really on screen. */
  const [painted, setPainted] = useState(false);
  /** Closing: the cover flies to the mini player, so it has to be there. */
  const [handedBack, setHandedBack] = useState(false);
  const on = painted && !handedBack;

  useLayoutEffect(() => {
    // Thrown down with the finger there is no flight: the player leaves just as it is.
    setHandedBack(!open && panel.current?.dataset.pulling !== "true");
  }, [open]);

  useEffect(() => {
    const media = video.current!;
    let gone = false;
    const broken = () => { if (!gone) fail.current(true); };
    media.defaultMuted = media.muted = true;
    media.addEventListener("error", broken);
    media.src = clip.url;
    prepare(media, clip).then(() => { if (!gone) setReady(true); }, broken);
    return () => {
      gone = true;
      media.removeEventListener("error", broken);
      // Gives the decoder back now; phones only have a few.
      media.removeAttribute("src");
      media.load();
    };
  }, [clip]);

  // Its size on screen: again whenever the cover or the player change theirs.
  useLayoutEffect(() => {
    const player = panel.current, media = video.current, cover = player?.querySelector<HTMLElement>(".ambient-cover");
    if (!ready || !player || !cover || !media || !layer.current) return;
    const box = layer.current, bars = clip.bars ?? NO_BARS;
    const size = { width: media.videoWidth, height: media.videoHeight };
    const place = () => {
      const shape = inCover ? "cover" : isUpright(size, bars) ? "full" : "top";
      const area = inCover ? { width: cover.offsetWidth, height: cover.offsetHeight }
        : { width: player.clientWidth, height: shape === "full" ? player.clientHeight : Math.min(player.clientHeight, coverEnd(cover, player) + TAIL) };
      const fit = fitClip(size, area, bars);
      const spare = inCover ? 0 : Math.max(0, Math.min(SPARE, (fit.width * (1 - bars.left - bars.right) - area.width) / 2));
      box.dataset.shape = shape;
      box.style.height = area.height + "px";
      box.style.setProperty("--spare", -spare + "px");
      for (const el of [media, beginning.current!])
        Object.assign(el.style, { width: fit.width + "px", height: fit.height + "px", left: fit.left + spare + "px", top: fit.top + "px" });
    };
    place();
    const watch = new ResizeObserver(place);
    watch.observe(player);
    watch.observe(cover);
    return () => watch.disconnect();
  }, [ready, inCover, clip]);

  useEffect(() => {
    const media = video.current!;
    if (!ready) return;
    if (!run) { media.pause(); return; }
    let stopped = false;
    // Interrupted by a pause is not a failure; not being allowed to play is.
    media.play().catch((e: DOMException) => { if (!stopped && e.name !== "AbortError") fail.current(true); });
    return () => { stopped = true; };
  }, [ready, run]);

  // The first frame brings it in; from then on, only the joint of the loop needs looking after.
  useEffect(() => {
    if (!ready) return;
    const media = video.current!, still = beginning.current!;
    if (!("requestVideoFrameCallback" in media)) {
      const playing = () => setPainted(true);
      (media as HTMLVideoElement).addEventListener("playing", playing, { once: true });
      return () => (media as HTMLVideoElement).removeEventListener("playing", playing);
    }
    let handle = 0, timer = 0, joining = false, drawn = false, slow = 0, seen = { lost: 0, all: 0 };
    let fade: Animation | undefined;
    const drawBeginning = (time: number) => {
      if (drawn || time > 0.15) return;
      still.width = media.videoWidth;
      still.height = media.videoHeight;
      still.getContext("2d")?.drawImage(media, 0, 0);
      drawn = true;
    };
    const countLost = () => {
      const { droppedVideoFrames: lost, totalVideoFrames: all } = media.getVideoPlaybackQuality();
      const passed = all - seen.all;
      slow = passed > 40 && (lost - seen.lost) / passed > TOO_MANY_LOST ? slow + 1 : 0;
      seen = { lost, all };
      if (slow < 2) return;
      restsUntil = restsUntil ? Infinity : Date.now() + REST_MS;
      fail.current(false);
    };
    // Its first frame fades in over the end; when the video itself is back at that frame, it steps aside.
    const join = () => {
      if (drawn) fade = still.animate([{ opacity: 0 }, { opacity: 1 }], { duration: JOINT, fill: "forwards" });
      const follow: VideoFrameRequestCallback = (_now, { mediaTime }) => {
        if (mediaTime > media.duration / 2) { handle = media.requestVideoFrameCallback(follow); return; }
        drawBeginning(mediaTime);
        fade?.cancel();
        joining = false;
        countLost();
      };
      handle = media.requestVideoFrameCallback(follow);
    };
    const tick = () => {
      const left = (media.duration - media.currentTime) * 1000;
      if (joining || left > 900) return;
      joining = true;
      // It ends just after the clip does: going back to the start takes the decoder a moment, and that frame would stand still.
      timer = window.setTimeout(() => { timer = 0; join(); }, Math.max(0, left - JOINT + 70));
    };
    const pause = () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = 0;
      joining = false;
    };
    handle = media.requestVideoFrameCallback((_now, { mediaTime }) => {
      drawBeginning(mediaTime);
      setPainted(true);
    });
    media.addEventListener("timeupdate", tick);
    media.addEventListener("pause", pause);
    return () => {
      media.cancelVideoFrameCallback(handle);
      clearTimeout(timer);
      fade?.cancel();
      media.removeEventListener("timeupdate", tick);
      media.removeEventListener("pause", pause);
    };
  }, [ready]);

  // The cover underneath steps aside, and comes back when the video goes.
  useLayoutEffect(() => {
    const player = panel.current, art = player && coverStage(player);
    if (!on || !player || !art) return;
    art.dataset.clip = "on";
    player.dataset.clip = layer.current!.dataset.shape;
    return () => {
      delete player.dataset.clip;
      // Once this change is in the page: a cover that is leaving with its song stays hidden.
      queueMicrotask(() => {
        if (player.dataset.clip || coverStage(player) !== art) return;
        art.dataset.clip = "off";
        setTimeout(() => { if (art.dataset.clip === "off") delete art.dataset.clip; }, 320);
      });
    };
  }, [on, stage]);

  return (
    <motion.div ref={layer} className="player-clip-loop" custom={direction} initial="hidden" animate={on ? "shown" : "hidden"} exit="leave"
      variants={{
        hidden: { opacity: 0, x: 0, transition: { duration: open ? 0.25 : 0.09, ease: release } },
        shown: { opacity: 1, x: 0, transition: { duration: 0.5, ease: "easeOut" } },
        leave: (dir: number) => ({ opacity: 0, x: -dir * 31, transition: { duration: motionMs.swapOut / 1000, ease: settle } }),
      }}>
      <div className="player-clip-frame">
        <video ref={video} muted loop playsInline preload="auto" disablePictureInPicture disableRemotePlayback tabIndex={-1} />
        <canvas ref={beginning} />
      </div>
    </motion.div>
  );
}

/** Resolves on `name`, or after `ms`: a phone that says nothing must not leave the video half-way. */
const event = (media: HTMLVideoElement, name: "loadeddata" | "seeked", ms: number) => new Promise<boolean>((done) => {
  const end = (heard: boolean) => { clearTimeout(timer); media.removeEventListener(name, heardIt); done(heard); };
  const heardIt = () => end(true);
  const timer = setTimeout(() => end(false), ms);
  media.addEventListener(name, heardIt);
});

/** Loads the video and, the first time, looks for its black bars in three frames; it ends at the beginning. */
async function prepare(media: HTMLVideoElement, clip: LoopClip) {
  if (media.readyState < media.HAVE_CURRENT_DATA && !(await event(media, "loadeddata", 8000))) throw new Error("clip never loaded");
  if (clip.bars) return;
  const small = document.createElement("canvas");
  small.width = small.height = SAMPLE;
  const brush = small.getContext("2d", { willReadFrequently: true });
  const frames: Uint8ClampedArray[] = [];
  for (const part of [0.85, 0.45, 0]) {
    const landed = event(media, "seeked", 600);
    media.currentTime = part * media.duration;
    if (!(await landed)) continue;
    brush?.drawImage(media, 0, 0, SAMPLE, SAMPLE);
    if (brush) frames.push(brush.getImageData(0, 0, SAMPLE, SAMPLE).data);
  }
  clip.bars = findBars(frames);
}
