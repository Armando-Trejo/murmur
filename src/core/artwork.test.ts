import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LATE_MS, NEXT_MS, artworkOptions, bringPicture, coverSources, isMissingFrame, sizedArtwork, standIn } from "./artwork";

const id = "abcdefghijk";
const album = "https://lh3.googleusercontent.com/cover=w120-h120-l90-rj";
const frame = (name: string) => `https://i.ytimg.com/vi/${id}/${name}.jpg`;
const spare = `https://img.youtube.com/vi/${id}/mqdefault.jpg`;

describe("the ways to show one cover", () => {
  it("asks first for the size of the place and keeps the other sizes for last, each once", () => {
    for (const size of ["small", "medium", "large"] as const) {
      const all = coverSources({ artworkUrl: album, videoId: id }, size);
      const own = artworkOptions({ artworkUrl: album, videoId: id }, size);
      expect(all.slice(0, own.length)).toEqual(own);
      expect(new Set(all).size).toBe(all.length);
      for (const other of [300, 544, 1200]) expect(all).toContain(sizedArtwork(album, other));
    }
  });
  it("gives the player the small frames a list already brought", () => {
    const all = coverSources({ videoId: id }, "large");
    expect(all[0]).toBe(frame("maxresdefault"));
    expect(all).toContain(frame("mqdefault"));
  });
  it("ends with the small frame from the spare server, when there is a video", () => {
    for (const size of ["small", "medium", "large"] as const) {
      const all = coverSources({ artworkUrl: album, videoId: id }, size);
      expect(all.at(-1)).toBe(spare);
      expect(all.filter((url) => url.startsWith("https://img.youtube.com/"))).toEqual([spare]);
    }
    expect(coverSources({ artworkUrl: album }, "small").every((url) => url.startsWith("https://lh3."))).toBe(true);
  });
  it("has nothing to show for a song without a cover", () => {
    expect(coverSources(undefined, "small")).toEqual([]);
    expect(coverSources({ artworkUrl: "http://example.com/a.jpg" }, "small")).toEqual([]);
  });
});

describe("bringing a picture ahead", () => {
  const asked: string[] = [];
  const phone = (pictures: Record<string, number>) => {
    asked.length = 0;
    vi.stubGlobal("Image", class {
      naturalWidth = 0;
      referrerPolicy = "";
      onload?: () => void;
      onerror?: () => void;
      set src(url: string) {
        asked.push(url);
        this.naturalWidth = pictures[url] ?? 0;
        queueMicrotask(() => (url in pictures ? this.onload?.() : this.onerror?.()));
      }
    });
  };
  afterEach(() => vi.unstubAllGlobals());

  it("stops at the first one that is a picture", async () => {
    phone({ [album]: 120, [frame("mqdefault")]: 320 });
    expect(await bringPicture([sizedArtwork(album, 300), album, frame("mqdefault")])).toBe(album);
    expect(asked).toEqual([sizedArtwork(album, 300), album]);
  });
  it("does not take YouTube's grey picture for a cover", async () => {
    phone({ [frame("maxresdefault")]: 120, [frame("hq720")]: 1280 });
    expect(await bringPicture(artworkOptions({ videoId: id }, "large"))).toBe(frame("hq720"));
    expect(isMissingFrame(frame("maxresdefault"), 120)).toBe(true);
    expect(isMissingFrame(frame("mqdefault"), 320)).toBe(false);
  });
  it("says so when none arrives", async () => {
    phone({});
    expect(await bringPicture([album])).toBeUndefined();
  });
});

