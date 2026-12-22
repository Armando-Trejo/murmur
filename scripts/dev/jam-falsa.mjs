/**
 * Un teléfono de mentira que lleva una JAM, para probar la entrada de invitados sin tocar el
 * teléfono de nadie: habla el mismo protocolo que JamRelay.kt por los servidores públicos.
 *   node scripts/dev/jam-falsa.mjs [segundos] [secreto]
 * El primer invitado que entra queda como DJ (con SIN_DJ=1, nadie). Escribe en la primera línea el enlace.
 */
import { webcrypto as c, randomBytes } from "node:crypto";
const seconds = +(process.argv[2] ?? 600);
const secret = process.argv[3] ?? randomBytes(15).toString("base64url");
const enc = new TextEncoder(), dec = new TextDecoder();
const sha = async (t) => new Uint8Array(await c.subtle.digest("SHA-256", enc.encode(t)));
const topic = "murmur-jam/" + Buffer.from((await sha("id:" + secret)).slice(0, 10)).toString("hex");
const key = await c.subtle.importKey("raw", await sha("key:" + secret), "AES-GCM", false, ["encrypt", "decrypt"]);
const seal = async (way, data) => { const iv = c.getRandomValues(new Uint8Array(12)); return Buffer.concat([iv, Buffer.from(await c.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(way) }, key, enc.encode(JSON.stringify(data))))]); };
const unseal = async (way, b) => JSON.parse(dec.decode(await c.subtle.decrypt({ name: "AES-GCM", iv: b.subarray(0, 12), additionalData: enc.encode(way) }, key, b.subarray(12))));
const field = (t) => { const b = Buffer.from(t); return Buffer.concat([Buffer.from([b.length >> 8, b.length & 255]), b]); };
const packet = (head, body) => { const size = []; let n = body.length; do { size.push((n % 128) | (n > 127 ? 128 : 0)); n = Math.floor(n / 128); } while (n); return Buffer.concat([Buffer.from([head, ...size]), body]); };

const cover = (seed) => `https://picsum.photos/seed/${seed}/300/300`;
const song = (id, title, artist, duration, extra = {}) => ({ queueId: "q" + id, title, artist, duration, artworkUrl: cover("m" + id), source: id % 2 ? "youtube" : "spotify", ...extra });
let queue = [song(1, "De Música Ligera", "Soda Stereo", 212), song(2, "Persiana Americana", "Soda Stereo", 291), song(3, "Oye Mi Amor", "Maná", 273),
  song(4, "La Célula Que Explota", "Caifanes", 218, { guest: "Luis", guestId: "luis000001" }), song(5, "Una canción con un título larguísimo que no cabe en una sola línea del teléfono", "Los Fabulosos Cadillacs, Café Tacvba", 245),
  song(6, "Afuera", "Caifanes", 288), song(7, "Matador", "Los Fabulosos Cadillacs", 275), song(8, "Eres", "Café Tacvba", 264)];
const found = [song(21, "Lamento Boliviano", "Enanitos Verdes", 222), song(22, "Rayando el Sol", "Maná", 251), song(23, "Lobo Hombre en París", "La Unión", 239), song(24, "Devuélveme a Mi Chica", "Hombres G", 194)]
  .map(({ queueId, ...s }) => ({ ...s, key: "yt:" + queueId }));
