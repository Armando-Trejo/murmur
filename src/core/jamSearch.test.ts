import { describe, expect, it } from "vitest";
import { correctedSearch, rankSearch } from "./jamSearch";
import type { QueueItem } from "./types";

// Real answers of YouTube and YouTube Music (16 dic 2026); Spotify's are the ones in the screenshot Armando sent.
let n = 0;
const item = (source: "youtube" | "spotify", title: string, artist: string, channelTitle?: string): QueueItem =>
  ({ id: source + ++n, source, title, artist, channelTitle, duration: 200, tags: [] });
const video = (title: string, channel: string) => item("youtube", title, "Artista por identificar", channel);
const music = (rows: string[]) => rows.map((r) => item("youtube", r.split(" | ")[0], r.split(" | ")[1]));
const spotify = (rows: string[]) => rows.map((r) => item("spotify", r.split(" | ")[0], r.split(" | ")[1]));
const show = (rows: QueueItem[]) => rows.map((t) => t.title + " | " + t.artist);

const artic = {
  videos: [video("Arctic Monkeys - 505", "Pizza Music"), video("Arctic Monkeys - 505 (lyrics)", "earth lyrics"), video("505 - Arctic Monkeys", "AIIthatgIitters2l"), video("Arctic Monkeys  - 505 | Reading Festival 2022", "BBC Music")],
  spotify: spotify(["Creep | Radiohead", "Do I Wanna Know? | Arctic Monkeys", "I Wanna Be Yours | Arctic Monkeys"]),
  songs: music(["505 | Arctic Monkeys", "505 (Nightcore) | Nøvacore", "When The Sun Goes Down | Arctic Monkeys", "505 | Unforgettable 5", "505 (slowed to perfection) | TommyMuzzic y PHAZZED", "Brianstorm (Live) | Arctic Monkeys"]),
};

describe("búsqueda de la JAM", () => {
  it("«505 artic»: primero la canción del artista oficial, luego lo suyo, y los demás al final", () => {
    const rows = show(rankSearch("505 artic", artic));
    expect(rows[0]).toBe("505 | Arctic Monkeys");
    expect(rows.slice(0, 5).every((r) => r.endsWith("| Arctic Monkeys"))).toBe(true);
    expect(rows.filter((r) => r === "505 | Arctic Monkeys")).toHaveLength(1);
    expect(rows).not.toContain("Arctic Monkeys | 505");
    expect(rows.indexOf("505 | Unforgettable 5")).toBeGreaterThan(rows.indexOf("When The Sun Goes Down | Arctic Monkeys"));
    expect(rows.at(-1)).toBe("Creep | Radiohead");
  });
  it("vuelve a preguntar a Spotify con el nombre bien escrito solo si le faltó la canción", () => {
    expect(correctedSearch("505 artic", artic.spotify, artic.songs)).toBe("505 Arctic Monkeys");
    expect(correctedSearch("505 artic", spotify(["505 | Arctic Monkeys"]), artic.songs)).toBeUndefined();
    expect(correctedSearch("creep", spotify(["Creep | Radiohead"]), [])).toBeUndefined();
  });
  it("con solo el título gana la grabación original, no un cover ni un karaoke", () => {
    const rows = show(rankSearch("creep", {
      videos: [video("Radiohead - Creep (Karaoke Version)", "Sing King"), video("Radiohead - Creep", "Radiohead")],
      spotify: spotify(["Creep | Radiohead", "Creep - Acoustic Version | Alguien"]),
      songs: music(["Creep | Radiohead", "CREEP | Remydmc", "Creep (Acoustic) | The Macarons Project"]),
    }));
    expect(rows.slice(0, 2)).toEqual(["Creep | Radiohead", "CREEP | Remydmc"]);
    expect(rows).toContain("Creep (Karaoke Version) | Radiohead");
  });
  it("si se pide en vivo, lo en vivo va primero", () => {
    const rows = show(rankSearch("505 arctic monkeys live", { videos: [video("Arctic Monkeys - 505 (Live)", "rowdy")], spotify: [], songs: music(["505 | Arctic Monkeys", "505 (Live) | Arctic Monkeys", "Throwin’ Shapes (Live) | Minus the Bear"]) }));
    expect(rows.slice(0, 2)).toEqual(["505 (Live) | Arctic Monkeys", "505 | Arctic Monkeys"]);
  });
  it("una búsqueda vaga conserva el orden de YouTube", () => {
    const rows = show(rankSearch("intro 2 de naruto", { videos: [video("Haruka Kanata - Naruto Opening 2 (Romaji)", "God")], spotify: spotify(["Blue Bird | Ikimono"]), songs: music(["Harmonia | Rythem"]) }));
    expect(rows).toEqual(["Naruto Opening 2 | Haruka Kanata", "Blue Bird | Ikimono", "Harmonia | Rythem"]);
  });
  it("aguanta fuentes vacías y otros alfabetos", () => {
    expect(rankSearch("505", { videos: [], spotify: [], songs: [] })).toEqual([]);
    expect(rankSearch("遥か彼方", { videos: [], spotify: [], songs: music(["遥か彼方 | アジカン", "道 | aluto"]) })).toHaveLength(2);
  });
});
