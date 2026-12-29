import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
const mocks = vi.hoisted(() => ({
  Audio: {
    addListener: vi.fn(
      async (_name: string, _callback: (event: any) => void) => ({
        remove: async () => {},
      }),
    ),
    getState: vi.fn(async () => ({ playing: false, positionMs: 0 })),
    setAutoMixMode: vi.fn(async () => {}),
    extractAndPlay: vi.fn(async () => ({ duration: 200, description: "" })),
    setQueue: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    preloadNextStream: vi.fn(async () => {}),
    prefetchAudio: vi.fn(async () => {}),
    triggerManualMix: vi.fn(async () => {}),
    seekTo: vi.fn(async () => {}),
    pickKept: vi.fn(async (_o: any): Promise<any> => ({})),
    networkReaches: vi.fn(async () => ({ reaches: true })),
  },
  Auth: {
    playSpotify: vi.fn(async (_o: { uri: string }) => {}),
    spotifyRequest: vi.fn(async () => ({ data: {} })),
  },
  settings: { get: vi.fn(async () => undefined), put: vi.fn(async () => {}) },
  record: vi.fn(async () => {}),
}));
vi.mock("../native", () => ({
  isNative: true,
  Audio: mocks.Audio,
  Auth: mocks.Auth,
}));
vi.mock("./DiscoveryEngine", () => ({
  recordListening: mocks.record,
}));
vi.mock("./db", () => ({ db: { settings: mocks.settings } }));
import { AudioOrchestrator, onPlayerNotice, setRemote } from "./AudioOrchestrator";
import type { QueueItem } from "./types";
const a: QueueItem = {
  id: "yt:a",
  videoId: "abcdefghijk",
  source: "youtube",
  title: "A",
  artist: "Artist",
  duration: 200,
  tags: [],
};
const b: QueueItem = { ...a, id: "yt:b", title: "B" };
beforeEach(() => {
  mocks.Auth.spotifyRequest.mockReset().mockResolvedValue({ data: {} });
  mocks.Auth.playSpotify.mockReset().mockResolvedValue();
  vi.clearAllMocks();
  vi.useFakeTimers();
  mocks.Audio.getState.mockResolvedValue({ playing: false, positionMs: 0 });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});
