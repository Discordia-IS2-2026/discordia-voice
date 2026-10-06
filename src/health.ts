import { Router } from "express";

export interface ReadinessCheck {
  name: string;
  check: () => Promise<void>;
}

// - /livez: solo confirma que el proceso responde. Cero dependencias externas.
// - /readyz: verifica las dependencias criticas; si alguna falla, 503 con la razon.
export function createHealthRouter(checks: ReadinessCheck[]): Router {
  const router = Router();

  router.get("/livez", (_req, res) => {
    res.status(200).json({ status: "alive" });
  });

  router.get("/readyz", async (_req, res) => {
    const results = await Promise.all(
      checks.map(async ({ name, check }) => {
        try {
          await check();
          return null;
        } catch (err) {
          return `${name}: ${err instanceof Error ? err.message : "unreachable"}`;
        }
      })
    );
    const failures = results.filter((r): r is string => r !== null);
    if (failures.length > 0) {
      return res.status(503).json({ status: "not ready", reasons: failures });
    }
    res.status(200).json({ status: "ready" });
  });

  return router;
}
