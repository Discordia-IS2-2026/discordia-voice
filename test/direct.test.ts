import { HttpDirectAccessClient } from "../src/clients/direct";
import { USER, PEER, CONVERSATION } from "./fakes";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const noWait = async () => undefined;
const make = (fetchImpl: jest.Mock, maxAttempts = 2) =>
  new HttpDirectAccessClient({ baseUrl: "http://gw", timeoutMs: 500, maxAttempts, fetchImpl: fetchImpl as unknown as typeof fetch, sleepFn: noWait });

const route = (conv: () => Response, block: () => Response) =>
  jest.fn().mockImplementation(async (url: string) => (url.includes("/direct-conversations/") ? conv() : block()));

describe("HttpDirectAccessClient", () => {
  it("devuelve al otro participante y usa el JWT del usuario", async () => {
    const f = route(() => json(200, { participantIds: [USER, PEER] }), () => json(200, { blocked: false, canSend: true }));
    expect(await make(f).resolvePeer("jwt", CONVERSATION, USER, "t1")).toEqual({ peerId: PEER });
    expect(f.mock.calls[0][1].headers.Authorization).toBe("Bearer jwt");
    expect(f.mock.calls[1][0]).toBe(`http://gw/direct-messages/blocks/${PEER}`);
  });

  it("403 si el usuario no es parte de la conversacion (y no consulta bloqueos)", async () => {
    const f = route(() => json(200, { participantIds: [PEER, "99999999-9999-4999-8999-999999999999"] }), () => json(200, {}));
    await expect(make(f).resolvePeer("jwt", CONVERSATION, USER)).rejects.toMatchObject({ status: 403 });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("403 call_blocked si hay bloqueo en cualquier sentido", async () => {
    for (const body of [{ blocked: true }, { canSend: false }]) {
      const f = route(() => json(200, { participantIds: [USER, PEER] }), () => json(200, body));
      await expect(make(f).resolvePeer("jwt", CONVERSATION, USER)).rejects.toMatchObject({ status: 403, code: "call_blocked" });
    }
  });

  it("404 en bloqueos = sin bloqueo; 404 en la conversacion = no existe", async () => {
    const ok = route(() => json(200, { participantIds: [USER, PEER] }), () => json(404, {}));
    expect(await make(ok).resolvePeer("jwt", CONVERSATION, USER)).toEqual({ peerId: PEER });
    const missing = route(() => json(404, {}), () => json(200, {}));
    await expect(make(missing).resolvePeer("jwt", CONVERSATION, USER)).rejects.toMatchObject({ status: 404 });
  });

  it("falla cerrado: si messaging no responde, 503 (no se permite la llamada)", async () => {
    const f = jest.fn().mockResolvedValue(json(503, {}));
    await expect(make(f).resolvePeer("jwt", CONVERSATION, USER)).rejects.toMatchObject({ status: 503 });
    expect(f).toHaveBeenCalledTimes(2);
    const net = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(make(net).resolvePeer("jwt", CONVERSATION, USER)).rejects.toMatchObject({ status: 503 });
  });

  it("respuesta con forma inesperada -> 503", async () => {
    const f = route(() => json(200, { participantIds: [USER] }), () => json(200, {}));
    await expect(make(f).resolvePeer("jwt", CONVERSATION, USER)).rejects.toMatchObject({ status: 503 });
  });
});
