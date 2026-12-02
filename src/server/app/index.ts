import cors from "cors";
import express, { type Express, type NextFunction, type Request, type Response } from "express";

import { createRequireAdmin } from "../http/auth";
import { errorEnvelope, sendHttpError } from "../http/errors";
import { ChallengeFrozenError, BreakerOpenError, DomDriftError } from "../resilience";
import { ChallengeHoldExpiredError } from "../resilience/challengeLinks";
import { HttpError } from "../../validation";
import type { AppContext } from "./context";
import { registerAuthRoutes } from "./routes/auth";
import { registerChallengeRoutes } from "./routes/challenge";
import { registerEvolutionRoutes } from "./routes/evolution";
import { registerHealthRoutes } from "./routes/health";
import { registerOpenAIRoutes } from "./routes/openai";
import { registerOperationsRoutes } from "./routes/operations";
import { registerPlaygroundRoutes } from "./routes/playground";
import { registerProviderRoutes } from "./routes/providers";
import { registerRoutingRoutes } from "./routes/routing";

/**
 * Builds the Express application from feature modules.
 *
 * Registration order is part of the contract:
 *   1. CORS + JSON body parsing
 *   2. public probes and auth/challenge endpoints
 *   3. the `/admin` guard, then every dashboard feature
 *   4. the OpenAI-compatible surface
 *   5. frontend + terminal error handler (registered by the bootstrap)
 */
export function createApp(ctx: AppContext): Express {
  const app = express();
  app.set("trust proxy", true);
  app.use(
    cors((req, cb) => {
      const origin = req.headers.origin;
      const host = req.headers["x-forwarded-host"] || req.headers.host;
      if (!origin) {
        cb(null, { origin: false });
        return;
      }
      try {
        const parsed = new URL(origin);
        const isLoopback =
          parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
        const isSameHost = Boolean(host && parsed.host === String(host));
        if (isSameHost || isLoopback) {
          cb(null, { origin, credentials: true });
          return;
        }
      } catch {
        // Fall through to the explicit rules below.
      }
      // Non-credentialed OpenAI API calls may come from any origin.
      if (req.path.startsWith("/v1/")) {
        cb(null, { origin: true, credentials: false });
        return;
      }
      cb(null, { origin: false });
    }),
  );
  app.use(express.json({ limit: "25mb" }));

  registerHealthRoutes(app, ctx);
  registerAuthRoutes(app, ctx);
  registerChallengeRoutes(app, ctx);

  app.use("/admin", createRequireAdmin(ctx.store));
  registerProviderRoutes(app, ctx);
  registerRoutingRoutes(app, ctx);
  registerOperationsRoutes(app, ctx);
  registerEvolutionRoutes(app, ctx);
  registerPlaygroundRoutes(app, ctx);
  registerOpenAIRoutes(app, ctx);

  return app;
}

/** Terminal Express error handler; must be registered after all routes. */
export function registerErrorHandler(app: Express): void {
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      sendHttpError(res, err);
      return;
    }
    if (err instanceof ChallengeHoldExpiredError) {
      res
        .status(err.httpStatus)
        .json(errorEnvelope(err.message, "server_error", "challenge_verification_timeout"));
      return;
    }
    if (
      err instanceof ChallengeFrozenError ||
      err instanceof BreakerOpenError ||
      err instanceof DomDriftError
    ) {
      res.status(503).json(errorEnvelope(err.message, "server_error", "provider_unavailable"));
      return;
    }
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json(errorEnvelope("Invalid request body", "invalid_request_error", "invalid_request"));
      return;
    }
    res
      .status(500)
      .json(
        errorEnvelope(
          err instanceof Error ? err.message : "Internal server error",
          "server_error",
          "internal_error",
        ),
      );
  });
}
