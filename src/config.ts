//Configuracion -> variables de entorno
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} no está definido`);
  return value;
}

export const config = {
  serviceName: "discordia-voice",
  port: Number(process.env.PORT ?? 4040),
  logLevel: process.env.LOG_LEVEL ?? "info",

  //Mismo secreto que discordia-users y discordia-gateway.
  //Este servicio tambien verifica el JWT: no depende del header x-user-id, asi
  //sigue siendo seguro aunque en la nube quede expuesto publicamente.
  jwtSecret: required("JWT_SECRET"),

  //discordia-servers: autorizacion de acceso a un canal (check-membership).
  serversServiceUrl: (process.env.SERVERS_SERVICE_URL ?? "http://localhost:4020").replace(/\/$/, ""),
  //discordia-users: solo para mostrar nombre y avatar en la lista de participantes.
  usersServiceUrl: (process.env.USERS_SERVICE_URL ?? "http://localhost:8000").replace(/\/$/, ""),
  profileTimeoutMs: Number(process.env.PROFILE_TIMEOUT_MS ?? 1500),

  //Llamadas privadas: voz le pregunta a messaging (via el gateway, con el JWT del propio usuario)
  //si existe la conversacion directa y si hay un bloqueo. Asi no hace falta un endpoint interno
  //nuevo ni duplicar las reglas de mensajes directos.
  directApiUrl: (process.env.DIRECT_API_URL ?? "http://localhost:3000").replace(/\/$/, ""),
  directTimeoutMs: Number(process.env.DIRECT_TIMEOUT_MS ?? 2000),
  directMaxAttempts: Number(process.env.DIRECT_MAX_ATTEMPTS ?? 2),

  calls: {
    //Cuanto suena antes de darla por no atendida (CA3: "no responde").
    ringTimeoutSeconds: Number(process.env.CALL_RING_TIMEOUT_SECONDS ?? 30),
    //Tope de duracion: red de seguridad si se pierde el aviso de fin (la clave de Redis vence sola).
    maxDurationSeconds: Number(process.env.CALL_MAX_DURATION_SECONDS ?? 4 * 3600),
    //Cada cuanto cada instancia revisa las llamadas que vencieron sin respuesta.
    sweepIntervalMs: Number(process.env.CALL_SWEEP_INTERVAL_MS ?? 5000),
    //Una sala de llamada que queda vacia se cierra pronto.
    roomEmptyTimeoutSeconds: Number(process.env.CALL_ROOM_EMPTY_TIMEOUT_SECONDS ?? 30),
  },

  //Presencia: mapeo usuario -> canal actual. Es estado efimero (se reconstruye desde LiveKit)
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",

  livekit: {
    //URL que usa este  servicio para hablarle a la API de LiveKit
    apiUrl: required("LIVEKIT_API_URL"),
    //URL que usa el cliente para conectarse por WebRTC
    publicUrl: required("LIVEKIT_PUBLIC_URL"),
    apiKey: required("LIVEKIT_API_KEY"),
    apiSecret: required("LIVEKIT_API_SECRET"),
    //El token solo hace falta para conectar; una vez dentro, LiveKit renueva la sesion solo.
    tokenTtlSeconds: Number(process.env.LIVEKIT_TOKEN_TTL_SECONDS ?? 300),
    //Segundos que una sala vacia sigue abierta antes de que LiveKit la elimine.
    emptyTimeoutSeconds: Number(process.env.LIVEKIT_EMPTY_TIMEOUT_SECONDS ?? 60),
  },

  //Origenes permitidos si un navegador se conecta directo al servicio (sin gateway).
  corsAllowedOrigins: (process.env.CORS_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean),

  rabbitmq: {
    url: process.env.RABBITMQ_URL ?? "amqp://guest:guest@localhost:5672",
    //Exchange topic durable propio de voz. Routing key = tipo de evento.
    exchange: process.env.RABBITMQ_VOICE_EXCHANGE ?? "discordia.voice",
    //Exchange donde discordia-servers publica sus eventos de dominio.
    serversExchange: process.env.RABBITMQ_SERVERS_EXCHANGE ?? "discordia.servers",
  },

  //Opcional para la nube: si esta definido, solo se aceptan
  //requests que traigan este valor en x-internal-token (lo agrega el gateway).
  internalServiceToken: process.env.INTERNAL_SERVICE_TOKEN || undefined,

  membership: {
    timeoutMs: Number(process.env.MEMBERSHIP_TIMEOUT_MS ?? 2000),
    maxAttempts: Number(process.env.MEMBERSHIP_MAX_ATTEMPTS ?? 3),
    //Cuando publiquen check-membership v2 (tipo de canal + permisos), se
    //activa para rechazar si la respuesta sigue siendo v1.
    requireContractV2: (process.env.VOICE_REQUIRE_CONTRACT_V2 ?? "false") === "true",
    //Nombre del permiso de "conectar a voz" segun el contrato de permisos
    connectPermission: process.env.VOICE_CONNECT_PERMISSION ?? "CONNECT_VOICE",
  },
};
