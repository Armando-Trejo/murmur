import { describe, expect, it } from "vitest";
import { readSongLink } from "./songLink";

const sp = { platform: "spotify", id: "4uLU6hMCjMI75M1A2tKUQC" };
const yt = { platform: "youtube", id: "dQw4w9WgXcQ" };
describe("song links as people paste them", () => {
  it.each([
    ["https://open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC?si=abc", sp],
    ["https://open.spotify.com/intl-es/track/4uLU6hMCjMI75M1A2tKUQC", sp],
    ["spotify:track:4uLU6hMCjMI75M1A2tKUQC", sp],
    ["Escucha esto: https://youtu.be/dQw4w9WgXcQ?si=x en YouTube", yt],
    ["https://music.youtube.com/watch?v=dQw4w9WgXcQ&si=x", yt],
    ["https://m.youtube.com/watch?list=PL1&v=dQw4w9WgXcQ", yt],
    ["https://www.youtube.com/shorts/dQw4w9WgXcQ", yt],
    ["youtube.com/watch?v=dQw4w9WgXcQ", yt],
    ["open.spotify.com/track/4uLU6hMCjMI75M1A2tKUQC", sp],
  ])("%s", (text, expected) => expect(readSongLink(text)).toEqual(expected));
  it("tells a list, a short link and another site apart from a search", () => {
    expect(readSongLink("https://open.spotify.com/playlist/37i9dQZF1DX0XUsuxWHRQd")).toBe("list");
    expect(readSongLink("https://www.youtube.com/playlist?list=PL123")).toBe("list");
    expect(readSongLink("https://spotify.link/AbCd")).toBe("short");
    expect(readSongLink("https://soundcloud.com/a/b")).toBe("other");
    expect(readSongLink("intro 2 de naruto")).toBeUndefined();
    expect(readSongLink("soda stereo")).toBeUndefined();
  });
});
