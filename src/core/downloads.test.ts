import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Playlists, albums and songs on the phone: everything asked arrives, and nothing else is touched. */
const m = vi.hoisted(() => ({
  Audio: {
    networkState: vi.fn(async () => ({ online: true, metered: false, charging: false })),
    downloadOfflineAudio: vi.fn(async (_o: { videoId: string; fileName: string }) => ({ path: "" })),
    deleteOfflineAudio: vi.fn(async (_o: { path: string }) => ({ deleted: true })),
    offlineFiles: vi.fn(async () => ({ paths: [] as string[] })),
    showDownloads: vi.fn(async () => {}), hideDownloads: vi.fn(async () => {}),
  },
  twin: vi.fn(async (_t: any): Promise<any> => undefined),
  other: vi.fn(async (_t: any, _x: any): Promise<any> => undefined),
}));
vi.mock("../native", () => ({ isNative: true, Audio: m.Audio, Auth: {} }));
vi.mock("./spotifyBridge", async (original) => ({ ...(await original<typeof import("./spotifyBridge")>()), youtubeTwin: m.twin, anotherVersion: m.other }));
import { db } from "./db";
import {
  cancelDownloads, downloadSongs, downloadStatus, getDownloads, onDownloadsFinished, removeDownloads, resetDownloads, resumeDownloads, retryFailed, waitForWifi,
} from "./downloads";
import { deleteSong } from "./libraryEdit";
import { clearSmartDownloads, runSmartDownloads } from "./smartDownloads";
import type { QueueItem } from "./types";

const vid = (n: number | string) => ("v" + n).padEnd(11, "x");
const path = (videoId: string) => `/files/offline_tracks/t-${videoId}.m4a`;
const yt = (n: number, extra: Partial<QueueItem> = {}): QueueItem =>
  ({ id: "yt:" + n, videoId: vid(n), source: "youtube", title: "Canción " + n, artist: "Grupo", duration: 200, tags: [], ...extra });
const sp = (n: number): QueueItem =>
  ({ id: "sp:" + n, source: "spotify", spotifyUri: "spotify:track:" + n, title: "Tema " + n, artist: "Banda", duration: 200, tags: [] });
const row = async (id: string) => (await db.tracks.get(id))!;
const round = () => new Promise<any>((resolve) => { const off = onDownloadsFinished((r) => { off(); resolve(r); }); });
const failure = (code: string) => Object.assign(new Error("falló"), { code });

beforeEach(async () => {
  resetDownloads();
  vi.clearAllMocks();
  m.Audio.networkState.mockReset().mockResolvedValue({ online: true, metered: false, charging: false });
  m.Audio.downloadOfflineAudio.mockReset().mockImplementation(async ({ videoId }) => ({ path: path(videoId) }));
  m.twin.mockReset().mockResolvedValue(undefined);
  m.other.mockReset().mockResolvedValue(undefined);
  await db.transaction("rw", db.tables, async () => { for (const t of db.tables) await t.clear(); });
});

