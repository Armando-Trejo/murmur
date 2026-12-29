import type { CSSProperties } from "react";
import { motion, useReducedMotion, type MotionStyle } from "framer-motion";
import { ArrowUpRight, ChevronDown, Maximize2, Pause, Play, RefreshCw, SkipBack, SkipForward } from "lucide-react";
import type { LyricsResult } from "../core/DiscoveryEngine";
import type { QueueItem } from "../core/types";
import { release, settle } from "../core/motion";
import { Cover } from "./Cover";
import { SeekBar } from "./SeekBar";
import { SyncedLyrics } from "./SyncedLyrics";

/** What is known of the current song's lyrics: undefined while they are being looked for. */
export type LyricsLook = { result?: LyricsResult; failed?: boolean } | undefined;

const NO_SIGNAL = "La letra aparece cuando vuelva la señal.";
const toned = (tone?: string) => (tone ? ({ "--tone": tone } as CSSProperties & MotionStyle) : undefined);

/**
 * The lyrics inside the player: a short window (three or four lines) that moves with the song. It never takes
 * the finger: a swipe over it goes on to the queue, right below. A tap opens the whole lyrics.
 */
export function LyricsCard({ look, offline, position, tone, onExpand, onRetry, geniusUrl, onGenius }: {
  look: LyricsLook;
  offline?: boolean;
  position: number;
  tone?: string;
  onExpand: () => void;
  onRetry: () => void;
  geniusUrl: string;
  /** Opens Genius inside the app; without it, the link opens on its own. */
  onGenius?: () => void;
}) {
  const timed = look?.result?.timed ?? [];
  const plain = look?.result?.plain;
  const has = timed.length > 0 || !!plain;
  if (look && !has) return (
    <section className="lyrics-card is-empty" aria-label="Letra" style={toned(tone)}>
      <p role="status">{look.failed ? offline ? NO_SIGNAL : "No se pudo cargar la letra."
        : look.result?.instrumental ? "Esta canción es instrumental." : "Esta versión no tiene letra."}</p>
      {look.failed ? !offline && <button className="text-button" onClick={onRetry}>Reintentar</button>
        : !look.result?.instrumental && <a className="text-button" href={geniusUrl} target="_blank" rel="noopener noreferrer"
          onClick={(event) => { if (onGenius) { event.preventDefault(); onGenius(); } }}>
          Buscar en Genius <ArrowUpRight size={15} aria-hidden="true" />
        </a>}
    </section>
  );
  return (
    <section className="lyrics-card" aria-labelledby="lyrics-heading" style={toned(tone)}>
      <header>
        <h2 id="lyrics-heading">Letra</h2>
        {has && <button className="icon-button" aria-label="Ver la letra completa" onClick={onExpand}><Maximize2 size={18} /></button>}
      </header>
      {timed.length ? <div className="lyrics-window" onClick={onExpand}><SyncedLyrics lines={timed} position={position} preview /></div>
        : plain ? <button className="lyrics-plain-preview" onClick={onExpand} aria-label="Ver la letra completa">{plain}</button>
        : <div className="lyrics-loading" role="status" aria-label="Buscando letra">
            <span className="skeleton" /><span className="skeleton" /><span className="skeleton" />
          </div>}
    </section>
  );
}

/** The whole lyrics on their own screen, with the song's controls at hand. */
export function LyricsScreen({ track, look, offline, position, duration, playing, loading, tone, locked, onSeek, onToggle, onPrevious, onNext, onClose, onError }: {
  track: QueueItem;
  look: LyricsLook;
  offline?: boolean;
  position: number;
  duration: number;
  playing: boolean;
  loading: boolean;
  tone?: string;
  locked?: boolean;
  onSeek: (seconds: number) => void;
  onToggle: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const reduced = useReducedMotion();
  const timed = look?.result?.timed ?? [];
  const id = track.queueId || track.id;
  return (
    <motion.div className="lyrics-screen" role="dialog" aria-modal="true" aria-label={"Letra de " + track.title} style={toned(tone)}
      initial={{ opacity: 0, y: reduced ? 0 : 48 }} animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: reduced ? 0 : 48, transition: { duration: 0.18, ease: release } }}
      transition={{ duration: 0.34, ease: settle }}>
      <header>
        <Cover track={track} size="small" />
        <span><strong>{track.title}</strong><small>{track.artist}</small></span>
        <button className="icon-button" aria-label="Cerrar letra" onClick={onClose}><ChevronDown /></button>
      </header>
      <div className="lyrics-screen-body">
        {timed.length ? <SyncedLyrics key={id} lines={timed} position={position} onSeek={onSeek} />
          : look?.result?.plain ? <p className="lyrics-plain" tabIndex={0}>{look.result.plain}</p>
          : !look ? <div className="lyrics-loading" role="status" aria-label="Buscando letra">
              <span className="skeleton" /><span className="skeleton" /><span className="skeleton" />
            </div>
          : <p className="lyrics-none" role="status">{look.failed ? offline ? NO_SIGNAL : "No se pudo cargar la letra."
              : look.result?.instrumental ? "Esta canción es instrumental." : "Esta versión no tiene letra."}</p>}
      </div>
      <footer>
        <SeekBar key={id} position={position} duration={duration} playing={playing} onError={onError} locked={!!locked} />
        <div className="lyrics-screen-controls">
          <button className="icon-button" aria-label="Canción anterior" onClick={onPrevious}><SkipBack size={25} fill="currentColor" /></button>
          <button className="play-main" aria-label={playing || loading ? "Pausar canción" : "Reproducir canción"} onClick={onToggle}>
            {loading ? <RefreshCw className="spin" size={24} /> : playing ? <Pause size={25} fill="currentColor" /> : <Play size={25} fill="currentColor" />}
          </button>
          <button className="icon-button" aria-label="Canción siguiente" onClick={onNext}><SkipForward size={25} fill="currentColor" /></button>
        </div>
      </footer>
    </motion.div>
  );
}
