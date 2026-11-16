import express, { Express } from "express";
import { config } from "./config";
import { HttpMembershipClient } from "./clients/membership";
import { HttpProfileClient } from "./clients/profile";
import { PresenceSocket } from "./presence-socket";
import { ServerEventsConsumer, ServerEventsHandler } from "./server-events";
import { MemberTimeoutEnforcer } from "./member-timeouts";
import { requireInternalToken } from "./internal-auth";
import { LiveKitRooms } from "./livekit";
import { RabbitEventBus } from "./rabbit-bus";
import { RedisPresenceStore } from "./presence-store";
import { createVoiceRouter } from "./routes/voice";
import { createCallsRouter } from "./routes/calls";
import { CallService } from "./call-service";
import { RedisCallStore } from "./call-store";
import { HttpDirectAccessClient } from "./clients/direct";
import { VoiceService } from "./voice-service";
import { createWebhookRouter, WebhookProcessor } from "./webhook";
import type { ReadinessCheck } from "./health";

//Unico lugar donde se arman las dependencias reales. Los tests arman las suyas
//con fakes y llaman directo a createApp.
export function buildRuntime() {
  const presence = new RedisPresenceStore();
  const rooms = new LiveKitRooms();
  const bus = new RabbitEventBus();
  bus.start();
  const membership = new HttpMembershipClient({
    baseUrl: config.serversServiceUrl,
    internalToken: config.internalServiceToken,
    timeoutMs: config.membership.timeoutMs,
    maxAttempts: config.membership.maxAttempts,
  });
  //Aislamiento temporal: lo usan el consumer de servers y el webhook de LiveKit.
  const timeouts = new MemberTimeoutEnforcer(rooms, membership);
  const service = new VoiceService({
    membership,
    profiles: new HttpProfileClient(config.usersServiceUrl, config.profileTimeoutMs),
    rooms,
    presence,
  });

  const callStore = new RedisCallStore();
  const calls = new CallService({
    store: callStore,
    direct: new HttpDirectAccessClient({
      baseUrl: config.directApiUrl,
      timeoutMs: config.directTimeoutMs,
      maxAttempts: config.directMaxAttempts,
    }),
    profiles: new HttpProfileClient(config.usersServiceUrl, config.profileTimeoutMs),
    rooms,
    bus,
  });
  //Cada instancia barre las llamadas vencidas; cerrar una es atomico en Redis, asi que no se pisan.
  const sweeper = setInterval(() => {
    calls.sweepExpired().catch(() => undefined);
  }, config.calls.sweepIntervalMs);
  sweeper.unref();

  const readiness: ReadinessCheck[] = [
    { name: "redis", check: () => presence.ping() },
    { name: "redis-calls", check: () => callStore.ping() },
    { name: "livekit", check: () => rooms.ping() },
    {
      name: "rabbitmq",
      check: async () => {
        if (!bus.isReady()) throw new Error("sin conexion");
      },
    },
  ];

  const webhooks = new WebhookProcessor(presence, bus, calls, timeouts);
  const presenceSocket = new PresenceSocket(service, bus);
  const serverEvents = new ServerEventsConsumer(new ServerEventsHandler(rooms, presence, timeouts));
  serverEvents.start();

  const routes = (app: Express) => {
    //El webhook lo llama LiveKit (no un usuario): se autentica por firma, no por JWT.
    app.use("/voice/webhooks", createWebhookRouter(webhooks));
    //Antes que /voice: si no, "calls" se leeria como parte de otra ruta.
    app.use("/voice/calls", requireInternalToken(config.internalServiceToken), express.json({ limit: "4kb" }), createCallsRouter(calls));
    app.use("/voice", requireInternalToken(config.internalServiceToken), createVoiceRouter(service));
  };

  return {
    service,
    calls,
    presence,
    rooms,
    bus,
    presenceSocket,
    readiness,
    routes,
    close: async () => {
      clearInterval(sweeper);
      await presenceSocket.close();
      await serverEvents.close();
      await bus.close();
      await presence.close();
      await callStore.close();
    },
  };
}
