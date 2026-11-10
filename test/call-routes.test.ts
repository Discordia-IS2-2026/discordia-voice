import jwt from "jsonwebtoken";
import request from "supertest";
import { createApp } from "../src/app";
import { CallService } from "../src/call-service";
import { InMemoryCallStore } from "../src/call-store";
import { InMemoryEventBus } from "../src/events";
import { createCallsRouter } from "../src/routes/calls";
import { CONVERSATION, FakeDirect, FakeProfiles, FakeRooms, PEER, USER } from "./fakes";

const token = (sub: string) => jwt.sign({ sub, rol: "user", type: "access" }, "test-secret");
const as = (sub: string) => ({ Authorization: `Bearer ${token(sub)}` });

function setup() {
  const service = new CallService({ store: new InMemoryCallStore(), direct: new FakeDirect(), profiles: new FakeProfiles(), rooms: new FakeRooms(), bus: new InMemoryEventBus() });
  const app = createApp({ routes: (a) => a.use("/voice/calls", express_json(), createCallsRouter(service)) });
  return { app };
}
import express from "express";
const express_json = () => express.json();

describe("rutas /voice/calls", () => {
  it("flujo completo: iniciar -> aceptar -> cortar", async () => {
    const { app } = setup();
    const started = await request(app).post("/voice/calls").set(as(USER)).send({ conversationId: CONVERSATION });
    expect(started.status).toBe(201);
    const id = started.body.call.id;
    expect(started.body.access.token).toBeTruthy();

    const current = await request(app).get("/voice/calls/current").set(as(PEER));
    expect(current.body.call.id).toBe(id);

    const accepted = await request(app).post(`/voice/calls/${id}/accept`).set(as(PEER));
    expect(accepted.status).toBe(200);
    expect(accepted.body.call.status).toBe("active");

    const ended = await request(app).post(`/voice/calls/${id}/end`).set(as(USER));
    expect(ended.status).toBe(200);
    expect(ended.body.call).toMatchObject({ status: "ended", endReason: "hangup" });
  });

  it("rechazar devuelve la llamada terminada con motivo rejected", async () => {
    const { app } = setup();
    const id = (await request(app).post("/voice/calls").set(as(USER)).send({ conversationId: CONVERSATION })).body.call.id;
    const res = await request(app).post(`/voice/calls/${id}/reject`).set(as(PEER));
    expect(res.body.call).toMatchObject({ status: "ended", endReason: "rejected" });
  });

  it("401 sin token, 400 con ids invalidos, 404 si no existe, 403 si no es el destinatario", async () => {
    const { app } = setup();
    expect((await request(app).post("/voice/calls").send({ conversationId: CONVERSATION })).status).toBe(401);
    expect((await request(app).post("/voice/calls").set(as(USER)).send({ conversationId: "x" })).status).toBe(400);
    expect((await request(app).post("/voice/calls").set(as(USER)).send({})).status).toBe(400);
    expect((await request(app).post("/voice/calls/no-uuid/accept").set(as(PEER))).status).toBe(400);
    expect((await request(app).post(`/voice/calls/${CONVERSATION}/accept`).set(as(PEER))).status).toBe(404);
    const id = (await request(app).post("/voice/calls").set(as(USER)).send({ conversationId: CONVERSATION })).body.call.id;
    expect((await request(app).post(`/voice/calls/${id}/accept`).set(as(USER))).status).toBe(403);
  });
});
