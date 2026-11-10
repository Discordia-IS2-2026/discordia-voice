import { BadRequestError, ForbiddenError, NotFoundError, UnauthorizedError, UpstreamUnavailableError } from "../errors";
import { CircuitBreaker, CircuitOpenError, withRetry } from "../resilience";

//Con quien se puede hablar desde una conversacion directa.
export interface DirectPeer {
  peerId: string;
}

export interface DirectAccessClient {
  //Verifica que `userId` sea parte de la conversacion y que nadie bloquee a nadie.
  //Devuelve el otro participante: es a quien se llama.
  resolvePeer(accessToken: string, conversationId: string, userId: string, traceId?: string): Promise<DirectPeer>;
}

export interface HttpDirectOptions {
  baseUrl: string;
  //Si el gateway/servicio exige token entre servicios, se manda igual que en membership.
  internalToken?: string;
  timeoutMs: number;
  maxAttempts: number;
  fetchImpl?: typeof fetch;
  breaker?: CircuitBreaker;
  sleepFn?: (ms: number) => Promise<void>;
}

class TransientError extends Error {}

//Las reglas de mensajes directos (quien es parte de una conversacion, quien bloqueo a quien) son de
//discordia-messaging. Voz no las copia: las consulta por la API publica, con el JWT del propio usuario
//(el gateway lo valida igual que para el chat). Es el mismo criterio que el perfil: sin endpoints internos nuevos.
//Falla CERRADA: si no se puede verificar, no se llama (a diferencia del perfil, que es solo decorativo).
export class HttpDirectAccessClient implements DirectAccessClient {
  private readonly fetchImpl: typeof fetch;
  private readonly breaker: CircuitBreaker;

  constructor(private readonly opts: HttpDirectOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.breaker =
      opts.breaker ??
      new CircuitBreaker({
        failureThreshold: 5,
        resetTimeoutMs: 15_000,
        isFailure: (err) => err instanceof TransientError || err instanceof UpstreamUnavailableError,
      });
  }

  async resolvePeer(accessToken: string, conversationId: string, userId: string, traceId?: string): Promise<DirectPeer> {
    const conversation = await this.get(accessToken, `/direct-conversations/${encodeURIComponent(conversationId)}`, traceId, "conversation");
    const participants = (conversation as { participantIds?: unknown } | null)?.participantIds;
    if (!Array.isArray(participants) || participants.length !== 2 || !participants.every((id) => typeof id === "string")) {
      throw new UpstreamUnavailableError("respuesta inválida de la conversación directa");
    }
    const ids = (participants as string[]).map((id) => id.toLowerCase());
    if (!ids.includes(userId.toLowerCase())) throw new ForbiddenError("No tenés acceso a esta conversación", "forbidden");
    const peerId = ids.find((id) => id !== userId.toLowerCase());
    if (!peerId) throw new BadRequestError("No se puede llamar a uno mismo", "invalid_peer");

    //404 = nunca hubo bloqueo entre ustedes: se trata como "sin bloqueo".
    const block = (await this.get(accessToken, `/direct-messages/blocks/${encodeURIComponent(peerId)}`, traceId, "block", true)) as {
      blocked?: unknown;
      canSend?: unknown;
    } | null;
    if (block && (block.blocked === true || block.canSend === false)) {
      throw new ForbiddenError("No podés llamar a este usuario", "call_blocked");
    }
    return { peerId };
  }

  private async get(accessToken: string, path: string, traceId: string | undefined, what: string, notFoundIsEmpty = false): Promise<unknown> {
    try {
      return await this.breaker.exec(() =>
        withRetry(() => this.once(accessToken, path, traceId, what, notFoundIsEmpty), {
          maxAttempts: this.opts.maxAttempts,
          baseDelayMs: 100,
          shouldRetry: (err) => err instanceof TransientError,
          sleepFn: this.opts.sleepFn,
        }).catch((err) => {
          if (err instanceof TransientError) throw new UpstreamUnavailableError("discordia-messaging no disponible");
          throw err;
        })
      );
    } catch (err) {
      if (err instanceof CircuitOpenError) throw new UpstreamUnavailableError("discordia-messaging no disponible");
      throw err;
    }
  }

  private async once(accessToken: string, path: string, traceId: string | undefined, what: string, notFoundIsEmpty: boolean): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.opts.baseUrl}${path}`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...(traceId ? { "x-trace-id": traceId } : {}),
          ...(this.opts.internalToken ? { "x-internal-token": this.opts.internalToken } : {}),
        },
        signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
    } catch {
      throw new TransientError("network/timeout");
    }
    if (response.status === 404) {
      if (notFoundIsEmpty) return null;
      throw new NotFoundError(what === "conversation" ? "Conversación no encontrada" : "No encontrado");
    }
    if (response.status === 401) throw new UnauthorizedError();
    if (response.status === 403) throw new ForbiddenError("No tenés acceso a esta conversación", "forbidden");
    if (response.status === 400) throw new BadRequestError("Identificadores inválidos");
    if (response.status >= 500) throw new TransientError(`messaging ${response.status}`);
    if (!response.ok) throw new UpstreamUnavailableError(`respuesta inesperada de messaging (${response.status})`);
    return response.json().catch(() => null);
  }
}
