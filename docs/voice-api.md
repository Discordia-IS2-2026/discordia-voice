# Contrato — API de voz (vía gateway)

Auth: `Authorization: Bearer <access token>`. Errores: `{ "detail": string, "code": string }`.

| Ruta | Éxito | Errores |
|---|---|---|
| `POST /voice/channels/{id}/join` | `200 { url, token, room, identity, expiresInSeconds, channel:{id,serverId}, timedOutUntil }` | `400 invalid_channel_id / not_voice_channel` · `401` · `403 forbidden / missing_connect_permission` · `404` · `503` |
| `POST /voice/channels/{id}/leave` | `204` (idempotente) | `401` · `503` |
| `GET /voice/channels/{id}/participants` | `200 { channelId, participants:[{userId,name,avatarUrl,muted,streaming,joinedAt}] }` | `401` · `403` · `404` · `503` |

`token` es un JWT de LiveKit (identidad = `userId`, puede publicar micrófono, cámara y pantalla compartida con su audio, TTL 300 s, solo sirve para conectar).

**Aislamiento temporal.** Si servers informa un aislamiento vigente, el miembro igual
puede entrar, pero como oyente:

- `timedOutUntil` es la fecha ISO en que termina el aislamiento; si no está aislado
  viene `null`.
- El token se emite con `canPublish: false` (sigue con `canSubscribe: true`).
- Si lo aíslan o lo liberan cuando ya está conectado, voz cambia sus permisos en
  LiveKit con `updateParticipant`. LiveKit despublica sus pistas y el cliente
  recibe `RoomEvent.ParticipantPermissionsChanged` con
  `localParticipant.permissions.canPublish` actualizado.
- Al entrar también se revisa el estado, por si el token se pidió antes de un
  cambio.
**Socket de presencia**: Socket.IO, `path=/voice-socket`, `transports=['websocket']`. Handshake: `auth:{token}` (JWT de
acceso) y `?token=` para el gateway. Cliente→servidor `presence:subscribe {channelIds:[≤50 uuid]}` con ack
`{channels:{id:Participant[]}, denied:[], unavailable:[]}`; `presence:unsubscribe`. Servidor→cliente `voice:joined` /
`voice:left` `{eventId,occurredAt,serverId,channelId,userId,name,avatarUrl}`, y `voice:stream_started` /
`voice:stream_stopped` (mismo payload) cuando alguien empieza o deja de compartir pantalla: el participante del
snapshot trae `streaming` y estos deltas lo actualizan. Al reconectar hay que re-suscribirse.
**Speaking**: viene del SFU en el cliente (`RoomEvent.ActiveSpeakersChanged`), no pasa por este servicio. Web y mobile ya lo resaltan (aro verde en el avatar) vía `speaking` del contexto de voz.

## Llamadas de voz privadas (1 a 1)

Se inician desde una conversación directa. Una persona está como mucho en **una** llamada a la vez.
Auth y formato de errores iguales a los de arriba. Estados: `ringing → active → ended`.

| Ruta | Quién | Éxito | Errores |
|---|---|---|---|
| `POST /voice/calls` body `{ conversationId }` | quien llama | `201 { call, access:{url,token,room,identity,expiresInSeconds} }` | `400 invalid_conversationId` · `403 forbidden / call_blocked` · `404` · `409 caller_busy / callee_busy` · `503` |
| `POST /voice/calls/{id}/accept` | destinatario | `200 { call, access }` (idempotente) | `403 not_callee` · `404` · `409 call_ended` |
| `POST /voice/calls/{id}/reject` | destinatario | `200 { call }` (idempotente) | `403 not_callee` · `404` · `409 call_active` |
| `POST /voice/calls/{id}/end` | cualquiera de los dos | `200 { call }` (idempotente; mientras suena = cancelar) | `403 not_participant` · `404` |
| `POST /voice/calls/{id}/access` | cualquiera de los dos | `200 { call, access }` token nuevo (recarga de página) | `403` · `404` · `409 call_unavailable` |
| `GET /voice/calls/current` | cualquiera | `200 { call \| null }` | `401` |

`call`: `{ id, conversationId, callerId, calleeId, status, createdAt, expiresAt, answeredAt, endedAt, endReason, endedBy, caller:{name,avatarUrl} }`.
`endReason`: `rejected` · `missed` (nadie atendió en `CALL_RING_TIMEOUT_SECONDS`) · `cancelled` · `hangup` · `disconnected` · `error`.
El token de una llamada permite publicar micrófono, cámara y pantalla compartida (incluido el audio de la pantalla). La autorización (la conversación es tuya, no hay bloqueo) la resuelve `discordia-messaging` por el gateway con tu JWT y **falla cerrada**.

**Socket** (`/voice-socket`, el mismo): cada conexión entra a una sala personal y recibe, sin suscribirse a nada:
`call:incoming {eventId,occurredAt,callId,conversationId,callerId,calleeId,caller,expiresAt}` (solo el destinatario),
`call:accepted {…,answeredAt}` y `call:ended {…,reason,endedBy,endedAt}` (ambos). Si el socket estuvo caído, `GET /voice/calls/current` recupera el estado.
