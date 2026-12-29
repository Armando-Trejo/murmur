import { useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import {
  animate,
  motion,
  useMotionValue,
  useReducedMotion,
  useTransform,
  type AnimationPlaybackControls,
} from "framer-motion";
import { motionMs, release, settle, settleCss } from "../core/motion";
import {
  dismissCommit,
  intentAxis,
  riseCommit,
  riseOpacity,
  trackVelocity,
  type Axis,
  type Sample,
} from "../core/gestures";
import { haptic } from "../core/haptics";
import { fitCover } from "../core/useFitCover";
import { PlayerClip, type ClipProps } from "./PlayerClip";

const center = (rect: DOMRect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
const visible = (rect: DOMRect) => rect.width > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight + 1;
/** Controls that own vertical drags (or scroll on their own): a pull never starts on them. */
const OWN_DRAG = "input,select,textarea,.seek-wrap,.drag-handle,.lyrics-scroller:not(.preview)";
/** The cover of the song on screen in the mini player (a swap briefly shows the outgoing one too). */
const miniCover = () =>
  document.querySelector<HTMLElement>(".mini-info .mini-track:not([data-leaving]) .cover") ??
  document.querySelector<HTMLElement>(".mini-info .cover");

/**
 * Swipe up on the mini player (useMiniRise): the player rises with the finger, its top edge where the
 * mini player's top edge was grabbed. The mirror of pulling it down to close.
 */
export type PlayerRiseHandle = {
  /**
   * The finger started lifting the player from the mini player, whose top edge is at `top` (px). False when
   * the player cannot follow (reduced motion, or still leaving): the caller then only opens it on release.
   */
  begin(top: number): boolean;
  /** Where the player's top edge is now (px from the top of the screen). */
  move(top: number): void;
  /** Finger lifted at `velocity` px/ms upward. True when the player opens: the caller then opens it. */
  release(velocity: number): boolean;
  /** The gesture was taken away (pointercancel): the player sinks back into the mini player. */
  cancel(): void;
};

/**
 * Keep the player exit bounded independently from queue reorder animations.
 * Pulling down from the header, or from anywhere while the player is scrolled to the top, carries the
 * whole panel with the finger; a long enough pull or a downward flick closes it, anything else springs back.
 */
export function PlayerLayer({ open, onDismiss, riseRef, clip, children }: {
  open: boolean;
  onDismiss?: () => void;
  /** Lets the mini player lift this layer with the finger (swipe up to open). */
  riseRef?: Ref<PlayerRiseHandle>;
  /** «Video de fondo»: the song's looping video, behind the controls. */
  clip?: ClipProps;
  children: ReactNode;
}) {
  const [present, setPresent] = useState(open);
  const presentNow = useRef(present);
  presentNow.current = present;
  const reduced = useReducedMotion();
  const element = useRef<HTMLDivElement>(null);
  const panelAnimation = useRef<Animation>();
  const artAnimation = useRef<Animation>();
  const y = useMotionValue(0);
  // The card recedes a little as it is pulled, anchored at its top edge (under the finger).
  const scale = useTransform(y, (offset) => (reduced ? 1 : 1 - Math.min(Math.max(offset, 0), 640) / 640 * 0.06));
  const travel = useRef<AnimationPlaybackControls>();
  const pull = useRef<{
    id: number; x: number; y: number; lock: Axis | "pending"; from: number; base: number; samples: Sample[];
  } | null>(null);
  /** Release speed (px/ms) when the finger closed the player, read by the exit. */
  const thrown = useRef<number | null>(null);
  const latestOpen = useRef(open);
  latestOpen.current = open;
  const stuck = useRef<number>();
  const clickBlock = useRef(0);
  /** Opacity while the finger lifts the player from the mini player (1 the rest of the time). */
  const fade = useMotionValue(1);
  const fadeTravel = useRef<AnimationPlaybackControls>();
  /** Lifted from the mini player: following the finger, on its way up, or sinking back (to `from`). */
  const rise = useRef<{ phase: "follow" | "opening" | "dropping"; from: number } | null>(null);
  /** Until this time (just after rising open) the panel stays at its top. */
  const riseGuard = useRef(0);
  /** Sends the lifted player the rest of the way up with the finger's momentum (px/ms upward). */
  const riseOpen = (velocity: number) => {
    const lifted = rise.current;
    if (!lifted) return;
    lifted.phase = "opening";
    travel.current?.stop();
    fadeTravel.current?.stop();
    const from = y.get();
    // Capped so even a hard flick lands on the top edge without overshooting past it.
    travel.current = animate(y, 0, {
      type: "spring", stiffness: 400, damping: 44, restDelta: 0.5,
      velocity: -Math.min(Math.max(velocity, 0) * 1000, from * 18),
      onComplete: () => {
        if (element.current) delete element.current.dataset.pulling;
      },
    });
    fadeTravel.current = animate(fade, 1, { duration: motionMs.feedback / 1000, ease: settle });
  };
  /** Not lifted far enough: back down into the mini player, fading, then gone. */
  const riseDrop = (velocity = 0) => {
    const lifted = rise.current;
    if (!lifted) return;
    lifted.phase = "dropping";
    travel.current?.stop();
    fadeTravel.current?.stop();
    clearTimeout(stuck.current);
    const finish = () => {
      if (rise.current !== lifted) return;
      rise.current = null;
      setPresent(false);
      y.jump(0);
      fade.jump(1);
    };
    if (reduced) {
      finish();
      return;
    }
    travel.current = animate(y, lifted.from, {
      type: "spring", stiffness: 480, damping: 42, restDelta: 1, velocity: -velocity * 1000, onComplete: finish,
    });
    fadeTravel.current = animate(fade, 0, { duration: motionMs.playerOut / 1000, ease: release });
  };
  useImperativeHandle(riseRef, () => ({
    begin(top) {
      if (reduced || latestOpen.current) return false;
      // Still leaving after a close: let it finish rather than catch it.
      if (presentNow.current && !rise.current) return false;
      travel.current?.stop();
      fadeTravel.current?.stop();
      clearTimeout(stuck.current);
      rise.current = { phase: "follow", from: top };
      y.jump(top);
      fade.jump(riseOpacity(0));
      if (!presentNow.current) setPresent(true);
      return true;
    },
    move(top) {
      const lifted = rise.current;
      if (lifted?.phase !== "follow") return;
      y.set(top);
      fade.set(riseOpacity(lifted.from - top));
    },
    release(velocity) {
      const lifted = rise.current;
      if (lifted?.phase !== "follow") return false;
      if (!riseCommit(lifted.from - y.get(), velocity, window.innerHeight)) {
        riseDrop(velocity);
        return false;
      }
      riseOpen(velocity);
      // If navigation is busy and the player does not open, never leave it hanging half-way up.
      clearTimeout(stuck.current);
      stuck.current = window.setTimeout(() => {
        if (!latestOpen.current && rise.current === lifted) riseDrop();
      }, 450);
      return true;
    },
    cancel() {
      if (rise.current?.phase === "follow") riseDrop();
    },
  }));
  const settleBack = (velocity = 0) => {
    const panel = element.current;
    travel.current?.stop();
    if (reduced || !panel) {
      y.jump(0);
      if (panel) delete panel.dataset.pulling;
      return;
    }
    travel.current = animate(y, 0, {
      type: "spring", stiffness: 480, damping: 40, velocity: velocity * 1000, restDelta: 0.5,
      onComplete: () => { delete panel.dataset.pulling; },
    });
  };
  useLayoutEffect(() => {
    if (open && !present) {
      setPresent(true);
      return;
    }
    const panel = element.current;
    if (!panel) return;
    panel.inert = !open;
    const lifted = rise.current;
    if (lifted) {
      if (!open) {
        // Mounted for the finger lifting it from the mini player: the gesture moves it. The cover takes its
        // fitted size now (useFitCover only runs once open), so nothing resizes on the way up.
        panel.dataset.pulling = "true";
        if (lifted.phase === "follow") fitCover(panel);
        return;
      }
      // Opened by the finger: already on its way up, no fade-in or cover flight. (Opened some other way
      // while still held: it goes up from where it is.)
      if (lifted.phase === "follow") riseOpen(0);
      rise.current = null;
      clearTimeout(stuck.current);
      // The upward swipe that opened it would carry on as a scroll; the player opens at its top, so a
      // pull down right away closes it instead of only scrolling back.
      riseGuard.current = performance.now() + 700;
      panel.scrollTop = 0;
      panel.dataset.atTop = "true";
      return;
    }
    const flung = open ? null : thrown.current;
    thrown.current = null;
    clearTimeout(stuck.current);
    if (open) {
      travel.current?.stop();
      y.jump(0);
      delete panel.dataset.pulling;
      panel.dataset.atTop = String(panel.scrollTop <= 0);
    }
    const from = panelAnimation.current ? Number(getComputedStyle(panel).opacity) : open ? 0 : 1;
    panelAnimation.current?.cancel();
    if (flung !== null) {
      // Thrown down: the panel keeps the finger's momentum and fades on its way out; no cover flight.
      const duration = reduced ? motionMs.reduced : motionMs.playerDismiss;
      panelAnimation.current = panel.animate(
        reduced ? [{ opacity: from }, { opacity: 0 }] : [{ opacity: from }, { opacity: from, offset: 0.4 }, { opacity: 0 }],
        { duration, easing: "linear", fill: "forwards" },
      );
      if (!reduced)
        travel.current = animate(y, window.innerHeight, {
          type: "spring", stiffness: 320, damping: 36, restDelta: 1, velocity: Math.max(flung, 0.6) * 1000,
        });
      const timeout = setTimeout(() => {
        travel.current?.stop();
        setPresent(false);
        y.jump(0);
      }, duration);
      return () => clearTimeout(timeout);
    }
    if (!open && (y.get() !== 0 || fade.get() !== 1)) {
      // Closed while still rising from the mini player: leave from the resting place, so the cover flight
      // measures the real spots.
      travel.current?.stop();
      fadeTravel.current?.stop();
      y.jump(0);
      fade.jump(1);
    }
    const cover = panel.querySelector<HTMLElement>(".ambient-cover");
    const inFlight = cover && artAnimation.current?.playState === "running"
      ? { transform: getComputedStyle(cover).transform }
      : undefined;
    artAnimation.current?.cancel();
    const duration = reduced ? motionMs.reduced : open ? motionMs.playerIn : motionMs.playerOut;
    // The backdrop turns opaque early so the travelling cover is seen the whole way, not faded.
    panelAnimation.current = panel.animate(
      open ? [{ opacity: from }, { opacity: 1, offset: 0.32 }, { opacity: 1 }] : [{ opacity: from }, { opacity: 1, offset: 0.55 }, { opacity: 0 }],
      { duration, easing: settleCss, fill: "forwards" },
    );
    const mini = miniCover();
    let frame = 0;
    // Start the morph a frame later: by then the cover has its fitted size (useFitCover),
    // so the end of the flight matches where the cover really rests (no jump at the end).
    const morph = () => {
      if (cover) cover.style.opacity = "";
      if (reduced || !cover || !mini) return;
      const end = cover.getBoundingClientRect();
      const start = mini.getBoundingClientRect();
      if (!visible(start) || !visible(end)) return;
      const deltaX = center(start).x - center(end).x;
      const deltaY = center(start).y - center(end).y;
      const anchor = { transform: `translate(${deltaX}px, ${deltaY}px) scale(${start.width / end.width})`, borderRadius: "28px" };
      const full = { transform: "none", borderRadius: "0px" };
      mini.style.visibility = "hidden"; // one object travelling, not two
      artAnimation.current = cover.animate(
        [inFlight ?? (open ? anchor : full), open ? full : anchor],
        { duration: duration * 1.1, easing: "cubic-bezier(0.2, 0.9, 0.22, 1.04)" },
      );
      artAnimation.current.finished.catch(() => {}).finally(() => { mini.style.visibility = ""; });
    };
    if (open) {
      // Hidden for the two frames before the flight starts, so it never flashes at its final spot.
      if (cover && mini && !reduced) cover.style.opacity = "0";
      frame = requestAnimationFrame(() => requestAnimationFrame(morph));
    } else morph();
    const timeout = !open ? setTimeout(() => setPresent(false), duration) : undefined;
    return () => { clearTimeout(timeout); cancelAnimationFrame(frame); if (cover) cover.style.opacity = ""; };
  }, [open, present, reduced]);
  useLayoutEffect(() => () => {
    panelAnimation.current?.cancel();
    artAnimation.current?.cancel();
    travel.current?.stop();
    fadeTravel.current?.stop();
    clearTimeout(stuck.current);
  }, []);
  return present ? (
    <motion.div
      ref={element}
      role="dialog"
      aria-modal={open ? true : undefined}
      aria-hidden={!open}
      aria-label="Reproductor"
      className="expanded-player"
      layoutScroll
      layoutRoot
      style={{ pointerEvents: open ? "auto" : "none", y, scale, originY: 0, opacity: fade }}
      onScroll={(event) => {
        if (performance.now() < riseGuard.current && event.currentTarget.scrollTop > 0) event.currentTarget.scrollTop = 0;
        // At the top a downward drag belongs to the pull (touch-action: pan-down), elsewhere to the scroll.
        event.currentTarget.dataset.atTop = String(event.currentTarget.scrollTop <= 0);
      }}
      onPointerDown={(event) => {
        const panel = element.current;
        if (!open || !onDismiss || !panel || !event.isPrimary || event.button !== 0) return;
        const target = event.target as HTMLElement;
        if (target.closest(OWN_DRAG)) return;
        if (!target.closest(".player-top") && panel.scrollTop > 0) return;
        pull.current = { id: event.pointerId, x: event.clientX, y: event.clientY, lock: "pending", from: 0, base: 0, samples: [] };
      }}
      onPointerMove={(event) => {
        const start = pull.current;
        const panel = element.current;
        if (!start || start.id !== event.pointerId || !panel) return;
        const dx = event.clientX - start.x;
        const dy = event.clientY - start.y;
        if (start.lock === "pending") {
          start.lock = intentAxis(dx, dy);
          if (start.lock === "pending") return;
          const caught = y.get();
          // Sideways belongs to the cover swipe, upward to the scroll (unless the panel is still settling).
          if (start.lock !== "y" || (dy < 0 && caught <= 0)) {
            pull.current = null;
            return;
          }
          travel.current?.stop();
          // Follow from here on, so the panel does not jump by the distance needed to read the intent.
          start.base = caught;
          start.from = dy;
          panel.setPointerCapture(event.pointerId);
          panel.dataset.pulling = "true";
        }
        if (start.lock !== "y") return;
        event.preventDefault();
        const offset = Math.max(0, start.base + (dy - start.from) * 0.86);
        y.set(offset);
        start.samples.push({ t: event.timeStamp, v: offset });
        if (start.samples.length > 8) start.samples.shift();
      }}
      onPointerUp={(event) => {
        const start = pull.current;
        pull.current = null;
        if (!start || start.id !== event.pointerId || start.lock !== "y") return;
        clickBlock.current = performance.now() + 400;
        const velocity = trackVelocity(start.samples, event.timeStamp);
        if (!dismissCommit(y.get(), velocity, window.innerHeight)) {
          settleBack(velocity);
          return;
        }
        thrown.current = Math.max(0, velocity);
        haptic();
        onDismiss?.();
        // If navigation is busy and the player stays open, never leave it hanging half-way down.
        clearTimeout(stuck.current);
        stuck.current = window.setTimeout(() => {
          if (!latestOpen.current) return;
          thrown.current = null;
          settleBack();
        }, 450);
      }}
      onPointerCancel={() => {
        if (pull.current?.lock === "y") settleBack();
        pull.current = null;
      }}
      onLostPointerCapture={(event) => {
        if (event.target !== event.currentTarget) return;
        if (pull.current?.lock === "y") settleBack();
        pull.current = null;
      }}
      onClickCapture={(event) => {
        // The release of a pull is not a tap on whatever button sat under the finger.
        if (performance.now() < clickBlock.current) {
          clickBlock.current = 0;
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {children}
      {clip && <PlayerClip {...clip} open={open} panel={element} />}
    </motion.div>
  ) : null;
}
