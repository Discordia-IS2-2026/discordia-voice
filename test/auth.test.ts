import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { createApp } from "../src/app";
import { requireAuth, verifyAccessToken } from "../src/auth";

const sign = (claims: Record<string, unknown>, secret = "test-secret", opts: jwt.SignOptions = {}) =>
  jwt.sign(claims, secret, opts);

function appWithAuth() {
  return createApp({
    routes: (app: express.Express) => {
      app.get("/protegida", requireAuth, (req, res) => res.json({ userId: req.userId }));
    },
  });
}

describe("verifyAccessToken", () => {
  it("devuelve userId y rol de un access token valido", () => {
    const claims = verifyAccessToken(sign({ sub: "u-1", rol: "staff", type: "access" }));
    expect(claims.userId).toBe("u-1");
    expect(claims.rol).toBe("staff");
    expect(claims.bot).toBe(false);
  });

  it("bot: true solo si el token lo trae literal (cuenta de servicio)", () => {
    expect(verifyAccessToken(sign({ sub: "u-1", rol: "user", type: "access", bot: true })).bot).toBe(true);
    expect(verifyAccessToken(sign({ sub: "u-1", rol: "user", type: "access", bot: "true" })).bot).toBe(false);
    expect(verifyAccessToken(sign({ sub: "u-1", rol: "user", type: "access", bot: 1 })).bot).toBe(false);
  });

  it("rechaza un refresh token aunque la firma sea valida", () => {
    expect(() => verifyAccessToken(sign({ sub: "u-1", type: "refresh" }))).toThrow();
  });

  it("rechaza un token firmado con otro secreto", () => {
    expect(() => verifyAccessToken(sign({ sub: "u-1", type: "access" }, "otro-secreto"))).toThrow();
  });

  it("rechaza un token expirado", () => {
    expect(() => verifyAccessToken(sign({ sub: "u-1", type: "access" }, "test-secret", { expiresIn: -10 }))).toThrow();
  });

  it("rechaza algoritmos distintos de HS256 (alg none)", () => {
    const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
    const body = Buffer.from(JSON.stringify({ sub: "u-1", type: "access" })).toString("base64url");
    expect(() => verifyAccessToken(`${none}.${body}.`)).toThrow();
  });

  it("rechaza un token sin sub", () => {
    expect(() => verifyAccessToken(sign({ type: "access" }))).toThrow();
  });
});

describe("requireAuth", () => {
  it("401 sin header Authorization", async () => {
    const res = await request(appWithAuth()).get("/protegida");
    expect(res.status).toBe(401);
    expect(res.body.detail).toBe("Token no provisto");
  });

  it("401 con token invalido", async () => {
    const res = await request(appWithAuth()).get("/protegida").set("Authorization", "Bearer basura");
    expect(res.status).toBe(401);
  });

  it("deja pasar y expone userId con un access token valido", async () => {
    const token = sign({ sub: "u-42", rol: "user", type: "access" });
    const res = await request(appWithAuth()).get("/protegida").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.userId).toBe("u-42");
  });
});
