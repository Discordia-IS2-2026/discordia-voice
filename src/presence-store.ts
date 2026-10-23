import { createClient, RedisClientType } from "redis";
import { config } from "./config";

// Estado efimero de voz. NO es la fuente de verdad de "quien esta conectado"
// (esa es LiveKit); guarda solo dos cosas derivadas:
//  1. a que canal esta conectado cada usuario  -> para el cambio de canal (CA3)
//  2. que webhooks ya procesamos               -> idempotencia ante reintentos
export interface PresenceStore {
  getCurrent(userId: string): Promise<string | null>;
  setCurrent(userId: string, channelId: string): Promise<void>;
  clearIfCurrent(userId: string, channelId: string): Promise<void>;
  claimEvent(eventId: string): Promise<boolean>;
  releaseEvent(eventId: string): Promise<void>;
  ping(): Promise<void>;
}

const USER_TTL_SECONDS = 12 * 3600; // red de seguridad si se pierde un webhook de "left"
const EVENT_TTL_SECONDS = 3600;

// Borra la clave solo si todavia apunta a ese canal. Atomico: evita que el
// "left" tardio del canal viejo borre el "joined" del canal nuevo.
const CLEAR_IF_CURRENT = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

export class RedisPresenceStore implements PresenceStore {
  private readonly client: RedisClientType;
  private connecting: Promise<unknown> | null = null;

  constructor(url = config.redisUrl) {
    this.client = createClient({ url, socket: { reconnectStrategy: (r) => Math.min(r * 200, 3000) } }) as RedisClientType;
    this.client.on("error", () => undefined); // los errores se reflejan en /readyz, no tumban el proceso
  }

  private async ready(): Promise<RedisClientType> {
    if (!this.client.isOpen) this.connecting ??= this.client.connect().finally(() => (this.connecting = null));
    if (this.connecting) await this.connecting;
    return this.client;
  }

  async getCurrent(userId: string) {
    return (await this.ready()).get(`voice:user:${userId}`);
  }
  async setCurrent(userId: string, channelId: string) {
    await (await this.ready()).set(`voice:user:${userId}`, channelId, { EX: USER_TTL_SECONDS });
  }
  async clearIfCurrent(userId: string, channelId: string) {
    await (await this.ready()).eval(CLEAR_IF_CURRENT, { keys: [`voice:user:${userId}`], arguments: [channelId] });
  }
  async claimEvent(eventId: string) {
    const res = await (await this.ready()).set(`voice:event:${eventId}`, "1", { NX: true, EX: EVENT_TTL_SECONDS });
    return res === "OK";
  }
  async releaseEvent(eventId: string) {
    await (await this.ready()).del(`voice:event:${eventId}`);
  }
  async ping() {
    await (await this.ready()).ping();
  }
  async close() {
    if (this.client.isOpen) await this.client.quit();
  }
}

// Implementacion en memoria: para tests y para correr sin Redis en desarrollo.
export class InMemoryPresenceStore implements PresenceStore {
  private readonly users = new Map<string, string>();
  private readonly events = new Set<string>();

  async getCurrent(userId: string) {
    return this.users.get(userId) ?? null;
  }
  async setCurrent(userId: string, channelId: string) {
    this.users.set(userId, channelId);
  }
  async clearIfCurrent(userId: string, channelId: string) {
    if (this.users.get(userId) === channelId) this.users.delete(userId);
  }
  async claimEvent(eventId: string) {
    if (this.events.has(eventId)) return false;
    this.events.add(eventId);
    return true;
  }
  async releaseEvent(eventId: string) {
    this.events.delete(eventId);
  }
  async ping() {
    /* siempre disponible */
  }
}
