import jwt from "jsonwebtoken";
import request from "supertest";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { roomName } from "../src/domain";
import { ForbiddenError, NotFoundError, UpstreamUnavailableError } from "../src/errors";
import { InMemoryPresenceStore } from "../src/presence-store";
import { createVoiceRouter } from "../src/routes/voice";
import { VoiceService } from "../src/voice-service";
import { CHANNEL, CHANNEL_2, FakeMembership, FakeProfiles, FakeRooms, SERVER, USER } from "./fakes";

const token = (sub = USER) => jwt.sign({ sub, rol: "user", type: "access" }, "test-secret");

function setup() {
  const membership = new FakeMembership();
  const profiles = new FakeProfiles();
  const rooms = new FakeRooms();
  const presence = new InMemoryPresenceStore();
  const service = new VoiceService({ membership, profiles, rooms, presence });
  const app = createApp({ routes: (a) => a.use("/voice", createVoiceRouter(service)) });
  return { membership, profiles, rooms, presence, app };
}
const auth = () => ({ Authorization: `Bearer ${token()}` });
const botAuth = () => ({
  Authorization: `Bearer ${jwt.sign({ sub: USER, rol: "user", type: "access", bot: true }, "test-secret")}`,
});

describe("POST /voice/channels/:id/join (SCRUM-21)", () => {
  it("CA1: miembro con acceso recibe url + token del SFU y la sala queda creada con metadata del server", async () => {
    const { app, rooms } = setup();

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      url: "ws://localhost:7880",
      room: roomName(CHANNEL),
      identity: USER,
      token: `token:${roomName(CHANNEL)}:${USER}`,
      channel: { id: CHANNEL, serverId: SERVER },
    });
    expect(rooms.rooms.get(roomName(CHANNEL))?.metadata).toEqual({ serverId: SERVER, channelId: CHANNEL });
    expect(rooms.issued[0]).toMatchObject({ identity: USER, name: "Ana", avatarUrl: "http://x/a.png" });
  });

  it("401 sin token", async () => {
    const res = await request(setup().app).post(`/voice/channels/${CHANNEL}/join`);
    expect(res.status).toBe(401);
  });

  it("400 con un channelId que no es UUID", async () => {
    const res = await request(setup().app).post("/voice/channels/no-es-uuid/join").set(auth());
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invalid_channel_id");
  });

  it("CA2: sin acceso al canal -> 403 y NO se emite token", async () => {
    const { app, membership, rooms } = setup();
    membership.access = { allowed: false, serverId: null, channelType: null, permissions: null };

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(403);
    expect(rooms.issued).toHaveLength(0);
    expect(rooms.rooms.size).toBe(0);
  });

  it("CA2: con contrato v2 y sin el permiso de conectar -> 403 missing_connect_permission", async () => {
    const { app, membership } = setup();
    membership.access = { allowed: true, serverId: SERVER, channelType: "VOICE", permissions: ["VIEW_CHANNEL"] };

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(403);
    expect(res.body.code).toBe("missing_connect_permission");
  });

  it("un canal de TEXTO no es un canal de voz -> 400", async () => {
    const { app, membership } = setup();
    membership.access = { allowed: true, serverId: SERVER, channelType: "TEXT", permissions: null };

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("not_voice_channel");
  });

  it("con contrato v1 (sin tipo de canal) deja entrar si es miembro", async () => {
    const { app, membership } = setup();
    membership.access = { allowed: true, serverId: null, channelType: null, permissions: null };

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(200);
    expect(res.body.channel.serverId).toBeNull();
  });

  it("con VOICE_REQUIRE_CONTRACT_V2=true y respuesta v1 -> 503", async () => {
    const { app, membership } = setup();
    membership.access = { allowed: true, serverId: null, channelType: null, permissions: null };
    config.membership.requireContractV2 = true;
    try {
      const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());
      expect(res.status).toBe(503);
    } finally {
      config.membership.requireContractV2 = false;
    }
  });

  it("CA3: si ya esta conectado a OTRO canal, lo desconecta del primero antes de dar el token", async () => {
    const { app, rooms, presence } = setup();
    await presence.setCurrent(USER, CHANNEL_2);

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(200);
    expect(rooms.removed).toEqual([{ room: roomName(CHANNEL_2), identity: USER }]);
  });

  it("no desconecta a nadie si no estaba en otro canal, ni si ya estaba en este mismo", async () => {
    const { app, rooms, presence } = setup();
    await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());
    await presence.setCurrent(USER, CHANNEL);
    await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(rooms.removed).toHaveLength(0);
  });

  it("bot (claim bot del JWT): entra a otro canal SIN salir del anterior y el token lo marca como bot", async () => {
    const { app, rooms, presence } = setup();
    //Aunque la presencia tuviera un canal viejo (ej. de antes de marcar la cuenta), no se usa.
    await presence.setCurrent(USER, CHANNEL_2);

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(botAuth());

    expect(res.status).toBe(200);
    expect(rooms.removed).toHaveLength(0);
    expect(rooms.issued[0]).toMatchObject({ identity: USER, bot: true });
  });

  it("bot: sigue sujeto a check-membership y al permiso de conectar", async () => {
    const { app, rooms, membership } = setup();
    membership.access = { allowed: false, serverId: null, channelType: null, permissions: null };

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(botAuth());

    expect(res.status).toBe(403);
    expect(rooms.issued).toHaveLength(0);
  });

  it("usuario comun: el token NO lo marca como bot", async () => {
    const { app, rooms } = setup();
    await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(rooms.issued[0].bot).toBe(false);
  });

  it("CA3: si falla la desconexion del canal anterior, igual permite unirse (el webhook limpia despues)", async () => {
    const { app, rooms, presence } = setup();
    await presence.setCurrent(USER, CHANNEL_2);
    rooms.failRemove = true;

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(200);
  });

  it("si discordia-users no responde, igual entra y aparece como 'Usuario'", async () => {
    const { app, profiles, rooms } = setup();
    profiles.profile = null;

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(200);
    expect(rooms.issued[0]).toMatchObject({ name: "Usuario", avatarUrl: null });
  });

  it("si el SFU no responde al crear la sala -> 503", async () => {
    const { app, rooms } = setup();
    rooms.failEnsure = true;

    const res = await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth());

    expect(res.status).toBe(503);
  });

  it("propaga los errores de membership: canal inexistente -> 404, servers caido -> 503", async () => {
    const { app, membership } = setup();
    membership.access = new NotFoundError("Canal no encontrado");
    expect((await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth())).status).toBe(404);

    membership.access = new UpstreamUnavailableError("servers no disponible");
    expect((await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth())).status).toBe(503);

    membership.access = new ForbiddenError("no");
    expect((await request(app).post(`/voice/channels/${CHANNEL}/join`).set(auth())).status).toBe(403);
  });
});

