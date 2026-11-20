import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "./config";
import { UnauthorizedError } from "./errors";

declare module "express-serve-static-core" {
  interface Request {
    userId: string;
    accessToken: string;
    //Cuenta de servicio (claim "bot" del JWT, ej. el bot de musica)
    isBot: boolean;
  }
}

export interface AccessClaims {
  userId: string;
  rol: "user" | "staff";
  //true solo si el token trae "bot": true (lo emite discordia-users para las cuentas de servicio)
  bot: boolean;
  issuedAt?: number;
}

// Contrato JWT (discordia-docs/contracts/jwt-contract.md): HS256, claims
// { sub, rol, type: "access" | "refresh", iat, exp } y, en las cuentas de servicio, bot: true. Un refresh token nunca
// autentica nada que no sea /auth/refresh, aunque la firma sea valida.
export function verifyAccessToken(token: string): AccessClaims {
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }) as jwt.JwtPayload;
  } catch {
    throw new UnauthorizedError();
  }
  if (payload.type !== "access" || typeof payload.sub !== "string" || payload.sub.length === 0) {
    throw new UnauthorizedError();
  }
  return {
    userId: payload.sub,
    rol: payload.rol === "staff" ? "staff" : "user",
    bot: payload.bot === true,
    issuedAt: payload.iat,
  };
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return next(new UnauthorizedError("Token no provisto"));
  }
  try {
    const token = header.slice("Bearer ".length);
    const claims = verifyAccessToken(token);
    req.userId = claims.userId;
    req.accessToken = token;
    req.isBot = claims.bot;
    next();
  } catch (err) {
    next(err);
  }
}
