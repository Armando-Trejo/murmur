/** One request with its own limit. Not everything that is asked for can be called off: past it, nobody waits. */
function attempt<T>(ask: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, limit?: number): Promise<T> {
  const own = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const over = () => {
      own.abort();
      reject(new Error("No answer in time"));
    };
    if (signal.aborted) return over();
    const timer = limit ? setTimeout(over, limit) : undefined;
    signal.addEventListener("abort", over);
    void ask(own.signal).then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort", over);
    });
  });
}

/**
 * Asks again for what fails, or gives no answer within its limit (the first tries may have one): right after the
 * signal comes back, an answer may get lost on its way. `pauses`: how far apart one try starts from the next.
 */
export async function insist<T>(
  ask: (signal: AbortSignal) => Promise<T>,
  { pauses, limits = [], signal }: { pauses: number[]; limits?: number[]; signal: AbortSignal },
): Promise<T> {
  for (let tries = 0; ; tries++) {
    const asked = Date.now();
    try {
      return await attempt(ask, signal, limits[tries]);
    } catch (error) {
      if (tries >= pauses.length || signal.aborted) throw error;
      await new Promise((done) => setTimeout(done, Math.max(0, asked + pauses[tries] - Date.now())));
      if (signal.aborted) throw error;
    }
  }
}
