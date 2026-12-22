import { Jam, isNative } from "../native";

/**
 * The guest's side of a JAM, inside the app: the same conversation the public page has with the
 * phone that plays the music (public/jam/index.html and JamRelay.kt speak the same protocol).
 *
 * A link with "#secret" goes over the internet: both sides meet in public MQTT brokers and
 * everything is encrypted with a key only the link carries. A link of the phone's own network
 * (http://<ip>:<port>/j/<token>/) is asked directly, through the native side.
 */
export interface JamSong {
  queueId: string;
  title: string;
  artist: string;
  album?: string;
  duration: number;
  artworkUrl?: string;
  source: "spotify" | "youtube";
  /** Who added it, when it was a guest. */
  guest?: string;
  guestId?: string;
}
export interface JamState {
  active: boolean;
  playing: boolean;
  position: number;
  duration: number;
  current?: JamSong | null;
  upcoming: JamSong[];
  guests?: number;
  /** The phone understands "play this now". */
  play?: number;
  /** The phone understands "go to this second". */
  seek?: number;
  djs?: string[];
  at: number;
}
export interface JamResult {
  key: string;
  title: string;
  artist: string;
  album?: string;
  duration: number;
  artworkUrl?: string;
  source: "spotify" | "youtube";
}
export type JamLyrics = { timed?: { time: number; text: string }[]; plain?: string; instrumental?: boolean; source?: string };

/** connecting: looking for the phone. live: in. lost: it was in and the connection dropped. missing: nobody answers. */
export type GuestStatus = "connecting" | "live" | "lost" | "missing" | "ended";
export interface GuestSession {
  link: JamLink;
  me: string;
  name: string;
  status: GuestStatus;
  state?: JamState;
}

export type JamLink = { kind: "relay"; secret: string } | { kind: "local"; base: string };

const SECRET = /^[A-Za-z0-9_-]{20}$/;
/** Only addresses of a home network or a hotspot: a QR must not send the app to ask anything else. */
const PRIVATE_IP = /^(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})$/;

