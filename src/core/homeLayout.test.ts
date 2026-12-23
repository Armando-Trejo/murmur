import { beforeEach, describe, expect, it, vi } from "vitest";
import { HOME_PRESETS, HOME_SECTIONS, homeLayout, parseHomeLayout, setHomeLayout, toggleSection, visibleSections, withChange, withPreset } from "./homeLayout";
import { dialPicks, quickPicks, tilePicks } from "./homePicks";
import type { Playlist, QueueItem } from "./types";

describe("Inicio editable", () => {
  beforeEach(() => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value) });
  });
  it("starts with the MURMUR look and survives damaged data", () => {
    for (const text of [null, "", "{", "null", "[]", "7", '{"preset":"toString"}', '{"preset":"own","order":"x"}']) {
      const layout = parseHomeLayout(text);
      expect(layout.preset).toBe("murmur");
      expect(visibleSections(layout)[0]).toBe("welcome");
    }
  });
  it("every look lists each section once", () => {
    for (const preset of Object.values(HOME_PRESETS)) expect([...preset.order].sort()).toEqual([...HOME_SECTIONS].sort());
  });
  it("hides, brings back and reorders, and it is saved", () => {
    const hidden = toggleSection(homeLayout(), "welcome");
    setHomeLayout(hidden);
    expect(homeLayout().preset).toBe("own");
    expect(visibleSections(homeLayout())).not.toContain("welcome");
    expect(visibleSections(toggleSection(hidden, "welcome"))).toContain("welcome");
    const order = [...HOME_SECTIONS].reverse();
    setHomeLayout(withChange(homeLayout(), { order }));
    expect(homeLayout().order).toEqual(order);
  });
  it("trying a ready-made look keeps your own one", () => {
    const own = toggleSection(homeLayout(), "history");
    const tried = parseHomeLayout(JSON.stringify(withPreset(own, "ytmusic")));
    expect(visibleSections(tried)[0]).toBe("dial");
    expect(withPreset(tried, "own").hidden).toEqual(own.hidden);
  });
  it("a section unknown to the saved arrangement arrives hidden", () => {
    const layout = parseHomeLayout('{"preset":"own","order":["history","nope","moment"],"hidden":[]}');
    expect(visibleSections(layout)).toEqual(["history", "moment"]);
    expect(layout.order).toHaveLength(HOME_SECTIONS.length);
  });
});

describe("squares of Inicio", () => {
  const now = 1_760_000_000_000;
  const tracks = Array.from({ length: 20 }, (_, i) => ({ id: "t" + i, source: "youtube", title: "S" + i, artist: "A", duration: 1, tags: [], saved: true }) as QueueItem);
  const playlists = [{ id: "local:1", title: "Mía", source: "hybrid", trackIds: ["t1"] }, { id: "auto:discover", title: "Auto", source: "hybrid", trackIds: [] }] as Playlist[];
  const history = [5, 5, 5, 3].map((n, i) => ({ trackId: "t" + n, at: now - i * 1000, seconds: 100, skipped: false }));
  it("puts what you play most first, in full rows", () => {
    const picks = dialPicks({ history, tracks, playlists, now });
    expect(picks[0].id).toBe("t5");
    expect(picks[1].playlistId).toBe("local:1");
    expect(picks).toHaveLength(18);
    expect(dialPicks({ history: [], tracks: tracks.slice(0, 4), playlists: [], now })).toHaveLength(3);
    expect(dialPicks({ history: [], tracks: [], playlists: [], now })).toEqual([]);
  });
  it("shortcuts are even and start with your lists", () => {
    const picks = tilePicks({ history, tracks, playlists, now });
    expect(picks[0].playlistId).toBe("local:1");
    expect(picks.length % 2).toBe(0);
  });
  it("quick picks leave out what just played and change with the day", () => {
    const today = quickPicks({ history, tracks, playlists, now }).map((t) => t.id);
    expect(today).toHaveLength(16);
    expect(today).not.toContain("t5");
    expect(quickPicks({ history, tracks, playlists, now: now + 86_400_000 * 5 }).map((t) => t.id)).not.toEqual(today);
  });
});
