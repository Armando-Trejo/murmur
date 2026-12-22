import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const heard: Record<string, (event: any) => void> = {};
  const answers: { id: string; status: number; body: string }[] = [];
  let made = 0;
  return {
    heard, answers,
    /** What the curator finds each time it is asked: `size` new songs. */
    found: { size: 15, relaxed: [] as boolean[], rounds: [] as number[], fail: false },
    make: (n: number) => Array.from({ length: n }, () => {
      const k = ++made;
      return { id: "yt:auto" + k, videoId: "auto" + String(k).padStart(7, "0"), source: "youtube", title: "Afín " + k, artist: "Grupo " + k, duration: 200, tags: [], smart: true, continuation: true };
    }),
    Jam: {
      start: vi.fn(async () => ({ url: "http://jam", online: true })), stop: vi.fn(async () => {}), address: vi.fn(async () => ({})),
      publish: vi.fn(async (_s: { state: string; relay: boolean }) => {}),
      respond: vi.fn(async (a: { id: string; status: number; body: string }) => { answers.push(a); }),
      addListener: vi.fn(async (name: string, fn: (e: any) => void) => { heard[name] = fn; return { remove: async () => {} }; }),
    },
    Audio: {
      addListener: vi.fn(async (_n: string, _f: (e: any) => void) => ({ remove: async () => {} })),
      getState: vi.fn(async () => ({ playing: false, positionMs: 0 })), setAutoMixMode: vi.fn(async () => {}),
      extractAndPlay: vi.fn(async (t: { id: string }) => ({ duration: 200, description: "", id: t.id })),
      setQueue: vi.fn(async () => {}), pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), voicePrefs: vi.fn(async () => ({ every: 1 })),
      searchYouTube: vi.fn(async ({ query }: { query: string }) => ({ tracks: query.split(",").map((t, i) => ({ id: "yt:" + t, videoId: (t + "xxxxxxxxxxx").slice(0, 11), source: "youtube", title: t, artist: "Artista " + i, duration: 200, tags: [] })) })),
    },
    Auth: { playSpotify: vi.fn(async () => {}), spotifyRequest: vi.fn(async () => ({ data: {} })), youtubeSongs: vi.fn(async () => ({ songs: [] })) },
    record: vi.fn(async (_t: { id: string }, _s: number, _k: boolean) => {}),
  };
});
vi.mock("../native", () => ({ isNative: true, Audio: mocks.Audio, Auth: mocks.Auth, Jam: mocks.Jam }));
vi.mock("./DiscoveryEngine", () => ({ recordListening: mocks.record, getLyrics: async () => ({ timed: [], plain: "" }), spotifyTrack: (t: unknown) => t }));
vi.mock("./db", () => ({ db: { settings: { get: async () => undefined, put: async () => {} } } }));
vi.mock("./share", () => ({ shareLinks: async () => [] }));
vi.mock("./continuation", async (original) => ({
  ...(await original<typeof import("./continuation")>()),
  continuationPicks: vi.fn(async (_q: unknown, _c: unknown, _n: number, _r: unknown, _a: unknown, round: number, relaxed: boolean) => {
    mocks.found.rounds.push(round); mocks.found.relaxed.push(!!relaxed);
    if (mocks.found.fail) throw new Error("sin red");
    return mocks.make(mocks.found.size);
  }),
}));
import { AudioOrchestrator, player } from "./AudioOrchestrator";
import { jamSession, setGuestDj, startJam, stopJam } from "./jam";
import { QUEUE_MIN, QUEUE_REFILL } from "./continuation";
import type { QueueItem } from "./types";

const song = (id: string, extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: "yt:" + id, videoId: id.padEnd(11, "x"), source: "youtube", title: id, artist: "Banda " + id, duration: 200, tags: [], ...extra });
const ids = (p: AudioOrchestrator) => p.getSnapshot().queue.map((t) => t.title);
const ahead = (p: AudioOrchestrator) => p.getSnapshot().queue.length - 1 - p.getSnapshot().index;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.answers.length = 0;
  Object.assign(mocks.found, { size: 15, relaxed: [], rounds: [], fail: false });
});
afterEach(async () => { await stopJam(); vi.clearAllTimers(); vi.useRealTimers(); });

