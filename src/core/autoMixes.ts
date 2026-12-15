import { isNative } from "../native";
import { tasteHistory } from "./tasteGuard";
import { db } from "./db";
import { normalize } from "./FanUploadParser";
import { creditedArtists } from "../components/ArtistProfile";
import { generateBlendMixes, songKey } from "./blendMixes";
import { because, discovery, hiddenGems, liveByYours, mixContext, newArtists, recentSeeds, rediscover, releases, type MadeMix, type MixContext } from "./discoverMixes";
import { getTaste } from "./taste";
import type { HistoryEntry, Playlist, QueueItem } from "./types";

/**
 * "Hecho para ti": playlists MURMUR keeps up to date by itself.
 *
 * - Descubrimiento diario and semanal: only songs not heard or saved on Spotify, YouTube Music or here.
 * - The rest of the row (discoverMixes.ts): new from your artists, artists you miss, live takes by
 *   yours, because you played…, hidden songs and old favourites. Each renews on its own clock.
 * - Mezclas MURMUR (blendMixes.ts), refreshed twice a day.
 *
 * It learns from what you do: full listens and saves raise an artist, quick skips lower it, and a
 * skipped recommendation stops that artist from being suggested again soon.
 */

export const DAILY_ID = "auto:discover-daily";
export const WEEKLY_ID = "auto:discover-weekly";
export const AUTO_PREFIX = "auto:";
const STATE_KEY = "auto:state:v1";

/** Raised when the playlists start being made another way: the ones from before are renewed at once. */
const RECIPE = 4;

interface AutoState {
  recipe?: number;
  daily?: string; // day key of the last daily build
  weekly?: string; // week key of the last weekly build
  blends?: number; // time of the last blend refresh
  /** When each of the other playlists was last made. */
  built?: Record<string, number>;
  /** When each artist last started a playlist, so the next ones start from others. */
  seeds?: Record<string, number>;
  /** Every song ever recommended, with the day it was suggested, to learn from what happened next. */
  suggested: Record<string, { at: number; artist: string }>;
}

export const dayKey = (date = new Date()) => date.toISOString().slice(0, 10);
/** Monday-based week key, so the weekly discovery renews at the start of each week. */
export function weekKey(date = new Date()) {
  const monday = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return "w" + monday.toISOString().slice(0, 10);
}

const artistKey = (artist: string) => normalize(creditedArtists(artist)[0] ?? artist);

/** Taste per artist from listening, saves and how past recommendations went. */
export function tasteProfile(allHistory: HistoryEntry[], library: QueueItem[], suggested: AutoState["suggested"]) {
  const byId = new Map(library.map((t) => [t.id, t]));
  // Tests, guests and one-off requests outside your taste do not count (see tasteGuard).
  const history = tasteHistory(allHistory, library, suggested);
  const weight = new Map<string, number>();
  const add = (artist: string, value: number) => {
    const key = artistKey(artist);
    if (key) weight.set(key, (weight.get(key) ?? 0) + value);
  };
  const now = Date.now();
  for (const entry of history) {
    const track = byId.get(entry.trackId);
    if (!track) continue;
    // Recent behaviour counts more: half weight after ~6 weeks.
    const age = Math.max(0, now - entry.at) / (42 * 86_400_000);
    const recency = 1 / (1 + age);
    const recommended = suggested[entry.trackId];
    if (entry.skipped && entry.seconds < 30) add(track.artist, (recommended ? -3 : -1.5) * recency);
    else if (entry.seconds >= 60) add(track.artist, (recommended ? 2.5 : 1) * recency);
  }
  for (const track of library) if (track.saved) add(track.artist, 2);
  return weight;
}

async function settle<T>(promise: Promise<T>): Promise<T | undefined> {
  try { return await promise; } catch { return undefined; }
}

/** Picks songs by score, at most `perArtist` per artist, never two in a row by the same artist. */
export function pickDiscoveries(scored: { track: QueueItem; score: number }[], count: number, perArtist: number, exclude: Set<string>) {
  const out: QueueItem[] = [];
  const perCount = new Map<string, number>();
  const seen = new Set(exclude);
  for (const { track } of [...scored].sort((a, b) => b.score - a.score)) {
    if (out.length >= count) break;
    const key = songKey(track);
    const artist = artistKey(track.artist);
    if (seen.has(key) || (perCount.get(artist) ?? 0) >= perArtist) continue;
    seen.add(key);
    perCount.set(artist, (perCount.get(artist) ?? 0) + 1);
    out.push(track);
  }
  // Spread artists: move a song down when it follows its own artist.
  for (let i = 1; i < out.length; i++) {
    if (artistKey(out[i].artist) !== artistKey(out[i - 1].artist)) continue;
    const swap = out.findIndex((t, j) => j > i && artistKey(t.artist) !== artistKey(out[i - 1].artist));
    if (swap > 0) [out[i], out[swap]] = [out[swap], out[i]];
  }
  return out;
}

async function savePlaylist(id: string, title: string, subtitle: string, tracks: QueueItem[]) {
  const playlist: Playlist = {
    id, title, subtitle, source: "hybrid", kind: "playlist",
    trackIds: tracks.map((t) => t.id),
    artworkUrl: tracks.find((t) => t.artworkUrl)?.artworkUrl,
  };
  await db.transaction("rw", db.tracks, db.playlists, async () => {
    for (const track of tracks) {
      const existing = await db.tracks.get(track.id);
      await db.tracks.put({ ...track, ...existing, tags: existing?.tags ?? track.tags ?? [], saved: existing?.saved ?? false });
    }
    await db.playlists.put(playlist);
  });
}

