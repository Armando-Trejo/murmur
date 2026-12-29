import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../native", () => ({ isNative: false, Auth: {}, Audio: {}, Voice: {} }));
vi.mock("./db", () => ({ db: { settings: { get: async () => undefined, put: async () => {} }, history: {}, tracks: {} } }));
const store = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });

import { compose, learnFrom, rank, rememberSuggested, suggestedLately, type Candidate, type Context } from "./curator";
import { affinity, blendPlatforms, scaled, type Taste } from "./taste";
import { anchorOf, habitsAfter } from "./continuation";
import { shareOut } from "./platforms";
import { songKey } from "./blendMixes";
import type { QueueItem } from "./types";

const song = (title: string, artist: string, extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: "yt:" + title, title, artist, source: "youtube", duration: 200, tags: [], ...extra });
const taste: Taste = { at: 0, artists: { "miranda!": 1, miranda: 1, zoe: 0.6 }, near: { belanova: 0.4 }, names: {}, heard: [] };
const NOW = 1_000 * 86_400_000;
const seed = song("Don", "Miranda");
const ctx = (extra: Partial<Context> = {}): Context => ({ seed, taste, heardAt: new Map(), skips: new Map(), suggested: new Map(), used: new Set([songKey(seed)]), now: NOW, random: () => 0.5, ...extra });
const at = (track: QueueItem, bucket: Candidate["bucket"] = "radio", close = 0.8): Candidate => ({ track, bucket, close });
beforeEach(() => store.clear());