let asked = 0;
async function ask(name: string, body: object = {}, guest = "invitado01", at = Date.now(), params: Record<string, string> = {}) {
  const id = "r" + ++asked;
  mocks.heard.jamRequest({ id, name, guest: guest + "|Ana", ip: "10.0.0.2", at, params, body: JSON.stringify(body) });
  await vi.advanceTimersByTimeAsync(50);
  const answer = mocks.answers.find((a) => a.id === id)!;
  return { status: answer.status, body: JSON.parse(answer.body) };
}
async function jam(titles = ["uno", "dos", "tres", "cuatro"]) {
  await startJam();
  // One player for every test: what an earlier one added by hand would still wait.
  player.reorder(player.getSnapshot().queue.filter((t, i) => i <= player.getSnapshot().index && !t.userQueued && !t.jamGuest));
  await player.playList(titles.map((t) => song(t)));
  await ask("hello");
  await ask("search", {}, "invitado01", Date.now(), { q: "nueva,otra,dos" });
}

describe("JAM: a DJ's tap plays the song", () => {
  it("plays a result right away, loses nothing and keeps the song before it", async () => {
    await jam(); setGuestDj("invitado01", true);
    const r = await ask("add", { key: "yt:nueva", play: true });
    expect(r).toEqual({ status: 200, body: { ok: true, playing: true } });
    expect(player.current?.title).toBe("nueva");
    expect(ids(player).slice(0, 5)).toEqual(["uno", "nueva", "dos", "tres", "cuatro"]);
    expect(player.current?.jamGuest?.name).toBe("Ana");
    expect(mocks.Audio.extractAndPlay).toHaveBeenLastCalledWith(expect.objectContaining({ id: "yt:nueva" }));
    // Not a skip of the owner's: it teaches nothing about their taste.
    expect(mocks.record).toHaveBeenLastCalledWith(expect.objectContaining({ id: "yt:uno" }), expect.any(Number), false);
  });
  it("a tap on the queue discards what was before it, except what somebody added", async () => {
    await jam(); setGuestDj("invitado01", true);
    const tres = player.getSnapshot().queue[2].queueId;
    expect((await ask("play", { queueId: tres })).status).toBe(200);
    expect(player.current?.title).toBe("tres");
    expect(ids(player).slice(0, 3)).toEqual(["uno", "tres", "cuatro"]);
    expect(ids(player)).not.toContain("dos");
    await vi.advanceTimersByTimeAsync(4200);
    expect(ahead(player)).toBeGreaterThanOrEqual(QUEUE_MIN);
    // Added by a guest and by the owner: both wait their turn right after the one tapped.
    await ask("add", { key: "yt:otra" });
    player.enqueue(song("mia"));
    const far = player.getSnapshot().queue[8];
    await ask("play", { queueId: far.queueId });
    expect(ids(player).slice(1, 5)).toEqual(["tres", far.title, "otra", "mia"]);
  });
  it("a search result that already waits is played, not added twice, and discards nothing", async () => {
    await jam(); setGuestDj("invitado01", true);
    await ask("add", { key: "yt:dos", play: true });
    expect(player.current?.title).toBe("dos");
    expect(ids(player).filter((t) => t === "dos")).toHaveLength(1);
    expect(ids(player).slice(0, 4)).toEqual(["uno", "dos", "tres", "cuatro"]);
  });
  it("refuses a guest who is not a DJ, who can still add", async () => {
    await jam();
    const at = player.getSnapshot().queue[2].queueId;
    expect((await ask("play", { queueId: at })).status).toBe(403);
    expect((await ask("add", { key: "yt:nueva", play: true })).status).toBe(403);
    expect(player.current?.title).toBe("uno");
    expect((await ask("add", { key: "yt:nueva" })).status).toBe(200);
    expect(player.current?.title).toBe("uno");
    expect(ids(player)[1]).toBe("nueva");
  });
  it("a tap that arrives late does not cut the music: the song waits as the next one", async () => {
    await jam(); setGuestDj("invitado01", true);
    expect((await ask("play", { queueId: player.getSnapshot().queue[2].queueId }, "invitado01", Date.now() - 16_000)).status).toBe(409);
    const late = await ask("add", { key: "yt:nueva", play: true }, "invitado01", Date.now() - 16_000);
    expect(late.body.playing).toBeUndefined();
    expect(player.current?.title).toBe("uno");
    expect(ids(player)[1]).toBe("nueva");
  });
  it("tells the page that this app knows how, and answers an unknown song", async () => {
    await jam(); setGuestDj("invitado01", true);
    expect(JSON.parse(mocks.Jam.publish.mock.calls.at(-1)![0].state)).toMatchObject({ play: 1, djs: ["invitado01"] });
    expect((await ask("play", { queueId: "no-esta" })).status).toBe(400);
    expect(jamSession()?.guests[0].dj).toBe(true);
  });
  it("the owner's tap further down keeps what the guests asked for", async () => {
    await jam();
    await ask("add", { key: "yt:nueva" });
    await player.playQueueEntry(player.getSnapshot().queue.find((t) => t.title === "tres")!.queueId!);
    expect(ids(player).slice(0, 3)).toEqual(["tres", "nueva", "cuatro"]);
    player.enqueue(song("mia"));
    await player.playQueueEntry(player.getSnapshot().queue.find((t) => t.title === "cuatro")!.queueId!);
    expect(ids(player).slice(0, 3)).toEqual(["cuatro", "nueva", "mia"]);
    await vi.advanceTimersByTimeAsync(4200);
    expect(ahead(player)).toBeGreaterThanOrEqual(QUEUE_MIN);
  });
});

