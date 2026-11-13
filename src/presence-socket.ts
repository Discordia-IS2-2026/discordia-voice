import type { Server as HttpServer } from "http";
import { Server as IOServer, Socket } from "socket.io";
import { verifyAccessToken } from "./auth";
import { tokensMatch } from "./internal-auth";
import { config } from "./config";
import { UUID_RE, VoiceParticipant } from "./domain";
import { HttpError } from "./errors";
import { BusEvent, EventBus, isCallEvent } from "./events";
import { loggerFor } from "./logger";
import type { VoiceService } from "./voice-service";

const log = loggerFor("presence-socket");

export const SOCKET_PATH = "/voice-socket";
const MAX_CHANNELS_PER_SUBSCRIBE = 50;
const AUTHORIZE_CONCURRENCY = 5;
export const channelRoom = (channelId: string) => `voice:channel:${channelId}`;
//Room personal: todos los sockets (pestañas, dispositivos) de un usuario. Por aca llegan las
//llamadas privadas, que van dirigidas a una persona y no a un canal.
export const userRoom = (userId: string) => `voice:user:${userId}`;
//Nombre del evento de socket para cada evento del bus ("voice.joined" -> "voice:joined",
//"call.incoming" -> "call:incoming").
const socketEventName = (type: BusEvent["type"]) => type.replace(".", ":");

export interface SubscribeAck {
  //Snapshot actual de cada canal autorizado: es la "verdad" a la que el cliente
  //aplica los deltas posteriores (y la que repara lo perdido si se desconecto).
  channels: Record<string, VoiceParticipant[]>;
  denied: string[]; // sin acceso (o no es un canal de voz)
  unavailable: string[]; // no se pudo verificar (servers/SFU caido): reintentar
}

//Corre `fn` sobre `items` con a lo sumo `limit` en paralelo, para no disparar 50
//llamadas simultaneas a discordia-servers por una sola suscripcion.
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await fn(items[index]);
      }
    })
  );
  return results;
}

//Los miembros que miran la lista de canales ven entrar y salir gente
//en tiempo real. Protocolo "snapshot + deltas":
//cliente -> presence:subscribe {channelIds}   (ack = snapshot)
//servidor -> voice:joined / voice:left        (deltas)
//           voice:stream_started / voice:stream_stopped (empezo/dejo de compartir pantalla)
//Llamadas privadas: al conectar, el socket entra solo a su room personal y recibe
//call:incoming / call:accepted / call:ended (ver call-service.ts). No hay que suscribirse.
//Al reconectar, el cliente vuelve a suscribirse y el snapshot corrige lo perdido.
export class PresenceSocket {
  private io: IOServer | null = null;

  constructor(private readonly service: VoiceService, private readonly bus: EventBus) {}

  async attach(httpServer: HttpServer): Promise<IOServer> {
    const io = new IOServer(httpServer, {
      path: SOCKET_PATH,
      //El gateway solo autentica el upgrade de WebSocket: sin long-polling no hay
      //sticky sessions que resolver cuando haya varias instancias.
      transports: ["websocket"],
      cors: config.corsAllowedOrigins.length > 0 ? { origin: config.corsAllowedOrigins } : undefined,
    });
    this.io = io;

    io.use((socket, next) => {
      try {
        if (config.internalServiceToken) {
          const received = socket.handshake.headers["x-internal-token"];
          if (!tokensMatch(typeof received === "string" ? received : undefined, config.internalServiceToken)) {
            return next(new Error("unauthorized"));
          }
        }
        const token: unknown = socket.handshake.auth?.token;
        if (typeof token !== "string") return next(new Error("unauthorized"));
        socket.data.userId = verifyAccessToken(token).userId;
        socket.data.accessToken = token;
        next();
      } catch {
        next(new Error("unauthorized"));
      }
    });

    io.on("connection", (socket) => this.onConnection(socket));

    //Cada instancia recibe todos los eventos de voz y los empuja a SUS sockets.
    await this.bus.subscribe((event) => this.broadcast(event));
    return io;
  }

  private onConnection(socket: Socket): void {
    const userId = socket.data.userId as string;
    log.debug({ socketId: socket.id }, "cliente de presencia conectado");
    //Sincrono a proposito: antes de atender cualquier mensaje el socket ya esta en su room
    //personal, asi no se pierde una llamada que entra justo al conectar.
    void socket.join(userRoom(userId));

    socket.on("presence:subscribe", async (msg: unknown, ack?: (res: SubscribeAck | { error: string }) => void) => {
      const reply = typeof ack === "function" ? ack : () => undefined;
      const ids = (msg as { channelIds?: unknown } | null)?.channelIds;
      if (!Array.isArray(ids) || ids.length > MAX_CHANNELS_PER_SUBSCRIBE || !ids.every((id) => typeof id === "string" && UUID_RE.test(id))) {
        return reply({ error: "channelIds inválido" });
      }
      const channelIds = [...new Set(ids as string[])];
      const result: SubscribeAck = { channels: {}, denied: [], unavailable: [] };

      await mapLimit(channelIds, AUTHORIZE_CONCURRENCY, async (channelId) => {
        try {
          await this.service.authorize(channelId, userId, undefined, log, "view");
          result.channels[channelId] = await this.service.snapshot(channelId);
          await socket.join(channelRoom(channelId));
        } catch (err) {
          if (err instanceof HttpError && (err.status === 403 || err.status === 400 || err.status === 404)) result.denied.push(channelId);
          else result.unavailable.push(channelId);
        }
      });
      reply(result);
    });

    socket.on("presence:unsubscribe", (msg: unknown, ack?: () => void) => {
      const ids = (msg as { channelIds?: unknown } | null)?.channelIds;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") void socket.leave(channelRoom(id));
      if (typeof ack === "function") ack();
    });
  }

  private broadcast(event: BusEvent): void {
    if (isCallEvent(event)) {
      //Se empuja a los sockets de CADA destinatario que viven en esta instancia: el evento nacio
      //en la instancia que atendio el pedido HTTP, pero el socket del otro usuario puede estar en otra.
      const body = { eventId: event.eventId, occurredAt: event.occurredAt, ...event.payload };
      for (const userId of new Set(event.to)) this.io?.to(userRoom(userId)).emit(socketEventName(event.type), body);
      return;
    }
    this.io?.to(channelRoom(event.payload.channelId)).emit(socketEventName(event.type), {
      eventId: event.eventId,
      occurredAt: event.occurredAt,
      ...event.payload,
    });
  }

  async close(): Promise<void> {
    await this.io?.close();
  }
}
