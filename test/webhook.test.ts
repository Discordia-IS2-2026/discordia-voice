import { createHash } from "crypto";
import request from "supertest";
import { AccessToken, WebhookEvent } from "livekit-server-sdk";
import { createApp } from "../src/app";
import { roomName } from "../src/domain";
import { InMemoryEventBus } from "../src/events";
import { InMemoryPresenceStore } from "../src/presence-store";
import { createWebhookRouter, WebhookProcessor } from "../src/webhook";
import { CHANNEL, CHANNEL_2, SERVER, USER } from "./fakes";

const KEY = "devkey";
const SECRET = "devsecret-devsecret-devsecret-0123456789";

// Firma el webhook igual que lo hace LiveKit: JWT con el SHA-256 (base64) del body.
async function signedHeader(body: string) {
  const token = new AccessToken(KEY, SECRET);
  token.sha256 = createHash("sha256").update(body).digest("base64");
  return token.toJwt();
}

const payload = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    id: "evt-1",
    event: "participant_joined",
    createdAt: "1700000000",
    room: { name: roomName(CHANNEL), metadata: JSON.stringify({ serverId: SERVER, channelId: CHANNEL }) },
    participant: { identity: USER, name: "Ana", metadata: JSON.stringify({ avatarUrl: "http://x/a.png" }) },
    ...over,
  });

function setup() {
  const presence = new InMemoryPresenceStore();
  const bus = new InMemoryEventBus();
  const processor = new WebhookProcessor(presence, bus);
  const app = createApp({ routes: (a) => a.use("/voice/webhooks", createWebhookRouter(processor)) });
  const post = async (body: string, auth?: string) =>
    request(app)
      .post("/voice/webhooks/livekit")
      .set("Content-Type", "application/webhook+json")
      .set("Authorization", auth ?? (await signedHeader(body)))
      .send(body);
  return { presence, bus, post };
}

describe("POST /voice/webhooks/livekit", () => {
  it("participant_joined: guarda el canal actual y publica voice.joined con nombre, avatar y serverId", async () => {
    const { presence, bus, post } = setup();

    const res = await post(payload());

    expect(res.status).toBe(200);
    expect(await presence.getCurrent(USER)).toBe(CHANNEL);
    expect(bus.published).toEqual([
      {
        eventId: "evt-1",
        type: "voice.joined",
        occurredAt: new Date(1_700_000_000_000).toISOString(),
        payload: { serverId: SERVER, channelId: CHANNEL, userId: USER, name: "Ana", avatarUrl: "http://x/a.png" },
      },
    ]);
  });

  it("participant_left: limpia el canal actual y publica voice.left", async () => {
    const { presence, bus, post } = setup();
    await presence.setCurrent(USER, CHANNEL);

    const res = await post(payload({ id: "evt-2", event: "participant_left" }));

    expect(res.status).toBe(200);
    expect(await presence.getCurrent(USER)).toBeNull();
    expect(bus.published[0].type).toBe("voice.left");
  });

  it("bot (metadata bot: true): publica voice.joined/left pero no le guarda ni le borra un canal actual", async () => {
    const { presence, bus, post } = setup();
    const bot = { identity: USER, name: "MusicBot", metadata: JSON.stringify({ avatarUrl: null, bot: true }) };
    await presence.setCurrent(USER, CHANNEL_2);

    await post(payload({ id: "evt-b1", participant: bot }));
    expect(await presence.getCurrent(USER)).toBe(CHANNEL_2);

    await post(payload({ id: "evt-b2", event: "participant_left", room: { name: roomName(CHANNEL_2), metadata: "{}" }, participant: bot }));
    expect(await presence.getCurrent(USER)).toBe(CHANNEL_2);

    expect(bus.published.map((e) => e.type)).toEqual(["voice.joined", "voice.left"]);
    expect(bus.published[0].payload).toMatchObject({ userId: USER, name: "MusicBot", channelId: CHANNEL });
  });

  it("el 'left' tardio del canal viejo NO borra el canal nuevo (cambio de canal, CA3)", async () => {
    const { presence, bus, post } = setup();
    await presence.setCurrent(USER, CHANNEL_2); // ya entro al nuevo

    await post(payload({ id: "evt-3", event: "participant_left" })); // llega el left del viejo (CHANNEL)

    expect(await presence.getCurrent(USER)).toBe(CHANNEL_2);
    expect(bus.published[0].type).toBe("voice.left"); // igual se informa que salio del viejo
  });

  it("track_published de pantalla publica voice.stream_started sin tocar el canal actual", async () => {
    const { presence, bus, post } = setup();
    await presence.setCurrent(USER, CHANNEL);

    const res = await post(payload({ id: "evt-s1", event: "track_published", track: { sid: "TR_1", type: "VIDEO", source: "SCREEN_SHARE" } }));

    expect(res.status).toBe(200);
    expect(await presence.getCurrent(USER)).toBe(CHANNEL);
    expect(bus.published).toEqual([
      expect.objectContaining({
        eventId: "evt-s1",
        type: "voice.stream_started",
        payload: { serverId: SERVER, channelId: CHANNEL, userId: USER, name: "Ana", avatarUrl: "http://x/a.png" },
      }),
    ]);
  });

  it("track_unpublished de pantalla publica voice.stream_stopped (CA2)", async () => {
    const { presence, bus, post } = setup();
    await presence.setCurrent(USER, CHANNEL);

    await post(payload({ id: "evt-s2", event: "track_unpublished", track: { sid: "TR_1", type: "VIDEO", source: "SCREEN_SHARE" } }));

    expect(await presence.getCurrent(USER)).toBe(CHANNEL);
    expect(bus.published[0].type).toBe("voice.stream_stopped");
  });

  it("las pistas que no son de pantalla (microfono, audio de la pantalla) se ignoran", async () => {
    const { bus, post } = setup();
    await post(payload({ id: "evt-s3", event: "track_published", track: { sid: "TR_2", type: "AUDIO", source: "MICROPHONE" } }));
    await post(payload({ id: "evt-s4", event: "track_published", track: { sid: "TR_3", type: "AUDIO", source: "SCREEN_SHARE_AUDIO" } }));
    expect(bus.published).toHaveLength(0);
  });

  it("idempotencia: el mismo webhook entregado dos veces publica UN solo evento", async () => {
    const { bus, post } = setup();
    const body = payload();

    await post(body);
    const second = await post(body);

    expect(second.status).toBe(200);
    expect(bus.published).toHaveLength(1);
  });

  it("si el broker falla responde 500 y el reintento del mismo webhook SI se procesa", async () => {
    const { bus, post } = setup();
    bus.failNextPublish = true;
    const body = payload();

    const first = await post(body);
    const retry = await post(body);

    expect(first.status).toBe(500);
    expect(retry.status).toBe(200);
    expect(bus.published).toHaveLength(1);
  });

  it("firma invalida -> 401 y no procesa nada", async () => {
    const { bus, post } = setup();
    const res = await post(payload(), "Bearer.token.invalido");
    expect(res.status).toBe(401);
    expect(bus.published).toHaveLength(0);
  });

  it("body alterado despues de firmar -> 401 (la firma incluye el hash del body)", async () => {
    const { bus, post } = setup();
    const original = payload();
    const header = await signedHeader(original);

    const res = await post(payload({ id: "evt-hack" }), header);

    expect(res.status).toBe(401);
    expect(bus.published).toHaveLength(0);
  });

  it("sin header de autorizacion -> 401", async () => {
    const { post } = setup();
    const res = await request(createApp({ routes: (a) => a.use("/voice/webhooks", createWebhookRouter(new WebhookProcessor(new InMemoryPresenceStore(), new InMemoryEventBus()))) }))
      .post("/voice/webhooks/livekit")
      .send(payload());
    expect(res.status).toBe(401);
    void post;
  });

  it("ignora salas que no son de voz y eventos irrelevantes (room_started, track_published sin pista)", async () => {
    const { bus, post } = setup();
    await post(payload({ id: "e-a", room: { name: "otra-sala" } }));
    await post(payload({ id: "e-b", event: "room_started" }));
    await post(payload({ id: "e-c", event: "track_published" }));
    expect(bus.published).toHaveLength(0);
  });

  it("sin metadata de sala el serverId queda en null", async () => {
    const { bus, post } = setup();
    await post(payload({ id: "e-d", room: { name: roomName(CHANNEL) } }));
    expect(bus.published[0].payload.serverId).toBeNull();
  });
});

