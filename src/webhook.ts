import { Router } from "express";
import express from "express";
import { WebhookEvent, WebhookReceiver } from "livekit-server-sdk";
import type { Logger } from "pino";
import { config } from "./config";
import { channelIdFromRoom, parseRoomMetadata } from "./domain";
import { EventBus, VoiceEvent } from "./events";
import { asyncHandler } from "./http";
import { rootLogger } from "./logger";
import type { PresenceStore } from "./presence-store";

//LiveKit avisa por webhook cuando alguien entra o sale de una sala. Es la unica
//fuente confiable de "se conecto / se desconecto": cubre tambien al que cierra la
//pestaña o pierde la red (el cliente nunca llega a llamar a /leave).
export class WebhookProcessor {
  constructor(
    private readonly presence: PresenceStore,
    private readonly bus: EventBus,
    private readonly log: Logger = rootLogger.child({ module: "webhook" })
  ) {}

  //Devuelve true si se publico un evento, false si se ignoro (otra sala, evento
  //irrelevante o duplicado). Lanza si no pudo publicar: el webhook responde 5xx y
  //LiveKit reintenta; por eso el eventId (= id del webhook) es estable.
  async handle(event: WebhookEvent): Promise<boolean> {
    if (event.event !== "participant_joined" && event.event !== "participant_left") return false;

    const channelId = event.room ? channelIdFromRoom(event.room.name) : null;
    const info = event.participant;
    if (!channelId || !info || !info.identity) return false;

    if (!(await this.presence.claimEvent(event.id))) {
      this.log.debug({ eventId: event.id }, "webhook duplicado ignorado");
      return false;
    }

    const joined = event.event === "participant_joined";
    let avatarUrl: string | null = null;
    try {
      const meta = JSON.parse(info.metadata || "{}") as { avatarUrl?: unknown };
      if (typeof meta.avatarUrl === "string") avatarUrl = meta.avatarUrl;
    } catch {
      /* metadata ajena: se ignora */
    }

    const voiceEvent: VoiceEvent = {
      eventId: event.id,
      type: joined ? "voice.joined" : "voice.left",
      occurredAt: new Date(Number(event.createdAt) * 1000 || Date.now()).toISOString(),
      payload: {
        serverId: parseRoomMetadata(event.room?.metadata)?.serverId ?? null,
        channelId,
        userId: info.identity,
        name: info.name || "Usuario",
        avatarUrl,
      },
    };

    try {
      if (joined) await this.presence.setCurrent(info.identity, channelId);
      else await this.presence.clearIfCurrent(info.identity, channelId);
      await this.bus.publish(voiceEvent);
    } catch (err) {
      //Libera la marca para que el reintento del webhook si se procese
      await this.presence.releaseEvent(event.id).catch(() => undefined);
      throw err;
    }
    this.log.info({ type: voiceEvent.type, channelId, eventId: event.id }, "evento de voz procesado");
    return true;
  }
}

export function createWebhookRouter(processor: WebhookProcessor, receiver = new WebhookReceiver(config.livekit.apiKey, config.livekit.apiSecret)): Router {
  const router = Router();

  //El body tiene que llegar CRUDO: la firma de LiveKit incluye el SHA-256 del texto exacto.
  router.post(
    "/livekit",
    express.text({ type: () => true, limit: "256kb" }),
    asyncHandler(async (req, res) => {
      let event: WebhookEvent;
      try {
        event = await receiver.receive(req.body as string, req.get("authorization"));
      } catch (err) {
        req.log.warn({ err }, "webhook de LiveKit con firma invalida");
        return res.status(401).json({ detail: "Firma inválida" });
      }
      await processor.handle(event);
      res.status(200).json({ ok: true });
    })
  );

  return router;
}
