import { useEffect, useRef, useState, type CSSProperties } from "react";
import { accentInk } from "../core/appearance";
import { hexToHsv, hsvToHex, type Hsv } from "../core/colorMix";
import { haptic } from "../core/haptics";

/**
 * MURMUR's own colour picker (instead of the system's dialog): one strip for the colour and one for
 * how strong it is. The sample changes while the finger moves and the accent is saved on release.
 */
export function AccentMixer({ color, onPick }: { color: string; onPick: (color: string) => void }) {
  const [mix, setMix] = useState<Hsv>(() => hexToHsv(color));
  const latest = useRef(mix);
  const saved = useRef(color);
  useEffect(() => {
    // A preset was chosen meanwhile; what this picker saved itself is already in place.
    if (color === saved.current) return;
    saved.current = color;
    latest.current = hexToHsv(color);
    setMix(latest.current);
  }, [color]);
  const hex = hsvToHex(mix);
  const change = (part: Partial<Hsv>) => {
    // Bright enough to read on black, whatever the colour was before.
    latest.current = { ...latest.current, ...part, v: Math.max(0.92, latest.current.v) };
    setMix(latest.current);
  };
  const commit = () => {
    const next = hsvToHex(latest.current);
    if (next === saved.current) return;
    saved.current = next;
    haptic("confirm");
    onPick(next);
  };
  const ends = { onPointerUp: commit, onKeyUp: commit, onBlur: commit };
  return (
    <div className="accent-mixer">
      <span className="accent-sample" style={{ background: hex, color: accentInk(hex) }} aria-hidden="true">Aa</span>
      <div>
        <label>
          Color
          <input type="range" className="hue" min="0" max="359" step="1" value={Math.round(mix.h)} aria-valuetext={hex}
            style={{ "--thumb": hsvToHex({ h: mix.h, s: 1, v: 1 }) } as CSSProperties}
            onChange={(event) => change({ h: Number(event.target.value), ...(latest.current.s < 0.08 ? { s: 0.45 } : {}) })} {...ends} />
        </label>
        <label>
          Intensidad
          <input type="range" min="0" max="100" step="1" value={Math.round(mix.s * 100)}
            style={{ "--thumb": hex, "--full": hsvToHex({ h: mix.h, s: 1, v: 1 }) } as CSSProperties}
            onChange={(event) => change({ s: Number(event.target.value) / 100 })} {...ends} />
        </label>
      </div>
    </div>
  );
}
