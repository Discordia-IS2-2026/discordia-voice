export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Una sala de LiveKit por canal de voz. El prefijo evita colisiones si mas
// adelante la misma cuenta de LiveKit se usa para llamadas privadas (dm:<id>).
const ROOM_PREFIX = "voice:";
export const roomName = (channelId: string) => `${ROOM_PREFIX}${channelId}`;
export const channelIdFromRoom = (room: string): string | null =>
  room.startsWith(ROOM_PREFIX) && UUID_RE.test(room.slice(ROOM_PREFIX.length)) ? room.slice(ROOM_PREFIX.length) : null;

//Llamadas privadas 1 a 1: una sala de LiveKit por llamada, con otro prefijo para que nunca
//se confunda con la sala de un canal de voz (los webhooks se rutean por este prefijo).
const CALL_ROOM_PREFIX = "dm:";
export const callRoomName = (callId: string) => `${CALL_ROOM_PREFIX}${callId}`;
export const callIdFromRoom = (room: string): string | null =>
  room.startsWith(CALL_ROOM_PREFIX) && UUID_RE.test(room.slice(CALL_ROOM_PREFIX.length)) ? room.slice(CALL_ROOM_PREFIX.length) : null;

export interface VoiceParticipant {
  userId: string;
  name: string;
  avatarUrl: string | null;
  muted: boolean;
  //Esta compartiendo pantalla (tiene publicada una pista SCREEN_SHARE)
  streaming: boolean;
  joinedAt: string; // ISO-8601
}

// Metadata que guardamos en la sala al crearla: sirve para que los eventos del
// servidor (ban, eliminacion, suspension) puedan ubicar las salas de un server.
export interface RoomMetadata {
  serverId: string | null;
  channelId: string;
}

//Metadata de la sala de una llamada privada. No tiene serverId: las llamadas no pertenecen a ningun servidor,
//asi que los eventos de servers (ban, suspension) nunca las tocan.
export interface CallRoomMetadata {
  kind: "call";
  callId: string;
}

export const parseRoomMetadata = (raw: string | undefined): RoomMetadata | null => {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<RoomMetadata>;
    if (typeof value.channelId !== "string") return null;
    return { serverId: typeof value.serverId === "string" ? value.serverId : null, channelId: value.channelId };
  } catch {
    return null;
  }
};
