# E2E de voz contra servicios reales

Valida `discordia-voice` de punta a punta: LiveKit + Redis + RabbitMQ **reales**
y dos instancias del servicio. `servers` y `users` se simulan (no son parte de voz).

## Qué cubre
SCRUM-21 (CA1-3), SCRUM-22 (CA1-2), SCRUM-23 (CA1-2), SCRUM-24 (CA1-2), propagacion
entre instancias por RabbitMQ, cierre abrupto detectado por webhook, y reaccion a
`member.banned` / `channel.deleted`.

## Requisitos
```bash
docker compose up -d redis rabbitmq livekit    #desde discordia-infra
npm run build
cd e2e && npm init -y && npm i @livekit/rtc-node socket.io-client jsonwebtoken livekit-server-sdk
```
`livekit.yaml` de prueba: `room.enable_remote_unmute: true` (el e2e simula el mute
desde el SFU porque `@livekit/rtc-node` no expone mute local) y webhook a
`http://127.0.0.1:4040/voice/webhooks/livekit`.

## Correr
```bash
VOICE_DIR=$(pwd) node e2e/voice.e2e.js
```
Termina con `RESULTADO: N OK, 0 FAIL` y exit code 0 si todo pasa.
