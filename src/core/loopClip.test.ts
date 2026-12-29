import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** «Video de fondo»: which upload it comes from, what it may cost, and that skipping songs costs nothing. */
const m = vi.hoisted(() => ({
  Audio: {
    networkState: vi.fn(async (): Promise<{ online: boolean; metered: boolean; charging: boolean; saver?: boolean }> => ({ online: true, metered: false, charging: false })),
    loopClip: vi.fn(async (_o: { videoId: string; sharp?: boolean; savedOnly?: boolean }): Promise<{ path?: string; still?: boolean }> => ({})),
    searchYouTube: vi.fn(async (_o: { query: string }): Promise<{ tracks: any[] }> => ({ tracks: [] })),
  },
  twin: vi.fn(async (_t: any): Promise<any> => undefined),
}));
vi.mock("../native", () => ({ isNative: true, Audio: m.Audio, Auth: {} }));
vi.mock("./spotifyBridge", async (original) => ({ ...(await original<typeof import("./spotifyBridge")>()), youtubeTwin: m.twin }));
import { blockUpload, forgetBlocked } from "./blockedUploads";
import { db } from "./db";
import { clipMode, dropClip, loopClip, officialVideos, onClipMode, READY_MS, releaseClips, setClipMode, SETTLE_MS } from "./loopClip";
import type { QueueItem } from "./types";

const vid = (n: number | string) => ("v" + n).padEnd(11, "x");
const file = (videoId: string) => `/cache/clips/${videoId}.mp4`;
let songs = 0;
/** A different song each time: failures are remembered for a while. */
const yt = (extra: Partial<QueueItem> = {}): QueueItem => {
  const n = ++songs;
  return { id: "yt:" + n, videoId: vid(n), source: "youtube", title: "Afuera", artist: "Caifanes", duration: 290, tags: [], ...extra };
};
const sp = (extra: Partial<QueueItem> = {}): QueueItem => {
  const n = ++songs;
  return { id: "sp:" + n, source: "spotify", spotifyUri: "spotify:track:" + n, title: "Afuera", artist: "Caifanes", duration: 290, tags: [], ...extra };
};
const row = (title: string, extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: "yt:row", videoId: vid("row"), source: "youtube", title, artist: "Caifanes", channelTitle: "CaifanesVEVO", duration: 300, tags: [], ...extra });
const failure = (code: string) => Object.assign(new Error("falló"), { code });
const decision = async (id: string) => (await db.settings.get("clip:v1:" + id))?.value;

const storage = new Map<string, string>();
const live = new Set<string>();
let blobs = 0;
const fetched = vi.fn(async (_path: string) => new Response(new Blob(["video"], { type: "video/mp4" })));

