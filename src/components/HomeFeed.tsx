import { useEffect, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import { ArrowUpRight, ChevronRight, Play, RefreshCw } from "lucide-react";
import { Audio, Auth, isNative, type ConnectionStatus, type FeedItem, type FeedShelf } from "../native";
import { unwrapSpotifyTrack } from "../core/SpotifyLibrary";
import { settle } from "../core/motion";
import type { HomeCards } from "../core/homeLayout";
import type { QueueItem } from "../core/types";
import { getTaste } from "../core/taste";
import { byTaste, feedMoods, moodShelves, nextFeedRound, pickWindow, rotateShelves, withoutGeneric } from "../core/feedRotation";

export type Provider = "youtube" | "spotify";
type Feed = { shelves: FeedShelf[]; loading: boolean; error?: string };
const empty: Feed = { shelves: [], loading: false };
const names = { youtube: "YouTube Music", spotify: "Spotify" };
/** After this long in the background, Inicio asks the providers for fresh picks on return. */
export const FEED_STALE_MS = 30 * 60_000;

let moodChips: { title: string; params: string }[] | undefined;

async function loadFeed(provider: Provider, round: number): Promise<FeedShelf[]> {
  if (provider === "youtube") {
    const [home, taste, releases] = await Promise.all([
      Auth.youtubeHome(), getTaste(),
      Auth.youtubeShelves({ page: "FEmusic_new_releases" }).catch(() => ({ shelves: [] as FeedShelf[] })),
    ]);
    const base = byTaste(withoutGeneric(home.shelves ?? []), taste);
    // New music for everyone, reduced to your artists and the ones near them. Without any, no section.
    // Nor what another section of this same screen already shows.
    const seen = new Set(base.flatMap((shelf) => shelf.items.map((item) => item.id)));
    const mine = byTaste(releases.shelves ?? [], taste, true, 1).flatMap((shelf) => shelf.items)
      .filter((item) => !seen.has(item.id) && !!seen.add(item.id));
    const news: FeedShelf[] = mine.length >= 2 ? [{ title: "Novedades cerca de tus artistas", items: mine.slice(0, 20) }] : [];
    // A different mood each reload brings sections the plain feed does not have.
    try {
      moodChips ??= feedMoods((await Auth.youtubeHomeChips()).chips ?? []);
      const mood = moodChips.length ? moodChips[round % moodChips.length] : undefined;
      if (mood) {
        const extra = moodShelves(mood.title, byTaste(withoutGeneric((await Auth.youtubeHome({ params: mood.params })).shelves ?? []), taste, true), base);
        const rotated = rotateShelves(base, round);
        return [...rotated.slice(0, 1), ...news, ...extra, ...rotated.slice(1)];
      }
    } catch { /* the plain feed is still good */ }
    const rotated = rotateShelves(base, round);
    return [...rotated.slice(0, 1), ...news, ...rotated.slice(1)];
  }
  // Your Spotify favourites from the last weeks and months: another 20 each reload.
  const [short, medium] = await Promise.all([
    Auth.spotifyRequest({ path: "/me/top/tracks?time_range=short_term&limit=50" }),
    Auth.spotifyRequest({ path: "/me/top/tracks?time_range=medium_term&limit=50" }).catch(() => ({ data: { items: [] } })),
  ]);
  if (!Array.isArray(short.data?.items)) throw Error("Spotify no entregó tus canciones principales.");
  const seen = new Set<string>();
  const pool = [...short.data.items, ...(medium.data?.items ?? [])]
    .map(unwrapSpotifyTrack).filter((t): t is QueueItem => !!t && !seen.has(t.id) && !!seen.add(t.id));
  const tracks = pickWindow(pool, round, 20);
  return tracks.length ? [{
    title: "Tus favoritos de estas semanas",
    items: tracks.map(track => ({
      id: track.id, title: track.title, subtitle: track.artist, artworkUrl: track.artworkUrl, track,
    })),
  }] : [];
}

function useProviderFeed(provider: Provider, account: number | undefined, enabled: boolean, refresh: number) {
  const [result, setResult] = useState<{ account: number; feed: Feed }>();
  useEffect(() => {
    if (account === undefined) {
      setResult(undefined);
      return;
    }
    if (!enabled) return;
    let live = true;
    setResult(current => ({
      account, feed: { shelves: current?.account === account ? current.feed.shelves : [], loading: true },
    }));
    void loadFeed(provider, nextFeedRound()).then(shelves => {
      if (live) setResult({ account, feed: { shelves, loading: false } });
    }).catch((error: unknown) => {
      if (!live) return;
      const message = provider === "youtube" && error instanceof Object && "message" in error
        ? String(error.message) : `No se pudo cargar ${names[provider]}. Reintenta o revisa la conexión.`;
      setResult(current => ({ account, feed: {
        shelves: current?.account === account ? current.feed.shelves : [], loading: false, error: message,
      } }));
    });
    return () => { live = false; };
  }, [provider, account, enabled, refresh]);
  return account !== undefined && result?.account === account ? result.feed : empty;
}

/** One provider's recommendations on Inicio, with the covers laid out as chosen in «Editar inicio». */
export function ProviderFeed({ provider, cards, active, status, invite, onPlay, onCollection, onConnect, renderArt, refreshSignal = 0, onLoading }: {
  provider: Provider;
  cards: HomeCards;
  active: boolean;
  /** Without any account, the first of the two offers to connect; a disconnected one is otherwise silent. */
  invite?: boolean;
  /** Bumped by «deslizar hacia abajo» on Inicio: asks every source again. */
  refreshSignal?: number;
  onLoading?: (provider: Provider, loading: boolean) => void;
  status: ConnectionStatus;
  onPlay: (items: QueueItem[], index: number) => void;
  onCollection: (item: FeedItem) => void;
  onConnect: () => void;
  renderArt: (item: FeedItem) => ReactNode;
}) {
  const [expanded, setExpanded] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const [started, setStarted] = useState(active);
  const [error, setError] = useState("");
  const reduced = useReducedMotion();
  useEffect(() => { if (active) setStarted(true); }, [active]);
  const connected = provider === "youtube" ? !!(status.youtubeSession || status.youtube) : !!(status.spotify || status.oauth);
  const account = (provider === "youtube" ? status.youtubeRevision : status.spotifyRevision) ?? 0;
  const feed = useProviderFeed(provider, isNative && connected ? account : undefined, started, revision + refreshSignal);
  useEffect(() => { onLoading?.(provider, feed.loading); }, [feed.loading]);
  useEffect(() => () => onLoading?.(provider, false), []);
  // Back to MURMUR after a while: the providers' algorithms have new picks, ask again.
  useEffect(() => {
    let hiddenAt = 0;
    const change = () => {
      if (document.visibilityState === "hidden") { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt > FEED_STALE_MS) setRevision(value => value + 1);
    };
    document.addEventListener("visibilitychange", change);
    return () => document.removeEventListener("visibilitychange", change);
  }, []);
  if (!isNative) return null;
  if (!connected) return invite ? (
    <section className="home-block home-invite" aria-label="Conectar tu música">
      <h2>Trae tu música</h2>
      <p className="feed-note">Conecta YouTube Music o Spotify y aquí verás lo que te recomiendan.</p>
      <button className="button primary" onClick={onConnect}>Conectar</button>
    </section>
  ) : null;
  const shown = cards === "medium" ? 6 : 4;
  return (
    <section className={"home-feed feed-" + provider} aria-label={names[provider]} aria-busy={feed.loading}>
      <div className="feed-heading">
        <h2>{names[provider]}</h2>
        <span className="feed-tools">
          <button className="icon-button feed-refresh" type="button" aria-label={`Actualizar ${names[provider]}`} disabled={feed.loading}
            onClick={() => setRevision(value => value + 1)}>
            <RefreshCw size={18} className={feed.loading ? "spin" : undefined} />
          </button>
          {!status.preview && <button className="icon-button feed-external" aria-label={`Abrir la app de ${names[provider]}`}
            onClick={() => {
              setError("");
              void Audio.openProviderHome({ provider }).catch(() => setError(`No se pudo abrir ${names[provider]}.`));
            }}>
            <ArrowUpRight size={20} aria-hidden="true" />
          </button>}
        </span>
      </div>
      {error && <p className="feed-note" role="alert">{error}</p>}
      {status.preview && <p className="feed-note">Pistas de ejemplo para probar la interfaz.</p>}
      {feed.loading && !feed.shelves.length ? <div className="feed-skeleton" role="status" aria-label="Cargando tu música">
          <span className="skeleton feed-skeleton-title" />
          <div className={"feed-grid is-" + cards}>
            {[0, 1, 2, 3].map(index => <span className="feed-card" key={index} aria-hidden="true">
              <span className="skeleton feed-skeleton-cover" />
              <span className="skeleton feed-skeleton-line" />
              <span className="skeleton feed-skeleton-line short" />
            </span>)}
          </div>
        </div>
        : feed.error ? <p className="feed-note" role="status">{feed.error}</p>
        : !feed.shelves.length && !feed.loading ? <p className="feed-note">No hay música disponible en esta sección.</p> : null}
      {feed.shelves.map((shelf, index) => {
        const key = `${provider}-${index}`;
        const more = expanded.includes(key);
        const items = more || cards === "rail" ? shelf.items : shelf.items.slice(0, shown);
        const queue = shelf.items.flatMap(item => item.track ? [item.track] : []);
        return <div className="feed-shelf" key={key}>
          <div className="feed-heading">
            <h3>{shelf.title}</h3>
            {cards !== "rail" && shelf.items.length > shown && <button className="text-button feed-more" aria-expanded={more}
              onClick={() => setExpanded(current => more ? current.filter(id => id !== key) : [...current, key])}>
              {more ? "Ver menos" : "Ver más"}
            </button>}
          </div>
          <div className={"feed-grid is-" + cards}>
            <AnimatePresence initial={false} mode="popLayout">
              {items.map(item => <motion.button type="button" className="feed-card" key={item.id}
                aria-label={item.track ? `Reproducir ${item.title}` : `Abrir ${item.title}`}
                initial={{ opacity: 0, y: reduced ? 0 : 7 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: reduced ? 0 : 4, pointerEvents: "none", transition: { duration: 0.12 } }}
                transition={{ duration: reduced ? 0.1 : 0.2, ease: settle }}
                onClick={() => {
                  if (item.track) onPlay(queue, queue.findIndex(track => track.id === item.track?.id));
                  else if (item.link || item.artistId) onCollection(item);
                }}>
                <span className="feed-cover">{renderArt(item)}
                  <span className="feed-play" aria-hidden="true">
                    {item.track ? <Play fill="currentColor" size={15} /> : item.artistId ? <ArrowUpRight size={16} /> : <ChevronRight size={18} />}
                  </span>
                </span>
                <strong>{item.title}</strong>
                {item.subtitle && <small>{item.subtitle}</small>}
              </motion.button>)}
            </AnimatePresence>
          </div>
        </div>;
      })}
    </section>
  );
}
