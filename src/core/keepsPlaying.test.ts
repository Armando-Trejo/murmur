import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The music must not stop by itself while there is something else to play. */
const m = vi.hoisted(() => {
  const heard: Record<string, (event: any) => void> = {};
  return {
    heard,
    Audio: {
      addListener: vi.fn(async (name: string, fn: (e: any) => void) => { heard[name] = fn; return { remove: async () => {} }; }),
      getState: vi.fn(async () => ({ playing: false, positionMs: 0 })), setAutoMixMode: vi.fn(async () => {}),
      extractAndPlay: vi.fn(async (_t: any): Promise<any> => ({ duration: 200, description: "" })), setQueue: vi.fn(async () => {}),
      pause: vi.fn(async () => {}), resume: vi.fn(async () => {}), preloadNextStream: vi.fn(async () => {}), prefetchAudio: vi.fn(async () => {}),
      searchYouTube: vi.fn(async (_q: any): Promise<any> => ({ tracks: [] })), pickKept: vi.fn(async (_o: any): Promise<any> => ({})),
    },
    Auth: { playSpotify: vi.fn(async (_o: any): Promise<any> => {}), spotifyRequest: vi.fn(async () => ({ data: {} })), youtubeSongs: vi.fn(async (_q: any): Promise<any> => ({ songs: [] })) },
    other: vi.fn(async (_t: any, _s: any, _l: any): Promise<any> => undefined),
  };
});
vi.mock("../native", () => ({ isNative: true, Audio: m.Audio, Auth: m.Auth }));
vi.mock("./DiscoveryEngine", () => ({ recordListening: vi.fn(async () => {}) }));
vi.mock("./db", () => ({ db: { settings: { get: async () => undefined, put: async () => {} } } }));
vi.mock("./otherSource", async (original) => ({ ...(await original<typeof import("./otherSource")>()), otherSource: m.other }));
import { AudioOrchestrator } from "./AudioOrchestrator";
import type { QueueItem } from "./types";

const song = (id: string, extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: "yt:" + id, videoId: id.padEnd(11, "x"), source: "youtube", title: id, artist: "Banda " + id, duration: 200, tags: [], ...extra });
const spotify = (id: string) => song(id, { id: "spotify:track:" + id, videoId: undefined, spotifyUri: "spotify:track:" + id, source: "spotify" });
const failure = (code: string) => Object.assign(new Error("falló"), { code });
async function playing(list: QueueItem[]) {
  const p = new AudioOrchestrator();
  p.continueAutomatically = false;
  await p.init();
  void p.playList(list);
  await vi.advanceTimersByTimeAsync(10);
  return p;
}
const tick = (ms = 10) => vi.advanceTimersByTimeAsync(ms);
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  m.Audio.extractAndPlay.mockReset().mockResolvedValue({ duration: 200, description: "" });
  m.other.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllTimers(); vi.useRealTimers(); });

