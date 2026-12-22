import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence, Reorder, motion, useDragControls, useReducedMotion } from "framer-motion";
import {
  ArrowRight, Check, ChevronLeft, ClipboardPaste, GripVertical, Heart, ListStart, LogOut, MoreVertical, Pause, Play, Plus,
  Radio, RefreshCw, ScanLine, Search, SkipBack, SkipForward, Trash2, WifiOff, X,
} from "lucide-react";
import {
  amDj, guestName, jamAsk, jamGuest, jamPosition, jamToggle, joinJam, lastJam, leaveJam, onJamGuestChange, readJamLink, refreshJam,
  type GuestSession, type JamLink, type JamLyrics, type JamResult, type JamSong,
} from "../core/jamGuest";
import { player } from "../core/AudioOrchestrator";
import { haptic } from "../core/haptics";
import { likeSong } from "../core/libraryEdit";
import { readSongLink, songFromLink } from "../core/songLink";
import { settle } from "../core/motion";
import { Cover } from "./Cover";
import { SyncedLyrics } from "./SyncedLyrics";

type Notify = (message: string, tone?: "info" | "error" | "success") => void;

export const useJamGuest = () => useSyncExternalStore(onJamGuestChange, jamGuest);

const clockText = (value: number) => {
  const s = Math.max(0, Math.floor(value || 0));
  return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
};
const LINK = /https?:\/\/|spotify:track:|(?:youtube\.com|youtu\.be|open\.spotify\.com)\//i;
const message = (e: unknown) => (e as Error)?.message || "No se pudo. Intenta de nuevo.";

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
export function JamJoin({ invite, notify, onBack }: { invite?: JamLink; notify: Notify; onBack?: () => void }) {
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
    // The JAM sounds on the other phone: two songs at once would be noise.
    if (player.getSnapshot().playing) void player.pause();
    haptic("confirm");
    joinJam(link, name);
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

const STATUS: Record<GuestSession["status"], string> = {
  connecting: "Conectando…", live: "En vivo", lost: "Reconectando…", missing: "Sin respuesta", ended: "Terminó",
};

/** The JAM seen by a guest: what plays, the queue, the lyrics and the search to add songs. */
export function JamRoom({ session, notify, onClose }: { session: GuestSession; notify: Notify; onClose: () => void }) {
  const reduced = useReducedMotion();
  const { state, status, me } = session;
  const dj = amDj(session);
  const taps = dj && !!state?.play;
  const current = state?.current ?? undefined;
  const [tab, setTab] = useState<"queue" | "lyrics">("queue");
  const [query, setQuery] = useState("");
  const [kept, setKept] = useState<Record<string, "saving" | "saved">>({});
  const [added, setAdded] = useState<Record<string, boolean>>({});
  const busy = useRef(false);
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) tick((n) => n + 1); }, 500);
    return () => clearInterval(timer);
  }, []);
  const wasDj = useRef(dj);
  const [welcomeDj, setWelcomeDj] = useState(false);
  useEffect(() => {
    if (wasDj.current === dj || !state) return;
    wasDj.current = dj;
    if (dj) haptic("confirm");
    if (!dj) return notify("Ya no eres DJ");
    // Said next to the controls that just appeared: a notice on top would cover the song.
    setWelcomeDj(true);
    const timer = setTimeout(() => setWelcomeDj(false), 6000);
    return () => clearTimeout(timer);
  }, [dj]);

  const run = async (task: () => Promise<unknown>, done?: string) => {
    haptic();
    try { await task(); if (done) notify(done, "success"); return true; }
    catch (e) { notify(message(e), "error"); return false; }
    finally { refreshJam(); }
  };
  /** One tap, one song: a second tap while the phone answers does nothing. */
  const playNow = async (path: string, body: unknown) => {
    if (busy.current) return false;
    busy.current = true;
    const ok = await run(() => jamAsk(path, { body }));
    setTimeout(() => { busy.current = false; }, 700);
    return ok;
  };
  /** Into this phone's own library, from the song's public link. */
  const save = async (song: JamSong) => {
    if (kept[song.queueId]) return;
    haptic();
    setKept((k) => ({ ...k, [song.queueId]: "saving" }));
    try {
      const { links } = (await jamAsk("links", { params: { id: song.queueId } })) as { links?: { platform: string; url: string }[] };
      // The same song can be on both; if one cannot be read here, the other does.
      let track;
      for (const link of [...(links ?? [])].sort((a, b) => +(b.platform === song.source) - +(a.platform === song.source))) {
        const ref = readSongLink(link.url);
        if (!ref || typeof ref === "string") continue;
        track = await songFromLink(ref).catch(() => undefined);
        if (track) break;
      }
      if (!track) throw new Error("No encontré un enlace para guardar esta canción.");
      await likeSong(track);
      haptic("confirm");
      setKept((k) => ({ ...k, [song.queueId]: "saved" }));
    } catch (e) {
      setKept(({ [song.queueId]: _, ...rest }) => rest);
      notify(message(e), "error");
    }
  };
  const add = async (r: JamResult, next = false) => {
    if (added[r.key]) return notify("Ya está en la cola");
    setAdded((a) => ({ ...a, [r.key]: true }));
    haptic();
    try {
      const res = await jamAsk("add", { body: { key: r.key, next } });
      // «Añadida» already shows in the row's own check: a notice would only cover the next songs.
      if (res.already) notify("Ya estaba en la cola");
      else if (next) notify("Sonará después de esta", "success");
      refreshJam();
    } catch (e) {
      setAdded(({ [r.key]: _, ...rest }) => rest);
      notify(message(e), "error");
    }
  };
  // The sheet goes first: leaving at once would show the way in again while it closes.
  const leave = () => { haptic("confirm"); onClose(); setTimeout(leaveJam, 260); };

  if (status === "ended" || (status === "missing" && !state))
    return (
      <div className="jam-panel jam-over">
        <span className="jam-over-icon" aria-hidden="true">{status === "ended" ? <Radio size={28} /> : <WifiOff size={28} />}</span>
        <h2>{status === "ended" ? "La JAM terminó" : "No encuentro la JAM"}</h2>
        <p className="jam-lead">{status === "ended" ? "Gracias por la música. Lo que guardaste está en tu biblioteca." : "Puede que ya haya terminado o que el otro teléfono no tenga conexión. Pide el enlace de nuevo."}</p>
        {status === "missing" && <button className="button primary jam-wide" onClick={() => { haptic(); joinJam(session.link, session.name); }}><RefreshCw size={18} /> Intentar de nuevo</button>}
        <button className={"button jam-wide " + (status === "ended" ? "primary" : "secondary")} onClick={leave}>{status === "ended" ? "Listo" : "Salir"}</button>
      </div>
    );

  const position = jamPosition(state);
  const total = state?.duration || current?.duration || 0;
  return (
    <div className="jam-panel jam-room">
      <div className="jam-head">
        <span className="jam-badge"><Radio size={14} /> JAM</span>
        <span className={"jam-live" + (status === "live" ? "" : " waiting")} role="status"><i /> {STATUS[status]}</span>
        <span className="jam-me">{session.name}{dj && <b className="dj-tag">DJ</b>}</span>
      </div>

      <section className="jam-now" aria-label="Sonando en la JAM">
        <Cover key={current?.queueId ?? "none"} track={current} size="medium" className="jam-now-cover" />
        <div className="jam-now-copy">
          {state ? (
            <>
              <strong>{current?.title ?? "Nada suena todavía"}</strong>
              <span>{current?.artist ?? "Añade la primera canción"}</span>
              {current?.guest && <small>{current.guestId === me ? "La pusiste tú" : "La puso " + current.guest}</small>}
            </>
          ) : (
            <><i className="skeleton" /><i className="skeleton short" /></>
          )}
        </div>
        {current && (
          <button className={"icon-button jam-keep" + (kept[current.queueId] ? " on" : "")} disabled={kept[current.queueId] === "saving"}
            aria-label={kept[current.queueId] === "saved" ? "Guardada en tu biblioteca" : "Guardar en mi biblioteca"} aria-pressed={kept[current.queueId] === "saved"} onClick={() => void save(current)}>
            {kept[current.queueId] === "saving" ? <RefreshCw className="spin" size={20} /> : <Heart size={22} fill={kept[current.queueId] === "saved" ? "currentColor" : "none"} />}
          </button>
        )}
        <div className="jam-time" aria-hidden="true">
          <small>{clockText(position)}</small>
          <span><i style={{ transform: `scaleX(${total ? Math.min(1, position / total) : 0})` }} /></span>
          <small>{clockText(total)}</small>
        </div>
      </section>
      {dj && (
        <div className="jam-controls" role="group" aria-label="Controles de DJ">
          <button className="icon-button" aria-label="Anterior" onClick={() => void run(() => jamAsk("control", { body: { action: "previous" } }))}><SkipBack size={24} fill="currentColor" /></button>
          <button className="jam-play" aria-label={state?.playing ? "Pausar" : "Reproducir"} onClick={() => void run(jamToggle)}>
            {state?.playing ? <Pause size={26} fill="currentColor" /> : <Play size={26} fill="currentColor" />}
          </button>
          <button className="icon-button" aria-label="Siguiente" onClick={() => void run(() => jamAsk("control", { body: { action: "next" } }))}><SkipForward size={24} fill="currentColor" /></button>
        </div>
      )}

      {dj && welcomeDj && <p className="jam-dj-hello" role="status">Ya eres DJ: pausa, salta y pon canciones</p>}

      <div className="search-field jam-search">
        <Search size={20} />
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Busca o pega un enlace" aria-label="Buscar una canción para la JAM" enterKeyHint="search"
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape" && query) { e.stopPropagation(); setQuery(""); } }} />
        {query && <button className="icon-button" aria-label="Limpiar búsqueda" onClick={() => setQuery("")}><X size={18} /></button>}
      </div>

      {query.trim().length > 1 ? (
        <JamResults query={query.trim()} dj={dj} taps={taps} added={added} onAdd={add}
          onPlay={async (r) => { if (await playNow("add", { key: r.key, play: true })) setAdded((a) => ({ ...a, [r.key]: true })); }} />
      ) : (
        <>
          <div className="jam-tabs" role="tablist" aria-label="Ver">
            {([["queue", "Cola"], ["lyrics", "Letra"]] as const).map(([id, label]) => (
              <button key={id} role="tab" aria-selected={tab === id} onClick={() => { haptic(); setTab(id); }}>
                {tab === id && <motion.span className="jam-tab-bg" layoutId={reduced ? undefined : "jam-tab"} transition={{ type: "spring", stiffness: 520, damping: 40 }} />}
                <span>{label}{id === "queue" && !!state?.upcoming.length && <small>{state.upcoming.length}</small>}</span>
              </button>
            ))}
          </div>
          {tab === "lyrics"
            ? <JamLyricsView song={current} position={position} />
            : <JamQueue session={session} dj={dj} taps={taps} kept={kept} onSave={save} onPlay={(s) => void playNow("play", { queueId: s.queueId })} run={run} notify={notify} />}
        </>
      )}
      <button className="button danger jam-wide jam-leave" onClick={leave}><LogOut size={18} /> Salir de la JAM</button>
    </div>
  );
}