describe("downloading", () => {
  it("brings a whole album, in order, without marking its songs in Guardadas", async () => {
    await db.tracks.bulkPut([yt(1, { saved: false }), yt(2, { saved: false })]);
    const end = round();
    expect(await downloadSongs([yt(1), yt(2), yt(2), yt(3)])).toBe(3);
    expect(await end).toEqual({ done: 3, failed: 0, reason: undefined, ids: ["yt:1", "yt:2", "yt:3"] });
    expect(m.Audio.downloadOfflineAudio.mock.calls.map(([o]) => o.videoId)).toEqual([vid(1), vid(2), vid(3)]);
    expect(await row("yt:1")).toMatchObject({ offlinePath: path(vid(1)), saved: false });
    expect(await row("yt:3")).toMatchObject({ offlinePath: path(vid(3)), saved: false });
  });
  it("a Spotify song comes from its YouTube version and stays a Spotify song", async () => {
    m.twin.mockResolvedValue({ videoId: vid("tw"), title: "Tema 1", artist: "Banda", duration: 200 });
    const end = round();
    await downloadSongs([sp(1)]);
    await end;
    expect(await row("sp:1")).toMatchObject({ source: "spotify", offlinePath: path(vid("tw")) });
  });
  it("one waiting in the queue with its YouTube audio is not stored as a YouTube song", async () => {
    m.twin.mockResolvedValue({ videoId: vid("tw"), title: "Tema 1", artist: "Banda", duration: 200 });
    const end = round();
    await downloadSongs([{ ...sp(1), source: "youtube", videoId: vid("tw"), bridgedFrom: "spotify", queueId: "q" }]);
    await end;
    const stored = await row("sp:1");
    expect(stored.source).toBe("spotify");
    expect(stored.queueId).toBeUndefined();
  });
  it("an upload YouTube refuses gives way to another one", async () => {
    m.Audio.downloadOfflineAudio.mockImplementation(async ({ videoId }) => { if (videoId === vid(1)) throw failure("AUDIO_BLOCKED"); return { path: path(videoId) }; });
    m.other.mockResolvedValue({ videoId: vid("alt"), title: "Canción 1", artist: "Grupo" });
    const end = round();
    await downloadSongs([yt(1)]);
    await end;
    expect((await row("yt:1")).offlinePath).toBe(path(vid("alt")));
  });
  it("one that is nowhere does not stop the rest, and can be tried again", async () => {
    let end = round();
    await downloadSongs([sp(1), yt(2)]);
    expect(await end).toMatchObject({ done: 1, failed: 1 });
    expect(getDownloads().songs.get("sp:1")).toBe("failed");
    m.twin.mockResolvedValue({ videoId: vid("tw"), title: "Tema 1", artist: "Banda" });
    end = round();
    expect(await retryFailed(["sp:1"])).toBe(1);
    expect(await end).toMatchObject({ done: 1, failed: 0 });
    expect(getDownloads().songs.size).toBe(0);
  });
  it("without space it stops and says why", async () => {
    m.Audio.downloadOfflineAudio.mockRejectedValue(failure("STORAGE_FULL"));
    const end = round();
    await downloadSongs([yt(1), yt(2)]);
    expect(await end).toMatchObject({ done: 0, failed: 2, reason: "falló" });
    expect(m.Audio.downloadOfflineAudio).toHaveBeenCalledTimes(1);
  });
  it("waits for Wi-Fi when asked, and uses data when allowed again", async () => {
    m.Audio.networkState.mockResolvedValue({ online: true, metered: true, charging: false });
    let release!: () => void;
    m.Audio.downloadOfflineAudio.mockImplementationOnce(({ videoId }) => new Promise((r) => { release = () => r({ path: path(videoId) }); }));
    const end = round();
    await downloadSongs([yt(1), yt(2)]);
    await vi.waitFor(() => expect(release).toBeTruthy());
    await waitForWifi();
    release();
    await vi.waitFor(() => expect(getDownloads().hold).toBe("wifi"));
    expect(m.Audio.downloadOfflineAudio).toHaveBeenCalledTimes(1);
    await waitForWifi(false);
    expect(await end).toMatchObject({ done: 2 });
  });
  it("without signal it waits and goes on by itself", async () => {
    m.Audio.networkState.mockResolvedValue({ online: false, metered: false, charging: false });
    const end = round();
    await downloadSongs([yt(1)]);
    await vi.waitFor(() => expect(getDownloads().hold).toBe("offline"));
    m.Audio.networkState.mockResolvedValue({ online: true, metered: false, charging: false });
    await waitForWifi(false); // the same wake-up as «online»
    expect(await end).toMatchObject({ done: 1, failed: 0 });
  });
});

