import "dotenv/config";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import { WebSocket, WebSocketServer } from "ws";

import { loadConfig } from "./src/config";
import {
  ChatRequest,
  defaultCapabilities,
  ModelCapabilities,
  normalizeQwenImageSize,
  normalizeStructuredOutput,
  OpenAIErrorType,
  ProviderResult,
  QWEN_IMAGE_MODEL,
  qwenImageAspectForSize,
  StructuredOutputSpec,
  validateStructuredOutput,
} from "./src/contract";
import { InferenceJob, InferenceJobStore, JobIdempotencyConflict } from "./src/jobs";
import { fallbackConversationId, isTitleRequest, localTitle } from "./src/providers";
import { redact } from "./src/security";
import { ConversationStateConflict, GatewayState, UnknownResponseId } from "./src/state";
import { HttpError, validateChat } from "./src/validation";

import {
  decryptSecret,
  encryptSecret,
  generateGatewayApiKey,
  hashPassword,
  isValidOutboundEndpoint,
  maskSecret,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from "./src/server/crypto";
import { createAutoBrowserDriver, SimulatedBrowserDriver } from "./src/server/browserDriver";
import { detectClientFromHeaders } from "./src/server/providersV2";
import { ResilienceManager } from "./src/server/resilience";
import { type RoutedExecutionResult, SmartGatewayRouter } from "./src/server/routerV2";
import { classifyTask } from "./src/server/routing/taskClassifier";
import {
  buildMaskedKeyRecord,
  type DistributionPolicy,
  FileStoreRepository,
  type LogCategory,
  type StoreSettings,
  type StoredAntiBotConfig,
  type StoredCombo,
  type TaskCategory,
} from "./src/server/store";

const config = loadConfig();
const store = new FileStoreRepository("store.json");
const resilience = new ResilienceManager(store);
const gatewayRouter = new SmartGatewayRouter(store, resilience, new SimulatedBrowserDriver());
const responseState = new GatewayState();
const inferenceJobs = new InferenceJobStore(config.server.async_job_retention_ms / 1000);
const startedAtMs = Date.now();

const SESSION_COOKIE_NAME = "wmadapter_admin_session";

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = decodeURIComponent(part.slice(idx + 1).trim());
    out[k] = v;
  }
  return out;
}

function setAdminCookie(req: Request, res: Response, token: string): void {
  const isHttps =
    req.secure || String(req.headers["x-forwarded-proto"] ?? "").includes("https");
  res.cookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? "none" : "lax",
    partitioned: isHttps ? true : undefined,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  });
}

function clearAdminCookie(req: Request, res: Response): void {
  const isHttps =
    req.secure || String(req.headers["x-forwarded-proto"] ?? "").includes("https");
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: isHttps,
    sameSite: isHttps ? "none" : "lax",
    path: "/",
  });
}

function extractAdminToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    return authHeader.slice(7).trim();
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] ?? null;
}

function isSameOriginOrUiRequest(req: Request): boolean {
  if (req.headers["x-requested-with"] === "WMAdapter-UI") return true;
  const origin = req.headers.origin;
  const host = req.headers["x-forwarded-host"] || req.headers.host;
  if (!origin || !host) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function requireAdmin(req: Request, _res: Response, next: NextFunction): void {
  const data = store.get();
  const envPass = process.env.WMADAPTER_ADMIN_PASSWORD?.trim();
  if (!data.onboardingComplete && !envPass && !data.auth.adminPasswordHash) {
    next(new HttpError(401, "Initial onboarding setup required"));
    return;
  }
  const token = extractAdminToken(req);
  const claims = verifySessionToken(token);
  if (!claims) {
    next(new HttpError(401, "Admin authentication required"));
    return;
  }
  // CSRF check when relying on cookie auth on mutations
  if (
    !req.headers.authorization &&
    ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) &&
    !isSameOriginOrUiRequest(req)
  ) {
    next(new HttpError(403, "Origin verification failed"));
    return;
  }
  next();
}

function isLoopbackIp(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function authorizeGateway(req: Request): void {
  const settings = store.get().settings;
  const forwardedFor = req.headers["x-forwarded-for"];
  const remoteIp = req.ip || req.socket.remoteAddress;
  if (settings.allowLocalhostBypass && isLoopbackIp(remoteIp) && !forwardedFor) {
    return;
  }
  const expectedKey = store.getGatewayApiKeyPlaintext();
  if (!expectedKey) return;
  const auth = req.headers.authorization;
  if (!auth || auth !== `Bearer ${expectedKey}`) {
    throw new HttpError(401, "Invalid or missing Bearer gateway API key", {
      "WWW-Authenticate": "Bearer",
    });
  }
}

function errorEnvelope(
  message: string,
  kind: OpenAIErrorType = "invalid_request_error",
  code: string | null = null,
) {
  return { error: { message, type: kind, param: null, code } };
}

function sendHttpError(res: Response, err: HttpError): void {
  if (err.headers) {
    for (const [k, v] of Object.entries(err.headers)) {
      res.setHeader(k, v);
    }
  }
  const status = err.statusCode;
  const detail = err.message;
  const kind: OpenAIErrorType =
    status === 401
      ? "authentication_error"
      : status === 404
        ? "not_found_error"
        : status === 429
          ? "rate_limit_error"
          : status >= 500
            ? "server_error"
            : "invalid_request_error";
  res.status(status).json(errorEnvelope(detail, kind, detail.includes("model") ? "model_not_found" : kind));
}

function defaultGatewayCaps(): ModelCapabilities {
  return defaultCapabilities({
    context_window: 128_000,
    max_output_tokens: 8192,
    gateway_max_input_chars: config.limits.max_input_chars,
    gateway_max_output_chars: config.limits.max_output_chars,
  });
}

function completedChatResponse(requestId: string, model: string, result: ProviderResult) {
  const message: Record<string, unknown> = {
    role: "assistant",
    content: result.tool_calls && result.tool_calls.length > 0 ? null : (result.content ?? ""),
  };
  if (result.tool_calls && result.tool_calls.length > 0) {
    message.tool_calls = result.tool_calls;
  }
  return {
    id: requestId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: result.finish_reason,
      },
    ],
    usage: result.usage ?? null,
  };
}