function JamResults({ query, dj, taps, added, onAdd, onPlay }: {
  query: string; dj: boolean; taps: boolean; added: Record<string, boolean>;
  onAdd: (r: JamResult, next?: boolean) => void; onPlay: (r: JamResult) => void;
}) {
  const [found, setFound] = useState<{ query: string; results: JamResult[]; error?: string; link?: boolean }>();
  const isLink = LINK.test(query);
  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void jamAsk("search", { params: { q: query.slice(0, 280) } })
        .then((r) => live && setFound({ query, results: r.results ?? [], error: r.error, link: r.link }))
        .catch((e) => live && setFound({ query, results: [], error: message(e) }));
    }, isLink ? 50 : 500);
    return () => { live = false; clearTimeout(timer); };
  }, [query]);
  // What is on screen must belong to the words in the field: older results can no longer be tapped.
  if (found?.query !== query)
    return <div className="jam-list" role="status" aria-label={isLink ? "Abriendo el enlace" : "Buscando"}>{[0, 1, 2, 3].map((n) => <div className="skeleton jam-skeleton" key={n} />)}</div>;
  if (!found.results.length) return <p className="jam-empty">{found.error || "No encontré canciones con eso. Prueba con otras palabras."}</p>;
  return (
    <div className="jam-list">
      {found.results.map((r) => (
        <div className="jam-row" key={r.key}>
          <button className="jam-song" aria-label={(taps ? "Reproducir ya " : "Añadir a la cola ") + r.title + ", de " + r.artist} onClick={() => (taps ? onPlay(r) : onAdd(r))}>
            <Cover track={r} size="small" />
            <span><strong>{r.title}</strong><small>{r.source === "spotify" ? "Spotify" : "YouTube"} · {r.artist}{r.duration ? " · " + clockText(r.duration) : ""}</small></span>
          </button>
          {dj && !added[r.key] && <button className="icon-button" aria-label={"Poner " + r.title + " después de esta"} onClick={() => onAdd(r, true)}><ListStart size={20} /></button>}
          <button className={"icon-button jam-add" + (added[r.key] ? " done" : "")} aria-label={added[r.key] ? r.title + " ya está en la cola" : "Añadir " + r.title + " a la cola"} onClick={() => onAdd(r)}>
            {added[r.key] ? <Check size={20} /> : <Plus size={20} />}
          </button>
        </div>
      ))}
    </div>
  );
}

