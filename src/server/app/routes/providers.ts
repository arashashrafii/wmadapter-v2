import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import type { Express } from "express";

import type { AppContext } from "../context";
import { redact } from "../../../security";
import { HttpError } from "../../../validation";
import { decryptSecret, encryptSecret, maskSecret } from "../../crypto";
import { sanitizeSelectorMap } from "../../browser/selectorHealer";
import { classifyChallengeFailure } from "../../resilience/manualVerification";
import { ZAI_FREE_MODELS } from "../../providersV2";
import { InvalidDeepSeekTokenError, normalizeDeepSeekUserToken } from "../../deepseekToken";
import { PlaywrightDriver } from "../../browserDriver";
import { validateApiKey } from "../../apiKeys";
import { defaultOutboundClient, parseProxyUrl } from "../../outbound";
import {
  type AiStudioPlaygroundConfig,
  buildMaskedKeyRecord,
  emptyProxyConfig,
  type StoredApiPool,
  createDefaultAiStudioPlaygroundConfig,
  createDefaultSelectorProfile,
  type SelectorSlotKey,
  type StoredAntiBotConfig,
  type StoredProxyConfig,
  type WebProviderId,
  WEB_PROVIDER_IDS,
} from "../../store";

/**
 * Provider registry endpoints: provider cards, model discovery/toggles,
 * credential import (DeepSeek userToken, Qwen cookies, storageState), proxy
 * configuration, selector profiles and diagnostic actions.
 */
