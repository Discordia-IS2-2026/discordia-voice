import { spawn, ChildProcess } from "node:child_process";
import { Call } from "../src/call-domain";
import { CallStore, InMemoryCallStore, RedisCallStore } from "../src/call-store";

const mk = (id: string, caller = "a", callee = "b"): Call => ({
  id, conversationId: "c", callerId: caller, calleeId: callee, status: "ringing",
  createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30000).toISOString(),
  answeredAt: null, endedAt: null, endReason: null, endedBy: null, callerName: "Ana", callerAvatarUrl: null,
});
const now = () => new Date().toISOString();

//Mismas reglas contra las dos implementaciones: la de memoria y los scripts Lua reales.
function contract(name: string, factory: () => Promise<CallStore>) {
  describe(name, () => {
    let s: CallStore;
    beforeEach(async () => (s = await factory()));

    it("crea la llamada y marca a ambos como ocupados", async () => {
      expect(await s.create(mk("1"), 90)).toBe("created");
      expect((await s.currentFor("a"))?.id).toBe("1");
      expect((await s.currentFor("b"))?.id).toBe("1");
      expect((await s.get("1"))?.status).toBe("ringing");
    });

    it("rechaza si quien llama o el destinatario ya estan en otra llamada", async () => {
      await s.create(mk("1", "a", "b"), 90);
      expect(await s.create(mk("2", "a", "c"), 90)).toBe("caller_busy");
      expect(await s.create(mk("3", "d", "b"), 90)).toBe("callee_busy");
      expect(await s.get("2")).toBeNull();
    });

    it("markActive solo funciona una vez y solo desde ringing", async () => {
      await s.create(mk("1"), 90);
      expect(await s.markActive("1", now(), 3600)).toBe(true);
      expect(await s.markActive("1", now(), 3600)).toBe(false);
      expect((await s.get("1"))?.status).toBe("active");
      expect(await s.markActive("nope", now(), 3600)).toBe(false);
    });

    it("end termina una sola vez, libera a ambos y devuelve el estado previo", async () => {
      await s.create(mk("1"), 90);
      expect(await s.end("1", "rejected", "b", now(), 600)).toBe("ringing");
      expect(await s.end("1", "hangup", "a", now(), 600)).toBeNull();
      const call = await s.get("1");
      expect(call).toMatchObject({ status: "ended", endReason: "rejected", endedBy: "b" });
      expect(await s.currentFor("a")).toBeNull();
      expect(await s.create(mk("2", "a", "b"), 90)).toBe("created");
    });

    it("end con onlyIf no pisa una llamada que ya cambio de estado", async () => {
      await s.create(mk("1"), 90);
      await s.markActive("1", now(), 3600);
      expect(await s.end("1", "missed", null, now(), 600, "ringing")).toBeNull();
      expect((await s.get("1"))?.status).toBe("active");
      expect(await s.end("1", "hangup", "a", now(), 600, "active")).toBe("active");
    });

    it("terminar una llamada vieja no libera a un usuario que ya esta en otra", async () => {
      await s.create(mk("1", "a", "b"), 90);
      await s.end("1", "hangup", "a", now(), 600);
      await s.create(mk("2", "a", "c"), 90);
      expect(await s.end("1", "hangup", "a", now(), 600)).toBeNull();
      expect((await s.currentFor("a"))?.id).toBe("2");
    });

    it("dueRinging devuelve solo las vencidas que siguen sonando", async () => {
      const old = { ...mk("1", "a", "b"), expiresAt: new Date(Date.now() - 1000).toISOString() };
      await s.create(old, 90);
      await s.create(mk("2", "c", "d"), 90);
      await s.create({ ...mk("3", "e", "f"), expiresAt: new Date(Date.now() - 1000).toISOString() }, 90);
      await s.markActive("3", now(), 3600);
      expect(await s.dueRinging(Date.now(), 10)).toEqual(["1"]);
    });
  });
}

contract("InMemoryCallStore", async () => new InMemoryCallStore());

describe("RedisCallStore (Redis real)", () => {
  let proc: ChildProcess;
  const port = 16400 + Math.floor(Math.random() * 500);
  const stores: RedisCallStore[] = [];
  let redisReady = false;

  beforeAll(async () => {
    proc = spawn("redis-server", ["--port", String(port), "--save", "", "--appendonly", "no"], { stdio: "ignore" });
    for (let i = 0; i < 50 && !redisReady; i++) {
      const probe = new RedisCallStore(`redis://localhost:${port}`);
      try {
        await probe.ping();
        redisReady = true;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
      await probe.close().catch(() => undefined);
    }
    if (!redisReady) throw new Error("redis-server no arranco");
  });
  afterAll(async () => {
    await Promise.all(stores.map((x) => x.close()));
    proc.kill();
  });

  contract("scripts Lua", async () => {
    const store = new RedisCallStore(`redis://localhost:${port}`);
    stores.push(store);
    await (store as unknown as { ready(): Promise<{ flushAll(): Promise<unknown> }> }).ready().then((c) => c.flushAll());
    return store;
  });

  it("dos instancias intentando aceptar y vencer a la vez: gana una sola", async () => {
    const a = new RedisCallStore(`redis://localhost:${port}`);
    const b = new RedisCallStore(`redis://localhost:${port}`);
    stores.push(a, b);
    expect(await a.create(mk("race", "race-a", "race-b"), 90)).toBe("created");
    const [accepted, expired] = await Promise.all([a.markActive("race", now(), 3600), b.end("race", "missed", null, now(), 600, "ringing")]);
    expect(accepted !== (expired !== null)).toBe(true);
  });
});