describe("POST /voice/channels/:id/leave (SCRUM-22)", () => {
  it("CA1: desconecta al participante del SFU y responde 204", async () => {
    const { app, rooms } = setup();
    rooms.addParticipant(roomName(CHANNEL), { userId: USER });

    const res = await request(app).post(`/voice/channels/${CHANNEL}/leave`).set(auth());

    expect(res.status).toBe(204);
    expect(rooms.removed).toEqual([{ room: roomName(CHANNEL), identity: USER }]);
  });

  it("es idempotente: salir de un canal donde no estaba tambien da 204", async () => {
    const res = await request(setup().app).post(`/voice/channels/${CHANNEL}/leave`).set(auth());
    expect(res.status).toBe(204);
  });

  it("503 si el SFU no responde", async () => {
    const { app, rooms } = setup();
    rooms.failRemove = true;
    expect((await request(app).post(`/voice/channels/${CHANNEL}/leave`).set(auth())).status).toBe(503);
  });

  it("401 sin token", async () => {
    expect((await request(setup().app).post(`/voice/channels/${CHANNEL}/leave`)).status).toBe(401);
  });
});

describe("GET /voice/channels/:id/participants (SCRUM-24)", () => {
  it("devuelve los participantes del canal con nombre, avatar y estado de mute", async () => {
    const { app, rooms } = setup();
    rooms.addParticipant(roomName(CHANNEL), { userId: "u-a", name: "Ana", muted: false });
    rooms.addParticipant(roomName(CHANNEL), { userId: "u-b", name: "Beto", muted: true });

    const res = await request(app).get(`/voice/channels/${CHANNEL}/participants`).set(auth());

    expect(res.status).toBe(200);
    expect(res.body.channelId).toBe(CHANNEL);
    expect(res.body.participants.map((p: { userId: string; muted: boolean }) => [p.userId, p.muted])).toEqual([
      ["u-a", false],
      ["u-b", true],
    ]);
  });

  it("ver participantes NO exige el permiso de conectar: alcanza con tener acceso al canal", async () => {
    const { app, membership, rooms } = setup();
    membership.access = { allowed: true, serverId: SERVER, channelType: "VOICE", permissions: ["VIEW_CHANNEL"] };
    rooms.addParticipant(roomName(CHANNEL), { userId: "u-a" });

    const res = await request(app).get(`/voice/channels/${CHANNEL}/participants`).set(auth());

    expect(res.status).toBe(200);
    expect(res.body.participants).toHaveLength(1);
  });

  it("canal vacio -> lista vacia", async () => {
    const res = await request(setup().app).get(`/voice/channels/${CHANNEL}/participants`).set(auth());
    expect(res.body.participants).toEqual([]);
  });

  it("sin acceso al canal no revela quien esta conectado (403)", async () => {
    const { app, membership } = setup();
    membership.access = { allowed: false, serverId: null, channelType: null, permissions: null };
    expect((await request(app).get(`/voice/channels/${CHANNEL}/participants`).set(auth())).status).toBe(403);
  });
});
