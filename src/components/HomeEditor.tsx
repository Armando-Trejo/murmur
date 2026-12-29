import { useEffect, useRef } from "react";
import { PresenceContext, Reorder, useDragControls, useReducedMotion } from "framer-motion";
import { Check, GripVertical } from "lucide-react";
import { haptic } from "../core/haptics";
import { HOME_PRESETS, SECTION_INFO, setHomeLayout, toggleSection, useHomeLayout, withChange, withPreset,
  type HomeCards, type HomeLayout, type HomePreset, type HomeSection, type MixTaste } from "../core/homeLayout";

const CARDS: [HomeCards, string][] = [["rail", "En fila"], ["large", "Grandes"], ["medium", "Medianas"]];
const MIXES: [MixTaste, string][] = [["known", "Conocidas"], ["balanced", "Equilibrado"], ["new", "Más nuevas"]];
/** Miniature of each look: b banner, r row, s squares, g grid of covers, t two-column shortcuts, l list. */
const SKETCH: Record<HomePreset | "own", string> = { murmur: "brs", ytmusic: "gl", spotify: "ts", simple: "tl", own: "srl" };

function Row({ id, layout, onMove }: { id: HomeSection; layout: HomeLayout; onMove: (step: number) => void }) {
  const controls = useDragControls();
  const shown = !layout.hidden.includes(id);
  const { name, hint } = SECTION_INFO[id];
  return (
    <Reorder.Item value={id} dragListener={false} dragControls={controls} className={"home-row" + (shown ? "" : " is-off")}
      whileDrag={{ scale: 1.02, zIndex: 2 }}>
      <button className="home-grip" aria-label={`Mover ${name}. Usa las flechas arriba y abajo`}
        onPointerDown={(event) => { haptic(); controls.start(event); }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
          event.preventDefault();
          onMove(event.key === "ArrowUp" ? -1 : 1);
        }}>
        <GripVertical size={20} />
      </button>
      <label>
        <span><b>{name}</b><small>{hint}</small></span>
        <input type="checkbox" role="switch" checked={shown} aria-label={"Mostrar " + name}
          onChange={() => { haptic(); setHomeLayout(toggleSection(layout, id)); }} />
      </label>
    </Reorder.Item>
  );
}

function Choice<T extends string>({ title, options, value, onChange }: { title: string; options: [T, string][]; value: T; onChange: (value: T) => void }) {
  return (
    <div className="home-choice" role="group" aria-label={title}>
      <h3>{title}</h3>
      <div>
        {options.map(([key, name]) => (
          <button key={key} aria-pressed={value === key} onClick={() => { haptic(); onChange(key); }}>{name}</button>
        ))}
      </div>
    </div>
  );
}

/** «Editar inicio»: a ready-made look or your own order. Every change is saved and seen at once. */
export function HomeEditor({ onMixChange }: { onMixChange: () => void }) {
  const layout = useHomeLayout();
  const reduced = useReducedMotion();
  // Coming from the guide the sheet is the same one: start at the top, not where the guide was left.
  const top = useRef<HTMLDivElement>(null);
  useEffect(() => { top.current?.closest(".action-sheet")?.scrollTo({ top: 0 }); }, []);
  const looks: [HomePreset | "own", string][] = [
    ...(Object.keys(HOME_PRESETS) as HomePreset[]).map((key): [HomePreset, string] => [key, HOME_PRESETS[key].name]),
    ...(layout.own ? [["own", "El tuyo"] as ["own", string]] : []),
  ];
  const move = (id: HomeSection, step: number) => {
    const order = [...layout.order];
    const from = order.indexOf(id);
    const to = from + step;
    if (to < 0 || to >= order.length) return;
    order.splice(to, 0, ...order.splice(from, 1));
    setHomeLayout(withChange(layout, { order }));
  };
  return (
    <div className="home-editor" ref={top}>
      <h2>Editar inicio</h2>
      <p className="home-hint home-start">Empieza con un estilo y ajústalo abajo.</p>
      <div className="home-looks" role="group" aria-label="Estilo de Inicio">
        {looks.map(([key, name]) => (
          <button key={key} className="home-look" aria-pressed={layout.preset === key}
            onClick={() => { haptic(); setHomeLayout(withPreset(layout, key)); }}>
            <span className="home-sketch" aria-hidden="true">
              {[...SKETCH[key]].map((part, index) => <i key={index} className={"sketch-" + part}><u /><u /><u /><u /><u /><u /></i>)}
              {layout.preset === key && <em><Check size={13} strokeWidth={3} /></em>}
            </span>
            {name}
          </button>
        ))}
      </div>
      <h3>Qué se muestra y en qué orden</h3>
      <p className="home-hint">Apaga lo que no quieras ver y arrastra los puntos de la izquierda para ordenar. Se guarda solo.</p>
      {/* The rows stay out of the sheet's farewell: once gone (back to the guide), it would wait for them forever. */}
      <PresenceContext.Provider value={null}>
        <Reorder.Group axis="y" values={layout.order} className="home-rows" layoutScroll={!reduced}
          onReorder={(order: HomeSection[]) => setHomeLayout(withChange(layout, { order }))}>
          {layout.order.map((id) => <Row key={id} id={id} layout={layout} onMove={(step) => move(id, step)} />)}
        </Reorder.Group>
      </PresenceContext.Provider>
      {!(layout.hidden.includes("youtube") && layout.hidden.includes("spotify")) &&
        <Choice title="Carátulas de YouTube Music y Spotify" options={CARDS} value={layout.cards}
          onChange={(cards) => setHomeLayout(withChange(layout, { cards }))} />}
      {!layout.hidden.includes("moment") &&
        <Choice title="Canciones del mix del momento" options={MIXES} value={layout.mix}
          onChange={(mix) => { setHomeLayout({ ...layout, mix }); onMixChange(); }} />}
    </div>
  );
}