/** Asks for a clip and lets the waiting time pass; the rest goes on by itself. */
async function ask(track: QueueItem, options: { signal?: AbortSignal; find?: (t: QueueItem) => Promise<QueueItem>; ms?: number } = {}) {
  const asked = loopClip(track, options.signal ?? new AbortController().signal, options.find);
  await vi.advanceTimersByTimeAsync(options.ms ?? SETTLE_MS);
  return asked;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  storage.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) });
  vi.stubGlobal("fetch", fetched);
  Object.defineProperty(navigator, "connection", { value: undefined, configurable: true });
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => { const url = "blob:" + ++blobs; live.add(url); return url; });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => void live.delete(url));
  releaseClips();
  live.clear();
  forgetBlocked();
  fetched.mockClear();
  m.Audio.networkState.mockReset().mockResolvedValue({ online: true, metered: false, charging: false });
  m.Audio.loopClip.mockReset().mockImplementation(async ({ videoId }) => ({ path: file(videoId) }));
  m.Audio.searchYouTube.mockReset().mockResolvedValue({ tracks: [] });
  m.twin.mockReset().mockResolvedValue(undefined);
  await db.settings.clear();
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("when a clip is fetched", () => {
  it("waits for the song to stay, and brings it as a Blob URL", async () => {
    const song = yt();
    const asked = loopClip(song, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 50);
    expect(m.Audio.loopClip).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50);
    const clip = await asked;
    expect(clip).toEqual({ url: expect.stringMatching(/^blob:/), videoId: song.videoId });
    expect(fetched).toHaveBeenCalledWith(file(song.videoId!));
    expect(await decision(song.id)).toEqual({ videoId: song.videoId, at: expect.any(Number) });
  });
  it("skipping songs fast asks for none of them", async () => {
    for (let n = 0; n < 5; n++) {
      const leaving = new AbortController();
      const asked = loopClip(yt(), leaving.signal);
      await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
      leaving.abort();
      expect(await asked).toBeUndefined();
    }
    expect(m.Audio.networkState).not.toHaveBeenCalled();
    expect(m.Audio.loopClip).not.toHaveBeenCalled();
  });
  it("a song left halfway shows nothing and leaves nothing in memory", async () => {
    const leaving = new AbortController();
    let cut!: (value: { path: string }) => void;
    m.Audio.loopClip.mockImplementation(() => new Promise((done) => { cut = done; }));
    const song = yt();
    const asked = loopClip(song, leaving.signal);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    await vi.waitFor(() => expect(cut).toBeTypeOf("function"));
    leaving.abort();
    cut({ path: file(song.videoId!) });
    expect(await asked).toBeUndefined();
    expect(fetched).not.toHaveBeenCalled();
    expect(live.size).toBe(0);
    // What was learnt is not lost: next time it goes straight to that upload.
    expect(await decision(song.id)).toMatchObject({ videoId: song.videoId });
  });
  it("on Wi-Fi in 720p; with mobile data, or without knowing, in 480p", async () => {
    await ask(yt());
    m.Audio.networkState.mockResolvedValue({ online: true, metered: true, charging: false });
    await ask(yt());
    m.Audio.networkState.mockRejectedValue(new Error("?"));
    await ask(yt());
    expect(m.Audio.loopClip.mock.calls.map(([o]) => [o.sharp, o.savedOnly])).toEqual([[true, false], [false, false], [false, false]]);
  });
  it("without signal, with the phone's data saver or on 2G, only what is already saved", async () => {
    m.Audio.networkState.mockResolvedValue({ online: false, metered: true, charging: false });
    await ask(yt());
    m.Audio.networkState.mockResolvedValue({ online: true, metered: true, charging: false });
    for (const connection of [{ saveData: true }, { effectiveType: "slow-2g" }, { effectiveType: "2g" }]) {
      Object.defineProperty(navigator, "connection", { value: connection, configurable: true });
      await ask(yt());
    }
    expect(m.Audio.loopClip.mock.calls.map(([o]) => o.savedOnly)).toEqual([true, true, true, true]);
  });
  it("saving battery there is no video, not even one in memory; the next time it looks again", async () => {
    const kept = yt(), song = yt();
    await ask(kept);
    m.Audio.loopClip.mockClear();
    m.Audio.networkState.mockResolvedValue({ online: true, metered: false, charging: false, saver: true });
    expect(await ask(kept)).toBeUndefined();
    expect(await ask(song)).toBeUndefined();
    expect(m.Audio.loopClip).not.toHaveBeenCalled();
    expect(await decision(song.id)).toBeUndefined();
    m.Audio.networkState.mockResolvedValue({ online: true, metered: false, charging: false, saver: false });
    expect(await ask(song)).toMatchObject({ videoId: song.videoId });
    expect(m.Audio.loopClip.mock.calls.map(([o]) => o.videoId)).toEqual([song.videoId]);
  });
  it("nothing saved and no permission to fetch: the cover, without searching or deciding", async () => {
    m.Audio.networkState.mockResolvedValue({ online: false, metered: true, charging: false });
    m.Audio.loopClip.mockResolvedValue({});
    const song = yt(), spotify = sp();
    expect(await ask(song)).toBeUndefined();
    expect(await ask(spotify)).toBeUndefined();
    expect(m.twin).not.toHaveBeenCalled();
    expect(m.Audio.searchYouTube).not.toHaveBeenCalled();
    expect(await decision(song.id)).toBeUndefined();
    expect(await decision(spotify.id)).toBeUndefined();
  });
});

