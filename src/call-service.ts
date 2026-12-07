import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import { Call, CallAndAccess, CallAccess, CallEndReason, CallView, toCallView } from "./call-domain";
import type { CallStore } from "./call-store";
import type { DirectAccessClient } from "./clients/direct";
import type { ProfileClient } from "./clients/profile";
import { config } from "./config";
import { callRoomName, CallRoomMetadata } from "./domain";
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UpstreamUnavailableError } from "./errors";
import type { CallEvent, CallEventType, EventBus } from "./events";
import { TrackSource } from "livekit-server-sdk";
import type { VoiceRooms } from "./livekit";
import { rootLogger } from "./logger";

export interface CallServiceDeps {
  store: CallStore;
  direct: DirectAccessClient;
  profiles: ProfileClient;
  rooms: VoiceRooms;
  bus: EventBus;
  now?: () => number;
  log?: Logger;
}

//Una llamada privada puede transmitir audio, camara y pantalla (con su audio): el token permite esas fuentes.
//Antes solo permitia el microfono y LiveKit rechazaba publicar video aunque los botones estuvieran visibles.
const CALL_SOURCES = [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO];
//Cuanto queda guardada una llamada terminada: los pedidos tardios (doble click, reintento) siguen siendo idempotentes.
const RETENTION_SECONDS = 600;

interface Actor {
  userId: string;
  accessToken: string;
  traceId?: string;
  log: Logger;
}

//Reglas de las llamadas privadas. Las rutas solo traducen HTTP; el webhook y el barrido de timeouts
//entran por onParticipantLeft / sweepExpired.
export class CallService {
  private readonly now: () => number;
  private readonly log: Logger;

  constructor(private readonly deps: CallServiceDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? rootLogger.child({ module: "calls" });
  }

  //CA1: inicia la llamada desde una conversacion directa. El destinatario se entera por call.incoming.
  async start(actor: Actor, conversationId: string): Promise<CallAndAccess> {
    const { store, direct, profiles, rooms } = this.deps;
    const { peerId } = await direct.resolvePeer(actor.accessToken, conversationId, actor.userId, actor.traceId);
    if (peerId === actor.userId) throw new BadRequestError("No podés llamarte a vos mismo", "invalid_peer");

    const profile = await profiles.fetch(actor.accessToken, actor.traceId);
    const createdAt = new Date(this.now());
    const call: Call = {
      id: randomUUID(),
      conversationId,
      callerId: actor.userId,
      calleeId: peerId,
      status: "ringing",
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + config.calls.ringTimeoutSeconds * 1000).toISOString(),
      answeredAt: null,
      endedAt: null,
      endReason: null,
      endedBy: null,
      callerName: profile?.name ?? "Usuario",
      callerAvatarUrl: profile?.avatarUrl ?? null,
    };

    const created = await store.create(call, config.calls.ringTimeoutSeconds + 60);
    if (created === "caller_busy") throw new ConflictError("Ya estás en una llamada", "caller_busy");
    if (created === "callee_busy") throw new ConflictError("El usuario está en otra llamada", "callee_busy");

