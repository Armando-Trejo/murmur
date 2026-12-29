import { useSyncExternalStore } from "react";
import { APP_VERSION } from "../config";
import { Audio } from "../native";

const REPO = "Armando-Trejo/murmur";
const CHECKED = "murmur.updateCheckedAt";
const KNOWN = "murmur.updateKnown";
/** Every time MURMUR is entered it asks again, at most every 15 min: GitHub allows 60 anonymous requests per hour. */
export const UPDATE_EVERY_MS = 15 * 60 * 1000;

export interface Release { version: string; url: string; notes: string; page: string }
export const RELEASES_PAGE = `https://github.com/${REPO}/releases`;

/** "v2.16.0" / "2.16.0" → [2, 16, 0]; anything else → undefined. */
export function parseVersion(tag: string): number[] | undefined {
  const m = tag.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  return m ? m.slice(1).map(Number) : undefined;
}

/** True when `latest` is a newer version than `current`. */
export function isNewer(latest: string, current: string) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

/** The APK to download from a release: the phone build (arm64) first, any APK otherwise, else the release page. */
export function pickDownload(release: { html_url: string; assets?: { name: string; browser_download_url: string }[] }) {
  const apks = (release.assets ?? []).filter((a) => /\.apk$/i.test(a.name));
  return (apks.find((a) => /^MURMUR\.apk$/i.test(a.name)) ?? apks.find((a) => /arm64/i.test(a.name)) ?? apks[0])?.browser_download_url ?? release.html_url;
}

/** What a version brings, in few words: the bold start of each point of its notes. */
export const headlines = (notes: string, limit = 4) =>
  [...notes.matchAll(/^\s*[-*]\s+\*\*(.+?)\*\*/gm)].slice(0, limit).map(([, title]) => title.replace(/[\s.:]+$/, ""));

/** The newer version found the last time: entering without signal, or before GitHub answers, already knows it. */
export function knownUpdate(): Release | undefined {
  try {
    const release = JSON.parse(localStorage.getItem(KNOWN) || "null") as Release | null;
    return release && isNewer(release.version, APP_VERSION) ? release : undefined;
  } catch {
    return undefined;
  }
}

interface UpdateState {
  release?: Release;
  /** 0–100 while it downloads. */
  percent?: number;
  /** The download that is already in the phone: only Android's installer is missing. */
  ready?: string;
}
let state: UpdateState = { release: knownUpdate() };
const listeners = new Set<() => void>();
const change = (next: Partial<UpdateState>) => {
  state = { ...state, ...next };
  listeners.forEach((tell) => tell());
};
const subscribe = (tell: () => void) => {
  listeners.add(tell);
  return () => void listeners.delete(tell);
};
/** The newer version, if there is one, and how its download goes: the same on entering, on Inicio and in Opciones. */
export const useUpdate = () => useSyncExternalStore(subscribe, () => state);

/**
 * Asks GitHub for the latest MURMUR. The release when it is newer than this install, null when this one is the
 * latest, undefined when there was no answer (no signal, or asked a moment ago): that does not count as asked.
 */
export async function checkForUpdate(now = Date.now(), force = false): Promise<Release | null | undefined> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), 12_000);
  try {
    const last = Number(localStorage.getItem(CHECKED) || 0);
    if (!force && now - last < UPDATE_EVERY_MS && now >= last) return undefined;
    const response = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: "application/vnd.github+json" },
      signal: limit.signal,
    });
    if (!response.ok) return undefined;
    const data = await response.json();
    const version = String(data.tag_name ?? "").replace(/^v/, "");
    const release = isNewer(version, APP_VERSION)
      ? { version, url: pickDownload(data), notes: String(data.body ?? "").slice(0, 4000), page: String(data.html_url ?? RELEASES_PAGE) }
      : null;
    localStorage.setItem(CHECKED, String(now));
    if (release) localStorage.setItem(KNOWN, JSON.stringify(release));
    else localStorage.removeItem(KNOWN);
    change({ release: release ?? undefined });
    return release;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

type Notify = (message: string, kind?: "info" | "success" | "error") => void;

/** Downloads the APK from GitHub and opens Android's installer. A second touch never downloads it twice. */
export async function installRelease(release: Release, notify: Notify) {
  if (state.percent !== undefined) return;
  change({ percent: 0 });
  const handle = await Audio.addListener("onUpdateProgress", (e) => change({ percent: Number(e.percent) || 0 }));
  try {
    await Audio.installUpdate({ url: release.url, reuse: state.ready === release.url });
    change({ ready: release.url });
    notify("Confirma en la ventana de Android.", "info");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "UPDATE_PERMISSION") change({ ready: release.url });
    // Signed with another key, or a download Android refused: the release page still works.
    if (code === "UPDATE_SIGNATURE" || !/\.apk$/i.test(release.url)) await Audio.openUpdate({ url: release.page }).catch(() => {});
    notify((error as Error).message || "No se pudo descargar la actualización.", "error");
  } finally {
    void handle.remove();
    change({ percent: undefined });
  }
}