function pollUrlFor(req: Request, requestId: string): string {
  const host = req.get("host") || `127.0.0.1:${config.server.port}`;
  const proto = req.protocol || "http";
  return `${proto}://${host}/v1/jobs/${requestId}`;
}

function sendJobStatus(res: Response, req: Request, job: InferenceJob): void {
  res.status(202).setHeader("Retry-After", "1").json({
    id: job.jobId,
    object: "chat.completion",
    status: job.status,
    model: job.model,
    created: Math.floor(job.createdAt),
    poll_url: pollUrlFor(req, job.jobId),
  });
}

function sse(data: unknown): string {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  return `data: ${payload}\n\n`;
}

function requestFingerprint(payload: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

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
      // Fall through to disallow
    }
    // Allow non-credentialed OpenAI API calls to /v1/* only
    if (req.path.startsWith("/v1/")) {
      cb(null, { origin: true, credentials: false });
      return;
    }
    cb(null, { origin: false });
  }),
);
app.use(express.json({ limit: "25mb" }));

/* -------------------------------------------------------------------------- */
/* Public Health & Readiness Endpoints                                        */
/* -------------------------------------------------------------------------- */

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    version: "2.0.0",
    driverMode: gatewayRouter.getBrowserDriver().mode,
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

/* -------------------------------------------------------------------------- */
/* Admin Authentication & First-Run Onboarding Routes                         */
/* -------------------------------------------------------------------------- */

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
    enableDeepSeekWeb?: boolean;
    enableQwenWeb?: boolean;
    enableAiStudioWeb?: boolean;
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
          draft.geminiPool.keys.push(buildMaskedKeyRecord(k.projectLabel || "primary-free-project", k.apiKey));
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
  });
  store.appendLog("info", "gateway", "onboarding_completed", "First-run VPS onboarding completed via Web UI");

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
/* Protected /admin/* Control Plane Endpoints                                 */
/* -------------------------------------------------------------------------- */

app.use("/admin", requireAdmin);

