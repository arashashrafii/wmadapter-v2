import type { Express } from "express";

import type { AppContext } from "../context";
import { PlaywrightDriver } from "../../browserDriver";
import { redact } from "../../../security";

/**
 * Public liveness/readiness probes. They never touch provider credentials and
 * expose only the resolved driver mode plus the active (non-secret) fingerprint.
 */
export function registerHealthRoutes(app: Express, ctx: AppContext): void {
  const { router: gatewayRouter } = ctx;

  app.get("/health", (_req, res) => {
    const driver = gatewayRouter.getBrowserDriver();
    res.json({
      status: "ok",
      version: "2.0.0",
      driverMode: driver.mode,
      // Anti-detect fingerprint actually in use (never the proxy credentials).
      browserProfile:
        driver instanceof PlaywrightDriver
          ? redact({
              userAgent: driver.identitySummary().userAgent,
              viewport: driver.identitySummary().viewport,
              stealth: true,
              humanizedInput: true,
            })
          : { stealth: false, humanizedInput: false },
    });
  });

  app.get("/ready", (_req, res) => {
    const providers = gatewayRouter.getAllProviderViews();
    const map: Record<string, { ready: boolean; state: string; tosClass: string }> = {};
    for (const p of providers) {
      const id = String(p.id);
      const st = String(p.state);
      map[id] = {
        ready: st === "HEALTHY",
        state: st,
        tosClass: String(p.tosClass),
      };
    }
    const anyReady = providers.some((p) => p.state === "HEALTHY");
    res.status(anyReady ? 200 : 503).json({
      status: anyReady ? "ready" : "not_ready",
      driverMode: gatewayRouter.getBrowserDriver().mode,
      providers: redact(map),
    });
  });
}
