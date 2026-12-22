import { motion } from "framer-motion";
import { Check, Download, LoaderCircle, RotateCw, Square, Trash2, WifiOff } from "lucide-react";
import {
  cancelDownloads, dismissFailed, downloadStatus, retryFailed, useDownloads, waitForWifi, type DownloadsState,
} from "../core/downloads";
import { haptic } from "../core/haptics";
import type { QueueItem } from "../core/types";

export const songsText = (n: number) => (n === 1 ? "1 canción" : `${n.toLocaleString("es")} canciones`);
const holdText = (hold?: DownloadsState["hold"]) =>
  hold === "offline" ? "Sin conexión: sigue sola al volver la señal" : hold === "wifi" ? "Esperando Wi-Fi" : "";

interface CollectionProps {
  tracks: QueueItem[];
  onPhone: (id: string) => boolean;
  noun: string;
}

/** The playlist's or album's download: tap to download, to stop, or to free the space. */
export function CollectionDownloadButton({ tracks, onPhone, noun, onDownload, onRemove }: CollectionProps & {
  onDownload: () => void;
  onRemove: () => void;
}) {
  const downloads = useDownloads();
  const { total, ready, pending, complete } = downloadStatus(tracks, onPhone, downloads);
  const label = pending ? `Detener la descarga, ${ready} de ${total}`
    : complete ? `Quitar la descarga de este ${noun === "álbum" ? "álbum" : "playlist"}`.replace("este playlist", "esta playlist")
      : ready ? `Descargar las ${total - ready} que faltan` : `Descargar ${noun === "álbum" ? "el álbum" : "la playlist"}`;
  const turn = 2 * Math.PI * 24;
  return (
    <motion.button
      whileTap={{ scale: 0.9 }}
      className={"icon-button round-action download-action" + (complete ? " is-ready" : pending ? " is-busy" : "")}
      aria-label={label}
      disabled={!total}
      onClick={() => {
        haptic();
        if (pending) void cancelDownloads(tracks.map((t) => t.id));
        else if (complete) onRemove();
        else onDownload();
      }}
    >
      {pending > 0 && (
        <svg className="download-ring" viewBox="0 0 52 52" aria-hidden="true">
          <circle cx="26" cy="26" r="24" />
          <circle cx="26" cy="26" r="24" className="download-ring-done" strokeDasharray={turn}
            strokeDashoffset={turn * (1 - Math.max(0.04, ready / total))} />
        </svg>
      )}
      {pending ? <Square size={15} fill="currentColor" /> : complete ? <Check size={22} strokeWidth={2.6} /> : <Download size={21} />}
    </motion.button>
  );
}

/** One line under the actions: how it goes, in words. */
export function CollectionDownloadLine({ tracks, onPhone }: Omit<CollectionProps, "noun">) {
  const downloads = useDownloads();
  const { total, ready, pending, missed, complete } = downloadStatus(tracks, onPhone, downloads);
  if (!total || (!ready && !pending && !missed)) return null;
  return (
    <p className="download-line" role="status">
      {pending ? (
        downloads.hold ? <><WifiOff size={15} />{holdText(downloads.hold)}{downloads.hold === "wifi" && <button onClick={() => void waitForWifi(false)}>Usar datos</button>}</> : <>Descargando · {ready} de {total} en el teléfono</>
      ) : complete ? (
        <><Check size={15} />Descargada: suena sin conexión</>
      ) : (
        <>
          {missed ? `${songsText(missed)} sin descargar` : `${ready} de ${total} en el teléfono`}
          {missed > 0 && <button onClick={() => void retryFailed(tracks.map((t) => t.id))}><RotateCw size={14} />Reintentar</button>}
        </>
      )}
    </p>
  );
}

/** What is downloading, at the top of Descargas. */
export function DownloadsCard() {
  const downloads = useDownloads();
  const failed = [...downloads.songs.values()].filter((phase) => phase === "failed").length;
  const busy = downloads.songs.size > failed;
  if (!busy && !failed) return null;
  return (
    <section className="downloads-card" aria-label="Descargas en curso">
      {busy && (
        <div className={"downloads-row" + (downloads.hold ? " is-held" : "")}>
          {downloads.hold ? <WifiOff size={20} /> : <LoaderCircle size={20} className="download-spin" />}
          <span>
            <strong>{downloads.hold ? `${downloads.done} de ${downloads.total} listas` : `Descargando ${Math.min(downloads.done + 1, downloads.total)} de ${downloads.total}`}</strong>
            <small>{holdText(downloads.hold) || downloads.title}</small>
          </span>
          {downloads.hold === "wifi" && <button onClick={() => void waitForWifi(false)}>Usar datos</button>}
          <button className={downloads.hold === "wifi" ? "quiet" : undefined} onClick={() => void cancelDownloads()}>Detener</button>
          <i className="downloads-bar"><i style={{ transform: `scaleX(${downloads.total ? downloads.done / downloads.total : 0})` }} /></i>
        </div>
      )}
      {failed > 0 && !busy && (
        <div className="downloads-row">
          <RotateCw size={20} />
          <span><strong>{songsText(failed)} sin descargar</strong><small>YouTube no las entregó o no están ahí.</small></span>
          <button onClick={() => void retryFailed()}>Reintentar</button>
          <button className="quiet" onClick={dismissFailed}>Ocultar</button>
        </div>
      )}
    </section>
  );
}

/** Next to a song: on the phone, or on its way. */
export function DownloadMark({ id, ready }: { id: string; ready: boolean }) {
  const phase = useDownloads().songs.get(id);
  if (ready) return <Check size={13} strokeWidth={3} className="download-mark" aria-label="Descargada" />;
  if (phase === "active") return <LoaderCircle size={12} className="download-mark download-spin" aria-label="Descargando" />;
  return null;
}

/** The song menu's entry, for songs of any platform. */
export function SongDownloadAction({ track, ready, onDownload, onRemove }: { track: QueueItem; ready: boolean; onDownload: () => void; onRemove: () => void }) {
  const phase = useDownloads().songs.get(track.id);
  const busy = !ready && (phase === "waiting" || phase === "active");
  return (
    <button className="sheet-action" onClick={ready || busy ? onRemove : onDownload}>
      {busy ? <Square size={20} /> : ready ? <Trash2 size={20} /> : <Download size={20} />}
      {busy ? "Detener descarga" : ready ? "Quitar descarga del teléfono" : phase === "failed" ? "Reintentar descarga" : "Descargar para escuchar sin conexión"}
    </button>
  );
}
