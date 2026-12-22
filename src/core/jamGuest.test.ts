import { afterEach, describe, expect, it, vi } from "vitest";
import { amDj, jamAsk, jamGuest, jamKeys, jamPosition, jamToggle, joinJam, leaveJam, mqttPackets, readJamLink, seal, unseal, type JamState } from "./jamGuest";

const SECRET = "AbCdEfGhIj_-12345678";
const link = { kind: "relay", secret: SECRET } as const;
const state = (at: number, extra: Partial<JamState> = {}): JamState => ({ active: true, playing: true, position: 10, duration: 200, upcoming: [], at, ...extra });

/** A JAM whose phone answers what the test says. */
function join(answer: (path: string, options: any) => { status: number; body: any } = () => ({ status: 200, body: {} })) {
  let on: any;
  const asked: string[] = [];
  const stop = vi.fn();
  joinJam(link, " Ana ", (_link, _me, _name, events) => {
    on = events;
    return { start() {}, refresh() {}, stop, ask: async (path, options) => { asked.push(path); return answer(path, options); } };
  });
  return { on, asked, stop };
}
afterEach(() => leaveJam());

describe("the link of a JAM", () => {
  it("reads the public link, the app's own and the one of the same Wi-Fi", () => {
    for (const text of [SECRET, `https://armando-trejo.github.io/murmur/jam/#${SECRET}`, `Ven a mi JAM: https://armando-trejo.github.io/murmur/jam#${SECRET} 🎶`, `com.personal.murmur://jam/${SECRET}`])
      expect(readJamLink(text), text).toEqual(link);
    expect(readJamLink("http://192.168.1.5:8737/j/abcDEF123/")).toEqual({ kind: "local", base: "http://192.168.1.5:8737/j/abcDEF123/" });
  });
  it("ignores everything else", () => {
    for (const text of ["", "hola", `https://evil.io/#${SECRET}`, `https://armando-trejo.github.io/murmur/jam/#${SECRET}x`, "http://8.8.8.8:8737/j/abcDEF123/", "http://192.168.1.999:8737/j/abcDEF123/", "http://192.168.1.5:80/j/abcDEF123/"])
      expect(readJamLink(text), text).toBeUndefined();
  });
});

describe("the conversation with the phone", () => {
  it("only opens what was sealed with the link's secret and for that way", async () => {
    const { key, topic } = await jamKeys(SECRET);
    expect(topic).toMatch(/^murmur-jam\/[0-9a-f]{20}$/);
    const sealed = await seal(key, "q", { name: "añade" });
    expect(await unseal(key, "q", sealed)).toEqual({ name: "añade" });
    await expect(unseal(key, "r", sealed)).rejects.toThrow();
    await expect(unseal((await jamKeys("x".repeat(20))).key, "q", sealed)).rejects.toThrow();
  });
  it("puts together packets that arrive in pieces", () => {
    const big = new Uint8Array(300).fill(7);
    const stream = new Uint8Array([0x30, 0xac, 0x02, ...big, 0xd0, 0]);
    const first = mqttPackets(stream.slice(0, 100));
    expect(first.packets).toHaveLength(0);
    const all = mqttPackets(new Uint8Array([...first.rest, ...stream.slice(100)]));
    expect(all.packets.map((p) => [p.type, p.body.length])).toEqual([[3, 300], [13, 0]]);
    expect(all.rest).toHaveLength(0);
  });
});

describe("being in a JAM", () => {
  it("goes live with the first report and an older one doesn't win", () => {
    const { on } = join();
    expect(jamGuest()).toMatchObject({ status: "connecting", name: "Ana" });
    on.receive(state(5000, { position: 50 }));
    on.receive(state(4000, { position: 40 }));
    expect(jamGuest()).toMatchObject({ status: "live", state: { position: 50 } });
    on.lost();
    expect(jamGuest()!.status).toBe("lost");
    on.receive(state(5000, { position: 50 }));
    expect(jamGuest()!.status).toBe("live");
  });
  it("says so when nobody answers, but not once it was in", () => {
    const { on } = join();
    on.missing();
    expect(jamGuest()!.status).toBe("missing");
    on.receive(state(1));
    on.missing();
    expect(jamGuest()!.status).toBe("live");
  });
  it("ends when the phone closes it", async () => {
    const { on, stop } = join();
    on.receive(state(1));
    on.receive(state(2, { active: false }));
    expect(jamGuest()!.status).toBe("ended");
    expect(stop).toHaveBeenCalled();
    await expect(jamAsk("add")).rejects.toThrow("terminó");
  });
  it("doesn't end because one song is gone", async () => {
    join(() => ({ status: 404, body: { error: "Esa canción ya no está en la cola" } }));
    await expect(jamAsk("play")).rejects.toThrow("ya no está");
    expect(jamGuest()!.status).toBe("connecting");
  });
  it("a JAM left behind no longer speaks", () => {
    const old = join();
    join();
    old.on.receive(state(1));
    expect(jamGuest()!.status).toBe("connecting");
  });
  it("pauses on screen at once and asks the phone", async () => {
    const { on, asked } = join();
    on.receive(state(Date.now(), { djs: [jamGuest()!.me] }));
    expect(amDj()).toBe(true);
    await jamToggle();
    expect(jamGuest()!.state!.playing).toBe(false);
    expect(asked).toEqual(["control"]);
  });
  it("follows the song between reports without passing its end", () => {
    expect(jamPosition(state(1000), 6000, 0)).toBe(15);
    expect(jamPosition(state(1000, { playing: false }), 6000, 0)).toBe(10);
    expect(jamPosition(state(1000, { position: 199 }), 9000, 0)).toBe(200);
    expect(jamPosition(undefined)).toBe(0);
  });
});