describe("AudioOrchestrator", () => {
  it("keeps a paused pending request from announcing playback later", async () => {
    let finish!: (value: {
      duration: number;
      description: string;
      playing: boolean;
      loading: boolean;
    }) => void;
    mocks.Audio.extractAndPlay.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const p = new AudioOrchestrator();
    const loading = p.playList([a]);
    await Promise.resolve();
    await p.pause();
    finish({ duration: 200, description: "", playing: true, loading: false });
    await loading;
    expect(p.getSnapshot().playing).toBe(false);
    expect(p.getSnapshot().loading).toBe(false);
    expect(p.getSnapshot().error).toBe("");
  });
  it("keeps integrated Spotify buffering truthful and forwards full metadata", async () => {
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === "murmur.spotifyVia" ? "spotify" : null), setItem: () => {}, removeItem: () => {} });
    const local = {
      deviceName: "MURMUR · Integrado",
      transport: "integrated",
      playing: false,
      loading: true,
    };
    mocks.Auth.playSpotify.mockResolvedValueOnce(local as any);
    const p = new AudioOrchestrator();
    const track = {
      ...a,
      id: "sp:one",
      source: "spotify" as const,
      spotifyUri: "spotify:track:" + "A".repeat(22),
    };
    await p.playList([track]);
    expect(mocks.Auth.playSpotify).toHaveBeenCalledWith(
      expect.objectContaining({
        uri: track.spotifyUri,
        title: track.title,
        id: track.id,
      }),
    );
    expect(p.getSnapshot().playing).toBe(false);
    expect(p.getSnapshot().loading).toBe(true);
  });
  it("ignores late playback errors from a track that has already been replaced", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([b]);
    const error = mocks.Audio.addListener.mock.calls.find(
      ([name]) => name === "onTrackError",
    )?.[1];
    error!({
      trackId: a.id,
      message: "Old source failed",
      code: "AUDIO_PLAYBACK_FAILED",
    });
    expect(p.current?.id).toBe(b.id);
    expect(p.getSnapshot().error).toBe("");
  });
  it("plays queued tracks in the order they were added, before the rest of the list", async () => {
    const p = new AudioOrchestrator();
    const c = { ...a, id: "yt:c", title: "C" };
    const d = { ...a, id: "yt:d", title: "D" };
    await p.playList([a, b]);
    p.enqueue(c);
    p.enqueue(d);
    expect(p.getSnapshot().queue.map((t) => t.title)).toEqual([a.title, "C", "D", "B"]);
    await p.next();
    p.enqueue({ ...a, id: "yt:e", title: "E" });
    expect(p.getSnapshot().queue.slice(p.getSnapshot().index).map((t) => t.title)).toEqual(["C", "D", "E", "B"]);
  });
  it("starts extraction when the first track was added to an empty queue", async () => {
    const p = new AudioOrchestrator();
    p.enqueue(a);
    await p.toggle();
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledWith(
      expect.objectContaining(a),
    );
    expect(mocks.Audio.resume).not.toHaveBeenCalled();
    expect(p.getSnapshot().playing).toBe(true);
  });
  it("resumes an already loaded track without extracting again", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a]);
    await p.pause();
    await p.toggle();
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledTimes(1);
    expect(mocks.Audio.resume).toHaveBeenCalledTimes(1);
  });
  it("retains the current track while upcoming tracks are reordered", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, b]);
    p.reorder([b, a]);
    expect(p.current?.id).toBe(a.id);
    expect(p.getSnapshot().index).toBe(1);
  });
  it("stops at the end without restarting the final track", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a]);
    await p.next(false);
    expect(p.getSnapshot().playing).toBe(false);
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledTimes(1);
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ id: a.id }),
      0,
      false,
    );
  });
  it("does not overwrite a newer queue when old extraction completes late", async () => {
    let release!: (value: { duration: number; description: string }) => void;
    mocks.Audio.extractAndPlay.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const p = new AudioOrchestrator();
    const old = p.playList([a]);
    await Promise.resolve();
    await p.playList([b]);
    release({ duration: 999, description: "Old" });
    await old;
    expect(p.current?.id).toBe(b.id);
    expect(p.current?.duration).toBe(200);
  });
  it("resumes the natively advanced track without restarting extraction", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a, b]);
    const changed = mocks.Audio.addListener.mock.calls.find(
      ([name]) => name === "onNativeTrackChanged",
    )?.[1];
    expect(changed).toBeDefined();
    changed!({ id: b.id });
    await p.pause();
    await p.toggle();
    expect(p.current?.id).toBe(b.id);
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledTimes(1);
    expect(mocks.Audio.resume).toHaveBeenCalledTimes(1);
  });
  it("persists a chosen mix mode and applies it natively", async () => {
    const p = new AudioOrchestrator();
    await p.setMode("dj");
    expect(mocks.settings.put).toHaveBeenCalledWith({
      key: "mixMode",
      value: "dj",
    });
    expect(mocks.Audio.setAutoMixMode).toHaveBeenCalledWith({ mode: "dj" });
  });
  it("starts YouTube without asking a disconnected Spotify account for a token", async () => {
    mocks.Auth.spotifyRequest.mockRejectedValue(new Error("Spotify 403"));
    const p = new AudioOrchestrator();
    await p.playList([a]);
    expect(mocks.Auth.spotifyRequest).not.toHaveBeenCalled();
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledWith(
      expect.objectContaining(a),
    );
    expect(p.getSnapshot().error).toBe("");
  });
  it("does not block YouTube when pausing the previous Spotify device hangs", async () => {
    const p = new AudioOrchestrator();
    await p.playList([
      {
        ...a,
        id: "sp:track",
        source: "spotify",
        spotifyUri: "spotify:track:1234567890abcdef123456",
      },
    ]);
    mocks.Auth.spotifyRequest.mockImplementation(() => new Promise(() => {}));
    await p.playList([a]);
    expect(p.current?.source).toBe("youtube");
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledWith(
      expect.objectContaining(a),
    );
  });
  it("keeps buffering visible instead of claiming audio is already playing", async () => {
    const buffered = {
      duration: 200,
      description: "",
      playing: false,
      loading: true,
    };
    mocks.Audio.extractAndPlay.mockResolvedValueOnce(buffered);
    const p = new AudioOrchestrator();
    await p.playList([a]);
    expect(p.getSnapshot().loading).toBe(true);
    expect(p.getSnapshot().playing).toBe(false);
  });
  it("extracts a fresh URL when retrying a failed source", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a]);
    p.update({ error: "Source failure", playing: false });
    await p.toggle();
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledTimes(2);
    expect(mocks.Audio.extractAndPlay).toHaveBeenLastCalledWith(expect.objectContaining({ refreshSource: true }));
    expect(mocks.Audio.resume).not.toHaveBeenCalled();
  });
  it("keeps repeated songs distinct while queue entries move", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, a, b]);
    const entries = p.getSnapshot().queue;
    expect(new Set(entries.map((t) => t.queueId)).size).toBe(3);
    await p.next();
    const playing = p.current?.queueId;
    p.reorder([entries[2], entries[1], entries[0]]);
    expect(p.current?.queueId).toBe(playing);
    expect(p.getSnapshot().index).toBe(1);
  });
  it("uses the native queue entry identity instead of jumping to the first duplicate", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a, a, b]);
    const entry = p.getSnapshot().queue[1];
    const callback = mocks.Audio.addListener.mock.calls.find(
      ([name]) => name === "onNativeTrackChanged",
    )?.[1];
    callback!({
      id: a.id,
      queueId: entry.queueId,
      playing: true,
      transport: "youtube",
    });
    expect(p.getSnapshot().index).toBe(1);
  });
  it("goes on at the same second after a pause while the song waited for the signal", async () => {
    const p = new AudioOrchestrator();
    const event: Record<string, (e: any) => void> = {};
    mocks.Audio.addListener.mockImplementation(async (name: string, callback: (e: any) => void) => {
      event[name] = callback;
      return { remove: async () => {} };
    });
    await p.init();
    await p.playList([a, b]);
    const id = { trackId: a.id, queueId: p.current!.queueId };
    event.onPlaybackProgress({ ...id, positionMs: 120_000, durationMs: 200_000 });
    event.onPlaybackStateChanged({ ...id, playing: false, loading: true, waiting: true });
    await p.toggle();
    expect(mocks.Audio.pause).toHaveBeenCalled();
    mocks.Audio.extractAndPlay.mockClear();
    await p.toggle();
    expect(mocks.Audio.resume).toHaveBeenCalledTimes(1);
    expect(mocks.Audio.extractAndPlay).not.toHaveBeenCalled();
    expect(p.getSnapshot()).toMatchObject({ position: 120, playing: true });
  });
  it("advances immediately through rapid skips without waiting for history writes", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, b, a]);
    let release!: () => void;
    mocks.record.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const first = p.next();
    await p.next();
    expect(p.getSnapshot().index).toBe(2);
    release();
    await first;
    expect(p.getSnapshot().index).toBe(2);
  });
  it("reshuffles only upcoming entries, guarantees a new order, and preserves duplicates", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, b, a, b]);
    const current = p.current?.queueId;
    const before = p
      .getSnapshot()
      .queue.slice(1)
      .map((t) => t.queueId);
    p.reshuffle(() => 0.999);
    const first = p
      .getSnapshot()
      .queue.slice(1)
      .map((t) => t.queueId);
    expect(first).not.toEqual(before);
    expect(first.slice().sort()).toEqual(before.slice().sort());
    expect(p.current?.queueId).toBe(current);
    expect(p.getSnapshot().mode).toBe("smooth");
    p.reshuffle(() => 0.999);
    expect(
      p
        .getSnapshot()
        .queue.slice(1)
        .map((t) => t.queueId),
    ).not.toEqual(first);
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledTimes(1);
  });
  it("rejects stale drag orders when the native current entry has moved", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, b, a]);
    const ids = p
      .getSnapshot()
      .queue.slice(1)
      .map((t) => t.queueId!);
    await p.next();
    const before = p.getSnapshot().queue;
    p.reorderUpcoming(ids.reverse());
    expect(p.getSnapshot().queue).toBe(before);
  });
  it("commits the final queue once after a burst of reorder commands", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, b, a]);
    mocks.Audio.setQueue.mockClear();
    const entries = p.getSnapshot().queue;
    p.reorder([entries[0], entries[2], entries[1]]);
    p.reorder(entries);
    await vi.advanceTimersByTimeAsync(100);
    expect(mocks.Audio.setQueue).toHaveBeenCalledTimes(1);
    expect(mocks.Audio.setQueue).toHaveBeenCalledWith(
      expect.objectContaining({
        currentQueueId: entries[0].queueId,
        tracks: entries.slice(1),
      }),
    );
  });
  it("cancels buffering from the play control and ignores late state events", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    mocks.Audio.extractAndPlay.mockResolvedValueOnce({
      duration: 200,
      description: "",
      playing: false,
      loading: true,
    } as any);
    await p.playList([a]);
    await p.toggle();
    const event = mocks.Audio.addListener.mock.calls.find(
      ([name]) => name === "onPlaybackStateChanged",
    )?.[1];
    event!({ playing: true, loading: true, queueId: p.current?.queueId });
    expect(p.getSnapshot().loading).toBe(false);
    expect(p.getSnapshot().playing).toBe(false);
    await p.toggle();
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledTimes(2);
  });
  it("expires an unresponsive load and permits a fresh retry", async () => {
    const p = new AudioOrchestrator();
    let finish!: (value: any) => void;
    mocks.Audio.extractAndPlay.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = p.playList([a]);
    await vi.advanceTimersByTimeAsync(30001);
    expect(p.getSnapshot().loading).toBe(false);
    expect(p.getSnapshot().errorCode).toBe("PLAYBACK_TIMEOUT");
    finish({ duration: 200, description: "", playing: true, loading: false });
    await pending;
    expect(p.getSnapshot().playing).toBe(false);
    await p.toggle();
    expect(p.getSnapshot().playing).toBe(true);
  });
  it("waits without a time limit while the engine waits for the signal, and only then", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a]);
    const send = (name: string, event: object) =>
      mocks.Audio.addListener.mock.calls.find(([id]) => id === name)?.[1](event);
    const queueId = p.current?.queueId;
    send("onPlaybackStateChanged", { queueId, playing: false, loading: true, waiting: true });
    await vi.advanceTimersByTimeAsync(95_000);
    expect(p.getSnapshot()).toMatchObject({ loading: true, error: "" });
    send("onPlaybackStateChanged", { queueId, playing: true, loading: false, waiting: false });
    expect(p.getSnapshot()).toMatchObject({ playing: true, loading: false });
    send("onPlaybackStateChanged", { queueId, playing: false, loading: true });
    await vi.advanceTimersByTimeAsync(30_001);
    expect(p.getSnapshot().errorCode).toBe("PLAYBACK_TIMEOUT");
  });
  it("keeps a terminal source error when an earlier buffering request returns", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    let finish!: (value: any) => void;
    mocks.Audio.extractAndPlay.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = p.playList([a]);
    const send = (name: string, event: object) =>
      mocks.Audio.addListener.mock.calls.find(([id]) => id === name)?.[1](event);
    send("onTrackError", { queueId: p.current?.queueId, code: "AUDIO_NETWORK", message: "Sin conexión" });
    send("onPlaybackStateChanged", { queueId: p.current?.queueId, playing: false, loading: true });
    finish({ duration: 200, description: "", playing: false, loading: true });
    await pending;
    expect(p.getSnapshot()).toMatchObject({ loading: false, playing: false, errorCode: "AUDIO_NETWORK" });
  });

  it("does not apply a late pause failure to the next selected track", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, b]);
    let rejectPause!: (error: Error) => void;
    mocks.Audio.pause.mockImplementationOnce(() => new Promise((_, reject) => { rejectPause = reject; }));
    const pause = p.pause();
    await p.next();
    rejectPause(new Error("Old request"));
    await pause;
    expect(p.current?.id).toBe(b.id);
    expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
  });

  it("ignores stale ready and progress events with a different queue identity", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a, b]);
    const old = p.current?.queueId;
    await p.next();
    const state = mocks.Audio.addListener.mock.calls.find(
      ([name]) => name === "onPlaybackStateChanged",
    )?.[1];
    const progress = mocks.Audio.addListener.mock.calls.find(
      ([name]) => name === "onPlaybackProgress",
    )?.[1];
    state!({ playing: false, loading: true, queueId: old });
    progress!({ positionMs: 170000, queueId: old });
    expect(p.getSnapshot().loading).toBe(false);
    expect(p.getSnapshot().position).toBe(0);
  });
  it("coalesces seek drags while showing the last position immediately", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a]);
    const one = p.seek(20);
    const two = p.seek(60);
    const three = p.seek(90);
    expect(p.getSnapshot().position).toBe(90);
    expect(mocks.Audio.seekTo).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(80);
    await Promise.all([one, two, three]);
    expect(mocks.Audio.seekTo).toHaveBeenCalledTimes(1);
    expect(mocks.Audio.seekTo).toHaveBeenCalledWith({ positionMs: 90000 });
  });
  it("keeps a manual selection when the initial native snapshot returns late", async () => {
    const p = new AudioOrchestrator();
    let restore!: (snapshot: any) => void;
    mocks.Audio.getState.mockImplementationOnce(() => new Promise(resolve => { restore = resolve; }));
    const start = p.init();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.Audio.getState).toHaveBeenCalledOnce();
    await p.playList([b]);
    const selected = p.current?.queueId;
    restore({ playing: true, positionMs: 42000, track: a, queue: [a] });
    await start;
    expect(p.current?.queueId).toBe(selected);
    expect(p.getSnapshot().position).toBe(0);
  });

  it("keeps a new selection while resuming with the outgoing native track still playing", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, b]);
    const outgoing = p.current;
    let ready!: (value: any) => void;
    mocks.Audio.extractAndPlay.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
    const next = p.next();
    const selected = p.current?.queueId;
    mocks.Audio.getState.mockResolvedValueOnce({ playing: true, positionMs: 42000, track: outgoing } as any);
    await p.refreshNativeState();
    expect(p.current?.queueId).toBe(selected);
    expect(p.getSnapshot()).toMatchObject({ position: 0, loading: true });
    ready({ duration: 200, description: "", playing: true, loading: false });
    await next;
    expect(p.current?.id).toBe(b.id);
    expect(p.getSnapshot().playing).toBe(true);
  });

  it("reconciles a notification skip on foreground without restarting its audio", async () => {
    const p = new AudioOrchestrator();
    await p.playList([a, b]);
    await p.pause();
    const entry = p.getSnapshot().queue[1];
    mocks.Audio.getState.mockResolvedValueOnce({
      playing: true,
      positionMs: 42000,
      track: entry,
      loading: false,
    } as any);
    await p.refreshNativeState();
    expect(p.current?.queueId).toBe(entry.queueId);
    expect(p.getSnapshot().position).toBe(42);
    expect(p.getSnapshot().playing).toBe(true);
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledTimes(1);
  });
  it("bounds buffering after a native automatic advance as well as direct playback", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a, b]);
    const changed = mocks.Audio.addListener.mock.calls.find(
      ([name]) => name === "onNativeTrackChanged",
    )?.[1];
    changed!({
      id: b.id,
      queueId: p.getSnapshot().queue[1].queueId,
      playing: false,
      loading: true,
    });
    await vi.advanceTimersByTimeAsync(30001);
    expect(p.getSnapshot().loading).toBe(false);
    expect(p.getSnapshot().errorCode).toBe("PLAYBACK_TIMEOUT");
  });
 it("plays a selected queue instance and discards everything before it", async () => {
   const p=new AudioOrchestrator();await p.playList([a,b,a,b]);
   const entries=p.getSnapshot().queue;await p.playQueueEntry(entries[2].queueId!);
   expect(p.getSnapshot().queue.map(t=>t.queueId)).toEqual(entries.slice(2).map(t=>t.queueId));
   expect(p.getSnapshot().index).toBe(0);expect(p.current?.id).toBe(a.id);
 });

});