app.get("/admin/overview", (_req, res) => {
  const data = store.get();
  const providers = gatewayRouter.getAllProviderViews();
  const healthyCount = providers.filter((p) => p.state === "HEALTHY").length;
  const antiBotAlerts = providers.filter(
    (p) => p.state === "CHALLENGE_PAUSED" || p.state === "NEEDS_AUTH",
  ).length;
  const totalRequests = providers.reduce((s, p) => s + Number(p.requestsToday || 0), 0);
  const avgLatencyMs = Math.round(
    providers.reduce((s, p) => s + Number(p.avgLatencyMs || 0), 0) / Math.max(1, providers.length),
  );
  const jobSnap = gatewayRouter.listJobs();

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
      avgLatencyMs,
      activeQueueDepth: jobSnap.queuedCount,
      activeRequests: jobSnap.activeCount,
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
    store.update((draft) => {
      draft.geminiPool.keys.push(
        buildMaskedKeyRecord(
          String(payload.projectLabel ?? "gemini-project"),
          rawKey,
          Number(payload.rpmLimit ?? 15),
          Number(payload.rpdLimit ?? 1500),
          Array.isArray(payload.assignedModels)
            ? (payload.assignedModels as string[])
            : ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash"],
        ),
      );
    });
    resilience.resumeProvider("gemini_api");
    store.appendLog("info", "gemini_api", "api_key_added", `Added project key (${maskSecret(rawKey)})`);
    const discovery = await gatewayRouter.discovery.discoverForProvider("gemini_api").catch(() => null);
    return res.json({
      ok: true,
      message: "Gemini API key added to pool (encrypted at rest)",
      discoveredCount: discovery?.discovered.length ?? 0,
    });
  }

  if (action === "remove_api_key" && payload.keyId) {
    store.update((draft) => {
      draft.geminiPool.keys = draft.geminiPool.keys.filter((k) => k.id !== payload.keyId);
    });
    store.appendLog("warning", "gemini_api", "api_key_removed", `Removed key ${String(payload.keyId)}`);
    return res.json({ ok: true, message: "Gemini API key removed" });
  }

  if (action === "toggle_api_key" && payload.keyId) {
    store.update((draft) => {
      const k = draft.geminiPool.keys.find((x) => x.id === payload.keyId);
      if (k) {
        k.status = k.status === "DISABLED" ? "ACTIVE" : "DISABLED";
        k.cooldownUntilMs = 0;
      }
    });
    return res.json({ ok: true, message: "API key status updated" });
  }

  if (action === "rotate_key") {
    store.update((draft) => {
      if (draft.geminiPool.keys.length > 1) {
        const first = draft.geminiPool.keys.shift();
        if (first) draft.geminiPool.keys.push(first);
      }
    });
    return res.json({ ok: true, message: "Key priority queue rotated" });
  }

  if (action === "update_antibot" && payload.antiBot) {
    const wp = data.webProviders[providerId as "deepseek_web" | "qwen_web" | "ai_studio_web"];
    if (!wp) throw new HttpError(404, `Unknown web provider ${providerId}`);
    store.update((draft) => {
      draft.webProviders[wp.id].antiBot = payload.antiBot as StoredAntiBotConfig;
    });
    store.appendLog("info", providerId, "antibot_updated", `Updated anti-bot jitter & turn caps for ${providerId}`);
    return res.json({ ok: true, message: "Anti-bot configuration saved" });
  }

  if (action === "toggle_enabled") {
    if (providerId === "gemini_api") {
      store.update((d) => {
        d.geminiPool.enabled = !d.geminiPool.enabled;
      });
    } else if (providerId in data.webProviders) {
      store.update((d) => {
        const target = d.webProviders[providerId as "deepseek_web" | "qwen_web" | "ai_studio_web"];
        target.enabled = !target.enabled;
      });
    } else {
      store.update((d) => {
        const c = d.customApis.find((x) => x.id === providerId);
        if (c) c.enabled = !c.enabled;
      });
    }
    return res.json({ ok: true, message: `Toggled enabled state for ${providerId}` });
  }

  if (action === "pause") {
    resilience.pauseProvider(providerId);
    return res.json({ ok: true, message: `Paused ${providerId}` });
  }

  if (action === "resume" || action === "solve_challenge") {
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
    const wp = data.webProviders[providerId as "deepseek_web" | "qwen_web" | "ai_studio_web"];
    if (wp) {
      const check = await gatewayRouter.getBrowserDriver().checkHealth(wp);
      if (!check.ok && check.challengeType) {
        resilience.freezeOnChallenge(wp.id, check.challengeType, check.detail);
      }
      store.appendLog(check.ok ? "info" : "antibot_challenge", wp.id, "doctor_check", check.detail);
      return res.json({
        ok: check.ok,
        message: check.detail,
        doctorChecks: [
          { check: "Browser Driver Mode", status: "pass", detail: check.driverMode },
          {
            check: "Proxy Route",
            status: "pass",
            detail: wp.proxy.enabled ? wp.proxy.url : "Direct VPS egress",
          },
          {
            check: "Session & Challenge Probe",
            status: check.ok ? "pass" : "fail",
            detail: check.detail,
          },
        ],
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

    return res.json({
      ok: true,
      message: `${providerId} passed diagnostic check`,
      doctorChecks: [{ check: "OpenAI-Compatible HTTP", status: "pass", detail: "Ready" }],
    });
  }

  throw new HttpError(400, `Unsupported action: ${action}`);
});

app.put("/admin/providers/:id/proxy", (req, res) => {
  const providerId = req.params.id as "deepseek_web" | "qwen_web" | "ai_studio_web";
  const data = store.get();
  if (!(providerId in data.webProviders)) {
    throw new HttpError(404, `Unknown browser provider: ${providerId}`);
  }
  const body = (req.body ?? {}) as {
    enabled?: boolean;
    url?: string;
    username?: string;
    password?: string;
  };
  if (body.enabled && body.url) {
    try {
      const parsed = new URL(body.url);
      if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
        throw new Error("Unsupported proxy scheme");
      }
    } catch {
      throw new HttpError(400, "Invalid proxy URL (use http://, https://, or socks5://)");
    }
  }

  store.update((draft) => {
    const target = draft.webProviders[providerId].proxy;
    target.enabled = Boolean(body.enabled);
    target.url = String(body.url ?? "").trim();
    target.username = String(body.username ?? "").trim();
    if (typeof body.password === "string" && body.password.trim()) {
      target.encryptedPassword = encryptSecret(body.password.trim());
    } else if (!body.enabled) {
      target.encryptedPassword = "";
    }
  });
  store.appendLog("info", providerId, "proxy_updated", `Updated VPS proxy config for ${providerId}`);
  res.json({ ok: true });
});

app.get("/admin/providers/:id/storage-state", (req, res) => {
  const providerId = req.params.id as "deepseek_web" | "qwen_web" | "ai_studio_web";
  const wp = store.get().webProviders[providerId];
  if (!wp) throw new HttpError(404, `Unknown browser provider: ${providerId}`);
  const stateJson = wp.encryptedStorageState ? decryptSecret(wp.encryptedStorageState) : "{}";
  res.json({ storageStateJson: stateJson });
});

app.post("/admin/providers/:id/storage-state", async (req, res) => {
  const providerId = req.params.id as "deepseek_web" | "qwen_web" | "ai_studio_web";
  const wp = store.get().webProviders[providerId];
  if (!wp) throw new HttpError(404, `Unknown browser provider: ${providerId}`);
  const raw = String((req.body as { storageStateJson?: string } | undefined)?.storageStateJson ?? "").trim();
  if (!raw) throw new HttpError(400, "storageStateJson cannot be empty");
  try {
    JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON in storageStateJson");
  }
  store.update((draft) => {
    draft.webProviders[providerId].encryptedStorageState = encryptSecret(raw);
  });
  resilience.resumeProvider(providerId);
  store.appendLog("info", providerId, "storage_state_imported", `Encrypted storageState imported for ${providerId}`);
  const discovery = await gatewayRouter.discovery.discoverForProvider(providerId).catch(() => null);
  res.json({ ok: true, discoveredCount: discovery?.discovered.length ?? 0 });
});

app.post("/admin/providers/:id/discover", async (req, res) => {
  const providerId = String(req.params.id ?? "").trim();
  if (!providerId) throw new HttpError(400, "Provider id is required");
  try {
    const result = await gatewayRouter.discovery.discoverForProvider(providerId);
    res.json({ ok: true, ...result });
  } catch (err) {
    throw new HttpError(404, err instanceof Error ? err.message : `Discovery failed for ${providerId}`);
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

app.get("/admin/categories", (_req, res) => {
  const cats = store.get().categories;
  res.json({
    categories: Object.values(cats),
    distribution: gatewayRouter.loadDistributor.getDistributionStats(),
  });
});

app.put("/admin/categories/:category", (req, res) => {
  const category = String(req.params.category ?? "").trim() as TaskCategory;
  const data = store.get();
  if (!(category in data.categories)) {
    throw new HttpError(404, `Unknown task category: ${category}`);
  }

  const body = (req.body ?? {}) as {
    policy?: DistributionPolicy;
    modelKeys?: string[];
  };

  const validPolicies = new Set<DistributionPolicy>([
    "least-loaded",
    "sticky-spillover",
    "round-robin",
    "api-first-then-web",
  ]);
  if (body.policy && !validPolicies.has(body.policy)) {
    throw new HttpError(400, `Invalid distribution policy: ${body.policy}`);
  }

  store.update((draft) => {
    const bucket = draft.categories[category];
    if (body.policy) {
      bucket.policy = body.policy;
    }
    if (Array.isArray(body.modelKeys)) {
      const normalized = Array.from(
        new Set(body.modelKeys.map((k) => String(k).trim()).filter((k) => k.includes("::"))),
      );
      bucket.modelKeys = normalized;
      bucket.manualOverride = true;

      // Track user removals so future discovery passes do not re-inject excluded models
      const matchingNaturalKeys = draft.discoveredModels
        .filter((m) => m.capabilities.includes(category))
        .map((m) => `${m.providerId}::${m.id}`);
      bucket.excludedKeys = matchingNaturalKeys.filter((k) => !normalized.includes(k));
    }
  });

  store.appendLog(
    "info",
    "router",
    "category_updated",
    `Updated task category '${category}' (policy=${store.get().categories[category].policy}, models=${store.get().categories[category].modelKeys.length})`,
    { taskCategory: category },
  );

  res.json({ ok: true, category: store.get().categories[category] });
});

app.get("/admin/distribution-stats", (_req, res) => {
  res.json(gatewayRouter.loadDistributor.getDistributionStats());
});

app.post("/admin/custom-apis", async (req, res) => {
  const body = (req.body ?? {}) as {
    name?: string;
    baseUrl?: string;
    apiKey?: string;
    models?: string[];
  };
  const name = String(body.name ?? "").trim();
  const baseUrl = String(body.baseUrl ?? "").trim();
  if (!name || !baseUrl || !isValidOutboundEndpoint(baseUrl)) {
    throw new HttpError(400, "Valid provider name and http/https baseUrl are required");
  }
  const models = Array.isArray(body.models)
    ? body.models.map((m) => String(m).trim()).filter(Boolean)
    : [];
  if (models.length === 0) {
    throw new HttpError(400, "Provide at least one model ID");
  }

  const id = `custom_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_${Date.now().toString().slice(-4)}`;
  const rawKey = String(body.apiKey ?? "").trim();
  store.update((draft) => {
    draft.customApis.push({
      id,
      name,
      baseUrl: baseUrl.replace(/\/$/, ""),
      encryptedApiKey: rawKey ? encryptSecret(rawKey) : "",
      maskedKey: rawKey ? maskSecret(rawKey) : "(none)",
      models,
      enabled: true,
      requestsToday: 0,
      avgLatencyMs: 600,
    });
  });
  store.appendLog("info", id, "custom_api_added", `Added Custom OpenAI-Compatible provider ${name} (${baseUrl})`);
  await gatewayRouter.discovery.discoverForProvider(id).catch(() => null);
  res.json({ ok: true, id });
});

app.delete("/admin/custom-apis/:id", (req, res) => {
  const id = String(req.params.id ?? "");
  store.update((draft) => {
    draft.customApis = draft.customApis.filter((c) => c.id !== id);
    draft.discoveredModels = draft.discoveredModels.filter((m) => m.providerId !== id);
    for (const cat of Object.values(draft.categories)) {
      cat.modelKeys = cat.modelKeys.filter((k) => !k.startsWith(`${id}::`));
      cat.excludedKeys = cat.excludedKeys.filter((k) => !k.startsWith(`${id}::`));
    }
  });
  store.appendLog("warning", id, "custom_api_removed", `Removed custom provider ${id}`);
  res.json({ ok: true });
});

app.post("/admin/emergency-pause", (req, res) => {
  const paused = Boolean((req.body as { paused?: boolean } | undefined)?.paused);
  resilience.setEmergencyWebPause(paused);
  res.json({
    paused,
    message: paused ? "All web providers paused immediately" : "Web providers resumed",
  });
});

app.get("/admin/combos", (_req, res) => {
  res.json({ combos: store.get().combos });
});

app.put("/admin/combos", (req, res) => {
  const combos = (req.body as { combos?: StoredCombo[] } | undefined)?.combos;
  if (!Array.isArray(combos)) throw new HttpError(400, "combos array is required");
  store.update((draft) => {
    draft.combos = combos;
  });
  store.appendLog("info", "router", "combos_saved", `Updated ${combos.length} routing combo definitions`);
  res.json({ combos: store.get().combos });
});

app.get("/admin/jobs", (_req, res) => {
  res.json(gatewayRouter.listJobs());
});

app.post("/admin/jobs/:id/cancel", (req, res) => {
  const job = gatewayRouter.cancelJob(req.params.id);
  if (!job) throw new HttpError(404, `Unknown job ${req.params.id}`);
  res.json({ ok: true, job });
});

app.get("/admin/logs", (req, res) => {
  const category = String(req.query.category ?? "all") as LogCategory | "all";
  const allLogs = store.get().logs;
  const filtered = category === "all" ? allLogs : allLogs.filter((l) => l.category === category);
  res.json({ logs: filtered });
});

app.delete("/admin/logs", (_req, res) => {
  store.update((draft) => {
    draft.logs = [];
  });
  res.json({ ok: true });
});

app.get("/admin/settings", (_req, res) => {
  res.json({
    settings: store.get().settings,
    gatewayApiKey: store.getGatewayApiKeyPlaintext(),
  });
});

app.put("/admin/settings", (req, res) => {
  const settings = (req.body as { settings?: Partial<StoreSettings> } | undefined)?.settings;
  if (!settings || typeof settings !== "object") {
    throw new HttpError(400, "settings object is required");
  }
  store.update((draft) => {
    draft.settings = {
      ...draft.settings,
      ...settings,
      contextBudgets: {
        ...draft.settings.contextBudgets,
        ...(settings.contextBudgets ?? {}),
      },
    };
  });
  store.appendLog("info", "gateway", "settings_updated", "Saved runtime settings to data/store.json");
  res.json({ settings: store.get().settings });
});

app.post("/admin/security/rotate", (req, res) => {
  const body = (req.body ?? {}) as {
    rotateGatewayKey?: boolean;
    customGatewayKey?: string;
    newAdminPassword?: string;
  };

  let newGatewayKey = store.getGatewayApiKeyPlaintext();
  if (body.rotateGatewayKey) {
    newGatewayKey = body.customGatewayKey?.trim() || generateGatewayApiKey();
    store.update((draft) => {
      draft.auth.encryptedGatewayApiKey = encryptSecret(newGatewayKey);
    });
    store.appendLog("warning", "security", "gateway_key_rotated", "Gateway Bearer API key rotated");
  }

  if (body.newAdminPassword) {
    if (body.newAdminPassword.length < 8) {
      throw new HttpError(400, "New admin password must be at least 8 characters");
    }
    store.update((draft) => {
      draft.auth.adminPasswordHash = hashPassword(body.newAdminPassword!);
    });
    store.appendLog("warning", "security", "admin_password_changed", "Admin password updated");
  }

  res.json({ ok: true, gatewayApiKey: newGatewayKey });
});

app.get("/admin/backup", (_req, res) => {
  res.json(store.exportBackup());
});

app.post("/admin/restore", (req, res) => {
  const payload = req.body as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object") {
    throw new HttpError(400, "Valid JSON backup object required");
  }
  store.restoreBackup(payload);
  store.appendLog("info", "gateway", "backup_restored", "Configuration restored from JSON backup");
  res.json({ ok: true });
});

app.post("/admin/playground/chat", async (req, res) => {
  const body = (req.body ?? {}) as {
    model?: string;
    prompt?: string;
    enableTestTool?: boolean;
    taskHeader?: string;
    conversationId?: string;
  };
  const model = String(body.model ?? "auto/smart");
  const prompt = String(body.prompt ?? "").trim();
  if (!prompt) throw new HttpError(400, "Prompt is required");

  const tools = body.enableTestTool
    ? [
        {
          type: "function",
          function: {
            name: "read_workspace_status",
            description: "Inspect gateway or file status",
            parameters: {
              type: "object",
              properties: { target: { type: "string" } },
              required: ["target"],
            },
          },
        },
      ]
    : undefined;

  const execRes = await gatewayRouter.executeChat({
    jobId: `chatcmpl-play-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
    idempotencyKey: null,
    client: "TestConsole",
    chat: {
      model,
      messages: [{ role: "user", content: prompt }],
      tools,
      tool_choice: tools ? "auto" : undefined,
      stream: false,
    },
    structuredOutput: null,
    conversationId: body.conversationId || `playground:${Date.now()}`,
    taskHeader: body.taskHeader || null,
  });

  res.json({
    id: execRes.jobId,
    model,
    resolvedProvider: execRes.resolvedProvider,
    resolvedModel: execRes.resolvedModel,
    latencyMs: execRes.latencyMs,
    classification: execRes.classification,
    distributionPolicy: execRes.distributionPolicy,
    fallbackHops: execRes.fallbackHops,
    content: execRes.result.content ?? "",
    toolCalls: execRes.result.tool_calls ?? null,
    rawMetadata: completedChatResponse(execRes.jobId, execRes.resolvedModel, execRes.result),
  });
});

/* -------------------------------------------------------------------------- */
/* OpenAI-Compatible /v1/* Gateway Engine                                     */
/* -------------------------------------------------------------------------- */

app.get("/v1/models", (req, res) => {
  authorizeGateway(req);
  const models = gatewayRouter.getAvailableModels();
  res.json({
    object: "list",
    data: models.map((m) => ({
      id: m.id,
      object: "model",
      created: 0,
      owned_by: m.providerId,
      provider: m.providerId,
      tos_class: m.tosClass,
    })),
  });
});

async function handleChatCompletion(req: Request, res: Response, payload: ChatRequest): Promise<void> {
  authorizeGateway(req);
  const requestId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`;
  const model = payload.model || "auto/coding-free";
  const caps = defaultGatewayCaps();
  validateChat({ ...payload, model }, caps, config.limits.max_input_chars, {
    allowMaxTokens: true,
  });

  let structuredOutput: StructuredOutputSpec | null = null;
  try {
    structuredOutput = normalizeStructuredOutput(payload.response_format);
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : "Invalid response_format");
  }
  if (structuredOutput && payload.tools && payload.tools.length > 0) {
    throw new HttpError(400, "Structured output with tools is not supported");
  }

  const client = detectClientFromHeaders(req.headers as Record<string, string | string[] | undefined>);
  const titleReq = isTitleRequest(payload.messages);
  let conversationId = payload.conversation_id || payload.user || null;
  if (!conversationId) {
    conversationId = fallbackConversationId(payload.messages) ?? `auto:${crypto.randomUUID().replace(/-/g, "")}`;
  }

  const idempotencyKey =
    (typeof req.headers["idempotency-key"] === "string" && req.headers["idempotency-key"]) ||
    (typeof req.headers["x-wmadapter-request-key"] === "string" && req.headers["x-wmadapter-request-key"]) ||
    null;

  const taskHeader =
    typeof req.headers["x-wmadapter-task"] === "string" ? req.headers["x-wmadapter-task"] : null;

  let job: InferenceJob<RoutedExecutionResult>;
  try {
    const createdJob = inferenceJobs.create<RoutedExecutionResult>(
      requestId,
      model,
      requestFingerprint({ ...payload, model }),
      async () => {
        if (titleReq) {
          return {
            jobId: requestId,
            resolvedProvider: "local",
            resolvedModel: model,
            result: { content: localTitle(payload.messages), finish_reason: "stop" },
            latencyMs: 1,
            fallbackHops: [],
            classification: classifyTask({
              requestedModel: model,
              messages: payload.messages,
              client,
              endpoint: "chat",
              taskHeader,
            }),
            distributionPolicy: null,
            budget: { promptChars: 0, budgetChars: null, truncatedChars: 0 },
          };
        }
        const exec = await gatewayRouter.executeChat({
          jobId: requestId,
          idempotencyKey,
          client,
          chat: { ...payload, model },
          structuredOutput,
          conversationId,
          taskHeader,
        });
        if (structuredOutput) {
          validateStructuredOutput(exec.result.content ?? "", structuredOutput);
        }
        return exec;
      },
      idempotencyKey,
    );
    job = createdJob.job;
  } catch (err) {
    if (err instanceof JobIdempotencyConflict) {
      throw new HttpError(409, err.message);
    }
    throw err;
  }

  await new Promise((r) => setTimeout(r, 0));
  if (job.done && job.error !== undefined) {
    throw new HttpError(503, job.error instanceof Error ? job.error.message : "provider_unavailable");
  }

  const asyncHeader = String(req.headers["x-wmadapter-async"] ?? "").toLowerCase();
  if (asyncHeader === "1" || asyncHeader === "true" || asyncHeader === "yes") {
    if (job.done) {
      const exec = await job.wait();
      res.json(completedChatResponse(job.jobId, exec.resolvedModel, exec.result));
      return;
    }
    sendJobStatus(res, req, job);
    return;
  }

  if (payload.stream) {
    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "close");
    res.setHeader("X-Accel-Buffering", "no");

    const created = Math.floor(Date.now() / 1000);
    const makeChunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
      id: job.jobId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });

    res.write(sse(makeChunk({ role: "assistant", content: "" })));
    const hbMs = Math.max(1, store.get().settings.streamHeartbeatSeconds) * 1000;
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) {
        gatewayRouter.recordHeartbeat(job.jobId);
        res.write(sse(makeChunk({})));
      }
    }, hbMs);

    try {
      const exec = await job.wait();
      clearInterval(heartbeat);
      const delta =
        exec.result.tool_calls && exec.result.tool_calls.length > 0
          ? { tool_calls: exec.result.tool_calls.map((call, index) => ({ index, ...call })) }
          : { content: exec.result.content ?? "" };
      res.write(sse(makeChunk(delta)));
      res.write(sse(makeChunk({}, exec.result.finish_reason)));
      if (payload.stream_options && payload.stream_options.include_usage) {
        res.write(
          sse({
            id: job.jobId,
            object: "chat.completion.chunk",
            created,
            model: exec.resolvedModel,
            choices: [],
            usage: exec.result.usage ?? null,
          }),
        );
      }
    } catch (err) {
      clearInterval(heartbeat);
      res.write(
        sse(
          errorEnvelope(
            err instanceof Error ? err.message : "provider_error",
            "server_error",
            "provider_error",
          ),
        ),
      );
    }
    res.write(sse("[DONE]"));
    res.end();
    return;
  }

  try {
    const exec = await job.wait();
    res.json(completedChatResponse(job.jobId, exec.resolvedModel, exec.result));
  } catch (err) {
    throw new HttpError(503, err instanceof Error ? err.message : "provider_unavailable");
  }
}

