import { useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ArrowRight, AudioLines, Check, History, Mic, Play, Sparkles } from "lucide-react";
import { isNative, type ConnectionStatus } from "../native";
import { spotifyClientId } from "../config";
import { connectSpotify, connectYouTube, importAccount, useAccountWork, type AccountWork } from "../core/accounts";
import { SpotifySetup, validClientId } from "./SpotifySetup";
import { Unfold } from "./Unfold";
import { WakeWordSetting } from "./WakeWordSetting";
import { settle } from "../core/motion";
import { importBackup } from "../core/db";

export const WELCOME_KEY = "murmur.welcomed";
/** Android may close MURMUR while the person is in Spotify's page: they come back to the same step. */
const STEP_KEY = "murmur.welcomeStep";
export const needsWelcome = () => typeof localStorage !== "undefined" && !localStorage.getItem(WELCOME_KEY) &&
  (isNative || new URLSearchParams(location.search).has("bienvenida"));

type Notify = (message: string, kind?: "info" | "success" | "error") => void;
/** Each account's card already tells how it is going: a notice on top would repeat it and cover the buttons. */
const quiet: Notify = () => {};

/** One platform: what it is, how it is going and a single thing to tap. */
function Account({ name, logo, connected, work, idle, action, onTap, onRetry, children }: {
  name: string;
  logo: ReactNode;
  connected: boolean;
  work: AccountWork;
  idle: string;
  action: string;
  onTap: () => void;
  onRetry: () => void;
  children?: ReactNode;
}) {
  const busy = work.phase === "opening" || work.phase === "importing";
  const failed = work.phase === "error";
  const line = work.note || (connected ? "Conectado" : idle);
  return (
    <div className={"welcome-account" + (connected ? " connected" : "")}>
      <div className="welcome-account-row">
        {logo}
        <div>
          <strong>{name}</strong>
          <small role="status" className={failed ? "failed" : ""}>{line}</small>
        </div>
        {connected && !failed ? (
          busy ? <span className="welcome-spinner" aria-hidden="true" />
            : <span className="welcome-check" role="img" aria-label="Conectado"><Check size={18} strokeWidth={3} /></span>
        ) : (
          <button className={"button " + (action === "Ocultar" ? "secondary" : "primary")} disabled={busy} onClick={connected ? onRetry : onTap} aria-label={`${failed ? "Reintentar" : action} ${name}`}>
            {busy ? "Abriendo…" : failed ? "Reintentar" : work.phase === "waiting" ? "Abrir otra vez" : action}
          </button>
        )}
      </div>
      {children}
    </div>
  );
}

/**
 * First start: what MURMUR is, connecting your music (optional: without an account search and
 * playback already work) and "Ok MURMUR". Three short steps, skippable at any point.
 */
