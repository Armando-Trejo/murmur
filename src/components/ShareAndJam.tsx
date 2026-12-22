import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { motion, useIsPresent, useReducedMotion } from "framer-motion";
import { ChevronRight, Copy, Link2, LogIn, Radio, RefreshCw, Share2, Users, Wifi, X } from "lucide-react";
import { qrPath, QUIET } from "../core/qr";
import mark from "../assets/murmur-mark.png";
import { Voice, isNative } from "../native";
import { shareLinks, shareTrack, type ShareLink } from "../core/share";
import { jamSession, onJamChange, refreshJamAddress, setGuestDj, startJam, stopJam } from "../core/jam";
import { readJamLink, type JamLink } from "../core/jamGuest";
import { JamJoin, JamRoom, useJamGuest } from "./JamGuest";
import { haptic } from "../core/haptics";
import { settle } from "../core/motion";
import type { QueueItem } from "../core/types";

type Notify = (message: string, tone?: "info" | "error" | "success") => void;

/* ---------------------------------- Compartir ---------------------------------- */

function PlatformGlyph({ platform }: { platform: ShareLink["platform"] }) {
  return platform === "youtube" ? (
    <span className="share-glyph yt" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="10" fill="#ff0033" /><path d="M10 8.5v7l6-3.5z" fill="#fff" /></svg>
    </span>
  ) : (
    <span className="share-glyph sp" aria-hidden="true">
      <svg viewBox="0 0 24 24" width="22" height="22"><circle cx="12" cy="12" r="10" fill="#1ed760" /><path d="M7 9.2c3.4-1 7.2-.7 10 1M7.6 12.3c2.8-.8 5.8-.5 8.2.9M8.2 15.2c2.2-.6 4.4-.4 6.3.7" stroke="#000" strokeWidth="1.5" strokeLinecap="round" fill="none" /></svg>
    </span>
  );
}

