import { useEffect, useState } from "react";
import { ArrowUpRight, DownloadCloud, RefreshCw } from "lucide-react";
import { Audio, isNative } from "../native";
import { APP_VERSION } from "../config";
import { RELEASES_PAGE, checkForUpdate, installRelease, useUpdate } from "../core/updates";

type Notify = (message: string, kind?: "info" | "success" | "error") => void;

/** "MURMUR al día": current version, check now, download and install from GitHub, see what's new. */
export function UpdateCard({ notify }: { notify: Notify }) {
  const { release, percent, ready } = useUpdate();
  const [state, setState] = useState<"idle" | "checking" | "latest">("idle");
  const check = async (quiet = false) => {
    setState("checking");
    const found = await checkForUpdate(Date.now(), true);
    setState(found === null ? "latest" : "idle");
    if (quiet || found) return;
    if (found === null) notify(`Tienes la versión más reciente (${APP_VERSION}).`, "success");
    else notify("No se pudo revisar si hay una versión nueva. Inténtalo con conexión.", "error");
  };
  useEffect(() => { if (isNative) void check(true); }, []);
  return (
    <section className="update-card" aria-labelledby="update-title">
      <div className="update-head">
        <span className="update-icon"><DownloadCloud size={22} /></span>
        <div>
          <h3 id="update-title">{release ? `MURMUR ${release.version} disponible` : "MURMUR al día"}</h3>
          <p>
            {state === "checking"
              ? "Buscando en GitHub…"
              : release
                ? `Tienes la ${APP_VERSION}. Tu biblioteca y tus cuentas se quedan como están.`
                : `Versión ${APP_VERSION}${state === "latest" ? " · es la más reciente" : ""}`}
          </p>
        </div>
      </div>
      {percent !== undefined && (
        <div className="update-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
          <span style={{ width: `${Math.max(4, percent)}%` }} />
        </div>
      )}
      <div className="update-actions">
        {release ? (
          <button className="button primary" disabled={percent !== undefined} onClick={() => void installRelease(release, notify)}>
            <DownloadCloud size={18} />
            {percent !== undefined ? `Descargando ${percent} %` : ready === release.url ? "Instalar" : "Descargar e instalar"}
          </button>
        ) : (
          <button className="button secondary" disabled={state === "checking"} onClick={() => void check()}>
            <RefreshCw size={17} className={state === "checking" ? "spin" : ""} />
            Buscar actualización
          </button>
        )}
        <button
          className="button ghost"
          onClick={() => void (isNative ? Audio.openUpdate({ url: release?.page ?? RELEASES_PAGE }) : Promise.resolve(window.open(RELEASES_PAGE, "_blank")))}
        >
          Novedades <ArrowUpRight size={16} />
        </button>
      </div>
    </section>
  );
}