/** Every playlist of the row besides the blends: how often it renews, and how it is made. */
const HOURS = 3_600_000;
const PLAN: { id: string; every: number; make: (ctx: MixContext) => Promise<MadeMix | undefined> | MadeMix }[] = [
  { id: "auto:releases", every: 24 * HOURS, make: releases },
  { id: "auto:new-artists", every: 40 * HOURS, make: newArtists },
  { id: "auto:because-1", every: 20 * HOURS, make: async (ctx) => { const [seed] = recentSeeds(ctx, 1); return seed && because(ctx, seed); } },
  { id: "auto:live", every: 44 * HOURS, make: liveByYours },
  { id: "auto:gems", every: 30 * HOURS, make: hiddenGems },
  { id: "auto:because-2", every: 20 * HOURS, make: async (ctx) => { const [seed] = recentSeeds(ctx, 1); return seed && because(ctx, seed); } },
  { id: "auto:rediscover", every: 68 * HOURS, make: rediscover },
];
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

let running: Promise<void> | undefined;

/**
 * Renews whatever is due: the daily discovery once per day, the weekly one once per week, the rest every
 * one to three days. Cheap when nothing is due. `force` rebuilds everything (the refresh button).
 * Each playlist is saved as soon as it is ready, and one that fails keeps the version it had.
 */
export function refreshAutoMixes(force = false) {
  running ??= (async () => {
    try {
      if (!isNative) return;
      // Retire the fixed mixes of the first versions; these playlists replace them.
      await db.playlists.bulkDelete(["local:mix:daily", "local:mix:bridge", "local:mix:radar"]).catch(() => {});
      const state = ((await db.settings.get(STATE_KEY))?.value as AutoState | undefined) ?? { suggested: {} };
      const now = Date.now();
      if (state.recipe !== RECIPE) {
        state.recipe = RECIPE;
        state.daily = state.weekly = state.blends = undefined;
        // "Made long ago", not "never made": without a connection the ones from before stay.
        state.built = Object.fromEntries(PLAN.map((p) => [p.id, 1]));
      }
      state.built ??= {};
      state.seeds ??= {};
      const wantDaily = force || state.daily !== dayKey();
      const wantWeekly = force || state.weekly !== weekKey();
      const due = PLAN.filter((p) => force || now - (state.built![p.id] ?? 0) > p.every);
      const keep = () => db.settings.put({ key: STATE_KEY, value: state });
      if (wantDaily || wantWeekly || due.length) {
        // Forget suggestions older than 90 days, and the artists that rested enough.
        for (const [id, s] of Object.entries(state.suggested)) if (now - s.at > 90 * 86_400_000) delete state.suggested[id];
        for (const [key, at] of Object.entries(state.seeds)) if (now - at > 20 * 86_400_000) delete state.seeds[key];
        const taste = await getTaste();
        const library = await db.tracks.toArray();
        const weight = tasteProfile(await db.history.toArray(), library, state.suggested);
        const disliked = new Set([...weight.entries()].filter(([, w]) => w <= -3).map(([a]) => a));
        const byId = new Map(library.map((t) => [t.id, t]));
        const lately = new Set<string>();
        for (const [id, s] of Object.entries(state.suggested)) {
          const track = byId.get(id);
          if (track && now - s.at < 45 * 86_400_000) lately.add(songKey(track));
        }
        const ctx = await mixContext(taste, disliked, lately, state.seeds, now);
        const save = async (id: string, title: string, subtitle: string, tracks: QueueItem[], news = true) => {
          await savePlaylist(id, title, subtitle, tracks);
          state.built![id] = now;
          for (const t of tracks) {
            // The same song never sits in two of these playlists.
            ctx.shown.add(songKey(t));
            if (news) state.suggested[t.id] = { at: now, artist: t.artist };
          }
          await keep();
        };
        if (Object.keys(taste.artists).length) {
          if (wantDaily) {
            const daily = await settle(discovery(ctx, 15));
            if (daily && daily.length >= 6) { state.daily = dayKey(); await save(DAILY_ID, "Descubrimiento diario", "Nada que hayas oído · se renueva cada día", daily); }
          }
          if (wantWeekly) {
            const weekly = await settle(discovery(ctx, 30));
            if (weekly && weekly.length >= 10) { state.weekly = weekKey(); await save(WEEKLY_ID, "Descubrimiento semanal", "Nada que hayas oído · se renueva cada lunes", weekly); }
          }
          for (const plan of due) {
            const made = await settle(Promise.resolve().then(() => plan.make(ctx)));
            if (made && made.tracks.length >= 8) await save(plan.id, made.title, made.subtitle, made.tracks, plan.id !== "auto:rediscover");
            else if (!state.built[plan.id]) await db.playlists.delete(plan.id).catch(() => {});
            // A breath between playlists: the providers limit how many searches arrive at once.
            await pause(1200);
          }
        }
      }
      if (force || !state.blends || Date.now() - state.blends > 12 * HOURS) {
        const blends = await settle(generateBlendMixes(force || !state.blends));
        if (blends?.length) {
          const kept = new Set<string>();
          // The radios and the crossed discovery are what the playlists above do better.
          for (const mix of blends.filter((m) => !/^blend-(radio|discover)/.test(m.id)).slice(0, 4)) {
            const id = AUTO_PREFIX + mix.id;
            kept.add(id);
            await savePlaylist(id, mix.title, mix.subtitle, mix.tracks);
          }
          // Drop blends that no longer exist (a circle of artists that changed).
          const stale = (await db.playlists.toArray()).filter((p) => p.id.startsWith(AUTO_PREFIX + "blend-") && !kept.has(p.id)).map((p) => p.id);
          if (stale.length) await db.playlists.bulkDelete(stale);
          state.blends = Date.now();
        }
      }
      await keep();
    } finally {
      running = undefined;
    }
  })();
  return running;
}
