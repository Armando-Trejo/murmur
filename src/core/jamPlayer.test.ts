import { afterEach, describe, expect, it, vi } from "vitest";
import { ownPlayer, player } from "./AudioOrchestrator";
import { jamGuest, joinJam, leaveJam, type JamSong, type JamState } from "./jamGuest";
import { canSeek, isJamEntry, isJamWait, movedSong, NOT_DJ, onJamNotice, removeFromJam, takeJamAnswer } from "./jamPlayer";
import type { QueueItem } from "./types";

const link = { kind: "relay", secret: "AbCdEfGhIj_-12345678" } as const;
const song = (n: number, extra: Partial<JamSong> = {}) => ({ queueId: "q" + n, title: "Canción " + n, artist: "Artista", duration: 200, source: "youtube", ...extra }) as JamSong;
const mine: QueueItem = { id: "yt1", source: "youtube", videoId: "abcdefghijk", title: "Mía", artist: "Yo", duration: 100, tags: [] };
let at = 1;
const state = (me: string, dj: boolean, extra: Partial<JamState> = {}): JamState => ({
  active: true, playing: true, position: 10, duration: 200, current: song(1), upcoming: [song(2), song(3, { guest: "Ana", guestId: me })],
  djs: dj ? [me] : [], play: 1, seek: 1, at: ++at, ...extra,
} as JamState);

function join(answer: (path: string, options: any) => { status: number; body: any } = () => ({ status: 200, body: { ok: true } })) {
  let on: any;
  const asked: [string, any][] = [];
  const said: string[] = [];
  onJamNotice((m) => said.push(m));
  joinJam(link, "Ana", (_l, _me, _n, events) => {
    on = events;
    return { start() {}, refresh() {}, stop() {}, ask: async (path, options: any) => { asked.push([path, options?.body ?? options?.params]); return answer(path, options); } };
  });
  const me = jamGuest()!.me;
  return { asked, said, report: (dj: boolean, extra: Partial<JamState> = {}) => on.receive(state(me, dj, extra)), on };
}
afterEach(() => { leaveJam(); onJamNotice(() => {}); });
const found = (path: string) => path === "search" ? { status: 200, body: { results: [{ key: "yt:1" }] } } : { status: 200, body: { ok: true, playing: path === "add" } };

describe("the app's player inside a JAM", () => {
  it("shows the JAM's song and queue, and its own again on the way out", () => {
    const before = ownPlayer.getSnapshot();
    const jam = join();
    expect(isJamWait(player.current)).toBe(true);
    jam.report(false);
    expect(player.current).toMatchObject({ title: "Canción 1", queueId: "q1" });
    expect(player.getSnapshot()).toMatchObject({ playing: true, index: 0, duration: 200 });
    expect(player.getSnapshot().queue.map((t) => t.queueId)).toEqual(["q1", "q2", "q3"]);
    expect(player.getSnapshot().queue[2].jamGuest?.name).toBe("Ana");
    expect(player.getSnapshot().queue.every(isJamEntry)).toBe(true);
    expect(ownPlayer.getSnapshot().queue).toEqual(before.queue);
    leaveJam();
    expect(player.getSnapshot()).toBe(ownPlayer.getSnapshot());
  });
  it("keeps the same snapshot until something changes", () => {
    join().report(false);
    expect(player.getSnapshot()).toBe(player.getSnapshot());
  });
  it("always has something to show, also with nothing playing", () => {
    const jam = join();
    jam.report(false, { current: undefined, upcoming: [], playing: false });
    expect(player.current?.title).toBe("Nada suena todavía");
    expect(isJamWait(player.current)).toBe(true);
  });
  it("a DJ's buttons reach the other phone", async () => {
    const jam = join();
    jam.report(true);
    await player.toggle(); await player.next(); await player.previous(); await player.playQueueEntry("q3");
    expect(jam.asked.map(([p, b]) => p + ":" + (b?.action ?? b?.queueId))).toEqual(["control:toggle", "control:next", "control:previous", "play:q3"]);
    expect(canSeek()).toBe(true);
    await player.seek(42);
    expect(jam.asked.at(-1)).toEqual(["control", expect.objectContaining({ action: "seek", position: 42 })]);
  });
  it("tells who is not a DJ instead of asking", async () => {
    const jam = join();
    jam.report(false);
    await player.toggle(); await player.next(); await player.playQueueEntry("q2");
    expect(jam.asked).toEqual([]);
    expect(jam.said).toEqual([NOT_DJ, NOT_DJ, NOT_DJ]);
    expect(takeJamAnswer()).toBe(NOT_DJ);
    expect(takeJamAnswer()).toBe("");
  });
  it("a tapped song plays for a DJ and is added for the rest", async () => {
    const jam = join(found);
    jam.report(true);
    await player.playList([mine]);
    expect(jam.asked.at(-1)).toEqual(["add", { key: "yt:1", play: true }]);
    jam.report(false);
    await player.playList([mine]);
    expect(jam.asked.at(-1)).toEqual(["add", { key: "yt:1", play: false }]);
    expect(ownPlayer.getSnapshot().queue.some((t) => t.id === "yt1")).toBe(false);
  });
  it("an older host without seek leaves the bar locked", () => {
    const jam = join();
    jam.report(true, { seek: undefined });
    expect(canSeek()).toBe(false);
  });
  it("a song thrown out leaves the queue at once", async () => {
    const jam = join();
    jam.report(false);
    const gone = removeFromJam("q3");
    expect(player.getSnapshot().queue.map((t) => t.queueId)).toEqual(["q1", "q2"]);
    await gone;
    expect(jam.asked.at(-1)).toEqual(["remove", { queueId: "q3" }]);
  });
  it("this phone's music stops while the JAM sounds", () => {
    const pause = vi.spyOn(ownPlayer, "pause").mockResolvedValue(undefined as never);
    ownPlayer.update({ playing: true });
    join();
    expect(pause).toHaveBeenCalled();
    pause.mockRestore();
    ownPlayer.update({ playing: false });
  });
});

describe("one song that changed place", () => {
  it("finds it going up, down and between neighbours", () => {
    expect(movedSong(["a", "b", "c", "d"], ["a", "d", "b", "c"])).toEqual({ queueId: "d", to: 1 });
    expect(movedSong(["a", "b", "c", "d"], ["b", "c", "a", "d"])).toEqual({ queueId: "a", to: 2 });
    expect(movedSong(["a", "b"], ["b", "a"])).toEqual({ queueId: "a", to: 1 });
    expect(movedSong(["a", "b"], ["a", "b"])).toBeUndefined();
  });
});
