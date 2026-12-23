import { useSyncExternalStore } from "react";

/** Everything Inicio can show, in the order of the «MURMUR» look. */
export const HOME_SECTIONS = ["welcome", "moment", "dial", "tiles", "quick", "made", "youtube", "spotify", "library", "history"] as const;
export type HomeSection = (typeof HOME_SECTIONS)[number];
/** Provider covers: a sliding row, or a grid of two or three per row. */
export type HomeCards = "rail" | "large" | "medium";
/** How much of the automatic mix is music you already know. */
export type MixTaste = "known" | "balanced" | "new";
export type HomePreset = "murmur" | "ytmusic" | "spotify" | "simple";

export interface HomeArrangement {
  order: HomeSection[];
  hidden: HomeSection[];
  cards: HomeCards;
}
export interface HomeLayout extends HomeArrangement {
  preset: HomePreset | "own";
  mix: MixTaste;
  /** The last arrangement made by hand: trying a ready-made look does not lose it. */
  own?: HomeArrangement;
}

export const SECTION_INFO: Record<HomeSection, { name: string; hint: string }> = {
  welcome: { name: "Bienvenida", hint: "Saludo y tu última canción" },
  moment: { name: "Mix del momento", hint: "Mezcla automática para esta hora" },
  dial: { name: "Tu cuadrícula", hint: "Lo que más pones, en carátulas" },
  tiles: { name: "Accesos directos", hint: "Tus listas y canciones a un toque" },
  quick: { name: "Redescubre lo tuyo", hint: "Canciones tuyas que hace días no suenan" },
  made: { name: "Hecho para ti", hint: "Mezclas y descubrimientos" },
  youtube: { name: "YouTube Music", hint: "Recomendaciones de tu cuenta" },
  spotify: { name: "Spotify", hint: "Tus favoritos de tu cuenta" },
  library: { name: "Tu biblioteca", hint: "Lo que has guardado" },
  history: { name: "Tu historial", hint: "Lo último que escuchaste" },
};

const arrange = (shown: HomeSection[], cards: HomeCards): HomeArrangement => {
  const hidden = HOME_SECTIONS.filter((id) => !shown.includes(id));
  return { order: [...shown, ...hidden], hidden, cards };
};
export const HOME_PRESETS: Record<HomePreset, HomeArrangement & { name: string }> = {
  murmur: { name: "MURMUR", ...arrange(["welcome", "moment", "made", "youtube", "spotify", "library", "history"], "large") },
  ytmusic: { name: "Como YouTube Music", ...arrange(["dial", "quick", "youtube", "made", "spotify", "history"], "rail") },
  spotify: { name: "Como Spotify", ...arrange(["tiles", "made", "spotify", "youtube", "history"], "rail") },
  simple: { name: "Esencial", ...arrange(["tiles", "moment", "history"], "medium") },
};

const KEY = "murmur.homeLayout";
const known = (value: unknown): HomeSection[] =>
  Array.isArray(value) ? [...new Set(value)].filter((id): id is HomeSection => HOME_SECTIONS.includes(id as HomeSection)) : [];

function readArrangement(value: unknown): HomeArrangement | undefined {
  if (!value || typeof value !== "object") return;
  const raw = value as Partial<HomeArrangement>;
  const order = known(raw.order);
  if (!order.length) return;
  // A section from a newer version arrives hidden, at the end: an update never rearranges your Inicio.
  const missing = HOME_SECTIONS.filter((id) => !order.includes(id));
  return {
    order: [...order, ...missing],
    hidden: [...new Set([...known(raw.hidden), ...missing])],
    cards: raw.cards === "rail" || raw.cards === "medium" ? raw.cards : "large",
  };
}

/** What was saved, whatever its state: damaged or old data falls back to the MURMUR look. */
export function parseHomeLayout(text: string | null): HomeLayout {
  let raw: Partial<HomeLayout> = {};
  try {
    const value: unknown = JSON.parse(text ?? "{}");
    if (value && typeof value === "object") raw = value as Partial<HomeLayout>;
  } catch { /* defaults */ }
  const mix: MixTaste = raw.mix === "known" || raw.mix === "new" ? raw.mix : "balanced";
  const own = readArrangement(raw.own);
  if (raw.preset === "own") {
    const mine = readArrangement(raw) ?? own;
    if (mine) return { preset: "own", mix, ...mine, own: mine };
  }
  const preset = raw.preset && raw.preset !== "own" && Object.hasOwn(HOME_PRESETS, raw.preset) ? raw.preset : "murmur";
  return withPreset({ preset, mix, own, order: [], hidden: [], cards: "large" }, preset);
}

export function withPreset(layout: HomeLayout, preset: HomePreset | "own"): HomeLayout {
  if (preset === "own") return layout.own ? { ...layout, ...layout.own, preset } : layout;
  const { order, hidden, cards } = HOME_PRESETS[preset];
  return { ...layout, preset, order: [...order], hidden: [...hidden], cards };
}

/** A change made by hand: the arrangement becomes «El tuyo». */
export function withChange(layout: HomeLayout, change: Partial<HomeArrangement>): HomeLayout {
  const own = { order: layout.order, hidden: layout.hidden, cards: layout.cards, ...change };
  return { ...layout, ...own, preset: "own", own };
}

export const toggleSection = (layout: HomeLayout, id: HomeSection) =>
  withChange(layout, { hidden: layout.hidden.includes(id) ? layout.hidden.filter((other) => other !== id) : [...layout.hidden, id] });

export const visibleSections = (layout: HomeLayout) => layout.order.filter((id) => !layout.hidden.includes(id));

let memory: { text: string | null; layout: HomeLayout } | undefined;
const listeners = new Set<() => void>();
export function homeLayout(): HomeLayout {
  let text: string | null = null;
  try { text = localStorage.getItem(KEY); } catch { /* private mode */ }
  if (!memory || memory.text !== text) memory = { text, layout: parseHomeLayout(text) };
  return memory.layout;
}
export function setHomeLayout(layout: HomeLayout) {
  try { localStorage.setItem(KEY, JSON.stringify(layout)); } catch { /* not saved, nothing else to do */ }
  listeners.forEach((listener) => listener());
}
export const useHomeLayout = () => useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, homeLayout);
