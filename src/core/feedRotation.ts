import type { FeedItem, FeedShelf } from "../native";
import { affinity, type Taste } from "./taste";

/**
 * Each reload of «Para ti» should look new, like pulling to refresh in Spotify or YouTube Music.
 * The providers answer almost the same feed twice in a row, so MURMUR varies what it shows:
 * a different mood of YouTube Music each time, the sections in another order and other songs first
 * inside each one, and another slice of your Spotify favourites.
 */
const ROUND_KEY = "murmur.feedRound";

/** A new number on every load (kept between sessions, so opening the app also shows something new). */
export function nextFeedRound() {
  if (typeof localStorage === "undefined") return 0;
  const round = (Number(localStorage.getItem(ROUND_KEY)) || 0) + 1;
  try { localStorage.setItem(ROUND_KEY, String(round)); } catch { /* ignore */ }
  return round;
}

const rotate = <T,>(items: T[], by: number) => {
  if (items.length < 2) return items;
  const k = ((by % items.length) + items.length) % items.length;
  return [...items.slice(k), ...items.slice(0, k)];
};

/** The first section stays (it is what you play the most); the rest change order and lead songs. */
export function rotateShelves(shelves: FeedShelf[], round: number): FeedShelf[] {
  if (shelves.length < 2) return shelves;
  const [first, ...rest] = shelves;
  return [first, ...rotate(rest, round)].map((shelf, index) => ({
    ...shelf,
    // Long carousels start on other cards; short ones (mixes, recaps) keep their order.
    items: index > 0 && shelf.items.length > 6 ? rotate(shelf.items, round * 4) : shelf.items,
  }));
}

/** Moods worth a section on Inicio (podcasts and sleep are not «para ti» music). */
export const feedMoods = (chips: { title: string; params: string }[]) =>
  chips.filter((chip) => chip.params && !/p[oó]dcast|dormir|sleep/i.test(chip.title));

/**
 * One or two sections from this round's mood, titled with it («Energía · Rap»), without repeating a
 * section the main feed already has.
 */
export function moodShelves(mood: string, shelves: FeedShelf[], existing: FeedShelf[], max = 2): FeedShelf[] {
  const taken = new Set(existing.map((shelf) => shelf.title.toLowerCase()));
  return shelves
    .filter((shelf) => shelf.items.length >= 4 && !taken.has(shelf.title.toLowerCase()) && !/personalizad/i.test(shelf.title))
    .slice(0, max)
    .map((shelf) => ({ ...shelf, title: `${mood} · ${shelf.title}` }));
}

/** `size` songs from a bigger pool, a different slice each round. */
export function pickWindow<T>(pool: T[], round: number, size: number): T[] {
  if (pool.length <= size) return pool;
  return rotate(pool, round * size).slice(0, size);
}

/**
 * YouTube Music's own editorial playlists («RDCLAK5uy_…», by «YouTube Music») are generic music for
 * everyone, not the owner's taste: they are left out of Inicio. Community playlists («PL…»), the
 * owner's personal mixes («RDTMAK…», «My Mix»), albums, artists and songs stay. A section that ends
 * up nearly empty goes too.
 */
export const genericPlaylist = (item: { id?: string; subtitle?: string; link?: string }) =>
  !!item.id?.startsWith("RDCLAK") ||
  (!!item.link?.includes("playlist?list=") && !item.id?.startsWith("RD") && /(^|[•·]\s*)YouTube Music\s*$/i.test(item.subtitle ?? ""));

export function withoutGeneric(shelves: FeedShelf[]): FeedShelf[] {
  return shelves
    .map((shelf) => ({ shelf, items: shelf.items.filter((item) => !genericPlaylist(item)) }))
    .filter(({ shelf, items }) => items.length >= Math.min(3, shelf.items.length) && items.length > 0)
    .map(({ shelf, items }) => ({ ...shelf, items }));
}

/** YouTube Music's own mixes for the account («My Mix», «Supermix», «Discover Mix»…). */
const personalMix = (item: Pick<FeedItem, "id">) => /^RD(TMAK|MM)/.test(item.id);
const NOT_NAMES = /^(sencillo|single|[aá]lbum|ep|playlist|lista|canci[oó]n|song|video|artista|artist|youtube music|m[uú]sica|\d.*)$/i;

/**
 * How much a card is the owner's: 0..1 from the artists it names. Undefined when it names none (a
 * community playlist), so nothing can be said about it.
 */
export function cardAffinity(item: FeedItem, taste: Taste): number | undefined {
  if (personalMix(item)) return 1;
  if (item.track) return affinity(taste, item.track.artist);
  if (item.artistId) return affinity(taste, item.title);
  const names = (item.subtitle ?? "").split(/\s*[•·,&]\s*|\s+y\s+/).map((n) => n.trim()).filter((n) => n && !NOT_NAMES.test(n));
  const named = names.map((n) => affinity(taste, n));
  const best = Math.max(0, ...named);
  if (best > 0) return best;
  // An album always names who made it; a playlist names its author, which says nothing.
  return item.id.startsWith("MPREb") ? 0 : undefined;
}

/**
 * Keeps each section close to the owner: cards by their artists and the ones near them come first, and
 * unknown ones stay only as a few at the end (`strict`: none, for new releases and moods, which the
 * providers fill with what is popular for everyone). A section without enough of them goes.
 * With no taste yet (new account) everything stays as the provider sent it.
 */
export function byTaste(shelves: FeedShelf[], taste: Taste, strict = false, min = 3): FeedShelf[] {
  if (!Object.keys(taste.artists).length) return shelves;
  return shelves.flatMap((shelf) => {
    const scored = shelf.items.map((item) => ({ item, score: cardAffinity(item, taste) }));
    const yours = scored.filter((s) => (s.score ?? 0) > 0);
    const unsaid = scored.filter((s) => s.score === undefined);
    const strangers = scored.filter((s) => s.score === 0);
    if (strict) return yours.length >= min ? [{ ...shelf, items: yours.map((s) => s.item) }] : [];
    const kept = [...yours, ...unsaid, ...strangers.slice(0, Math.floor(yours.length / 3))];
    return kept.length >= Math.min(min, shelf.items.length) && kept.length ? [{ ...shelf, items: kept.map((s) => s.item) }] : [];
  });
}