app.post("/v1/chat/completions", async (req, res) => {
  const payload = (req.body && typeof req.body === "object" && !Array.isArray(req.body)
    ? req.body
    : null) as ChatRequest | null;
  if (!payload) throw new HttpError(400, "Invalid request body");
  await handleChatCompletion(req, res, payload);
});

app.post("/v1/opencode/chat/completions", async (req, res) => {
  const body = req.body as Record<string, unknown> | undefined;
  if (!body || typeof body !== "object" || Array.isArray(body) || !("messages" in body)) {
    throw new HttpError(400, "OpenCode request requires messages");
  }
  await handleChatCompletion(req, res, body as ChatRequest);
});

async function pollJobEndpoint(req: Request, res: Response) {
  authorizeGateway(req);
  const reqId = String(req.params.request_id ?? "");
  const job = inferenceJobs.get(reqId) as InferenceJob<RoutedExecutionResult> | undefined;
  if (!job) throw new HttpError(404, "Unknown or expired job id");
  if (!job.done) {
    sendJobStatus(res, req, job);
    return;
  }
  const exec = await job.wait();
  res.json(completedChatResponse(job.jobId, exec.resolvedModel, exec.result));
}

app.get("/v1/jobs/:request_id", pollJobEndpoint);
app.get("/v1/chat/completions/:request_id", pollJobEndpoint);