describe("stopping and removing", () => {
  it("stopping halfway keeps what is ready and leaves no loose file", async () => {
    let release!: () => void;
    m.Audio.downloadOfflineAudio.mockImplementation(({ videoId }) => videoId === vid(2)
      ? new Promise((r) => { release = () => r({ path: path(videoId) }); }) : Promise.resolve({ path: path(videoId) }));
    const told = vi.fn();
    const off = onDownloadsFinished(told);
    await downloadSongs([yt(1), yt(2), yt(3)]);
    await vi.waitFor(() => expect(release).toBeTruthy());
    await cancelDownloads(["yt:1", "yt:2", "yt:3"]);
    expect(getDownloads().songs.size).toBe(0);
    release();
    await vi.waitFor(() => expect(m.Audio.deleteOfflineAudio).toHaveBeenCalledWith({ path: path(vid(2)) }));
    expect((await row("yt:1")).offlinePath).toBe(path(vid(1)));
    expect(await db.tracks.get("yt:2")).toBeUndefined();
    expect(m.Audio.downloadOfflineAudio).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(m.Audio.hideDownloads).toHaveBeenCalled());
    expect(told).not.toHaveBeenCalled(); // «Listo» after stopping would be false
    off();
  });
  it("removing frees the file, and one shared with another song waits for both", async () => {
    await db.tracks.bulkPut([yt(1, { offlinePath: path(vid(1)) }), { ...sp(1), offlinePath: path(vid(1)) }]);
    await removeDownloads(["yt:1"]);
    expect((await row("yt:1")).offlinePath).toBeUndefined();
    expect(m.Audio.deleteOfflineAudio).not.toHaveBeenCalled();
    await removeDownloads(["sp:1"]);
    expect(m.Audio.deleteOfflineAudio).toHaveBeenCalledWith({ path: path(vid(1)) });
  });
  it("a song deleted from the library while it downloads does not come back", async () => {
    await db.tracks.put(yt(1, { saved: true }));
    let release!: () => void;
    m.Audio.downloadOfflineAudio.mockImplementation(({ videoId }) => new Promise((r) => { release = () => r({ path: path(videoId) }); }));
    await downloadSongs([yt(1)]);
    await vi.waitFor(() => expect(release).toBeTruthy());
    await deleteSong("yt:1");
    release();
    await vi.waitFor(() => expect(m.Audio.hideDownloads).toHaveBeenCalled());
    expect(await row("yt:1")).toMatchObject({ deleted: true });
    expect((await row("yt:1")).offlinePath).toBeUndefined();
  });
});

describe("opening MURMUR again", () => {
  it("goes on with what was left", async () => {
    await db.settings.put({ key: "downloads.queue", value: { tracks: [yt(1), yt(2)], wifiOnly: false } });
    const end = round();
    await resumeDownloads();
    expect(await end).toMatchObject({ done: 2 });
    expect(((await db.settings.get("downloads.queue"))!.value as any).tracks).toEqual([]);
  });
  it("a library restored on another phone does not claim files that are not there", async () => {
    await db.tracks.bulkPut([yt(1, { offlinePath: path(vid(1)) }), yt(2, { offlinePath: path(vid(2)) })]);
    m.Audio.offlineFiles.mockResolvedValueOnce({ paths: [path(vid(2))] });
    await resumeDownloads();
    expect((await row("yt:1")).offlinePath).toBeUndefined();
    expect((await row("yt:2")).offlinePath).toBe(path(vid(2)));
  });
});

describe("next to the smart downloads", () => {
  const played = (id: string) => [1, 2, 3].map((n) => ({ trackId: id, at: Date.now() - n * 86_400_000, seconds: 200, skipped: false, by: "owner" }));
  it("turning them off keeps what was downloaded by hand", async () => {
    await db.tracks.bulkPut([yt(1, { saved: true }), yt(2, { saved: true })]);
    await db.history.bulkAdd([...played("yt:1"), ...played("yt:2")] as any);
    await runSmartDownloads();
    expect((await row("yt:2")).offlinePath).toBe(path(vid(2)));
    expect(await downloadSongs([yt(1)])).toBe(0);
    await clearSmartDownloads();
    expect((await row("yt:1")).offlinePath).toBe(path(vid(1)));
    expect((await row("yt:2")).offlinePath).toBeUndefined();
  });
  it("one removed by hand is not brought back an hour later", async () => {
    await db.tracks.put(yt(1, { saved: true }));
    await db.history.bulkAdd(played("yt:1") as any);
    await runSmartDownloads();
    expect((await row("yt:1")).offlinePath).toBe(path(vid(1)));
    await removeDownloads(["yt:1"]);
    await runSmartDownloads();
    expect((await row("yt:1")).offlinePath).toBeUndefined();
  });
});

it("counts how much of a playlist is on the phone", () => {
  const songs = new Map([["yt:2", "active"], ["yt:3", "failed"]] as const);
  expect(downloadStatus([yt(1), yt(1), yt(2), yt(3)], (id) => id === "yt:1", { songs, done: 0, total: 1 }))
    .toEqual({ total: 3, ready: 1, pending: 1, missed: 1, complete: false });
  expect(downloadStatus([], () => true, { songs, done: 0, total: 0 }).complete).toBe(false);
});