function JamQueue({ session, dj, taps, kept, onSave, onPlay, run, notify }: {
  session: GuestSession; dj: boolean; taps: boolean; kept: Record<string, "saving" | "saved">;
  onSave: (song: JamSong) => void; onPlay: (song: JamSong) => void;
  run: (task: () => Promise<unknown>, done?: string) => Promise<boolean>; notify: Notify;
}) {
  const upcoming = session.state?.upcoming ?? [];
  const [order, setOrder] = useState(upcoming);
  const [open, setOpen] = useState<string>();
  const held = useRef(false);
  // While a song is in the finger, the phone's news wait.
  useEffect(() => { if (!held.current) setOrder(upcoming); }, [session.state]);
  if (!session.state) return <div className="jam-list">{[0, 1, 2].map((n) => <div className="skeleton jam-skeleton" key={n} />)}</div>;
  if (!order.length) return <p className="jam-empty">La cola está vacía. Busca una canción arriba y añádela.</p>;
  const drop = async (song: JamSong) => {
    const to = order.findIndex((s) => s.queueId === song.queueId);
    const from = upcoming.findIndex((s) => s.queueId === song.queueId);
    if (from >= 0 && to >= 0 && from !== to) {
      if (!dj && (to === 0 || from === 0)) notify("Solo un DJ puede cambiar la que sigue");
      else await run(() => jamAsk("move", { body: { queueId: song.queueId, to } }));
    }
    held.current = false;
    setOrder(jamGuest()?.state?.upcoming ?? []);
  };
  return (
    <Reorder.Group as="div" axis="y" values={order} onReorder={setOrder} className="jam-list">
      {order.map((song, index) => (
        <QueueRow key={song.queueId} song={song} me={session.me} movable={dj || index > 0} taps={taps} open={open === song.queueId}
          onMenu={() => { haptic(); setOpen(open === song.queueId ? undefined : song.queueId); }}
          onTap={() => { if (taps) onPlay(song); else setOpen(open === song.queueId ? undefined : song.queueId); }}
          onGrab={() => { held.current = true; setOpen(undefined); haptic(); }} onDrop={() => void drop(song)}>
          {dj && index > 0 && <button onClick={() => { setOpen(undefined); void run(() => jamAsk("move", { body: { queueId: song.queueId, to: 0 } }), "Sonará después de esta"); }}><ListStart size={18} /> Después</button>}
          <button disabled={!!kept[song.queueId]} onClick={() => onSave(song)}>
            <Heart size={18} fill={kept[song.queueId] === "saved" ? "currentColor" : "none"} /> {kept[song.queueId] === "saved" ? "Guardada" : kept[song.queueId] ? "Guardando…" : "Guardar"}
          </button>
          {song.guest && <button className="danger" onClick={() => { setOpen(undefined); void run(() => jamAsk("remove", { body: { queueId: song.queueId } }), "Quitada de la cola"); }}><Trash2 size={18} /> Quitar</button>}
        </QueueRow>
      ))}
    </Reorder.Group>
  );
}

