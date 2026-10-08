import { NextFunction, Request, RequestHandler, Response } from "express";

//Express 4 no captura promesas rechazadas en handlers async: este wrapper las
//manda al error handler central (src/app.ts).
export const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>): RequestHandler =>
  (req, res, next) => {
    fn(req, res, next).catch(next);
  };
