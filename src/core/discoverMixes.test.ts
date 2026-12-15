import { describe, expect, it, vi } from "vitest";
vi.mock("./db", () => ({ db: { settings: { get: async () => undefined, put: async () => {} }, tracks: { toArray: async () => [] }, history: { toArray: async () => [] } } }));
import { assemble, drawArtists, interleave, isLive, isReissue, recentSeeds, rediscover, type MixContext } from "./discoverMixes";
import { byTaste, cardAffinity } from "./feedRotation";
import { songKey } from "./blendMixes";
import type { Taste } from "./taste";
import type { QueueItem } from "./types";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 15);
const song = (title: string, artist: string, source: "spotify" | "youtube" = "youtube", extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: source + ":" + artist + title, title, artist, source, duration: 200, tags: [], ...extra }) as QueueItem;
const taste: Taste = { at: NOW, artists: { caifanes: 1, enjambre: 0.6 }, near: { zoe: 0.4, porter: 0.3 }, names: {}, heard: [] };
const ctx = (over: Partial<MixContext> = {}): MixContext => ({ taste, library: [], history: [], known: new Set(), shown: new Set(), disliked: new Set(), seeds: {}, now: NOW, random: () => 0.5, ...over });

describe("made playlists", () => {
  it("leaves out what was heard, suggested or disliked", () => {
    const heard = song("Afuera", "Caifanes"), shown = song("Viento", "Caifanes"), fresh = song("Piedra", "Caifanes"), bad = song("X", "Otro");
    const out = assemble([heard, shown, fresh, bad, song("Piedra", "Caifanes", "spotify")], 10, 5, ctx({ known: new Set([songKey(heard)]), shown: new Set([songKey(shown)]), disliked: new Set(["otro"]) }));
    expect(out.map((t) => t.title)).toEqual(["Piedra"]);
  });
  it("alternates platforms and separates an artist's songs", () => {
    const out = interleave([song("a", "A"), song("b", "B"), song("c", "C", "spotify"), song("d", "D", "spotify")]);
    expect(out.map((t) => t.source)).toEqual(["spotify", "youtube", "spotify", "youtube"]);
    expect(interleave([song("1", "A"), song("2", "A"), song("3", "B")]).map((t) => t.artist)).toEqual(["A", "B", "A"]);
  });
  it("starts from other artists after using some", () => {
    let wins = 0;
    for (let i = 0; i < 200; i++)
      if (drawArtists({ a: 0.6, b: 0.6 }, 1, { seeds: { a: NOW }, now: NOW, random: Math.random, disliked: new Set() })[0] === "b") wins++;
    expect(wins).toBeGreaterThan(160);
  });
  it("knows a live take from its title", () => {
    expect(isLive({ title: "Afuera (En Vivo)" })).toBe(true);
    expect(isLive({ title: "Olvidado" })).toBe(false);
  });
  it("takes «Porque escuchaste» only from what the owner chose", () => {
    const mine = song("Afuera", "Caifanes"), robot = song("Cámara", "Enjambre");
    const history = [{ trackId: robot.id, at: NOW - 1000, seconds: 200, skipped: false, by: "murmur" as const }, { trackId: mine.id, at: NOW - 5000, seconds: 200, skipped: false }];
    const base = { library: [mine, robot], history: history as never, taste, now: NOW };
    expect(recentSeeds({ ...base, seeds: {} }, 2).map((t) => t.title)).toEqual(["Afuera"]);
    expect(recentSeeds({ ...base, seeds: { "because:caifanes": NOW - DAY } }, 2)).toEqual([]);
  });
  it("rediscovers only what has not played in two months", () => {
    const old = song("Viejita", "Caifanes", "youtube", { saved: true }), recent = song("Reciente", "Caifanes", "youtube", { saved: true });
    const out = rediscover(ctx({ library: [old, recent], history: [{ trackId: recent.id, at: NOW - DAY, seconds: 100 }, { trackId: old.id, at: NOW - 90 * DAY, seconds: 100 }] as never }));
    expect(out.tracks.map((t) => t.title)).toEqual(["Viejita"]);
  });
});

describe("Inicio by taste", () => {
  const card = (id: string, title: string, subtitle: string) => ({ id, title, subtitle });
  it("scores albums by who made them and says nothing about playlists", () => {
    expect(cardAffinity(card("MPREb1", "Nuevo", "Álbum • Caifanes"), taste)).toBe(1);
    expect(cardAffinity(card("MPREb2", "Nuevo", "Sencillo • Popular"), taste)).toBe(0);
    expect(cardAffinity(card("PL1", "Rock", "Playlist • Juan"), taste)).toBeUndefined();
  });
  it("keeps releases only from yours and the ones near", () => {
    const shelf = { title: "Novedades", items: [card("MPREb1", "A", "Álbum • Popular"), card("MPREb2", "B", "Álbum • Zoé"), card("MPREb3", "C", "Sencillo • Enjambre")] };
    expect(byTaste([shelf], taste, true, 2)[0].items.map((i) => i.title)).toEqual(["B", "C"]);
    expect(byTaste([shelf], taste, true, 3)).toEqual([]);
    expect(byTaste([shelf], { ...taste, artists: {} }, true)).toEqual([shelf]);
  });
});

describe("isReissue", () => {
  it("tells old songs in new records from new songs", () => {
    expect(isReissue("Can’t Stop", { name: "Early 2000s Rock Bangers", album_type: "compilation" })).toBe(true);
    expect(isReissue("Dead!", { name: "The Black Parade (20th Anniversary Deluxe Edition)", album_type: "album" })).toBe(true);
    expect(isReissue("Na Na Na - 2026 Remaster", { name: "Danger Days", album_type: "album" })).toBe(true);
    expect(isReissue("My Little Girl - Live At The ICA Acoustic", { name: "My Little Girl", album_type: "single" })).toBe(true);
    expect(isReissue("Live Forever", { name: "Live Forever", album_type: "single" })).toBe(false);
    expect(isReissue("Penthouse (Finale)", { name: "Penthouse", album_type: "single" })).toBe(false);
  });
});
