import { App as CapacitorApp } from "@capacitor/app";
import { useSyncExternalStore } from "react";

/**
 * Whether the app is on screen. The page alone does not know: with the phone locked the service wakes it in
 * short pulses (WebAwake.kt) and it then says it is visible, so what costs battery or data asks here.
 */
let active = true, listening = false;
const listeners = new Set<() => void>();
const tell = () => listeners.forEach((listener) => listener());
function listen() {
  if (listening) return;
  listening = true;
  document.addEventListener("visibilitychange", tell);
  const change = ({ isActive }: { isActive: boolean }) => { active = isActive !== false; tell(); };
  void CapacitorApp.addListener("appStateChange", change).catch(() => {});
  void CapacitorApp.getState().then(change).catch(() => {});
}

const subscribe = (listener: () => void) => {
  listen();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export const inForeground = () => active && document.visibilityState === "visible";
export const useForeground = () => useSyncExternalStore(subscribe, inForeground);
