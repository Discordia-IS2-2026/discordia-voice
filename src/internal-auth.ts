import { timingSafeEqual } from "crypto";
import { RequestHandler } from "express";
import { UnauthorizedError } from "./errors";

export function tokensMatch(received: string | undefined, expected: string): boolean {
  if (!received) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

//Endurecimiento para la nube: en un PaaS con plan gratuito todos los servicios
//son URLs publicas, asi que "solo el gateway me llama" deja de ser cierto por
//topologia. Con INTERNAL_SERVICE_TOKEN definido, solo pasan requests que traen
//el token compartido (el gateway lo agrega). Sin token configurado, no hace nada.
export function requireInternalToken(expected: string | undefined): RequestHandler {
  return (req, _res, next) => {
    if (!expected) return next();
    const received = req.headers["x-internal-token"];
    if (tokensMatch(typeof received === "string" ? received : undefined, expected)) return next();
    next(new UnauthorizedError("Acceso directo no permitido"));
  };
}
