import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  Audio: { setReserve: vi.fn(async (_o: { json?: string; enabled?: boolean; hold?: boolean }) => {}) },
  search: vi.fn(async (_t: any): Promise<any> => ({ videoId: "searched001" })),
}));
vi.mock("../native", () => ({ isNative: true, Audio: m.Audio, Auth: {} }));
vi.mock("./spotifyBridge", async (original) => ({ ...(await original<typeof import("./spotifyBridge")>()), youtubeTwin: m.search }));
import { blockUpload, forgetBlocked } from "./blockedUploads";
import { db } from "./db";
import { recordListening } from "./DiscoveryEngine";
import { buildReserve, RESERVE_LIMIT, syncReserve } from "./reserve";
import type { QueueItem } from "./types";

const vid = (n: number | string) => ("v" + n).padEnd(11, "x");
const file = (n: number | string) => `/files/offline_tracks/t-${vid(n)}.m4a`;
const yt = (n: number, extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: "yt:" + n, videoId: vid(n), source: "youtube", title: "Canción " + n, artist: "Grupo", duration: 200, tags: [], saved: false, ...extra });
const sp = (n: number, extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: "sp:" + n, source: "spotify", spotifyUri: "spotify:track:" + n, title: "Tema " + n, artist: "Grupo", duration: 200, tags: [], saved: false, ...extra });
/** Heard to the end [times] times; [minutes] ago the last one. */
const heard = (id: string, times: number, minutes: number, extra: object = {}) =>
  db.history.bulkAdd(Array.from({ length: times }, (_, i) => ({ trackId: id, at: Date.now() - (minutes + i) * 60_000, seconds: 180, skipped: false, ...extra })));
const ids = async () => (await buildReserve()).map((t) => t.id);

beforeEach(async () => {
  await db.transaction("rw", db.tables, async () => { for (const t of db.tables) await t.clear(); });
  forgetBlocked();
  m.search.mockClear();
});

describe("the songs that go on without signal", () => {
  it("starts with the most played, then favourites, recent ones and downloads, each once", async () => {
    await db.tracks.bulkPut([
      yt(1, { saved: true, addedAt: 1 }), yt(2, { saved: true, addedAt: 2 }), yt(3), yt(4), yt(5, { offlinePath: file(5) }), yt(6),
    ]);
    await heard("yt:3", 5, 600);
    await heard("yt:1", 2, 900);
    await heard("yt:4", 1, 5);
    await db.history.add({ trackId: "yt:6", at: Date.now(), seconds: 8, skipped: true });
    expect(await ids()).toEqual(["yt:3", "yt:1", "yt:2", "yt:4", "yt:5"]);
  });
  it("keeps a song that was heard for more than half of it, even if «Siguiente» ended it", async () => {
    await db.tracks.bulkPut([yt(1), yt(2), yt(3, { duration: 0 }), yt(4, { duration: 0 })]);
    const at = Date.now();
    await db.history.bulkAdd([
      { trackId: "yt:1", at: at - 1, seconds: 150, skipped: true },
      { trackId: "yt:2", at: at - 2, seconds: 45, skipped: true },
      // How long it is was never known.
      { trackId: "yt:3", at: at - 3, seconds: 130, skipped: true },
      { trackId: "yt:4", at: at - 4, seconds: 45, skipped: true },
    ]);
    expect(await ids()).toEqual(["yt:1", "yt:3"]);
  });
  it("hands each song ready for the phone's own player", async () => {
    await db.tracks.bulkPut([yt(1, { saved: true, offlinePath: file(1), edits: { title: "Mi título", artist: "Grupo" }, tags: ["live"] })]);
    expect(await buildReserve()).toEqual([expect.objectContaining({
      id: "yt:1", source: "youtube", videoId: vid(1), offlinePath: file(1), title: "Mi título", artist: "Grupo", duration: 200, tags: ["live"],
    })]);
  });
  it("names a song once, with the copy that is downloaded", async () => {
    await db.tracks.bulkPut([
      yt(1, { title: "Bailarina", saved: true }), yt(2, { title: "Bailarina (Audio oficial)", offlinePath: file(2) }), yt(3, { saved: true }),
    ]);
    await heard("yt:1", 4, 30);
    expect(await ids()).toEqual(["yt:2", "yt:3"]);
  });
  it("leaves out what you do not like, what you deleted and what YouTube refuses here", async () => {
    await db.tracks.bulkPut([
      yt(1, { unliked: true }), yt(2, { deleted: true, offlinePath: file(2) }), yt(3, { saved: true }), yt(4, { saved: true, offlinePath: file(4) }), yt(5, { saved: true }),
    ]);
    for (const n of [1, 2, 3, 4]) await heard("yt:" + n, 3, 10);
    blockUpload(vid(3), "AUDIO_BLOCKED");
    blockUpload(vid(4), "AUDIO_BLOCKED");
    // The blocked one that is downloaded plays from its file.
    expect(await ids()).toEqual(["yt:4", "yt:5"]);
  });
  it("takes a Spotify song only with its saved twin or its download, without asking the network", async () => {
    await db.tracks.bulkPut([sp(1, { saved: true, addedAt: 3 }), sp(2, { saved: true, addedAt: 2 }), sp(3, { saved: true, addedAt: 1, offlinePath: file(3) }), sp(4, { saved: true })]);
    await db.settings.bulkPut([
      { key: "twin:v1:sp:1", value: { videoId: vid("twin"), title: "Tema 1", artist: "Grupo", duration: 200 } },
      { key: "twin:v1:sp:4", value: null },
    ]);
    const kept = await buildReserve();
    expect(kept.map((t) => [t.id, t.source, t.videoId, t.bridgedFrom])).toEqual([
      ["sp:1", "youtube", vid("twin"), "spotify"], ["sp:3", "youtube", vid(3), "spotify"],
    ]);
    expect(m.search).not.toHaveBeenCalled();
  });
  it("keeps room for favourites, recent ones and downloads however long the history is", async () => {
    const top = Array.from({ length: 230 }, (_, i) => yt(1000 + i));
    await db.tracks.bulkPut([...top, yt(1, { saved: true }), yt(2), yt(3, { offlinePath: file(3) })]);
    await db.history.bulkAdd(top.flatMap((t) => [1, 2, 3].map((d) => ({ trackId: t.id, at: Date.now() - d * 86_400_000, seconds: 100, skipped: false }))));
    await heard("yt:2", 1, 1);
    const kept = await ids();
    expect(kept).toHaveLength(RESERVE_LIMIT);
    expect(new Set(kept).size).toBe(RESERVE_LIMIT);
    expect(kept[0]).toMatch(/^yt:1\d{3}$/);
    for (const id of ["yt:1", "yt:2", "yt:3"]) expect(kept).toContain(id);
    expect(kept.indexOf("yt:1")).toBeLessThan(kept.indexOf("yt:2"));
    expect(kept.indexOf("yt:2")).toBeLessThan(kept.indexOf("yt:3"));
  });
  it("puts what is not your taste yet after what already is, and never what a guest played", async () => {
    await db.tracks.bulkPut([yt(1, { saved: true, artist: "Lo mío" }), yt(2, { artist: "Lo mío" }), yt(3, { artist: "Una prueba" }), yt(4, { artist: "Una visita" })]);
    await heard("yt:2", 1, 500);
    await heard("yt:3", 4, 1);
    await heard("yt:4", 4, 1, { guest: true });
    expect(await ids()).toEqual(["yt:1", "yt:2", "yt:3"]);
  });
});

