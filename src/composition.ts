import type { Express } from "express";
import { config } from "./config";
import { HttpMembershipClient } from "./clients/membership";
import { HttpProfileClient } from "./clients/profile";
import { PresenceSocket } from "./presence-socket";
import { ServerEventsConsumer, ServerEventsHandler } from "./server-events";
import { requireInternalToken } from "./internal-auth";
import { LiveKitRooms } from "./livekit";
import { RabbitEventBus } from "./rabbit-bus";
import { RedisPresenceStore } from "./presence-store";
import { createVoiceRouter } from "./routes/voice";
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
  const service = new VoiceService({
    membership: new HttpMembershipClient({
      baseUrl: config.serversServiceUrl,
      internalToken: config.internalServiceToken,
      timeoutMs: config.membership.timeoutMs,
      maxAttempts: config.membership.maxAttempts,
    }),
    profiles: new HttpProfileClient(config.usersServiceUrl, config.profileTimeoutMs),
    rooms,
    presence,
  });

  const readiness: ReadinessCheck[] = [
    { name: "redis", check: () => presence.ping() },
    { name: "livekit", check: () => rooms.ping() },
    {
      name: "rabbitmq",
      check: async () => {
        if (!bus.isReady()) throw new Error("sin conexion");
      },
    },
  ];

  const webhooks = new WebhookProcessor(presence, bus);
  const presenceSocket = new PresenceSocket(service, bus);
  const serverEvents = new ServerEventsConsumer(new ServerEventsHandler(rooms, presence));
  serverEvents.start();

  const routes = (app: Express) => {
    //El webhook lo llama LiveKit (no un usuario): se autentica por firma, no por JWT.
    app.use("/voice/webhooks", createWebhookRouter(webhooks));
    app.use("/voice", requireInternalToken(config.internalServiceToken), createVoiceRouter(service));
  };

  return {
    service,
    presence,
    rooms,
    bus,
    presenceSocket,
    readiness,
    routes,
    close: async () => {
      await presenceSocket.close();
      await serverEvents.close();
      await bus.close();
      await presence.close();
    },
  };
}