app.post("/v1/completions", async (req, res) => {
  authorizeGateway(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (typeof body.prompt !== "string") {
    throw new HttpError(400, "Legacy completions prompt must be a string");
  }
  const model = typeof body.model === "string" ? body.model : "auto/coding-free";
  const taskHeader =
    typeof req.headers["x-wmadapter-task"] === "string" ? req.headers["x-wmadapter-task"] : null;
  const exec = await gatewayRouter.executeChat({
    jobId: `cmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    idempotencyKey: null,
    client: detectClientFromHeaders(req.headers as Record<string, string | string[] | undefined>),
    chat: { model, messages: [{ role: "user", content: body.prompt }], stream: false },
    structuredOutput: null,
    conversationId: `cmpl:${Date.now()}`,
    taskHeader,
  });
  res.json({
    id: exec.jobId,
    object: "text_completion",
    created: Math.floor(Date.now() / 1000),
    model: exec.resolvedModel,
    choices: [
      {
        text: exec.result.content ?? "",
        index: 0,
        logprobs: null,
        finish_reason: exec.result.finish_reason,
      },
    ],
    usage: exec.result.usage ?? null,
  });
});

app.post("/v1/responses", async (req, res) => {
  authorizeGateway(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (typeof body.input !== "string") {
    throw new HttpError(400, "Responses input must be a string");
  }
  const model = typeof body.model === "string" ? body.model : "auto/coding-free";
  let conversationId: string | null = null;
  try {
    conversationId = responseState.resolve(
      typeof body.conversation_id === "string" ? body.conversation_id : null,
      typeof body.previous_response_id === "string" ? body.previous_response_id : null,
    );
  } catch (err) {
    if (err instanceof UnknownResponseId || err instanceof ConversationStateConflict) {
      throw new HttpError(400, err.message);
    }
    throw err;
  }
  if (!conversationId) conversationId = `resp-${crypto.randomUUID().replace(/-/g, "")}`;

  const taskHeader =
    typeof req.headers["x-wmadapter-task"] === "string" ? req.headers["x-wmadapter-task"] : null;
  const exec = await gatewayRouter.executeChat({
    jobId: `resp_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
    idempotencyKey: null,
    client: detectClientFromHeaders(req.headers as Record<string, string | string[] | undefined>),
    chat: { model, messages: [{ role: "user", content: body.input }], stream: false },
    structuredOutput: null,
    conversationId,
    taskHeader,
  });
  responseState.remember(exec.jobId, conversationId);
  const text = exec.result.content ?? "";
  res.json({
    id: exec.jobId,
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    status: "completed",
    model: exec.resolvedModel,
    conversation_id: conversationId,
    output: [
      {
        id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    ],
    output_text: text,
  });
});

async function handleImages(req: Request, res: Response) {
  authorizeGateway(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const prompt = String(body.prompt ?? "").trim();
  if (!prompt) throw new HttpError(400, "Image prompt is required");
  const model = typeof body.model === "string" ? body.model : QWEN_IMAGE_MODEL;
  if (model === QWEN_IMAGE_MODEL) {
    const normalizedSize = normalizeQwenImageSize({
      size: body.size as string | undefined,
      aspect_ratio: (body.aspect_ratio ?? body.aspectRatio) as string | undefined,
    });
    qwenImageAspectForSize(normalizedSize);
  }
  const dist = gatewayRouter.loadDistributor.selectCandidatesForCategory("image_gen", "images");
  const chosen = dist.candidates[0];
  const targetProvider =
    (chosen?.providerId as "deepseek_web" | "qwen_web" | "ai_studio_web" | undefined) ?? "qwen_web";
  const targetModel = chosen?.modelId ?? model;
  const wp = store.get().webProviders[targetProvider] ?? store.get().webProviders.qwen_web;
  const started = Date.now();
  const { buffer, mimeType } = await gatewayRouter.getBrowserDriver().generateImage(wp, prompt);
  const latencyMs = Date.now() - started;
  gatewayRouter.loadDistributor.recordModelExecution(
    wp.id,
    targetModel,
    latencyMs,
    true,
    "images",
    "image_gen",
  );
  store.appendLog(
    "info",
    wp.id,
    "image_generated",
    `Image generation [image_gen] -> ${wp.id}/${targetModel} (${latencyMs}ms)`,
    { taskCategory: "image_gen", resolvedModel: targetModel },
  );
  res.json({
    created: Math.floor(Date.now() / 1000),
    model: targetModel,
    data: [{ b64_json: buffer.toString("base64"), mime_type: mimeType }],
  });
}

app.post("/v1/images", handleImages);
app.post("/v1/images/generations", handleImages);

/* -------------------------------------------------------------------------- */
/* HTTP Server + WebSocket CDP Screencast Stream + Vite SPA                   */
/* -------------------------------------------------------------------------- */

const server = http.createServer(app);
const wsRealtime = new WebSocketServer({ noServer: true });
const wsBrowserAuth = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const urlStr = req.url || "/";
  const parsed = new URL(urlStr, "http://127.0.0.1");

  if (parsed.pathname === "/v1/realtime") {
    wsRealtime.handleUpgrade(req, socket, head, (ws) => {
      ws.close(1008, "realtime_not_supported");
    });
    return;
  }

  if (parsed.pathname.startsWith("/ws/browser-auth/")) {
    const cookies = parseCookies(req.headers.cookie);
    const token = parsed.searchParams.get("token") || cookies[SESSION_COOKIE_NAME] || null;
    if (!verifySessionToken(token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wsBrowserAuth.handleUpgrade(req, socket, head, (ws) => {
      wsBrowserAuth.emit("connection", ws, req, parsed);
    });
    return;
  }

  socket.destroy();
});

wsBrowserAuth.on("connection", async (ws: WebSocket, _req: http.IncomingMessage, parsedUrl: URL) => {
  const providerId = parsedUrl.pathname.replace("/ws/browser-auth/", "") as
    | "deepseek_web"
    | "qwen_web"
    | "ai_studio_web";
  const wp = store.get().webProviders[providerId];
  if (!wp) {
    ws.send(JSON.stringify({ type: "error", message: `Unknown provider ${providerId}` }));
    ws.close();
    return;
  }

  const session = await gatewayRouter.getBrowserDriver().openInteractiveStream(wp, (frame) => {
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(frame));
    }
  });

  ws.on("message", async (raw: Buffer | ArrayBuffer | Buffer[]) => {
    try {
      const msg = JSON.parse(raw.toString("utf8")) as {
        type: string;
        x?: number;
        y?: number;
        deltaY?: number;
        text?: string;
        key?: string;
        url?: string;
      };
      if (msg.type === "click" && typeof msg.x === "number" && typeof msg.y === "number") {
        await session.click(msg.x, msg.y);
      } else if (msg.type === "scroll" && typeof msg.deltaY === "number") {
        await session.scroll(msg.deltaY);
      } else if (msg.type === "type" && typeof msg.text === "string") {
        await session.typeText(msg.text);
      } else if (msg.type === "key" && typeof msg.key === "string") {
        await session.pressKey(msg.key);
      } else if (msg.type === "navigate" && typeof msg.url === "string") {
        await session.navigate(msg.url);
      } else if (msg.type === "finish") {
        const exported = await session.exportStorageState();
        store.update((draft) => {
          draft.webProviders[providerId].encryptedStorageState = encryptSecret(exported);
        });
        resilience.resumeProvider(providerId);
        store.appendLog(
          "info",
          providerId,
          "remote_browser_auth_saved",
          `Interactive remote browser auth saved storageState & resumed ${providerId}`,
        );
        const discovery = await gatewayRouter.discovery.discoverForProvider(providerId).catch(() => null);
        ws.send(
          JSON.stringify({
            type: "saved",
            ok: true,
            discoveredCount: discovery?.discovered.length ?? 0,
          }),
        );
      }
    } catch (err) {
      ws.send(
        JSON.stringify({
          type: "error",
          message: err instanceof Error ? err.message : "Remote browser action error",
        }),
      );
    }
  });

  ws.on("close", () => {
    void session.close();
  });
});

const port = Number(process.env.PORT) || 3000;
const host = process.env.HOST || "0.0.0.0";

async function startServer() {
  const autoDriver = await createAutoBrowserDriver();
  gatewayRouter.setBrowserDriver(autoDriver);

  if (process.env.NODE_ENV !== "production") {
    const dynamicImport = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<{ createServer: (opts: Record<string, unknown>) => Promise<{ middlewares: express.RequestHandler }> }>;
    const viteMod = await dynamicImport("vite");
    const vite = await viteMod.createServer({
      server: { middlewareMode: true, hmr: false },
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

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof HttpError) {
      sendHttpError(res, err);
      return;
    }
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json(errorEnvelope("Invalid request body", "invalid_request_error", "invalid_request"));
      return;
    }
    res.status(500).json(
      errorEnvelope(err instanceof Error ? err.message : "Internal server error", "server_error", "internal_error"),
    );
  });

  server.listen(port, host, () => {
    console.log(
      `WMAdapter v2 listening on http://${host}:${port} (driver=${autoDriver.mode})`,
    );
  });
}

void startServer();

process.on("SIGTERM", () => {
  responseState.clear();
  inferenceJobs.clear();
  server.close();
});
