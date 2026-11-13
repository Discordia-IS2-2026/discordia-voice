import http from "http";
import { AddressInfo } from "net";
import jwt from "jsonwebtoken";
import { io as connectClient, Socket } from "socket.io-client";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { roomName } from "../src/domain";
import { ForbiddenError, UpstreamUnavailableError } from "../src/errors";
import { InMemoryEventBus, VoiceEvent } from "../src/events";
import { InMemoryPresenceStore } from "../src/presence-store";
import { PresenceSocket, SOCKET_PATH, SubscribeAck } from "../src/presence-socket";
import { VoiceService } from "../src/voice-service";
import { CHANNEL, CHANNEL_2, FakeMembership, FakeProfiles, FakeRooms, SERVER, USER } from "./fakes";

const token = (sub = USER, type = "access") => jwt.sign({ sub, rol: "user", type }, "test-secret");

let server: http.Server;
let url: string;
let membership: FakeMembership;
let rooms: FakeRooms;
let bus: InMemoryEventBus;
let socket: PresenceSocket;
const clients: Socket[] = [];

beforeEach(async () => {
  membership = new FakeMembership();
  rooms = new FakeRooms();
  bus = new InMemoryEventBus();
  const service = new VoiceService({ membership, profiles: new FakeProfiles(), rooms, presence: new InMemoryPresenceStore() });
  socket = new PresenceSocket(service, bus);
  server = http.createServer(createApp());
  await socket.attach(server);
  await new Promise<void>((r) => server.listen(0, r));
  url = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  clients.splice(0).forEach((c) => c.close());
  await socket.close();
  server.close();
});

function client(auth: Record<string, unknown> = { token: token() }, extra: Record<string, unknown> = {}) {
  const c = connectClient(url, { path: SOCKET_PATH, transports: ["websocket"], auth, reconnection: false, forceNew: true, ...extra });
  clients.push(c);
  return c;
}
const connected = (c: Socket) => new Promise<void>((res, rej) => (c.once("connect", () => res()), c.once("connect_error", (e) => rej(e))));
const subscribe = (c: Socket, channelIds: unknown) => new Promise<SubscribeAck | { error: string }>((res) => c.emit("presence:subscribe", { channelIds }, res));
const nextEvent = (c: Socket, name: string) => new Promise<Record<string, unknown>>((res) => c.once(name, res));

const event = (type: VoiceEvent["type"], channelId = CHANNEL, userId = "u-x"): VoiceEvent => ({
  eventId: `e-${Math.random()}`,
  type,
  occurredAt: new Date().toISOString(),
  payload: { serverId: SERVER, channelId, userId, name: "Beto", avatarUrl: null },
});

describe("autenticacion del socket", () => {
  it("rechaza sin token", async () => {
    await expect(connected(client({}))).rejects.toThrow("unauthorized");
  });
  it("rechaza un refresh token", async () => {
    await expect(connected(client({ token: token(USER, "refresh") }))).rejects.toThrow("unauthorized");
  });
  it("rechaza un token invalido", async () => {
    await expect(connected(client({ token: "basura" }))).rejects.toThrow("unauthorized");
  });
  it("acepta un access token valido", async () => {
    await expect(connected(client())).resolves.toBeUndefined();
  });
  it("con INTERNAL_SERVICE_TOKEN exige el header x-internal-token", async () => {
    config.internalServiceToken = "s3cret";
    try {
      await expect(connected(client())).rejects.toThrow("unauthorized");
      await expect(connected(client({ token: token() }, { extraHeaders: { "x-internal-token": "s3cret" } }))).resolves.toBeUndefined();
    } finally {
      config.internalServiceToken = undefined;
    }
  });
});

