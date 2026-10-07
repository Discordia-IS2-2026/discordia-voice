//Patrones de resiliencia para llamadas entre servicios (RNF "Resiliencia en la
//comunicacion entre servicios"): Retry con backoff exponencial + Circuit Breaker

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

//Solo se reintentan los fallos transitorios; los permanentes (404, 400) no
export interface RetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  shouldRetry: (err: unknown) => boolean;
  sleepFn?: (ms: number) => Promise<void>;
}

//Backoff exponencial (100ms, 200ms, 400ms...) con jitter para que no haya reintentos al mismo tiempo
//Reintentar una operación que falló transitoriamente.
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const wait = opts.sleepFn ?? sleep;
  let lastError: unknown;
  for (let attempt = 1; attempt <= opts.maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastError = err;
      if (attempt === opts.maxAttempts || !opts.shouldRetry(err)) throw err;
      const delay = opts.baseDelayMs * 2 ** (attempt - 1);
      await wait(delay + Math.floor(Math.random() * (delay / 2)));
    }
  }
  throw lastError;
}

export class CircuitOpenError extends Error {
  constructor() {
    super("circuit open");
    this.name = "CircuitOpenError";
  }
}

//Que errores cuentan como "el servicio esta caido" (no los 404 de negocio)
//Dejar de llamar temporalmente a un servicio que está fallando repetidamente.
export interface CircuitBreakerOptions {
  failureThreshold: number;
  resetTimeoutMs: number;
  isFailure?: (err: unknown) => boolean;
  now?: () => number;
}

type State = "closed" | "open" | "half-open";

export class CircuitBreaker {
  private state: State = "closed";
  private failures = 0;
  private openedAt = 0;
  private readonly now: () => number;

  constructor(private readonly opts: CircuitBreakerOptions) {
    this.now = opts.now ?? Date.now;
  }

  get currentState(): State {
    return this.state;
  }

  async exec<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === "open") {
      if (this.now() - this.openedAt < this.opts.resetTimeoutMs) throw new CircuitOpenError();
      this.state = "half-open"; //deja pasar una request de prueba
    }
    try {
      const result = await fn();
      this.failures = 0;
      this.state = "closed";
      return result;
    } catch (err) {
      const counts = this.opts.isFailure ? this.opts.isFailure(err) : true;
      if (counts) {
        this.failures += 1;
        if (this.state === "half-open" || this.failures >= this.opts.failureThreshold) {
          this.state = "open";
          this.openedAt = this.now();
        }
      }
      throw err;
    }
  }
}