/** The JAM a text invites to: the public link, the app's own link or the one of the local network. */
export function readJamLink(text: string): JamLink | undefined {
  const value = text.trim();
  if (SECRET.test(value)) return { kind: "relay", secret: value };
  const open = value.match(/armando-trejo\.github\.io\/murmur\/jam\/?(?:index\.html)?#([A-Za-z0-9_-]{20})(?![A-Za-z0-9_-])/i)
    ?? value.match(/com\.personal\.murmur:\/\/jam\/([A-Za-z0-9_-]{20})(?![A-Za-z0-9_-])/i);
  if (open) return { kind: "relay", secret: open[1] };
  const near = value.match(/http:\/\/([\d.]+):(\d{2,5})\/j\/([A-Za-z0-9_-]{6,64})(?![A-Za-z0-9_-])/);
  if (near && PRIVATE_IP.test(near[1]) && near[1].split(".").every((n) => +n < 256) && +near[2] > 1023 && +near[2] < 65536)
    return { kind: "local", base: `http://${near[1]}:${near[2]}/j/${near[3]}/` };
  return undefined;
}

/* ---------------------------------- Who I am ---------------------------------- */

const read = (key: string) => { try { return globalThis.localStorage?.getItem(key) ?? ""; } catch { return ""; } };
const write = (key: string, value: string) => { try { globalThis.localStorage?.setItem(key, value); } catch { /* Kept for this session only. */ } };
const forget = (key: string) => { try { globalThis.localStorage?.removeItem(key); } catch { /* Nothing kept. */ } };

function guestId() {
  let id = read("murmur.jam.guestId");
  if (!/^[a-z0-9]{6,24}$/.test(id)) {
    id = Math.random().toString(36).slice(2, 12).padEnd(6, "0") + Date.now().toString(36).slice(-4);
    write("murmur.jam.guestId", id);
  }
  return id;
}
export const guestName = () => read("murmur.jam.guestName");

const LAST = "murmur.jam.last";
/** The JAM you were in, to go back after closing the app. Forgotten when it ends, when you leave or after 12 hours. */
export function lastJam(): JamLink | undefined {
  try {
    const kept = JSON.parse(read(LAST)) as { link: string; at: number };
    return Date.now() - kept.at < 12 * 3600_000 ? readJamLink(kept.link) : undefined;
  } catch { return undefined; }
}

/* ---------------------------------- The session ---------------------------------- */

type Answer = { status: number; body: any };
type Ask = { params?: Record<string, string>; body?: unknown };
interface Transport {
  start(): void;
  /** Look again now: the app came back to the front, or something was just changed. */
  refresh(): void;
  ask(path: string, options: Ask): Promise<Answer>;
  stop(): void;
}

let session: GuestSession | undefined;
let transport: Transport | undefined;
let clock = 0;
const listeners = new Set<() => void>();
const patch = (change: Partial<GuestSession>) => {
  if (!session) return;
  session = { ...session, ...change };
  listeners.forEach((l) => l());
};

export const jamGuest = () => session;
export const onJamGuestChange = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const amDj = (s = session) => !!s?.state?.djs?.includes(s.me);

/** Where the song is now: the last report plus the time since, on the phone's own clock. */
export function jamPosition(state: JamState | undefined, now = Date.now(), offset = clock) {
  if (!state) return 0;
  const ahead = state.playing ? Math.max(0, Math.min(60, (now + offset - state.at) / 1000)) : 0;
  return Math.min(state.duration || 1e9, (state.position || 0) + ahead);
}

export function joinJam(link: JamLink, name: string, connect: typeof openTransport = openTransport) {
  leaveJam();
  const called = name.trim().slice(0, 24) || "Invitado";
  write("murmur.jam.guestName", called);
  write(LAST, JSON.stringify({ link: link.kind === "relay" ? link.secret : link.base, at: Date.now() }));
  clock = 0;
  session = { link, me: guestId(), name: called, status: "connecting" };
  const mine = connect(link, session.me, () => session?.name ?? called, {
    // A transport that was left behind must not speak for the current JAM.
    ready: () => mine === transport && hello(),
    receive: (next) => mine === transport && receive(next),
    lost: () => { if (mine === transport && session?.state && session.status === "live") patch({ status: "lost" }); },
    missing: () => { if (mine === transport && session && !session.state) patch({ status: "missing" }); },
    ended: () => mine === transport && end(),
  });
  transport = mine;
  listeners.forEach((l) => l());
  mine.start();
}

export function leaveJam() {
  if (!session) return;
  transport?.stop();
  transport = undefined;
  session = undefined;
  forget(LAST);
  listeners.forEach((l) => l());
}

function end() {
  if (!session || session.status === "ended") return;
  transport?.stop();
  forget(LAST);
  patch({ status: "ended" });
}

function receive(next: JamState) {
  if (!session || session.status === "ended") return;
  if (next.active === false) return end();
  const before = session.state;
  // The same state arrives through both brokers; an older one must not win.
  if (before && next.at <= before.at && before.at - next.at < 60_000) {
    if (session.status !== "live") patch({ status: "live" });
    return;
  }
  patch({ state: { ...next, upcoming: next.upcoming ?? [] }, status: "live" });
}

const hello = () => void jamAsk("hello").then((r) => { if (r.now) clock = r.now - Date.now(); }).catch(() => {});

export async function jamAsk(path: string, options: Ask = {}): Promise<any> {
  if (!transport || !session || session.status === "ended") throw new Error("La JAM terminó");
  const mine = transport;
  const { status, body } = await mine.ask(path, options);
  if (status === 404 || status === 410) {
    // An older phone answers 404 to one thing it does not know; only the whole JAM being gone ends it.
    if (mine === transport && !/no encontr|ya no est/i.test(String(body?.error ?? ""))) end();
    throw new Error(body?.error || "La JAM terminó");
  }
  if (status >= 400) throw new Error(body?.error || "No se pudo. Intenta de nuevo.");
  return body;
}
export const refreshJam = () => transport?.refresh();

/** Play/pause answers at once on screen; the phone confirms after. */
export function jamToggle() {
  const state = session?.state;
  if (state) patch({ state: { ...state, position: jamPosition(state), at: Date.now() + clock, playing: !state.playing } });
  return jamAsk("control", { body: { action: "toggle" } }).catch((e) => {
    // It never got there: the button goes back to what is really happening.
    const now = session?.state;
    if (state && now && now.playing !== state.playing && now.current?.queueId === state.current?.queueId)
      patch({ state: { ...now, position: jamPosition(now), at: Date.now() + clock, playing: state.playing } });
    throw e;
  });
}

/** The row that was thrown out does not come back while the phone confirms. */
export function jamRemove(queueId: string) {
  const state = session?.state;
  if (state) patch({ state: { ...state, upcoming: state.upcoming.filter((s) => s.queueId !== queueId) } });
  return jamAsk("remove", { body: { queueId } });
}

/** The bar stays where the finger left it while the phone gets there. */
export function jamSeek(position: number) {
  const state = session?.state;
  if (state) patch({ state: { ...state, position, at: Date.now() + clock } });
  return jamAsk("control", { body: { action: "seek", position } });
}

if (typeof document !== "undefined")
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refreshJam(); });