describe("curador", () => {
  it("puts something new from a close artist before a song heard last week", () => {
    const old = song("Vieja", "Zoe"), fresh = song("Nueva", "Belanova");
    const list = rank([at(old), at(fresh)], ctx({ heardAt: new Map([[songKey(old), NOW - 7 * 86_400_000]]) }));
    expect(list.map((c) => c.track.title)).toEqual(["Nueva", "Vieja"]);
  });
  it("leaves out what was heard in the last days, suggested lately or is already in the queue", () => {
    const heard = song("Ayer", "Zoe"), told = song("Sugerida", "Zoe");
    const list = rank([at(heard), at(told), at(seed)], ctx({
      heardAt: new Map([[songKey(heard), NOW - 86_400_000]]), suggested: new Map([[songKey(told), NOW]]) }));
    expect(list).toEqual([]);
  });
  it("knows a fan upload and the song are the same one", () => {
    const upload = song("[adult swim festival] thundercat--- them changes (feat. Ariana Grande)", "on1yariana");
    const real = song("Them Changes", "Thundercat");
    const t = { ...taste, artists: { ...taste.artists, thundercat: 1 } };
    expect(rank([at(real)], ctx({ taste: t, used: new Set([songKey(upload)]) }))).toEqual([]);
    expect(rank([at(upload, "radio", 0.9)], ctx({ taste: t, used: new Set([songKey(real)]) }))).toEqual([]);
    expect(rank([at(song("Dragonball Durag", "Thundercat"))], ctx({ taste: t, used: new Set([songKey(upload)]) }))).toHaveLength(1);
  });
  it("does not drift: an unknown artist far from the song is dropped, one close to it stays", () => {
    const list = rank([at(song("Lejos", "Nadie"), "branch", 0.4), at(song("Cerca", "Alguien"), "radio", 0.95)], ctx());
    expect(list.map((c) => c.track.title)).toEqual(["Cerca"]);
  });
  it("an artist skipped again and again goes down", () => {
    const list = rank([at(song("A", "Zoe")), at(song("B", "Belanova"))], ctx({ skips: new Map([["zoe", 3]]) }));
    expect(list[0].track.artist).toBe("Belanova");
  });
  it("mixes artists and keeps most of the block new", () => {
    const many = Array.from({ length: 12 }, (_, i) => at(song("M" + i, "Miranda"), "artist"));
    const known = Array.from({ length: 12 }, (_, i) => song("K" + i, "Artista " + i));
    const news = Array.from({ length: 20 }, (_, i) => at(song("N" + i, "Nuevo " + i), "radio", 0.9));
    const heardAt = new Map(known.map((t) => [songKey(t), NOW - 40 * 86_400_000]));
    const out = compose(rank([...many, ...known.map((t) => at(t, "related", 0.9)), ...news], ctx({ heardAt })), 15, "miranda");
    expect(out.filter((c) => c.track.artist === "Miranda").length).toBeLessThanOrEqual(3);
    expect(out.filter((c) => !c.isNew).length).toBeLessThanOrEqual(6);
  });
  it("learns: a place whose songs get skipped counts less than one whose songs get heard", () => {
    for (let i = 0; i < 12; i++) {
      learnFrom(song("x", "x", { pickedBy: "radio" }), 5, true);
      learnFrom(song("y", "y", { pickedBy: "related" }), 180, false);
    }
    const list = rank([at(song("A", "Zoe"), "radio"), at(song("B", "Zoe"), "related")], ctx());
    expect(list[0].bucket).toBe("related");
  });
  it("remembers what it suggested", () => {
    rememberSuggested([seed], NOW);
    expect(suggestedLately(NOW + 5 * 86_400_000).has(songKey(seed))).toBe(true);
    expect(suggestedLately(NOW + 30 * 86_400_000).size).toBe(0);
  });
});
describe("gusto de las dos plataformas", () => {
  it("averages them on the same scale, whatever their numbers are", () => {
    const blended = blendPlatforms([scaled(new Map([["a", 100], ["b", 25]])), scaled(new Map([["a", 4], ["c", 1]]))]);
    expect(blended.a).toBe(1);
    expect(blended.b).toBeCloseTo(blended.c);
    expect(blended.a).toBeGreaterThan(blended.b);
  });
  it("own artists weigh more than close ones, and strangers nothing", () => {
    expect(affinity(taste, "Zoe")).toBeGreaterThan(affinity(taste, "Belanova"));
    expect(affinity(taste, "Nadie")).toBe(0);
  });
});
describe("cola", () => {
  it("follows the owner's last choice, not MURMUR's own picks", () => {
    const auto = song("Auto", "Otro", { continuation: true, smart: true, queueId: "2" });
    expect(anchorOf([{ ...seed, queueId: "1" }, auto], auto)?.title).toBe("Don");
  });
  it("a song that covers a lost signal is nobody's choice", () => {
    const kept = song("Guardada", "Otro", { reserve: true, queueId: "kept-1" });
    const before = { ...seed, queueId: "1" }, after = song("Elegida", "Zoe", { queueId: "2" });
    expect(anchorOf([before, kept, after], kept)?.title).toBe("Don");
    // Chosen without signal, with nothing before it: it waits right after the kept one.
    expect(anchorOf([kept, after], kept)?.title).toBe("Elegida");
    expect(anchorOf([kept], kept)?.title).toBe("Guardada");
  });
  it("what MURMUR put on is not a habit", () => {
    const b = song("B", "Zoe"), lib = new Map([[seed.id, seed], [b.id, b]]);
    const entry = (trackId: string, at: number, by?: "murmur") => ({ trackId, at, seconds: 100, skipped: false, by });
    expect(habitsAfter(seed, [entry(seed.id, 1), entry(b.id, 2, "murmur")], lib)).toEqual([]);
    expect(habitsAfter(seed, [entry(seed.id, 1), entry(b.id, 2)], lib)).toHaveLength(1);
  });
});
describe("reparto entre plataformas", () => {
  const none = [undefined, undefined, undefined, undefined];
  it("is even, two by two", () => {
    expect(shareOut(none, { spotify: 0, youtube: 2, last: "youtube" }, "balanced")).toEqual(["spotify", "spotify", "spotify", "spotify"].map((_, i) => i < 4 ? "spotify" : "youtube"));
    const long = shareOut(Array(12).fill(undefined), { spotify: 0, youtube: 0, last: "youtube" }, "balanced");
    expect(Math.abs(long.filter((p) => p === "spotify").length - 6)).toBeLessThanOrEqual(1);
  });
  it("respects what the listener chose and the preference", () => {
    expect(shareOut(["youtube", undefined], { spotify: 0, youtube: 0 }, "spotify")).toEqual(["youtube", "spotify"]);
  });
});
