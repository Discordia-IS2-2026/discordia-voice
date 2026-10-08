import request from "supertest";
import { createApp } from "../src/app";

describe("health checks", () => {
  it("/livez responde 200 sin consultar ninguna dependencia", async () => {
    const check = jest.fn().mockRejectedValue(new Error("no deberia llamarse"));
    const app = createApp({ readiness: [{ name: "redis", check }] });

    const res = await request(app).get("/livez");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "alive" });
    expect(check).not.toHaveBeenCalled();
  });

  it("/readyz responde 200 cuando todas las dependencias estan bien", async () => {
    const app = createApp({ readiness: [{ name: "redis", check: async () => undefined }] });

    const res = await request(app).get("/readyz");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ready" });
  });

  it("/readyz responde 503 con la razon si una dependencia falla", async () => {
    const app = createApp({
      readiness: [
        { name: "redis", check: async () => undefined },
        { name: "livekit", check: async () => { throw new Error("connection refused"); } },
      ],
    });

    const res = await request(app).get("/readyz");

    expect(res.status).toBe(503);
    expect(res.body.status).toBe("not ready");
    expect(res.body.reasons).toEqual(["livekit: connection refused"]);
  });

  it("propaga x-trace-id y genera uno si no viene", async () => {
    const app = createApp();

    const withHeader = await request(app).get("/livez").set("x-trace-id", "trace-123");
    const without = await request(app).get("/livez");

    expect(withHeader.headers["x-trace-id"]).toBe("trace-123");
    expect(without.headers["x-trace-id"]).toMatch(/[0-9a-f-]{36}/);
  });

  it("devuelve 404 con formato detail para rutas inexistentes", async () => {
    const res = await request(createApp()).get("/nada");

    expect(res.status).toBe(404);
    expect(res.body.detail).toBe("Ruta no encontrada");
  });
});