describe("the queue always has 30 songs waiting", () => {
  const settle = () => vi.advanceTimersByTimeAsync(4200);
  it("fills up after one song on its own, in blocks that alternate what they follow", async () => {
    const p = new AudioOrchestrator(); await p.playList([song("sola")]); await settle();
    expect(ahead(p)).toBeGreaterThanOrEqual(QUEUE_REFILL);
    expect(mocks.found.rounds).toEqual([0, 1, 2]);
    expect(new Set(ids(p)).size).toBe(ids(p).length);
  });
  it("never goes under 30 while the songs advance", async () => {
    const p = new AudioOrchestrator(); await p.playList([song("sola")]); await settle();
    for (let i = 0; i < 25; i++) {
      await p.next(false);
      expect(ahead(p)).toBeGreaterThanOrEqual(QUEUE_MIN);
      await settle();
    }
  });
  it("fills up again when songs are taken out", async () => {
    const p = new AudioOrchestrator(); await p.playList([song("sola")]); await settle();
    p.reorder(p.getSnapshot().queue.slice(0, 6)); await settle();
    expect(ahead(p)).toBeGreaterThanOrEqual(QUEUE_MIN);
  });
  it("leaves a long list alone and puts its songs after a short one", async () => {
    const p = new AudioOrchestrator(); await p.playList(Array.from({ length: 60 }, (_, i) => song("l" + i))); await settle();
    expect(p.getSnapshot().queue).toHaveLength(60);
    await p.playList([song("a"), song("b"), song("c")]); await settle();
    expect(ids(p).slice(0, 3)).toEqual(["a", "b", "c"]);
    expect(ahead(p)).toBeGreaterThanOrEqual(QUEUE_MIN);
  });
  it("shuffling an album does not mix MURMUR's songs into it", async () => {
    const p = new AudioOrchestrator(); await p.playList(["a", "b", "c", "d", "e"].map((t) => song(t))); await settle();
    p.reshuffle(() => 0.1);
    expect(ids(p).slice(0, 5).sort()).toEqual(["a", "b", "c", "d", "e"]);
  });
  it("finding little, accepts songs suggested lately; without connection tries later, not forever", async () => {
    const p = new AudioOrchestrator(); mocks.found.size = 2; await p.playList([song("rara")]); await settle();
    expect(mocks.found.relaxed[1]).toBe(true);
    vi.clearAllTimers(); mocks.found.fail = true; mocks.found.rounds.length = 0;
    const q = new AudioOrchestrator(); await q.playList([song("sin red")]);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mocks.found.rounds.length).toBeLessThan(8);
    mocks.found.fail = false; mocks.found.size = 15; await q.playCurrent(); await settle();
    expect(ahead(q)).toBeGreaterThanOrEqual(QUEUE_MIN);
  });
  it("a block looked for before another list started never lands in it", async () => {
    const p = new AudioOrchestrator(); await p.playList([song("vieja")]);
    await vi.advanceTimersByTimeAsync(3999);
    const pending = p.ensureContinuation();
    await p.playList([song("nueva lista")]);
    await pending;
    expect(p.getSnapshot().queue).toHaveLength(1);
    await settle(); await settle();
    expect(ahead(p)).toBeGreaterThanOrEqual(QUEUE_MIN);
  });
});
