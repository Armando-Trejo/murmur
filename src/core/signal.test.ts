import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTLES_MS, watchSignal } from "./signal";

const phone = { onLine: true };
let page: EventTarget;
const signal = (on: boolean) => {
  phone.onLine = on;
  page.dispatchEvent(new Event(on ? "online" : "offline"));
};

beforeEach(() => {
  vi.useFakeTimers();
  page = new EventTarget();
  phone.onLine = true;
  vi.stubGlobal("window", page);
  vi.stubGlobal("navigator", phone);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("watchSignal", () => {
  it("tells at once that the signal is gone, and that it is back once something gets through", () => {
    const tell = vi.fn();
    watchSignal(tell);
    signal(false);
    expect(tell.mock.calls).toEqual([[false]]);
    signal(true);
    vi.advanceTimersByTime(SETTLES_MS - 100);
    expect(tell).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(200);
    expect(tell.mock.calls).toEqual([[false], [true]]);
  });

  it("does not tell of a signal that did not last, nor after it is told to stop", () => {
    const tell = vi.fn();
    const stop = watchSignal(tell);
    signal(true);
    vi.advanceTimersByTime(300);
    signal(false);
    vi.advanceTimersByTime(5000);
    expect(tell.mock.calls).toEqual([[false]]);
    signal(true);
    stop();
    vi.advanceTimersByTime(5000);
    signal(false);
    expect(tell).toHaveBeenCalledTimes(1);
  });
});
