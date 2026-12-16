import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItem } from "./types";

type Row = { id: string; name: string; uri: string; duration_ms: number; artists: { name: string }[]; album: { images: never[] } };
const mocks = vi.hoisted(() => {
  const bad = new Map<string, string>();
  const listeners: Record<string, (event: any) => void> = {};
  return {
    bad, listeners,
    spotify: [] as unknown[],
    songs: [] as unknown[],
    videos: [] as unknown[],
    Audio: {
      addListener: async (name: string, cb: (event: any) => void) => { listeners[name] = cb; return { remove: async () => {} }; },
      getState: async () => ({ playing: false, positionMs: 0 }),
      setAutoMixMode: async () => {}, setQueue: async () => {}, pause: async () => {}, resume: async () => {}, seekTo: async () => {},
      preloadNextStream: async () => {}, prefetchAudio: async () => {},
      extractAndPlay: vi.fn(async (t: { videoId?: string }) => {
        const code = bad.get(t.videoId ?? "");
        if (code) throw Object.assign(new Error("YouTube no pudo abrir esta versión."), { code });
        return { duration: 200, description: "", playing: true, loading: false };
      }),
      searchYouTube: async () => ({ tracks: mocks.videos }),
    },
    Auth: {} as Record<string, any>,
  };
});
mocks.Auth.spotifyRequest = vi.fn(async () => ({ data: { tracks: { items: mocks.spotify } } }));
mocks.Auth.youtubeSongs = vi.fn(async () => ({ songs: mocks.songs }));
mocks.Auth.playSpotify = vi.fn(async () => ({ transport: "integrated", deviceName: "", playing: true, loading: false }));
vi.mock("../native", () => ({ isNative: true, Audio: mocks.Audio, Auth: mocks.Auth }));
vi.mock("./DiscoveryEngine", () => ({ recordListening: async () => {}, spotifyTrack: (t: any) => ({ id: "sp:" + t.id, source: "spotify", spotifyUri: t.uri, title: t.name, artist: t.artists[0].name, duration: t.duration_ms / 1000, tags: [] }) }));
vi.mock("./db", () => ({ db: { settings: { get: async () => undefined, put: async () => {} } } }));
import { AudioOrchestrator } from "./AudioOrchestrator";
import { blockUpload, forgetBlocked, isBlocked } from "./blockedUploads";
import { lookedFor } from "./otherSource";

const yt = (videoId: string, title: string, artist: string, extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: "yt:" + videoId, videoId, source: "youtube", title, artist, duration: 134, tags: [], ...extra });
const onSpotifyRow = (n: string, name: string, artist: string, seconds = 134): Row =>
  ({ id: n.repeat(22), name, uri: "spotify:track:" + n.repeat(22), duration_ms: seconds * 1000, artists: [{ name: artist }], album: { images: [] } });
