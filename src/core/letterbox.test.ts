import { describe, expect, it } from "vitest";
import { findBars, fitClip, isUpright, NO_BARS, SAMPLE } from "./letterbox";

/** A frame of SAMPLE × SAMPLE: `paint` gives the brightness of each pixel. */
const frame = (paint: (x: number, y: number) => number) => {
  const data = new Uint8ClampedArray(SAMPLE * SAMPLE * 4);
  for (let y = 0; y < SAMPLE; y++) for (let x = 0; x < SAMPLE; x++) data.fill(paint(x, y), (y * SAMPLE + x) * 4, (y * SAMPLE + x) * 4 + 3);
  return data;
};
const between = (at: number, bar: number) => at >= bar && at < SAMPLE - bar;
/** Bars are never pure black after compression. */
const noise = (x: number, y: number) => (x * 7 + y * 13) % 14;

describe("black bars", () => {
  it("cinema bars above and below, one line more to leave no edge", () => {
    const found = findBars([1, 2, 3].map(() => frame((x, y) => (between(y, 12) ? 140 : noise(x, y)))));
    expect(found).toEqual({ top: 13 / SAMPLE, bottom: 13 / SAMPLE, left: 0, right: 0 });
  });
  it("bars at the sides, and on the four sides", () => {
    expect(findBars([frame((x) => (between(x, 20) ? 90 : 0))])).toEqual({ top: 0, bottom: 0, left: 21 / SAMPLE, right: 21 / SAMPLE });
    expect(findBars([frame((x, y) => (between(x, 12) && between(y, 9) ? 90 : 0))])).toEqual({ top: 10 / SAMPLE, bottom: 10 / SAMPLE, left: 13 / SAMPLE, right: 13 / SAMPLE });
  });
  it("a full picture has none, neither has a dark scene that is lit in another frame", () => {
    expect(findBars([frame(() => 120)])).toEqual(NO_BARS);
    const night = frame((_x, y) => (between(y, 25) ? 80 : 4));
    expect(findBars([night, frame(() => 60), night])).toEqual(NO_BARS);
  });
  it("only pairs of about the same size count: a black sky is part of the picture", () => {
    expect(findBars([frame((_x, y) => (y > 30 ? 100 : 0))])).toEqual(NO_BARS);
    expect(findBars([frame((_x, y) => (y > 30 && y < 90 ? 100 : 0))])).toEqual(NO_BARS);
  });
  it("in pure black, one may be thicker than the other; a dark sky over it changes nothing", () => {
    const night = (sky: number) => frame((_x, y) => (y < 7 || y > 85 ? 0 : y < 30 ? sky : 90));
    expect(findBars([night(15), night(12), night(60)])).toEqual({ top: 8 / SAMPLE, bottom: 11 / SAMPLE, left: 0, right: 0 });
    expect(findBars([frame((_x, y) => (y < 7 || y > 85 ? 14 : 90))])).toEqual(NO_BARS);
  });
  it("frames in full black say nothing, and a small logo on the bar does not hide it", () => {
    const black = frame(() => 0);
    expect(findBars([black, black])).toEqual(NO_BARS);
    const logo = frame((x, y) => (between(y, 12) || (y === 5 && x > 90) ? 150 : 0));
    expect(findBars([black, logo]).top).toBe(13 / SAMPLE);
  });
});

describe("filling the space", () => {
  const wide = { width: 854, height: 480 }, area = { width: 390, height: 488 };
  const covers = (fit: ReturnType<typeof fitClip>, video: typeof wide, room: typeof area, bars = NO_BARS) => {
    expect(fit.width / fit.height).toBeCloseTo(video.width / video.height, 5);
    expect(fit.left + fit.width * bars.left).toBeLessThanOrEqual(0.001);
    expect(fit.top + fit.height * bars.top).toBeLessThanOrEqual(0.001);
    expect(fit.left + fit.width * (1 - bars.right)).toBeGreaterThanOrEqual(room.width - 0.001);
    expect(fit.top + fit.height * (1 - bars.bottom)).toBeGreaterThanOrEqual(room.height - 0.001);
  };
  it("a wide video is cropped at the sides, centred and with no gap", () => {
    const fit = fitClip(wide, area, NO_BARS);
    expect(fit.height).toBeCloseTo(488);
    expect(fit.left + fit.width / 2).toBeCloseTo(195);
    covers(fit, wide, area);
  });
  it("the bars stay outside, whatever the shape", () => {
    const cinema = { top: 0.125, bottom: 0.125, left: 0, right: 0 }, sides = { top: 0, bottom: 0, left: 0.34, right: 0.34 }, all = { top: 0.1, bottom: 0.1, left: 0.2, right: 0.2 };
    for (const bars of [cinema, sides, all]) for (const room of [area, { width: 390, height: 844 }, { width: 673, height: 430 }]) covers(fitClip(wide, room, bars), wide, room, bars);
  });
  it("only a real upright video fills the whole player", () => {
    expect(isUpright({ width: 480, height: 854 }, NO_BARS)).toBe(true);
    expect(isUpright(wide, NO_BARS)).toBe(false);
    expect(isUpright({ width: 640, height: 640 }, NO_BARS)).toBe(false);
    // Upright inside a wide video: a strip of 270 pixels.
    expect(isUpright(wide, { top: 0, bottom: 0, left: 0.34, right: 0.34 })).toBe(false);
  });
});