describe("the setting", () => {
  it("starts in «Siempre» and tells who is listening", () => {
    expect(clipMode()).toBe("always");
    const heard = vi.fn(), off = onClipMode(heard);
    setClipMode("wifi");
    expect(clipMode()).toBe("wifi");
    off();
    setClipMode("always");
    expect(heard).toHaveBeenCalledTimes(1);
  });
  it("«Solo con Wi-Fi»: with mobile data only what is saved", async () => {
    setClipMode("wifi");
    await ask(yt());
    m.Audio.networkState.mockResolvedValue({ online: true, metered: true, charging: false });
    await ask(yt());
    expect(m.Audio.loopClip.mock.calls.map(([o]) => o.savedOnly)).toEqual([false, true]);
  });
  it("«Nunca»: asks for nothing and frees what was in memory", async () => {
    await ask(yt());
    expect(live.size).toBe(1);
    m.Audio.loopClip.mockClear();
    setClipMode("never");
    expect(live.size).toBe(0);
    expect(await ask(yt())).toBeUndefined();
    expect(m.Audio.loopClip).not.toHaveBeenCalled();
  });
});

describe("which upload it comes from", () => {
  it("a fixed picture: looks once for the official video, and remembers it", async () => {
    const song = yt();
    m.Audio.loopClip.mockImplementation(async ({ videoId }) => (videoId === song.videoId ? { still: true } : { path: file(videoId) }));
    m.Audio.searchYouTube.mockResolvedValue({ tracks: [row("Caifanes - Afuera (Letra)"), row("Caifanes - Afuera (Video Oficial)", { videoId: vid("ok") })] });
    expect(await ask(song)).toMatchObject({ videoId: vid("ok") });
    expect(m.Audio.searchYouTube.mock.calls).toEqual([[{ query: "Afuera Caifanes video oficial" }]]);
    expect(await decision(song.id)).toMatchObject({ videoId: vid("ok") });
    releaseClips();
    m.Audio.loopClip.mockClear();
    expect(await ask(song)).toMatchObject({ videoId: vid("ok") });
    expect(m.Audio.loopClip.mock.calls.map(([o]) => o.videoId)).toEqual([vid("ok")]);
    expect(m.Audio.searchYouTube).toHaveBeenCalledTimes(1);
  });
  it("the first official one may be a fixed picture too: opens the second, and no more", async () => {
    const song = yt();
    const found = (name: string, extra: Partial<QueueItem> = {}) => row("Caifanes - Afuera (Video Oficial)", { videoId: vid(name), ...extra });
    m.Audio.searchYouTube.mockResolvedValue({ tracks: [found("one"), found("two", { duration: 310 }), found("three", { duration: 330 })] });
    m.Audio.loopClip.mockImplementation(async ({ videoId }) => (videoId === vid("two") ? { path: file(videoId) } : { still: true }));
    expect(await ask(song)).toMatchObject({ videoId: vid("two") });
    expect(await decision(song.id)).toMatchObject({ videoId: vid("two") });
    const other = yt();
    m.Audio.loopClip.mockClear();
    m.Audio.loopClip.mockResolvedValue({ still: true });
    expect(await ask(other)).toBeUndefined();
    expect(m.Audio.loopClip.mock.calls.map(([o]) => o.videoId)).toEqual([other.videoId, vid("one"), vid("two")]);
    expect(await decision(other.id)).toMatchObject({ videoId: null });
  });
  it("no real video anywhere: none for two months, then it looks again", async () => {
    const song = yt();
    m.Audio.loopClip.mockResolvedValue({ still: true });
    expect(await ask(song)).toBeUndefined();
    expect(await decision(song.id)).toMatchObject({ videoId: null });
    expect(await ask(song)).toBeUndefined();
    expect(m.Audio.loopClip).toHaveBeenCalledTimes(1);
    expect(m.Audio.searchYouTube).toHaveBeenCalledTimes(1);
    await db.settings.put({ key: "clip:v1:" + song.id, value: { videoId: null, at: Date.now() - 61 * 86_400_000 } });
    await ask(song);
    expect(m.Audio.loopClip).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["an automatic «Topic» upload", { channelTitle: "Caifanes - Topic" }],
    ["a lyric video", { title: "Caifanes - Afuera (Letra)", channelTitle: "Rock en tu idioma" }],
    ["the artist's own lyric video", { title: "Afuera (Official Lyric Video)", channelTitle: "CaifanesVEVO" }],
    ["an upload of a channel of lyrics", { title: "Afuera // Caifanes", channelTitle: "LETRAS4K" }],
  ])("%s goes straight to the search, only once, and its video is there without signal", async (_name, extra) => {
    const song = yt(extra);
    m.Audio.searchYouTube.mockResolvedValue({ tracks: [row("Caifanes - Afuera (Letra)"), row("Afuera (Video Oficial)", { videoId: vid("ok") })] });
    expect(await ask(song)).toMatchObject({ videoId: vid("ok") });
    releaseClips();
    m.Audio.networkState.mockResolvedValue({ online: false, metered: true, charging: false });
    expect(await ask(song)).toMatchObject({ videoId: vid("ok") });
    expect(m.Audio.loopClip.mock.calls.map(([o]) => o.videoId)).toEqual([vid("ok"), vid("ok")]);
    expect(m.Audio.searchYouTube).toHaveBeenCalledTimes(1);
  });
  it("a name that only sounds like it keeps its own video", async () => {
    const song = yt({ title: "Afuera (Video Oficial)", channelTitle: "Lyrical Lemonade" });
    expect(await ask(song)).toMatchObject({ videoId: song.videoId });
    expect(m.Audio.searchYouTube).not.toHaveBeenCalled();
  });
  it("a lyric video without an official one leaves the cover", async () => {
    const song = yt({ title: "Caifanes - Afuera (Letra)", channelTitle: "Rock en tu idioma" });
    m.Audio.searchYouTube.mockResolvedValue({ tracks: [row("Caifanes - Afuera (Lyrics)")] });
    expect(await ask(song)).toBeUndefined();
    expect(m.Audio.loopClip).not.toHaveBeenCalled();
    expect(await decision(song.id)).toMatchObject({ videoId: null });
  });
  it("an upload that names nobody is looked for with the channel that signs it", async () => {
    const song = yt({ title: "Te Encontré", artist: "Artista por identificar", channelTitle: "Julieta Venegas", duration: 213 });
    m.Audio.loopClip.mockImplementation(async ({ videoId }) => (videoId === song.videoId ? { still: true } : { path: file(videoId) }));
    m.Audio.searchYouTube.mockResolvedValue({ tracks: [row("Julieta Venegas - Te Encontré", { videoId: vid("real"), artist: "Artista por identificar", channelTitle: "Julieta Venegas", duration: 265 })] });
    expect(await ask(song)).toMatchObject({ videoId: vid("real") });
    expect(m.Audio.searchYouTube.mock.calls).toEqual([[{ query: "Te Encontré Julieta Venegas video oficial" }]]);
  });
  it("a Spotify song uses its YouTube copy; without signal, the copy it already knew", async () => {
    const song = sp();
    m.twin.mockResolvedValue({ videoId: vid("twin"), title: "Afuera", artist: "Caifanes", duration: 290 });
    expect(await ask(song)).toMatchObject({ videoId: vid("twin") });
    const other = sp();
    await db.settings.put({ key: "twin:v1:" + other.id, value: { videoId: vid("known"), title: "Afuera", artist: "Caifanes", duration: 290 } });
    m.Audio.networkState.mockResolvedValue({ online: false, metered: true, charging: false });
    m.twin.mockClear();
    expect(await ask(other)).toMatchObject({ videoId: vid("known") });
    expect(m.twin).not.toHaveBeenCalled();
  });
  it("removed or not in this country: looks for another one, also when it was the decided one", async () => {
    const song = yt();
    m.Audio.loopClip.mockImplementation(async ({ videoId }) => { if (videoId === vid("ok")) return { path: file(videoId) }; throw failure("CLIP_BLOCKED"); });
    m.Audio.searchYouTube.mockResolvedValue({ tracks: [row("Afuera (Video Oficial)", { videoId: vid("ok") })] });
    expect(await ask(song)).toMatchObject({ videoId: vid("ok") });
    const refused = yt();
    blockUpload(refused.videoId, "AUDIO_BLOCKED");
    await db.settings.put({ key: "clip:v1:" + refused.id, value: { videoId: refused.videoId, at: Date.now() } });
    m.Audio.loopClip.mockClear();
    expect(await ask(refused)).toMatchObject({ videoId: vid("ok") });
    expect(m.Audio.loopClip.mock.calls.map(([o]) => o.videoId)).toEqual([vid("ok")]);
  });
  it("an upload that did not open today is not «none» for two months", async () => {
    const song = yt();
    m.Audio.loopClip.mockRejectedValue(failure("CLIP_UNAVAILABLE"));
    expect(await ask(song)).toBeUndefined();
    expect(await decision(song.id)).toBeUndefined();
    await ask(song);
    expect(m.Audio.loopClip).toHaveBeenCalledTimes(1);
  });
  it("a network failure keeps the cover, decides nothing and is not repeated at once", async () => {
    const song = yt();
    m.Audio.loopClip.mockRejectedValue(failure("CLIP_NETWORK"));
    expect(await ask(song)).toBeUndefined();
    expect(await ask(song)).toBeUndefined();
    expect(m.Audio.loopClip).toHaveBeenCalledTimes(1);
    expect(m.Audio.searchYouTube).not.toHaveBeenCalled();
    expect(await decision(song.id)).toBeUndefined();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3 * 60_000);
    m.Audio.loopClip.mockResolvedValue({ path: file(song.videoId!) });
    expect(await ask(song)).toMatchObject({ videoId: song.videoId });
  });
  it("an entry of a JAM is the song behind it", async () => {
    const song = yt(), entry: QueueItem = { ...song, id: "jam:" + song.id, videoId: undefined };
    const find = vi.fn(async () => song);
    expect(await ask(entry, { find })).toMatchObject({ videoId: song.videoId });
    expect(await decision(song.id)).toMatchObject({ videoId: song.videoId });
    expect(await decision(entry.id)).toBeUndefined();
    expect(await ask(yt({ id: "jam:lost" }), { find: async () => { throw new Error("nadie contestó"); } })).toBeUndefined();
  });
});

