import jwt from "jsonwebtoken";
import { RoomServiceClient, TrackSource, TwirpError, WebhookEvent } from "livekit-server-sdk";
import { ChannelAccess } from "../src/clients/membership";
import { roomName } from "../src/domain";
import { NotFoundError, UpstreamUnavailableError } from "../src/errors";
import { InMemoryEventBus } from "../src/events";
import { LiveKitRooms, channelParticipantPermission } from "../src/livekit";
import { MemberTimeoutEnforcer } from "../src/member-timeouts";
import { InMemoryPresenceStore } from "../src/presence-store";
import { parseServerEvent, SERVER_EVENT_KEYS, ServerEventsConsumer, ServerEventsHandler } from "../src/server-events";
import { VoiceService } from "../src/voice-service";
import { WebhookProcessor } from "../src/webhook";
import { CHANNEL, CHANNEL_2, FakeMembership, FakeProfiles, FakeRooms, SERVER, USER } from "./fakes";
import pino from "pino";

const SECRET = "devsecret-devsecret-devsecret-0123456789";
const OTHER_SERVER = "55555555-5555-4555-8555-555555555555";
const OTHER_CHANNEL = "66666666-6666-4666-8666-666666666666";
const OTHER_USER = "77777777-7777-4777-8777-777777777777";
const UNTIL = "2026-11-14T12:10:00.000Z";
const silent = pino({ level: "silent" });

//Lo que responde servers (paso 1) con y sin aislamiento vigente.
const timedOut: ChannelAccess = {
  allowed: true,
  serverId: SERVER,
  channelType: "VOICE",
  permissions: ["CONNECT_VOICE", "VIEW_CHANNEL"],
  timedOutUntil: UNTIL,
};
const free: ChannelAccess = {
  allowed: true,
  serverId: SERVER,
  channelType: "VOICE",
  permissions: ["CONNECT_VOICE", "SEND_MESSAGES", "VIEW_CHANNEL"],
};

describe("token de voz con aislamiento temporal", () => {
  function setup(access: ChannelAccess) {
    const membership = new FakeMembership();
    membership.access = access;
    const rooms = new FakeRooms();
    const service = new VoiceService({ membership, profiles: new FakeProfiles(), rooms, presence: new InMemoryPresenceStore() });
    return { rooms, service };
  }
  const join = (service: VoiceService) => service.join({ channelId: CHANNEL, userId: USER, accessToken: "t", log: silent });

  it("aislado: entra como oyente (canPublish false) y la respuesta trae timedOutUntil", async () => {
    const { rooms, service } = setup(timedOut);
    const result = await join(service);
    expect(rooms.issued[0].canPublish).toBe(false);
    expect(result.timedOutUntil).toBe(UNTIL);
  });

  it("sin aislamiento: el token queda como siempre", async () => {
    const { rooms, service } = setup(free);
    const result = await join(service);
    expect(rooms.issued[0].canPublish).toBe(true);
    expect(result.timedOutUntil).toBeNull();
  });

  it("el JWT de un aislado lleva canPublish false sin vaciar canPublishSources y conserva canSubscribe", async () => {
    const raw = await new LiveKitRooms().issueToken({ room: "voice:abc", identity: "user-1", name: "Ana", avatarUrl: null, canPublish: false });
    const claims = jwt.verify(raw, SECRET) as jwt.JwtPayload;
    expect(claims.video).toMatchObject({ roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false });
    expect(claims.video.canPublishSources).toEqual(["microphone", "camera", "screen_share", "screen_share_audio"]);
  });
});

describe("LiveKitRooms.setChannelPublishPermission", () => {
  afterEach(() => jest.restoreAllMocks());

  it("llama a updateParticipant con el set completo de permisos (se reemplazan atomicamente)", async () => {
    const update = jest.spyOn(RoomServiceClient.prototype, "updateParticipant").mockResolvedValue({} as never);
    expect(await new LiveKitRooms().setChannelPublishPermission("voice:abc", "user-1", false)).toBe(true);
    expect(update).toHaveBeenCalledWith("voice:abc", "user-1", {
      permission: {
        canSubscribe: true,
        canPublish: false,
        canPublishData: false,
        canPublishSources: [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO],
      },
    });
    expect(channelParticipantPermission(true).canPublish).toBe(true);
  });

  it("devuelve false si el participante ya no esta (not_found) y relanza otros errores", async () => {
    const update = jest.spyOn(RoomServiceClient.prototype, "updateParticipant");
    update.mockRejectedValueOnce(new TwirpError("not_found", "participant not found", 404, "not_found"));
    expect(await new LiveKitRooms().setChannelPublishPermission("voice:abc", "user-1", true)).toBe(false);
    update.mockRejectedValueOnce(new TwirpError("internal", "boom", 500, "internal"));
    await expect(new LiveKitRooms().setChannelPublishPermission("voice:abc", "user-1", true)).rejects.toThrow("boom");
  });
});

//Servers stubeado por canal: cada consulta devuelve lo que diga `byChannel` en ese momento.
class ScriptedMembership extends FakeMembership {
  byChannel = new Map<string, ChannelAccess | Error>();
  async check(channelId: string, userId: string) {
    this.calls.push({ channelId, userId });
    const access = this.byChannel.get(channelId) ?? this.access;
    if (access instanceof Error) throw access;
    return access;
  }
}

