import { createClient, RedisClientType } from "redis";
import { config } from "./config";
import { Call, CallEndReason, CallStatus, isLive } from "./call-domain";

//Estado de las llamadas privadas. Vive en Redis (no en memoria de la instancia) porque el pedido
//de "iniciar" puede caer en una instancia y el "aceptar" en otra, y el timeout de una llamada sin
//respuesta lo resuelve cualquiera de ellas.
//
//Claves:
//  call:<id>          hash con la llamada (queda un rato despues de terminar, para que los pedidos tardios sean idempotentes)
//  call:user:<id>     id de la llamada en curso de ese usuario: es lo que marca "ocupado" (una llamada a la vez)
//  call:ringing       sorted set id -> vencimiento (ms): lo recorre el barrido para dar por perdidas las no atendidas
//
//Todas las transiciones son scripts Lua: se leen y escriben en un solo paso atomico, asi dos
//instancias (o aceptar y vencer a la vez) nunca dejan la llamada en dos estados.

export type CreateResult = "created" | "caller_busy" | "callee_busy";

export interface CallStore {
  //Crea la llamada en estado ringing y marca a ambos como ocupados. Falla si alguno ya esta en una llamada.
  create(call: Call, ttlSeconds: number): Promise<CreateResult>;
  get(callId: string): Promise<Call | null>;
  //Llamada en curso (sonando o activa) del usuario, o null.
  currentFor(userId: string): Promise<Call | null>;
  //ringing -> active. false si ya no estaba sonando (la termino alguien, o ya la atendieron).
  markActive(callId: string, answeredAt: string, maxDurationSeconds: number): Promise<boolean>;
  //-> ended. Devuelve el estado en que estaba, o null si no existe o ya habia terminado (idempotente:
  //solo UNA llamada a end() "gana" y por lo tanto solo una emite los eventos de fin).
  //`onlyIf`: solo termina si la llamada esta en ese estado (evita que un "vencio" o un "rechazar" tardio
  //pise una llamada que justo se acepto).
  end(callId: string, reason: CallEndReason, endedBy: string | null, endedAt: string, retentionSeconds: number, onlyIf?: CallStatus): Promise<CallStatus | null>;
  //Llamadas que siguen sonando pasado su vencimiento.
  dueRinging(nowMs: number, limit: number): Promise<string[]>;
  ping(): Promise<void>;
}

const keys = {
  call: (id: string) => `call:${id}`,
  user: (userId: string) => `call:user:${userId}`,
  ringing: "call:ringing",
};