describe("WebhookProcessor.handle", () => {
  it("devuelve false para un participante sin identidad", async () => {
    const processor = new WebhookProcessor(new InMemoryPresenceStore(), new InMemoryEventBus());
    const ev = WebhookEvent.fromJsonString(payload({ participant: { identity: "" } }));
    expect(await processor.handle(ev)).toBe(false);
  });
});

describe("salas de llamadas (dm:<id>)", () => {
  const callId = "88888888-8888-4888-8888-888888888888";
  const dm = (event: string, over: Record<string, unknown> = {}) =>
    ({ id: `d-${event}`, event, createdAt: "1700000000", room: { name: `dm:${callId}` }, participant: { identity: USER, name: "Ana" }, ...over }) as unknown as WebhookEvent;

  it("participant_left avisa al servicio de llamadas y NO genera eventos de presencia", async () => {
    const bus = new InMemoryEventBus();
    const calls = { onParticipantLeft: jest.fn(), onRoomFinished: jest.fn() };
    const processor = new WebhookProcessor(new InMemoryPresenceStore(), bus, calls);
    expect(await processor.handle(dm("participant_left"))).toBe(true);
    expect(calls.onParticipantLeft).toHaveBeenCalledWith(callId, USER);
    expect(bus.published).toHaveLength(0);
  });

  it("room_finished avisa a llamadas; participant_joined se ignora", async () => {
    const calls = { onParticipantLeft: jest.fn(), onRoomFinished: jest.fn() };
    const processor = new WebhookProcessor(new InMemoryPresenceStore(), new InMemoryEventBus(), calls);
    await processor.handle(dm("room_finished", { participant: undefined }));
    expect(calls.onRoomFinished).toHaveBeenCalledWith(callId);
    expect(await processor.handle(dm("participant_joined"))).toBe(false);
  });

  it("sin servicio de llamadas la sala se ignora sin romper", async () => {
    const processor = new WebhookProcessor(new InMemoryPresenceStore(), new InMemoryEventBus());
    expect(await processor.handle(dm("participant_left"))).toBe(false);
  });
});