describe("a picture that does not come", () => {
  /** What the phone answers for each address; the rest never answer. */
  let arrives: Record<string, number> = {};
  let asked: string[] = [];
  let inSight: (seen: boolean) => void = () => {};
  const picture = (complete = false) => {
    const listeners = new Set<() => void>();
    return {
      complete,
      addEventListener: (_: string, tell: () => void) => listeners.add(tell),
      removeEventListener: (_: string, tell: () => void) => listeners.delete(tell),
      load: () => [...listeners].forEach((tell) => tell()),
    };
  };
  const place = (image: ReturnType<typeof picture>, others: string[], show: (url: string) => void) =>
    standIn(image as unknown as HTMLImageElement, others, show);
  const other = [frame("mqdefault"), frame("hqdefault")];
  beforeEach(() => {
    vi.useFakeTimers();
    arrives = {};
    asked = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(tell: (entries: { isIntersecting: boolean }[]) => void) { inSight = (seen) => { if (this.watching) tell([{ isIntersecting: seen }]); }; }
      watching = false;
      observe() { this.watching = true; }
      disconnect() { this.watching = false; }
    });
    vi.stubGlobal("Image", class {
      naturalWidth = 0;
      referrerPolicy = "";
      onload?: () => void;
      onerror?: () => void;
      set src(url: string) {
        asked.push(url);
        if (url in arrives) setTimeout(() => { this.naturalWidth = 320; this.onload?.(); }, arrives[url]);
      }
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("gives its place to the first of its other sizes to come", async () => {
    const show = vi.fn();
    arrives = { [other[0]]: 300 };
    place(picture(), other, show);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS - 1);
    expect(asked).toEqual([]);
    await vi.advanceTimersByTimeAsync(301);
    expect(show).toHaveBeenCalledExactlyOnceWith(other[0]);
    expect(asked).toEqual([other[0]]);
  });
  it("asks the spare server first: the other one may hang whole", async () => {
    const show = vi.fn();
    arrives = { [spare]: 200 };
    place(picture(), [...other, spare], show);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS + 200);
    expect(asked).toEqual([spare]);
    expect(show).toHaveBeenCalledExactlyOnceWith(spare);
  });
  it("does not wait for that copy either: soon it asks for the next size, and for no more", async () => {
    const show = vi.fn();
    arrives = { [other[0]]: 200 };
    place(picture(), [...other, spare], show);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS + NEXT_MS - 1);
    expect(asked).toEqual([spare]);
    await vi.advanceTimersByTimeAsync(201);
    expect(show).toHaveBeenCalledExactlyOnceWith(other[0]);
    arrives = {};
    asked = [];
    place(picture(), [...other, spare], show);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS * 10);
    expect(asked).toEqual([spare, other[0]]);
    expect(show).toHaveBeenCalledOnce();
  });
  it("keeps it when it comes in time, or before the other one", async () => {
    const show = vi.fn();
    arrives = { [other[0]]: 300 };
    const soon = picture();
    place(soon, other, show);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS - 1);
    soon.load();
    await vi.advanceTimersByTimeAsync(LATE_MS);
    expect(asked).toEqual([]);
    const slow = picture();
    place(slow, other, show);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS + 100);
    slow.load();
    await vi.advanceTimersByTimeAsync(LATE_MS);
    expect(show).not.toHaveBeenCalled();
  });
  it("only counts the time it is in sight, and stops when it leaves the page", async () => {
    const show = vi.fn();
    arrives = { [other[0]]: 300 };
    const stop = place(picture(), other, show);
    await vi.advanceTimersByTimeAsync(LATE_MS * 2);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS - 1000);
    inSight(false);
    await vi.advanceTimersByTimeAsync(LATE_MS);
    expect(asked).toEqual([]);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS + 100);
    expect(asked).toEqual([other[0]]);
    stop();
    await vi.advanceTimersByTimeAsync(LATE_MS);
    expect(show).not.toHaveBeenCalled();
  });
  it("asks for nothing when it is already there or there is no other size", async () => {
    const show = vi.fn();
    place(picture(true), other, show);
    inSight(true);
    place(picture(), [], show);
    inSight(true);
    await vi.advanceTimersByTimeAsync(LATE_MS * 2);
    expect(asked).toEqual([]);
  });
});