const CREATE = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 'caller_busy' end
if redis.call('EXISTS', KEYS[3]) == 1 then return 'callee_busy' end
local fields = {}
for i = 4, #ARGV do fields[#fields + 1] = ARGV[i] end
redis.call('HSET', KEYS[1], unpack(fields))
redis.call('EXPIRE', KEYS[1], ARGV[2])
redis.call('SET', KEYS[2], ARGV[1], 'EX', ARGV[2])
redis.call('SET', KEYS[3], ARGV[1], 'EX', ARGV[2])
redis.call('ZADD', KEYS[4], ARGV[3], ARGV[1])
return 'created'
`;

const MARK_ACTIVE = `
if redis.call('HGET', KEYS[1], 'status') ~= 'ringing' then return 0 end
redis.call('HSET', KEYS[1], 'status', 'active', 'answeredAt', ARGV[2])
redis.call('ZREM', KEYS[4], ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[3])
if redis.call('GET', KEYS[2]) == ARGV[1] then redis.call('EXPIRE', KEYS[2], ARGV[3]) end
if redis.call('GET', KEYS[3]) == ARGV[1] then redis.call('EXPIRE', KEYS[3], ARGV[3]) end
return 1
`;

//Libera a cada usuario SOLO si su marca todavia apunta a esta llamada (no pisa una llamada nueva).
const END = `
local status = redis.call('HGET', KEYS[1], 'status')
if (not status) or status == 'ended' then return '' end
if ARGV[6] ~= '' and status ~= ARGV[6] then return '' end
redis.call('HSET', KEYS[1], 'status', 'ended', 'endReason', ARGV[2], 'endedBy', ARGV[3], 'endedAt', ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
if redis.call('GET', KEYS[2]) == ARGV[1] then redis.call('DEL', KEYS[2]) end
if redis.call('GET', KEYS[3]) == ARGV[1] then redis.call('DEL', KEYS[3]) end
redis.call('ZREM', KEYS[4], ARGV[1])
return status
`;

const toHash = (call: Call): string[] => [
  "id", call.id,
  "conversationId", call.conversationId,
  "callerId", call.callerId,
  "calleeId", call.calleeId,
  "status", call.status,
  "createdAt", call.createdAt,
  "expiresAt", call.expiresAt,
  "answeredAt", call.answeredAt ?? "",
  "endedAt", call.endedAt ?? "",
  "endReason", call.endReason ?? "",
  "endedBy", call.endedBy ?? "",
  "callerName", call.callerName,
  "callerAvatarUrl", call.callerAvatarUrl ?? "",
];

const fromHash = (h: Record<string, string>): Call | null => {
  if (!h.id || !h.status) return null;
  return {
    id: h.id,
    conversationId: h.conversationId,
    callerId: h.callerId,
    calleeId: h.calleeId,
    status: h.status as CallStatus,
    createdAt: h.createdAt,
    expiresAt: h.expiresAt,
    answeredAt: h.answeredAt || null,
    endedAt: h.endedAt || null,
    endReason: (h.endReason || null) as CallEndReason | null,
    endedBy: h.endedBy || null,
    callerName: h.callerName,
    callerAvatarUrl: h.callerAvatarUrl || null,
  };
};

export class RedisCallStore implements CallStore {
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

  async create(call: Call, ttlSeconds: number): Promise<CreateResult> {
    const redis = await this.ready();
    const result = await redis.eval(CREATE, {
      keys: [keys.call(call.id), keys.user(call.callerId), keys.user(call.calleeId), keys.ringing],
      arguments: [call.id, String(ttlSeconds), String(Date.parse(call.expiresAt)), ...toHash(call)],
    });
    return result as CreateResult;
  }

  async get(callId: string): Promise<Call | null> {
    const hash = await (await this.ready()).hGetAll(keys.call(callId));
    return fromHash(hash);
  }

  async currentFor(userId: string): Promise<Call | null> {
    const redis = await this.ready();
    const callId = await redis.get(keys.user(userId));
    if (!callId) return null;
    const call = await this.get(callId);
    return call && isLive(call) ? call : null;
  }

  async markActive(callId: string, answeredAt: string, maxDurationSeconds: number): Promise<boolean> {
    const call = await this.get(callId);
    if (!call) return false;
    const result = await (await this.ready()).eval(MARK_ACTIVE, {
      keys: [keys.call(callId), keys.user(call.callerId), keys.user(call.calleeId), keys.ringing],
      arguments: [callId, answeredAt, String(maxDurationSeconds)],
    });
    return result === 1;
  }

  async end(callId: string, reason: CallEndReason, endedBy: string | null, endedAt: string, retentionSeconds: number, onlyIf?: CallStatus): Promise<CallStatus | null> {
    const call = await this.get(callId);
    if (!call) return null;
    const result = await (await this.ready()).eval(END, {
      keys: [keys.call(callId), keys.user(call.callerId), keys.user(call.calleeId), keys.ringing],
      arguments: [callId, reason, endedBy ?? "", endedAt, String(retentionSeconds), onlyIf ?? ""],
    });
    return result === "" ? null : (result as CallStatus);
  }

  async dueRinging(nowMs: number, limit: number): Promise<string[]> {
    return (await this.ready()).zRangeByScore(keys.ringing, "-inf", nowMs, { LIMIT: { offset: 0, count: limit } });
  }

  async ping(): Promise<void> {
    await (await this.ready()).ping();
  }

  async close() {
    if (this.client.isOpen) await this.client.quit();
  }
}

//Implementacion en memoria: mismas reglas que los scripts, para tests y para correr sin Redis.
export class InMemoryCallStore implements CallStore {
  private readonly calls = new Map<string, Call>();
  private readonly byUser = new Map<string, string>();

  async create(call: Call): Promise<CreateResult> {
    if (this.byUser.has(call.callerId)) return "caller_busy";
    if (this.byUser.has(call.calleeId)) return "callee_busy";
    this.calls.set(call.id, { ...call });
    this.byUser.set(call.callerId, call.id);
    this.byUser.set(call.calleeId, call.id);
    return "created";
  }

  async get(callId: string) {
    const call = this.calls.get(callId);
    return call ? { ...call } : null;
  }

  async currentFor(userId: string) {
    const id = this.byUser.get(userId);
    const call = id ? this.calls.get(id) : undefined;
    return call && isLive(call) ? { ...call } : null;
  }

  async markActive(callId: string, answeredAt: string) {
    const call = this.calls.get(callId);
    if (!call || call.status !== "ringing") return false;
    call.status = "active";
    call.answeredAt = answeredAt;
    return true;
  }

  async end(callId: string, reason: CallEndReason, endedBy: string | null, endedAt: string, _retention?: number, onlyIf?: CallStatus) {
    const call = this.calls.get(callId);
    if (!call || call.status === "ended") return null;
    if (onlyIf && call.status !== onlyIf) return null;
    const previous = call.status;
    call.status = "ended";
    call.endReason = reason;
    call.endedBy = endedBy;
    call.endedAt = endedAt;
    for (const userId of [call.callerId, call.calleeId]) if (this.byUser.get(userId) === callId) this.byUser.delete(userId);
    return previous;
  }

  async dueRinging(nowMs: number, limit: number) {
    return [...this.calls.values()]
      .filter((call) => call.status === "ringing" && Date.parse(call.expiresAt) <= nowMs)
      .slice(0, limit)
      .map((call) => call.id);
  }

  async ping() {
    /* siempre disponible */
  }
}
