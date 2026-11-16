import type { Logger } from "pino";
import { config } from "./config";
import type { MembershipClient } from "./clients/membership";
import { channelIdFromRoom } from "./domain";
import { BadRequestError, NotFoundError } from "./errors";
import type { VoiceRooms } from "./livekit";
import { loggerFor } from "./logger";

//Resultado de aplicar el estado de servers a un participante (para logs y tests).
//"unchanged": ya tenia el permiso correcto (solo cuando quien llama conoce el actual).
export type TimeoutEnforcement = "muted" | "unmuted" | "unchanged" | "absent" | "skipped";

//Aislamiento temporal de un miembro en voz (CA1/CA2/CA3).
//
//Nunca decide con el payload de un evento: siempre vuelve a consultar check-membership
//del canal y aplica lo que diga servers. Asi da igual si llega un evento viejo, repetido
//o desordenado (por ejemplo, un member.timeout.expired de un aislamiento que ya se
//levanto o se reemplazo por otro mas largo): el resultado es el estado vigente.
//
//- timedOutUntil presente -> canPublish: false (sigue escuchando).
//- timedOutUntil ausente  -> canPublish: true (vence solo o lo levantaron).
//- Sin acceso o sin CONNECT_VOICE (lo expulsaron, banearon, etc.) no se toca nada:
//  de sacarlo de la sala se encargan los eventos membership.revoked / member.banned.
export class MemberTimeoutEnforcer {
  constructor(
    private readonly rooms: VoiceRooms,
    private readonly membership: MembershipClient,
    private readonly log: Logger = loggerFor("member-timeouts")
  ) {}

  //Aplica el estado vigente a ese usuario en todas las salas de canales de voz del servidor
  //donde esta conectado. La fuente es LiveKit (listRooms + listParticipants), no la
  //presencia de Redis: la presencia guarda un solo canal por usuario, depende de que haya
  //llegado el webhook y vive 12 h aunque se pierda un "left"; LiveKit es la verdad de
  //quien esta conectado ahora. Es el mismo criterio que usa membership.revoked.
  //Lanza ante una falla de servers o de LiveKit, para que el evento se reintente.
  async applyInServer(serverId: string, userId: string): Promise<TimeoutEnforcement[]> {
    const rooms = (await this.rooms.listRooms()).filter(
      (room) => room.metadata?.serverId === serverId && channelIdFromRoom(room.name) !== null
    );
    const results: TimeoutEnforcement[] = [];
    for (const room of rooms) {
      const participants = await this.rooms.listParticipants(room.name);
      if (!participants.some((participant) => participant.userId === userId)) continue;
      results.push(await this.applyInRoom(room.name, userId));
    }
    return results;
  }

  //Aplica el estado vigente a un participante de una sala de canal de voz. Lanza si
  //servers no esta disponible o LiveKit falla; ignora canales que ya no existen.
  //`currentCanPublish`: el permiso que ya tiene (lo trae el webhook de LiveKit); si coincide
  //con lo que corresponde no se llama a LiveKit, asi un join normal no genera cambios.
  async applyInRoom(
    room: string,
    userId: string,
    options: { currentCanPublish?: boolean; traceId?: string } = {}
  ): Promise<TimeoutEnforcement> {
    const channelId = channelIdFromRoom(room);
    if (!channelId) return "skipped";

    let access;
    try {
      access = await this.membership.check(channelId, userId, options.traceId);
    } catch (err) {
      //Canal borrado o ids invalidos: no hay nada que ajustar (channel.deleted cierra la sala).
      if (err instanceof NotFoundError || err instanceof BadRequestError) return "skipped";
      throw err;
    }
    if (!access.allowed) return "skipped";
    if (access.permissions !== null && !access.permissions.includes(config.membership.connectPermission)) return "skipped";

    const timedOut = Boolean(access.timedOutUntil);
    if (options.currentCanPublish === !timedOut) return "unchanged";
    const present = await this.rooms.setChannelPublishPermission(room, userId, !timedOut);
    const result: TimeoutEnforcement = !present ? "absent" : timedOut ? "muted" : "unmuted";
    this.log.info({ room, channelId, result, timedOutUntil: access.timedOutUntil ?? null }, "aislamiento aplicado en voz");
    return result;
  }
}
