# Contrato — eventos entre servers y voice (RabbitMQ)

Mensajería **asíncrona**: nadie espera respuesta. Voz **publica** sus propios eventos y **consume** los de servers para reaccionar (p. ej. sacar a un baneado de la llamada).

## 1. Formato común (envelope)
```json
{
  "eventId": "9b2f4f0e-6e0c-4b0a-8f33-0d6a1d5f8c11",
  "type": "membership.revoked",
  "occurredAt": "2026-10-12T15:04:05.000Z",
  "payload": { "...datos del evento..." }
}
```
- `eventId`: UUID **único por evento**. Voz lo usa para **no procesar dos veces** el mismo (idempotencia).
- `type`: nombre del evento; es también la **routing key** en RabbitMQ.
- Los datos van **dentro de `payload`** (servers los anida así). Voz también acepta los campos en la raíz.

## 2. Cómo lo publica servers (para quien implemente un evento nuevo)
1. **Dónde:** en el módulo de servers que hace el cambio (ej. `src/modules/bans/bans.service.ts`), dentro de la **misma transacción** que modifica la base.
2. **Cómo:** construir el evento y agregarlo al *outbox*: `await outbox.append([event])`. No se publica a RabbitMQ directamente: un proceso (`OutboxRelay`) lo lee de la tabla `OutboxEvent` y lo publica al exchange **`discordia.servers`** (topic, durable) con `routingKey = type`. Así, si la base confirma, el evento no se pierde.
3. **Tipo:** declarar la interfaz del evento en `src/modules/outbox/domain-event.ts` (como `MembershipRevokedEvent`).

Ejemplo (código real del baneo en `bans.service.ts`, resumido):
```ts
const event: MembershipRevokedEvent = {
  eventId: randomUUID(),
  type: 'membership.revoked',
  occurredAt: ban.createdAt,
  payload: { membershipId, serverId, userId, revokedAt: ban.createdAt.toISOString(), reason: 'BANNED' },
};
await outbox.append([event]);
```

## 3. Eventos que voz consume (cola durable `voice.server-events` sobre `discordia.servers`)
| Evento | Payload mínimo que voz lee | Efecto en voz |
|---|---|---|
| `membership.revoked` | `serverId`, `userId` | Saca al usuario de las salas de voz de ese servidor |
| `channel.deleted` | `serverId`, `channelId` | Cierra la sala de ese canal |
| `server.deleted` | `serverId` | Cierra todas las salas del servidor |
| `member.banned` | `serverId`, `userId` | Igual que `membership.revoked` |
| `server.suspended` | `serverId` | Cierra todas las salas del servidor |
| `member.timeout.updated` | `serverId`, `userId` | Aislamiento temporal: vuelve a consultar check-membership y ajusta `canPublish` (ver abajo) |
| `member.timeout.expired` | `serverId`, `userId` | Igual que `member.timeout.updated` (es el aviso diferido de vencimiento) |

Ejemplos completos:
```json
{ "eventId": "5d7a3c1e-1f43-4a77-9c0c-2d1d6c1a9b01", "type": "membership.revoked", "occurredAt": "2026-10-12T15:04:05.000Z",
  "payload": { "membershipId": "…", "serverId": "11111111-1111-4111-8111-111111111111",
               "userId": "44444444-4444-4444-8444-444444444444", "revokedAt": "2026-10-12T15:04:05.000Z", "reason": "BANNED" } }
```
```json
{ "eventId": "0c8f2b6a-6a41-4f0e-8d55-7c3b9e1a2d02", "type": "server.suspended", "occurredAt": "2026-10-12T15:10:00.000Z",
  "payload": { "serverId": "11111111-1111-4111-8111-111111111111", "suspendedBy": "…", "reason": "terms violation" } }
```
(Voz solo lee `serverId`; el resto del payload puede ser el que D necesite.)
```json
{ "eventId": "3a9e7d44-8b1c-4c7a-a1f2-5e6d4c3b2a03", "type": "member.banned", "occurredAt": "2026-10-12T15:04:05.000Z",
  "payload": { "serverId": "11111111-1111-4111-8111-111111111111", "userId": "44444444-4444-4444-8444-444444444444", "bannedBy": "…" } }
```
Comportamiento de voz: la acción es idempotente (si la persona ya no está en la sala, no pasa nada); si falla algo transitorio, el mensaje vuelve a la cola y se reintenta; los eventos mal formados se descartan.

**Aislamiento temporal (`member.timeout.*`).** Los dos eventos son solo avisos:
voz no usa `until` del payload.

1. Busca en LiveKit las salas de canales de voz de `serverId` donde está `userId`
   (`listRooms` filtrado por metadata y `listParticipants`).
2. En cada una vuelve a consultar `check-membership`.
3. Si la respuesta trae `timedOutUntil`, aplica `updateParticipant` con
   `canPublish: false`; si no lo trae, con `canPublish: true`. Siempre manda el set
   completo: `canSubscribe: true`, `canPublishData: false` y las fuentes del canal.

Detalles:

- Un evento viejo, repetido o desordenado termina aplicando el estado vigente.
- Si la persona no tiene acceso o le falta `CONNECT_VOICE` (por ejemplo, la
  expulsaron), no se toca nada: de sacarla se encarga `membership.revoked`.
- Si falla servers o LiveKit, el mensaje vuelve a la cola.
- El webhook `participant_joined` hace la misma verificación al entrar y corrige el
  permiso si no coincide (token pedido antes de un cambio). Es best effort: si
  servers no responde, solo se loguea.

## 4. Eventos que voz publica (exchange `discordia.voice`, topic, durable; routing key = `type`)
| Evento | Payload |
|---|---|
| `voice.joined` | `{ serverId \| null, channelId, userId, name, avatarUrl \| null }` |
| `voice.left` | igual |
| `voice.stream_started` | igual (empezó a compartir pantalla: webhook `track_published` con `source = SCREEN_SHARE`) |
| `voice.stream_stopped` | igual (dejó de compartir: `track_unpublished` de esa pista) |

`eventId` = id del webhook de LiveKit (estable ante reintentos). Consumidores posibles: notificaciones (E).


## 5. Eventos de llamadas privadas (mismo exchange, routing key `call.*`)
| Evento | Destinatarios (`to`) | Payload |
|---|---|---|
| `call.incoming` | destinatario | `{ callId, conversationId, callerId, calleeId, caller:{name,avatarUrl}, expiresAt }` |
| `call.accepted` | ambos | `{ …, answeredAt }` |
| `call.ended` | ambos | `{ …, reason, endedBy, endedAt }` |

Llevan `to: string[]` (userIds a los que cada instancia empuja el evento por su socket). Los consumidores que solo quieran presencia siguen bindeando `voice.*`.
