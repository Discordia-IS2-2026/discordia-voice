//Contrato de eventos de voz
//Mismo envelope que usa discordia-servers: { eventId, type, occurredAt, payload }.
export type VoiceEventType = "voice.joined" | "voice.left" | "voice.stream_started" | "voice.stream_stopped";

export interface VoiceEventPayload {
  serverId: string | null;
  channelId: string;
  userId: string;
  name: string;
  avatarUrl: string | null;
}

export interface VoiceEvent {
  //Se deriva del id del webhook de LiveKit: un reintento del webhook produce el mismo eventId
  eventId: string;
  type: VoiceEventType;
  occurredAt: string; // ISO-8601
  payload: VoiceEventPayload;
}

export type VoiceEventHandler = (event: VoiceEvent) => void | Promise<void>;

export interface EventBus {
  publish(event: VoiceEvent): Promise<void>;
  //Cada instancia recibe todos los eventos de voz: asi puede empujarlos a sus
  //propios clientes conectados aunque el evento haya nacido en otra instancia
  subscribe(handler: VoiceEventHandler): Promise<void>;
  isReady(): boolean;
  close(): Promise<void>;
}

export class InMemoryEventBus implements EventBus {
  published: VoiceEvent[] = [];
  private handlers: VoiceEventHandler[] = [];
  failNextPublish = false;

  async publish(event: VoiceEvent) {
    if (this.failNextPublish) {
      this.failNextPublish = false;
      throw new Error("broker no disponible");
    }
    this.published.push(event);
    for (const handler of this.handlers) await handler(event);
  }
  async subscribe(handler: VoiceEventHandler) {
    this.handlers.push(handler);
  }
  isReady() {
    return true;
  }
  async close() {
    this.handlers = [];
  }
}
