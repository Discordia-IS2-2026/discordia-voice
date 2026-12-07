import { connect } from "amqplib";
import type { ChannelModel, ConfirmChannel, ConsumeMessage } from "amqplib";
import type { Logger } from "pino";
import { config } from "./config";
import { roomName, UUID_RE } from "./domain";
import { loggerFor } from "./logger";
import type { VoiceRooms } from "./livekit";
import type { MemberTimeoutEnforcer } from "./member-timeouts";
import type { PresenceStore } from "./presence-store";

//Eventos de discordia-servers que afectan a voz. Los dos primeros ya se publican hoy.
//member.timeout.*: aislamiento temporal (updated al aislar/reemplazar/levantar, expired
//diferido hasta que vence). Son solo avisos: voz vuelve a consultar check-membership.
export const SERVER_EVENT_KEYS = [
  "membership.revoked",
  "member.banned",
  "channel.deleted",
  "server.deleted",
  "server.suspended",
  "member.timeout.updated",
  "member.timeout.expired",
] as const;

interface ServerEvent {
  eventId: string;
  type: string;
  serverId?: string;
  userId?: string;
  channelId?: string;
}

//servers anida los datos en `payload`; messaging acepta tambien la raiz. Aceptamos ambos
export function parseServerEvent(raw: unknown): ServerEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.eventId !== "string" || typeof e.type !== "string") return null;
  const p = (typeof e.payload === "object" && e.payload !== null ? e.payload : e) as Record<string, unknown>;
  const pick = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : typeof e[k] === "string" ? (e[k] as string) : undefined);
  return { eventId: e.eventId, type: e.type, serverId: pick("serverId"), userId: pick("userId"), channelId: pick("channelId") };
}

//Reacciona de forma asincronica a eventos de moderacion/estado del servidor
//(RNF "Eventos y asincronia": al banear, la desconexion de sesiones activas es una
//reaccion al evento, no una llamada sincronica encadenada). Todas las acciones son
//idempotentes: el SFU ignora "participante/sala inexistente".
export class ServerEventsHandler {
  constructor(
    private readonly rooms: VoiceRooms,
    private readonly presence: PresenceStore,
    //Sin el (tests viejos), los eventos de aislamiento se ignoran.
    private readonly timeouts: MemberTimeoutEnforcer | null = null,
    private readonly log: Logger = loggerFor("server-events")
  ) {}

  //true = procesado; false = ignorado. Lanza ante un fallo transitorio (el consumer
  //hace nack/requeue) y libera la marca de idempotencia para que el reintento corra.
  async handle(event: ServerEvent): Promise<boolean> {
    const action = this.plan(event);
    if (!action) return false;
    if (!(await this.presence.claimEvent(`srv:${event.eventId}`))) return false;
    try {
      await action();
    } catch (err) {
      await this.presence.releaseEvent(`srv:${event.eventId}`).catch(() => undefined);
      throw err;
    }
    this.log.info({ type: event.type, eventId: event.eventId }, "evento de servidor aplicado a voz");
    return true;
  }

  private plan(e: ServerEvent): (() => Promise<void>) | null {
    switch (e.type) {
      case "membership.revoked":
      case "member.banned":
        if (!e.serverId || !e.userId) return null;
        return () => this.kickFromServer(e.serverId!, e.userId!);
      case "channel.deleted":
        if (!e.channelId || !UUID_RE.test(e.channelId)) return null;
        return () => this.rooms.deleteRoom(roomName(e.channelId!));
      case "server.deleted":
      case "server.suspended":
        if (!e.serverId) return null;
        return () => this.closeServerRooms(e.serverId!);
      //No se usa `until` del payload: el enforcer consulta el estado vigente a servers.
      case "member.timeout.updated":
      case "member.timeout.expired":
        if (!this.timeouts || !e.serverId || !e.userId) return null;
        return async () => {
          await this.timeouts!.applyInServer(e.serverId!, e.userId!);
        };
      default:
        return null;
    }
  }

  //Las salas guardan serverId en su metadata (lo escribe join): asi se ubican las
  //salas de un servidor sin preguntarle a servers.
  private async serverRooms(serverId: string) {
    return (await this.rooms.listRooms()).filter((r) => r.metadata?.serverId === serverId);
  }

  private async kickFromServer(serverId: string, userId: string) {
    for (const room of await this.serverRooms(serverId)) await this.rooms.removeParticipant(room.name, userId);
  }

  private async closeServerRooms(serverId: string) {
    for (const room of await this.serverRooms(serverId)) await this.rooms.deleteRoom(room.name);
  }
}

//Consumer de RabbitMQ. Usa una cola durable y compartida entre instancias
//(competing consumers): cada evento lo procesa una sola instancia, y no se pierde
//si voz estuvo caido un rato (a diferencia de la cola exclusiva de presencia).
export class ServerEventsConsumer {
  private model: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;
  private closing = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  static readonly QUEUE = "voice.server-events";

  constructor(private readonly handler: ServerEventsHandler, private readonly url = config.rabbitmq.url, private readonly log = loggerFor("server-events-consumer")) {}

  start(): void {
    void this.connectOnce();
  }

  private async connectOnce(): Promise<void> {
    if (this.closing) return;
    try {
      const model = await connect(this.url);
      const channel = await model.createConfirmChannel();
      //assertExchange es idempotente: si servers todavia no lo declaro, lo crea igual.
      await channel.assertExchange(config.rabbitmq.serversExchange, "topic", { durable: true });
      await channel.assertQueue(ServerEventsConsumer.QUEUE, { durable: true });
      for (const key of SERVER_EVENT_KEYS) await channel.bindQueue(ServerEventsConsumer.QUEUE, config.rabbitmq.serversExchange, key);
      await channel.prefetch(5);
      model.on("error", (err: Error) => this.log.error({ err }, "error de conexion"));
      model.on("close", () => {
        this.model = this.channel = null;
        if (!this.closing) this.scheduleReconnect();
      });
      await channel.consume(ServerEventsConsumer.QUEUE, (msg) => void this.onMessage(channel, msg));
      this.model = model;
      this.channel = channel;
      this.attempt = 0;
      this.log.info("consumer de eventos de servidor listo");
    } catch (err) {
      this.log.warn({ err }, "no se pudo iniciar el consumer de eventos de servidor");
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.closing || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connectOnce();
    }, Math.min(500 * 2 ** this.attempt++, 15_000));
    this.timer.unref();
  }

  async onMessage(channel: Pick<ConfirmChannel, "ack" | "nack">, msg: ConsumeMessage | null): Promise<void> {
    if (!msg) return;
    let parsed: ServerEvent | null = null;
    try {
      parsed = parseServerEvent(JSON.parse(msg.content.toString("utf8")));
    } catch {
      parsed = null;
    }
    if (!parsed) {
      channel.ack(msg);
      return;
    }
    try {
      await this.handler.handle(parsed);
      channel.ack(msg);
    } catch (err) {
      this.log.warn({ err, eventId: parsed.eventId }, "fallo transitorio: se reencola");
      channel.nack(msg, false, true);
    }
  }

  isReady(): boolean {
    return this.channel !== null;
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.timer) clearTimeout(this.timer);
    try {
      await this.channel?.close();
      await this.model?.close();
    } catch {
      /* ya cerrado */
    }
  }
}