function QueueRow({ song, me, movable, taps, open, onMenu, onTap, onGrab, onDrop, children }: {
  song: JamSong; me: string; movable: boolean; taps: boolean; open: boolean;
  onMenu: () => void; onTap: () => void; onGrab: () => void; onDrop: () => void; children: React.ReactNode;
}) {
  const grip = useDragControls();
  const reduced = useReducedMotion();
  return (
    <Reorder.Item as="div" value={song} dragListener={false} dragControls={grip} onDragEnd={onDrop} className={"jam-item" + (open ? " open" : "")}
      transition={{ duration: reduced ? 0 : 0.2, ease: settle }} whileDrag={{ scale: reduced ? 1 : 1.02, zIndex: 2, backgroundColor: "#2a2a2a" }}>
      <div className="jam-row">
        <button className="jam-song" aria-label={(taps ? "Reproducir ya " : "Opciones de ") + song.title + ", de " + song.artist} aria-expanded={taps ? undefined : open} onClick={onTap}>
          <Cover track={song} size="small" />
          <span><strong>{song.title}</strong><small>{song.guest && <em>{song.guestId === me ? "Tú" : "De " + song.guest}</em>}{song.artist}</small></span>
        </button>
        <button className="icon-button" aria-label={"Opciones de " + song.title} aria-expanded={open} onClick={onMenu}><MoreVertical size={19} /></button>
        {movable ? (
          <button className="icon-button jam-grip" aria-label={"Arrastra para mover " + song.title} onPointerDown={(e) => { onGrab(); grip.start(e); }}><GripVertical size={19} /></button>
        ) : <span className="jam-grip-gap" aria-hidden="true" />}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div className="jam-row-actions" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }}
            transition={{ duration: reduced ? 0 : 0.2, ease: settle }}><div>{children}</div></motion.div>
        )}
      </AnimatePresence>
    </Reorder.Item>
  );
}

