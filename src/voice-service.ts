import type { Logger } from "pino";
import { config } from "./config";
import { roomName, RoomMetadata } from "./domain";
import { BadRequestError, ForbiddenError, UpstreamUnavailableError } from "./errors";
import type { MembershipClient, ChannelAccess } from "./clients/membership";
import type { ProfileClient } from "./clients/profile";
import type { PresenceStore } from "./presence-store";
import type { VoiceRooms } from "./livekit";

export interface JoinResult {
  url: string;
  token: string;
  room: string;
  identity: string;
  expiresInSeconds: number;
  channel: { id: string; serverId: string | null };
  //Fin del aislamiento temporal, si el miembro esta aislado: entra como oyente (token sin
  //canPublish) y el cliente puede mostrar "Aislado hasta HH:MM". null si puede hablar.
  timedOutUntil: string | null;
}

export interface VoiceServiceDeps {
  membership: MembershipClient;
  profiles: ProfileClient;
  rooms: VoiceRooms;
  presence: PresenceStore;
}

export class VoiceService {
  constructor(private readonly deps: VoiceServiceDeps) {}

  //Autorizacion de acceso a un canal de voz
  //- "connect": para unirse. Exige ademas el permiso de conectar a voz
  //- "view": para ver quien esta conectado. Alcanza con tener acceso al canal
  //("participantes de cada canal de voz al que tiene acceso")
  async authorize(
    channelId: string,
    userId: string,
    traceId: string | undefined,
    log: Logger,
    mode: "connect" | "view" = "connect"
  ): Promise<ChannelAccess> {
    const access = await this.deps.membership.check(channelId, userId, traceId);

    if (!access.allowed) throw new ForbiddenError("No tenés acceso a este canal de voz", "forbidden");

    if (access.channelType !== null && access.channelType !== "VOICE") {
      throw new BadRequestError("El canal no es un canal de voz", "not_voice_channel");
    }
    if (access.channelType === null) {
      if (config.membership.requireContractV2) {
        throw new UpstreamUnavailableError("discordia-servers todavía no expone check-membership v2");
      }
      log.warn({ channelId }, "check-membership v1: no se puede verificar que el canal sea de voz");
    }
    //Permiso de "conectar a voz"
    //Con v1 no viene la lista: alcanza con ser miembro. Con v2, es obligatorio
    if (mode === "connect" && access.permissions !== null && !access.permissions.includes(config.membership.connectPermission)) {
      throw new ForbiddenError("No tenés permiso para conectarte a este canal de voz", "missing_connect_permission");
    }
    return access;
  }

  async join(params: {
    channelId: string;
    userId: string;
    //Cuenta de servicio: puede estar en varios canales a la vez (ej. el bot de musica, uno por servidor)
    isBot?: boolean;
    accessToken: string;
    traceId?: string;
    log: Logger;
  }): Promise<JoinResult> {
    const { channelId, userId, isBot = false, accessToken, traceId, log } = params;
    const { rooms, presence, profiles } = this.deps;

    const access = await this.authorize(channelId, userId, traceId, log);
    const profile = await profiles.fetch(accessToken, traceId);

    //Cambio de canal: si el usuario ya esta en otro canal de voz, lo
    //desconectamos del primero antes de darle acceso al segundo. Se hace en el
    //servidor (no solo en el cliente) para cubrir tambien dos dispositivos.
    //Un bot no cambia de canal: suma uno mas (no tiene canal actual en la presencia).
    const current = isBot ? null : await presence.getCurrent(userId);
    if (current && current !== channelId) {
      try {
        await rooms.removeParticipant(roomName(current), userId);
        log.info({ from: current, to: channelId }, "cambio de canal de voz: desconectado del anterior");
      } catch (err) {
        //No bloquea el join: si el SFU no responde, el webhook de "left" limpiara el estado
        log.warn({ err, from: current }, "no se pudo desconectar del canal anterior");
      }
    }

    const room = roomName(channelId);
    const metadata: RoomMetadata = { serverId: access.serverId, channelId };
    try {
      await rooms.ensureRoom(room, metadata);
    } catch (err) {
      log.error({ err }, "no se pudo crear/verificar la sala en el SFU");
      throw new UpstreamUnavailableError("El servicio de voz no está disponible");
    }

    //Aislamiento temporal: puede entrar y escuchar, pero no publicar. Si lo aislan o lo
    //liberan ya conectado, lo ajusta MemberTimeoutEnforcer (evento de servers / webhook).
    const timedOutUntil = access.timedOutUntil ?? null;
    const token = await rooms.issueToken({
      room,
      identity: userId,
      name: profile?.name ?? "Usuario",
      avatarUrl: profile?.avatarUrl ?? null,
      canPublish: timedOutUntil === null,
      bot: isBot,
    });

    log.info({ channelId, serverId: access.serverId, timedOut: timedOutUntil !== null, bot: isBot }, "token de voz emitido");
    return {
      url: config.livekit.publicUrl,
      token,
      room,
      identity: userId,
      expiresInSeconds: config.livekit.tokenTtlSeconds,
      channel: { id: channelId, serverId: access.serverId },
      timedOutUntil,
    };
  }

  //Idempotente: salir de un canal donde ya no estas no es un error. El cliente
  //tambien se desconecta por su cuenta; esto garantiza la desconexion aunque
  //el cliente falle. El evento voice.left lo emite el webhook.
  async leave(channelId: string, userId: string, log: Logger): Promise<void> {
    try {
      await this.deps.rooms.removeParticipant(roomName(channelId), userId);
    } catch (err) {
      log.error({ err, channelId }, "no se pudo desconectar al participante");
      throw new UpstreamUnavailableError("El servicio de voz no está disponible");
    }
    log.info({ channelId }, "participante desconectado de voz");
  }

  async participants(channelId: string, userId: string, traceId: string | undefined, log: Logger) {
    await this.authorize(channelId, userId, traceId, log, "view");
    return this.snapshot(channelId);
  }

  //Snapshot sin autorizar: quien lo llama ya autorizo (REST o suscripcion por socket)
  snapshot(channelId: string) {
    return this.deps.rooms.listParticipants(roomName(channelId));
  }
}
