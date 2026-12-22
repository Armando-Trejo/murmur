import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowRight, ChevronLeft, ClipboardPaste, LogOut, Plus, Radio, RefreshCw, ScanLine } from "lucide-react";
import { amDj, guestName, jamGuest, joinJam, lastJam, onJamGuestChange, readJamLink, type GuestSession, type JamLink } from "../core/jamGuest";
import { haptic } from "../core/haptics";

type Notify = (message: string, tone?: "info" | "error" | "success") => void;

export const useJamGuest = () => useSyncExternalStore(onJamGuestChange, jamGuest);

/* ---------------------------------- Entrar ---------------------------------- */

/** The camera inside MURMUR, only to read a JAM's code. */
function JamScanner({ onLink, onBack }: { onLink: (link: JamLink) => void; onBack: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState("");
  const [wrong, setWrong] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true, timer: ReturnType<typeof setTimeout> | undefined, stream: MediaStream | undefined;
    void (async () => {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error("no camera");
        const [{ default: jsQR }, opened] = await Promise.all([
          import("jsqr"),
          navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false }),
        ]);
        stream = opened;
        const view = video.current;
        if (!live || !view) return opened.getTracks().forEach((t) => t.stop());
        view.srcObject = opened;
        await view.play();
        if (!live) return;
        setReady(true);
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d", { willReadFrequently: true })!;
        const look = () => {
          if (!live) return;
          // The middle square is what the frame on screen shows; 480 px is plenty for these codes.
          const side = Math.min(view.videoWidth, view.videoHeight);
          if (side) {
            canvas.width = canvas.height = 480;
            context.drawImage(view, (view.videoWidth - side) / 2, (view.videoHeight - side) / 2, side, side, 0, 0, 480, 480);
            const found = jsQR(context.getImageData(0, 0, 480, 480).data, 480, 480, { inversionAttempts: "dontInvert" });
            const link = found?.data ? readJamLink(found.data) : undefined;
            if (link) { haptic("confirm"); return onLink(link); }
            if (found?.data) setWrong(true);
          }
          timer = setTimeout(look, 140);
        };
        look();
      } catch (e) {
        if (!live) return;
        setError((e as Error).name === "NotAllowedError"
          ? "MURMUR no tiene permiso para usar la cámara. Actívalo en los ajustes del teléfono o pega el enlace."
          : "No se pudo abrir la cámara. Pega el enlace de la JAM.");
      }
    })();
    return () => { live = false; clearTimeout(timer); stream?.getTracks().forEach((t) => t.stop()); };
  }, []);
  return (
    <div className="jam-scan">
      <h2>Escanea el código</h2>
      {error ? (
        <div className="jam-error" role="alert"><p>{error}</p></div>
      ) : (
        <div className={"jam-scan-view" + (ready ? " ready" : "")}>
          <video ref={video} muted playsInline />
          <span className="jam-scan-frame" aria-hidden="true"><i /><i /><i /><i /></span>
        </div>
      )}
      {!error && <p className="jam-help" role="status">{wrong ? "Ese código no es de una JAM. Busca el que muestra MURMUR." : "Apunta al código que muestra el teléfono con la música."}</p>}
      <button className="button secondary jam-wide" onClick={onBack}><ChevronLeft size={18} /> Pegar el enlace</button>
    </div>
  );
}

