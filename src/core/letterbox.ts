/** How much of each side of a video is a black cinema bar, from 0 to 1. */
export interface Bars { top: number; right: number; bottom: number; left: number }
export const NO_BARS: Bars = { top: 0, right: 0, bottom: 0, left: 0 };

/** Side, in pixels, of the tiny copy of a frame the bars are looked for in. */
export const SAMPLE = 96;
/** Compression leaves the black of the bars at a few levels over zero. */
const BLACK = 26;
/** Nothing filmed stays this dark from side to side: only a bar does. */
const PITCH_BLACK = 6;
/** What is left of the picture is never less than this: a vertical video inside a wide one takes 32 %. */
const WIDEST = 0.36;

/** How many lines are black from each side; undefined when the whole frame is (a fade, say). */
function edges(frame: Uint8ClampedArray, down: boolean, black: number): [number, number] | undefined {
  const lit = (line: number) => {
    let bright = 0;
    for (let n = 0; n < SAMPLE; n++) {
      const at = (down ? line * SAMPLE + n : n * SAMPLE + line) * 4;
      if (Math.max(frame[at], frame[at + 1], frame[at + 2]) > black) bright++;
    }
    // A few loose pixels are noise or a channel's logo over the bar.
    return bright > SAMPLE * 0.06;
  };
  let first = 0, last = SAMPLE - 1;
  while (first < SAMPLE && !lit(first)) first++;
  if (first === SAMPLE) return undefined;
  while (!lit(last)) last--;
  return [first, SAMPLE - 1 - last];
}

/**
 * The black bars that every frame has in common, from copies of SAMPLE × SAMPLE pixels (RGBA). They only
 * count in pairs of about the same size: a dark sky over a bright street is part of the picture. In pure
 * black, one may be thicker than the other.
 */
export function findBars(frames: Uint8ClampedArray[]): Bars {
  // One more line: the edge itself is half black.
  const cover = (lines: number) => Math.min(WIDEST, (lines + 1) / SAMPLE);
  const pair = (down: boolean): [number, number] => {
    for (const [black, uneven] of [[BLACK, 0.25], [PITCH_BLACK, 0.5]]) {
      const found = frames.map((frame) => edges(frame, down, black)).filter((edge) => !!edge);
      const start = Math.min(...found.map(([first]) => first)), end = Math.min(...found.map(([, last]) => last));
      if (found.length && start && end && Math.abs(start - end) <= Math.max(2, Math.max(start, end) * uneven)) return [cover(start), cover(end)];
    }
    return [0, 0];
  };
  const [top, bottom] = pair(true), [left, right] = pair(false);
  return { top, right, bottom, left };
}

export interface Fit { width: number; height: number; left: number; top: number }

/** Where to put a video of `video` size so that its picture, without the bars, fills `area` with nothing left over. */
export function fitClip(video: { width: number; height: number }, area: { width: number; height: number }, bars: Bars): Fit {
  const wide = 1 - bars.left - bars.right, high = 1 - bars.top - bars.bottom;
  const scale = Math.max(area.width / (video.width * wide), area.height / (video.height * high));
  const width = video.width * scale, height = video.height * scale;
  return {
    width, height,
    left: area.width / 2 - width * (bars.left + wide / 2),
    // What does not fit is taken mostly from below: faces are in the upper half.
    top: -height * bars.top - (height * high - area.height) * 0.38,
  };
}

/** A video filmed upright fills the whole player; one that only leaves a narrow strip between bars does not have the pixels for it. */
export const isUpright = (video: { width: number; height: number }, bars: Bars) =>
  video.width * (1 - bars.left - bars.right) <= video.height * (1 - bars.top - bars.bottom) * 0.8 && video.width * (1 - bars.left - bars.right) >= 400;
