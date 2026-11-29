import { TrackSource } from "livekit-server-sdk";
import { CallService } from "../src/call-service";
import { InMemoryCallStore } from "../src/call-store";
import { ForbiddenError, UpstreamUnavailableError } from "../src/errors";
import { InMemoryEventBus } from "../src/events";
import { rootLogger } from "../src/logger";
import { callRoomName } from "../src/domain";
import { CONVERSATION, FakeDirect, FakeProfiles, FakeRooms, PEER, USER } from "./fakes";

function setup() {
  const store = new InMemoryCallStore();
  const direct = new FakeDirect();
  const rooms = new FakeRooms();
  const bus = new InMemoryEventBus();
  let t = Date.parse("2026-11-06T12:00:00Z");
  const service = new CallService({ store, direct, profiles: new FakeProfiles(), rooms, bus, now: () => t });
  const actor = (userId: string) => ({ userId, accessToken: `jwt-${userId}`, log: rootLogger });
  return { store, direct, rooms, bus, service, actor, advance: (ms: number) => (t += ms) };
}

describe("CallService", () => {
  it("CA1: iniciar crea la sala, da token con audio, camara y pantalla y avisa SOLO al destinatario", async () => {
    const { service, actor, bus, rooms } = setup();
    const { call, access } = await service.start(actor(USER), CONVERSATION);

    expect(call).toMatchObject({ status: "ringing", callerId: USER, calleeId: PEER, caller: { name: "Ana" } });
    expect(access.room).toBe(callRoomName(call.id));
    expect(rooms.rooms.get(access.room)?.metadata).toEqual({ kind: "call", callId: call.id });
    // El token de una llamada permite microfono, camara y pantalla (con su audio).
    expect(rooms.issued[0].sources).toEqual([TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO]);
    expect(bus.publishedCalls).toHaveLength(1);
    expect(bus.publishedCalls[0]).toMatchObject({ type: "call.incoming", to: [PEER], payload: { callId: call.id, caller: { name: "Ana" } } });
  });

  it("no inicia si la conversacion no es del usuario o hay bloqueo (fail-closed)", async () => {
    const { service, actor, direct, bus } = setup();
    direct.error = new ForbiddenError("No podés llamar a este usuario", "call_blocked");
    await expect(service.start(actor(USER), CONVERSATION)).rejects.toMatchObject({ status: 403 });
    expect(bus.publishedCalls).toHaveLength(0);
  });

  it("ocupado: ni quien llama ni el destinatario pueden estar en otra llamada (409)", async () => {
    const { service, actor } = setup();
    await service.start(actor(USER), CONVERSATION);
    await expect(service.start(actor(USER), CONVERSATION)).rejects.toMatchObject({ status: 409, code: "caller_busy" });
    await expect(service.start(actor(PEER), CONVERSATION)).rejects.toMatchObject({ status: 409 });
  });

  it("si el SFU falla al iniciar: 503, no deja la llamada colgada ni avisa", async () => {
    const { service, actor, rooms, store, bus } = setup();
    rooms.failEnsure = true;
    await expect(service.start(actor(USER), CONVERSATION)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    expect(await store.currentFor(USER)).toBeNull();
    expect(bus.publishedCalls.filter((e) => e.type === "call.incoming")).toHaveLength(0);
  });

  it("si el broker falla al avisar: 503 y la llamada se cierra con error", async () => {
    const { service, actor, bus, store } = setup();
    bus.failNextPublish = true;
    await expect(service.start(actor(USER), CONVERSATION)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    expect(await store.currentFor(USER)).toBeNull();
  });

  it("CA2: aceptar activa la llamada, avisa a ambos y da token al destinatario", async () => {
    const { service, actor, bus } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    const res = await service.accept(actor(PEER), call.id);

    expect(res.call.status).toBe("active");
    expect(res.access).toMatchObject({ identity: PEER, room: callRoomName(call.id) });
    const accepted = bus.publishedCalls.find((e) => e.type === "call.accepted")!;
    expect(accepted.to.sort()).toEqual([PEER, USER].sort());
  });

  it("aceptar es idempotente y solo lo puede hacer el destinatario", async () => {
    const { service, actor, bus } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    await expect(service.accept(actor(USER), call.id)).rejects.toBeInstanceOf(ForbiddenError);
    await service.accept(actor(PEER), call.id);
    await service.accept(actor(PEER), call.id);
    expect(bus.publishedCalls.filter((e) => e.type === "call.accepted")).toHaveLength(1);
  });

  it("no se puede aceptar una llamada vencida o terminada (409)", async () => {
    const { service, actor, advance } = setup();
    const a = await service.start(actor(USER), CONVERSATION);
    advance(31_000);
    await expect(service.accept(actor(PEER), a.call.id)).rejects.toMatchObject({ status: 409, code: "call_ended" });
    expect((await service.current(USER))).toBeNull();
  });

  it("CA3: rechazar termina la llamada y le avisa a quien llamaba con el motivo", async () => {
    const { service, actor, bus, rooms } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    await service.reject(actor(PEER), call.id);

    const ended = bus.publishedCalls.find((e) => e.type === "call.ended")!;
    expect(ended).toMatchObject({ to: expect.arrayContaining([USER, PEER]), payload: { reason: "rejected", endedBy: PEER } });
    expect(rooms.deleted).toContain(callRoomName(call.id));
    expect(await service.current(USER)).toBeNull();
    await service.reject(actor(PEER), call.id); // idempotente
    expect(bus.publishedCalls.filter((e) => e.type === "call.ended")).toHaveLength(1);
  });

  it("CA3: si nadie atiende, el barrido la da por perdida (missed) y avisa a ambos", async () => {
    const { service, actor, bus, advance } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    expect(await service.sweepExpired()).toBe(0);
    advance(31_000);
    expect(await service.sweepExpired()).toBe(1);
    expect(await service.sweepExpired()).toBe(0);
    expect(bus.publishedCalls.find((e) => e.type === "call.ended")).toMatchObject({ payload: { callId: call.id, reason: "missed" } });
  });

  it("el barrido no pisa una llamada que se acepto justo antes", async () => {
    const { service, actor, advance, store } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    await service.accept(actor(PEER), call.id);
    advance(31_000);
    expect(await service.sweepExpired()).toBe(0);
    expect((await store.get(call.id))?.status).toBe("active");
  });

  it("quien llama puede cancelar mientras suena (cancelled)", async () => {
    const { service, actor, bus } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    await service.end(actor(USER), call.id);
    expect(bus.publishedCalls.find((e) => e.type === "call.ended")).toMatchObject({ payload: { reason: "cancelled", endedBy: USER } });
  });

  it("CA4: cualquiera de los dos corta una llamada activa y termina para ambos", async () => {
    for (const hanger of [USER, PEER]) {
      const { service, actor, bus, rooms } = setup();
      const { call } = await service.start(actor(USER), CONVERSATION);
      await service.accept(actor(PEER), call.id);
      await service.end(actor(hanger), call.id);
      const ended = bus.publishedCalls.filter((e) => e.type === "call.ended");
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ to: expect.arrayContaining([USER, PEER]), payload: { reason: "hangup", endedBy: hanger } });
      expect(rooms.deleted).toContain(callRoomName(call.id));
      await service.end(actor(hanger), call.id); // idempotente
      expect(bus.publishedCalls.filter((e) => e.type === "call.ended")).toHaveLength(1);
    }
  });

  it("un tercero no puede cortar ni pedir acceso", async () => {
    const { service, actor } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    await expect(service.end(actor("77777777-7777-4777-8777-777777777777"), call.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(service.access(actor("77777777-7777-4777-8777-777777777777"), call.id)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("webhook: si alguien se desconecta de una llamada activa, termina para ambos (disconnected)", async () => {
    const { service, actor, bus } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    await service.accept(actor(PEER), call.id);
    await service.onParticipantLeft(call.id, PEER);
    expect(bus.publishedCalls.find((e) => e.type === "call.ended")).toMatchObject({ payload: { reason: "disconnected", endedBy: PEER } });
    await service.onParticipantLeft(call.id, USER); // ya terminada: no hace nada
    expect(bus.publishedCalls.filter((e) => e.type === "call.ended")).toHaveLength(1);
  });

  it("webhook: mientras suena, solo cuenta que se vaya quien llamo", async () => {
    const { service, actor, store } = setup();
    const { call } = await service.start(actor(USER), CONVERSATION);
    await service.onParticipantLeft(call.id, PEER);
    expect((await store.get(call.id))?.status).toBe("ringing");
    await service.onParticipantLeft(call.id, USER);
    expect((await store.get(call.id))?.endReason).toBe("cancelled");
  });

  it("current permite recuperar la llamada en curso", async () => {
    const { service, actor } = setup();
    expect(await service.current(USER)).toBeNull();
    const { call } = await service.start(actor(USER), CONVERSATION);
    expect((await service.current(PEER))?.id).toBe(call.id);
  });
});
