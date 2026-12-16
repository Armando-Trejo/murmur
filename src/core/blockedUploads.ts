/**
 * Uploads YouTube refused to play here. They are skipped from the first tap, so the song starts from
 * its other source at once instead of failing again first. «AUDIO_BLOCKED» (removed, private or not in
 * this country) is remembered for a week; a refusal without a clear reason, for half an hour.
 */
const KEY = "murmur.blockedUploads";
const WEEK = 7 * 86_400_000, HALF_HOUR = 30 * 60_000;
let blocked: Map<string, number> | undefined;

function load() {
  if (blocked) return blocked;
  blocked = new Map();
  try { for (const [id, until] of Object.entries(JSON.parse(localStorage.getItem(KEY) || "{}"))) if (typeof until === "number") blocked.set(id, until); }
  catch { /* no storage */ }
  return blocked;
}
export const isBlocked = (videoId?: string, now = Date.now()) => !!videoId && (load().get(videoId) ?? 0) > now;
export function blockUpload(videoId: string | undefined, code?: string, now = Date.now()) {
  if (!videoId) return;
  const list = load();
  list.set(videoId, Math.max(list.get(videoId) ?? 0, now + (code === "AUDIO_BLOCKED" ? WEEK : HALF_HOUR)));
  for (const [id, until] of list) if (until <= now) list.delete(id);
  while (list.size > 200) list.delete(list.keys().next().value!);
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(list))); } catch { /* no storage */ }
}
export function forgetBlocked() { blocked = new Map(); }