/* ---------------------------------- Transports ---------------------------------- */

interface Events { ready(): void; receive(state: JamState): void; lost(): void; missing(): void; ended(): void }

function openTransport(link: JamLink, me: string, name: () => string, on: Events): Transport {
  return link.kind === "relay" ? relayTransport(link.secret, me, name, on) : localTransport(link.base, me, name, on);
}
const signature = (me: string, name: string) => me + "|" + encodeURIComponent(name);

function localTransport(base: string, me: string, name: () => string, on: Events): Transport {
  let stopped = false, failures = 0, timer: ReturnType<typeof setTimeout> | undefined;
  const request = (path: string, { params, body }: Ask) => {
    if (!isNative) return Promise.reject(new Error("Esta JAM solo funciona desde el teléfono."));
    return Jam.guestRequest({
      url: base + "api/" + path + (params ? "?" + new URLSearchParams(params) : ""),
      guest: signature(me, name()),
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  };
  const parse = (text: string) => { try { return JSON.parse(text); } catch { return {}; } };
  const poll = async () => {
    if (stopped) return;
    try {
      const answer = await request("state", {});
      if (stopped) return;
      if (answer.status === 404) return on.ended();
      if (failures >= 3) on.ready();
      failures = 0;
      on.receive(parse(answer.body));
    } catch {
      if (!stopped && ++failures === 3) { on.lost(); on.missing(); }
    }
  };
  return {
    start() {
      on.ready();
      const loop = () => void poll().finally(() => { if (!stopped) timer = setTimeout(loop, document.hidden ? 6000 : 2000); });
      loop();
    },
    refresh: () => void poll(),
    async ask(path, options) {
      const answer = await request(path, options).catch(() => { throw new Error("No hay conexión con el teléfono. Intenta de nuevo."); });
      return { status: answer.status, body: parse(answer.body) };
    },
    stop() { stopped = true; clearTimeout(timer); },
  };
}

const BROKERS = ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt"];
const enc = new TextEncoder();
const dec = new TextDecoder();
type Bytes = Uint8Array<ArrayBuffer>;
const join = (...parts: ArrayLike<number>[]): Bytes => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};
const field = (text: string) => { const b = enc.encode(text); return join([b.length >> 8, b.length & 255], b); };
const packet = (header: number, body: ArrayLike<number>) => {
  const size: number[] = [];
  let n = body.length;
  do { size.push((n % 128) | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n);
  return join([header], size, body);
};
const sha = async (text: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));

/** The JAM's meeting point and key, both from the secret in its link. */
export async function jamKeys(secret: string) {
  const topic = "murmur-jam/" + [...(await sha("id:" + secret)).slice(0, 10)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const key = await crypto.subtle.importKey("raw", await sha("key:" + secret), "AES-GCM", false, ["encrypt", "decrypt"]);
  return { topic, key };
}
export async function seal(key: CryptoKey, way: "s" | "q" | "r", data: unknown) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  return join(iv, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(way) }, key, enc.encode(JSON.stringify(data)))));
}
export async function unseal(key: CryptoKey, way: "s" | "q" | "r", bytes: Bytes) {
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: enc.encode(way) }, key, bytes.subarray(12))));
}

/** Splits what has arrived into whole MQTT packets; what is left waits for the rest. */
export function mqttPackets(buffer: Bytes) {
  const packets: { type: number; body: Bytes }[] = [];
  for (;;) {
    let i = 1, length = 0, shift = 0, whole = false;
    while (i < buffer.length && shift <= 21) {
      const d = buffer[i++];
      length |= (d & 127) << shift;
      shift += 7;
      if (!(d & 128)) { whole = true; break; }
    }
    if (!whole || i + length > buffer.length) return { packets, rest: buffer };
    packets.push({ type: buffer[0] >> 4, body: buffer.slice(i, i + length) });
    buffer = buffer.slice(i + length);
  }
}

interface Connection { ready: boolean; alive: boolean; send(bytes: Bytes): void; check(): void; close(): void }