let playing = true, base = 63, since = Date.now(), djs = [], guests = new Set(), links = [];
const position = () => Math.min(queue[0].duration, base + (playing ? (Date.now() - since) / 1000 : 0));
const jump = (to) => { base = to; since = Date.now(); };
const state = () => ({ active: true, playing, position: Math.round(position()), duration: queue[0].duration, current: queue[0], upcoming: queue.slice(1), guests: guests.size, play: 1, seek: 1, djs, at: Date.now() });
async function publish(last) { const body = await seal("s", last ? { active: false, at: Date.now() } : state()); links.forEach((l) => l.send(topic + "/s", body, true)); }
const OK = { status: 200, body: { ok: true } };
function answer({ name, params = {}, body = {}, guest }) {
  const [id, called] = guest.split("|");
  if (!guests.has(id)) { guests.add(id); if (!djs.length && !process.env.SIN_DJ) djs = [id]; setTimeout(publish, 50); }
  const at = queue.findIndex((s) => s.queueId === body.queueId);
  if (name === "hello") return { status: 200, body: { ok: true, now: Date.now() } };
  if (name === "search") return { status: 200, body: { results: found } };
  if (name === "links") return { status: 200, body: { id: params.id, links: [{ platform: "spotify", url: "https://open.spotify.com/track/x" }, { platform: "youtube", url: "https://music.youtube.com/watch?v=x" }] } };
  if (name === "lyrics") return { status: 200, body: { id: params.id, timed: Array.from({ length: 40 }, (_, i) => ({ time: i * 6, text: `Línea de ejemplo número ${i + 1}` })), plain: "" } };
  if (name === "control") { if (body.action === "toggle") { jump(position()); playing = !playing; } else if (body.action === "next" && queue.length > 1) { queue.shift(); jump(0); } else if (body.action === "seek") jump(body.position); else jump(0); }
  else if (name === "add") { const s = found.find((f) => f.key === body.key); if (!s) return { status: 400, body: { error: "Busca esa canción otra vez y añádela." } }; const { key: k, ...rest } = s; const added = { ...rest, queueId: "g" + Date.now(), guest: decodeURIComponent(called), guestId: id }; if (body.play) { queue = [added, ...queue.slice(1)]; jump(0); } else queue.splice(body.next ? 1 : 2, 0, added); }
  else if (name === "play") { if (at < 0) return { status: 400, body: { error: "Esa canción ya no está en la cola." } }; const kept = queue.slice(1, at).filter((s) => s.guestId); queue = [queue[at], ...kept, ...queue.slice(at + 1)]; jump(0); }
  else if (name === "move") { const [s] = queue.splice(at, 1); queue.splice(body.to + 1, 0, s); }
  else if (name === "remove") queue.splice(at, 1);
  else return { status: 404, body: { error: "No encontrado" } };
  setTimeout(publish, 30);
  return OK;
}
const seen = new Set();
for (const url of ["wss://broker.emqx.io:8084/mqtt", "wss://broker.hivemq.com:8884/mqtt"]) {
  const ws = new WebSocket(url, "mqtt"); ws.binaryType = "arraybuffer"; let rest = Buffer.alloc(0);
  const link = { send: (t, body, keep) => { if (ws.readyState === 1) ws.send(packet(keep ? 0x31 : 0x30, Buffer.concat([field(t), body]))); } };
  ws.onopen = () => ws.send(packet(0x10, Buffer.concat([field("MQTT"), Buffer.from([4, 2, 0, 60]), field("h" + randomBytes(6).toString("hex"))])));
  ws.onerror = () => console.error("sin conexión con", url);
  ws.onmessage = async ({ data }) => {
    rest = Buffer.concat([rest, Buffer.from(data)]);
    for (;;) {
      let i = 1, n = 0, shift = 0, whole = false;
      while (i < rest.length && shift < 28) { const d = rest[i++]; n |= (d & 127) << shift; shift += 7; if (!(d & 128)) { whole = true; break; } }
      if (!whole || i + n > rest.length) return;
      const type = rest[0] >> 4, body = rest.subarray(i, i + n); rest = rest.subarray(i + n);
      if (type === 2) { ws.send(packet(0x82, Buffer.concat([Buffer.from([0, 1]), field(topic + "/q"), Buffer.from([0])]))); links.push(link); void publish(); }
      if (type === 3) try {
        const t = (body[0] << 8) | body[1], q = await unseal("q", body.subarray(2 + t));
        if (seen.has(q.rid)) continue; seen.add(q.rid);
        console.log("<", q.name, JSON.stringify(q.body ?? q.params ?? {}));
        const out = await seal("r", { rid: q.rid, ...answer(q) }); links.forEach((l) => l.send(`${topic}/r/${q.guest.split("|")[0]}`, out, false));
      } catch { /* No era para esta JAM. */ }
    }
  };
  setInterval(() => ws.readyState === 1 && ws.send(Buffer.from([0xc0, 0])), 25_000);
}
setInterval(publish, 20_000);
console.log("https://armando-trejo.github.io/murmur/jam/#" + secret);
const close = async () => { await publish(true); links.forEach((l) => l.send(topic + "/s", Buffer.alloc(0), true)); setTimeout(() => process.exit(0), 400); };
setTimeout(close, seconds * 1000); process.on("SIGINT", close);
