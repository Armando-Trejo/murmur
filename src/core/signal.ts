/**
 * The phone says there is a signal about a second before anything gets through, and what is asked for in between
 * may hang for several seconds instead of failing.
 */
export const SETTLES_MS = 1200;

/** Tells when the signal is really back (true) and, at once, when it goes (false). Returns how to stop. */
export function watchSignal(tell: (online: boolean) => void): () => void {
  let settled: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    clearTimeout(settled);
    if (navigator.onLine) settled = setTimeout(() => tell(true), SETTLES_MS);
    else tell(false);
  };
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    clearTimeout(settled);
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
}
