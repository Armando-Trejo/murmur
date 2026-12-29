import { beforeEach, describe, expect, it, vi } from "vitest";
import { APP_VERSION } from "../config";

const native = vi.hoisted(() => ({
  addListener: vi.fn(async () => ({ remove: vi.fn() })),
  installUpdate: vi.fn(async (_: { url: string; reuse?: boolean }) => ({ installing: true })),
  openUpdate: vi.fn(async () => {}),
}));
vi.mock("../native", () => ({ Audio: native, isNative: true }));

import { newsToTell, newsTold, OFFER_AGAIN_MS } from "./entryNews";
import { UPDATE_EVERY_MS, checkForUpdate, headlines, installRelease, isNewer, knownUpdate, parseVersion, pickDownload } from "./updates";

describe("update check", () => {
  it("reads release tags", () => {
    expect(parseVersion("v2.16.0")).toEqual([2, 16, 0]);
    expect(parseVersion("2.15.10")).toEqual([2, 15, 10]);
    expect(parseVersion("latest")).toBeUndefined();
  });
  it("compares versions numerically", () => {
    expect(isNewer("2.16.0", "2.15.9")).toBe(true);
    expect(isNewer("2.15.10", "2.15.9")).toBe(true);
    expect(isNewer("2.15.0", "2.15.0")).toBe(false);
    expect(isNewer("2.14.9", "2.15.0")).toBe(false);
    expect(isNewer("beta", "2.15.0")).toBe(false);
  });
  it("prefers the phone (arm64) APK, then any APK, then the release page", () => {
    const page = "https://github.com/Armando-Trejo/murmur/releases/tag/v2.16.0";
    const apk = (name: string) => ({ name, browser_download_url: "https://github.com/Armando-Trejo/murmur/releases/download/v2.16.0/" + name });
    expect(pickDownload({ html_url: page, assets: [apk("MURMUR-2.16.0.apk"), apk("MURMUR-2.16.0-arm64.apk")] })).toMatch(/arm64/);
    expect(pickDownload({ html_url: page, assets: [apk("MURMUR-2.16.0.apk")] })).toMatch(/MURMUR-2\.16\.0\.apk$/);
    expect(pickDownload({ html_url: page, assets: [apk("MURMUR-2.20.0-arm64.apk"), apk("MURMUR.apk")] })).toMatch(/\/MURMUR\.apk$/);
    expect(pickDownload({ html_url: page, assets: [] })).toBe(page);
  });
});

describe("telling it on entering", () => {
  const published = (version: string) => ({
    ok: true,
    json: async () => ({
      tag_name: `v${version}`, html_url: "https://github.com/x/releases/tag/v", body: "- **La música sigue.** Aun sin señal.\r\n- **Video de fondo.** Sin sonido.\nTexto suelto\n- Sin título",
      assets: [{ name: "MURMUR.apk", browser_download_url: "https://github.com/x/MURMUR.apk" }],
    }),
  });
  const github = vi.fn();
  const NOW = 1_800_000_000_000;
  beforeEach(() => {
    const kept = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    });
    vi.stubGlobal("fetch", github.mockReset());
    native.installUpdate.mockClear();
  });

  it("remembers the newer version, so entering again knows it without asking", async () => {
    github.mockResolvedValue(published("99.0.0"));
    expect(await checkForUpdate(NOW)).toMatchObject({ version: "99.0.0", url: "https://github.com/x/MURMUR.apk" });
    expect(knownUpdate()?.version).toBe("99.0.0");
    expect(await checkForUpdate(NOW + UPDATE_EVERY_MS - 1)).toBeUndefined();
    expect(github).toHaveBeenCalledTimes(1);
  });
  it("asks again right away when there was no signal", async () => {
    github.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ok: false }).mockResolvedValue(published("99.0.0"));
    expect(await checkForUpdate(NOW)).toBeUndefined();
    expect(await checkForUpdate(NOW + 1)).toBeUndefined();
    expect(await checkForUpdate(NOW + 2)).toMatchObject({ version: "99.0.0" });
  });
  it("forgets it once it is installed", async () => {
    localStorage.setItem("murmur.updateKnown", JSON.stringify({ version: APP_VERSION, url: "", notes: "", page: "" }));
    expect(knownUpdate()).toBeUndefined();
    github.mockResolvedValue(published(APP_VERSION));
    expect(await checkForUpdate(NOW)).toBeNull();
    expect(localStorage.getItem("murmur.updateKnown")).toBeNull();
  });
  it("says what it brings with the title of each point", () => {
    expect(headlines("- **La música sigue.** Aun sin señal.\r\n- **Video de fondo.** Sin sonido.\nTexto\n- Sin título")).toEqual(["La música sigue", "Video de fondo"]);
    expect(headlines("- **A** x\n- **B** x\n- **C** x", 2)).toEqual(["A", "B"]);
    expect(headlines("")).toEqual([]);
  });

  const release = { version: "99.0.0", url: "https://github.com/x/MURMUR.apk", notes: "", page: "" };
  it("offers the newer version first, then what the installed one brings, each once", () => {
    expect(newsToTell(release, "2.29.1", NOW)).toBe("update");
    newsTold("update", "2.29.1", release, NOW);
    expect(newsToTell(release, "2.29.1", NOW + 1)).toBe("edition");
    newsTold("edition", "2.29.1", release, NOW);
    expect(newsToTell(release, "2.29.1", NOW + 1)).toBeUndefined();
    expect(newsToTell(undefined, "2.30.0", NOW + 1)).toBe("edition");
  });
  it("offers it again the next day while it is not installed, and at once if another comes out", () => {
    newsTold("edition", "2.29.1");
    newsTold("update", "2.29.1", release, NOW);
    expect(newsToTell(release, "2.29.1", NOW + OFFER_AGAIN_MS - 1)).toBeUndefined();
    expect(newsToTell(release, "2.29.1", NOW + OFFER_AGAIN_MS)).toBe("update");
    expect(newsToTell({ ...release, version: "99.0.1" }, "2.29.1", NOW + 1)).toBe("update");
  });
  it("two touches download it once, and after giving permission it is not downloaded again", async () => {
    const notify = vi.fn();
    native.installUpdate.mockRejectedValueOnce(Object.assign(new Error("Permite a MURMUR instalar apps"), { code: "UPDATE_PERMISSION" }));
    await Promise.all([installRelease(release, notify), installRelease(release, notify)]);
    expect(native.installUpdate.mock.calls).toEqual([[{ url: release.url, reuse: false }]]);
    expect(notify).toHaveBeenCalledWith("Permite a MURMUR instalar apps", "error");
    await installRelease(release, notify);
    expect(native.installUpdate).toHaveBeenLastCalledWith({ url: release.url, reuse: true });
    expect(notify).toHaveBeenLastCalledWith(expect.stringContaining("Confirma en la ventana de Android"), "info");
  });
});
