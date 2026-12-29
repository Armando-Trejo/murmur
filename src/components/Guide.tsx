import { Clapperboard, DownloadCloud, ListMusic, LayoutGrid, Link as LinkIcon, Lock, WifiOff } from "lucide-react";
import { haptic } from "../core/haptics";

/** Told once to everyone on entering. Change it with every version that brings something, and give a `brief` to what is new. */
export const EDITION = "2.29.1";
const STEPS: { icon: typeof Clapperboard; title: string; brief?: string; how: string[]; home?: true }[] = [
  { icon: WifiOff, title: "Tu música no se detiene sin señal", brief: "La canción termina aunque se vaya la conexión, y después sigue lo que más escuchas.", how: ["La canción termina y después sigue lo que más escuchas, ya guardado en el teléfono.", "Tu cola vuelve con la señal. Para apagar esta función: Opciones, «Seguir sin señal»."] },
  { icon: Clapperboard, title: "Video de fondo en el reproductor", brief: "Abre la canción y verás un fragmento de su video en lugar de la portada.", how: ["Abre la canción: a los pocos segundos verás su video, sin sonido. Si no tiene, se queda la portada.", "Suele gastar menos de 1\u00a0MB por canción. En Opciones eliges siempre, solo con Wi-Fi o nunca."] },
  { icon: DownloadCloud, title: "Te avisamos de cada versión nueva", brief: "Al abrir MURMUR verás qué trae y la instalas desde ahí.", how: ["Toca «Actualizar ahora» y confirma en la ventana de Android.", "Si la dejas para después, te espera en Inicio y en Opciones."] },
  { icon: LayoutGrid, title: "Edita tu inicio", how: ["Toca el icono de cuadros, arriba en Inicio.", "Elige un estilo listo, o apaga lo que no quieras ver y arrastra para ordenar."], home: true },
  { icon: ListMusic, title: "Letra y cola, al deslizar", how: ["Abre la canción y desliza hacia arriba: primero la letra y luego la cola.", "Toca la letra para verla en grande."] },
  { icon: Lock, title: "Visualizador al bloquear", how: ["Con música sonando, bloquea el teléfono y enciende la pantalla."] },
  { icon: LinkIcon, title: "Escuchen juntos en una JAM", how: ["Comparte el enlace. A quien tenga MURMUR se le abre en su propio reproductor."] },
];
/** What the installed version brings, for whoever enters it for the first time. */
export const FRESH = STEPS.filter((step) => step.brief);

/** How to use what is new, in the person's words: where to touch and what happens. */
export function Guide({ onEditHome }: { onEditHome: () => void }) {
  return (
    <div className="guide">
      <h2>Cómo usar lo nuevo</h2>
      <ul>
        {STEPS.map(({ icon: Icon, title, how, home }) => (
          <li key={title}>
            <span className="guide-icon" aria-hidden="true"><Icon size={21} /></span>
            <div>
              <h3>{title}</h3>
              {how.map((line) => <p key={line}>{line}</p>)}
              {home && <button className="text-button" onClick={() => { haptic(); onEditHome(); }}>Editar mi inicio</button>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
