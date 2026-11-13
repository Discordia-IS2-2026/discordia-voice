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

//Eventos de llamadas privadas (mismo exchange, routing key "call.*"). A diferencia de los
//de presencia, tienen destinatarios concretos (`to`): son los userId a los que hay que
//empujarselos por socket, sin importar que instancia los reciba.
//- call.incoming: alguien te esta llamando (solo al destinatario)
//- call.accepted: el destinatario atendio (a ambos; los demas dispositivos del destinatario cierran su aviso)
//- call.ended:    la llamada termino, con su motivo (a ambos)
export type CallEventType = "call.incoming" | "call.accepted" | "call.ended";

export interface CallEventPayload {
  callId: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  //call.incoming
  caller?: { name: string; avatarUrl: string | null };
  expiresAt?: string;
  //call.accepted
  answeredAt?: string;
  //call.ended
  reason?: string;
  endedBy?: string | null;
  endedAt?: string;
}

export interface CallEvent {
  eventId: string;
  type: CallEventType;
  occurredAt: string; // ISO-8601
  to: string[];
  payload: CallEventPayload;
}

export type BusEvent = VoiceEvent | CallEvent;

export const isCallEvent = (event: BusEvent): event is CallEvent => event.type.startsWith("call.");

export type VoiceEventHandler = (event: BusEvent) => void | Promise<void>;

export interface EventBus {
  publish(event: BusEvent): Promise<void>;
  //Cada instancia recibe todos los eventos de voz: asi puede empujarlos a sus
  //propios clientes conectados aunque el evento haya nacido en otra instancia
  subscribe(handler: VoiceEventHandler): Promise<void>;
  isReady(): boolean;
  close(): Promise<void>;
}

export class InMemoryEventBus implements EventBus {
  //Solo los de presencia (los existentes); los de llamadas van aparte para no mezclar.
  published: VoiceEvent[] = [];
  publishedCalls: CallEvent[] = [];
  private handlers: VoiceEventHandler[] = [];
  failNextPublish = false;

  async publish(event: BusEvent) {
    if (this.failNextPublish) {
      this.failNextPublish = false;
      throw new Error("broker no disponible");
    }
    if (isCallEvent(event)) this.publishedCalls.push(event);
    else this.published.push(event);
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