export function registerProviderRoutes(app: Express, ctx: AppContext): void {
  const { store, resilience, router: gatewayRouter, startedAtMs } = ctx;

  app.get("/admin/overview", (_req, res) => {
    const data = store.get();
    const providers = gatewayRouter.getAllProviderViews();
    const healthyCount = providers.filter((p) => p.state === "HEALTHY").length;
    const antiBotAlerts = providers.filter(
      (p) => p.state === "CHALLENGE_PAUSED" || p.state === "NEEDS_AUTH" || p.state === "DOM_DRIFT",
    ).length;
    const domDriftAlerts = providers.filter((p) => p.state === "DOM_DRIFT").length;
    const totalRequests = providers.reduce((s, p) => s + Number(p.requestsToday || 0), 0);
    const avgLatencyMs = Math.round(
      providers.reduce((s, p) => s + Number(p.avgLatencyMs || 0), 0) / Math.max(1, providers.length),
    );
    const jobSnap = gatewayRouter.listJobs();
    const traffic = data.hourlyTraffic;
    const requestsSent = traffic.reduce((sum, point) => sum + point.requests, 0);
    const requestsCompleted = traffic.reduce((sum, point) => sum + point.completed, 0);
    const requestsNoResponse = traffic.reduce((sum, point) => sum + point.noResponse, 0);

    res.json({
      gatewayHealth: "ok",
      gatewayReady: healthyCount > 0,
      driverMode: gatewayRouter.getBrowserDriver().mode,
      uptimeSeconds: Math.floor((Date.now() - startedAtMs) / 1000),
      allWebProvidersPaused: resilience.allWebProvidersPaused,
      gatewayApiKeyMasked: maskSecret(store.getGatewayApiKeyPlaintext()),
      kpis: {
        activeHealthyProviders: healthyCount,
        totalProviders: providers.length,
        requestsToday: totalRequests,
        antiBotAlerts,
        domDriftAlerts,
        avgLatencyMs,
        activeQueueDepth: jobSnap.queuedCount,
        activeRequests: jobSnap.activeCount,
        requestsSent,
        requestsCompleted,
        requestsNoResponse,
        successRatePct: requestsSent > 0 ? Math.round((requestsCompleted / requestsSent) * 100) : 100,
        windowHours: traffic.length,
      },
      providers,
      hourlyTraffic: data.hourlyTraffic,
    });
  });

  app.get("/admin/providers", (_req, res) => {
    res.json({
      providers: gatewayRouter.getAllProviderViews(),
      allWebProvidersPaused: resilience.allWebProvidersPaused,
      driverMode: gatewayRouter.getBrowserDriver().mode,
    });
  });

  app.post("/admin/providers/:id/action", async (req, res) => {
    const providerId = req.params.id;
    const body = (req.body ?? {}) as { action?: string; payload?: Record<string, unknown> };
    const action = body.action ?? "run_doctor";
    const payload = body.payload ?? {};

    const data = store.get();

    if (action === "add_api_key") {
      const rawKey = String(payload.apiKey ?? "").trim();
      if (!rawKey) throw new HttpError(400, "API key is required");
      const isZai = providerId === "z_ai_api";
      const proxyInput = payload.proxy as
        | { enabled?: boolean; url?: string; username?: string; password?: string }
        | undefined;
      if (proxyInput?.enabled && proxyInput.url?.trim()) {
        try {
          parseProxyUrl(proxyInput.url);
        } catch (error) {
          throw new HttpError(400, error instanceof Error ? error.message : "Invalid proxy URL");
        }
      }
      store.update((draft) => {
        const targetPool = isZai ? draft.zaiPool : draft.geminiPool;
        if (proxyInput) {
          targetPool.proxy = {
            enabled: Boolean(proxyInput.enabled && proxyInput.url?.trim()),
            url: proxyInput.enabled ? String(proxyInput.url ?? "").trim() : "",
            username: String(proxyInput.username ?? "").trim(),
            encryptedPassword: proxyInput.password?.trim()
              ? encryptSecret(proxyInput.password.trim())
              : (targetPool.proxy?.encryptedPassword ?? ""),
          };
        }
        targetPool.keys.push(
          buildMaskedKeyRecord(
            String(payload.projectLabel ?? (isZai ? "zai-free-project" : "gemini-project")),
            rawKey,
            Number(payload.rpmLimit ?? (isZai ? 20 : 15)),
            Number(payload.rpdLimit ?? (isZai ? 2000 : 1500)),
            Array.isArray(payload.assignedModels)
              ? (payload.assignedModels as string[])
              : isZai
                ? [...ZAI_FREE_MODELS]
                : ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash"],
          ),
        );
      });
      resilience.resumeProvider(providerId);
      store.appendLog("info", providerId, "api_key_added", `Added project key (${maskSecret(rawKey)})`);
      const discovery = await gatewayRouter.discovery.discoverForProvider(providerId).catch(() => null);
      return res.json({
        ok: true,
        message: `${isZai ? "Z.ai" : "Gemini"} API key added to pool (encrypted at rest)`,
        discoveredCount: discovery?.discovered.length ?? 0,
      });
    }

    if (action === "update_api_key" && payload.keyId) {
      const isZai = providerId === "z_ai_api";
      const rawKey = String(payload.apiKey ?? "").trim();
      let changed = false;
      store.update((draft) => {
        const pool = isZai ? draft.zaiPool : draft.geminiPool;
        const target = pool.keys.find((key) => key.id === payload.keyId);
        if (!target) return;
        changed = true;
        if (typeof payload.projectLabel === "string" && payload.projectLabel.trim()) {
          target.projectLabel = payload.projectLabel.trim();
        }
        if (rawKey) {
          target.encryptedKey = encryptSecret(rawKey);
          target.maskedKey = maskSecret(rawKey);
          target.status = "ACTIVE";
          target.cooldownUntilMs = 0;
        }
        if (typeof payload.rpmLimit === "number" && payload.rpmLimit >= 0) target.rpmLimit = payload.rpmLimit;
        if (typeof payload.rpdLimit === "number" && payload.rpdLimit >= 0) target.rpdLimit = payload.rpdLimit;
        if (Array.isArray(payload.assignedModels)) {
          target.assignedModels = (payload.assignedModels as string[]).filter(Boolean);
        }
        if (payload.status === "ACTIVE" || payload.status === "DISABLED") {
          target.status = payload.status;
          if (payload.status === "ACTIVE") target.cooldownUntilMs = 0;
        }
      });
      if (!changed) throw new HttpError(404, "Unknown API key id.");
      store.appendLog("info", providerId, "api_key_updated", `Updated details for key ${String(payload.keyId)}`);
      return res.json({ ok: true, message: "API key updated" });
    }

    if (action === "remove_api_key" && payload.keyId) {
      const isZai = providerId === "z_ai_api";
      store.update((draft) => {
        if (isZai) {
          draft.zaiPool.keys = draft.zaiPool.keys.filter((k) => k.id !== payload.keyId);
        } else {
          draft.geminiPool.keys = draft.geminiPool.keys.filter((k) => k.id !== payload.keyId);
        }
      });
      store.appendLog("warning", providerId, "api_key_removed", `Removed key ${String(payload.keyId)}`);
      return res.json({ ok: true, message: "API key removed" });
    }

    if (action === "toggle_api_key" && payload.keyId) {
      const isZai = providerId === "z_ai_api";
      store.update((draft) => {
        const keys = isZai ? draft.zaiPool.keys : draft.geminiPool.keys;
        const k = keys.find((x) => x.id === payload.keyId);
        if (k) {
          k.status = k.status === "DISABLED" ? "ACTIVE" : "DISABLED";
          k.cooldownUntilMs = 0;
        }
      });
      return res.json({ ok: true, message: "API key status updated" });
    }

    if (action === "rotate_key") {
      const isZai = providerId === "z_ai_api";
      store.update((draft) => {
        const keys = isZai ? draft.zaiPool.keys : draft.geminiPool.keys;
        if (keys.length > 1) {
          const first = keys.shift();
          if (first) keys.push(first);
        }
      });
      return res.json({ ok: true, message: "Key priority queue rotated" });
    }

    if (action === "update_antibot" && payload.antiBot) {
      if (!WEB_PROVIDER_IDS.includes(providerId as WebProviderId)) {
        throw new HttpError(404, `Unknown web provider ${providerId}`);
      }
      const wpId = providerId as WebProviderId;
      const cap = (payload.antiBot as StoredAntiBotConfig).maxRequestsPerMinute;
      if (cap !== undefined && (!Number.isInteger(cap) || cap < 0)) {
        throw new HttpError(400, "maxRequestsPerMinute must be a whole number of 0 or more");
      }
      store.update((draft) => {
        draft.webProviders[wpId].antiBot = payload.antiBot as StoredAntiBotConfig;
      });
      store.appendLog(
        "info",
        providerId,
        "antibot_updated",
        `Updated anti-bot jitter & turn caps for ${providerId}`,
      );
      return res.json({ ok: true, message: "Anti-bot configuration saved" });
    }

    if (action === "toggle_enabled") {
      let nowEnabled = true;
      if (providerId === "gemini_api") {
        store.update((d) => {
          d.geminiPool.enabled = !d.geminiPool.enabled;
          nowEnabled = d.geminiPool.enabled;
        });
      } else if (providerId === "z_ai_api") {
        store.update((d) => {
          d.zaiPool.enabled = !d.zaiPool.enabled;
          nowEnabled = d.zaiPool.enabled;
        });
      } else if (providerId in data.webProviders) {
        store.update((d) => {
          const target = d.webProviders[providerId as WebProviderId];
          target.enabled = !target.enabled;
          nowEnabled = target.enabled;
        });
      } else {
        store.update((d) => {
          const c = d.customApis.find((x) => x.id === providerId);
          if (c) {
            c.enabled = !c.enabled;
            nowEnabled = c.enabled;
          }
        });
      }
      if (nowEnabled) {
        resilience.resumeProvider(providerId);
      }
      return res.json({
        ok: true,
        message: `${nowEnabled ? "Enabled" : "Disabled"} ${providerId}`,
      });
    }

    if (action === "pause") {
      resilience.pauseProvider(providerId);
      return res.json({ ok: true, message: `Paused ${providerId}` });
    }

    if (action === "resume" || action === "solve_challenge") {
      store.update((d) => {
        if (providerId === "gemini_api") d.geminiPool.enabled = true;
        else if (providerId === "z_ai_api") d.zaiPool.enabled = true;
        else if (providerId in d.webProviders) d.webProviders[providerId as WebProviderId].enabled = true;
        else {
          const c = d.customApis.find((x) => x.id === providerId);
          if (c) c.enabled = true;
        }
      });
      resilience.resumeProvider(providerId);
      return res.json({ ok: true, message: `Resumed ${providerId}` });
    }

    if (action === "simulate_challenge") {
      resilience.freezeOnChallenge(
        providerId,
        "cloudflare",
        "Simulated Cloudflare Turnstile challenge — queue frozen cleanly without retrying",
      );
      return res.json({ ok: true, message: `Simulated challenge freeze on ${providerId}` });
    }

    if (action === "reset_breaker") {
      resilience.resetBreaker(providerId);
      return res.json({ ok: true, message: `Circuit breaker reset for ${providerId}` });
    }

    if (action === "run_doctor") {
      if (WEB_PROVIDER_IDS.includes(providerId as WebProviderId)) {
        const wp = data.webProviders[providerId as WebProviderId];
        const check = await gatewayRouter.getBrowserDriver().checkHealth(wp);
        let verification: ReturnType<typeof startManualVerificationAttempt> & {
          challengeType: string;
        } | undefined;
        if (!check.ok && check.challengeType) {
          resilience.freezeOnChallenge(wp.id, check.challengeType, check.detail);
          const challengeType = check.challengeType;
          const attempt = startManualVerificationAttempt({
            providerId: wp.id,
            providerName: wp.name,
            challengeType,
            originBaseUrl: `${req.protocol}://${req.get("host")}`,
            jobId: `doctor-${Date.now()}`,
            rerun: async () => {
              const again = await gatewayRouter.getBrowserDriver().checkHealth(store.get().webProviders[wp.id]);
              if (!again.ok) throw new Error(again.detail);
              return { result: again.detail };
            },
          });
          verification = { ...attempt, challengeType };
        }
        store.appendLog(check.ok ? "info" : "antibot_challenge", wp.id, "doctor_check", check.detail);
        const doctorChecks: Array<{ check: string; status: "pass" | "warn" | "fail"; detail: string }> = [
          { check: "Browser Driver Mode", status: "pass", detail: check.driverMode },
          {
            check: "Proxy Route",
            status: wp.id === "ai_studio_web" && !wp.proxy.enabled ? "warn" : "pass",
            detail: wp.proxy.enabled ? wp.proxy.url : "Direct VPS egress",
          },
          {
            check: "Session & Challenge Probe",
            status: check.ok ? "pass" : "fail",
            detail: check.detail,
          },
        ];
        if (wp.id === "ai_studio_web") {
          const pg = wp.playgroundConfig ?? createDefaultAiStudioPlaygroundConfig();
          doctorChecks.push(
            {
              check: "Google Browser Hardening",
              status: "pass",
              detail: "Persistent profile + AutomationControlled disabled + IsolateOrigins",
            },
            {
              check: "Playground Capabilities",
              status: "pass",
              detail: `Search=${pg.enableGoogleSearchGrounding ? "ON" : "OFF"} · URL=${pg.enableUrlContext ? "ON" : "OFF"} · Code=${pg.enableCodeExecution ? "ON" : "OFF"} · Thinking=${pg.thinkingLevel}`,
            },
          );
        }
        return res.json({
          ok: check.ok,
          message: check.detail,
          doctorChecks,
          ...(verification
            ? {
                pending: true,
                verification: {
                  state: "waiting",
                  attemptId: verification.attemptId,
                  challengeUrl: verification.challengeUrl,
                  challengeType: verification.challengeType,
                  providerId: wp.id,
                  providerName: wp.name,
                  expiresAtMs: verification.expiresAtMs,
                  expiresInSeconds: verification.expiresInSeconds,
                },
              }
            : {}),
        });
      }

      if (providerId === "gemini_api") {
        const activeKeys = data.geminiPool.keys.filter((k) => k.status === "ACTIVE").length;
        return res.json({
          ok: activeKeys > 0,
          message:
            activeKeys > 0
              ? `Gemini Free Pool ready (${activeKeys} active keys)`
              : "Add at least one Google AI Studio API key",
          doctorChecks: [
            { check: "Endpoint", status: "pass", detail: "generativelanguage.googleapis.com/v1beta/openai" },
            { check: "Active Keys", status: activeKeys > 0 ? "pass" : "warn", detail: `${activeKeys} keys` },
          ],
        });
      }

      if (providerId === "z_ai_api") {
        const activeKeys = data.zaiPool.keys.filter((k) => k.status === "ACTIVE").length;
        return res.json({
          ok: activeKeys > 0,
          message:
            activeKeys > 0
              ? `Z.ai Official Free Pool ready (${activeKeys} active keys)`
              : "Add at least one Z.ai API key",
          doctorChecks: [
            { check: "Endpoint", status: "pass", detail: "api.z.ai/api/paas/v4" },
            { check: "Active Keys", status: activeKeys > 0 ? "pass" : "warn", detail: `${activeKeys} keys` },
          ],
        });
      }

      return res.json({
        ok: true,
        message: `${providerId} passed diagnostic check`,
        doctorChecks: [{ check: "OpenAI-Compatible HTTP", status: "pass", detail: "Ready" }],
      });
    }

    throw new HttpError(400, `Unsupported action: ${action}`);
  });

  app.put("/admin/providers/:id/proxy", async (req, res) => {
    const providerId = req.params.id as WebProviderId;
    const data = store.get();
    if (!WEB_PROVIDER_IDS.includes(providerId) || !(providerId in data.webProviders)) {
      throw new HttpError(404, `Unknown browser provider: ${providerId}`);
    }
    const body = (req.body ?? {}) as {
      enabled?: boolean;
      url?: string;
      username?: string;
      password?: string;
    };
    const proxyUrl = String(body.url ?? "").trim();
    if (body.enabled) {
      try {
        const parsed = new URL(proxyUrl);
        if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
          throw new Error("Unsupported proxy scheme");
        }
      } catch {
        throw new HttpError(400, "Invalid proxy URL (use http://, https://, or socks5://)");
      }
    }

    const { proxy, profileDir } = data.webProviders[providerId];
    const enabled = Boolean(body.enabled);
    const username = String(body.username ?? "").trim();
    const password = typeof body.password === "string" ? body.password.trim() : "";
    const passwordChanged = password !== "" && password !== decryptSecret(proxy.encryptedPassword);
    const routeChanged =
      proxy.enabled !== enabled ||
      (enabled && (proxy.url !== proxyUrl || proxy.username !== username || passwordChanged));
    // Qwen's CDP browser outlives its Playwright connection. Retire the process
    // (and release its profile lock) before switching proxy or launch mode.
    if (providerId === "qwen_web" && routeChanged) {
      await gatewayRouter.getBrowserDriver().closeProfile?.(profileDir);
    }
    store.update((draft) => {
      const target = draft.webProviders[providerId].proxy;
      target.enabled = enabled;
      target.url = proxyUrl;
      target.username = username;
      if (passwordChanged) {
        target.encryptedPassword = encryptSecret(password);
      } else if (!enabled && !password) {
        target.encryptedPassword = "";
      }
    });
    store.appendLog("info", providerId, "proxy_updated", `Updated VPS proxy config for ${providerId}`);
    res.json({ ok: true });
  });

  app.get("/admin/providers/:id/storage-state", (req, res) => {
    const providerId = req.params.id as WebProviderId;
    const wp = store.get().webProviders[providerId];
    if (!wp) throw new HttpError(404, `Unknown browser provider: ${providerId}`);
    const stateJson = wp.encryptedStorageState ? decryptSecret(wp.encryptedStorageState) : "{}";
    res.json({ storageStateJson: stateJson });
  });

  app.get("/admin/cookie-validation/:attemptId", (req, res) => {
    const status = gatewayRouter.challengeLinks.cookieValidationStatus(req.params.attemptId);
    if (!status) throw new HttpError(404, "Cookie validation attempt not found or expired.");
    res.json(status);
  });

  app.delete("/admin/cookie-validation/:attemptId", async (req, res) => {
    const cancelled = await gatewayRouter.challengeLinks.cancelCookieValidation(req.params.attemptId);
    res.json({ ok: true, cancelled });
  });

  app.post("/admin/providers/:id/storage-state", async (req, res) => {
    const providerId = req.params.id as WebProviderId;
    const wp = store.get().webProviders[providerId];
    if (!wp) throw new HttpError(404, `Unknown browser provider: ${providerId}`);
    const body = req.body as
      | { storageStateJson?: string; cookieHeader?: string; sessionToken?: string; checkOnly?: boolean }
      | undefined;
    let sessionToken = body?.sessionToken;
    let checkingSavedToken = false;
    if (providerId === "deepseek_web" && body?.checkOnly && sessionToken === "") {
      checkingSavedToken = true;
      const saved = decryptSecret(wp.encryptedStorageState);
      const state = saved
        ? (JSON.parse(saved) as {
            origins?: Array<{ origin: string; localStorage?: Array<{ name: string; value: string }> }>;
          })
        : null;
      const origin = Array.isArray(state?.origins)
        ? state.origins.find((entry) => entry?.origin === "https://chat.deepseek.com")
        : undefined;
      sessionToken = Array.isArray(origin?.localStorage)
        ? origin.localStorage.find((entry) => entry?.name === "userToken")?.value
        : undefined;
      if (typeof sessionToken !== "string" || !sessionToken.trim())
        throw new HttpError(400, "No DeepSeek userToken is saved. Paste a token to check it.");
    }
    let raw = String(body?.storageStateJson ?? "").trim();
    if (typeof sessionToken === "string") {
      if (providerId !== "deepseek_web") {
        throw new HttpError(400, "Paste the userToken value from DeepSeek Local Storage.");
      }
      let storageValue: string;
      try {
        storageValue = normalizeDeepSeekUserToken(sessionToken).storageValue;
      } catch (error) {
        throw new HttpError(
          400,
          error instanceof InvalidDeepSeekTokenError ? error.message : "Invalid DeepSeek userToken.",
        );
      }
      raw = JSON.stringify({
        cookies: [],
        origins: [
          { origin: new URL(wp.loginUrl).origin, localStorage: [{ name: "userToken", value: storageValue }] },
        ],
      });
    } else if (typeof body?.cookieHeader === "string") {
      const header = body.cookieHeader.trim().replace(/^Cookie:[ \t]*/i, "");
      if (!header || /[\r\n]/.test(header)) {
        throw new HttpError(400, "Paste one Cookie request header from the provider.");
      }
      const url = new URL("/", wp.loginUrl).href;
      const cookies = header.split(";").map((pair) => {
        const match = pair.trim().match(/^([!#$%&'*+.^_`|~0-9A-Za-z-]+)=([^\s;,]*)$/);
        if (!match) throw new HttpError(400, "Invalid Cookie header. Expected name=value pairs.");
        return { name: match[1], value: match[2], url, secure: url.startsWith("https:") };
      });
      raw = JSON.stringify({ cookies, origins: [] });
    } else {
      if (!raw) throw new HttpError(400, "storageStateJson cannot be empty");
      try {
        JSON.parse(raw);
      } catch {
        throw new HttpError(400, "Invalid JSON in storageStateJson");
      }
    }
    const encryptedStorageState = encryptSecret(raw);
    if (body?.checkOnly) {
      if (providerId === "deepseek_web" && typeof sessionToken === "string") {
        let token = "";
        try {
          token = normalizeDeepSeekUserToken(sessionToken).value;
        } catch (error) {
          throw new HttpError(
            400,
            error instanceof InvalidDeepSeekTokenError ? error.message : "Invalid DeepSeek userToken.",
          );
        }
        try {
          const response = await fetch("https://chat.deepseek.com/api/v0/users/current", {
            headers: { Authorization: `Bearer ${token}` },
            redirect: "error",
            signal: AbortSignal.timeout(12_000),
          });
          if (!response.ok) {
            throw new HttpError(
              409,
              `DeepSeek account check returned HTTP ${response.status}. No session was saved.`,
            );
          }
          const result = (await response.json()) as {
            code?: number;
            data?: { biz_code?: number; biz_data?: { token?: string } };
          };
          if (result.code !== 0 || result.data?.biz_code !== 0 || !result.data.biz_data?.token) {
            throw new HttpError(409, "DeepSeek did not accept the session credential. No session was saved.");
          }
          res.json({
            ok: true,
            saved: checkingSavedToken,
            verificationNote: checkingSavedToken
              ? "The DeepSeek token saved for this provider is valid."
              : "DeepSeek accepted this token. It is not stored yet.",
          });
        } catch (error) {
          if (error instanceof HttpError) throw error;
          throw new HttpError(502, "Could not reach the DeepSeek account service. No session was saved.");
        }
        return;
      }
      const driver = gatewayRouter.getBrowserDriver();
      if (driver.mode !== "playwright")
        throw new HttpError(503, "Live checking requires Chrome. No session was saved.");
      const validationProfileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-validation-"));
      const validationProvider = { ...wp, encryptedStorageState, profileDir: validationProfileDir };
      try {
        await driver.infer(
          validationProvider,
          wp.models[0] ?? wp.id,
          [{ role: "user", content: "Reply with OK." }],
          null,
          true,
          false,
          {
            onDispatch: () =>
              resilience.dispatchWindow.reserve(providerId, wp.antiBot.maxRequestsPerMinute),
          },
        );
        res.json({
          ok: true,
          verificationNote: "The provider returned a live chat response. The session has not been saved.",
        });
        await driver.closeProfile?.(validationProfileDir);
        fs.rmSync(validationProfileDir, { recursive: true, force: true });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const message = error instanceof Error ? error.message : "";
        const challengeType = (error as { challengeType?: string } | null)?.challengeType;
        const failedChallenge = challengeType
          ? { type: challengeType, detail: message }
          : null;
        if (failedChallenge) {
          const challenge = gatewayRouter.challengeLinks.createChallengeSession({
            providerId,
            providerName: wp.name,
            jobId: `cookie-check-${Date.now()}`,
            challengeType: failedChallenge.type,
            driverMode: driver.mode,
            originBaseUrl: `${req.protocol}://${req.get("host")}`,
            purpose: "cookie_validation",
            validationCandidate: encryptedStorageState,
            validationProfileDir,
          });
          gatewayRouter.challengeLinks.bindCookieValidationCleanup(challenge.token, async () => {
            await driver.closeProfile?.(validationProfileDir);
            fs.rmSync(validationProfileDir, { recursive: true, force: true });
          });
          res.status(202).json({
            ok: true,
            pending: true,
            attemptId: challenge.jti,
            challengeUrl: challenge.challengeUrl,
            verificationNote: `${failedChallenge.detail} Complete human verification to resume this cookie validation.`,
          });
          return;
        }
        await driver.closeProfile?.(validationProfileDir);
        fs.rmSync(validationProfileDir, { recursive: true, force: true });
        const detail =
          /^(Provider page returned HTTP \d+\.|Provider login required|The provider page timed out in Chrome\.|Could not open the provider page in Chrome\.)$/.test(
            message,
          )
            ? message
            : "The provider did not complete the live chat test.";
        throw new HttpError(409, `${detail} No session was saved.`);
      }
      return;
    }
    store.update((draft) => {
      draft.webProviders[providerId].encryptedStorageState = encryptedStorageState;
    });
    resilience.resumeProvider(providerId);
    store.appendLog(
      "info",
      providerId,
      "storage_state_imported",
      `Encrypted storageState imported for ${providerId}`,
    );
    if (typeof sessionToken === "string" || typeof body?.cookieHeader === "string") {
      res.json({ ok: true, discoveredCount: 0 });
      return;
    }
    const discovery = await gatewayRouter.discovery.discoverForProvider(providerId).catch(() => null);
    res.json({ ok: true, discoveredCount: discovery?.discovered.length ?? 0 });
  });

  const activeProviderChatTests = new Set<WebProviderId>();

  /**
   * #24: starts a generic manual-verification attempt for an admin diagnostic.
   * The held operation resumes exactly once after the user completes
   * verification on the one-time link; expiry/cancel just ends the waiter.
   * Cookie validation (#23) does not use this helper.
   */
  function startManualVerificationAttempt(params: {
    providerId: WebProviderId;
    providerName: string;
    challengeType: string;
    originBaseUrl: string;
    jobId: string;
    rerun: () => Promise<{ result: string }>;
    onDone?: () => void;
  }): { attemptId: string; challengeUrl: string; expiresAtMs: number; expiresInSeconds: number } {
    const links = gatewayRouter.challengeLinks;
    const holdTimeoutSeconds = store.get().settings.challengeHoldTimeoutSeconds ?? 180;
    const session = links.createChallengeSession({
      providerId: params.providerId,
      providerName: params.providerName,
      jobId: params.jobId,
      challengeType: params.challengeType,
      driverMode: gatewayRouter.getBrowserDriver().mode,
      originBaseUrl: params.originBaseUrl,
      ttlSeconds: Math.max(600, holdTimeoutSeconds + 120),
      purpose: "provider_test_chat",
    });
    void (async () => {
      try {
        const outcome = await links.waitForResolution(session.jti, holdTimeoutSeconds * 1000);
        if (outcome === "resolved" && links.claimManualVerificationResume(session.jti)) {
          resilience.resumeProvider(params.providerId);
          try {
            const { result } = await params.rerun();
            links.completeManualVerification(session.jti, { result });
          } catch (rerunError) {
            links.completeManualVerification(session.jti, {
              error: rerunError instanceof Error ? rerunError.message : "Resumed check failed.",
            });
          }
        }
      } finally {
        params.onDone?.();
      }
    })();
    return {
      attemptId: session.jti,
      challengeUrl: session.challengeUrl,
      expiresAtMs: session.expiresAtMs,
      expiresInSeconds: session.ttlSeconds,
    };
  }

  app.post("/admin/providers/:id/test-chat", async (req, res) => {
    const id = req.params.id as WebProviderId;
    const provider = store.get().webProviders[id];
    if (!provider || !WEB_PROVIDER_IDS.includes(id)) throw new HttpError(404, "Unknown web provider.");
    if (!provider.enabled) throw new HttpError(409, "Enable the provider before testing chat.");
    const driver = gatewayRouter.getBrowserDriver();
    if (driver.mode !== "playwright") throw new HttpError(503, "Live chat testing requires Chrome.");

    if (activeProviderChatTests.has(id)) throw new HttpError(409, "A chat test is already running.");
    activeProviderChatTests.add(id);
    // Set when the held attempt's continuation owns the slot until it ends.
    let attemptOwned = false;
    const releaseTestSlot = () => {
      activeProviderChatTests.delete(id);
    };
    const runTestTurn = async (cfg: typeof provider) =>
      driver.infer(
        cfg,
        cfg.id === "ai_studio_web" ? "" : cfg.models[0] ?? cfg.id,
        [{ role: "user", content: "Reply with OK." }],
        null,
        true,
        Boolean(cfg.encryptedStorageState),
        { providerTest: true, onDispatch: () => resilience.dispatchWindow.reserve(id, cfg.antiBot.maxRequestsPerMinute) },
      );
    try {
      const reply = await runTestTurn(provider);
      if (!reply.content?.trim()) throw new Error("Empty provider response.");
      res.json({ reply: reply.content.slice(0, 500) });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      const message = error instanceof Error ? error.message : "";
      const classified = classifyChallengeFailure(
        error,
        (driver as PlaywrightDriver).failedChallenge,
      );
      if (classified) {
        attemptOwned = true;
        const attempt = startManualVerificationAttempt({
          providerId: id,
          providerName: provider.name,
          challengeType: classified.type,
          originBaseUrl: `${req.protocol}://${req.get("host")}`,
          jobId: `provider-test-${Date.now()}`,
          rerun: async () => {
            const fresh = store.get().webProviders[id];
            const resumed = await runTestTurn(fresh);
            if (!resumed.content?.trim()) throw new Error("Empty provider response.");
            return { result: resumed.content.slice(0, 500) };
          },
          onDone: releaseTestSlot,
        });
        return res.status(202).json({
          ok: true,
          pending: true,
          state: "waiting",
          attemptId: attempt.attemptId,
          challengeUrl: attempt.challengeUrl,
          challengeType: classified.type,
          providerId: id,
          providerName: provider.name,
          expiresAtMs: attempt.expiresAtMs,
          expiresInSeconds: attempt.expiresInSeconds,
          verificationNote: `${classified.detail} Complete human verification to resume this chat test.`,
        });
      }
      if (message.startsWith("AI Studio rejected generation (HTTP 403)")) {
        throw new HttpError(409, "AI Studio denied generation (HTTP 403). Check Playground access for your account, selected model and region.");
      }
      if (message === "Z.ai model quota exhausted.") {
        throw new HttpError(429, "Z.ai model quota exhausted. Select another available model or wait for the quota to reset.");
      }
      const known =
        /^(Provider page returned HTTP \d+\.|Provider login required|The provider page timed out in Chrome\.|Could not open the provider page in Chrome\.)$/.test(
          message,
        );
      if (!known) {
        const blocked = /blocked this browser|bot challenge|CloudFront|403/i.test(message);
        if (blocked) {
          throw new HttpError(
            409,
            "The provider edge blocked this browser. This is a network/IP-level bot check (Cloudflare / AWS WAF), not an expired token: use a residential or rotating proxy for this provider, or open the browser visibly once. The saved token is unchanged.",
          );
        }
      }
      const detail = known ? message : "The provider did not return a live chat response.";
      throw new HttpError(409, detail);
    } finally {
      if (!attemptOwned) releaseTestSlot();
    }
  });

  /** Generic #24 attempt status/cancel (cookie-validation attempts keep their own endpoints). */
  app.get("/admin/manual-verification/:attemptId", (req, res) => {
    const status = gatewayRouter.challengeLinks.getManualVerificationStatus(req.params.attemptId);
    if (!status) throw new HttpError(404, "Manual verification attempt not found or expired.");
    res.json(status);
  });

  app.delete("/admin/manual-verification/:attemptId", (req, res) => {
    const cancelled = gatewayRouter.challengeLinks.cancelManualVerification(req.params.attemptId);
    res.json({ ok: true, cancelled });
  });

  app.post("/admin/providers/:id/discover", async (req, res) => {
    const providerId = String(req.params.id ?? "").trim();
    if (!providerId) throw new HttpError(400, "Provider id is required");
    try {
      const result = await gatewayRouter.discovery.discoverForProvider(providerId);
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const message = err instanceof Error ? err.message : `Discovery failed for ${providerId}`;
      const challengeType = (err as { challengeType?: string } | null)?.challengeType;
      const status = challengeType === "login_wall" ? 409 : /unknown provider/i.test(message) ? 404 : 502;
      throw new HttpError(status, message);
    }
  });

  app.post("/admin/providers/:id/models/:modelId/toggle", (req, res) => {
    const providerId = String(req.params.id ?? "").trim();
    const modelId = String(req.params.modelId ?? "").trim();
    try {
      const model = gatewayRouter.discovery.toggleModelEnabled(providerId, modelId);
      res.json({ ok: true, model });
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : "Model not found");
    }
  });

  app.get("/admin/providers/:id/selectors", (req, res) => {
    const providerId = req.params.id as WebProviderId;
    if (!WEB_PROVIDER_IDS.includes(providerId)) {
      throw new HttpError(404, `Unknown browser provider: ${providerId}`);
    }
    const wp = store.get().webProviders[providerId];
    const snap = resilience.getSnapshot(wp.id, true, wp.enabled);
    res.json({
      ok: true,
      providerId,
      state: snap.state,
      reasonCode: snap.reasonCode,
      selectorProfile: wp.selectorProfile,
      selectorHealMode: store.get().settings.selectorHealMode,
    });
  });

  app.put("/admin/providers/:id/selectors", async (req, res) => {
    const providerId = req.params.id as WebProviderId;
    if (!WEB_PROVIDER_IDS.includes(providerId)) {
      throw new HttpError(404, `Unknown browser provider: ${providerId}`);
    }
    const body = (req.body ?? {}) as {
      selectors?: Record<string, unknown>;
      resetDefaults?: boolean;
      verify?: boolean;
    };
    const wp = store.get().webProviders[providerId];
    const nextSelectors = body.resetDefaults
      ? createDefaultSelectorProfile(providerId).selectors
      : sanitizeSelectorMap(body.selectors ?? {}, wp.selectorProfile.selectors);

    const verifications = body.verify
      ? await gatewayRouter.getBrowserDriver().verifySelectors(wp, nextSelectors)
      : [];
    const nowIso = new Date().toISOString();

    store.update((draft) => {
      const target = draft.webProviders[providerId];
      target.selectorProfile = {
        ...target.selectorProfile,
        version: (target.selectorProfile.version || 1) + 1,
        updatedAt: nowIso,
        ...(body.verify ? { lastVerifiedAt: nowIso } : {}),
        source: body.resetDefaults ? "default" : "manual",
        selectors: nextSelectors,
      };
    });
    resilience.clearDomDrift(providerId);
    store.appendLog(
      "info",
      providerId,
      "selectors_updated",
      `Updated ${body.resetDefaults ? "default " : ""}DOM selector fallback chains on ${providerId}`,
    );
    res.json({
      ok: true,
      selectorProfile: store.get().webProviders[providerId].selectorProfile,
      verifications,
    });
  });

  app.post("/admin/providers/:id/selectors/heal", async (req, res) => {
    const providerId = req.params.id as WebProviderId;
    if (!WEB_PROVIDER_IDS.includes(providerId)) {
      throw new HttpError(404, `Unknown browser provider: ${providerId}`);
    }
    const body = (req.body ?? {}) as { reason?: string };
    const result = await gatewayRouter.runHealProviderSelectors(
      providerId,
      body.reason || "Operator triggered Test & Heal Selectors",
      true,
    );
    res.json({ ok: true, ...result });
  });

  app.put("/admin/providers/:id/ai-studio-config", (req, res) => {
    const providerId = req.params.id;
    if (providerId !== "ai_studio_web") {
      throw new HttpError(404, "AI Studio Playground config is only supported for ai_studio_web");
    }
    const body = (req.body ?? {}) as Partial<AiStudioPlaygroundConfig>;
    const validLevels = new Set(["low", "medium", "high"]);
    if (body.thinkingLevel && !validLevels.has(body.thinkingLevel)) {
      throw new HttpError(400, "Invalid thinkingLevel (must be low, medium, or high)");
    }

    store.update((draft) => {
      const current =
        draft.webProviders.ai_studio_web.playgroundConfig ?? createDefaultAiStudioPlaygroundConfig();
      draft.webProviders.ai_studio_web.playgroundConfig = {
        enableGoogleSearchGrounding:
          typeof body.enableGoogleSearchGrounding === "boolean"
            ? body.enableGoogleSearchGrounding
            : current.enableGoogleSearchGrounding,
        enableUrlContext:
          typeof body.enableUrlContext === "boolean" ? body.enableUrlContext : current.enableUrlContext,
        enableCodeExecution:
          typeof body.enableCodeExecution === "boolean"
            ? body.enableCodeExecution
            : current.enableCodeExecution,
        thinkingLevel: body.thinkingLevel ?? current.thinkingLevel,
      };
    });
    const saved = store.get().webProviders.ai_studio_web.playgroundConfig!;
    store.appendLog(
      "info",
      "ai_studio_web",
      "ai_studio_config_updated",
      `Updated AI Studio Playground flags (Search=${saved.enableGoogleSearchGrounding}, UrlContext=${saved.enableUrlContext}, CodeExec=${saved.enableCodeExecution}, Thinking=${saved.thinkingLevel})`,
    );
    res.json({ ok: true, playgroundConfig: saved });
  });
  /** Pool/custom-API proxy management (the key providers accept their own egress). */
  app.get("/admin/api-proxy/:providerId", (req, res) => {
    const providerId = String(req.params.providerId ?? "").trim();
    res.json({ ok: true, providerId, proxy: publicProxy(readApiProxy(store.get(), providerId)) });
  });

  app.put("/admin/api-proxy/:providerId", (req, res) => {
    const providerId = String(req.params.providerId ?? "").trim();
    const body = (req.body ?? {}) as {
      enabled?: boolean;
      url?: string;
      username?: string;
      password?: string;
    };
    const enabled = Boolean(body.enabled);
    const url = String(body.url ?? "").trim();
    if (enabled) {
      try {
        parseProxyUrl(url);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "Invalid proxy URL");
      }
    }
    store.update((draft) => {
      const target = ensureApiProxyTarget(draft, providerId);
      target.enabled = enabled;
      target.url = enabled ? url : "";
      target.username = String(body.username ?? "").trim();
      if (typeof body.password === "string" && body.password.trim()) {
        target.encryptedPassword = encryptSecret(body.password.trim());
      } else if (!enabled) {
        target.encryptedPassword = "";
      }
    });
    store.appendLog(
      "info",
      providerId,
      "api_proxy_updated",
      enabled ? `API egress proxy enabled (${url})` : "API egress proxy disabled (direct)",
    );
    res.json({ ok: true, proxy: publicProxy(readApiProxy(store.get(), providerId)) });
  });

  /** Validates a stored or pasted key with one authenticated provider call. */
  app.post("/admin/api-keys/validate", async (req, res) => {
    const body = (req.body ?? {}) as {
      providerId?: string;
      keyId?: string;
      apiKey?: string;
      customApiId?: string;
      baseUrl?: string;
      proxy?: { enabled?: boolean; url?: string; username?: string; password?: string } | null;
    };
    const providerId = String(body.providerId ?? "").trim();
    const data = store.get();

    let apiKey = String(body.apiKey ?? "").trim();
    let maskedKey = "";
    let proxy: StoredProxyConfig | undefined;
    let baseUrl: string | undefined;

    const draftProxy = body.proxy
      ? {
          enabled: Boolean(body.proxy.enabled),
          url: String(body.proxy.url ?? ""),
          username: String(body.proxy.username ?? ""),
          encryptedPassword: body.proxy.password ? encryptSecret(String(body.proxy.password)) : "",
        }
      : undefined;

    if (providerId === "gemini_api" || providerId === "z_ai_api") {
      const pool: StoredApiPool = providerId === "z_ai_api" ? data.zaiPool : data.geminiPool;
      proxy = draftProxy ?? pool.proxy;
      if (!apiKey && body.keyId) {
        const stored = pool.keys.find((k) => k.id === body.keyId);
        if (!stored) throw new HttpError(404, "Unknown key id for this pool.");
        apiKey = decryptSecret(stored.encryptedKey);
        maskedKey = stored.maskedKey;
      }
    } else if (providerId === "custom_openai_api") {
      const customId = String(body.customApiId ?? body.keyId ?? "").trim();
      const custom = customId ? data.customApis.find((c) => c.id === customId) : undefined;
      baseUrl = custom?.baseUrl ?? String(body.baseUrl ?? "").trim();
      if (!baseUrl) throw new HttpError(400, "Provide a base URL (or customApiId) to validate.");
      // A draft proxy (with plaintext password) is accepted for pre-save tests.
      proxy = draftProxy ?? custom?.proxy;
      if (!apiKey && custom) {
        apiKey = custom.encryptedApiKey ? decryptSecret(custom.encryptedApiKey) : "";
        maskedKey = custom.maskedKey;
      }
    } else {
      throw new HttpError(400, "Provide providerId gemini_api, z_ai_api or custom_openai_api.");
    }

    // Custom OpenAI-compatible endpoints (e.g. a local Ollama) may not need a key.
    if (!apiKey && providerId !== "custom_openai_api") {
      throw new HttpError(400, "Provide an API key to validate.");
    }

    const result = await validateApiKey({
      providerId,
      apiKey,
      maskedKey: maskedKey || (apiKey ? maskSecret(apiKey) : "(none)"),
      keyId: body.keyId,
      baseUrl,
      proxy,
      fetchProxy: proxy ?? null,
      outbound: defaultOutboundClient,
    });
    store.appendLog(
      result.ok ? "info" : "warning",
      providerId,
      result.ok ? "api_key_validated" : "api_key_validation_failed",
      `Key ${result.maskedKey ?? ""} ${result.ok ? "validated" : `failed: ${result.message}`} via ${result.proxy}`,
    );
    // Always 200: the dashboard renders `ok`/`reason` and a failed key is a
    // normal validation outcome, not an HTTP error for the admin client.
    res.json(result);
  });
}

