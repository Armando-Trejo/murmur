import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useReducedMotion } from "framer-motion";
import { Clapperboard } from "lucide-react";
import { useForeground } from "../core/foreground";
import { haptic } from "../core/haptics";
import { clipMode, onClipMode, setClipMode, type ClipMode } from "../core/loopClip";
import { Audio, isNative } from "../native";

const MODES: { value: ClipMode; label: ReactNode }[] = [
  { value: "always", label: "Siempre" },
  // On a narrow phone, or with large text, it takes two lines without splitting «Wi-Fi».
  { value: "wifi", label: <span>Solo con <span className="whole">Wi-Fi</span></span> },
  { value: "never", label: "Nunca" },
];

/** «Video de fondo»: when the big player may fetch a few silent seconds of the song's video. */
export function PlayerVideoSetting() {
  const mode = useSyncExternalStore(onClipMode, clipMode);
  const reduced = useReducedMotion();
  const front = useForeground();
  const [saving, setSaving] = useState(false);
  // Battery saver is switched outside the app, so it looks again when the person comes back.
  useEffect(() => {
    if (isNative && front) void Audio.networkState().then((net) => setSaving(!!net.saver)).catch(() => {});
  }, [front]);
  return (
    <>
      <div className="setting-label">
        <Clapperboard size={21} />
        <div>
          <strong>Video de fondo</strong>
          <p>
            Un fragmento del video de la canción se repite, sin sonido, en el reproductor.{" "}
            {reduced || saving
              ? `Tu teléfono ${reduced ? "tiene las animaciones apagadas" : "está ahorrando batería"}, así que por ahora verás la portada.`
              : "Con datos móviles suele gastar menos de 1\u00a0MB por canción nueva; las que viste hace poco no gastan otra vez."}
          </p>
        </div>
      </div>
      <div className="segmented player-video" role="group" aria-label="Video de fondo">
        {MODES.map(({ value, label }) => (
          <button key={value} className={mode === value ? "active" : ""} aria-pressed={mode === value}
            onClick={() => { haptic(); setClipMode(value); }}>
            {label}
          </button>
        ))}
      </div>
    </>
  );
}
