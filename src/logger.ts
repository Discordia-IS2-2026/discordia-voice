import pino, { Logger } from "pino";
import { config } from "./config";

//Contrato de logs del equipo: JSON con timestamp,
//level, service, trace_id y message. El trace_id lo agrega logger.child().
export const rootLogger: Logger = pino({
  level: config.logLevel,
  base: { service: config.serviceName },
  messageKey: "message",
  timestamp: () => `,"timestamp":"${new Date().toISOString()}"`,
  formatters: { level: (label) => ({ level: label }) },
  redact: {
    paths: ["token", "*.token", "authorization", "*.authorization", "headers.authorization", "email", "*.email"],
    censor: "[REDACTED]",
  },
});

export function loggerFor(module: string): Logger {
  return rootLogger.child({ module });
}