/** "Unirme a una JAM": scan its code or paste its link; the first time it also asks for your name. */
export function JamJoin({ invite, notify, onBack, onEntered }: { invite?: JamLink; notify: Notify; onBack?: () => void; onEntered: () => void }) {
  const [name, setName] = useState(guestName);
  const [text, setText] = useState("");
  const [scanning, setScanning] = useState(false);
  const [found, setFound] = useState<JamLink | undefined>(invite);
  const [last] = useState(lastJam);
  const known = useRef(!!guestName());
  useEffect(() => { if (invite) enter(invite); }, [invite]);
  function enter(link: JamLink) {
    setScanning(false);
    // Someone with a name goes straight in; the first time, the name comes before.
    if (!known.current && !name.trim()) return setFound(link);
    haptic("confirm");
    joinJam(link, name);
    onEntered();
  }
  const typed = (value: string) => {
    setText(value);
    const link = readJamLink(value);
    if (link) enter(link);
  };
  const paste = async () => {
    haptic();
    try {
      const copied = await navigator.clipboard.readText();
      setText(copied.slice(0, 300));
      const link = readJamLink(copied);
      if (link) enter(link);
      else notify("Lo que copiaste no es el enlace de una JAM", "error");
    } catch { notify("Mantén presionado el campo y elige Pegar"); }
  };
  if (scanning) return <JamScanner onLink={enter} onBack={() => setScanning(false)} />;
  if (found)
    return (
      <form className="jam-join" onSubmit={(e) => { e.preventDefault(); known.current = true; enter(found); }}>
        <h2>¿Cómo te llamas?</h2>
        <p className="jam-lead">Así te verán los demás en la JAM.</p>
        <input className="field" value={name} onChange={(e) => setName(e.target.value)} maxLength={24} autoFocus autoComplete="given-name" enterKeyHint="go" placeholder="Tu nombre" aria-label="Tu nombre" />
        <button className="button primary jam-wide" type="submit">Entrar a la JAM <ArrowRight size={18} /></button>
      </form>
    );
  return (
    <div className="jam-join">
      <h2>Unirme a una JAM</h2>
      <p className="jam-lead">Pide el código o el enlace a quien está poniendo la música.</p>
      <button className="jam-scan-open" onClick={() => { haptic(); setScanning(true); }}>
        <span><ScanLine size={30} /></span>
        <strong>Escanear código</strong>
        <small>Se abre la cámara aquí mismo</small>
      </button>
      <div className="jam-paste">
        <input value={text} onChange={(e) => typed(e.target.value)} placeholder="O pega aquí el enlace" aria-label="Enlace de la JAM" autoCapitalize="none" autoCorrect="off" spellCheck={false} inputMode="url" />
        <button className="button secondary" onClick={() => void paste()}><ClipboardPaste size={17} /> Pegar</button>
      </div>
      {text.trim().length > 12 && !readJamLink(text) && <p className="jam-wrong" role="alert">Ese no es el enlace de una JAM.</p>}
      {last && <button className="jam-net" onClick={() => enter(last)}><RefreshCw size={15} /> Volver a la última JAM</button>}
      {onBack && <button className="jam-net quiet" onClick={onBack}><ChevronLeft size={16} /> Atrás</button>}
    </div>
  );
}

/* ---------------------------------- Dentro ---------------------------------- */

export const JAM_STATUS: Record<GuestSession["status"], string> = {
  connecting: "Conectando…", live: "En vivo", lost: "Reconectando…", missing: "Sin respuesta", ended: "Terminó",
};

/**
 * Who you are in the JAM, and the way out. The music, the queue and the lyrics are not here: they are
 * in the app's own player.
 */
export function JamGuestCard({ session, onAdd, onLeave }: { session: GuestSession; onAdd: () => void; onLeave: () => void }) {
  const dj = amDj(session);
  const guests = session.state?.guests ?? 0;
  return (
    <div className="jam-panel jam-card">
      <div className="jam-head">
        <span className="jam-badge"><Radio size={14} /> JAM</span>
        <span className={"jam-live" + (session.status === "live" ? "" : " waiting")} role="status"><i /> {JAM_STATUS[session.status]}</span>
      </div>
      <h2>Estás en la JAM</h2>
      <div className="jam-guest-me">
        <b aria-hidden="true">{session.name.slice(0, 1).toUpperCase()}</b>
        <div>
          <strong>{session.name}{dj && <span className="dj-tag">DJ</span>}</strong>
          <small>{guests > 1 ? guests + " personas en la JAM" : "Eres la única persona invitada"}</small>
        </div>
      </div>
      <p className="jam-help">
        {dj ? "Eres DJ: tu reproductor controla la música del otro teléfono. Toca una canción y suena ahí al momento."
          : "Toca cualquier canción de MURMUR y se añade a la cola. Para pausar o saltar, pide al anfitrión que te haga DJ."}
      </p>
      <button className="button primary jam-wide" onClick={() => { haptic(); onAdd(); }}><Plus size={18} /> Añadir canciones</button>
      <button className="button danger jam-wide" onClick={() => { haptic("confirm"); onLeave(); }}><LogOut size={18} /> Salir de la JAM</button>
    </div>
  );
}