describe("time sliders follow the real song (2.15)", () => {
  const send = (name: string, event: object) =>
    mocks.Audio.addListener.mock.calls.find(([id]) => id === name)?.[1](event);

  it("uses the engine's real length and forgets it when the song changes", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a, b]);
    send("onPlaybackProgress", { queueId: p.current?.queueId, positionMs: 30000, durationMs: 241000 });
    expect(p.getSnapshot()).toMatchObject({ position: 30, duration: 241 });
    await p.next();
    expect(p.getSnapshot().duration).not.toBe(241);
  });

  it("a tick sent before the seek landed does not pull the thumb back", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a]);
    void p.seek(120);
    send("onPlaybackProgress", { queueId: p.current?.queueId, positionMs: 10000, durationMs: 200000 });
    expect(p.getSnapshot().position).toBe(120);
    send("onPlaybackProgress", { queueId: p.current?.queueId, positionMs: 120400, durationMs: 200000 });
    expect(p.getSnapshot().position).toBeCloseTo(120.4);
  });

  it("paused in the app and resumed from the notification: progress moves again", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a]);
    await p.pause();
    vi.advanceTimersByTime(2000);
    send("onPlaybackStateChanged", { queueId: p.current?.queueId, playing: true, loading: false });
    send("onPlaybackProgress", { queueId: p.current?.queueId, positionMs: 45000, durationMs: 200000 });
    expect(p.getSnapshot()).toMatchObject({ playing: true, position: 45 });
  });

  it("a late «playing» event right after an in-app pause is still ignored", async () => {
    const p = new AudioOrchestrator();
    await p.init();
    await p.playList([a]);
    await p.pause();
    send("onPlaybackStateChanged", { queueId: p.current?.queueId, playing: true, loading: false });
    expect(p.getSnapshot().playing).toBe(false);
  });
});

