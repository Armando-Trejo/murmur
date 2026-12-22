import { useEffect, useState } from "react";
import { db } from "../core/db";
import {
  validAccent,
  applyAppearance,
  DEFAULT_ACCENT,
  accentInk,
} from "../core/appearance";
import { AnimatePresence } from "framer-motion";
import { AccentMixer } from "./AccentMixer";
import { Unfold } from "./Unfold";
import { Plus, ShieldCheck, Palette, Sparkles, Check, Lock, Hand, Volume2 } from "lucide-react";
import { Audio, isNative } from "../native";

/** On by default (native side); the switch only reflects and changes the stored native preference. */
function useLockVisualizer() {
  const [enabled, setEnabled] = useState(true);
  useEffect(() => {
    if (!isNative) return;
    let live = true;
    try {
      void Audio.getLockVisualizer().then((state) => live && setEnabled(state.enabled)).catch(() => {});
    } catch {
      /* older native build */
    }
    return () => {
      live = false;
    };
  }, []);
  const change = async (value: boolean) => {
    setEnabled(value);
    if (isNative) await Audio.setLockVisualizer({ enabled: value });
  };
  return { enabled, change };
}
/** On by default: every song at the same level. */
function useEvenVolume() {
  const [enabled, setEnabled] = useState(true);
  useEffect(() => {
    if (!isNative) return;
    let live = true;
    void Audio.getEvenVolume().then((state) => live && setEnabled(state.enabled)).catch(() => {});
    return () => { live = false; };
  }, []);
  const change = async (value: boolean) => {
    setEnabled(value);
    if (isNative) await Audio.setEvenVolume({ enabled: value });
  };
  return { enabled, change };
}
/** Off by default: the music screen's seek bar can be locked so a pocket touch never moves the song. */
function useSeekLock() {
  const [locked, setLocked] = useState(false);
  useEffect(() => {
    if (!isNative) return;
    let live = true;
    void Audio.getVisualSeekLock().then((state) => live && setLocked(state.locked)).catch(() => {});
    return () => { live = false; };
  }, []);
  const change = async (value: boolean) => {
    setLocked(value);
    if (isNative) await Audio.setVisualSeekLock({ locked: value });
  };
  return { locked, change };
}
/** On by default: with the phone locked and in a pocket, touches never move the song. */
function usePocketGuard() {
  const [enabled, setEnabled] = useState(true);
  useEffect(() => {
    if (!isNative) return;
    let live = true;
    void Audio.getPocketGuard().then((state) => live && setEnabled(state.enabled)).catch(() => {});
    return () => { live = false; };
  }, []);
  const change = async (value: boolean) => {
    setEnabled(value);
    if (isNative) await Audio.setPocketGuard({ enabled: value });
  };
  return { enabled, change };
}
export function useAppearance() {
  const [accent, setAccent] = useState(() =>
    validAccent(localStorage.getItem("murmur.accent")),
  );
  const [glows, setGlows] = useState(
    () => localStorage.getItem("murmur.glows") !== "false",
  );
  useEffect(() => {
    let live = true;
    void db.settings
      .bulkGet(["appearance.accent", "appearance.glows"])
      .then(([color, glow]) => {
        if (live) {
          if (color) setAccent(validAccent(color.value));
          if (glow) setGlows(glow.value !== false);
        }
      });
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    applyAppearance(accent, glows);
  }, [accent, glows]);
  const choose = async (color: string) => {
    const next = validAccent(color);
    setAccent(next);
    localStorage.setItem("murmur.accent", next);
    await db.settings.put({ key: "appearance.accent", value: next });
  };
  const toggle = async (value: boolean) => {
    setGlows(value);
    localStorage.setItem("murmur.glows", String(value));
    await db.settings.put({ key: "appearance.glows", value });
  };
  return { accent, glows, choose, toggle };
}
const PRESETS = [
  ["Amatista", DEFAULT_ACCENT],
  ["Menta", "#7BE2BB"],
  ["Ámbar", "#F9C66C"],
  ["Rosa", "#F49CC8"],
  ["Azul", "#8CBFFF"],
  ["Blanco", "#FFFFFF"],
] as const;
export function AppearanceSettings({
  appearance,
  notify,
}: {
  appearance: ReturnType<typeof useAppearance>;
  notify: (message: string, kind?: "info" | "success" | "error") => void;
}) {
  const [mixing, setMixing] = useState(false);
  const own = !PRESETS.some(([, color]) => color === appearance.accent);
  const lock = useLockVisualizer();
  const seekLock = useSeekLock();
  const evenVolume = useEvenVolume();
  const pocket = usePocketGuard();
  const save = async (color: string) => {
    try {
      await appearance.choose(color);
      notify("Acento guardado.", "success");
    } catch {
      notify("No se pudo guardar el acento. Reintenta.", "error");
    }
  };
  return (
    <section
      className="appearance-settings"
      aria-labelledby="appearance-heading"
    >
      <div className="section-heading">
        <h2 id="appearance-heading">
          <Palette size={20} /> Tu acento
        </h2>
      </div>
      <p className="help-copy">
        Color para controles, detalles y luz ambiental. Las carátulas mantienen
        sus colores.
      </p>
      <div
        className="accent-presets"
        role="group"
        aria-label="Colores de acento"
      >
        {PRESETS.map(([name, color]) => (
          <button
            key={name}
            className="accent-swatch"
            aria-label={name}
            aria-pressed={appearance.accent === color}
            style={{ background: color, color: accentInk(color) }}
            onClick={() => void save(color)}
          >
            {appearance.accent === color && <Check size={20} />}
          </button>
        ))}
        <button
          className="accent-swatch accent-more"
          aria-label="Otro color"
          aria-expanded={mixing}
          aria-pressed={own}
          onClick={() => setMixing(!mixing)}
        >
          {own ? <Check size={20} /> : <Plus size={20} />}
        </button>
      </div>
      <AnimatePresence initial={false}>
        {mixing && (
          <Unfold key="mix">
            <AccentMixer color={appearance.accent} onPick={(color) => void save(color)} />
          </Unfold>
        )}
      </AnimatePresence>
      <label className="glow-option">
        <Sparkles size={20} />
        <span>
          Luz ambiental
          <small>Un resplandor suave en el arte y el reproductor</small>
        </span>
        <input
          type="checkbox"
          checked={appearance.glows}
          onChange={(event) =>
            void appearance
              .toggle(event.target.checked)
              .catch(() =>
                notify("No se pudo guardar la luz ambiental.", "error"),
              )
          }
        />
      </label>
      <label className="glow-option">
        <Lock size={20} />
        <span>
          Pantalla musical al bloquear
          <small>Si bloqueas el teléfono mientras suena música, la carátula y el visualizador quedan en la pantalla de bloqueo</small>
        </span>
        <input
          type="checkbox"
          checked={lock.enabled}
          onChange={(event) =>
            void lock
              .change(event.target.checked)
              .catch(() => notify("No se pudo guardar el ajuste de bloqueo.", "error"))
          }
        />
      </label>
      <label className="glow-option">
        <Volume2 size={20} />
        <span>
          Volumen parejo
          <small>Todas las canciones suenan al mismo nivel, como en YouTube Music y Spotify: las muy fuertes bajan y las bajitas suben</small>
        </span>
        <input
          type="checkbox"
          checked={evenVolume.enabled}
          onChange={(event) =>
            void evenVolume
              .change(event.target.checked)
              .catch(() => notify("No se pudo guardar el volumen parejo.", "error"))
          }
        />
      </label>
      <label className="glow-option">
        <ShieldCheck size={20} />
        <span>
          Protección de bolsillo
          <small>Con el teléfono bloqueado, los botones se abren deslizando y no responden mientras algo tapa la pantalla. Los audífonos funcionan igual</small>
        </span>
        <input
          type="checkbox"
          checked={pocket.enabled}
          onChange={(event) =>
            void pocket
              .change(event.target.checked)
              .catch(() => notify("No se pudo guardar la protección de bolsillo.", "error"))
          }
        />
      </label>
      <label className="glow-option">
        <Hand size={20} />
        <span>
          Bloquear la barra en la pantalla musical
          <small>La barra solo muestra el avance, aunque los botones estén abiertos</small>
        </span>
        <input
          type="checkbox"
          checked={seekLock.locked}
          onChange={(event) =>
            void seekLock
              .change(event.target.checked)
              .catch(() => notify("No se pudo guardar el ajuste de la barra.", "error"))
          }
        />
      </label>
    </section>
  );
}