describe("the music goes on by itself", () => {
  it.each(["AUDIO_PLAYBACK_FAILED", "AUDIO_UNAVAILABLE"])("a song that breaks while playing (%s) gives way to the next", async (code) => {
    const p = await playing([song("a"), song("b")]);
    m.heard.onTrackError({ trackId: "yt:a", code });
    await tick();
    expect(p.current?.title).toBe("b");
    expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
  });
  it("a song that cannot be opened gives way to the next, whatever the reason", async () => {
    m.Audio.extractAndPlay.mockRejectedValueOnce(failure("AUDIO_PLAYBACK_FAILED"));
    const p = await playing([song("a"), song("b")]);
    expect(p.current?.title).toBe("b");
    expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
  });
  it("another version of the same song comes before skipping it", async () => {
    const p = await playing([song("a"), song("b")]);
    m.other.mockImplementation(async (t) => ({ ...song("a2"), queueId: t.queueId, title: "a" }));
    m.heard.onTrackError({ trackId: "yt:a", code: "AUDIO_UNAVAILABLE" });
    await tick();
    expect(p.current).toMatchObject({ id: "yt:a2", title: "a" });
  });
  it("a song that never starts is replaced after thirty seconds", async () => {
    m.Audio.extractAndPlay.mockImplementationOnce(() => new Promise(() => {}));
    const p = await playing([song("a"), song("b")]);
    expect(p.getSnapshot().loading).toBe(true);
    await tick(30_100);
    expect(p.current?.title).toBe("b");
    expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
  });
  it("without signal it waits on the same song and tries again by itself", async () => {
    const p = await playing([song("a"), song("b")]);
    const before = m.Audio.extractAndPlay.mock.calls.length;
    m.heard.onTrackError({ trackId: "yt:a", code: "AUDIO_NETWORK", message: "Sin conexión" });
    await tick(0); // It asks for kept music first.
    expect(p.getSnapshot()).toMatchObject({ playing: false, errorCode: "AUDIO_NETWORK" });
    await tick(15_100);
    expect(p.current?.title).toBe("a");
    expect(m.Audio.extractAndPlay.mock.calls.length).toBe(before + 1);
    expect(p.getSnapshot()).toMatchObject({ playing: true, error: "" });
  });
  it("the retry is forgotten when another song was chosen meanwhile", async () => {
    const p = await playing([song("a"), song("b")]);
    m.heard.onTrackError({ trackId: "yt:a", code: "AUDIO_NETWORK", message: "Sin conexión" });
    await p.next();
    const calls = m.Audio.extractAndPlay.mock.calls.length;
    await tick(20_000);
    expect(p.current?.title).toBe("b");
    expect(m.Audio.extractAndPlay.mock.calls.length).toBe(calls);
  });
  it("a Spotify song waits for the signal instead of being skipped, and then plays", async () => {
    m.Auth.youtubeSongs.mockRejectedValue(failure("NETWORK_ERROR"));
    m.Audio.searchYouTube.mockRejectedValue(failure("AUDIO_NETWORK"));
    const p = await playing([spotify("a"), spotify("b"), song("c")]);
    await tick(16_000);
    expect(p.getSnapshot()).toMatchObject({ index: 0, playing: false, errorCode: "AUDIO_NETWORK" });
    m.Auth.youtubeSongs.mockResolvedValue({ songs: [{ videoId: "aaaaaaaaaaa", title: "a", artist: "Banda a", duration: 200 }] });
    await tick(16_000);
    expect(p.getSnapshot()).toMatchObject({ index: 0, playing: true, error: "" });
  });
  it("a Spotify song with no version anywhere gives way to the next", async () => {
    m.Auth.youtubeSongs.mockResolvedValue({ songs: [] });
    m.Audio.searchYouTube.mockResolvedValue({ tracks: [] });
    const p = await playing([spotify("zz"), song("c")]);
    await tick(100);
    expect(p.current?.title).toBe("c");
    expect(p.getSnapshot().playing).toBe(true);
  });
  it("the end of a Spotify song goes on with the next", async () => {
    vi.stubGlobal("localStorage", { getItem: (k: string) => (/via/i.test(k) ? "spotify" : null), setItem() {}, removeItem() {} });
    const p = await playing([spotify("a"), song("b")]);
    expect(p.current?.source).toBe("spotify");
    m.heard.onTrackEnded({});
    await tick();
    expect(p.current?.title).toBe("b");
  });
  it("gives up after several broken songs in a row instead of running through the list", async () => {
    m.Audio.extractAndPlay.mockRejectedValue(failure("AUDIO_UNAVAILABLE"));
    const p = await playing("abcdefgh".split("").map((id) => song(id)));
    await tick(100);
    expect(p.getSnapshot().index).toBe(4);
    expect(p.getSnapshot().errorCode).toBe("AUDIO_UNAVAILABLE");
  });
});

describe("downloaded songs", () => {
  const file = (videoId: string) => `/files/offline_tracks/a-${videoId}.m4a`;
  const video = "tw".padEnd(11, "x");
  it("a Spotify song plays from its file, without asking for the network", async () => {
    const p = new AudioOrchestrator();
    p.continueAutomatically = false;
    await p.init();
    p.setDownloads(new Map([["spotify:track:a", file(video)]]));
    void p.playList([spotify("a"), song("b")]);
    await tick();
    expect(m.Audio.extractAndPlay).toHaveBeenLastCalledWith(expect.objectContaining({ id: "spotify:track:a", source: "youtube", videoId: video, offlinePath: file(video) }));
    expect(m.Auth.playSpotify).not.toHaveBeenCalled();
    expect(m.Auth.youtubeSongs).not.toHaveBeenCalled();
  });
  it("one downloaded while it waits in the queue will sound from the phone", async () => {
    const p = await playing([song("a"), song("b"), spotify("c")]);
    p.setDownloads(new Map([["yt:b", file("b".padEnd(11, "x"))], ["spotify:track:c", file(video)]]));
    expect(p.getSnapshot().queue[1].offlinePath).toBe(file("b".padEnd(11, "x")));
    expect(p.getSnapshot().queue[2]).toMatchObject({ source: "youtube", videoId: video, bridgedFrom: "spotify" });
    p.setDownloads(new Map());
    expect(p.getSnapshot().queue[1].offlinePath).toBeUndefined();
  });
  it("a file that is gone opens the same song online", async () => {
    const p = new AudioOrchestrator();
    p.continueAutomatically = false;
    await p.init();
    p.setDownloads(new Map([["yt:a", file("a".padEnd(11, "x"))]]));
    void p.playList([song("a"), song("b")]);
    await tick();
    expect(m.Audio.extractAndPlay.mock.calls.at(-1)![0].offlinePath).toBeTruthy();
    m.heard.onTrackError({ trackId: "yt:a", code: "AUDIO_NOT_FOUND" });
    await tick(50);
    expect(p.current?.title).toBe("a");
    const last = m.Audio.extractAndPlay.mock.calls.at(-1)![0];
    expect(last).toMatchObject({ id: "yt:a" });
    expect(last.offlinePath).toBeUndefined();
  });
});
