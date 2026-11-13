import { Router } from "express";
import { requireAuth } from "../auth";
import type { CallService } from "../call-service";
import { UUID_RE } from "../domain";
import { BadRequestError } from "../errors";
import { asyncHandler } from "../http";

const idParam = (value: string, name: string): string => {
  if (!UUID_RE.test(value)) throw new BadRequestError(`${name} inválido`, `invalid_${name}`);
  return value;
};

//Rutas de usuario final para llamadas privadas (llegan por el gateway como /voice/calls/...).
export function createCallsRouter(service: CallService): Router {
  const router = Router();
  router.use(requireAuth);

  const actor = (req: import("express").Request) => ({ userId: req.userId, accessToken: req.accessToken, traceId: req.traceId, log: req.log });

  //Iniciar desde una conversacion directa.
  router.post(
    "/",
    asyncHandler(async (req, res) => {
      const conversationId = req.body?.conversationId;
      if (typeof conversationId !== "string") throw new BadRequestError("conversationId inválido", "invalid_conversationId");
      res.status(201).json(await service.start(actor(req), idParam(conversationId, "conversationId")));
    })
  );

  //Llamada en curso del usuario (para recuperar el estado al abrir la app).
  router.get(
    "/current",
    asyncHandler(async (req, res) => {
      res.status(200).json({ call: await service.current(req.userId) });
    })
  );

  router.post(
    "/:callId/accept",
    asyncHandler(async (req, res) => {
      res.status(200).json(await service.accept(actor(req), idParam(req.params.callId, "callId")));
    })
  );

  router.post(
    "/:callId/reject",
    asyncHandler(async (req, res) => {
      res.status(200).json({ call: await service.reject(actor(req), idParam(req.params.callId, "callId")) });
    })
  );

  //Cortar (o cancelar mientras suena). Idempotente.
  router.post(
    "/:callId/end",
    asyncHandler(async (req, res) => {
      res.status(200).json({ call: await service.end(actor(req), idParam(req.params.callId, "callId")) });
    })
  );

  //Token nuevo para volver al audio de una llamada en curso.
  router.post(
    "/:callId/access",
    asyncHandler(async (req, res) => {
      res.status(200).json(await service.access(actor(req), idParam(req.params.callId, "callId")));
    })
  );

  return router;
}
