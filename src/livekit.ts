import { AccessToken, ParticipantInfo, RoomServiceClient, TrackSource, TrackType, TwirpError } from "livekit-server-sdk";
import { config } from "./config";
import { CallRoomMetadata, parseRoomMetadata, RoomMetadata, VoiceParticipant } from "./domain";

//Todo lo que el dominio necesita del SFU, detras de una interfaz. Asi el resto
//del servicio (y los tests) no dependen de LiveKit, y cambiar a otro SFU
//seria reescribir solo este archivo.
export interface IssueTokenParams {
  room: string;
  identity: string;
  name: string;
  avatarUrl: string | null;
  //Que puede publicar quien se conecta. Por defecto lo de un canal de voz (microfono, camara y
  //pantalla); una llamada privada es solo de voz y pide unicamente el microfono.
  sources?: TrackSource[];
}

//Metadata con la que se crea una sala: la de un canal de voz o la de una llamada privada.
export type RoomCreateMetadata = RoomMetadata | CallRoomMetadata;

//Opciones al crear una sala. Una sala de llamada vacia se cierra antes que la de un canal.
export interface EnsureRoomOptions {
  emptyTimeoutSeconds?: number;
}

export interface VoiceRooms {
  ensureRoom(name: string, metadata: RoomCreateMetadata, options?: EnsureRoomOptions): Promise<void>;
  issueToken(params: IssueTokenParams): Promise<string>;
  removeParticipant(room: string, identity: string): Promise<void>;
  listParticipants(room: string): Promise<VoiceParticipant[]>;
  listRooms(): Promise<{ name: string; metadata: RoomMetadata | null }[]>;
  deleteRoom(room: string): Promise<void>;
  ping(): Promise<void>;
}

const isNotFound = (err: unknown) => err instanceof TwirpError && err.code === "not_found";

export function participantFromInfo(info: ParticipantInfo): VoiceParticipant {
  const mic = info.tracks.filter((t) => t.type === TrackType.AUDIO && t.source === TrackSource.MICROPHONE);
  //Sin pista de microfono publicada (ej: permiso denegado) tambien cuenta como silenciado
  const muted = mic.length === 0 ? true : mic.every((t) => t.muted);
  const streaming = info.tracks.some((t) => t.source === TrackSource.SCREEN_SHARE);

  let avatarUrl: string | null = null;
  try {
    const meta = JSON.parse(info.metadata || "{}") as { avatarUrl?: unknown };
    if (typeof meta.avatarUrl === "string") avatarUrl = meta.avatarUrl;
  } catch {
    /* metadata de terceros: si no es JSON, se ignora */
  }

  const joinedMs = info.joinedAtMs > 0n ? Number(info.joinedAtMs) : Number(info.joinedAt) * 1000;
  return {
    userId: info.identity,
    name: info.name || "Usuario",
    avatarUrl,
    muted,
    streaming,
    joinedAt: new Date(joinedMs).toISOString(),
  };
}

export class LiveKitRooms implements VoiceRooms {
  private readonly client = new RoomServiceClient(config.livekit.apiUrl, config.livekit.apiKey, config.livekit.apiSecret);

  async ensureRoom(name: string, metadata: RoomCreateMetadata, options: EnsureRoomOptions = {}): Promise<void> {
    //createRoom es idempotente: si la sala ya existe devuelve la existente.
    await this.client.createRoom({
      name,
      emptyTimeout: options.emptyTimeoutSeconds ?? config.livekit.emptyTimeoutSeconds,
      metadata: JSON.stringify(metadata),
    });
  }

  async issueToken({ room, identity, name, avatarUrl, sources }: IssueTokenParams): Promise<string> {
    const token = new AccessToken(config.livekit.apiKey, config.livekit.apiSecret, {
      identity,
      name,
      ttl: config.livekit.tokenTtlSeconds,
      //El avatar viaja en la metadata del participante, firmada por el servidor:
      //el cliente no puede falsificar quien aparece en la lista.
      metadata: JSON.stringify({ avatarUrl }),
    });
    token.addGrant({
      room,
      roomJoin: true,
      canSubscribe: true,
      canPublish: true,
      //Microfono, camara y pantalla compartida (con su audio, ej. una pestaña con sonido).
      canPublishSources: sources ?? [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO],
      canPublishData: false,
    });
    return token.toJwt();
  }

  async removeParticipant(room: string, identity: string): Promise<void> {
    try {
      await this.client.removeParticipant(room, identity);
    } catch (err) {
      if (!isNotFound(err)) throw err; // idempotente: ya no estaba
    }
  }

  async listParticipants(room: string): Promise<VoiceParticipant[]> {
    try {
      return (await this.client.listParticipants(room)).map(participantFromInfo);
    } catch (err) {
      if (isNotFound(err)) return [];
      throw err;
    }
  }

  async listRooms() {
    const rooms = await this.client.listRooms();
    return rooms.map((r) => ({ name: r.name, metadata: parseRoomMetadata(r.metadata) }));
  }

  async deleteRoom(room: string): Promise<void> {
    try {
      await this.client.deleteRoom(room);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  async ping(): Promise<void> {
    await this.client.listRooms();
  }
}
