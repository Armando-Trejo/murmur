import { useState } from "react";
import { ChevronRight, ListMusic, LayoutGrid, Link as LinkIcon, Lock, X } from "lucide-react";
import { haptic } from "../core/haptics";

const SEEN = "murmur.guide";
const EDITION = "2.28";
const STEPS = [
  { icon: LayoutGrid, title: "Edita tu inicio", how: ["Toca el icono de cuadros, arriba en Inicio.", "Elige un estilo listo, o apaga lo que no quieras ver y arrastra para ordenar."] },
  { icon: ListMusic, title: "Letra y cola, al deslizar", how: ["Abre la canción y desliza hacia arriba: primero la letra y luego la cola.", "Toca la letra para verla en grande."] },
  { icon: Lock, title: "Visualizador al bloquear", how: ["Con música sonando, bloquea el teléfono y enciende la pantalla."] },
  { icon: LinkIcon, title: "Escuchen juntos en una JAM", how: ["Comparte el enlace. A quien tenga MURMUR se le abre en su propio reproductor."] },
];

/** How to use what is new, in the person's words: where to touch and what happens. */
export function Guide({ onEditHome }: { onEditHome: () => void }) {
  return (
    <div className="guide">
      <h2>Cómo usar lo nuevo</h2>
      <ul>
        {STEPS.map(({ icon: Icon, title, how }) => (
          <li key={title}>
            <span className="guide-icon" aria-hidden="true"><Icon size={21} /></span>
            <div>
              <h3>{title}</h3>
              {how.map((line) => <p key={line}>{line}</p>)}
            </div>
          </li>
        ))}
      </ul>
      <button className="button primary full" onClick={() => { haptic(); onEditHome(); }}><LayoutGrid size={18} />Editar mi inicio</button>
    </div>
  );
}

const seen = () => { try { return localStorage.getItem(SEEN) === EDITION; } catch { return true; } };

/** One card on Inicio until it is opened or closed; afterwards the guide stays in Opciones. */
export function GuideCard({ onOpen }: { onOpen: () => void }) {
  const [hidden, setHidden] = useState(seen);
  if (hidden) return null;
  const done = () => {
    try { localStorage.setItem(SEEN, EDITION); } catch { /* Without storage it only hides for now. */ }
    setHidden(true);
  };
  return (
    <section className="guide-card" aria-label="Novedades">
      <button className="guide-open" onClick={() => { haptic(); done(); onOpen(); }}>
        <span className="guide-icon" aria-hidden="true"><LayoutGrid size={21} /></span>
        <span><b>Edita tu inicio</b><small>Mira cómo, en un minuto</small></span>
        <ChevronRight size={18} aria-hidden="true" />
      </button>
      <button className="icon-button" aria-label="Cerrar novedades" onClick={done}><X size={18} /></button>
    </section>
  );
}
