//E2E de discordia-voice contra LiveKit + Redis + RabbitMQ REALES.
//Fakes SOLO para servicios que no son parte de voz: servers (check-membership) y users (/users/me).
const http = require("http");
const { spawn } = require("child_process");
const jwt = require("jsonwebtoken");
const amqp = require("amqplib");
const { io } = require("socket.io-client");
const lk = require("@livekit/rtc-node");
const { RoomServiceClient } = require("livekit-server-sdk");

const SECRET = "e2e-jwt-secret";
const LK = { api: "http://127.0.0.1:7880", ws: "ws://127.0.0.1:7880", key: "devkey", secret: "devsecret-devsecret-devsecret-0123456789" };
const CH_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CH_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CH_TEXT = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SRV = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const MALLORY = "33333333-3333-4333-8333-333333333333";
const names = { [ALICE]: "Alice", [BOB]: "Bob", [MALLORY]: "Mallory" };
const tok = (sub, type = "access") => jwt.sign({ sub, rol: "user", type }, SECRET);

let passed = 0, failed = 0;
const ok = (name, cond, extra = "") => { (cond ? passed++ : failed++); console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  -> " + extra}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000, step = 100) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(step); } return null; }

// --- fakes de servers y users ------------------------------------------------
const fakeServers = http.createServer((req, res) => {
  const m = /\/internal\/channels\/([^/]+)\/membership\?userId=([^&]+)/.exec(req.url);
  res.setHeader("content-type", "application/json");
  if (!m) { res.statusCode = 404; return res.end("{}"); }
  const [, ch, user] = m;
  if (![CH_A, CH_B, CH_TEXT].includes(ch)) { res.statusCode = 404; return res.end("{}"); }
  if (user === MALLORY) return res.end(JSON.stringify({ allowed: false }));
  res.end(JSON.stringify({ allowed: true, serverId: SRV, channelType: ch === CH_TEXT ? "TEXT" : "VOICE", permissions: ["VIEW_CHANNEL", "CONNECT_VOICE"] }));
});
const fakeUsers = http.createServer((req, res) => {
  const sub = jwt.decode((req.headers.authorization || "").slice(7))?.sub;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ name: names[sub] || "?", avatar_url: `http://cdn/${names[sub]}.png` }));
});

function startVoice(port) {
  const p = spawn("node", ["dist/index.js"], {
    cwd: process.env.VOICE_DIR || process.cwd(),
    env: { ...process.env, PORT: String(port), LOG_LEVEL: "warn", JWT_SECRET: SECRET,
      LIVEKIT_API_URL: LK.api, LIVEKIT_PUBLIC_URL: LK.ws, LIVEKIT_API_KEY: LK.key, LIVEKIT_API_SECRET: LK.secret,
      REDIS_URL: "redis://127.0.0.1:6379", RABBITMQ_URL: "amqp://guest:guest@127.0.0.1:5672",
      SERVERS_SERVICE_URL: "http://127.0.0.1:14020", USERS_SERVICE_URL: "http://127.0.0.1:18000" },
    stdio: ["ignore", "pipe", "pipe"] });
  p.stderr.on("data", (d) => process.stderr.write(`[voice:${port}] ${d}`));
  p.stdout.on("data", (d) => process.stderr.write(`[voice:${port}] ${d}`));
  return p;
}
const api = (port, token, method, path) => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });

async function connectRoom(join) {
  const room = new lk.Room();
  const events = [];
  room.on(lk.RoomEvent.Disconnected, (reason) => events.push(["disconnected", reason]));
  await room.connect(join.url, join.token, { autoSubscribe: true, dynacast: false });
  const source = new lk.AudioSource(48000, 1);
  const track = lk.LocalAudioTrack.createAudioTrack("mic", source);
  const pub = await room.localParticipant.publishTrack(track, Object.assign(new lk.TrackPublishOptions(), { source: lk.TrackSource.SOURCE_MICROPHONE }));
  return { room, events, pub, source };
}
function presenceClient(port, userId) {
  const events = [];
  const s = io(`http://127.0.0.1:${port}`, { path: "/voice-socket", transports: ["websocket"], auth: { token: tok(userId) }, reconnection: false });
  s.on("voice:joined", (e) => events.push(["joined", e.channelId, e.userId, e.name]));
  s.on("voice:left", (e) => events.push(["left", e.channelId, e.userId]));
  const sub = (channelIds) => new Promise((res) => s.emit("presence:subscribe", { channelIds }, res));
  return { s, events, sub, connected: new Promise((res, rej) => { s.on("connect", res); s.on("connect_error", rej); }) };
}
const seen = (c, ...t) => c.events.some((e) => e.join("|") === t.join("|"));