describe("eventos member.timeout.* (consumer de servers)", () => {
  function setup() {
    const rooms = new FakeRooms();
    // Dos canales de SERVER con el usuario, uno de otro servidor y una llamada privada.
    rooms.addParticipant(roomName(CHANNEL), { userId: USER }, { serverId: SERVER, channelId: CHANNEL });
    rooms.addParticipant(roomName(CHANNEL_2), { userId: OTHER_USER }, { serverId: SERVER, channelId: CHANNEL_2 });
    rooms.addParticipant(roomName(OTHER_CHANNEL), { userId: USER }, { serverId: OTHER_SERVER, channelId: OTHER_CHANNEL });
    const membership = new ScriptedMembership();
    membership.access = timedOut;
    const enforcer = new MemberTimeoutEnforcer(rooms, membership, silent);
    const handler = new ServerEventsHandler(rooms, new InMemoryPresenceStore(), enforcer, silent);
    return { rooms, membership, handler };
  }
  let seq = 0;
  const ev = (type: string, payload: Record<string, unknown>) => parseServerEvent({ eventId: `ev-${++seq}`, type, payload })!;

  it("la cola de voz se liga a las dos routing keys nuevas", () => {
    expect(SERVER_EVENT_KEYS).toEqual(expect.arrayContaining(["member.timeout.updated", "member.timeout.expired"]));
  });

  it("updated con aislamiento vigente: canPublish false solo en las salas de ese servidor donde esta", async () => {
    const { rooms, membership, handler } = setup();
    expect(await handler.handle(ev("member.timeout.updated", { serverId: SERVER, userId: USER, until: UNTIL }))).toBe(true);
    expect(rooms.permissions).toEqual([{ room: roomName(CHANNEL), identity: USER, canPublish: false }]);
    // Solo se consulta el canal donde esta conectado (no CHANNEL_2 ni el de otro servidor).
    expect(membership.calls).toEqual([{ channelId: CHANNEL, userId: USER }]);
  });

  it("updated con until null (CA3) y expired (CA2): servers dice que no esta aislado -> canPublish true", async () => {
    const { rooms, membership, handler } = setup();
    membership.access = free;
    await handler.handle(ev("member.timeout.updated", { serverId: SERVER, userId: USER, until: null }));
    await handler.handle(ev("member.timeout.expired", { serverId: SERVER, userId: USER }));
    expect(rooms.permissions).toEqual([
      { room: roomName(CHANNEL), identity: USER, canPublish: true },
      { room: roomName(CHANNEL), identity: USER, canPublish: true },
    ]);
  });

  it("evento viejo: el payload dice aislado pero servers dice que no -> se aplica lo de servers", async () => {
    const { rooms, membership, handler } = setup();
    membership.access = free;
    await handler.handle(ev("member.timeout.updated", { serverId: SERVER, userId: USER, until: UNTIL }));
    expect(rooms.permissions).toEqual([{ room: roomName(CHANNEL), identity: USER, canPublish: true }]);
  });

  it("expired viejo de un aislamiento reemplazado: servers sigue diciendo aislado -> no devuelve el microfono", async () => {
    const { rooms, handler } = setup();
    await handler.handle(ev("member.timeout.expired", { serverId: SERVER, userId: USER }));
    expect(rooms.permissions).toEqual([{ room: roomName(CHANNEL), identity: USER, canPublish: false }]);
  });

  it("usuario que no esta en ninguna sala del servidor: no consulta servers ni llama a updateParticipant", async () => {
    const { rooms, membership, handler } = setup();
    await handler.handle(ev("member.timeout.updated", { serverId: SERVER, userId: "88888888-8888-4888-8888-888888888888", until: UNTIL }));
    expect(rooms.permissions).toEqual([]);
    expect(membership.calls).toEqual([]);
  });

  it("sin acceso o sin CONNECT_VOICE (lo expulsaron): no toca permisos", async () => {
    const { rooms, membership, handler } = setup();
    membership.access = { ...timedOut, allowed: false, permissions: [] };
    await handler.handle(ev("member.timeout.updated", { serverId: SERVER, userId: USER, until: UNTIL }));
    membership.access = { ...timedOut, permissions: ["VIEW_CHANNEL"] };
    await handler.handle(ev("member.timeout.updated", { serverId: SERVER, userId: USER, until: UNTIL }));
    membership.byChannel.set(CHANNEL, new NotFoundError("Canal no encontrado"));
    await handler.handle(ev("member.timeout.updated", { serverId: SERVER, userId: USER, until: UNTIL }));
    expect(rooms.permissions).toEqual([]);
    expect(rooms.removed).toEqual([]);
  });

  it("evento sin serverId o userId se ignora", async () => {
    const { rooms, handler } = setup();
    expect(await handler.handle(ev("member.timeout.updated", { userId: USER }))).toBe(false);
    expect(await handler.handle(ev("member.timeout.expired", { serverId: SERVER }))).toBe(false);
    expect(rooms.permissions).toEqual([]);
  });

  it("evento repetido (mismo eventId): se aplica una sola vez", async () => {
    const { rooms, handler } = setup();
    const event = ev("member.timeout.updated", { serverId: SERVER, userId: USER, until: UNTIL });
    expect(await handler.handle(event)).toBe(true);
    expect(await handler.handle(event)).toBe(false);
    expect(rooms.permissions).toHaveLength(1);
  });

  it.each([
    ["servers", (s: ReturnType<typeof setup>) => s.membership.byChannel.set(CHANNEL, new UpstreamUnavailableError("discordia-servers no disponible"))],
    ["LiveKit", (s: ReturnType<typeof setup>) => { s.rooms.failPermission = true; }],
  ])("si falla %s el mensaje se reencola (nack) y el reintento lo aplica", async (_label, breakIt) => {
    const s = setup();
    breakIt(s);
    const consumer = new ServerEventsConsumer(s.handler, "amqp://unused", silent);
    const channel = { ack: jest.fn(), nack: jest.fn() };
    const msg = {
      content: Buffer.from(JSON.stringify({ eventId: "ev-retry", type: "member.timeout.updated", payload: { serverId: SERVER, userId: USER, until: UNTIL } })),
    } as never;

    await consumer.onMessage(channel, msg);
    expect(channel.ack).not.toHaveBeenCalled();
    expect(channel.nack).toHaveBeenCalledWith(msg, false, true);
    expect(s.rooms.permissions).toEqual([]);

    // Se recupera: el mismo eventId se procesa (la marca de idempotencia se libero).
    s.membership.byChannel.delete(CHANNEL);
    s.rooms.failPermission = false;
    await consumer.onMessage(channel, msg);
    expect(channel.ack).toHaveBeenCalledWith(msg);
    expect(s.rooms.permissions).toEqual([{ room: roomName(CHANNEL), identity: USER, canPublish: false }]);
  });
});

