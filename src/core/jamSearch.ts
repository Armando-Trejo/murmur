import { creditedArtists } from "../components/ArtistProfile";
import { normalize, parseFanUpload, stripTitleNoise, unknownArtist } from "./FanUploadParser";
import { similarity } from "./SourceResolver";
import type { QueueItem } from "./types";

/**
 * Order of the JAM's search. Three places answer (YouTube's videos, Spotify and YouTube Music) and each
 * brings its own noise: covers, sped-up versions, fan uploads with artist and title swapped. Here every
 * result is compared with what the guest wrote: the artist they mean is recognised even misspelt
 * («505 artic»), their own recordings go first and everybody else's versions last.
 */
const FILLER = new Set(["de", "del", "la", "las", "el", "los", "the", "of", "y", "and", "a", "en", "con", "by", "por", "feat", "ft", "cancion", "rola", "musica", "video", "official", "oficial", "audio"]);
const clean = (s: string) => normalize(s.replace(/['’`´]/g, ""));
const words = (s: string) => clean(s).split(" ").filter(Boolean);

/** Versions nobody asked for go last; asked for by name, they go first. */
const VERSIONS: [RegExp, RegExp][] = [
  [/[([][^)\]]*\blive\b|\blive (?:at|in|from|on|version|session|performance)\b|[-–|@] *live\b|\blive$|\ben (?:vivo|directo)\b|\bconcierto\b|\bfestival\b|\bsessions?\b|\s@\s/i, /\blive\b|\ben (?:vivo|directo)\b|\bconcierto\b|\bfestival\b|\bsessions?\b/i],
  [/\bkaraoke\b|\bmade popular\b|\bin the style of\b|\btribut[eo]\b|\bcover\b/i, /\bkaraoke\b|\btribut[eo]\b|\bcover\b/i],
  [/\b(?:remix|rework|mashup|techno|synthwave)\b|\bbass boosted\b/i, /\b(?:remix|rework|mashup|techno|synthwave)\b/i],
  [/\bnightcore\b|\bslowed\b|\bsped up\b|\bspeed up\b|\breverb\b|\b8d\b/i, /\bnightcore\b|\bslowed\b|\bsped\b|\bspeed\b|\breverb\b|\b8d\b/i],
  [/\binstrumental\b|\b(?:piano|guitar) version\b/i, /\binstrumental\b|\bpiano\b|\bguitar\b/i],
  [/[([][^)\]]*\bac[uú]stic[oa]?\b|[([][^)\]]*\bacoustic\b|\bacoustic version\b/i, /\bac[uú]stic|\bacoustic\b/i],
  [/\btutorial\b|\bc[oó]mo tocar\b|\bhow to play\b|\breacci[oó]n\b|\breaction\b/i, /\btutorial\b|\btocar\b|\bplay\b|\breac/i],
];
const versionsOf = (title: string) => VERSIONS.flatMap(([is], i) => (is.test(title) ? [i] : []));

/** How well a written word stands for another: whole, as its beginning, or misspelt. Numbers never bend. */
function alike(asked: string, word: string) {
  if (asked === word) return 1;
  if (/\d/.test(asked + word)) return 0;
  if (asked.length >= 3 && word.startsWith(asked)) return 0.85;
  return asked.length >= 4 && similarity(asked, word) >= 0.75 ? 0.85 : 0;
}
const weight = (w: string) => (FILLER.has(w) ? 0.2 : 1);
function coverage(asked: string[], text: string[]) {
  const total = asked.reduce((n, w) => n + weight(w), 0);
  return total ? asked.reduce((n, w) => n + weight(w) * Math.max(0, ...text.map((t) => alike(w, t))), 0) / total : 1;
}
const sameName = (a: string, b: string) => {
  const x = clean(a), y = clean(b);
  return !!x && !!y && (x === y || x.replace(/ /g, "") === y.replace(/ /g, "") || (Math.min(x.length, y.length) >= 6 && similarity(x, y) >= 0.85));
};
/** Everybody credited, plus the line as written («Simon & Garfunkel» is one name). */
const names = (line: string) => [...new Set([line, ...creditedArtists(line)])].filter((n) => clean(n));

interface Meant { artist?: string; also: string[]; named: boolean; rest: string[] }

/** Which artist the guest means, and which words are left for the title. */
function readQuery(query: string, catalogue: QueueItem[][], videos: QueueItem[]): Meant {
  const asked = words(query);
  const known = catalogue.flat();
  const pool = known.length ? known : videos;
  const originals = pool.filter((t) => !versionsOf(t.title).length);
  const seen = new Map<string, { name: string; used: Set<string>; full: boolean; own: number }>();
  for (const t of pool)
    for (const name of names(t.artist)) {
      const key = clean(name);
      const had = seen.get(key);
      if (had) { had.own++; continue; }
      const mine = words(name).filter((w) => !FILLER.has(w));
      const joined = key.replace(/ /g, "");
      const used = new Set(asked.filter((w) => !FILLER.has(w) && (w === joined || mine.some((m) => alike(w, m) && (m === w || Math.min(m.length, w.length) >= 4)))));
      if (!used.size || !mine.length) continue;
      const full = asked.includes(joined) || mine.every((m) => asked.some((w) => alike(w, m) > 0));
      seen.set(key, { name, used, full, own: 1 });
    }
  const found = [...seen.values()].filter((a) => {
    // The same words as somebody else's title («505» is also a band) mean the song, not the artist.
    const titles = originals.filter((t) => !names(t.artist).some((n) => sameName(n, a.name)) && [...a.used].every((w) => words(t.title).some((x) => alike(w, x) > 0))).length;
    return a.full ? a.own > titles || a.own >= 3 : a.own >= 2 && a.own > titles;
  }).sort((a, b) => b.used.size - a.used.size || Number(b.full) - Number(a.full) || b.own - a.own);
  const best = found[0];
  if (best) {
    const also = found.slice(1).filter((a) => a.full && [...a.used].every((w) => !best.used.has(w)));
    const used = new Set([best, ...also].flatMap((a) => [...a.used]));
    const mine = new Set([best, ...also].flatMap((a) => words(a.name)));
    const rest = asked.filter((w) => !used.has(w) && !(FILLER.has(w) && mine.has(w)));
    return { artist: best.name, also: also.map((a) => a.name), named: true, rest: rest.some((w) => !FILLER.has(w)) ? rest : [] };
  }
  // Only the title was written: whoever both catalogues put first for exactly that song.
  const votes = new Map<string, { name: string; points: number }>();
  for (const list of catalogue)
    list.forEach((t, i) => {
      const title = words(t.title.replace(/\s*[([][^)\]]*[)\]]/g, "").replace(/\s+-\s+.*$/, ""));
      if (versionsOf(t.title).length || coverage(asked, title) < 0.8 || coverage(title, asked) < 0.8) return;
      const name = creditedArtists(t.artist)[0] ?? t.artist;
      const had = votes.get(clean(name)) ?? { name, points: 0 };
      had.points += 1 / (i + 1);
      votes.set(clean(name), had);
    });
  const top = [...votes.values()].sort((a, b) => b.points - a.points)[0];
  return { artist: top?.name, also: [], named: false, rest: asked };
}

/** A video as a song: the artist where it belongs even if the upload wrote it after the title. */
function asSong(t: QueueItem, meant: Meant, known: string[]): QueueItem {
  const parsed = parseFanUpload(t.title);
  const channel = (t.channelTitle ?? "").replace(/\bofficial\b|\boficial\b|\byoutube channel\b|\s*-\s*topic$|vevo$/gi, "").trim();
  const wanted = [...(meant.artist ? [meant.artist] : []), ...meant.also, ...known];
  const parts = [parsed.candidateArtist, ...parsed.title.split(" · ")].filter((p): p is string => !!p?.trim());
  // Brackets go, except those that say it is another version: without them it would pass for the original.
  const trim = (s: string) => s.replace(/\s*[([][^)\]]*[)\]]/g, (b) => (versionsOf(b.trim()).length ? b : "")).replace(/\s+/g, " ").trim();
  const bare = (s: string) => s.replace(/\s*[([][^)\]]*[)\]]/g, "").trim();
  for (const name of wanted) {
    const at = parts.findIndex((p) => names(bare(p)).some((n) => sameName(n, name)));
    if (at < 0 || parts.length < 2) continue;
    const left = parts.filter((_, i) => i !== at).map(trim).filter(Boolean).join(" · ");
    if (left) return { ...t, title: left, artist: name };
  }
  const owner = wanted.find((name) => sameName(channel, name));
  const artist = parsed.candidateArtist ?? owner ?? (unknownArtist.test(t.artist) ? channel || "YouTube" : t.artist);
  // With nobody credited, what is in brackets is what tells it from other songs of that name.
  const title = parsed.candidateArtist || owner ? trim(parsed.title) : stripTitleNoise(t.title);
  return { ...t, title: title || t.title, artist };
}