export function Welcome({ notify, status, onDone }: {
  notify: Notify;
  status: ConnectionStatus;
  onDone: () => void;
}) {
  const [step, setStepNow] = useState(() => Math.min(2, Math.max(0, Number(localStorage.getItem(STEP_KEY)) || 0)));
  const setStep = (value: number) => {
    setStepNow(value);
    localStorage.setItem(STEP_KEY, String(value));
  };
  const youtubeConnected = !!status.youtubeSession;
  const spotifyConnected = !!status.spotify;
  const youtube = useAccountWork("youtube");
  const spotify = useAccountWork("spotify");
  const [clientId, setClientId] = useState(() => status.clientId || spotifyClientId());
  const [setup, setSetup] = useState(false);
  const keyReady = validClientId(clientId);
  const [busy, setBusy] = useState("");
  const reduced = useReducedMotion();
  const picker = useRef<HTMLInputElement>(null);
  /**
   * Coming from another install (an update signed with another key, a new phone): the automatic
   * copy in Descargas/MURMUR brings back library, playlists, history and preferences in one step.
   */
  const restore = async (file: File | undefined) => {
    if (!file) return;
    setBusy("restore");
    try {
      const result = await importBackup(await file.text());
      localStorage.setItem(WELCOME_KEY, String(Date.now()));
      notify(`Listo: recuperé ${result.tracks} canciones y ${result.playlists} playlists.`, "success");
      // Preferences (accent, Spotify mode, last session) apply on a fresh start.
      setTimeout(() => location.reload(), 900);
    } catch (error) {
      setBusy("");
      notify((error as Error).message || "No se pudo leer ese respaldo.", "error");
    }
  };
  const finish = () => {
    localStorage.setItem(WELCOME_KEY, String(Date.now()));
    localStorage.removeItem(STEP_KEY);
    onDone();
  };
  const steps = [
    <>
      <span className="welcome-mark" aria-hidden="true"><Sparkles size={30} /></span>
      <h1>Bienvenido a MURMUR</h1>
      <p>Tu música de YouTube Music y Spotify en un solo lugar. Pídela con tu voz y deja que nunca se detenga: cuando termina lo que elegiste, sigue con algo parecido.</p>
      <button className="button primary full" onClick={() => setStep(1)} disabled={busy === "restore"}>Empezar <ArrowRight size={18} /></button>
      <button className="button secondary full welcome-restore" disabled={busy === "restore"} onClick={() => picker.current?.click()}>
        <History size={18} /> {busy === "restore" ? "Restaurando…" : "Ya usaba MURMUR: restaurar"}
      </button>
      <small className="welcome-hint">Elige <b>murmur-respaldo.json</b> en Descargas › MURMUR. Trae tu biblioteca, playlists y ajustes.</small>
      <input ref={picker} type="file" accept="application/json,.json" hidden
        onChange={(event) => { void restore(event.target.files?.[0]); event.target.value = ""; }} />
    </>,
    <>
      <span className="welcome-mark" aria-hidden="true"><Play size={28} fill="currentColor" /></span>
      <h1>Conecta tu música</h1>
      <p>Así MURMUR conoce tus gustos y trae tus playlists. Es opcional: sin cuenta ya puedes buscar y escuchar cualquier canción.</p>
      <Account name="YouTube Music" logo={<span className="service-logo youtube"><Play size={22} fill="currentColor" /></span>}
        connected={youtubeConnected} work={youtube} idle="Tu Inicio, Me gusta y playlists" action="Conectar"
        onTap={() => void connectYouTube(quiet)} onRetry={() => void importAccount("youtube", quiet)} />
      <Account name="Spotify" logo={<span className="service-logo spotify"><AudioLines size={24} /></span>}
        connected={spotifyConnected} work={spotify} idle="Tus Me gusta y playlists"
        action={setup && !keyReady ? "Ocultar" : "Conectar"}
        onTap={() => { if (keyReady) void connectSpotify(clientId, quiet); else setSetup(!setup); }}
        onRetry={() => void importAccount("spotify", quiet)}>
        <AnimatePresence initial={false}>
          {setup && !spotifyConnected && (
            <Unfold key="setup">
              <SpotifySetup clientId={clientId} notify={notify} onClientId={(value) => {
                setClientId(value);
                localStorage.setItem("murmur.spotify.clientId", value);
              }} />
              <button className="button primary full" disabled={!keyReady || spotify.phase === "opening"} onClick={() => void connectSpotify(clientId, quiet)}>
                {keyReady ? "Conectar Spotify" : "Pega tu Client ID para seguir"}
              </button>
            </Unfold>
          )}
        </AnimatePresence>
      </Account>
      <button className={youtubeConnected || spotifyConnected ? "button primary full welcome-go" : "text-button welcome-next"} onClick={() => setStep(2)}>
        {youtubeConnected || spotifyConnected ? "Continuar" : "Ahora no"} <ArrowRight size={16} />
      </button>
    </>,
    <>
      <span className="welcome-mark" aria-hidden="true"><Mic size={28} /></span>
      <h1>Pídele música con tu voz</h1>
      <p>Toca el micrófono de Inicio o activa «Ok MURMUR» para pedirla sin tocar el teléfono. Habla normal:</p>
      <ul className="welcome-examples">
        <li>«Ok MURMUR, ponme Bailarina de Miranda»</li>
        <li>«Ponme algo tranquilo para trabajar»</li>
        <li>«Pásale a la que sigue»</li>
      </ul>
      <WakeWordSetting notify={notify} />
      <button className="button primary full" onClick={finish}>Listo, a escuchar <ArrowRight size={18} /></button>
    </>,
  ];
  return (
    <motion.div className="welcome-sheet" role="dialog" aria-modal="true" aria-label="Bienvenida a MURMUR"
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25, ease: settle }}>
      <div className="welcome-glow" aria-hidden="true" />
      <button className="text-button welcome-skip" onClick={finish}>Saltar</button>
      <AnimatePresence mode="wait" initial={false}>
        <motion.div key={step} className="welcome-step"
          initial={{ opacity: 0, y: reduced ? 0 : 14 }} animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: reduced ? 0 : -8, transition: { duration: 0.14 } }}
          transition={{ duration: 0.28, ease: settle }}>
          {steps[step]}
        </motion.div>
      </AnimatePresence>
      <div className="welcome-dots" aria-hidden="true">
        {steps.map((_, i) => <span key={i} className={i === step ? "on" : ""} />)}
      </div>
    </motion.div>
  );
}
