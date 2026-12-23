import { useEffect, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { Pause, Play, RefreshCw } from "lucide-react";
import type { QueueItem } from "../core/types";
import { settle } from "../core/motion";
import { Cover } from "./Cover";
import { MarqueeTitle } from "./MarqueeTitle";

/**
 * The player's header. It stays on top while scrolling to the lyrics and the queue; once the controls have
 * left the screen it turns into the song (cover, title) with its play button, so neither is ever far away.
 */
export function PlayerTop({ track, playing, loading, disabled, onToggle, children }: {
  track: QueueItem;
  playing: boolean;
  loading: boolean;
  disabled?: boolean;
  onToggle: () => void;
  /** Close button, where it plays from, and the actions: the header at rest. */
  children: ReactNode;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const reduced = useReducedMotion();
  useEffect(() => {
    const root = bar.current?.closest(".expanded-player");
    const controls = root?.querySelector(".transport");
    if (!root || !controls) return;
    const watch = new IntersectionObserver(([entry]) => {
      // Only when they left over the top edge, not while the player is still rising from below.
      setAway(!entry.isIntersecting && entry.boundingClientRect.bottom < (entry.rootBounds?.top ?? 0) + 80);
    }, { root, rootMargin: "-64px 0px 0px 0px" });
    watch.observe(controls);
    // On wide screens the controls never leave: the header only needs its background once something passes under it.
    const scrolled = () => bar.current?.toggleAttribute("data-scrolled", root.scrollTop > 24);
    scrolled();
    root.addEventListener("scroll", scrolled, { passive: true });
    return () => { watch.disconnect(); root.removeEventListener("scroll", scrolled); };
  }, []);
  return (
    <div className="player-top" ref={bar} data-compact={away || undefined}>
      {children}
      <AnimatePresence>
        {away && (
          <motion.div className="player-top-song"
            initial={{ opacity: 0, y: reduced ? 0 : 8 }} animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: reduced ? 0 : 8, transition: { duration: 0.12 } }}
            transition={{ duration: 0.22, ease: settle }}>
            <button className="player-top-track" aria-label={"Volver a los controles de " + track.title}
              onClick={() => bar.current?.closest(".expanded-player")?.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" })}>
              <Cover track={track} size="small" />
              <span>
                <strong><MarqueeTitle text={track.title} /></strong>
                <small>{track.artist}</small>
              </span>
            </button>
            <button className="player-top-play" disabled={disabled} aria-label={playing || loading ? "Pausar canción" : "Reproducir canción"} onClick={onToggle}>
              {loading ? <RefreshCw className="spin" size={20} />
                : playing ? <Pause size={20} fill="currentColor" /> : <Play size={20} fill="currentColor" />}
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
