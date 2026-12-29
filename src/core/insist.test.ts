import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { insist } from "./insist";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const failing = (times: number) => {
  let left = times;
  return vi.fn(async (_signal: AbortSignal) => { if (left-- > 0) throw new Error("no signal yet"); return "lyrics"; });
};
const nobody = () => new AbortController().signal;

describe("insist", () => {
  it("asks again after the pause when the first request fails", async () => {
    const ask = failing(1);
    const found = insist(ask, { pauses: [2000, 3000], signal: nobody() });
    await vi.advanceTimersByTimeAsync(1900);
    expect(ask).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    await expect(found).resolves.toBe("lyrics");
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("gives up after the last pause and says why", async () => {
    const ask = failing(9);
    const found = insist(ask, { pauses: [2000, 3000], signal: nobody() }).catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(found).resolves.toBe("no signal yet");
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it("does not ask again for what nobody waits for any more", async () => {
    const gone = new AbortController();
    const ask = failing(9);
    const found = insist(ask, { pauses: [2000, 3000], signal: gone.signal }).catch(() => "stopped");
    await vi.advanceTimersByTimeAsync(500);
    gone.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(found).resolves.toBe("stopped");
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("calls off a request that never answers and asks again right away", async () => {
    const asked: AbortSignal[] = [];
    // The second one takes longer than the limit of the first: only the first try has one.
    const ask = (signal: AbortSignal) => new Promise<string>((resolve) => {
      if (asked.push(signal) > 1) setTimeout(() => resolve("lyrics"), 5000);
    });
    const found = insist(ask, { pauses: [1500, 2500], limits: [3500], signal: nobody() });
    await vi.advanceTimersByTimeAsync(3400);
    expect(asked).toHaveLength(1);
    expect(asked[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(asked[0].aborted).toBe(true);
    expect(asked).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(found).resolves.toBe("lyrics");
    expect(asked[1].aborted).toBe(false);
  });

  it("calls off what is being asked for when nobody waits any more", async () => {
    const gone = new AbortController();
    let asked: AbortSignal | undefined;
    const found = insist((signal) => new Promise<string>(() => { asked = signal; }), { pauses: [1500], signal: gone.signal })
      .catch(() => "stopped");
    await vi.advanceTimersByTimeAsync(100);
    gone.abort();
    await expect(found).resolves.toBe("stopped");
    expect(asked!.aborted).toBe(true);
    const late = failing(0);
    await expect(insist(late, { pauses: [1500], signal: gone.signal }).catch(() => "stopped")).resolves.toBe("stopped");
    expect(late).not.toHaveBeenCalled();
  });
});