describe("webhook participant_joined: hueco del token emitido antes del aislamiento", () => {
  function setup(access: ChannelAccess | Error) {
    const rooms = new FakeRooms();
    rooms.addParticipant(roomName(CHANNEL), { userId: USER }, { serverId: SERVER, channelId: CHANNEL });
    const membership = new ScriptedMembership();
    membership.access = access instanceof Error ? timedOut : access;
    if (access instanceof Error) membership.byChannel.set(CHANNEL, access);
    const bus = new InMemoryEventBus();
    const presence = new InMemoryPresenceStore();
    const processor = new WebhookProcessor(presence, bus, null, new MemberTimeoutEnforcer(rooms, membership, silent), silent);
    return { rooms, membership, bus, presence, processor };
  }
  const webhook = (over: Record<string, unknown>) =>
    WebhookEvent.fromJsonString(
      JSON.stringify({
        id: "wh-1",
        event: "participant_joined",
        createdAt: "1700000000",
        room: { name: roomName(CHANNEL), metadata: JSON.stringify({ serverId: SERVER, channelId: CHANNEL }) },
        participant: { identity: USER, name: "Ana" },
        ...over,
      })
    );
  const joined = (canPublish: boolean, id = "wh-1") =>
    webhook({ id, participant: { identity: USER, name: "Ana", permission: { canPublish, canSubscribe: true } } });

  it("entra con un token viejo (canPublish true) estando aislado -> se le revoca al entrar", async () => {
    const { rooms, processor, bus } = setup(timedOut);
    expect(await processor.handle(joined(true))).toBe(true);
    expect(rooms.permissions).toEqual([{ room: roomName(CHANNEL), identity: USER, canPublish: false }]);
    expect(bus.published.map((e) => e.type)).toEqual(["voice.joined"]);
  });

  it("entra con un token de oyente despues de que vencio o lo levantaron -> se le devuelve", async () => {
    const { rooms, processor } = setup(free);
    await processor.handle(joined(false));
    expect(rooms.permissions).toEqual([{ room: roomName(CHANNEL), identity: USER, canPublish: true }]);
  });

  it("si el permiso ya es el correcto no llama a LiveKit (join normal o aislado con token de oyente)", async () => {
    const a = setup(free);
    await a.processor.handle(joined(true));
    const b = setup(timedOut);
    await b.processor.handle(joined(false, "wh-2"));
    expect(a.rooms.permissions).toEqual([]);
    expect(b.rooms.permissions).toEqual([]);
  });

  it("si servers falla, la presencia se procesa igual y no se rompe el webhook", async () => {
    const { rooms, processor, bus, presence } = setup(new UpstreamUnavailableError("discordia-servers no disponible"));
    expect(await processor.handle(joined(true))).toBe(true);
    expect(bus.published.map((e) => e.type)).toEqual(["voice.joined"]);
    expect(await presence.getCurrent(USER)).toBe(CHANNEL);
    expect(rooms.permissions).toEqual([]);
  });

  it("participant_left no consulta el aislamiento", async () => {
    const { membership, processor } = setup(timedOut);
    await processor.handle(webhook({ id: "wh-left", event: "participant_left" }));
    expect(membership.calls).toEqual([]);
  });
});
