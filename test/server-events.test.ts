import { roomName } from "../src/domain";
import { InMemoryPresenceStore } from "../src/presence-store";
import { parseServerEvent, ServerEventsConsumer, ServerEventsHandler } from "../src/server-events";
import { CHANNEL, CHANNEL_2, FakeRooms, SERVER, USER } from "./fakes";

const OTHER_SERVER = "55555555-5555-4555-8555-555555555555";

function setup() {
  const rooms = new FakeRooms();
  // dos canales del servidor SERVER y uno de otro servidor
  rooms.addParticipant(roomName(CHANNEL), { userId: USER }, { serverId: SERVER, channelId: CHANNEL });
  rooms.addParticipant(roomName(CHANNEL_2), { userId: USER }, { serverId: SERVER, channelId: CHANNEL_2 });
  rooms.addParticipant(roomName("66666666-6666-4666-8666-666666666666"), { userId: USER }, { serverId: OTHER_SERVER, channelId: "66666666-6666-4666-8666-666666666666" });
  const handler = new ServerEventsHandler(rooms, new InMemoryPresenceStore());
  return { rooms, handler };
}
const ev = (type: string, extra: Record<string, unknown> = {}, id = `e-${type}`) => parseServerEvent({ eventId: id, type, payload: extra })!;

describe("parseServerEvent", () => {
  it("lee los datos de payload (formato de servers)", () => {
    expect(parseServerEvent({ eventId: "e", type: "channel.deleted", payload: { serverId: "s", channelId: "c" } })).toEqual({ eventId: "e", type: "channel.deleted", serverId: "s", userId: undefined, channelId: "c" });
  });
  it("acepta tambien los campos en la raiz (compat con messaging)", () => {
    expect(parseServerEvent({ eventId: "e", type: "channel.deleted", channelId: "c" })?.channelId).toBe("c");
  });
  it("devuelve null si falta eventId/type o no es objeto", () => {
    expect(parseServerEvent(null)).toBeNull();
    expect(parseServerEvent({ type: "x" })).toBeNull();
    expect(parseServerEvent({ eventId: "e" })).toBeNull();
  });
});

describe("ServerEventsHandler", () => {
  it("membership.revoked: desconecta al usuario de TODAS las salas de ese servidor y de ninguna otra", async () => {
    const { rooms, handler } = setup();
    expect(await handler.handle(ev("membership.revoked", { serverId: SERVER, userId: USER }))).toBe(true);
    expect(rooms.removed.map((r) => r.room).sort()).toEqual([roomName(CHANNEL), roomName(CHANNEL_2)].sort());
  });

  it("member.banned se trata igual que membership.revoked", async () => {
    const { rooms, handler } = setup();
    await handler.handle(ev("member.banned", { serverId: SERVER, userId: USER }));
    expect(rooms.removed).toHaveLength(2);
  });

  it("channel.deleted: cierra la sala de ese canal", async () => {
    const { rooms, handler } = setup();
    await handler.handle(ev("channel.deleted", { serverId: SERVER, channelId: CHANNEL }));
    expect(rooms.deleted).toEqual([roomName(CHANNEL)]);
  });

  it("server.deleted y server.suspended: cierran todas las salas del servidor", async () => {
    const a = setup();
    await a.handler.handle(ev("server.deleted", { serverId: SERVER }));
    expect(a.rooms.deleted.sort()).toEqual([roomName(CHANNEL), roomName(CHANNEL_2)].sort());

    const b = setup();
    await b.handler.handle(ev("server.suspended", { serverId: SERVER }));
    expect(b.rooms.deleted).toHaveLength(2);
  });

  it("es idempotente: el mismo evento duplicado se aplica una sola vez", async () => {
    const { rooms, handler } = setup();
    const e = ev("server.deleted", { serverId: SERVER }, "dup");
    expect(await handler.handle(e)).toBe(true);
    expect(await handler.handle(e)).toBe(false);
    expect(rooms.deleted).toHaveLength(2);
  });

  it("ignora eventos que no le conciernen o con datos incompletos", async () => {
    const { rooms, handler } = setup();
    expect(await handler.handle(ev("invitation.created", { serverId: SERVER }))).toBe(false);
    expect(await handler.handle(ev("membership.revoked", { serverId: SERVER }))).toBe(false); // falta userId
    expect(await handler.handle(ev("channel.deleted", { channelId: "no-uuid" }))).toBe(false);
    expect(rooms.removed).toHaveLength(0);
    expect(rooms.deleted).toHaveLength(0);
  });

  it("si el SFU falla lanza (para reencolar) y el reintento SI se procesa", async () => {
    const { rooms, handler } = setup();
    rooms.failRemove = true;
    const e = ev("membership.revoked", { serverId: SERVER, userId: USER }, "retry");
    await expect(handler.handle(e)).rejects.toThrow();
    rooms.failRemove = false;
    expect(await handler.handle(e)).toBe(true);
  });
});

describe("ServerEventsConsumer.onMessage", () => {
  const msg = (body: unknown) => ({ content: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)) }) as never;
  const channel = () => ({ ack: jest.fn(), nack: jest.fn() });

  it("ack cuando el handler procesa bien", async () => {
    const handler = { handle: jest.fn().mockResolvedValue(true) } as unknown as ServerEventsHandler;
    const ch = channel();
    await new ServerEventsConsumer(handler).onMessage(ch, msg({ eventId: "e", type: "channel.deleted", payload: { channelId: CHANNEL } }));
    expect(ch.ack).toHaveBeenCalled();
    expect(ch.nack).not.toHaveBeenCalled();
  });

  it("ack (descarta) un mensaje invalido: reintentarlo no lo arreglaria", async () => {
    const handler = { handle: jest.fn() } as unknown as ServerEventsHandler;
    const ch = channel();
    await new ServerEventsConsumer(handler).onMessage(ch, msg("no-json"));
    expect(ch.ack).toHaveBeenCalled();
    expect(handler.handle).not.toHaveBeenCalled();
  });

  it("nack con requeue ante un fallo transitorio", async () => {
    const handler = { handle: jest.fn().mockRejectedValue(new Error("sfu down")) } as unknown as ServerEventsHandler;
    const ch = channel();
    await new ServerEventsConsumer(handler).onMessage(ch, msg({ eventId: "e", type: "server.deleted", payload: { serverId: SERVER } }));
    expect(ch.nack).toHaveBeenCalledWith(expect.anything(), false, true);
  });

  it("ignora un mensaje nulo (cancelacion del consumer)", async () => {
    const ch = channel();
    await new ServerEventsConsumer({ handle: jest.fn() } as unknown as ServerEventsHandler).onMessage(ch, null);
    expect(ch.ack).not.toHaveBeenCalled();
  });
});
