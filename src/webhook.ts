import { Router } from "express";
import express from "express";
import { TrackSource, WebhookEvent, WebhookReceiver } from "livekit-server-sdk";
import type { Logger } from "pino";
import { config } from "./config";
import { callIdFromRoom, channelIdFromRoom, parseRoomMetadata } from "./domain";
import type { CallService } from "./call-service";
import type { MemberTimeoutEnforcer } from "./member-timeouts";
import { EventBus, VoiceEvent, VoiceEventType } from "./events";
import { asyncHandler } from "./http";
import { rootLogger } from "./logger";
import type { PresenceStore } from "./presence-store";

//Tipo de evento de voz que produce cada webhook de LiveKit (null = no nos interesa).
//Las pistas solo importan si son de pantalla: asi los que miran la lista de canales
//ven quien esta "en vivo" sin estar en la llamada.
function voiceEventType(event: WebhookEvent): VoiceEventType | null {
  switch (event.event) {
    case "participant_joined":
      return "voice.joined";
    case "participant_left":
      return "voice.left";
    case "track_published":
      return event.track?.source === TrackSource.SCREEN_SHARE ? "voice.stream_started" : null;
    case "track_unpublished":
      return event.track?.source === TrackSource.SCREEN_SHARE ? "voice.stream_stopped" : null;
    default:
      return null;
  }
}

//LiveKit avisa por webhook cuando alguien entra o sale de una sala. Es la unica
//fuente confiable de "se conecto / se desconecto": cubre tambien al que cierra la
//pestaña o pierde la red (el cliente nunca llega a llamar a /leave).
export class WebhookProcessor {
  constructor(
    private readonly presence: PresenceStore,
    private readonly bus: EventBus,
    //Opcional: sin el, las salas de llamadas (dm:<id>) se ignoran como cualquier otra sala ajena.
    private readonly calls: Pick<CallService, "onParticipantLeft" | "onRoomFinished"> | null = null,
    //Opcional: sin el, no se revisa el aislamiento temporal al entrar.
    private readonly timeouts: Pick<MemberTimeoutEnforcer, "applyInRoom"> | null = null,
    private readonly log: Logger = rootLogger.child({ module: "webhook" })
  ) {}

  //Devuelve true si se publico un evento, false si se ignoro (otra sala, evento
  //irrelevante o duplicado). Lanza si no pudo publicar: el webhook responde 5xx y
  //LiveKit reintenta; por eso el eventId (= id del webhook) es estable.
  async handle(event: WebhookEvent): Promise<boolean> {
    //Salas de llamadas privadas: no son canales, no generan eventos de presencia. Solo importa
    //cuando alguien se va (corta, cierra la pestaña, pierde la red) o la sala se cierra.
    const callId = event.room ? callIdFromRoom(event.room.name) : null;
    if (callId) {
      if (!this.calls) return false;
      if (event.event === "participant_left" && event.participant?.identity) {
        await this.calls.onParticipantLeft(callId, event.participant.identity);
        return true;
      }
      if (event.event === "room_finished") {
        await this.calls.onRoomFinished(callId);
        return true;
      }
      return false;
    }

    const type = voiceEventType(event);
    if (!type) return false;

    const channelId = event.room ? channelIdFromRoom(event.room.name) : null;
    const info = event.participant;
    if (!channelId || !info || !info.identity) return false;

    if (!(await this.presence.claimEvent(event.id))) {
      this.log.debug({ eventId: event.id }, "webhook duplicado ignorado");
      return false;
    }

    let avatarUrl: string | null = null;
    let isBot = false;
    try {
      const meta = JSON.parse(info.metadata || "{}") as { avatarUrl?: unknown; bot?: unknown };
      if (typeof meta.avatarUrl === "string") avatarUrl = meta.avatarUrl;
      isBot = meta.bot === true;
    } catch {
      /* metadata ajena: se ignora */
    }

    const voiceEvent: VoiceEvent = {
      eventId: event.id,
      type,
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
      //Solo entrar/salir cambia el canal actual; compartir pantalla no lo toca.
      //Un bot esta en varios canales a la vez: no tiene "canal actual" (si no, el join de
      //otro servidor lo sacaria de este). Los eventos se publican igual.
      if (!isBot && type === "voice.joined") await this.presence.setCurrent(info.identity, channelId);
      else if (!isBot && type === "voice.left") await this.presence.clearIfCurrent(info.identity, channelId);
      await this.bus.publish(voiceEvent);
    } catch (err) {
      //Libera la marca para que el reintento del webhook si se procese
      await this.presence.releaseEvent(event.id).catch(() => undefined);
      throw err;
    }
    this.log.info({ type: voiceEvent.type, channelId, eventId: event.id }, "evento de voz procesado");
    if (type === "voice.joined" && event.room) await this.enforceTimeout(event.room.name, info.identity, info.permission?.canPublish);
    return true;
  }

  //Hueco del token: un token pedido justo antes de que lo aislen trae canPublish: true, y si
  //entra despues de que se proceso member.timeout.updated nadie le cortaria el microfono
  //(y al reves: un token de oyente usado despues de que vencio). Al entrar se consulta el
  //estado vigente y se corrige el permiso si no coincide.
  //Best effort: si servers o LiveKit fallan solo se loguea. Lanzar haria que LiveKit
  //reintente el webhook, pero el evento ya esta marcado como procesado y no se repetiria;
  //y bloquear la presencia por esto seria peor. El proximo member.timeout.* lo corrige.
  private async enforceTimeout(room: string, userId: string, currentCanPublish: boolean | undefined): Promise<void> {
    if (!this.timeouts) return;
    try {
      await this.timeouts.applyInRoom(room, userId, { currentCanPublish });
    } catch (err) {
      this.log.warn({ err, room }, "no se pudo verificar el aislamiento al entrar a voz");
    }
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
