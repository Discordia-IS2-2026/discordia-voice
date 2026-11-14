import { BadRequestError, NotFoundError, UpstreamUnavailableError } from "../errors";
import { CircuitBreaker, CircuitOpenError, withRetry } from "../resilience";

export type ChannelType = "TEXT" | "VOICE";

//Lo que voz necesita saber de un canal. `allowed` existe desde check-membership v1;
//serverId, channelType y permissions son los campos que se agregan de v2.
// Si v1 no los trae, quedan en null.
export interface ChannelAccess {
  allowed: boolean;
  serverId: string | null;
  channelType: ChannelType | null;
  permissions: string[] | null;
  //Fin del aislamiento temporal vigente (ISO 8601). Servers solo lo manda mientras dura:
  //el miembro conserva CONNECT_VOICE (entra como oyente) pero no puede publicar audio.
  //Voz no compara fechas: el vencimiento y el levantamiento los decide servers en cada consulta.
  timedOutUntil?: string | null;
}

//Solo aparece si servers lo manda con una fecha valida (ausente = no aislado).
const parseTimedOutUntil = (value: unknown): { timedOutUntil?: string } =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? { timedOutUntil: value } : {};

export interface MembershipClient {
  check(channelId: string, userId: string, traceId?: string): Promise<ChannelAccess>;
}

class TransientError extends Error {}

//Configuraciones necesarias para realizar la llamada
export interface HttpMembershipOptions {
  baseUrl: string;
  /** Token entre servicios: si discordia-servers define INTERNAL_SERVICE_TOKEN, hay que mandarlo */
  internalToken?: string;
  timeoutMs: number;
  maxAttempts: number;
  fetchImpl?: typeof fetch;
  breaker?: CircuitBreaker;
  sleepFn?: (ms: number) => Promise<void>;
}

//Llamada sincronica entre servicios: justificada porque el usuario necesita la
//respuesta (puede entrar o no) para completar el "unirse". Va protegida con
//timeout + retry + circuit breaker.
export class HttpMembershipClient implements MembershipClient {
  private readonly fetchImpl: typeof fetch;
  private readonly breaker: CircuitBreaker;

  constructor(private readonly opts: HttpMembershipOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.breaker =
      opts.breaker ??
      new CircuitBreaker({
        failureThreshold: 5,
        resetTimeoutMs: 15_000,
        isFailure: (err) => err instanceof TransientError || err instanceof UpstreamUnavailableError,
      });
  }

  async check(channelId: string, userId: string, traceId?: string): Promise<ChannelAccess> {
    try {
      return await this.breaker.exec(() =>
        withRetry(() => this.once(channelId, userId, traceId), {
          maxAttempts: this.opts.maxAttempts,
          baseDelayMs: 100,
          shouldRetry: (err) => err instanceof TransientError,
          sleepFn: this.opts.sleepFn,
        }).catch((err) => {
          if (err instanceof TransientError) throw new UpstreamUnavailableError("discordia-servers no disponible");
          throw err;
        })
      );
    } catch (err) {
      if (err instanceof CircuitOpenError) throw new UpstreamUnavailableError("discordia-servers no disponible");
      throw err;
    }
  }

  private async once(channelId: string, userId: string, traceId?: string): Promise<ChannelAccess> {
    const url = `${this.opts.baseUrl}/internal/channels/${encodeURIComponent(channelId)}/membership?userId=${encodeURIComponent(userId)}`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        headers: {
          ...(traceId ? { "x-trace-id": traceId } : {}),
         //Si servers protege /internal/* con INTERNAL_SERVICE_TOKEN, sin este header responde 401.
         ...(this.opts.internalToken ? { "x-internal-token": this.opts.internalToken } : {}),
        },
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch {
      throw new TransientError("network/timeout");
    }

    if (response.status === 404) throw new NotFoundError("Canal no encontrado");
    if (response.status === 400) throw new BadRequestError("Identificadores inválidos");
    if (response.status >= 500) throw new TransientError(`servers ${response.status}`);
    if (!response.ok) throw new UpstreamUnavailableError(`respuesta inesperada de servers (${response.status})`);

    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.allowed !== "boolean") {
      throw new UpstreamUnavailableError("respuesta inválida de discordia-servers");
    }
    const type = typeof body.channelType === "string" ? body.channelType.toUpperCase() : null;
    return {
      allowed: body.allowed,
      serverId: typeof body.serverId === "string" ? body.serverId : null,
      channelType: type === "VOICE" || type === "TEXT" ? type : null,
      permissions: Array.isArray(body.permissions) ? body.permissions.filter((p): p is string => typeof p === "string") : null,
      ...parseTimedOutUntil(body.timedOutUntil),
    };
  }
}
