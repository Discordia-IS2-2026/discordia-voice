import { ChannelAccess, MembershipClient } from "../src/clients/membership";
import { Profile, ProfileClient } from "../src/clients/profile";
import { CallRoomMetadata, RoomMetadata, VoiceParticipant } from "../src/domain";
import { IssueTokenParams, VoiceRooms } from "../src/livekit";

export const CHANNEL = "11111111-1111-4111-8111-111111111111";
export const CHANNEL_2 = "33333333-3333-4333-8333-333333333333";
export const USER = "22222222-2222-4222-8222-222222222222";
export const SERVER = "44444444-4444-4444-8444-444444444444";

export class FakeMembership implements MembershipClient {
  access: ChannelAccess | Error = { allowed: true, serverId: SERVER, channelType: "VOICE", permissions: ["CONNECT_VOICE"] };
  calls: { channelId: string; userId: string }[] = [];
  async check(channelId: string, userId: string) {
    this.calls.push({ channelId, userId });
    if (this.access instanceof Error) throw this.access;
    return this.access;
  }
}

export class FakeProfiles implements ProfileClient {
  profile: Profile | null = { name: "Ana", avatarUrl: "http://x/a.png" };
  async fetch() {
    return this.profile;
  }
}

export class FakeRooms implements VoiceRooms {
  rooms = new Map<string, { metadata: RoomMetadata | CallRoomMetadata | null; participants: Map<string, VoiceParticipant> }>();
  removed: { room: string; identity: string }[] = [];
  deleted: string[] = [];
  issued: IssueTokenParams[] = [];
  //Llamadas a setChannelPublishPermission que encontraron al participante.
  permissions: { room: string; identity: string; canPublish: boolean }[] = [];
  failEnsure = false;
  failRemove = false;
  failPermission = false;

  async ensureRoom(name: string, metadata: RoomMetadata | CallRoomMetadata) {
    if (this.failEnsure) throw new Error("livekit down");
    if (!this.rooms.has(name)) this.rooms.set(name, { metadata, participants: new Map() });
  }
  async issueToken(params: IssueTokenParams) {
    this.issued.push(params);
    return `token:${params.room}:${params.identity}`;
  }
  async removeParticipant(room: string, identity: string) {
    if (this.failRemove) throw new Error("livekit down");
    this.removed.push({ room, identity });
    this.rooms.get(room)?.participants.delete(identity);
  }
  async setChannelPublishPermission(room: string, identity: string, canPublish: boolean) {
    if (this.failPermission) throw new Error("livekit down");
    if (!this.rooms.get(room)?.participants.has(identity)) return false;
    this.permissions.push({ room, identity, canPublish });
    return true;
  }
  async listParticipants(room: string) {
    return [...(this.rooms.get(room)?.participants.values() ?? [])];
  }
  async listRooms() {
    return [...this.rooms.entries()].map(([name, r]) => ({ name, metadata: r.metadata as RoomMetadata | null }));
  }
  async deleteRoom(room: string) {
    this.deleted.push(room);
    this.rooms.delete(room);
  }
  async ping() {
    /* ok */
  }
  addParticipant(room: string, p: Partial<VoiceParticipant> & { userId: string }, metadata: RoomMetadata | null = null) {
    if (!this.rooms.has(room)) this.rooms.set(room, { metadata, participants: new Map() });
    this.rooms.get(room)!.participants.set(p.userId, { name: "Ana", avatarUrl: null, muted: false, streaming: false, joinedAt: new Date().toISOString(), ...p });
  }
}

import type { DirectAccessClient } from "../src/clients/direct";

export const PEER = "55555555-5555-4555-8555-555555555555";
export const CONVERSATION = "66666666-6666-4666-8666-666666666666";

export class FakeDirect implements DirectAccessClient {
  peerId = PEER;
  error: Error | null = null;
  calls: { conversationId: string; userId: string }[] = [];
  async resolvePeer(_token: string, conversationId: string, userId: string) {
    this.calls.push({ conversationId, userId });
    if (this.error) throw this.error;
    return { peerId: userId === PEER ? USER : this.peerId };
  }
}
