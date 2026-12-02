import crypto from "node:crypto";
import type { Express } from "express";

import type { AppContext } from "../context";
import { clearAdminCookie, extractAdminToken, setAdminCookie } from "../../http/auth";
import { verifySessionToken } from "../../crypto";
import {
  encryptSecret,
  generateGatewayApiKey,
  hashPassword,
  signSessionToken,
  verifyPassword,
} from "../../crypto";
import { ZAI_FREE_MODELS } from "../../providersV2";
import { buildMaskedKeyRecord } from "../../store";
import { HttpError } from "../../../validation";

/** Dashboard authentication and first-run onboarding. */
export function registerAuthRoutes(app: Express, ctx: AppContext): void {
  const { store, router: gatewayRouter } = ctx;

  app.get("/api/auth/status", (req, res) => {
    const data = store.get();
    const envPass = Boolean(process.env.WMADAPTER_ADMIN_PASSWORD?.trim());
    const onboardingRequired = !data.onboardingComplete && !envPass && !data.auth.adminPasswordHash;
    const token = extractAdminToken(req);
    const authenticated = Boolean(verifySessionToken(token));

    res.json({
      onboardingRequired,
      authenticated,
      driverMode: gatewayRouter.getBrowserDriver().mode,
      envPasswordOverride: envPass,
    });
  });

  app.post("/api/onboarding/complete", (req, res) => {
    const data = store.get();
    const envPass = process.env.WMADAPTER_ADMIN_PASSWORD?.trim();
    if (data.onboardingComplete || data.auth.adminPasswordHash || envPass) {
      throw new HttpError(409, "Onboarding already completed");
    }

    const body = (req.body ?? {}) as {
      adminPassword?: string;
      gatewayApiKey?: string;
      geminiApiKeys?: Array<{ projectLabel?: string; apiKey?: string }>;
      zaiApiKeys?: Array<{ projectLabel?: string; apiKey?: string }>;
      enableDeepSeekWeb?: boolean;
      enableQwenWeb?: boolean;
      enableAiStudioWeb?: boolean;
      enableZaiWeb?: boolean;
    };

    const password = String(body.adminPassword ?? "");
    if (password.length < 8) {
      throw new HttpError(400, "Admin password must be at least 8 characters");
    }

    const gatewayKey = body.gatewayApiKey?.trim() || generateGatewayApiKey();
    store.update((draft) => {
      draft.onboardingComplete = true;
      draft.auth.adminPasswordHash = hashPassword(password);
      draft.auth.encryptedGatewayApiKey = encryptSecret(gatewayKey);

      if (Array.isArray(body.geminiApiKeys)) {
        for (const k of body.geminiApiKeys) {
          if (k.apiKey && k.apiKey.trim()) {
            draft.geminiPool.keys.push(
              buildMaskedKeyRecord(k.projectLabel || "primary-free-project", k.apiKey),
            );
          }
        }
      }
      if (Array.isArray(body.zaiApiKeys)) {
        for (const k of body.zaiApiKeys) {
          if (k.apiKey && k.apiKey.trim()) {
            draft.zaiPool.keys.push(
              buildMaskedKeyRecord(k.projectLabel || "zai-free-project", k.apiKey, 20, 2000, [
                ...ZAI_FREE_MODELS,
              ]),
            );
          }
        }
      }
      if (typeof body.enableDeepSeekWeb === "boolean") {
        draft.webProviders.deepseek_web.enabled = body.enableDeepSeekWeb;
      }
      if (typeof body.enableQwenWeb === "boolean") {
        draft.webProviders.qwen_web.enabled = body.enableQwenWeb;
      }
      if (typeof body.enableAiStudioWeb === "boolean") {
        draft.webProviders.ai_studio_web.enabled = body.enableAiStudioWeb;
      }
      if (typeof body.enableZaiWeb === "boolean") {
        draft.webProviders.z_ai_web.enabled = body.enableZaiWeb;
      }
    });
    store.appendLog(
      "info",
      "gateway",
      "onboarding_completed",
      "First-run VPS onboarding completed via Web UI",
    );

    const token = signSessionToken();
    setAdminCookie(req, res, token);
    res.json({
      ok: true,
      token,
      gatewayApiKey: gatewayKey,
    });
  });

  app.post("/api/auth/login", (req, res) => {
    const body = (req.body ?? {}) as { password?: string };
    const password = String(body.password ?? "");
    if (!password) {
      throw new HttpError(400, "Password is required");
    }

    const data = store.get();
    const envPass = process.env.WMADAPTER_ADMIN_PASSWORD?.trim();
    let valid = false;

    if (envPass) {
      const a = Buffer.from(password, "utf8");
      const b = Buffer.from(envPass, "utf8");
      valid = a.length === b.length && crypto.timingSafeEqual(a, b);
    } else if (data.auth.adminPasswordHash) {
      valid = verifyPassword(password, data.auth.adminPasswordHash);
    }

    if (!valid) {
      throw new HttpError(401, "Invalid admin password");
    }

    const token = signSessionToken();
    setAdminCookie(req, res, token);
    res.json({ ok: true, token });
  });

  app.post("/api/auth/logout", (req, res) => {
    clearAdminCookie(req, res);
    res.json({ ok: true });
  });

  /* -------------------------------------------------------------------------- */
  /* Scoped One-Time Human Challenge Verification Endpoints (/challenge/:token) */
  /* -------------------------------------------------------------------------- */
}
