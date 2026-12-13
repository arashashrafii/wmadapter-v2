import type { Express } from "express";

import type { AppContext } from "../context";
import { HttpError } from "../../../validation";
import { redact } from "../../../security";
import { WEB_PROVIDER_IDS, type WebProviderId } from "../../store";

/**
 * One-time human-verification links. Tokens are signed, single-use and bound to
 * a provider; the PIN gate is enforced before a session is resumed.
 */
export function registerChallengeRoutes(app: Express, ctx: AppContext): void {
  const { store, router: gatewayRouter, resilience } = ctx;

  app.get("/api/challenge/:token", (req, res) => {
    const token = String(req.params.token ?? "").trim();
    const info = gatewayRouter.challengeLinks.getPublicChallengeInfo(token);
    if (!info) {
      throw new HttpError(404, "Challenge verification link is invalid or expired");
    }
    res.json({ ok: true, challenge: info });
  });

  app.post("/api/challenge/:token/verify", async (req, res) => {
    const token = String(req.params.token ?? "").trim();
    const body = (req.body ?? {}) as { pin?: string; confirmSolved?: boolean };
    const valid = gatewayRouter.challengeLinks.validateTokenForProvider(token);
    if (!valid) {
      throw new HttpError(410, "Verification link is invalid, expired, or already used");
    }
    if (!gatewayRouter.challengeLinks.verifyPinIfRequired(body.pin)) {
      throw new HttpError(403, "Invalid verification PIN");
    }
    // Cookie validation must run a live check, which only the browser socket does.
    if (gatewayRouter.challengeLinks.isCookieValidationToken(token)) {
      throw new HttpError(409, "Live browser disconnected. Reload this page to finish cookie validation.");
    }
    const resolved = gatewayRouter.challengeLinks.resolveToken(token);
    if (!resolved) {
      throw new HttpError(410, "Verification link was already consumed");
    }
    resilience.resumeProvider(resolved.providerId);
    if (WEB_PROVIDER_IDS.includes(resolved.providerId as WebProviderId)) {
      await gatewayRouter.discovery.discoverForProvider(resolved.providerId).catch(() => null);
    }
    res.json({
      ok: true,
      providerId: resolved.providerId,
      jobId: resolved.jobId,
      message: `Challenge cleared on ${resolved.providerId}; stream resuming`,
    });
  });

  /* -------------------------------------------------------------------------- */
  /* Protected /admin/* Control Plane Endpoints                                 */
  /* -------------------------------------------------------------------------- */
}