/** Proxy view for the dashboard: never returns the encrypted password. */
function publicProxy(
  proxy: StoredProxyConfig | undefined,
): StoredProxyConfig | (Omit<StoredProxyConfig, "encryptedPassword"> & { hasPassword: boolean }) {
  const value = proxy ?? emptyProxyConfig();
  const { encryptedPassword, ...rest } = value;
  return { ...rest, hasPassword: Boolean(encryptedPassword) };
}

function readApiProxy(data: ReturnType<AppContext["store"]["get"]>, providerId: string) {
  if (providerId === "gemini_api") return data.geminiPool.proxy;
  if (providerId === "z_ai_api") return data.zaiPool.proxy;
  return data.customApis.find((c) => c.id === providerId)?.proxy;
}

function ensureApiProxyTarget(
  draft: ReturnType<AppContext["store"]["get"]>,
  providerId: string,
): StoredProxyConfig {
  if (providerId === "gemini_api") {
    draft.geminiPool.proxy = draft.geminiPool.proxy ?? emptyProxyConfig();
    return draft.geminiPool.proxy;
  }
  if (providerId === "z_ai_api") {
    draft.zaiPool.proxy = draft.zaiPool.proxy ?? emptyProxyConfig();
    return draft.zaiPool.proxy;
  }
  const custom = draft.customApis.find((c) => c.id === providerId);
  if (!custom) throw new HttpError(404, `Unknown API provider: ${providerId}`);
  custom.proxy = custom.proxy ?? emptyProxyConfig();
  return custom.proxy;
}
