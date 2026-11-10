import { randomUUID } from "crypto";
import { connect } from "amqplib";
import type { ConfirmChannel, ChannelModel, ConsumeMessage } from "amqplib";
import { config } from "./config";
import { BusEvent, EventBus, isCallEvent, VoiceEventHandler } from "./events";
import { loggerFor } from "./logger";

const log = loggerFor("rabbitmq");

//Los eventos de llamada traen ademas la lista de destinatarios: sin ella no hay a quien avisar.
const parse = (msg: ConsumeMessage): BusEvent | null => {
  try {
    const event = JSON.parse(msg.content.toString("utf8")) as BusEvent;
    if (typeof event.eventId !== "string" || typeof event.type !== "string" || !event.payload) return null;
    if (isCallEvent(event) && !(Array.isArray(event.to) && event.to.every((id) => typeof id === "string"))) return null;
    return event;
  } catch {
    return null;
  }
};

//Bus de eventos sobre RabbitMQ. Reconecta solo con backoff: si el broker se cae,
//publish() falla (el webhook responde 5xx y LiveKit reintenta) y cuando vuelve
//se re-declara todo y se retoma el consumo.
export class RabbitEventBus implements EventBus {
  private model: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;
  private handlers: VoiceEventHandler[] = [];
  //Canal sobre el que ya hay un consumidor activo: evita crear colas duplicadas
  //(y entregar cada evento dos veces) si subscribe() se llama mas de una vez.
  private consumingOn: ConfirmChannel | null = null;
  private closing = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly url = config.rabbitmq.url, private readonly exchange = config.rabbitmq.exchange) {}

  start(): void {
    void this.connectOnce();
  }

  private async connectOnce(): Promise<void> {
    if (this.closing) return;
    try {
      const model = await connect(this.url);
      const channel = await model.createConfirmChannel();
      await channel.assertExchange(this.exchange, "topic", { durable: true });
      await channel.prefetch(10);

      model.on("error", (err: Error) => log.error({ err }, "error de conexion con RabbitMQ"));
      model.on("close", () => {
        this.model = null;
        this.channel = null;
        this.consumingOn = null;
        if (!this.closing) {
          log.warn("conexion con RabbitMQ cerrada: reintentando");
          this.scheduleReconnect();
        }
      });

      this.model = model;
      this.channel = channel;
      this.attempt = 0;
      await this.bindConsumers();
      log.info({ exchange: this.exchange }, "conectado a RabbitMQ");
    } catch (err) {
      log.warn({ err, attempt: this.attempt }, "no se pudo conectar a RabbitMQ");
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.closing || this.timer) return;
    const delay = Math.min(500 * 2 ** this.attempt++, 15_000);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.connectOnce();
    }, delay);
    this.timer.unref();
  }

  private async bindConsumers(): Promise<void> {
    if (!this.channel || this.handlers.length === 0 || this.consumingOn === this.channel) return;
    const channel = this.channel;
    this.consumingOn = channel;
    //Cola exclusiva y autoDelete por instancia: cada instancia recibe una copia
    //de cada evento (fanout). Se borra sola cuando la instancia se desconecta.
    const { queue } = await channel.assertQueue(`voice.presence.${randomUUID()}`, { exclusive: true, autoDelete: true });
    await channel.bindQueue(queue, this.exchange, "voice.*");
    //Llamadas privadas: cada instancia necesita saber de todas para avisar a sus propios sockets.
    await channel.bindQueue(queue, this.exchange, "call.*");
    await channel.consume(queue, (msg) => {
      if (!msg) return;
      const event = parse(msg);
      if (!event) {
        log.warn("evento de voz invalido descartado");
        channel.ack(msg);
        return;
      }
      void Promise.all(this.handlers.map((h) => h(event)))
        .catch((err) => log.error({ err, eventId: event.eventId }, "fallo un handler de evento de voz"))
        .finally(() => channel.ack(msg));
    });
  }

  async publish(event: BusEvent): Promise<void> {
    const channel = this.channel;
    if (!channel) throw new Error("RabbitMQ no disponible");
    await new Promise<void>((resolve, reject) => {
      channel.publish(
        this.exchange,
        event.type,
        Buffer.from(JSON.stringify(event)),
        { persistent: true, contentType: "application/json", messageId: event.eventId, type: event.type },
        (err) => (err ? reject(err) : resolve())
      );
    });
    log.info({ type: event.type, eventId: event.eventId }, "evento publicado");
  }

  async subscribe(handler: VoiceEventHandler): Promise<void> {
    this.handlers.push(handler);
    await this.bindConsumers().catch(() => undefined); //si todavia no hay conexion, bindConsumers corre al conectar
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
    this.channel = null;
    this.model = null;
  }
}
