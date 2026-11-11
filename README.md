# discordia-voice

Plano de control del **canal de voz** de Discordia (Node.js + TypeScript).

**Este servicio no maneja audio.** El audio viaja por un SFU (LiveKit) con WebRTC. Este servicio decide
**quién puede entrar** a un canal, emite el token de acceso al SFU, y mantiene la **presencia**
(quién está conectado a cada canal) en tiempo real.

```
cliente ──REST /voice/...──► gateway ──► voice ──► servers (¿tiene acceso?)  ──► users (nombre/avatar)
   │                                       │
   │◄──── url + token ─────────────────────┘
   │
   └──WebRTC (audio)──► LiveKit ──webhook──► voice ──voice.joined/left──► RabbitMQ ──► todas las instancias
   └──Socket.IO /voice-socket (presencia en vivo)◄───────────────────────────────────────┘
```

## API (por el gateway)
| Método y ruta | Qué hace |
|---|---|
| `POST /voice/channels/:id/` | Valida acceso, desconecta del canal anterior (CA3), devuelve `{ url, token }` |
| `POST /voice/channels/:id/leave`| Desconecta al usuario del SFU. Idempotente (204) |
| `GET /voice/channels/:id/participants` | Snapshot: nombre, avatar, `muted` y `streaming` |
| Socket.IO `/voice-socket` | `presence:subscribe` (ack = snapshot) → `voice:joined` / `voice:left` / `voice:stream_started` / `voice:stream_stopped` |
| `POST /voice/webhooks/livekit` | Lo llama LiveKit (firma). **No** pasa por el gateway |
| `GET /livez`, `GET /readyz` | Vivo / listo (Redis + LiveKit + RabbitMQ) |

El **mute** lo hace el cliente con LiveKit; el estado se propaga a los demás por el propio SFU.

## Llamadas privadas
Llamadas 1 a 1 desde una conversación directa: `POST /voice/calls`, `accept`, `reject`, `end`, `access`, `GET /voice/calls/current`; eventos `call.*` por el socket (sala personal por usuario) y el exchange. Estado en Redis (scripts Lua atómicos), timeout por barrido en cada instancia, sala LiveKit `dm:<callId>` con audio, cámara y pantalla compartida. Detalle en `docs/voice-api.md` y `docs/voice-events.md`.

## Eventos
Publica `voice.joined`, `voice.left`, `voice.stream_started` y `voice.stream_stopped` en el exchange `discordia.voice`. Consume de
`discordia.servers`: `membership.revoked`, `member.banned`, `channel.deleted`, `server.deleted`,
`server.suspended` (los últimos tres: payload a confirmar con D). Los consumidores son idempotentes.

## Decisiones clave
- **Verifica el JWT por su cuenta** (no confía en `x-user-id`): sigue siendo seguro si queda público.
- **El webhook de LiveKit es la fuente de verdad** de conectado/desconectado (cubre cierre de pestaña/red).
- **Redis solo guarda estado derivado**; el SFU es la verdad. Varias instancias funcionan sin sticky sessions.
- Las llamadas a `servers` llevan timeout + retry con backoff + circuit breaker.

## Desarrollo
```bash
cp .env.example .env     # completar JWT_SECRET y LIVEKIT_API_SECRET
npm install && npm run dev
npm test                 # unitarias (111)
npm run test:coverage    # gate >= 70% (CI)
```
E2E contra LiveKit/Redis/RabbitMQ reales: ver `e2e/README.md`.

## Nube (Render)
- Render **no soporta UDP**: no se puede autohospedar el SFU ahí. Usar **LiveKit Cloud** (`LIVEKIT_PUBLIC_URL=wss://...`,
  mismas variables). Configurar en su dashboard el webhook a `https://<voice>.onrender.com/voice/webhooks/livekit`.
- Los servicios gratuitos de Render no tienen red privada: definir `INTERNAL_SERVICE_TOKEN` (mismo valor en el gateway).
- Plan gratuito: el servicio duerme tras 15 min sin tráfico; el webhook de LiveKit lo despierta pero el primer evento puede demorar.
- Variables, en la guía `discordia-docs/guides/cloud-deploy.md`.