function relayTransport(secret: string, me: string, name: () => string, on: Events): Transport {
  let stopped = false, topic = "", key: CryptoKey, links: Connection[] = [], late: ReturnType<typeof setTimeout> | undefined;
  const waiting = new Map<string, { done(answer: Answer): void; fail(error: Error): void }>();

  const health = () => { if (!stopped && !links.some((l) => l.alive)) on.lost(); };
  async function message(from: Connection, where: string, payload: Bytes) {
    try {
      if (where.endsWith("/s")) {
        // Nothing kept there: the phone lost its connection to this broker.
        if (!payload.length) { from.alive = false; return health(); }
        const next = (await unseal(key, "s", payload)) as JamState;
        if (stopped) return;
        from.alive = next.active !== false;
        on.receive(next);
      } else {
        const answer = await unseal(key, "r", payload);
        waiting.get(answer.rid)?.done(answer);
      }
    } catch { /* Not ours, or damaged: anyone can write in a public broker. */ }
  }

  function connection(url: string): Connection {
    let ws: WebSocket | undefined, buffer: Bytes = new Uint8Array(0), failures = 0, heard = 0;
    let ping: ReturnType<typeof setInterval> | undefined, retry: ReturnType<typeof setTimeout> | undefined;
    const self: Connection = {
      ready: false,
      alive: false,
      send: (bytes) => { if (ws?.readyState === 1) ws.send(packet(0x30, join(field(topic + "/q"), bytes))); },
      check: () => { if (!stopped && (!ws || ws.readyState > 1)) { failures = 0; connect(); } },
      close: () => { clearTimeout(retry); clearInterval(ping); const old = ws; ws = undefined; try { old?.close(); } catch { /* Already closed. */ } },
    };
    function connect() {
      clearTimeout(retry);
      clearInterval(ping);
      if (stopped) return;
      buffer = new Uint8Array(0);
      heard = Date.now();
      const mine = (ws = new WebSocket(url, "mqtt"));
      mine.binaryType = "arraybuffer";
      mine.onopen = () => mine.send(packet(0x10, join(field("MQTT"), [4, 2, 0, 40], field("g" + me.slice(0, 10) + Math.random().toString(36).slice(2, 10)))));
      mine.onmessage = (e) => {
        if (mine !== ws) return;
        heard = Date.now();
        const read = mqttPackets(join(buffer, new Uint8Array(e.data as ArrayBuffer)));
        buffer = read.rest;
        for (const { type, body } of read.packets) {
          if (type === 2) {
            if (body[1]) mine.close();
            else mine.send(packet(0x82, join([0, 1], field(topic + "/s"), [0], field(topic + "/r/" + me), [0])));
          } else if (type === 9) { self.ready = true; failures = 0; on.ready(); }
          else if (type === 3) {
            const n = (body[0] << 8) | body[1];
            void message(self, dec.decode(body.subarray(2, 2 + n)), body.slice(2 + n));
          }
        }
      };
      const closed = () => {
        if (mine !== ws) return;
        ws = undefined;
        self.ready = self.alive = false;
        clearInterval(ping);
        health();
        if (!stopped) retry = setTimeout(connect, Math.min(20_000, 1500 * 2 ** Math.min(failures++, 4)));
      };
      mine.onclose = mine.onerror = closed;
      ping = setInterval(() => {
        if (Date.now() - heard > 70_000) { closed(); try { mine.close(); } catch { /* Already closed. */ } }
        else if (mine.readyState === 1) mine.send(new Uint8Array([0xc0, 0]));
      }, 25_000);
    }
    connect();
    return self;
  }

  const prepared = jamKeys(secret).then((k) => { topic = k.topic; key = k.key; });
  return {
    start() {
      void prepared.then(() => { if (!stopped) links = BROKERS.map(connection); });
      late = setTimeout(() => { if (!stopped) on.missing(); }, 14_000);
    },
    refresh() { links.forEach((l) => l.check()); },
    async ask(path, { params, body }) {
      await prepared;
      const rid = Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
      const bytes = await seal(key, "q", { v: 1, rid, guest: signature(me, name()), name: path, params, body });
      const order = [...links].sort((a, b) => +b.alive - +a.alive || +b.ready - +a.ready);
      return new Promise<Answer>((resolve, reject) => {
        const second = setTimeout(() => order[1]?.send(bytes), 5000);
        const settle = () => { clearTimeout(second); clearTimeout(out); waiting.delete(rid); };
        const fail = (error: Error) => { settle(); reject(error); };
        const out = setTimeout(() => fail(new Error("El teléfono no respondió. Intenta de nuevo.")), 22_000);
        waiting.set(rid, { done: (answer) => { settle(); resolve(answer); }, fail });
        order[0]?.send(bytes);
      });
    },
    stop() {
      stopped = true;
      clearTimeout(late);
      links.forEach((l) => l.close());
      [...waiting.values()].forEach((w) => w.fail(new Error("Saliste de la JAM")));
    },
  };
}
