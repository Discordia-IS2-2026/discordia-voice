import { randomUUID } from "crypto";
import express, { ErrorRequestHandler, NextFunction, Request, Response } from "express";
import type { Logger } from "pino";
import { HttpError } from "./errors";
import { createHealthRouter, ReadinessCheck } from "./health";
import { rootLogger } from "./logger";

declare module "express-serve-static-core" {
  interface Request {
    traceId: string;
    log: Logger;
  }
}

export interface AppOptions {
  readiness?: ReadinessCheck[];
  //Permite a cada etapa montar sus rutas sin que app.ts conozca el dominio.
  routes?: (app: express.Express) => void;
}

//trace_id: se lee de x-trace-id (lo pone el gateway) y se propaga en cada
//llamada saliente. Si no viene, se genera uno para poder seguir la request.
function traceMiddleware(req: Request, res: Response, next: NextFunction) {
  const incoming = req.headers["x-trace-id"];
  req.traceId = typeof incoming === "string" && incoming.length > 0 ? incoming : randomUUID();
  req.log = rootLogger.child({ trace_id: req.traceId });
  res.setHeader("x-trace-id", req.traceId);
  next();
}

const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof HttpError) {
    if (err.status >= 500) req.log.error({ err }, err.message);
    else req.log.warn({ status: err.status, code: err.code }, err.message);
    return res.status(err.status).json({ detail: err.message, code: err.code });
  }
  req.log.error({ err }, "unhandled error");
  res.status(500).json({ detail: "Error interno", code: "internal_error" });
};

export function createApp(options: AppOptions = {}): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(traceMiddleware);
  app.use(createHealthRouter(options.readiness ?? []));
  options.routes?.(app);
  app.use((_req, res) => res.status(404).json({ detail: "Ruta no encontrada", code: "not_found" }));
  app.use(errorHandler);
  return app;
}
