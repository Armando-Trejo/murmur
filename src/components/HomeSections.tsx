import { useMemo, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Play } from "lucide-react";
import { db } from "../core/db";
import { haptic } from "../core/haptics";
import { dialPicks, quickPicks, tilePicks, type HomePick } from "../core/homePicks";
import type { HistoryEntry, QueueItem } from "../core/types";
import { Cover } from "./Cover";

interface Props {
  tracks: QueueItem[];
  history: HistoryEntry[];
  currentId?: string;
  onPlay: (items: QueueItem[], index: number) => void;
  onOpen: (playlistId: string) => void;
}

/** The choice stays put while Inicio is open: playing a song does not move the square under your finger. */
function usePicks<T>(choose: (source: Parameters<typeof dialPicks>[0]) => T[], { tracks, history }: Props): T[] | undefined {
  const playlists = useLiveQuery(() => db.playlists.toArray(), []);
  const kept = useRef<{ size: string; picks: T[] }>();
  return useMemo(() => {
    if (!playlists) return kept.current?.picks;
    const size = tracks.length + ":" + playlists.length;
    if (kept.current?.size !== size || !kept.current.picks.length) kept.current = { size, picks: choose({ tracks, history, playlists }) };
    return kept.current.picks;
  }, [playlists, tracks, history]);
}

function usePress(picks: HomePick[], { onPlay, onOpen }: Props) {
  return (pick: HomePick) => {
    haptic();
    if (pick.playlistId) return onOpen(pick.playlistId);
    const songs = picks.flatMap((other) => other.track ?? []);
    onPlay(songs, songs.findIndex((song) => song.id === pick.id));
  };
}

const Empty = ({ title }: { title: string }) => (
  <section className="home-block"><h2>{title}</h2><p className="feed-note">Se llena sola con lo que escuchas y guardas.</p></section>
);

/** «Tu cuadrícula»: big covers, nine to a page. */
export function HomeDial(props: Props) {
  const picks = usePicks(dialPicks, props);
  const press = usePress(picks ?? [], props);
  const [page, setPage] = useState(0);
  if (!picks) return null;
  if (!picks.length) return <Empty title="Tu cuadrícula" />;
  const pages = [picks.slice(0, 9), picks.slice(9)].filter((items) => items.length);
  return (
    <section className="home-block" aria-labelledby="dial-title">
      <h2 id="dial-title">Tu cuadrícula</h2>
      <div className={"dial-pages" + (pages.length > 1 ? " has-more" : "")}
        onScroll={(event) => setPage(Math.round(event.currentTarget.scrollLeft / event.currentTarget.clientWidth))}>
        {pages.map((items, index) => (
          <div className="dial-page" key={index}>
            {items.map((pick) => (
              <button key={pick.id} className={"dial-card" + (pick.id === props.currentId ? " is-current" : "")}
                aria-label={(pick.playlistId ? "Abrir " : "Reproducir ") + pick.title} onClick={() => press(pick)}>
                <Cover track={pick.cover} />
                <span><b>{pick.title}</b></span>
              </button>
            ))}
          </div>
        ))}
      </div>
      {pages.length > 1 && <div className="dial-dots" aria-hidden="true">{pages.map((_, index) => <i key={index} className={index === page ? "on" : ""} />)}</div>}
    </section>
  );
}

/** «Accesos directos»: two columns of compact rows. */
export function HomeTiles(props: Props) {
  const picks = usePicks(tilePicks, props);
  const press = usePress(picks ?? [], props);
  if (!picks) return null;
  if (!picks.length) return <Empty title="Accesos directos" />;
  return (
    <section className="home-block home-tiles" aria-label="Accesos directos">
      {picks.map((pick) => (
        <button key={pick.id} className={"home-tile" + (pick.id === props.currentId ? " is-current" : "")}
          aria-label={(pick.playlistId ? "Abrir " : "Reproducir ") + pick.title} onClick={() => press(pick)}>
          <Cover track={pick.cover} size="small" />
          <b>{pick.title}</b>
        </button>
      ))}
    </section>
  );
}

/** «Redescubre lo tuyo»: columns of four songs that slide. */
export function HomeQuick(props: Props) {
  const picks = usePicks(quickPicks, props);
  if (!picks) return null;
  if (!picks.length) return <Empty title="Redescubre lo tuyo" />;
  return (
    <section className="home-block" aria-labelledby="quick-title">
      <div className="feed-heading">
        <h2 id="quick-title">Redescubre lo tuyo</h2>
        <button className="home-play-all" onClick={() => { haptic(); props.onPlay(picks, 0); }}>
          <Play size={14} fill="currentColor" aria-hidden="true" /> Reproducir
        </button>
      </div>
      <div className="quick-rows">
        {picks.map((track, index) => (
          <button key={track.id} className={"quick-row" + (track.id === props.currentId ? " is-current" : "")}
            aria-label={`Reproducir ${track.title}, de ${track.artist}`} onClick={() => { haptic(); props.onPlay(picks, index); }}>
            <Cover track={track} size="small" />
            <span><b>{track.title}</b><small>{track.artist}</small></span>
          </button>
        ))}
      </div>
    </section>
  );
}
