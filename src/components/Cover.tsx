import { useEffect, useRef, useState } from "react";
import { AudioLines } from "lucide-react";
import { bringPicture, coverSources, isLetterboxed, isMissingFrame, standIn, type ArtworkSize } from "../core/artwork";
import { insist } from "../core/insist";
import { watchSignal } from "../core/signal";
import type { ArtworkFrame } from "../core/types";

type CoverItem = { artworkUrl?: string; videoId?: string; customArtwork?: string; artworkFrame?: ArtworkFrame };

/** The user's framing of a cover: focal point, zoom, and fill or fit. */
export function frameStyle(frame?: ArtworkFrame): React.CSSProperties | undefined {
  if (!frame) return undefined;
  // Zoom crops inside the image itself (object-view-box), so a zoomed cover never spills out of
  // its square in a list row; the focal point decides where the crop sits.
  const hidden = Math.max(0, 1 - 1 / Math.max(1, frame.zoom)) * 100;
  const left = (hidden * frame.x) / 100;
  const top = (hidden * frame.y) / 100;
  return {
    objectFit: frame.fit,
    objectPosition: `${frame.x}% ${frame.y}%`,
    backgroundColor: frame.fit === "contain" ? "#0d0c11" : undefined,
    ...(hidden > 0.1 ? { objectViewBox: `inset(${top}% ${hidden - left}% ${hidden - top}% ${left}%)` } : {}),
  } as React.CSSProperties;
}

/**
 * Album/track artwork with ordered fallbacks. When every candidate fails (a flaky network or a
 * throttled CDN) it retries twice with a pause and again whenever the connection returns, instead
 * of leaving a permanent placeholder. A smaller copy shown for lack of signal, or because the one asked
 * for hangs, gives way to that one as soon as it comes. Until there is a picture (`data-seen`), the square
 * shows the MURMUR waves (see `img.cover` in v27.css).
 */
export function Cover({
  track,
  kind = 0,
  className = "",
  large = false,
  size,
}: {
  track?: CoverItem;
  kind?: number;
  className?: string;
  large?: boolean;
  /** small: list rows (~300 px source), medium: cards, large: the player. */
  size?: ArtworkSize;
}) {
  const candidates = coverSources(track, large ? "large" : size ?? "medium");
  const key = candidates.join("\n");
  const [attempt, setAttempt] = useState({ key: "", index: 0, retry: 0, lost: false });
  const current = attempt.key === key ? attempt : { key, index: 0, retry: 0, lost: false };
  const artwork = candidates[current.index];
  const picture = useRef<HTMLImageElement>(null);
  const show = (url: string, lost: boolean) => setAttempt({ key, index: candidates.indexOf(url), retry: current.retry, lost });
  useEffect(
    () => picture.current ? standIn(picture.current, candidates.slice(current.index + 1), (url) => show(url, true)) : undefined,
    [artwork, key, current.retry],
  );
  useEffect(() => {
    if (artwork || !candidates.length) return;
    const again = (retry: number) => setAttempt({ key, index: 0, retry, lost: false });
    const timer = current.retry < 2 ? setTimeout(() => again(current.retry + 1), 1600 * (current.retry + 1)) : undefined;
    const stop = watchSignal((online) => { if (online) again(0); });
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [artwork, key, current.retry, candidates.length]);
  useEffect(() => {
    if (!artwork || !current.lost) return;
    const gone = new AbortController();
    const better = async () => (await bringPicture(candidates.slice(0, current.index))) ?? Promise.reject(new Error("none"));
    const improve = (online: boolean) => {
      if (online) void insist(better, { pauses: [2000, 6000], signal: gone.signal }).then((url) => {
        if (!gone.signal.aborted) show(url, false);
      }).catch(() => {});
    };
    improve(navigator.onLine);
    const stop = watchSignal(improve);
    return () => {
      gone.abort();
      stop();
    };
  }, [artwork, key, current.lost]);
  const next = () => setAttempt({ key, index: current.index + 1, retry: current.retry, lost: current.lost || !navigator.onLine });
  if (!artwork)
    return (
      <div className={`cover art art-${kind % 4} ${className}`} aria-hidden="true">
        <div className="vinyl">
          <i />
          <i />
          <i />
          <b />
        </div>
        <AudioLines size={22} className="art-mark" />
      </div>
    );
  return (
    <img
      ref={picture}
      key={artwork + "#" + current.retry}
      className={"cover " + (isLetterboxed(artwork) ? "letterboxed " : "") + className}
      src={artwork}
      alt=""
      loading={large ? "eager" : "lazy"}
      decoding="async"
      draggable={false}
      style={frameStyle(track?.artworkFrame)}
      referrerPolicy="no-referrer"
      onError={next}
      onLoad={(event) => {
        if (isMissingFrame(artwork, event.currentTarget.naturalWidth) && current.index < candidates.length - 1) return next();
        event.currentTarget.dataset.seen = "";
      }}
    />
  );
}