describe("without signal the music goes on with what this phone keeps", () => {
  const send = (name: string, event: object) =>
    mocks.Audio.addListener.mock.calls.find(([id]) => id === name)?.[1](event);
  const c: QueueItem = { ...a, id: "yt:c", videoId: "ccccccccccc", title: "C" };
  /** A song of the reserve, as the phone sends it. */
  const reserved = (n: number, extra: Partial<QueueItem> = {}): QueueItem =>
    ({ ...a, id: "yt:k" + n, videoId: ("k" + n).padEnd(11, "k"), title: "Guardada " + n, reserve: true, platformSet: true, queueId: "kept-" + n, ...extra });
  const noNetwork = () => Object.assign(new Error("Sin conexión"), { code: "AUDIO_NETWORK" });
  const titles = (p: AudioOrchestrator) => p.getSnapshot().queue.map((t) => t.title);
  const opened = () => (mocks.Audio.extractAndPlay.mock.calls as unknown as [QueueItem][]).map(([t]) => t.title);
  const said = vi.fn();
  async function started(list: QueueItem[] = [a, b]) {
    const p = new AudioOrchestrator();
    p.continueAutomatically = false;
    await p.init();
    await p.playList(list);
    return p;
  }
  const at = (p: AudioOrchestrator, seconds: number) =>
    send("onPlaybackProgress", { queueId: p.current?.queueId, positionMs: seconds * 1000, durationMs: 200000 });
  const cover = (p: AudioOrchestrator, add: QueueItem[], extra: object = {}) =>
    send("onQueueCovered", { afterQueueId: p.current?.queueId, afterId: p.current?.id, add, remove: [], start: false, ...extra });
  const moveOn = (track: QueueItem) => send("onNativeTrackChanged", { id: track.id, queueId: track.queueId, playing: true, loading: false });

  beforeEach(() => {
    mocks.Audio.extractAndPlay.mockReset().mockResolvedValue({ duration: 200, description: "" });
    mocks.Audio.pickKept.mockReset().mockResolvedValue({});
    mocks.Audio.networkReaches.mockReset().mockResolvedValue({ reaches: true });
    said.mockReset();
    onPlayerNotice(said);
  });
  afterEach(() => { setRemote(undefined); onPlayerNotice(() => {}); vi.unstubAllGlobals(); });

  describe("the phone changes its queue by itself", () => {
    it("the kept song goes right after the one that plays, which is not touched", async () => {
      const p = await started();
      at(p, 90);
      cover(p, [reserved(1)]);
      expect(titles(p)).toEqual(["A", "Guardada 1", "B"]);
      expect(p.getSnapshot()).toMatchObject({ index: 0, playing: true, loading: false, position: 90, error: "" });
      expect(opened()).toEqual(["A"]);
      await vi.advanceTimersByTimeAsync(150);
      const sent = (mocks.Audio.setQueue.mock.calls as unknown as [{ tracks: QueueItem[]; currentQueueId: string }][]).at(-1)![0];
      expect(sent.tracks.map((t) => t.queueId)).toEqual(["kept-1", p.getSnapshot().queue[2].queueId]);
      expect(sent.currentQueueId).toBe(p.current?.queueId);
    });
    it("a song the lost signal cut short is not a skip", async () => {
      const p = await started();
      at(p, 12);
      cover(p, [reserved(1), { ...a, queueId: "again-1" }], { start: true });
      expect(titles(p)).toEqual(["A", "Guardada 1", "A", "B"]);
      moveOn(reserved(1));
      expect(p.current?.queueId).toBe("kept-1");
      expect(mocks.record.mock.calls).toEqual([[expect.objectContaining({ id: a.id }), 12, false]]);
    });
    it("any other change before thirty seconds still is", async () => {
      const p = await started();
      at(p, 12);
      moveOn(p.getSnapshot().queue[1]);
      expect(mocks.record.mock.calls).toEqual([[expect.objectContaining({ id: a.id }), 12, true]]);
    });
    it("nor is it a skip when its copy arrives after the kept song, or when the listener moves on from the silence", async () => {
      const p = await started();
      at(p, 12);
      cover(p, [reserved(1)]);
      send("onQueueCovered", { afterQueueId: "kept-1", afterId: "yt:k1", add: [{ ...a, queueId: "again-1" }], remove: [], start: false });
      expect(titles(p)).toEqual(["A", "Guardada 1", "A", "B"]);
      await p.next();
      expect(mocks.record.mock.calls).toEqual([[expect.objectContaining({ id: a.id }), 12, false]]);
    });
    it("once the signal is back, leaving that song counts as always", async () => {
      const p = await started();
      at(p, 12);
      cover(p, [reserved(1)], { start: true });
      cover(p, [], { remove: ["kept-1"] });
      expect(titles(p)).toEqual(["A", "B"]);
      await p.next();
      expect(mocks.record.mock.calls).toEqual([[expect.objectContaining({ id: a.id }), 12, true]]);
    });
    it("a song that already waited and is on the phone only changes its place", async () => {
      const p = await started([a, b, c]);
      const waiting = p.getSnapshot().queue[2];
      cover(p, [{ ...waiting, title: "copia del teléfono" }], { remove: [waiting.queueId] });
      expect(titles(p)).toEqual(["A", "C", "B"]);
      expect(p.getSnapshot().queue[1]).toBe(waiting);
    });
    it("finds the place by entry, then by song, and else right after the current one", async () => {
      const p = await started([a, b, c]);
      const [, second] = p.getSnapshot().queue;
      cover(p, [{ ...a, title: "tras B", queueId: "again-1" }], { afterQueueId: second.queueId, afterId: second.id });
      expect(titles(p)).toEqual(["A", "B", "tras B", "C"]);
      cover(p, [{ ...a, title: "tras C", queueId: "again-2" }], { afterQueueId: "", afterId: c.id });
      expect(titles(p)).toEqual(["A", "B", "tras B", "C", "tras C"]);
      cover(p, [reserved(1)], { afterQueueId: "nadie", afterId: "nada" });
      expect(titles(p)).toEqual(["A", "Guardada 1", "B", "tras B", "C", "tras C"]);
    });
    it("the same event twice does not repeat a song, and a new kept one takes the place of the pending one", async () => {
      const p = await started();
      cover(p, [reserved(1)]);
      const before = p.getSnapshot().queue;
      cover(p, [reserved(1)]);
      expect(p.getSnapshot().queue).toBe(before);
      cover(p, [reserved(2)]);
      expect(titles(p)).toEqual(["A", "Guardada 2", "B"]);
    });
    it("with the signal back it takes out only what had not played", async () => {
      const p = await started();
      cover(p, [reserved(1)]);
      moveOn(reserved(1));
      cover(p, [reserved(2)]);
      cover(p, [], { remove: ["kept-1", "kept-2"] });
      expect(titles(p)).toEqual(["A", "Guardada 1", "B"]);
      expect(p.getSnapshot()).toMatchObject({ index: 1, playing: true });
      expect(opened()).toEqual(["A"]);
    });
    it("nothing is put after a song the screen already left", async () => {
      const p = await started([a, b, c]);
      const left = p.current!;
      await p.next();
      cover(p, [reserved(1)], { afterQueueId: left.queueId, afterId: left.id, start: true });
      expect(titles(p)).toEqual(["A", "B", "C"]);
      expect(p.current?.title).toBe("B");
    });
  });

  describe("a song chosen without signal", () => {
    it("a kept one plays in its place and the chosen one waits next, said once", async () => {
      vi.stubGlobal("navigator", { onLine: false });
      mocks.Audio.extractAndPlay.mockRejectedValueOnce(noNetwork());
      mocks.Audio.pickKept.mockResolvedValueOnce({ track: { ...reserved(1), queueId: undefined, reserve: undefined, tags: undefined } });
      const p = await started();
      expect(titles(p)).toEqual(["Guardada 1", "A", "B"]);
      expect(p.getSnapshot()).toMatchObject({ index: 0, playing: true, loading: false, error: "", errorCode: "" });
      expect(p.current).toMatchObject({ reserve: true, platformSet: true, tags: [], source: "youtube" });
      expect(p.current?.queueId).toMatch(/^kept-/);
      expect(said.mock.calls).toEqual([["Sin señal: suena tu música guardada. “A” queda como siguiente."]]);
      const [asked] = mocks.Audio.pickKept.mock.calls[0];
      expect(asked.waiting.map((t: QueueItem) => t.title)).toEqual(["B"]);
      expect(asked.recent.slice(-2)).toEqual([a.id, a.videoId]);
      // Another choice during the same outage: the music goes on and nothing is said again.
      mocks.Audio.extractAndPlay.mockRejectedValueOnce(noNetwork());
      mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(2) });
      await p.playList([c]);
      expect(titles(p)).toEqual(["Guardada 2", "C"]);
      expect(said).toHaveBeenCalledTimes(1);
      expect(mocks.Audio.pickKept.mock.calls[1][0].recent).toEqual(expect.arrayContaining(["yt:k1", a.id, c.id]));
      // The signal came back and went away again: that is another story.
      cover(p, [], { remove: [] });
      mocks.Audio.extractAndPlay.mockRejectedValueOnce(noNetwork());
      mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(3) });
      await p.playList([b]);
      expect(said).toHaveBeenLastCalledWith("Sin señal: suena tu música guardada. “B” queda como siguiente.");
    });
    it("one that already waited comes forward, still as the listener's own song", async () => {
      mocks.Audio.extractAndPlay.mockRejectedValueOnce(noNetwork());
      mocks.Audio.pickKept.mockImplementationOnce(async ({ waiting }) => ({ track: waiting[1], moved: true }));
      const p = await started([a, b, c]);
      expect(titles(p)).toEqual(["C", "A", "B"]);
      expect(p.current?.reserve).toBeUndefined();
      expect(p.getSnapshot()).toMatchObject({ index: 0, playing: true });
    });
    it("with nothing kept it says so and tries again by itself, without asking the phone again", async () => {
      mocks.Audio.extractAndPlay.mockRejectedValue(noNetwork());
      const p = await started();
      expect(p.getSnapshot()).toMatchObject({ playing: false, loading: false, error: "Sin conexión", errorCode: "AUDIO_NETWORK" });
      expect(titles(p)).toEqual(["A", "B"]);
      expect(said).not.toHaveBeenCalled();
      mocks.Audio.pickKept.mockResolvedValue({ track: reserved(1) });
      await vi.advanceTimersByTimeAsync(15_100);
      expect(opened()).toEqual(["A", "A"]);
      expect(mocks.Audio.pickKept).toHaveBeenCalledTimes(1);
      expect(p.getSnapshot()).toMatchObject({ playing: false, errorCode: "AUDIO_NETWORK" });
      // The signal is back: the chosen song plays.
      mocks.Audio.extractAndPlay.mockResolvedValue({ duration: 200, description: "" });
      await vi.advanceTimersByTimeAsync(15_100);
      expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
      expect(p.current?.title).toBe("A");
    });
    it("two kept songs that fail are enough: the chosen one is back with its reason", async () => {
      mocks.Audio.extractAndPlay.mockRejectedValue(noNetwork());
      let n = 0;
      mocks.Audio.pickKept.mockImplementation(async () => ({ track: reserved(++n) }));
      const p = await started();
      expect(opened()).toEqual(["A", "Guardada 1", "Guardada 2"]);
      expect(mocks.Audio.pickKept).toHaveBeenCalledTimes(2);
      expect(mocks.Audio.pickKept.mock.calls[1][0].recent.slice(-2)).toEqual(["yt:k1", "k1kkkkkkkkk"]);
      expect(titles(p)).toEqual(["A", "B"]);
      expect(p.getSnapshot()).toMatchObject({ index: 0, playing: false, loading: false, errorCode: "AUDIO_NETWORK" });
      expect(said).not.toHaveBeenCalled();
    });
    it("a phone that insists on the one that failed is not asked twice for it, and it goes back to its place", async () => {
      mocks.Audio.extractAndPlay.mockRejectedValue(noNetwork());
      const own = { ...c, queueId: "own-c" };
      const p = new AudioOrchestrator();
      p.continueAutomatically = false;
      await p.init();
      p.update({ queue: [{ ...a, queueId: "own-a" }, { ...b, queueId: "own-b" }, own], index: 0 });
      mocks.Audio.pickKept.mockResolvedValue({ track: own, moved: true });
      await p.playCurrent();
      expect(opened()).toEqual(["A", "C"]);
      expect(mocks.Audio.pickKept.mock.calls[1][0].waiting.map((t: QueueItem) => t.title)).toEqual(["B"]);
      expect(titles(p)).toEqual(["A", "B", "C"]);
      expect(p.getSnapshot().errorCode).toBe("AUDIO_NETWORK");
    });
    it.each(["pausa", "otra canción"])("the answer comes too late after: %s", async (what) => {
      let answer!: (value: any) => void;
      mocks.Audio.extractAndPlay.mockRejectedValueOnce(noNetwork());
      mocks.Audio.pickKept.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      const p = new AudioOrchestrator();
      p.continueAutomatically = false;
      await p.init();
      const choosing = p.playList([a, b]);
      await vi.advanceTimersByTimeAsync(0);
      expect(p.getSnapshot()).toMatchObject({ loading: true, error: "" });
      if (what === "pausa") await p.pause(); else await p.playList([c]);
      answer({ track: reserved(1) });
      await choosing;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(titles(p)).toEqual(what === "pausa" ? ["A", "B"] : ["C"]);
      expect(p.getSnapshot()).toMatchObject({ playing: what !== "pausa", loading: false, error: "" });
      expect(said).not.toHaveBeenCalled();
    });
    it("a song that sounded and never got its signal back gives its place too", async () => {
      const p = await started();
      const chosen = p.current!.queueId;
      at(p, 80);
      send("onPlaybackStateChanged", { queueId: chosen, playing: false, loading: true, waiting: true });
      mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(1) });
      send("onTrackError", { trackId: a.id, queueId: chosen, code: "AUDIO_NETWORK", message: "Sin conexión", positionMs: 80000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(titles(p)).toEqual(["Guardada 1", "A", "B"]);
      expect(p.getSnapshot().queue[1].queueId).toBe(chosen);
      expect(p.getSnapshot()).toMatchObject({ playing: true, position: 0, error: "" });
    });
    it("without a kept song it keeps the second where it stopped", async () => {
      const p = await started();
      send("onTrackError", { trackId: a.id, queueId: p.current!.queueId, code: "AUDIO_NETWORK", message: "Sin conexión", positionMs: 80000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(p.getSnapshot()).toMatchObject({ playing: false, loading: false, position: 80, error: "Sin conexión", errorCode: "AUDIO_NETWORK" });
    });
    it("a paused song does not turn into other music", async () => {
      const p = await started();
      const { queueId } = p.current!;
      send("onPlaybackStateChanged", { queueId, playing: false, loading: false });
      mocks.Audio.pickKept.mockResolvedValue({ track: reserved(1) });
      send("onTrackError", { trackId: a.id, queueId, code: "AUDIO_NETWORK", message: "Sin conexión" });
      await vi.advanceTimersByTimeAsync(0);
      expect(p.getSnapshot()).toMatchObject({ playing: false, errorCode: "AUDIO_NETWORK" });
      // Tried again by itself: it waits for its signal and gives up, still without starting anything else.
      mocks.Audio.extractAndPlay.mockResolvedValueOnce({ duration: 200, description: "", playing: false, loading: true } as any);
      await vi.advanceTimersByTimeAsync(15_100);
      expect(p.getSnapshot()).toMatchObject({ loading: true, error: "" });
      send("onTrackError", { trackId: a.id, queueId, code: "AUDIO_NETWORK", message: "Sin conexión" });
      await vi.advanceTimersByTimeAsync(0);
      expect(p.getSnapshot()).toMatchObject({ playing: false, errorCode: "AUDIO_NETWORK" });
      expect(mocks.Audio.pickKept).not.toHaveBeenCalled();
    });
    it("a kept song that breaks after a while is changed for another, and the chosen one is still next", async () => {
      mocks.Audio.extractAndPlay.mockRejectedValueOnce(noNetwork());
      mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(1) }).mockResolvedValueOnce({ track: reserved(2) });
      const p = await started();
      at(p, 40);
      send("onTrackError", { trackId: "yt:k1", queueId: p.current!.queueId, code: "AUDIO_NOT_FOUND" });
      await vi.advanceTimersByTimeAsync(0);
      expect(titles(p)).toEqual(["Guardada 2", "A", "B"]);
      expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
    });
    describe("the phone says there is a network", () => {
      /** The first song asked for never answers. */
      async function hanging(list: QueueItem[] = [a, b]) {
        mocks.Audio.extractAndPlay.mockImplementationOnce(() => new Promise(() => {}));
        const p = new AudioOrchestrator();
        p.continueAutomatically = false;
        await p.init();
        void p.playList(list);
        await vi.advanceTimersByTimeAsync(5_900);
        expect(mocks.Audio.networkReaches).not.toHaveBeenCalled();
        return p;
      }
      it("and it brings nothing: a kept song plays without waiting the thirty seconds", async () => {
        mocks.Audio.networkReaches.mockResolvedValue({ reaches: false });
        mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(1) });
        const p = await hanging();
        await vi.advanceTimersByTimeAsync(200);
        expect(titles(p)).toEqual(["Guardada 1", "A", "B"]);
        expect(p.getSnapshot()).toMatchObject({ playing: true, loading: false, error: "" });
        expect(said.mock.calls).toEqual([["La conexión no responde: suena tu música guardada. “A” queda como siguiente."]]);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(opened()).toEqual(["A", "Guardada 1"]);
        expect(mocks.Audio.networkReaches).toHaveBeenCalledTimes(1);
      });
      it.each([["its player does not answer", 6_100], ["its YouTube copy cannot be searched", 0]])("a Spotify song too, when %s", async (what, after) => {
        if (after) vi.stubGlobal("localStorage", { getItem: (k: string) => (/via/i.test(k) ? "spotify" : null), setItem() {}, removeItem() {} });
        mocks.Audio.networkReaches.mockResolvedValue({ reaches: false });
        mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(1) });
        mocks.Auth.playSpotify.mockImplementationOnce(() => new Promise(() => {}));
        const p = new AudioOrchestrator();
        p.continueAutomatically = false;
        await p.init();
        void p.playList([{ ...a, id: "sp:1", videoId: undefined, source: "spotify", spotifyUri: "spotify:track:1", title: "Spotify" }, b]);
        await vi.advanceTimersByTimeAsync(after);
        expect(mocks.Auth.playSpotify).toHaveBeenCalledTimes(after ? 1 : 0);
        expect(titles(p), what).toEqual(["Guardada 1", "Spotify", "B"]);
        expect(opened()).toEqual(["Guardada 1"]);
        expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
      });
      it("and it is only slow: the chosen song goes on loading", async () => {
        const p = await hanging();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mocks.Audio.networkReaches).toHaveBeenCalledTimes(1);
        expect(mocks.Audio.pickKept).not.toHaveBeenCalled();
        expect(titles(p)).toEqual(["A", "B"]);
        expect(p.getSnapshot()).toMatchObject({ loading: true, error: "" });
      });
      it("with nothing kept it says so and starts by itself later", async () => {
        mocks.Audio.networkReaches.mockResolvedValue({ reaches: false });
        const p = await hanging([a]);
        await vi.advanceTimersByTimeAsync(200);
        expect(p.getSnapshot()).toMatchObject({ playing: false, loading: false, errorCode: "AUDIO_NETWORK" });
        await vi.advanceTimersByTimeAsync(15_100);
        expect(opened()).toEqual(["A", "A"]);
        expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
      });
      it.each(["it started", "another was chosen", "it was paused", "the phone waits by itself"])("nothing changes when, while asking, %s", async (what) => {
        let answer!: (value: { reaches: boolean }) => void;
        mocks.Audio.networkReaches.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
        mocks.Audio.pickKept.mockResolvedValue({ track: reserved(1) });
        const p = await hanging();
        await vi.advanceTimersByTimeAsync(200);
        const { queueId } = p.current!;
        if (what === "it started") send("onPlaybackStateChanged", { queueId, playing: true, loading: false });
        else if (what === "another was chosen") await p.playList([c]);
        else if (what === "it was paused") await p.pause();
        else send("onPlaybackStateChanged", { queueId, playing: false, loading: true, waiting: true });
        answer({ reaches: false });
        await vi.advanceTimersByTimeAsync(100);
        expect(mocks.Audio.pickKept).not.toHaveBeenCalled();
        expect(titles(p)).toEqual(what === "another was chosen" ? ["C"] : ["A", "B"]);
        expect(p.getSnapshot().error).toBe("");
      });
    });
    it("a Spotify song that failed says nothing over the one chosen while the network was being asked", async () => {
      let answer!: (value: { reaches: boolean }) => void;
      mocks.Audio.networkReaches.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      const p = new AudioOrchestrator();
      p.continueAutomatically = false;
      await p.init();
      void p.playList([{ ...a, id: "sp:1", videoId: undefined, source: "spotify", spotifyUri: "spotify:track:1", title: "Spotify" }]);
      await vi.advanceTimersByTimeAsync(10);
      expect(mocks.Audio.networkReaches).toHaveBeenCalledTimes(1);
      await p.playList([c]);
      answer({ reaches: false });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(opened()).toEqual(["C"]);
      expect(p.getSnapshot()).toMatchObject({ playing: true, error: "", errorCode: "" });
    });
    it("a song that never answers without signal gives its place after six seconds", async () => {
      vi.stubGlobal("navigator", { onLine: false });
      mocks.Audio.extractAndPlay.mockImplementationOnce(() => new Promise(() => {}));
      mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(1) });
      const p = new AudioOrchestrator();
      p.continueAutomatically = false;
      await p.init();
      void p.playList([a]);
      await vi.advanceTimersByTimeAsync(6_100);
      expect(titles(p)).toEqual(["Guardada 1", "A"]);
      expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
      expect(mocks.Audio.networkReaches).not.toHaveBeenCalled();
    });
    it("nor does it hang when the phone does not answer either", async () => {
      vi.stubGlobal("navigator", { onLine: false });
      mocks.Audio.extractAndPlay.mockImplementation(() => new Promise(() => {}));
      mocks.Audio.pickKept.mockImplementation(() => new Promise(() => {}));
      const p = new AudioOrchestrator();
      p.continueAutomatically = false;
      await p.init();
      void p.playList([a, b]);
      await vi.advanceTimersByTimeAsync(60_200);
      expect(p.getSnapshot()).toMatchObject({ playing: false, loading: false, errorCode: "PLAYBACK_TIMEOUT" });
      expect(mocks.Audio.pickKept).toHaveBeenCalledTimes(1);
    });
    it("the end of the queue goes on with a kept song", async () => {
      vi.stubGlobal("navigator", { onLine: false });
      mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(1) });
      const p = await started([a]);
      await p.next(false);
      expect(titles(p)).toEqual(["A", "Guardada 1"]);
      expect(p.getSnapshot()).toMatchObject({ index: 1, playing: true });
    });
    it("a guest of somebody's JAM keeps to the JAM", async () => {
      setRemote({ view: () => ({ queue: [], index: 0 }) } as any);
      mocks.Audio.extractAndPlay.mockRejectedValueOnce(noNetwork());
      mocks.Audio.pickKept.mockResolvedValue({ track: reserved(1) });
      const p = await started();
      expect(titles(p)).toEqual(["A", "B"]);
      expect(p.getSnapshot().errorCode).toBe("AUDIO_NETWORK");
      expect(mocks.Audio.pickKept).not.toHaveBeenCalled();
    });
  });

  describe("what a kept song is in the queue", () => {
    const path = "/storage/emulated/0/Android/data/app/files/Guardada 1-k1kkkkkkkkk.m4a";
    it("keeps its platform and its download, and is nobody's choice nor a suggestion", async () => {
      const p = await started([a, { ...b, smart: true, continuation: true }]);
      cover(p, [reserved(1, { offlinePath: path })]);
      expect(p.autoUpcoming()).toBe(true);
      p.setDownloads(new Map([["yt:k1", path], ["yt:otra", "/x/Otra-abcdefghijk.m4a"]]));
      expect(p.getSnapshot().queue[1]).toMatchObject({ source: "youtube", offlinePath: path, reserve: true, platformSet: true });
      expect(p.getSnapshot().queue[1]).not.toHaveProperty("userQueued");
      expect(p.getSnapshot().queue[1]).not.toHaveProperty("smart");
    });
    it("leaving it early is not a skip", async () => {
      const p = await started();
      cover(p, [reserved(1)]);
      moveOn(reserved(1));
      at(p, 8);
      await p.next();
      expect(mocks.record.mock.calls.at(-1)).toEqual([expect.objectContaining({ id: "yt:k1" }), 8, false]);
    });
    it("what somebody asks for goes before it, and after the song that waits for the signal", async () => {
      const p = await started();
      cover(p, [reserved(1)]);
      p.enqueue(c);
      expect(titles(p)).toEqual(["A", "C", "Guardada 1", "B"]);
      mocks.Audio.extractAndPlay.mockRejectedValueOnce(noNetwork());
      mocks.Audio.pickKept.mockResolvedValueOnce({ track: reserved(2) });
      await p.playList([a, b]);
      p.enqueue(c);
      expect(titles(p)).toEqual(["Guardada 2", "A", "C", "B"]);
    });
    it("shuffling leaves it next, and tapping it makes it the listener's choice", async () => {
      const p = await started([a, b, c, { ...b, id: "yt:d", title: "D" }]);
      cover(p, [reserved(1)]);
      p.reshuffle(() => 0);
      expect(titles(p).slice(0, 2)).toEqual(["A", "Guardada 1"]);
      await p.playQueueEntry("kept-1");
      expect(p.current).toMatchObject({ title: "Guardada 1", reserve: undefined });
      await p.playList([reserved(1)]);
      expect(p.current?.reserve).toBeUndefined();
    });
    it("reopening the app does not bring back the ones that were waiting", async () => {
      const queue = [{ ...a, queueId: "1" }, reserved(1), { ...b, queueId: "2" }];
      vi.stubGlobal("localStorage", { getItem: (key: string) => key === "murmur.session" ? JSON.stringify({ queue, index: 0, position: 20 }) : null, setItem: () => {} });
      const p = new AudioOrchestrator();
      p.continueAutomatically = false;
      await p.init();
      expect(titles(p)).toEqual(["A", "B"]);
      expect(p.getSnapshot()).toMatchObject({ index: 0, position: 20, playing: false });
    });
  });

  describe("coming back to the app after the phone went on by itself", () => {
    /** What the service says when its own queue has a kept song the screen never heard about. */
    const native = (p: AudioOrchestrator, extra: object = {}) => {
      const queue = [{ ...p.current! }, reserved(1), ...p.getSnapshot().queue.slice(1)];
      return { playing: true, loading: false, positionMs: 42000, durationMs: 180000, track: queue[1], queue, ...extra };
    };
    it("the player shows the song that sounds, with the phone's queue", async () => {
      const p = await started();
      const state = native(p);
      mocks.Audio.getState.mockResolvedValueOnce(state as any);
      await p.refreshNativeState();
      expect(p.getSnapshot()).toMatchObject({ queue: state.queue, index: 1, position: 42, duration: 180, playing: true, loading: false, error: "" });
      expect(opened()).toEqual(["A"]);
      // It is the loaded song: play goes on where it was instead of opening it again.
      await p.pause();
      await p.toggle();
      expect(mocks.Audio.resume).toHaveBeenCalledTimes(1);
      expect(opened()).toEqual(["A"]);
    });
    it("also when the screen was left waiting for the signal", async () => {
      const p = await started();
      send("onPlaybackStateChanged", { queueId: p.current!.queueId, playing: false, loading: true, waiting: true });
      mocks.Audio.getState.mockResolvedValueOnce(native(p) as any);
      await p.refreshNativeState();
      expect(p.current?.title).toBe("Guardada 1");
      expect(p.getSnapshot()).toMatchObject({ playing: true, loading: false });
    });
    it("a song that is being opened right now is not replaced", async () => {
      const p = await started();
      const state = native(p);
      mocks.Audio.extractAndPlay.mockImplementationOnce(() => new Promise(() => {}));
      void p.next();
      mocks.Audio.getState.mockResolvedValueOnce(state as any);
      await p.refreshNativeState();
      expect(p.current?.title).toBe("B");
      expect(p.getSnapshot()).toMatchObject({ loading: true, position: 0 });
    });
    it.each([
      ["the service is stopped", { playing: false }],
      ["its queue does not have the song", { queue: [] }],
      ["it does not say its queue", { queue: undefined }],
    ])("nothing changes when %s", async (_why, extra) => {
      const p = await started();
      const before = p.getSnapshot();
      mocks.Audio.getState.mockResolvedValueOnce(native(p, extra) as any);
      await p.refreshNativeState();
      expect(p.getSnapshot()).toBe(before);
    });
    it("in somebody else's JAM this phone's queue stays as it was", async () => {
      const p = await started();
      const before = p.getSnapshot();
      setRemote({ view: () => ({ queue: [], index: 0 }) } as any);
      mocks.Audio.getState.mockResolvedValueOnce(native(p) as any);
      await p.refreshNativeState();
      expect(p.getSnapshot()).toBe(before);
    });
  });
});