    let access: CallAccess;
    try {
      const room = callRoomName(call.id);
      const metadata: CallRoomMetadata = { kind: "call", callId: call.id };
      await rooms.ensureRoom(room, metadata, { emptyTimeoutSeconds: config.calls.roomEmptyTimeoutSeconds });
      access = await this.accessFor(call, actor.userId, profile?.name, profile?.avatarUrl ?? null);
      //Si el aviso no sale, nadie va a atender: mejor fallar ahora que dejar al usuario llamando al vacio.
      await this.publish("call.incoming", [call.calleeId], call);
    } catch (err) {
      actor.log.error({ err, callId: call.id }, "no se pudo iniciar la llamada");
      await this.finish(call.id, "error", null, "ringing").catch(() => undefined);
      throw new UpstreamUnavailableError("El servicio de llamadas no está disponible");
    }
    actor.log.info({ callId: call.id }, "llamada iniciada");
    return { call: toCallView(call), access };
  }

  //CA2: el destinatario atiende. Idempotente si ya estaba activa (reintento o recuperacion).
  async accept(actor: Actor, callId: string): Promise<CallAndAccess> {
    const call = await this.require(callId);
    if (call.calleeId !== actor.userId) throw new ForbiddenError("Esta llamada no es para vos", "not_callee");
    if (call.status === "ended") throw new ConflictError("La llamada ya terminó", "call_ended");

    if (call.status === "ringing") {
      if (this.now() >= Date.parse(call.expiresAt)) {
        await this.finish(call.id, "missed", null, "ringing");
        throw new ConflictError("La llamada ya terminó", "call_ended");
      }
      const answeredAt = new Date(this.now()).toISOString();
      const ok = await this.deps.store.markActive(call.id, answeredAt, config.calls.maxDurationSeconds);
      if (!ok) {
        const latest = await this.deps.store.get(call.id);
        if (!latest || latest.status === "ended") throw new ConflictError("La llamada ya terminó", "call_ended");
      } else {
        call.status = "active";
        call.answeredAt = answeredAt;
        //A ambos: la persona que llamo pasa a "conectando" y los otros dispositivos del destinatario cierran el aviso.
        await this.publish("call.accepted", [call.callerId, call.calleeId], call).catch((err) =>
          actor.log.warn({ err, callId }, "no se pudo avisar la aceptacion")
        );
      }
    }
    const latest = (await this.deps.store.get(call.id)) ?? call;
    const profile = await this.deps.profiles.fetch(actor.accessToken, actor.traceId);
    const access = await this.accessFor(latest, actor.userId, profile?.name, profile?.avatarUrl ?? null);
    return { call: toCallView(latest), access };
  }

  //CA3: el destinatario rechaza (solo si todavia suena). Idempotente.
  async reject(actor: Actor, callId: string): Promise<CallView> {
    const call = await this.require(callId);
    if (call.calleeId !== actor.userId) throw new ForbiddenError("Esta llamada no es para vos", "not_callee");
    if (call.status === "active") throw new ConflictError("La llamada ya está en curso", "call_active");
    if (call.status === "ringing") await this.finish(call.id, "rejected", actor.userId, "ringing");
    return toCallView((await this.deps.store.get(call.id)) ?? call);
  }

  //CA3 (quien llama cancela) y CA4 (cualquiera corta). Idempotente.
  async end(actor: Actor, callId: string): Promise<CallView> {
    const call = await this.require(callId);
    if (call.callerId !== actor.userId && call.calleeId !== actor.userId) {
      throw new ForbiddenError("Esta llamada no es tuya", "not_participant");
    }
    if (call.status !== "ended") {
      let reason: CallEndReason;
      if (call.status === "active") reason = "hangup";
      else reason = actor.userId === call.callerId ? "cancelled" : "rejected";
      await this.finish(call.id, reason, actor.userId);
    }
    return toCallView((await this.deps.store.get(call.id)) ?? call);
  }

  //Para recuperar el estado al abrir la app o recargar.
  async current(userId: string): Promise<CallView | null> {
    const call = await this.deps.store.currentFor(userId);
    if (!call) return null;
    if (call.status === "ringing" && this.now() >= Date.parse(call.expiresAt)) return null;
    return toCallView(call);
  }

  //Token nuevo para volver al audio de una llamada en curso (recarga de pagina). El que llama puede pedirlo
  //mientras suena; el destinatario, solo una vez aceptada.
  async access(actor: Actor, callId: string): Promise<CallAndAccess> {
    const call = await this.require(callId);
    const isCaller = call.callerId === actor.userId;
    if (!isCaller && call.calleeId !== actor.userId) throw new ForbiddenError("Esta llamada no es tuya", "not_participant");
    if (call.status === "ended" || (call.status === "ringing" && !isCaller)) {
      throw new ConflictError("La llamada no está disponible", "call_unavailable");
    }
    const profile = await this.deps.profiles.fetch(actor.accessToken, actor.traceId);
    return { call: toCallView(call), access: await this.accessFor(call, actor.userId, profile?.name, profile?.avatarUrl ?? null) };
  }

  //Webhook de LiveKit: alguien salio de la sala de la llamada (cerro la pestaña, se cayo la red, o cortó).
  async onParticipantLeft(callId: string, userId: string): Promise<void> {
    const call = await this.deps.store.get(callId);
    if (!call || call.status === "ended") return;
    if (call.status === "active") await this.finish(callId, "disconnected", userId, "active");
    //Mientras suena, solo importa quien llamo: si se fue, cancela. El destinatario todavia no esta en la sala.
    else if (userId === call.callerId) await this.finish(callId, "cancelled", userId, "ringing");
  }

  //Webhook: la sala se cerro (vacia por timeout). Si la llamada seguia viva, no hay forma de hablar.
  async onRoomFinished(callId: string): Promise<void> {
    const call = await this.deps.store.get(callId);
    if (!call || call.status === "ended") return;
    await this.finish(callId, call.status === "ringing" ? "cancelled" : "disconnected", null, call.status);
  }

  //CA3 (no atiende): da por perdidas las llamadas que siguen sonando pasado el timeout.
  async sweepExpired(): Promise<number> {
    const ids = await this.deps.store.dueRinging(this.now(), 50);
    let ended = 0;
    for (const id of ids) {
      try {
        if (await this.finish(id, "missed", null, "ringing")) ended++;
      } catch (err) {
        this.log.warn({ err, callId: id }, "no se pudo cerrar la llamada vencida");
      }
    }
    return ended;
  }

  //Cierra la llamada (una sola vez), avisa a ambos y libera la sala. Devuelve false si otro ya la habia cerrado.
  private async finish(callId: string, reason: CallEndReason, endedBy: string | null, onlyIf?: "ringing" | "active"): Promise<boolean> {
    const endedAt = new Date(this.now()).toISOString();
    const previous = await this.deps.store.end(callId, reason, endedBy, endedAt, RETENTION_SECONDS, onlyIf);
    if (!previous) return false;
    const call = await this.deps.store.get(callId);
    if (call) {
      try {
        await this.publish("call.ended", [call.callerId, call.calleeId], call);
      } catch (err) {
        //El estado ya quedo terminado; sin el aviso, el cliente igual se entera al reconectar (/calls/current).
        this.log.error({ err, callId }, "no se pudo publicar call.ended");
      }
    }
    //Cortar la sala desconecta el audio de ambos aunque el cliente falle. Si el SFU no responde, la sala se vacia sola.
    await this.deps.rooms.deleteRoom(callRoomName(callId)).catch((err) => this.log.warn({ err, callId }, "no se pudo cerrar la sala"));
    this.log.info({ callId, reason }, "llamada terminada");
    return true;
  }

  private async require(callId: string): Promise<Call> {
    const call = await this.deps.store.get(callId);
    if (!call) throw new NotFoundError("Llamada no encontrada");
    return call;
  }

  private async accessFor(call: Call, userId: string, name: string | undefined, avatarUrl: string | null): Promise<CallAccess> {
    const room = callRoomName(call.id);
    const token = await this.deps.rooms.issueToken({ room, identity: userId, name: name ?? "Usuario", avatarUrl, sources: CALL_SOURCES });
    return { url: config.livekit.publicUrl, token, room, identity: userId, expiresInSeconds: config.livekit.tokenTtlSeconds };
  }

  private publish(type: CallEventType, to: string[], call: Call): Promise<void> {
    const event: CallEvent = {
      eventId: randomUUID(),
      type,
      occurredAt: new Date(this.now()).toISOString(),
      to,
      payload: {
        callId: call.id,
        conversationId: call.conversationId,
        callerId: call.callerId,
        calleeId: call.calleeId,
        ...(type === "call.incoming" ? { caller: { name: call.callerName, avatarUrl: call.callerAvatarUrl }, expiresAt: call.expiresAt } : {}),
        ...(type === "call.accepted" ? { answeredAt: call.answeredAt ?? undefined } : {}),
        ...(type === "call.ended" ? { reason: call.endReason ?? undefined, endedBy: call.endedBy, endedAt: call.endedAt ?? undefined } : {}),
      },
    };
    return this.deps.bus.publish(event);
  }
}