const keyOf = (t: QueueItem, versions: number[]) => {
  // "505 · Traducción al Español" is the same recording again; two live takes are two different ones.
  const title = versions.length ? t.title : t.title.replace(/\s*[([][^)\]]*[)\]]/g, "").replace(/\s+(?:-|·|\/\/)\s+.*$/, "");
  return (clean(title) || title.toLowerCase()) + "|" + (clean(creditedArtists(t.artist)[0] ?? t.artist) || t.artist.toLowerCase()) + "|" + versions.join();
};

export function rankSearch(query: string, found: { videos: QueueItem[]; spotify: QueueItem[]; songs: QueueItem[] }, limit = 24): QueueItem[] {
  const meant = readQuery(query, [found.spotify, found.songs], found.videos);
  const known = [...new Set([...found.spotify, ...found.songs].map((t) => creditedArtists(t.artist)[0] ?? t.artist))];
  const asked = VERSIONS.flatMap(([, wants], i) => (wants.test(query) ? [i] : []));
  // Words such as "live" choose the version; they are not part of the title.
  const rest = meant.rest.filter((w) => !asked.some((i) => VERSIONS[i][1].test(w)));
  const rows = [found.videos.slice(0, meant.artist ? 8 : 4), found.spotify, found.songs].flatMap((list, from) => list.map((raw, i) => {
    const t = from ? raw : asSong(raw, meant, known);
    const versions = versionsOf(raw.title);
    const official = from ? 1 : meant.artist && sameName((raw.channelTitle ?? "").replace(/\bofficial\b|\boficial\b|\s*-\s*topic$|vevo$/gi, ""), meant.artist) ? 0.7 : 0;
    const version = versions.some((v) => !asked.includes(v)) ? -45 : asked.length && asked.every((v) => versions.includes(v)) ? 30 : 0;
    const turn = i * 3 + from;
    if (!meant.artist) return { t, versions, score: (version < 0 ? -1000 : 0) - turn };
    const title = words(t.title);
    const credited = names(t.artist);
    const theirs = [meant.artist, ...meant.also].filter((name) => credited.some((n) => sameName(n, name))).length / (1 + meant.also.length);
    const score = coverage(rest, title) * 60 + (rest.length ? coverage(title, rest) * 10 : 0)
      + theirs * (meant.named ? 90 : 30) + official * 12 + version - Math.min(i, 20) * 0.8 - from * 0.1;
    return { t, versions, score };
  }));
  rows.sort((a, b) => b.score - a.score);
  const out: QueueItem[] = [], keys = new Set<string>();
  for (const { t, versions } of rows) {
    const key = keyOf(t, versions);
    if (out.length >= limit || keys.has(t.id) || keys.has(key)) continue;
    keys.add(t.id); keys.add(key);
    out.push(t);
  }
  return out;
}

/**
 * Spotify forgives misspellings less than YouTube: for «505 artic» it left the song itself out. Once the
 * artist is known, this is the search written properly, or nothing when the first one already had it.
 */
export function correctedSearch(query: string, spotify: QueueItem[], songs: QueueItem[]): string | undefined {
  const meant = readQuery(query, [spotify, songs], []);
  if (!meant.artist || !meant.named || !meant.rest.length) return;
  const has = spotify.some((t) => !versionsOf(t.title).length && coverage(meant.rest, words(t.title)) >= 0.8 && names(t.artist).some((n) => sameName(n, meant.artist!)));
  return has ? undefined : [...meant.rest, meant.artist, ...meant.also].join(" ");
}