const song = (videoId: string, title: string, artist: string, duration = 134) => ({ videoId, title, artist, duration });
let storage: Record<string, string>;
const started = async (queue: QueueItem[]) => {
  const p = new AudioOrchestrator();
  p.continueAutomatically = false;
  await p.init();
  await p.playList(queue);
  await vi.advanceTimersByTimeAsync(50);
  return p;
};
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.bad.clear(); mocks.spotify = []; mocks.songs = []; mocks.videos = [];
  forgetBlocked();
  storage = { "murmur.spotifyVia": "spotify" };
  vi.stubGlobal("localStorage", { getItem: (k: string) => storage[k] ?? null, setItem: (k: string, v: string) => { storage[k] = v; }, removeItem: (k: string) => { delete storage[k]; } });
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a song YouTube refuses", () => {
  it("plays from Spotify when refused on opening, keeping its place and who asked for it", async () => {
    mocks.bad.set("blocked0001", "AUDIO_BLOCKED");
    mocks.spotify = [onSpotifyRow("A", "The Bay", "Metronomy")];
    const guest = { id: "g", name: "LoLo" };
    const p = await started([yt("blocked0001", "The Bay", "Metronomy", { jamGuest: guest }), yt("fine0000001", "Otra", "Otro")]);
    expect(p.current).toMatchObject({ source: "spotify", title: "The Bay", jamGuest: guest, saved: undefined });
    expect(p.getSnapshot()).toMatchObject({ index: 0, error: "", playing: true });
    expect(isBlocked("blocked0001")).toBe(true);
  });
  it("finds who plays an upload without an artist, never another song of that name", async () => {
    mocks.bad.set("blocked0002", "AUDIO_BLOCKED");
    mocks.videos = [
      { videoId: "blocked0002", title: "Beretta (De Los Cerros La Escuela)", channelTitle: "fresh music", duration: 134 },
      { videoId: "somebody002", title: "DJ Gust4vo - Beretta", channelTitle: "DJ Gust4vo", duration: 133 },
      { videoId: "lyrics00002", title: "El De Las R's - Beretta (De Los Cerros La Escuela) (Lyrics)", channelTitle: "Letras", duration: 135 }];
    mocks.songs = [song("somebody002", "Beretta", "DJ Gust4vo", 133)];
    const p = await started([yt("blocked0002", "Beretta", "YouTube", { channelTitle: "fresh music" })]);
    expect(p.current).toMatchObject({ videoId: "lyrics00002", artist: "El De Las R's", title: "Beretta (De Los Cerros La Escuela)" });
  });
  it("goes on with the next song when nobody knows who plays a one-word title", async () => {
    mocks.bad.set("blocked0009", "AUDIO_BLOCKED");
    mocks.songs = [song("somebody009", "Beretta", "DJ Gust4vo", 134)];
    mocks.spotify = [onSpotifyRow("B", "Beretta", "Otra persona")];
    const p = await started([yt("blocked0009", "Beretta", "YouTube"), yt("fine0000009", "Sigue", "Alguien")]);
    expect(p.current?.videoId).toBe("fine0000009");
  });
  it("plays another upload when Spotify does not sound on this account", async () => {
    storage = {};
    mocks.bad.set("blocked0003", "AUDIO_UNAVAILABLE");
    mocks.songs = [song("blocked0003", "The Look", "Metronomy"), song("other000003", "The Look", "Metronomy")];
    const p = await started([yt("blocked0003", "The Look", "Metronomy")]);
    expect(p.current).toMatchObject({ source: "youtube", videoId: "other000003" });
    expect(mocks.Auth.playSpotify).not.toHaveBeenCalled();
  });
  it("does not take the same title by somebody else", async () => {
    storage = {};
    mocks.bad.set("blocked0010", "AUDIO_BLOCKED");
    mocks.songs = [song("somebody010", "The Look", "Roxette")];
    mocks.videos = [{ videoId: "official010", title: "The Look", channelTitle: "MetronomyVEVO", duration: 136 }];
    const p = await started([yt("blocked0010", "The Look", "Metronomy")]);
    expect(p.current?.videoId).toBe("official010");
  });
  it("goes on with the next song when it is nowhere, and never round in circles", async () => {
    for (const id of ["blocked0004", "other000004"]) mocks.bad.set(id, "AUDIO_BLOCKED");
    mocks.songs = [song("other000004", "Rara", "Nadie")];
    const p = await started([yt("blocked0004", "Rara", "Nadie"), yt("fine0000004", "Sigue", "Alguien")]);
    expect(p.current?.videoId).toBe("fine0000004");
    expect(p.getSnapshot().error).toBe("");
    expect(mocks.Audio.extractAndPlay).toHaveBeenCalledTimes(3);
  });
  it("does not ask YouTube again for an upload it already refused", async () => {
    blockUpload("blocked0005", "AUDIO_BLOCKED");
    mocks.spotify = [onSpotifyRow("D", "Corinne", "Metronomy")];
    const p = await started([yt("blocked0005", "Corinne", "Metronomy")]);
    expect(p.current?.source).toBe("spotify");
    expect(mocks.Audio.extractAndPlay).not.toHaveBeenCalled();
  });
  it("changes a waiting song before its turn", async () => {
    mocks.spotify = [onSpotifyRow("E", "Some Written", "Metronomy")];
    const p = await started([yt("fine0000006", "Sonando", "Alguien"), yt("blocked0006", "Some Written", "Metronomy")]);
    const { queueId } = p.getSnapshot().queue[1];
    mocks.listeners.onAudioBlocked({ videoId: "blocked0006", code: "AUDIO_BLOCKED" });
    await vi.advanceTimersByTimeAsync(50);
    expect(p.getSnapshot().queue[1]).toMatchObject({ source: "spotify", queueId });
    expect(p.current?.videoId).toBe("fine0000006");
  });
  it("uses Spotify, or says so, when YouTube limits the connection: the upload itself is fine", async () => {
    mocks.bad.set("limited0007", "AUDIO_RATE_LIMIT");
    const p = await started([yt("limited0007", "Nights", "Metronomy"), yt("fine0000007", "Otra", "Otro")]);
    expect(p.getSnapshot()).toMatchObject({ index: 0, errorCode: "AUDIO_RATE_LIMIT", loading: false });
    expect(isBlocked("limited0007")).toBe(false);
  });
  it("goes the other way too: a song Spotify cannot start plays from YouTube", async () => {
    mocks.Auth.playSpotify.mockRejectedValueOnce(Object.assign(new Error("no"), { code: "SPOTIFY_ENGINE_FAILED" }));
    mocks.songs = [song("twin0000008", "Love Letters", "Metronomy")];
    const p = await started([{ id: "sp:8", source: "spotify", spotifyUri: "spotify:track:" + "H".repeat(22), title: "Love Letters", artist: "Metronomy", duration: 134, tags: [] }]);
    expect(p.current).toMatchObject({ source: "youtube", videoId: "twin0000008" });
    expect(p.getSnapshot().error).toBe("");
  });
});

describe("what is looked for", () => {
  it("splits «Artista - Canción» and drops made-up artists", () => {
    expect(lookedFor(yt("x", "Metronomy - The Bay (Official Video)", "YouTube"))).toMatchObject({ known: true, song: { title: "The Bay", artist: "Metronomy" } });
    expect(lookedFor(yt("x", "Beretta", "YouTube"))).toMatchObject({ known: false, song: { artist: "" } });
    expect(lookedFor(yt("x", "Beretta", "fresh music", { channelTitle: "fresh music" })).known).toBe(false);
  });
  it("remembers a refusal without a reason only for a while", () => {
    blockUpload("a", "AUDIO_UNAVAILABLE", 0);
    blockUpload("b", "AUDIO_BLOCKED", 0);
    expect([isBlocked("a", 60_000), isBlocked("a", 31 * 60_000), isBlocked("b", 86_400_000)]).toEqual([true, false, true]);
  });
});