function JamLyricsView({ song, position }: { song?: JamSong; position: number }) {
  const [lyrics, setLyrics] = useState<{ id: string; data?: JamLyrics }>();
  useEffect(() => {
    if (!song) return;
    let live = true;
    const id = song.queueId;
    // A moment first: skipping through songs must not ask for each one's lyrics.
    const timer = setTimeout(() => {
      void jamAsk("lyrics", { params: { id } }).then((data) => live && setLyrics({ id, data })).catch(() => live && setLyrics({ id }));
    }, lyrics ? 900 : 150);
    return () => { live = false; clearTimeout(timer); };
  }, [song?.queueId]);
  if (!song) return <p className="jam-empty">Aquí verás la letra de lo que suene.</p>;
  if (lyrics?.id !== song.queueId) return <div className="lyrics-loading jam-lyrics" role="status" aria-label="Buscando la letra"><i className="skeleton" /><i className="skeleton" /><i className="skeleton" /></div>;
  const data = lyrics.data;
  if (!data) return <p className="jam-empty">No pude traer la letra.</p>;
  if (data.instrumental) return <p className="jam-empty">Es instrumental: no tiene letra.</p>;
  if (!data.timed?.length && !data.plain) return <p className="jam-empty">No encontré la letra de esta canción.</p>;
  return (
    <div className="lyrics jam-lyrics">
      {data.timed?.length ? <SyncedLyrics lines={data.timed} position={position + 0.25} onSeek={() => {}} /> : <p className="lyrics-plain">{data.plain}</p>}
      {data.source && <small className="lyrics-credit">Letra: {data.source}</small>}
    </div>
  );
}
