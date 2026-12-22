import { beforeEach, describe, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ login: vi.fn(), oauth: vi.fn(), youtube: vi.fn(), spotify: vi.fn() }));
vi.mock("../native", () => ({ isNative: true, Auth: { login: m.login, oauthLogin: m.oauth } }));
vi.mock("./SpotifyLibrary", () => ({ syncSpotifyLibrary: m.spotify }));
vi.mock("./YouTubeLibrary", () => ({ importYouTubeLibrary: m.youtube }));
import { accountWork, authFailed, connectSpotify, connectYouTube, forgetWork, importAccount, onAccountsChanged, spotifyAnswered } from "./accounts";

const notify = vi.fn(), refresh = vi.fn(async () => {});
beforeEach(() => {
  vi.resetAllMocks();
  refresh.mockResolvedValue(undefined);
  onAccountsChanged(refresh);
  forgetWork("youtube"); forgetWork("spotify");
  m.youtube.mockResolvedValue({ imported: 2, tracks: 1, unavailable: [] });
  m.spotify.mockResolvedValue({ playlists: 1, tracks: 40, unavailable: [] });
});

describe("connecting accounts from any screen", () => {
  it("signs in to YouTube Music and brings the library in one go", async () => {
    await connectYouTube(notify);
    expect(m.login).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalled();
    expect(accountWork("youtube")).toEqual({ phase: "done", note: "2 playlists y 1 canción" });
  });
  it("closing the window is not an error", async () => {
    m.login.mockRejectedValue(new Error("Inicio de sesión cancelado"));
    await connectYouTube(notify);
    expect(accountWork("youtube").phase).toBe("idle");
    expect(notify).not.toHaveBeenCalled();
    expect(m.youtube).not.toHaveBeenCalled();
  });
  it("Spotify waits for its answer and then imports by itself", async () => {
    await connectSpotify("id", notify);
    expect(accountWork("spotify").phase).toBe("waiting");
    await spotifyAnswered(true, notify);
    expect(accountWork("spotify")).toEqual({ phase: "done", note: "1 playlist y 40 canciones" });
  });
  it("shows why Spotify refused", async () => {
    await connectSpotify("id", notify);
    authFailed("Permiso denegado");
    expect(accountWork("spotify")).toEqual({ phase: "error", note: "Permiso denegado" });
  });
  it("two requests are one import, and a failure can be retried", async () => {
    await Promise.all([importAccount("youtube", notify), importAccount("youtube", notify)]);
    expect(m.youtube).toHaveBeenCalledOnce();
    m.youtube.mockRejectedValueOnce(new Error("Sin red"));
    await importAccount("youtube", notify);
    expect(accountWork("youtube")).toEqual({ phase: "error", note: "Sin red" });
    await importAccount("youtube", notify);
    expect(accountWork("youtube").phase).toBe("done");
  });
});
