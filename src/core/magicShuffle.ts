import { songKey } from "./blendMixes";
import { curate, rememberSuggested } from "./curator";
import type { QueueItem } from "./types";

/**
 * Songs for "Aleatorio mágico": close to what is playing but outside the album or playlist. Two
 * different songs of the list guide the curator, so a long playlist gets picks from all of it and
 * not only from its first artists.
 */
export async function magicPicks(queue: QueueItem[], current: QueueItem | undefined, count: number): Promise<QueueItem[]> {
  const chosen = queue.filter((t) => !t.smart && !t.continuation && !t.reserve);
  const random = () => chosen[Math.floor(Math.random() * chosen.length)];
  const used = new Set(queue.map(songKey));
  const picks: QueueItem[] = [];
  for (const seed of [current ?? random(), random()]) {
    if (!seed || picks.length >= count) continue;
    const found = await curate(seed, { count: Math.ceil((count - picks.length) / (picks.length ? 1 : 2)), used, other: random() }).catch(() => []);
    for (const track of found) {
      used.add(songKey(track));
      picks.push({ ...track, smart: true });
    }
  }
  rememberSuggested(picks);
  return picks.slice(0, count);
}

/** MURMUR's endless queue after the list the listener chose: it stays behind it, never mixed in. */
export const isTail = (t: QueueItem) => !!t.continuation && !t.userQueued && !t.jamGuest;

/** Intercalates picks after every `every` songs, starting after the first one so the flow stays familiar. */
export function interleaveMagic(upcoming: QueueItem[], picks: QueueItem[], every = 3) {
  const out: QueueItem[] = [];
  let next = 0;
  upcoming.forEach((track, index) => {
    out.push(track);
    if ((index + 1) % every === 0 && next < picks.length) out.push(picks[next++]);
  });
  while (next < picks.length && out.length < upcoming.length + picks.length) out.push(picks[next++]);
  return out;
}
