import { Check, ChevronRight, DownloadCloud } from "lucide-react";
import { APP_VERSION } from "../config";
import type { News as Kind } from "../core/entryNews";
import { haptic } from "../core/haptics";
import { headlines, installRelease, useUpdate } from "../core/updates";
import { FRESH } from "./Guide";

type Notify = (message: string, kind?: "info" | "success" | "error") => void;

/** Told on entering: a newer version with what it brings, or what the installed one brings. */
export function News({ kind, notify, onClose, onGuide }: { kind: Kind; notify: Notify; onClose: () => void; onGuide: () => void }) {
  const { release, percent, ready } = useUpdate();
  if (kind === "update" && release) {
    const points = headlines(release.notes);
    return (
      <div className="news">
        <h2>Hay una versión nueva</h2>
        <p className="news-version">MURMUR {release.version}. Tienes la {APP_VERSION}.</p>
        {points.length > 0 && (
          <ul className="news-points" aria-label="Lo que trae">
            {points.map((point) => <li key={point}><Check size={19} aria-hidden="true" />{point}</li>)}
          </ul>
        )}
        {percent !== undefined && (
          <div className="update-progress" role="progressbar" aria-label="Descarga" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <span style={{ width: `${Math.max(4, percent)}%` }} />
          </div>
        )}
        <button className="button primary full" disabled={percent !== undefined} onClick={() => { haptic(); void installRelease(release, notify); }}>
          <DownloadCloud size={18} />
          {percent !== undefined ? `Descargando ${percent} %` : ready === release.url ? "Instalar" : "Actualizar ahora"}
        </button>
        <button className="text-button" onClick={onClose}>{percent === undefined ? "Ahora no" : "Seguir mientras se descarga"}</button>
        <p className="news-keep">Tu biblioteca y tus cuentas se quedan como están.</p>
      </div>
    );
  }
  return (
    <div className="news">
      <h2>Lo nuevo en MURMUR</h2>
      <p className="news-version">Ya tienes la versión {APP_VERSION}.</p>
      <ul>
        {FRESH.map(({ icon: Icon, title, brief }) => (
          <li key={title}>
            <span className="guide-icon" aria-hidden="true"><Icon size={21} /></span>
            <div><h3>{title}</h3><p>{brief}</p></div>
          </li>
        ))}
      </ul>
      <button className="button primary full" onClick={() => { haptic(); onClose(); }}>Entendido</button>
      <button className="text-button" onClick={onGuide}>Ver cómo se usa</button>
    </div>
  );
}

/** On Inicio while there is a newer version: the sheet comes once a day, this stays until it is installed. */
export function UpdateNotice({ onOpen }: { onOpen: () => void }) {
  const { release, percent } = useUpdate();
  if (!release) return null;
  return (
    <section className="guide-card" aria-label="Versión nueva">
      <button className="guide-open" onClick={() => { haptic(); onOpen(); }}>
        <span className="guide-icon" aria-hidden="true"><DownloadCloud size={21} /></span>
        <span>
          <b>MURMUR {release.version} está disponible</b>
          <small>{percent === undefined ? "Mira qué trae y actualiza" : `Descargando ${percent} %`}</small>
        </span>
        <ChevronRight size={18} aria-hidden="true" />
      </button>
    </section>
  );
}
