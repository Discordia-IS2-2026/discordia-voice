//Modelo de las llamadas de voz privadas (1 a 1). Sin dependencias: lo usan el store, el
//servicio, las rutas y los eventos.

//ringing -> active (el destinatario acepto) -> ended. Una llamada que nadie atiende o que se
//rechaza va de ringing directo a ended.
export type CallStatus = "ringing" | "active" | "ended";

//Por que termino una llamada. Los clientes lo usan para mostrar el mensaje correcto.
//- rejected:     el destinatario la rechazo
//- missed:       nadie respondio antes del timeout
//- cancelled:    quien llamaba corto antes de que atendieran
//- hangup:       alguno de los dos corto una llamada en curso
//- disconnected: a alguno se le corto la conexion (cerro la pestaña, se cayo la red)
//- error:        no se pudo armar la llamada (el SFU o el broker no respondieron)
export type CallEndReason = "rejected" | "missed" | "cancelled" | "hangup" | "disconnected" | "error";

export interface Call {
  id: string;
  //Conversacion directa desde la que se inicio (la valida messaging al crearla).
  conversationId: string;
  callerId: string;
  calleeId: string;
  status: CallStatus;
  createdAt: string; // ISO-8601
  //Hasta cuando suena. Pasado ese momento, aceptar ya no es posible.
  expiresAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  endReason: CallEndReason | null;
  endedBy: string | null;
  //Quien llama, para que el destinatario vea nombre y foto en la pantalla de llamada entrante.
  callerName: string;
  callerAvatarUrl: string | null;
}

//Lo que ve el cliente (no expone nada que no deba: son datos de los dos participantes).
export interface CallView {
  id: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  status: CallStatus;
  createdAt: string;
  expiresAt: string;
  answeredAt: string | null;
  endedAt: string | null;
  endReason: CallEndReason | null;
  endedBy: string | null;
  caller: { name: string; avatarUrl: string | null };
}

export const toCallView = (call: Call): CallView => ({
  id: call.id,
  conversationId: call.conversationId,
  callerId: call.callerId,
  calleeId: call.calleeId,
  status: call.status,
  createdAt: call.createdAt,
  expiresAt: call.expiresAt,
  answeredAt: call.answeredAt,
  endedAt: call.endedAt,
  endReason: call.endReason,
  endedBy: call.endedBy,
  caller: { name: call.callerName, avatarUrl: call.callerAvatarUrl },
});

//Con esto el cliente se conecta al audio de la llamada (mismo formato que el join de un canal, sin canal).
export interface CallAccess {
  url: string;
  token: string;
  room: string;
  identity: string;
  expiresInSeconds: number;
}

export interface CallAndAccess {
  call: CallView;
  access: CallAccess;
}

export const isLive = (call: Pick<Call, "status">) => call.status === "ringing" || call.status === "active";
