import { CircuitBreaker, CircuitOpenError, withRetry } from "../src/resilience";

describe("withRetry", () => {
  const noWait = async () => undefined;

  it("reintenta fallos transitorios y devuelve el exito", async () => {
    const fn = jest.fn().mockRejectedValueOnce(new Error("x")).mockRejectedValueOnce(new Error("x")).mockResolvedValue("ok");
    const result = await withRetry(fn, { maxAttempts: 3, baseDelayMs: 1, shouldRetry: () => true, sleepFn: noWait });
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("no reintenta errores permanentes", async () => {
    const fn = jest.fn().mockRejectedValue(new Error("404"));
    await expect(withRetry(fn, { maxAttempts: 3, baseDelayMs: 1, shouldRetry: () => false, sleepFn: noWait })).rejects.toThrow("404");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("usa backoff exponencial entre intentos", async () => {
    const waits: number[] = [];
    const fn = jest.fn().mockRejectedValue(new Error("x"));
    await expect(
      withRetry(fn, { maxAttempts: 3, baseDelayMs: 100, shouldRetry: () => true, sleepFn: async (ms) => void waits.push(ms) })
    ).rejects.toThrow();
    expect(waits).toHaveLength(2);
    expect(waits[0]).toBeGreaterThanOrEqual(100);
    expect(waits[0]).toBeLessThan(150);
    expect(waits[1]).toBeGreaterThanOrEqual(200);
    expect(waits[1]).toBeLessThan(300);
  });
});

describe("CircuitBreaker", () => {
  it("se abre tras N fallos y falla rapido sin llamar al servicio", async () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 2, resetTimeoutMs: 1000, now: () => now });
    const failing = jest.fn().mockRejectedValue(new Error("down"));

    await expect(breaker.exec(failing)).rejects.toThrow("down");
    await expect(breaker.exec(failing)).rejects.toThrow("down");
    expect(breaker.currentState).toBe("open");

    await expect(breaker.exec(failing)).rejects.toBeInstanceOf(CircuitOpenError);
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it("pasa a half-open despues del timeout y se cierra si la prueba sale bien", async () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 1000, now: () => now });
    await expect(breaker.exec(() => Promise.reject(new Error("down")))).rejects.toThrow();
    expect(breaker.currentState).toBe("open");

    now = 1500;
    await expect(breaker.exec(() => Promise.resolve("ok"))).resolves.toBe("ok");
    expect(breaker.currentState).toBe("closed");
  });

  it("vuelve a abrirse si la prueba half-open falla", async () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 1000, now: () => now });
    await expect(breaker.exec(() => Promise.reject(new Error("a")))).rejects.toThrow();
    now = 2000;
    await expect(breaker.exec(() => Promise.reject(new Error("b")))).rejects.toThrow("b");
    expect(breaker.currentState).toBe("open");
  });

  it("no cuenta como fallo los errores que isFailure descarta (ej. 404 de negocio)", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, resetTimeoutMs: 1000, isFailure: () => false });
    await expect(breaker.exec(() => Promise.reject(new Error("404")))).rejects.toThrow();
    expect(breaker.currentState).toBe("closed");
  });
});
