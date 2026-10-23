import request from "supertest";
import { createApp } from "../src/app";
import { requireInternalToken, tokensMatch } from "../src/internal-auth";

const appWith = (expected?: string) =>
  createApp({ routes: (a) => a.get("/x", requireInternalToken(expected), (_req, res) => res.json({ ok: true })) });

describe("requireInternalToken", () => {
  it("sin token configurado no restringe (desarrollo local)", async () => {
    expect((await request(appWith(undefined)).get("/x")).status).toBe(200);
  });

  it("con token configurado rechaza si falta o es incorrecto", async () => {
    expect((await request(appWith("s3cret")).get("/x")).status).toBe(401);
    expect((await request(appWith("s3cret")).get("/x").set("x-internal-token", "otro")).status).toBe(401);
  });

  it("con token configurado deja pasar si coincide", async () => {
    expect((await request(appWith("s3cret")).get("/x").set("x-internal-token", "s3cret")).status).toBe(200);
  });

  it("tokensMatch compara en tiempo constante y tolera longitudes distintas", () => {
    expect(tokensMatch("abc", "abc")).toBe(true);
    expect(tokensMatch("abc", "abcd")).toBe(false);
    expect(tokensMatch(undefined, "abc")).toBe(false);
  });
});
