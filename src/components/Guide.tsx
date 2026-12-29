import { useState } from "react";
import { ChevronRight, Clapperboard, ListMusic, LayoutGrid, Link as LinkIcon, Lock, WifiOff, X } from "lucide-react";
import { haptic } from "../core/haptics";

const SEEN = "murmur.guide";
const EDITION = "2.29";
const STEPS = [
  { icon: WifiOff, title: "Tu música no se detiene sin señal", how: ["La canción que suena se guarda completa al empezar, así que termina aunque se vaya la conexión.", "Después sigue lo que más escuchas y ya está en el teléfono. Las canciones que seguían vuelven cuando regresa la señal.", "Para apagarlo: Opciones, «Sin conexión», «Seguir sin señal»."] },
  { icon: Clapperboard, title: "Video de fondo en el reproductor", how: ["Abre la canción: a los pocos segundos, un fragmento de su video se repite sin sonido en lugar de la portada. Si no tiene video, o el teléfono ahorra batería, se queda la portada.", "Con datos móviles suele gastar menos de 1\u00a0MB por canción nueva.", "Cámbialo en Opciones, en «Video de fondo»: siempre, solo con Wi-Fi o nunca."] },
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
        <span className="guide-icon" aria-hidden="true"><Clapperboard size={21} /></span>
        <span><b>Video de fondo y música sin señal</b><small>Nuevo en esta versión: mira cómo funcionan</small></span>
        <ChevronRight size={18} aria-hidden="true" />
      </button>
      <button className="icon-button" aria-label="Cerrar novedades" onClick={done}><X size={18} /></button>
    </section>
  );
}