/** "Compartir": the song's link on YouTube Music and on Spotify, only where the song really is. */
export function ShareOptions({ track, onDone, notify }: { track: QueueItem; onDone: () => void; notify: Notify }) {
  const [links, setLinks] = useState<ShareLink[] | undefined>();
  useEffect(() => {
    let live = true;
    setLinks(undefined);
    void shareLinks(track).then((found) => live && setLinks(found)).catch(() => live && setLinks([]));
    return () => { live = false; };
  }, [track.id]);
  const copy = async (link: ShareLink) => {
    try {
      await navigator.clipboard.writeText(link.url);
      haptic("confirm");
      notify("Enlace copiado");
      onDone();
    } catch { notify("No se pudo copiar el enlace", "error"); }
  };
  return (
    <div className="share-options">
      <h2>Compartir canción</h2>
      {!links ? (
        <div className="share-loading" role="status"><RefreshCw className="spin" size={18} /> Buscando la canción en YouTube Music y Spotify…</div>
      ) : !links.length ? (
        <p className="share-empty">No encontré un enlace público de esta canción.</p>
      ) : (
        links.map((link) => (
          <div className="share-row" key={link.platform}>
            <button
              className="share-main"
              onClick={() => {
                haptic();
                void shareTrack(track, link).then(onDone).catch(() => notify("No se pudo abrir Compartir", "error"));
              }}
            >
              <PlatformGlyph platform={link.platform} />
              <span>
                <strong>Enlace de {link.label}</strong>
                <small>{link.url.replace(/^https:\/\//, "")}</small>
              </span>
              <Share2 size={19} aria-hidden="true" />
            </button>
            <button className="icon-button share-copy" aria-label={"Copiar enlace de " + link.label} onClick={() => void copy(link)}>
              <Copy size={18} />
            </button>
          </div>
        ))
      )}
      {links && links.length === 1 && (
        <p className="share-note">
          {links[0].platform === "youtube" ? "No encontré esta misma canción en Spotify." : "No encontré esta misma canción en YouTube Music."}
        </p>
      )}
    </div>
  );
}

/* ------------------------------------- JAM -------------------------------------- */

/** The JAM's QR: plain black on white so any phone's camera reads it. The mark goes outside, under it. */
export function JamQr({ url, size = 264 }: { url: string; size?: number }) {
  const { d, n } = useMemo(() => qrPath(url), [url]);
  const side = n + QUIET * 2;
  return (
    <svg className="jam-qr" viewBox={`${-QUIET} ${-QUIET} ${side} ${side}`} width={size} height={size} shapeRendering="crispEdges" role="img" aria-label="Código QR para entrar a la JAM">
      <rect x={-QUIET} y={-QUIET} width={side} height={side} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

const useJam = () => useSyncExternalStore(onJamChange, jamSession);

/**
 * The invitation as it lands in WhatsApp, Telegram or a mail: a short message with the link last
 * (chat apps turn it into a card with MURMUR's image, title and description from the guest page),
 * and an HTML version with a real hyperlink for the apps that read it.
 */
export function jamInvite(url: string) {
  const text = `🎧 Te invito a mi JAM en MURMUR\nBusca y pon tus canciones, mira la letra y guarda lo que te guste. Entra desde tu MURMUR o sin instalar nada.\n\n${url}`;
  const html = `<p><b>🎧 Te invito a mi JAM en MURMUR</b></p><p>Busca y pon tus canciones, mira la letra y guarda lo que te guste. Entra desde tu MURMUR o sin instalar nada.</p>` +
    `<p><a href="${url}">Entrar a la JAM</a></p>`;
  return { title: "Te invito a mi JAM en MURMUR", text, html };
}

const sameJam = (a: JamLink, b: JamLink) =>
  a.kind === b.kind && (a.kind === "relay" ? a.secret === (b as typeof a).secret : a.base === (b as typeof a).base);

/**
 * Everything about JAMs in one sheet: start yours, join someone's or, once in, its room.
 * `start` goes straight to starting one (the player's button); `invite` is a link opened from outside.
 */
export function JamPanel({ notify, onClose, start, invite }: { notify: Notify; onClose: () => void; start?: boolean; invite?: JamLink }) {
  const hosting = useJam();
  const live = useJamGuest();
  // While the sheet closes it stays as it was: after "Salir", its invitation would walk right back in.
  const present = useIsPresent();
  const shown = useRef(live);
  if (present) shown.current = live;
  const guest = present ? live : shown.current;
  const [mode, setMode] = useState<"choose" | "host" | "join">(invite ? "join" : start ? "host" : "choose");
  const own = readJamLink(hosting?.url ?? "");
  if (guest && !(invite && !sameJam(invite, guest.link))) return <JamRoom session={guest} notify={notify} onClose={onClose} />;
  if (hosting && invite && !(own && sameJam(own, invite)))
    return (
      <div className="jam-panel jam-over">
        <span className="jam-over-icon" aria-hidden="true"><Radio size={28} /></span>
        <h2>Ya tienes tu propia JAM</h2>
        <p className="jam-lead">Para entrar a la otra, primero termina la tuya. Tu música y tu cola se quedan como están.</p>
        <button className="button primary jam-wide" onClick={() => { haptic("confirm"); void stopJam(); }}>Terminar la mía y entrar</button>
        <button className="button secondary jam-wide" onClick={onClose}>Seguir con la mía</button>
      </div>
    );
  if (hosting || mode === "host")
    return <JamHost notify={notify} onClose={onClose} onJoin={() => { setMode("join"); void stopJam(); }} />;
  if (mode === "join") return <div className="jam-panel"><JamJoin invite={invite} notify={notify} onBack={invite ? undefined : () => setMode("choose")} /></div>;
  return (
    <div className="jam-panel jam-choose">
      <div className="jam-head"><span className="jam-badge"><Radio size={14} /> JAM</span></div>
      <h2>Música entre todos</h2>
      <button className="jam-choice main" onClick={() => { haptic(); setMode("join"); }}>
        <span><LogIn size={24} /></span>
        <div><strong>Unirme a una JAM</strong><small>Pon canciones en el teléfono de tu amigo</small></div>
        <ChevronRight size={20} />
      </button>
      <button className="jam-choice" onClick={() => { haptic(); if (isNative) setMode("host"); else notify("La JAM se empieza desde la app de Android"); }}>
        <span><Radio size={24} /></span>
        <div><strong>Empezar una JAM</strong><small>La música suena aquí y todos la eligen</small></div>
        <ChevronRight size={20} />
      </button>
    </div>
  );
}

/** Starts the JAM and shows its QR, who joined and how to end it. */
function JamHost({ notify, onClose, onJoin }: { notify: Notify; onClose: () => void; onJoin: () => void }) {
  const session = useJam();
  const reduced = useReducedMotion();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const started = useRef(false);
  const begin = async () => {
    setStarting(true);
    setError("");
    try {
      await startJam();
      haptic("confirm");
    } catch (e) {
      setError((e as Error).message || "No se pudo empezar la JAM.");
    } finally { setStarting(false); }
  };
  useEffect(() => {
    // Opening the panel starts a JAM; a JAM that ends (here or from the notification) closes it.
    if (!session) { if (started.current) onClose(); else void begin(); return; }
    started.current = true;
    void refreshJamAddress();
    const timer = setInterval(() => void refreshJamAddress(), 8000);
    return () => clearInterval(timer);
  }, [!!session]);
  const guests = session?.guests ?? [];
  // Without internet the relay never answers: after a moment the QR of the phone's own network appears.
  const [local, setLocal] = useState(false);
  useEffect(() => {
    if (!session || session.online) return;
    const timer = setTimeout(() => setLocal(true), 12_000);
    return () => clearTimeout(timer);
  }, [session?.online, !!session]);
  const nearby = local && !!session?.localUrl;
  const link = (nearby ? session?.localUrl : session?.url) ?? "";
  return (
    <div className="jam-panel">
      <div className="jam-head">
        <span className="jam-badge"><Radio size={14} /> JAM</span>
        {session && <span className={"jam-live" + (session.online || nearby ? "" : " waiting")}><i /> {session.online ? "En vivo" : nearby ? "En tu red" : "Conectando…"}</span>}
      </div>
      <h2>Que tus amigos pongan música</h2>
      {error ? (
        <div className="jam-error" role="alert">
          <Wifi size={20} />
          <p>{error}</p>
          <button className="button primary" onClick={() => void begin()}>Intentar de nuevo</button>
        </div>
      ) : !session ? (
        <div className="jam-qr-card loading" role="status"><RefreshCw className="spin" size={22} /> Preparando la JAM…</div>
      ) : (
        <>
          <motion.div
            className="jam-qr-card"
            initial={{ opacity: 0, scale: reduced ? 1 : 0.94 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: reduced ? 0.1 : 0.4, ease: settle }}
          >
            <JamQr url={link} />
            <p className="jam-qr-caption"><img src={mark} alt="" width={20} height={20} /> Escanea con la cámara</p>
          </motion.div>
          <div className="jam-actions">
            <button
              className="button secondary"
              onClick={() => void (isNative
                ? Voice.shareText(jamInvite(link))
                : navigator.clipboard.writeText(link)).catch(() => {})}
            >
              <Link2 size={18} /> Enviar enlace
            </button>
            <button
              className="button danger"
              onClick={() => {
                haptic("confirm");
                void stopJam().then(() => notify("JAM terminada"));
              }}
            >
              <X size={18} /> Terminar JAM
            </button>
          </div>
          <section className="jam-guests" aria-label="Personas en la JAM">
            <h3><Users size={16} /> {guests.length ? guests.length === 1 ? "1 persona" : guests.length + " personas" : "Esperando a tus invitados"}</h3>
            {guests.map((g) => (
              <button
                type="button"
                className={"jam-guest" + (g.dj ? " dj" : "")}
                key={g.id}
                aria-pressed={!!g.dj}
                aria-label={(g.dj ? "Quitar DJ a " : "Hacer DJ a ") + g.name}
                onClick={() => { haptic(g.dj ? "tick" : "confirm"); setGuestDj(g.id, !g.dj); notify(g.dj ? g.name + " ya no es DJ" : g.name + " ahora es DJ"); }}
              >
                <b>{g.name.slice(0, 1).toUpperCase()}</b>
                {g.name}
                {g.dj && <span className="dj-tag">DJ</span>}
                {g.added > 0 && <small>{g.added} {g.added === 1 ? "canción" : "canciones"}</small>}
              </button>
            ))}
            {guests.length > 0 && <p className="jam-guests-note">Toca a alguien para hacerlo DJ: podrá pausar, saltar y poner canciones primero. Los demás buscan, pegan enlaces, añaden y ordenan.</p>}
          </section>
          <p className="jam-help">
            {nearby
              ? "Este código funciona en tu mismo Wi-Fi o en el hotspot de este teléfono, aunque no haya internet."
              : "Entran desde cualquier red, con Wi-Fi o datos, desde su MURMUR o sin instalar nada. Puedes bloquear el teléfono: la JAM sigue."}
            {" "}Lo que añadan no cambia tus recomendaciones, salvo que tú le des ♥.
          </p>
          {session.localUrl && (
            <button type="button" className="jam-net" onClick={() => { haptic("tick"); setLocal(!nearby); }}>
              <Wifi size={15} /> {nearby ? "Usar el código para cualquier red" : "¿Sin internet? Usar el código de tu red"}
            </button>
          )}
        </>
      )}
      {!guests.length && <button type="button" className="jam-net quiet" onClick={() => { haptic("tick"); onJoin(); }}><LogIn size={15} /> ¿Te invitaron? Unirme a una JAM</button>}
    </div>
  );
}

/** The top bar's way in: join or start, with a dot while you are in one. */
export function JamTopButton({ onOpen }: { onOpen: () => void }) {
  const live = !!useJam();
  const guest = useJamGuest();
  const on = live || (!!guest && guest.status !== "ended");
  return (
    <button className={"icon-button jam-top" + (on ? " live" : "")} aria-label={on ? "Abrir la JAM" : "JAM: unirme o empezar una"} onClick={() => { haptic(); onOpen(); }}>
      <Radio size={22} />
    </button>
  );
}

/** While you are a guest in a JAM and look at the rest of MURMUR, one tap takes you back. */
export function JamStrip({ onOpen }: { onOpen: () => void }) {
  const guest = useJamGuest();
  if (!guest) return null;
  const song = guest.state?.current;
  const text = guest.status === "ended" ? "La JAM terminó" : guest.status === "live" && song ? song.title + " · " + song.artist
    : guest.status === "live" ? "Estás en la JAM" : guest.status === "missing" ? "No encuentro la JAM" : guest.status === "lost" ? "Reconectando con la JAM…" : "Entrando a la JAM…";
  return (
    <button className="jam-strip" onClick={() => { haptic(); onOpen(); }}>
      <span className="jam-badge"><Radio size={13} /> JAM</span><b>{text}</b><ChevronRight size={18} />
    </button>
  );
}

/** The player's JAM button: shows that a JAM is live and how many joined. */
export function JamButton({ onOpen }: { onOpen: () => void }) {
  const session = useJam();
  return (
    <button className={"mix-now jam-button" + (session ? " live" : "")} onClick={() => { haptic(); onOpen(); }}>
      <Radio size={18} />
      JAM{session && session.guests.length > 0 && <span className="jam-count" aria-label={session.guests.length + " invitados"}>{session.guests.length}</span>}
    </button>
  );
}