describe("memory", () => {
  it("holds two at most, and the one in use is never the one that goes", async () => {
    const [a, b, c] = [yt(), yt(), yt()];
    const first = await ask(a), second = await ask(b);
    expect([...live]).toEqual([first!.url, second!.url]);
    // Back to the first one: it is still there, sooner and without asking.
    m.Audio.loopClip.mockClear();
    expect(await ask(a, { ms: READY_MS })).toBe(first);
    expect(m.Audio.loopClip).not.toHaveBeenCalled();
    const third = await ask(c);
    expect([...live].sort()).toEqual([first!.url, third!.url].sort());
    releaseClips(1);
    expect([...live]).toEqual([third!.url]);
  });
  it("a video the phone cannot play is freed and not asked for again", async () => {
    const song = yt();
    const clip = await ask(song);
    dropClip(song.id);
    expect(live.has(clip!.url)).toBe(false);
    expect(await ask(song)).toBeUndefined();
    expect(m.Audio.loopClip).toHaveBeenCalledTimes(1);
  });
  it("an empty or missing file is a failure like any other", async () => {
    fetched.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect(await ask(yt())).toBeUndefined();
    fetched.mockResolvedValueOnce(new Response(new Blob([])));
    expect(await ask(yt())).toBeUndefined();
    expect(live.size).toBe(0);
  });
});

