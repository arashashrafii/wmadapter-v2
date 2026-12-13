import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express, { type Express } from "express";

import { createAutoBrowserDriver } from "../browserDriver";
import { closeOutboundAgents } from "../outbound";
import { attachWebSockets } from "./websocket";
import { registerErrorHandler } from "./index";
import type { AppContext } from "./context";

/**
 * Process-level composition: HTTP server, WebSocket upgrades, optional Vite
 * middleware in development, static SPA in production, and graceful shutdown.
 */
export async function bootstrap(ctx: AppContext, app: Express): Promise<void> {
  const { config, store, router, state, jobs } = ctx;

  const driver = await createAutoBrowserDriver();
  router.setBrowserDriver(driver);

  const server = http.createServer(app);
  attachWebSockets(server, ctx);

  if (process.env.NODE_ENV !== "production") {
    const dynamicImport = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<{
      createServer: (opts: Record<string, unknown>) => Promise<{ middlewares: express.RequestHandler }>;
    }>;
    const viteMod = await dynamicImport("vite");
    const vite = await viteMod.createServer({
      server: { middlewareMode: true, hmr: false, allowedHosts: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const publicDir = path.resolve(process.cwd(), "dist", "public");
    if (fs.existsSync(publicDir)) {
      app.use(express.static(publicDir));
      app.get("/{*splat}", (_req, res) => {
        res.sendFile(path.join(publicDir, "index.html"));
      });
    }
  }

  registerErrorHandler(app);

  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || "0.0.0.0";

  // Optional periodic Evolution Center self-reflection scheduler.
  let lastAutoAnalysisMs = 0;
  const evolutionTicker = setInterval(() => {
    const settings = store.get().settings;
    if (!settings.evolutionScheduleEnabled) return;
    const intervalMs = Math.max(5, settings.evolutionIntervalMinutes || 60) * 60_000;
    if (Date.now() - lastAutoAnalysisMs >= intervalMs) {
      lastAutoAnalysisMs = Date.now();
      void router.runEvolutionAnalysis().catch(() => {});
    }
  }, 60_000);

  server.listen(port, host, () => {
    console.log(`WMAdapter v2 listening on http://${host}:${port} (driver=${driver.mode})`);
  });

  let shuttingDown = false;
  const shutdown = (reason: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[gateway] shutting down (${reason})`);
    clearInterval(evolutionTicker);
    state.clear();
    jobs.clear();
    // Close the warm browser session, then flush the SQLite WAL.
    void router.getBrowserDriver().shutdown?.();
    store.close?.();
    void closeOutboundAgents();
    server.close(() => process.exit(0));
    // Do not hang forever on keep-alive SSE clients.
    setTimeout(() => process.exit(0), 3_000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
