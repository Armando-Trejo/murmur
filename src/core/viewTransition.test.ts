import { afterEach, describe, expect, it, vi } from "vitest";
import { navTransitionKind, startNavTransition } from "./viewTransition";

describe("navTransitionKind", () => {
  it("rises in place when the tab changes", () => {
    expect(navTransitionKind({ view: "home" }, { view: "search" }, 1)).toBe("tab");
    expect(navTransitionKind({ view: "library", playlistId: "p" }, { view: "home" }, -1)).toBe("tab");
  });
  it("arrives from the right on a deeper page and from the left going back", () => {
    expect(navTransitionKind({ view: "library" }, { view: "library", playlistId: "p" }, 1)).toBe("forward");
    expect(navTransitionKind({ view: "library", artist: "A" }, { view: "library" }, -1)).toBe("back");
    // Closing a page without history (replaced in place) still reads as going back.
    expect(navTransitionKind({ view: "library", directory: "albums" }, { view: "library" }, 0)).toBe("back");
  });
  it("follows the history direction between pages of the same depth", () => {
    const a = { view: "library" as const, artist: "A" };
    const b = { view: "library" as const, artist: "B" };
    expect(navTransitionKind(a, b, 1)).toBe("forward");
    expect(navTransitionKind(b, a, -1)).toBe("back");
    expect(navTransitionKind(a, b, 0)).toBeNull();
  });
  it("leaves the player, panels and sheets to their own animations", () => {
    expect(navTransitionKind({ view: "home" }, { view: "home", player: true }, 1)).toBeNull();
    expect(navTransitionKind({ view: "home", player: true }, { view: "library", artist: "A" }, 1)).toBeNull();
    expect(navTransitionKind({ view: "home" }, { view: "home", sheet: { kind: "sleep" } }, 1)).toBeNull();
    expect(navTransitionKind({ view: "home" }, { view: "home" }, 1)).toBeNull();
  });
});

describe("startNavTransition", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("ends the move at the touch of a finger, so a quick tap on another tab is not lost", async () => {
    const page = new EventTarget(), dataset: Record<string, string> = {};
    let end = () => {};
    const skipTransition = vi.fn(() => end());
    vi.stubGlobal("addEventListener", page.addEventListener.bind(page));
    vi.stubGlobal("removeEventListener", page.removeEventListener.bind(page));
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("document", {
      visibilityState: "visible", documentElement: { dataset },
      startViewTransition: (update: () => void) => {
        update();
        return { ready: Promise.resolve(), updateCallbackDone: Promise.resolve(), finished: new Promise<void>((done) => { end = done; }), skipTransition };
      },
    });
    const update = vi.fn();
    expect(startNavTransition("tab", update)).toBe(true);
    expect(update).toHaveBeenCalledOnce();
    expect(dataset.navTransition).toBe("tab");
    page.dispatchEvent(new Event("pointerdown"));
    expect(skipTransition).toHaveBeenCalledOnce();
    await Promise.resolve(); await Promise.resolve();
    expect(dataset.navTransition).toBeUndefined();
    // Once it is over, the next touches are none of its business.
    page.dispatchEvent(new Event("pointerdown"));
    expect(skipTransition).toHaveBeenCalledOnce();
  });
});
