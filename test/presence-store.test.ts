import { InMemoryPresenceStore } from "../src/presence-store";

describe("InMemoryPresenceStore", () => {
  it("guarda y devuelve el canal actual de un usuario", async () => {
    const s = new InMemoryPresenceStore();
    expect(await s.getCurrent("u")).toBeNull();
    await s.setCurrent("u", "c1");
    expect(await s.getCurrent("u")).toBe("c1");
  });

  it("clearIfCurrent NO borra si el usuario ya se movio a otro canal (evita la carrera del left tardio)", async () => {
    const s = new InMemoryPresenceStore();
    await s.setCurrent("u", "c2");
    await s.clearIfCurrent("u", "c1");
    expect(await s.getCurrent("u")).toBe("c2");
    await s.clearIfCurrent("u", "c2");
    expect(await s.getCurrent("u")).toBeNull();
  });

  it("claimEvent solo deja procesar un evento una vez; releaseEvent permite el reintento", async () => {
    const s = new InMemoryPresenceStore();
    expect(await s.claimEvent("e1")).toBe(true);
    expect(await s.claimEvent("e1")).toBe(false);
    await s.releaseEvent("e1");
    expect(await s.claimEvent("e1")).toBe(true);
  });
});