(async () => {
  await new Promise((r) => fakeServers.listen(14020, r));
  await new Promise((r) => fakeUsers.listen(18000, r));
  const v1 = startVoice(4040), v2 = startVoice(4041);
  const ready = async (port) => until(async () => { try { return (await api(port, null, "GET", "/readyz")).status === 200; } catch { return false; } }, 20000, 300);
  ok("readyz de las 2 instancias (Redis + LiveKit + RabbitMQ)", (await ready(4040)) && (await ready(4041)));

  // tercer consumidor independiente de los eventos (simula notifications/metrics)
  const conn = await amqp.connect("amqp://guest:guest@127.0.0.1:5672");
  const ch = await conn.createChannel();
  await ch.assertExchange("discordia.voice", "topic", { durable: true });
  const { queue } = await ch.assertQueue("", { exclusive: true });
  await ch.bindQueue(queue, "discordia.voice", "voice.*");
  const bus = [];
  await ch.consume(queue, (m) => { bus.push(JSON.parse(m.content.toString())); ch.ack(m); });

  // Bob mira la lista de canales desde la instancia 2; el webhook de LiveKit llega a la instancia 1
  const bob = presenceClient(4041, BOB); await bob.connected;
  const snap0 = await bob.sub([CH_A, CH_B]);
  ok("Bob se suscribe a presencia (snapshot vacio)", snap0.channels[CH_A]?.length === 0 && snap0.channels[CH_B]?.length === 0 && snap0.denied.length === 0, JSON.stringify(snap0));

  // --- SCRUM-21 CA2: sin permiso
  ok("CA2 miembro sin acceso -> 403", (await api(4040, tok(MALLORY), "POST", `/voice/channels/${CH_A}/join`)).status === 403);
  ok("canal de texto no es de voz -> 400", (await api(4040, tok(ALICE), "POST", `/voice/channels/${CH_TEXT}/join`)).status === 400);
  ok("sin JWT -> 401", (await api(4040, null, "POST", `/voice/channels/${CH_A}/join`)).status === 401);

  // --- SCRUM-21 CA1: unirse y transmitir audio
  const joinRes = await api(4040, tok(ALICE), "POST", `/voice/channels/${CH_A}/join`);
  const join = await joinRes.json();
  ok("CA1 join 200 con url + token", joinRes.status === 200 && !!join.token && join.url === LK.ws, JSON.stringify(join));
  const alice = await connectRoom(join);
  ok("Alice conectada al SFU y publicando microfono", alice.room.isConnected && !!alice.pub.sid);
  ok("SCRUM-24 CA2: Bob (otra instancia) recibe voice:joined en tiempo real", !!(await until(() => seen(bob, "joined", CH_A, ALICE, "Alice"))), JSON.stringify(bob.events));
  ok("evento voice.joined llego por RabbitMQ a un consumidor externo", !!(await until(() => bus.some((e) => e.type === "voice.joined" && e.payload.userId === ALICE))), JSON.stringify(bus));

  // --- SCRUM-24 CA1: snapshot
  const part = await (await api(4041, tok(BOB), "GET", `/voice/channels/${CH_A}/participants`)).json();
  ok("SCRUM-24 CA1 snapshot lista a Alice con nombre y avatar", part.participants.length === 1 && part.participants[0].name === "Alice" && part.participants[0].avatarUrl === "http://cdn/Alice.png", JSON.stringify(part));
  ok("snapshot: microfono activo => muted=false", part.participants[0]?.muted === false, JSON.stringify(part));

  // --- SCRUM-23: mute visible para los demas (mute del lado del SFU, mismo TrackInfo.muted)
  const admin = new RoomServiceClient(LK.api, LK.key, LK.secret);
  await admin.mutePublishedTrack(`voice:${CH_A}`, ALICE, alice.pub.sid, true);
  const muted = await until(async () => (await (await api(4041, tok(BOB), "GET", `/voice/channels/${CH_A}/participants`)).json()).participants[0]?.muted === true);
  ok("SCRUM-23 CA1: participante silenciado se ve muted=true", !!muted);
  await admin.mutePublishedTrack(`voice:${CH_A}`, ALICE, alice.pub.sid, false);
  const unmuted = await until(async () => (await (await api(4041, tok(BOB), "GET", `/voice/channels/${CH_A}/participants`)).json()).participants[0]?.muted === false);
  ok("SCRUM-23 CA2: reactivar => muted=false", !!unmuted);

  // --- SCRUM-21 CA3: cambio de canal
  bob.events.length = 0;
  const joinB = await (await api(4040, tok(ALICE), "POST", `/voice/channels/${CH_B}/join`)).json();
  ok("CA3 join a otro canal 200", !!joinB.token);
  ok("CA3 el servidor la desconecta del primer canal", !!(await until(() => alice.events.some((e) => e[0] === "disconnected"))), JSON.stringify(alice.events));
  ok("CA3 Bob ve voice:left de A", !!(await until(() => seen(bob, "left", CH_A, ALICE))), JSON.stringify(bob.events));
  const alice2 = await connectRoom(joinB);
  ok("CA3 queda conectada al segundo canal", alice2.room.isConnected);
  ok("CA3 Bob ve voice:joined de B", !!(await until(() => seen(bob, "joined", CH_B, ALICE, "Alice"))), JSON.stringify(bob.events));
  const emptyA = await (await api(4041, tok(BOB), "GET", `/voice/channels/${CH_A}/participants`)).json();
  ok("SCRUM-22 CA2: canal A queda vacio", emptyA.participants.length === 0, JSON.stringify(emptyA));

  // --- SCRUM-22 CA1: salir por /leave
  bob.events.length = 0;
  const leave = await api(4040, tok(ALICE), "POST", `/voice/channels/${CH_B}/leave`);
  ok("SCRUM-22 CA1 /leave -> 204", leave.status === 204);
  ok("SCRUM-22 CA1 Alice desconectada por el servidor", !!(await until(() => alice2.events.some((e) => e[0] === "disconnected"))));
  ok("SCRUM-22 CA1 Bob ve voice:left de B", !!(await until(() => seen(bob, "left", CH_B, ALICE))), JSON.stringify(bob.events));
  ok("/leave es idempotente", (await api(4040, tok(ALICE), "POST", `/voice/channels/${CH_B}/leave`)).status === 204);

  // --- cierre abrupto (sin /leave): el webhook lo detecta
  bob.events.length = 0;
  const joinC = await (await api(4040, tok(ALICE), "POST", `/voice/channels/${CH_A}/join`)).json();
  const alice3 = await connectRoom(joinC);
  await until(() => seen(bob, "joined", CH_A, ALICE));
  await alice3.room.disconnect();
  ok("cierre de pestaña/red sin /leave: Bob igual ve voice:left (webhook)", !!(await until(() => seen(bob, "left", CH_A, ALICE), 15000)), JSON.stringify(bob.events));

  // --- reaccion a eventos de servers: ban / membership.revoked
  bob.events.length = 0;
  const joinD = await (await api(4040, tok(ALICE), "POST", `/voice/channels/${CH_A}/join`)).json();
  const alice4 = await connectRoom(joinD);
  await until(() => seen(bob, "joined", CH_A, ALICE));
  await ch.assertExchange("discordia.servers", "topic", { durable: true });
  ch.publish("discordia.servers", "member.banned", Buffer.from(JSON.stringify({ eventId: "ban-1", type: "member.banned", occurredAt: new Date().toISOString(), payload: { serverId: SRV, userId: ALICE } })));
  ok("member.banned: voz desconecta a Alice automaticamente", !!(await until(() => alice4.events.some((e) => e[0] === "disconnected"), 10000)), JSON.stringify(alice4.events));
  ok("member.banned: Bob ve voice:left", !!(await until(() => seen(bob, "left", CH_A, ALICE))));

  // --- reaccion: canal eliminado cierra la sala
  const joinE = await (await api(4040, tok(ALICE), "POST", `/voice/channels/${CH_B}/join`)).json();
  const alice5 = await connectRoom(joinE);
  ch.publish("discordia.servers", "channel.deleted", Buffer.from(JSON.stringify({ eventId: "del-1", type: "channel.deleted", occurredAt: new Date().toISOString(), payload: { serverId: SRV, channelId: CH_B } })));
  ok("channel.deleted: la sala se cierra y desconecta a los presentes", !!(await until(() => alice5.events.some((e) => e[0] === "disconnected"), 10000)));

  // --- idempotencia de eventos duplicados (mismo eventId dos veces)
  ch.publish("discordia.servers", "channel.deleted", Buffer.from(JSON.stringify({ eventId: "del-1", type: "channel.deleted", payload: { serverId: SRV, channelId: CH_B } })));
  await sleep(500);
  ok("evento duplicado no rompe nada (readyz sigue 200)", (await api(4040, null, "GET", "/readyz")).status === 200);

  console.log(`\nRESULTADO: ${passed} OK, ${failed} FAIL`);
  bob.s.close(); await conn.close(); v1.kill(); v2.kill(); fakeServers.close(); fakeUsers.close();
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error("E2E ERROR", e); process.exit(2); });
