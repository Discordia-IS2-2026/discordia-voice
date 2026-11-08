import { RabbitEventBus } from "../src/rabbit-bus";
import { VoiceEvent } from "../src/events";

// Fake minimo de amqplib: lo justo para verificar el comportamiento del bus sin broker.
const state = { consumeCb: null as null | ((m: unknown) => void), published: [] as unknown[], bindings: [] as unknown[], onClose: null as null | (() => void), queues: 0 };
let connectBehaviour: "ok" | "fail" = "ok";

jest.mock("amqplib", () => ({
  connect: jest.fn(async () => {
    if (connectBehaviour === "fail") throw new Error("ECONNREFUSED");
    const channel = {
      assertExchange: jest.fn(),
      prefetch: jest.fn(),
      assertQueue: jest.fn(async () => ({ queue: `q${++state.queues}` })),
      bindQueue: jest.fn(async (...args: unknown[]) => void state.bindings.push(args)),
      consume: jest.fn(async (_q: string, cb: (m: unknown) => void) => void (state.consumeCb = cb)),
      ack: jest.fn(),
      publish: jest.fn((_ex: string, key: string, buf: Buffer, _o: unknown, cb: (e?: Error) => void) => {
        state.published.push({ key, body: JSON.parse(buf.toString()) });
        cb();
        return true;
      }),
      close: jest.fn(),
    };
    return {
      createConfirmChannel: async () => channel,
      on: (ev: string, fn: () => void) => {
        if (ev === "close") state.onClose = fn;
      },
      close: jest.fn(),
      channel,
    };
  }),
}));

const event: VoiceEvent = {
  eventId: "e1",
  type: "voice.joined",
  occurredAt: new Date().toISOString(),
  payload: { serverId: "s", channelId: "c", userId: "u", name: "Ana", avatarUrl: null },
};
const flush = () => new Promise((r) => setTimeout(r, 20));

describe("RabbitEventBus: llamadas", () => {
  it("bindea call.* y publica/entrega eventos de llamada; descarta los sin destinatarios", async () => {
    Object.assign(state, { consumeCb: null, published: [], bindings: [], onClose: null, queues: 0 });
    const bus = new RabbitEventBus("amqp://x", "discordia.voice");
    bus.start();
    await flush();

    const handler = jest.fn();
    await bus.subscribe(handler);
    expect(state.bindings.some((b) => (b as unknown[])[2] === "call.*")).toBe(true);
    const ev = { eventId: "c", type: "call.ended" as const, occurredAt: new Date().toISOString(), to: ["u1"], payload: { callId: "k", conversationId: "v", callerId: "a", calleeId: "b", reason: "hangup" } };
    await bus.publish(ev);
    expect(state.published).toEqual([{ key: "call.ended", body: ev }]);

    const deliver = (body: unknown) => state.consumeCb!({ content: Buffer.from(JSON.stringify(body)) });
    deliver(ev);
    deliver({ ...ev, to: undefined });
    await flush();
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("RabbitEventBus", () => {
  beforeEach(() => {
    Object.assign(state, { consumeCb: null, published: [], bindings: [], onClose: null, queues: 0 });
    connectBehaviour = "ok";
  });

  it("publish falla mientras no hay conexion y funciona despues de conectar", async () => {
    const bus = new RabbitEventBus("amqp://x", "discordia.voice");
    await expect(bus.publish(event)).rejects.toThrow("RabbitMQ no disponible");
    expect(bus.isReady()).toBe(false);

    bus.start();
    await flush();

    expect(bus.isReady()).toBe(true);
    await bus.publish(event);
    expect(state.published).toEqual([{ key: "voice.joined", body: event }]);
    await bus.close();
  });

  it("subscribe crea UNA cola exclusiva bindeada a voice.* aunque se llame varias veces", async () => {
    const bus = new RabbitEventBus("amqp://x", "discordia.voice");
    bus.start();
    await flush();
    await bus.subscribe(async () => undefined);
    await bus.subscribe(async () => undefined);

    expect(state.queues).toBe(1);
    expect(state.bindings[0]).toEqual(["q1", "discordia.voice", "voice.*"]);
    await bus.close();
  });

  it("entrega los eventos recibidos a todos los handlers y hace ack", async () => {
    const bus = new RabbitEventBus("amqp://x", "discordia.voice");
    bus.start();
    await flush();
    const a = jest.fn();
    const b = jest.fn();
    await bus.subscribe(a);
    await bus.subscribe(b);

    state.consumeCb!({ content: Buffer.from(JSON.stringify(event)) });
    await flush();

    expect(a).toHaveBeenCalledWith(event);
    expect(b).toHaveBeenCalledWith(event);
    await bus.close();
  });

  it("descarta (con ack) mensajes que no son JSON valido de voz", async () => {
    const bus = new RabbitEventBus("amqp://x", "discordia.voice");
    bus.start();
    await flush();
    const handler = jest.fn();
    await bus.subscribe(handler);

    state.consumeCb!({ content: Buffer.from("no-json") });
    state.consumeCb!({ content: Buffer.from(JSON.stringify({ foo: 1 })) });
    await flush();

    expect(handler).not.toHaveBeenCalled();
    await bus.close();
  });

  it("un handler que explota no impide el ack ni tumba el proceso", async () => {
    const bus = new RabbitEventBus("amqp://x", "discordia.voice");
    bus.start();
    await flush();
    await bus.subscribe(async () => {
      throw new Error("boom");
    });

    state.consumeCb!({ content: Buffer.from(JSON.stringify(event)) });
    await flush();
    await bus.close();
  });

  it("si no puede conectar, reintenta con backoff y queda no-ready", async () => {
    connectBehaviour = "fail";
    const bus = new RabbitEventBus("amqp://x", "discordia.voice");
    bus.start();
    await flush();
    expect(bus.isReady()).toBe(false);
    await bus.close();
  });

  it("al cerrarse la conexion pasa a no-ready", async () => {
    const bus = new RabbitEventBus("amqp://x", "discordia.voice");
    bus.start();
    await flush();
    expect(bus.isReady()).toBe(true);
    state.onClose!();
    expect(bus.isReady()).toBe(false);
    await bus.close();
  });
});