describe("presence:subscribe", () => {
  it("devuelve el snapshot de los canales autorizados", async () => {
    rooms.addParticipant(roomName(CHANNEL), { userId: "u-a", name: "Ana" });
    const c = client();
    await connected(c);

    const ack = (await subscribe(c, [CHANNEL])) as SubscribeAck;

    expect(ack.denied).toEqual([]);
    expect(ack.channels[CHANNEL].map((p) => p.userId)).toEqual(["u-a"]);
  });

  it("marca como denied los canales sin acceso y NO filtra quien esta conectado", async () => {
    rooms.addParticipant(roomName(CHANNEL), { userId: "u-a" });
    membership.access = new ForbiddenError("no");
    const c = client();
    await connected(c);

    const ack = (await subscribe(c, [CHANNEL])) as SubscribeAck;

    expect(ack.denied).toEqual([CHANNEL]);
    expect(ack.channels).toEqual({});
  });

  it("marca como unavailable si servers no responde (el cliente puede reintentar)", async () => {
    membership.access = new UpstreamUnavailableError("down");
    const c = client();
    await connected(c);
    const ack = (await subscribe(c, [CHANNEL])) as SubscribeAck;
    expect(ack.unavailable).toEqual([CHANNEL]);
  });

  it("valida el payload: no-UUID, no-array y demasiados canales", async () => {
    const c = client();
    await connected(c);
    expect(await subscribe(c, ["no-uuid"])).toEqual({ error: "channelIds inválido" });
    expect(await subscribe(c, "x")).toEqual({ error: "channelIds inválido" });
    const many = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(await subscribe(c, many)).toEqual({ error: "channelIds inválido" });
  });

  it("deduplica canales repetidos en una suscripcion", async () => {
    const c = client();
    await connected(c);
    await subscribe(c, [CHANNEL, CHANNEL]);
    expect(membership.calls).toHaveLength(1);
  });
});

describe("deltas en tiempo real (SCRUM-24 CA2)", () => {
  it("un suscripto recibe voice:joined y voice:left del canal", async () => {
    const c = client();
    await connected(c);
    await subscribe(c, [CHANNEL]);

    const joined = nextEvent(c, "voice:joined");
    await bus.publish(event("voice.joined"));
    expect(await joined).toMatchObject({ channelId: CHANNEL, userId: "u-x", name: "Beto", serverId: SERVER });

    const left = nextEvent(c, "voice:left");
    await bus.publish(event("voice.left"));
    expect(await left).toMatchObject({ channelId: CHANNEL, userId: "u-x" });
  });

  it("recibe voice:stream_started y voice:stream_stopped (compartir pantalla)", async () => {
    const c = client();
    await connected(c);
    await subscribe(c, [CHANNEL]);

    const started = nextEvent(c, "voice:stream_started");
    await bus.publish(event("voice.stream_started"));
    expect(await started).toMatchObject({ channelId: CHANNEL, userId: "u-x" });

    const stopped = nextEvent(c, "voice:stream_stopped");
    await bus.publish(event("voice.stream_stopped"));
    expect(await stopped).toMatchObject({ channelId: CHANNEL, userId: "u-x" });
  });

  it("NO recibe eventos de canales a los que no se suscribio ni de los que fue denegado", async () => {
    membership.access = new ForbiddenError("no");
    const c = client();
    await connected(c);
    await subscribe(c, [CHANNEL]);
    const got = jest.fn();
    c.on("voice:joined", got);

    await bus.publish(event("voice.joined", CHANNEL));
    await bus.publish(event("voice.joined", CHANNEL_2));
    await new Promise((r) => setTimeout(r, 100));

    expect(got).not.toHaveBeenCalled();
  });

  it("despues de presence:unsubscribe deja de recibir", async () => {
    const c = client();
    await connected(c);
    await subscribe(c, [CHANNEL]);
    await new Promise<void>((r) => c.emit("presence:unsubscribe", { channelIds: [CHANNEL] }, r));
    const got = jest.fn();
    c.on("voice:joined", got);

    await bus.publish(event("voice.joined"));
    await new Promise((r) => setTimeout(r, 100));

    expect(got).not.toHaveBeenCalled();
  });
});

describe("eventos de llamadas (call.*)", () => {
  const OTHER = "99999999-9999-4999-8999-999999999999";
  const callEvent = (to: string[]) => ({
    eventId: "c1", type: "call.incoming" as const, occurredAt: new Date().toISOString(), to,
    payload: { callId: "k", conversationId: "v", callerId: OTHER, calleeId: USER, caller: { name: "Ana", avatarUrl: null } },
  });

  it("entrega call:incoming solo al usuario destinatario (en todos sus dispositivos)", async () => {
    const mine1 = client({ token: token(USER) });
    const mine2 = client({ token: token(USER) });
    const other = client({ token: token(OTHER) });
    await Promise.all([connected(mine1), connected(mine2), connected(other)]);
    const got = [nextEvent(mine1, "call:incoming"), nextEvent(mine2, "call:incoming")];
    let leaked = false;
    other.on("call:incoming", () => (leaked = true));

    await bus.publish(callEvent([USER]));

    const [a, b] = await Promise.all(got);
    expect(a).toMatchObject({ eventId: "c1", callId: "k", caller: { name: "Ana" } });
    expect(b).toMatchObject({ callId: "k" });
    await new Promise((r) => setTimeout(r, 50));
    expect(leaked).toBe(false);
  });
});
