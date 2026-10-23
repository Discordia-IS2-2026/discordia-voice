import { HttpMembershipClient } from "../src/clients/membership";
import { BadRequestError, NotFoundError, UpstreamUnavailableError } from "../src/errors";

const CH = "11111111-1111-4111-8111-111111111111";
const US = "22222222-2222-4222-8222-222222222222";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const noWait = async () => undefined;

function client(fetchImpl: typeof fetch, maxAttempts = 3) {
  return new HttpMembershipClient({ baseUrl: "http://servers:4020", timeoutMs: 500, maxAttempts, fetchImpl, sleepFn: noWait });
}

describe("HttpMembershipClient", () => {
  it("llama al endpoint interno de servers con userId y propaga x-trace-id", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(200, { allowed: true }));
    await client(fetchImpl as unknown as typeof fetch).check(CH, US, "trace-1");

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(`http://servers:4020/internal/channels/${CH}/membership?userId=${US}`);
    expect(init.headers["x-trace-id"]).toBe("trace-1");
  });

  it("manda x-internal-token solo si está configurado", async () => {
    //Una Response nueva por llamada: el body de una Response solo se puede leer una vez.
    const fetchImpl = jest.fn().mockImplementation(async () => json(200, { allowed: true }));
    await client(fetchImpl as unknown as typeof fetch).check(CH, US);
    expect(fetchImpl.mock.calls[0][1].headers["x-internal-token"]).toBeUndefined();

    const withToken = new HttpMembershipClient({ baseUrl: "http://servers:4020", internalToken: "secreto", timeoutMs: 500, maxAttempts: 1, fetchImpl: fetchImpl as unknown as typeof fetch, sleepFn: noWait });
    await withToken.check(CH, US);
    expect(fetchImpl.mock.calls[1][1].headers["x-internal-token"]).toBe("secreto");
  });

  it("v1: { allowed } deja serverId, channelType y permissions en null", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(200, { allowed: true }));
    const access = await client(fetchImpl as unknown as typeof fetch).check(CH, US);
    expect(access).toEqual({ allowed: true, serverId: null, channelType: null, permissions: null });
  });

  it("v2: lee serverId, channelType y permissions", async () => {
    const body = { allowed: true, serverId: "s-1", channelType: "voice", permissions: ["VIEW_CHANNEL", "CONNECT_VOICE"] };
    const fetchImpl = jest.fn().mockResolvedValue(json(200, body));
    const access = await client(fetchImpl as unknown as typeof fetch).check(CH, US);
    expect(access).toEqual({ allowed: true, serverId: "s-1", channelType: "VOICE", permissions: ["VIEW_CHANNEL", "CONNECT_VOICE"] });
  });

  it("404 -> NotFoundError y no reintenta", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(404, { detail: "channel not found" }));
    await expect(client(fetchImpl as unknown as typeof fetch).check(CH, US)).rejects.toBeInstanceOf(NotFoundError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("400 -> BadRequestError", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(400, {}));
    await expect(client(fetchImpl as unknown as typeof fetch).check(CH, US)).rejects.toBeInstanceOf(BadRequestError);
  });

  it("reintenta un 503 transitorio y devuelve el exito", async () => {
    const fetchImpl = jest.fn().mockResolvedValueOnce(json(503, {})).mockResolvedValueOnce(json(200, { allowed: false }));
    const access = await client(fetchImpl as unknown as typeof fetch).check(CH, US);
    expect(access.allowed).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("agota los reintentos ante errores de red y responde 503 al cliente", async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(client(fetchImpl as unknown as typeof fetch, 3).check(CH, US)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("respuesta sin allowed booleano -> UpstreamUnavailableError", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(200, { foo: 1 }));
    await expect(client(fetchImpl as unknown as typeof fetch).check(CH, US)).rejects.toBeInstanceOf(UpstreamUnavailableError);
  });

  it("status inesperado (ej. 401) -> UpstreamUnavailableError sin reintentos", async () => {
    const fetchImpl = jest.fn().mockResolvedValue(json(401, {}));
    await expect(client(fetchImpl as unknown as typeof fetch).check(CH, US)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("circuit breaker: tras varios fallos seguidos deja de llamar a servers", async () => {
    const fetchImpl = jest.fn().mockRejectedValue(new Error("down"));
    const c = client(fetchImpl as unknown as typeof fetch, 1);
    for (let i = 0; i < 5; i++) await expect(c.check(CH, US)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    const callsBefore = fetchImpl.mock.calls.length;
    await expect(c.check(CH, US)).rejects.toBeInstanceOf(UpstreamUnavailableError);
    expect(fetchImpl.mock.calls.length).toBe(callsBefore); // abierto: ni siquiera intenta
  });
});