describe("the official video among the results", () => {
  const song = { title: "Afuera", artist: "Caifanes", duration: 290 };
  const picked = (title: string, extra: Partial<QueueItem> = {}, wanted: Partial<QueueItem> = {}) => officialVideos({ ...song, ...wanted }, [row(title, extra)]).length > 0;
  const ids = (track: Pick<QueueItem, "title" | "artist" | "duration">, rows: QueueItem[], not: string[] = []) => officialVideos(track, rows, not).map((video) => video.videoId);

  it("takes it with any usual title", () => {
    for (const title of ["Caifanes - Afuera (Video Oficial)", "Afuera", "CAIFANES | Afuera [Official Video HD]", "Afuera - Caifanes (Videoclip Oficial) 4K", "Caifanes - Afuera (Remasterizado 2019) (Video Oficial)"])
      expect(picked(title), title).toBe(true);
    expect(picked("Caifanes - Afuera (Video Oficial)", { channelTitle: "Sony Music México" })).toBe(true);
    expect(picked("Caifanes Afuera Video Oficial", { channelTitle: "Sony Music México" })).toBe(true);
  });
  it("never lyrics, audio, visualizers, covers, karaoke or concerts", () => {
    for (const title of ["Caifanes - Afuera (Letra)", "Caifanes - Afuera (Lyric Video Oficial)", "Caifanes - Afuera (Audio Oficial)", "Caifanes - Afuera (Official Visualizer)",
      "Afuera - Caifanes (Cover)", "Caifanes - Afuera (Karaoke)", "Caifanes - Afuera (En Vivo) Video Oficial", "Caifanes - Afuera Live at Palacio de los Deportes", "Caifanes - Afuera (Remix) Video Oficial"])
      expect(picked(title), title).toBe(false);
  });
  it("unless the song itself is that", () => {
    expect(picked("Caifanes - Afuera (En Vivo) Video Oficial", {}, { title: "Afuera (En Vivo)" })).toBe(true);
    const oasis = { artist: "Oasis", title: "Live Forever", duration: 276 };
    expect(picked("Oasis - Live Forever (Official Video)", { channelTitle: "Oasis" }, oasis)).toBe(true);
    expect(picked("Oasis - Live Forever (Live at Knebworth)", { channelTitle: "Oasis" }, oasis)).toBe(false);
  });
  it("another song, another artist, another length or an unknown uploader are not it", () => {
    expect(picked("Caifanes - La Célula Que Explota (Video Oficial)")).toBe(false);
    expect(picked("Caifanes - Viento (Video Oficial) | Afuera")).toBe(false);
    expect(picked("Otra Banda - Afuera (Video Oficial)", { artist: "Otra Banda", channelTitle: "Otra Banda" })).toBe(false);
    expect(picked("Caifanes - Afuera (Video Oficial)", { duration: 1800 })).toBe(false);
    expect(picked("Caifanes - Afuera (Video Oficial)", { duration: 0 })).toBe(false);
    expect(picked("Caifanes - Afuera", { channelTitle: "Rock de los 90" })).toBe(false);
    expect(picked("Afuera (Video Oficial)", { channelTitle: "Caifanes - Topic" })).toBe(false);
  });
  it("tells featured artists and titles of odd kinds apart", () => {
    expect(picked("Luis Fonsi - Despacito ft. Daddy Yankee (Official Video)", { channelTitle: "LuisFonsiVEVO", artist: "Luis Fonsi", duration: 282 }, { title: "Despacito (feat. Daddy Yankee)", artist: "Luis Fonsi, Daddy Yankee", duration: 229 })).toBe(true);
    expect(picked("The Smashing Pumpkins - 1979 (Official Music Video)", { channelTitle: "SmashingPumpkinsVEVO", duration: 266 }, { title: "1979 - Remastered 2012", artist: "The Smashing Pumpkins", duration: 266 })).toBe(true);
    expect(picked("Madonna - Music (Official Video)", { channelTitle: "Madonna", duration: 285 }, { title: "Music", artist: "Madonna", duration: 225 })).toBe(true);
    // Three letters inside another word are not the artist.
    expect(picked("Tedious - Zapata (Video Oficial)", { channelTitle: "Tedious" }, { title: "Zapata", artist: "Ted", duration: 300 })).toBe(false);
  });
  it("prefers the artist's channel, then the official one, and skips what was already seen", () => {
    const own = row("Caifanes - Afuera (Video Oficial)", { videoId: vid("own") });
    const label = row("Caifanes - Afuera (Video Oficial)", { videoId: vid("label"), channelTitle: "Sony Music México", viewCount: 9e8 });
    expect(ids(song, [label, own])).toEqual([vid("own"), vid("label")]);
    expect(ids(song, [label, own], [vid("own")])).toEqual([vid("label")]);
    expect(ids({ ...song, artist: "" }, [own])).toEqual([]);
  });
  it("a bare title on the artist's channel, the automatic upload with its cover, goes after the real video", () => {
    // As YouTube gives them for «Te Encontré», of Julieta Venegas: the cover lasts exactly as long as the song.
    const te = { ...song, title: "Te Encontré", artist: "Julieta Venegas", duration: 213 };
    const cover = row("Te Encontré", { videoId: vid("cover"), channelTitle: "Julieta Venegas", artist: "Julieta Venegas", duration: 213 });
    const real = row("Julieta Venegas - Te Encontré", { videoId: vid("real"), channelTitle: "Julieta Venegas", artist: "Julieta Venegas", duration: 265 });
    expect(ids(te, [cover, real])).toEqual([vid("real"), vid("cover")]);
    expect(ids(te, [cover])).toEqual([vid("cover")]);
  });
});
