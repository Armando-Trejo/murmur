import { useSyncExternalStore } from "react";
import { Auth, isNative } from "../native";
import { syncSpotifyLibrary } from "./SpotifyLibrary";
import { importYouTubeLibrary } from "./YouTubeLibrary";

/**
 * Connecting YouTube Music and Spotify, in one place: the welcome and Opciones share it. The work
 * lives here and not in a screen, so leaving the welcome does not cut an import short.
 */
export type Service = "youtube" | "spotify";
export interface AccountWork {
  /** `waiting`: Spotify's page is open in the browser and has not answered yet. */
  phase: "idle" | "opening" | "waiting" | "importing" | "done" | "error";
  /** What to tell the person right now. */
  note: string;
}
type Notify = (message: string, kind?: "info" | "success" | "error") => void;

const idle: AccountWork = { phase: "idle", note: "" };
let work: Record<Service, AccountWork> = { youtube: idle, spotify: idle };
const listeners = new Set<() => void>();
const running: Partial<Record<Service, Promise<void>>> = {};
let refresh: () => Promise<unknown> = async () => {};

function set(service: Service, phase: AccountWork["phase"], note = "") {
  work = { ...work, [service]: { phase, note } };
  listeners.forEach((listener) => listener());
}
export const accountWork = (service: Service) => work[service];
export const useAccountWork = (service: Service) =>
  useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => work[service],
    () => work[service],
  );
/** The app re-reads the connection state after every step, so no screen shows an old one. */
export const onAccountsChanged = (task: () => Promise<unknown>) => { refresh = task; };
const settleStatus = () => refresh().catch(() => {});

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Brings playlists and songs. Asking twice while it runs is the same import. */
export function importAccount(service: Service, notify: Notify): Promise<void> {
  return (running[service] ??= (async () => {
    const progress = (note: string) => set(service, "importing", note);
    progress("Trayendo tus playlists…");
    try {
      if (service === "youtube") {
        const result = await importYouTubeLibrary(progress);
        const brought = `${plural(result.imported, "playlist", "playlists")} y ${plural(result.tracks, "canción", "canciones")}`;
        set(service, "done", result.imported ? brought : "Sin playlists por traer");
        notify(
          result.imported
            ? `YouTube Music: ${brought}.${result.unavailable.length ? ` ${plural(result.unavailable.length, "lista no dio acceso", "listas no dieron acceso")}.` : ""}`
            : "YouTube Music conectado. No encontré playlists por traer.",
          result.imported ? "success" : "info",
        );
      } else {
        const result = await syncSpotifyLibrary(progress);
        const brought = `${plural(result.playlists, "playlist", "playlists")} y ${plural(result.tracks, "canción", "canciones")}`;
        set(service, "done", brought);
        notify(
          `Spotify: ${brought}.${result.unavailable.length ? ` ${plural(result.unavailable.length, "lista no dio acceso; lo que ya tenías se conserva", "listas no dieron acceso; lo que ya tenías se conserva")}.` : ""}${result.topUnavailable ? " Spotify no permitió consultar tus favoritos de escucha." : ""}`,
          result.unavailable.length ? "info" : "success",
        );
      }
    } catch (error) {
      const message = (error as Error).message || "No se pudieron traer tus playlists. Reintenta.";
      set(service, "error", message);
      notify(message, "error");
    } finally {
      delete running[service];
      await settleStatus();
    }
  })());
}

/** Signs in and brings the library. Rejects nothing: what went wrong stays in the note. */
export async function connectYouTube(notify: Notify) {
  set("youtube", "opening", "Abriendo YouTube Music…");
  try {
    if (!isNative) throw new Error("Conecta tus cuentas desde el APK de Android.");
    await Auth.login({ provider: "youtube" });
  } catch (error) {
    const message = (error as Error).message || "No se pudo conectar YouTube Music.";
    // Closing the window is a decision, not a failure.
    if (/cancelado/i.test(message)) { set("youtube", "idle"); return; }
    set("youtube", "error", message);
    notify(message, "error");
    return;
  }
  await settleStatus();
  await importAccount("youtube", notify);
}

/** Opens Spotify's permission page; the answer arrives later through `spotifyAnswered`. */
export async function connectSpotify(clientId: string, notify: Notify) {
  set("spotify", "opening", "Abriendo Spotify…");
  try {
    if (!isNative) throw new Error("Conecta tus cuentas desde el APK de Android.");
    await Auth.oauthLogin({ clientId });
    // A very quick answer can arrive before this line.
    if (work.spotify.phase === "opening") set("spotify", "waiting", "Acepta en Spotify y vuelve a MURMUR");
  } catch (error) {
    const message = (error as Error).message || "No se pudo abrir Spotify.";
    set("spotify", "error", message);
    notify(message, "error");
  }
}
export async function spotifyAnswered(verified: boolean, notify: Notify) {
  await settleStatus();
  if (verified) await importAccount("spotify", notify);
}
/** The native side only reports the message; it belongs to Spotify when Spotify was being asked. */
export function authFailed(message: string) {
  if (work.spotify.phase === "waiting" || work.spotify.phase === "opening") set("spotify", "error", message);
}
/** Signing out leaves nothing to say. */
export const forgetWork = (service: Service) => set(service, "idle");