describe("a kept song that covered a lost signal", () => {
  it("counts as MURMUR's own pick and leaves the stored song as it was", async () => {
    await db.tracks.put(yt(1, { title: "Título completo", saved: true, tags: ["live"], description: "Letra y créditos" }));
    await recordListening({ ...yt(1, { title: "Título", tags: undefined as unknown as string[] }), queueId: "kept-1", reserve: true, platformSet: true }, 12, true);
    expect(await db.tracks.get("yt:1")).toEqual(yt(1, { title: "Título completo", saved: true, tags: ["live"], description: "Letra y créditos" }));
    expect(await db.history.toArray()).toEqual([expect.objectContaining({ trackId: "yt:1", seconds: 12, skipped: true, by: "murmur" })]);
  });
  it("is stored without its queue marks when the phone knew it and the library did not", async () => {
    await recordListening({ ...yt(2), reserve: true, platformSet: true }, 150, false);
    const stored = await db.tracks.get("yt:2");
    expect(stored).toMatchObject({ id: "yt:2", title: "Canción 2", saved: false });
    expect(stored).not.toHaveProperty("reserve");
    expect(stored).not.toHaveProperty("platformSet");
  });
});

describe("handing the list to the phone", () => {
  const sent = () => m.Audio.setReserve.mock.calls.map(([o]) => JSON.parse(o.json!).tracks.map((t: { id: string }) => t.id));
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 60));
  it("sends it once and only again when it changed", async () => {
    await db.tracks.bulkPut([yt(1, { saved: true })]);
    syncReserve(5);
    syncReserve(5);
    expect(m.Audio.setReserve).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(sent()).toEqual([["yt:1"]]));
    syncReserve(5);
    await quiet();
    expect(sent()).toHaveLength(1);
    // A download arrives: the phone does not take it, so it is offered again the next time.
    await db.tracks.put(yt(2, { offlinePath: file(2) }));
    m.Audio.setReserve.mockRejectedValueOnce(new Error("ocupado"));
    syncReserve(5);
    await vi.waitFor(() => expect(sent()).toHaveLength(2));
    await quiet();
    syncReserve(5);
    await vi.waitFor(() => expect(sent()).toHaveLength(3));
    expect(sent()[2]).toEqual(["yt:1", "yt:2"]);
  });
});
