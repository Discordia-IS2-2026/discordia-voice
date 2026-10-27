# Contrato — API de voz (vía gateway)

Auth: `Authorization: Bearer <access token>`. Errores: `{ "detail": string, "code": string }`.

| Ruta | Éxito | Errores |
|---|---|---|
| `POST /voice/channels/{id}/join` | `200 { url, token, room, identity, expiresInSeconds, channel:{id,serverId} }` | `400 invalid_channel_id / not_voice_channel` · `401` · `403 forbidden / missing_connect_permission` · `404` · `503` |
| `POST /voice/channels/{id}/leave` | `204` (idempotente) | `401` · `503` |
| `GET /voice/channels/{id}/participants` | `200 { channelId, participants:[{userId,name,avatarUrl,muted,streaming,joinedAt}] }` | `401` · `403` · `404` · `503` |

`token` es un JWT de LiveKit (identidad = `userId`, puede publicar micrófono, cámara y pantalla compartida con su audio, TTL 300 s, solo sirve para conectar).
**Socket de presencia**: Socket.IO, `path=/voice-socket`, `transports=['websocket']`. Handshake: `auth:{token}` (JWT de
acceso) y `?token=` para el gateway. Cliente→servidor `presence:subscribe {channelIds:[≤50 uuid]}` con ack
`{channels:{id:Participant[]}, denied:[], unavailable:[]}`; `presence:unsubscribe`. Servidor→cliente `voice:joined` /
`voice:left` `{eventId,occurredAt,serverId,channelId,userId,name,avatarUrl}`, y `voice:stream_started` /
`voice:stream_stopped` (mismo payload) cuando alguien empieza o deja de compartir pantalla: el participante del
snapshot trae `streaming` y estos deltas lo actualizan. Al reconectar hay que re-suscribirse.
**Speaking**: viene del SFU en el cliente (`RoomEvent.ActiveSpeakersChanged`), no pasa por este servicio. Web y mobile ya lo resaltan (aro verde en el avatar) vía `speaking` del contexto de voz.
