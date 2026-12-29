import { useEffect, useState } from "react";
import { WifiOff } from "lucide-react";
import { Audio, isNative } from "../native";

const ready = (songs: number) =>
  !songs ? "Se van guardando conforme escuchas"
    : `Por ahora, ${songs === 1 ? "1 canción lista" : `${songs} canciones listas`}. Se suman más conforme escuchas.`;

/** Switch for «Seguir sin señal»: with the connection down, the phone goes on with songs it keeps whole. */
export function OfflineMusicSetting({ notify }: { notify: (message: string, kind?: "info" | "success" | "error") => void }) {
  const [enabled, setEnabled] = useState(true);
  /** How many are whole on this phone; unknown until it answers. */
  const [songs, setSongs] = useState<number>();
  useEffect(() => {
    if (!isNative) return;
    void Audio.getReserve().then((reserve) => { setEnabled(reserve.enabled); setSongs(reserve.songs); }).catch(() => {});
  }, []);
  const change = async (value: boolean) => {
    setEnabled(value);
    try {
      if (isNative) await Audio.setReserve({ enabled: value });
      if (value) notify("Sin señal, la música sigue con lo que ya está en este teléfono.", "success");
      else notify("Sin señal, la música esperará a que vuelva la conexión.");
    } catch {
      setEnabled(!value);
      notify("No se guardó el cambio. Inténtalo otra vez.", "error");
    }
  };
  return (
    <label className="glow-option">
      <WifiOff size={20} />
      <span>
        Seguir sin señal
        <small>Si se va la conexión, la música sigue con lo que más escuchas y ya está guardado en este teléfono.</small>
        {enabled && songs !== undefined && <small>{ready(songs)}</small>}
      </span>
      <input type="checkbox" checked={enabled} onChange={(e) => void change(e.target.checked)} />
    </label>
  );
}
