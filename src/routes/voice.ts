import { Router } from "express";
import { requireAuth } from "../auth";
import { UUID_RE } from "../domain";
import { BadRequestError } from "../errors";
import { asyncHandler } from "../http";
import type { VoiceService } from "../voice-service";

function channelIdParam(value: string): string {
  if (!UUID_RE.test(value)) throw new BadRequestError("channelId inválido", "invalid_channel_id");
  return value;
}

//Rutas de usuario final (llegan por el gateway como /voice/...).
export function createVoiceRouter(service: VoiceService): Router {
  const router = Router();
  router.use(requireAuth);

  //Unirse. Devuelve la URL del SFU y el token para conectarse.
  router.post(
    "/channels/:channelId/join",
    asyncHandler(async (req, res) => {
      const channelId = channelIdParam(req.params.channelId);
      const result = await service.join({
        channelId,
        userId: req.userId,
        isBot: req.isBot,
        accessToken: req.accessToken,
        traceId: req.traceId,
        log: req.log,
      });
      res.status(200).json(result);
    })
  );

  //Salir. Idempotente.
  router.post(
    "/channels/:channelId/leave",
    asyncHandler(async (req, res) => {
      await service.leave(channelIdParam(req.params.channelId), req.userId, req.log);
      res.status(204).end();
    })
  );

  //Snapshot de participantes de un canal.
  router.get(
    "/channels/:channelId/participants",
    asyncHandler(async (req, res) => {
      const channelId = channelIdParam(req.params.channelId);
      const participants = await service.participants(channelId, req.userId, req.traceId, req.log);
      res.status(200).json({ channelId, participants });
    })
  );

  return router;
}
