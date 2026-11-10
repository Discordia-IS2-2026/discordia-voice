//Errores de dominio -> status HTTP. El cuerpo usa la clave `detail` 
//para que los clientes lean un solo formato.
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export class BadRequestError extends HttpError {
  constructor(message: string, code = "bad_request") {
    super(400, message, code);
  }
}
export class UnauthorizedError extends HttpError {
  constructor(message = "Token inválido o expirado") {
    super(401, message, "unauthorized");
  }
}
export class ForbiddenError extends HttpError {
  constructor(message: string, code = "forbidden") {
    super(403, message, code);
  }
}
export class NotFoundError extends HttpError {
  constructor(message: string) {
    super(404, message, "not_found");
  }
}
export class UpstreamUnavailableError extends HttpError {
  constructor(message: string) {
    super(503, message, "upstream_unavailable");
  }
}
export class ConflictError extends HttpError {
  constructor(message: string, code = "conflict") {
    super(409, message, code);
  }
}
