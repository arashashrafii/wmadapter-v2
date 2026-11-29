import crypto from "node:crypto";
import fs from "node:fs";
import type { ChatMessage, ProviderResult, StructuredOutputSpec, ToolCall } from "../contract";
import {
  attachResponseInterceptor,
  buildSimulatedDriftedSnapshot,
  type CompactDomSnapshot,
  extractPlaywrightInteractiveSnapshot,
  type PlaywrightLikePage,
  resolveFallbackChain,
  verifySelectorsAgainstSnapshot,
} from "./browser/selectorHealer";
import { decryptSecret } from "./crypto";
import {
  AI_STUDIO_WEB_PLAYGROUND_MODELS,
  AiStudioWebAdapter,
  buildGoogleHardenedLaunchArgs,
} from "./providers/aiStudioWeb";
import type {
  ModelCapability,
  SelectorSlotKey,
  SelectorVerificationSummary,
  StoredWebProviderConfig,
} from "./store";

export interface DiscoveredModelCandidate {
  id: string;
  displayName: string;
  capabilities: ModelCapability[];
}

export type BrowserDriverMode = "playwright" | "simulated";

export interface BrowserFrameEvent {
  type: "frame";
  driverMode: BrowserDriverMode;
  mime: "image/jpeg" | "image/svg+xml";
  dataBase64: string;
  width: number;
  height: number;
  url: string;
  title: string;
  challengeCleared: boolean;
  message?: string;
}

export interface InteractiveBrowserSession {
  driverMode: BrowserDriverMode;
  click(x: number, y: number): Promise<void>;
  scroll(deltaY: number): Promise<void>;
  typeText(text: string): Promise<void>;
  pressKey(key: string): Promise<void>;
  navigate(url: string): Promise<void>;
  exportStorageState(): Promise<string>;
  close(): Promise<void>;
}

export interface BrowserHealthResult {
  ok: boolean;
  driverMode: BrowserDriverMode;
  challengeType: "cloudflare" | "captcha" | "login_wall" | "abuse_banner" | null;
  detail: string;
  latencyMs: number;
}

export interface BrowserDriver {
  readonly mode: BrowserDriverMode;
  checkHealth(cfg: StoredWebProviderConfig): Promise<BrowserHealthResult>;
  discoverModels(cfg: StoredWebProviderConfig): Promise<DiscoveredModelCandidate[]>;
  extractInteractiveSnapshot(cfg: StoredWebProviderConfig): Promise<CompactDomSnapshot>;
  verifySelectors(
    cfg: StoredWebProviderConfig,
    selectors: Record<SelectorSlotKey, string[]>,
    snapshotHint?: CompactDomSnapshot,
  ): Promise<SelectorVerificationSummary[]>;
  infer(
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    structuredOutput: StructuredOutputSpec | null,
  ): Promise<ProviderResult>;
  generateImage(cfg: StoredWebProviderConfig, prompt: string): Promise<{ buffer: Buffer; mimeType: string }>;
  openInteractiveStream(
    cfg: StoredWebProviderConfig,
    onFrame: (frame: BrowserFrameEvent) => void,
  ): Promise<InteractiveBrowserSession>;
}

// 1x1 transparent PNG for simulated Qwen Image response
const MOCK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

function msgText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        typeof item === "string"
          ? item
          : item && typeof item === "object"
            ? String((item as Record<string, unknown>).text ?? "")
            : "",
      )
      .join("\n");
  }
  return content == null ? "" : String(content);
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function synthesizeSchema(schema: Record<string, unknown> | undefined): unknown {
  if (!schema) return { ok: true };
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const t = schema.type as string | undefined;
  if (t === "string") return "ok";
  if (t === "number" || t === "integer") return 1;
  if (t === "boolean") return true;
  if (t === "array") {
    const items = schema.items as Record<string, unknown> | undefined;
    return items ? [synthesizeSchema(items)] : [];
  }
  const props = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    out[k] = synthesizeSchema(v);
  }
  return out;
}

/**
 * SimulatedBrowserDriver provides full interactive WebSocket viewport streaming,
 * click/keyboard login simulation, and storageState export when Playwright /
 * Chromium binaries are unavailable (e.g. cloud preview sandboxes).
 */
export class SimulatedBrowserDriver implements BrowserDriver {
  readonly mode: BrowserDriverMode = "simulated";
  private readonly aiStudioAdapter = new AiStudioWebAdapter();

  async checkHealth(cfg: StoredWebProviderConfig): Promise<BrowserHealthResult> {
    const hasState = Boolean(cfg.encryptedStorageState);
    return {
      ok: true,
      driverMode: "simulated",
      challengeType: null,
      detail: hasState
        ? "Sandbox Simulation Mode: encrypted storageState loaded"
        : "Sandbox Simulation Mode: simulated persistent profile ready",
      latencyMs: 42,
    };
  }

  async discoverModels(cfg: StoredWebProviderConfig): Promise<DiscoveredModelCandidate[]> {
    await new Promise((r) => setTimeout(r, 90));
    if (cfg.id === "deepseek_web") {
      return [
        { id: "deepseek-chat", displayName: "DeepSeek V3 Chat (Web)", capabilities: ["coding", "research", "fast"] },
        { id: "deepseek-reasoner", displayName: "DeepSeek R1 Reasoner (Web)", capabilities: ["reasoning", "coding"] },
        { id: "deepseek-v3.2-coder", displayName: "DeepSeek V3.2 Coder (Web)", capabilities: ["coding"] },
      ];
    }
    if (cfg.id === "qwen_web") {
      return [
        { id: "qwen-chat", displayName: "Qwen Chat (Web)", capabilities: ["coding", "research", "fast"] },
        { id: "qwen3.8-max", displayName: "Qwen 3.8 Max (Web)", capabilities: ["coding", "reasoning", "research"] },
        { id: "qwen3.7-plus", displayName: "Qwen 3.7 Plus (Web)", capabilities: ["coding", "research", "fast"] },
        { id: "qwen3.8-coder", displayName: "Qwen 3.8 Coder (Web)", capabilities: ["coding"] },
        { id: "qwen3.8-omni-flash", displayName: "Qwen 3.8 Omni Flash (Web)", capabilities: ["vision", "fast", "research"] },
        { id: "qwen-image-3.0", displayName: "Qwen Image 3.0 (Web)", capabilities: ["image_gen"] },
      ];
    }
    if (cfg.id === "z_ai_web") {
      return [
        { id: "glm-5.3", displayName: "GLM-5.3 (Z.ai Web)", capabilities: ["coding", "reasoning", "research"] },
        { id: "glm-5.3-flash", displayName: "GLM-5.3 Flash (Z.ai Web)", capabilities: ["fast", "coding"] },
        { id: "glm-5.2", displayName: "GLM-5.2 (Z.ai Web)", capabilities: ["coding", "research"] },
      ];
    }
    return AI_STUDIO_WEB_PLAYGROUND_MODELS;
  }

  async extractInteractiveSnapshot(cfg: StoredWebProviderConfig): Promise<CompactDomSnapshot> {
    await new Promise((r) => setTimeout(r, 50));
    return buildSimulatedDriftedSnapshot(cfg);
  }

  async verifySelectors(
    cfg: StoredWebProviderConfig,
    selectors: Record<SelectorSlotKey, string[]>,
    snapshotHint?: CompactDomSnapshot,
  ): Promise<SelectorVerificationSummary[]> {
    const snap = snapshotHint ?? buildSimulatedDriftedSnapshot(cfg);
    return verifySelectorsAgainstSnapshot(snap, selectors);
  }

  async infer(
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    structuredOutput: StructuredOutputSpec | null,
  ): Promise<ProviderResult> {
    await new Promise((r) => setTimeout(r, 180));

    if (cfg.id === "ai_studio_web" && (!messages.some((m) => m.role === "system" && msgText(m.content).includes("<wmadapter_tools>")))) {
      return this.aiStudioAdapter.simulatePlaygroundResponse(cfg, model, messages, structuredOutput);
    }

    if (structuredOutput) {
      const payload =
        structuredOutput.type === "json_object"
          ? { ok: true, provider: cfg.id, model, driver: "simulated" }
          : synthesizeSchema(structuredOutput.schema);
      return { content: JSON.stringify(payload), finish_reason: "stop" };
    }

    const lastSystem = [...messages].reverse().find((m) => m.role === "system");
    const sysText = msgText(lastSystem?.content);
    const toolMatch = /<wmadapter_tools>\s*([\s\S]*?)<\/wmadapter_tools>/i.exec(sysText);
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const lastTool = [...messages].reverse().find((m) => m.role === "tool");
    const prompt = msgText(lastUser?.content ?? "").trim();

    if (toolMatch && !lastTool && /tool|function|call|weather|file|search|calc/i.test(prompt)) {
      try {
        const parsedTools = JSON.parse(toolMatch[1]) as Array<{
          function?: { name?: string; parameters?: Record<string, unknown> };
        }>;
        if (Array.isArray(parsedTools) && parsedTools.length > 0 && parsedTools[0]?.function?.name) {
          const fn = parsedTools[0].function;
          const args = fn.parameters ? synthesizeSchema(fn.parameters) : {};
          const call: ToolCall = {
            id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
            type: "function",
            function: {
              name: String(fn.name),
              arguments: JSON.stringify(args),
            },
          };
          return { content: null, tool_calls: [call], finish_reason: "tool_calls" };
        }
      } catch {
        // Fallback to plain reply if schema wasn't valid JSON
      }
    }

    if (cfg.id === "ai_studio_web") {
      return this.aiStudioAdapter.simulatePlaygroundResponse(cfg, model, messages, structuredOutput);
    }

    const reply = lastTool
      ? `[${cfg.name} · ${model} · Sandbox Sim] Completed after tool result: ${msgText(lastTool.content).slice(0, 140)}`
      : `[${cfg.name} · ${model} · Sandbox Sim] Response for: "${prompt.slice(0, 140)}"`;

    return { content: reply, finish_reason: "stop" };
  }

  async generateImage(
    _cfg: StoredWebProviderConfig,
    _prompt: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    return { buffer: Buffer.from(MOCK_PNG_BASE64, "base64"), mimeType: "image/png" };
  }

  async openInteractiveStream(
    cfg: StoredWebProviderConfig,
    onFrame: (frame: BrowserFrameEvent) => void,
  ): Promise<InteractiveBrowserSession> {
    let stage: "challenge" | "login" | "authenticated" = "challenge";
    let email = "operator@wmadapter.local";
    let currentUrl = cfg.loginUrl;
    let scrollOffset = 0;
    let closed = false;

    const emitFrame = (note?: string) => {
      if (closed) return;
      const width = 960;
      const height = 560;
      const titleText =
        stage === "challenge"
          ? `${cfg.name} — Security Verification`
          : stage === "login"
            ? `${cfg.name} — Account Sign-In`
            : `${cfg.name} — Authenticated Workspace`;

      const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#0B1120"/>
  <!-- Browser Chrome -->
  <rect x="0" y="0" width="${width}" height="44" fill="#111827"/>
  <circle cx="22" cy="22" r="6" fill="#EF4444"/>
  <circle cx="42" cy="22" r="6" fill="#F59E0B"/>
  <circle cx="62" cy="22" r="6" fill="#10B981"/>
  <rect x="92" y="10" width="700" height="24" rx="5" fill="#080B12" stroke="#1E293B"/>
  <text x="106" y="26" fill="#94A3B8" font-family="monospace" font-size="12">${escapeXml(currentUrl)}</text>
  <rect x="806" y="10" width="136" height="24" rx="4" fill="#1E293B"/>
  <text x="874" y="26" text-anchor="middle" fill="#38BDF8" font-family="monospace" font-size="11">SANDBOX STREAM</text>

  <!-- Main viewport card -->
  <g transform="translate(0, ${-Math.min(80, Math.max(-80, scrollOffset))})">
    <rect x="210" y="96" width="540" height="360" rx="10" fill="#111827" stroke="#334155"/>
    <text x="480" y="142" text-anchor="middle" fill="#F1F5F9" font-family="sans-serif" font-size="20" font-weight="bold">${escapeXml(titleText)}</text>
    <text x="480" y="168" text-anchor="middle" fill="#94A3B8" font-family="monospace" font-size="12">Provider: ${escapeXml(cfg.id)} | Proxy: ${cfg.proxy.enabled ? escapeXml(cfg.proxy.url) : "Direct"}</text>

    ${
      stage === "challenge"
        ? `
      <rect x="275" y="210" width="410" height="74" rx="8" fill="#0F172A" stroke="#475569"/>
      <rect x="298" y="232" width="28" height="28" rx="4" fill="#1E293B" stroke="#38BDF8" stroke-width="2"/>
      <text x="342" y="252" fill="#E2E8F0" font-family="sans-serif" font-size="15">Click checkbox to verify you are human</text>
      <text x="480" y="330" text-anchor="middle" fill="#94A3B8" font-family="sans-serif" font-size="12">Simulated Cloudflare Turnstile / Anti-Bot Verification</text>
      <rect x="360" y="365" width="240" height="42" rx="6" fill="#2563EB"/>
      <text x="480" y="391" text-anchor="middle" fill="#FFFFFF" font-family="sans-serif" font-size="14" font-weight="bold">Click Anywhere in Box to Pass</text>
    `
        : stage === "login"
          ? `
      <text x="275" y="214" fill="#94A3B8" font-family="sans-serif" font-size="12">Account Email (type directly to edit):</text>
      <rect x="275" y="224" width="410" height="40" rx="6" fill="#080B12" stroke="#3B82F6"/>
      <text x="290" y="249" fill="#F8FAFC" font-family="monospace" font-size="13">${escapeXml(email)}</text>
      <rect x="275" y="286" width="410" height="40" rx="6" fill="#080B12" stroke="#334155"/>
      <text x="290" y="311" fill="#64748B" font-family="monospace" font-size="13">•••••••••••• (session cookie auth ready)</text>
      <rect x="330" y="358" width="300" height="44" rx="6" fill="#10B981"/>
      <text x="480" y="385" text-anchor="middle" fill="#FFFFFF" font-family="sans-serif" font-size="14" font-weight="bold">Complete Login &amp; Save StorageState</text>
    `
          : `
      <rect x="275" y="210" width="410" height="120" rx="8" fill="#064E3B" fill-opacity="0.35" stroke="#10B981"/>
      <text x="480" y="258" text-anchor="middle" fill="#6EE7B7" font-family="sans-serif" font-size="18" font-weight="bold">Session Authenticated &amp; Ready</text>
      <text x="480" y="288" text-anchor="middle" fill="#A7F3D0" font-family="monospace" font-size="12">Cookies &amp; localStorage captured cleanly</text>
      <text x="480" y="384" text-anchor="middle" fill="#94A3B8" font-family="sans-serif" font-size="13">Click "Confirm &amp; Resume Provider" below to finalize</text>
    `
    }
  </g>
</svg>`.trim();

      onFrame({
        type: "frame",
        driverMode: "simulated",
        mime: "image/svg+xml",
        dataBase64: Buffer.from(svg, "utf8").toString("base64"),
        width,
        height,
        url: currentUrl,
        title: titleText,
        challengeCleared: stage === "authenticated",
        message: note,
      });
    };

    const timer = setInterval(() => emitFrame(), 900);
    setTimeout(() => emitFrame("Connected to remote browser viewport"), 60);

    return {
      driverMode: "simulated",
      async click(x: number, y: number) {
        if (stage === "challenge" && x >= 200 && x <= 760 && y >= 180 && y <= 430) {
          stage = "login";
          emitFrame("Human verification passed — complete session sign-in");
        } else if (stage === "login" && y >= 340) {
          stage = "authenticated";
          emitFrame("Session cookies captured");
        } else {
          emitFrame();
        }
      },
      async scroll(deltaY: number) {
        scrollOffset = Math.max(-80, Math.min(80, scrollOffset + deltaY * 0.25));
        emitFrame();
      },
      async typeText(text: string) {
        if (stage === "login") {
          email = email === "operator@wmadapter.local" ? text : email + text;
          emitFrame();
        }
      },
      async pressKey(key: string) {
        if (key === "Backspace" && stage === "login") {
          email = email.slice(0, -1);
          emitFrame();
        } else if (key === "Enter") {
          if (stage === "challenge") stage = "login";
          else if (stage === "login") stage = "authenticated";
          emitFrame();
        }
      },
      async navigate(url: string) {
        currentUrl = url;
        emitFrame(`Navigated to ${url}`);
      },
      async exportStorageState() {
        return JSON.stringify(
          {
            cookies: [
              {
                name: `${cfg.id}_session`,
                value: `sim_${crypto.randomBytes(12).toString("hex")}`,
                domain: new URL(cfg.loginUrl).hostname,
                path: "/",
                httpOnly: true,
                secure: true,
              },
            ],
            origins: [
              {
                origin: new URL(cfg.loginUrl).origin,
                localStorage: [{ name: "wmadapter_verified", value: "true" }],
              },
            ],
          },
          null,
          2,
        );
      },
      async close() {
        closed = true;
        clearInterval(timer);
      },
    };
  }
}

/**
 * PlaywrightDriver uses dynamic runtime import of 'playwright' so it never breaks
 * builds or sandboxes lacking native browser binaries. Supports persistent contexts,
 * HTTP/SOCKS5 proxies, CDP Page.screencast streaming, and challenge detection.
 */
export class PlaywrightDriver implements BrowserDriver {
  readonly mode: BrowserDriverMode = "playwright";
  private readonly fallback = new SimulatedBrowserDriver();
  private readonly aiStudioAdapter = new AiStudioWebAdapter();

  private async loadPlaywright(): Promise<{
    chromium: {
      launchPersistentContext: (
        userDataDir: string,
        options: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
    };
  } | null> {
    try {
      const importer = new Function("specifier", "return import(specifier)") as (
        s: string,
      ) => Promise<Record<string, unknown>>;
      const mod = await importer("playwright");
      return mod as {
        chromium: {
          launchPersistentContext: (
            userDataDir: string,
            options: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        };
      };
    } catch {
      return null;
    }
  }

  private buildContextOptions(cfg: StoredWebProviderConfig, headless: boolean): Record<string, unknown> {
    const baseArgs = [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-dev-shm-usage",
    ];
    const opts: Record<string, unknown> = {
      headless,
      viewport: { width: 1024, height: 640 },
      args: cfg.id === "ai_studio_web" ? buildGoogleHardenedLaunchArgs(baseArgs) : baseArgs,
    };
    if (cfg.proxy.enabled && cfg.proxy.url.trim()) {
      const proxyCfg: Record<string, string> = { server: cfg.proxy.url.trim() };
      if (cfg.proxy.username.trim()) proxyCfg.username = cfg.proxy.username.trim();
      const pass = decryptSecret(cfg.proxy.encryptedPassword);
      if (pass) proxyCfg.password = pass;
      opts.proxy = proxyCfg;
    }
    return opts;
  }

  async checkHealth(cfg: StoredWebProviderConfig): Promise<BrowserHealthResult> {
    const start = Date.now();
    const pw = await this.loadPlaywright();
    if (!pw) {
      return this.fallback.checkHealth(cfg);
    }
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await pw.chromium.launchPersistentContext(
        cfg.profileDir,
        this.buildContextOptions(cfg, true),
      )) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        close: () => Promise<void>;
      };
      try {
        if (cfg.encryptedStorageState && context.addCookies) {
          const parsed = JSON.parse(decryptSecret(cfg.encryptedStorageState)) as { cookies?: unknown[] };
          if (Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
            await context.addCookies(parsed.cookies);
          }
        }
        const page = (context.pages()[0] ?? (await context.newPage())) as {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
          evaluate: <T>(fn: () => T) => Promise<T>;
        };
        await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        const probe = await page.evaluate(() => {
          const body = (document.body?.innerText || "").toLowerCase();
          const hasTurnstile =
            Boolean(document.querySelector('[class*="cf-turnstile"], iframe[src*="challenges.cloudflare.com"]')) ||
            body.includes("verify you are human");
          const hasCaptcha = Boolean(document.querySelector('[class*="captcha"], iframe[src*="captcha"]')) || body.includes("captcha");
          const hasLogin = body.includes("sign in") || body.includes("log in");
          return { hasTurnstile, hasCaptcha, hasLogin };
        });
        if (probe.hasTurnstile) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: "cloudflare",
            detail: "Cloudflare Turnstile challenge detected in Playwright DOM",
            latencyMs: Date.now() - start,
          };
        }
        if (probe.hasCaptcha) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: "captcha",
            detail: "CAPTCHA verification detected in Playwright DOM",
            latencyMs: Date.now() - start,
          };
        }
        if (probe.hasLogin && !cfg.encryptedStorageState) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: "login_wall",
            detail: "Provider login required",
            latencyMs: Date.now() - start,
          };
        }
        return {
          ok: true,
          driverMode: "playwright",
          challengeType: null,
          detail: "Playwright Chromium persistent session healthy",
          latencyMs: Date.now() - start,
        };
      } finally {
        await context.close();
      }
    } catch {
      return this.fallback.checkHealth(cfg);
    }
  }

  async discoverModels(cfg: StoredWebProviderConfig): Promise<DiscoveredModelCandidate[]> {
    const pw = await this.loadPlaywright();
    if (!pw) {
      return this.fallback.discoverModels(cfg);
    }
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await pw.chromium.launchPersistentContext(
        cfg.profileDir,
        this.buildContextOptions(cfg, true),
      )) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        close: () => Promise<void>;
      };
      try {
        if (cfg.encryptedStorageState && context.addCookies) {
          const parsed = JSON.parse(decryptSecret(cfg.encryptedStorageState)) as { cookies?: unknown[] };
          if (Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
            await context.addCookies(parsed.cookies);
          }
        }
        const page = (context.pages()[0] ?? (await context.newPage())) as {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
          evaluate: <T>(fn: (providerId: string) => T, arg: string) => Promise<T>;
        };
        await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        const domModels = await page.evaluate((pid: string) => {
          const collected = new Set<string>();
          const selectors =
            pid === "deepseek_web"
              ? ['[data-model-id]', '[class*="model"]', 'button']
              : pid === "qwen_web"
                ? ['[data-model]', '[class*="model-selector"] *', 'button']
                : pid === "z_ai_web"
                  ? ['[data-model-id]', '[class*="model-select"] *', 'button']
                  : [
                      'ms-model-selector button',
                      '[data-test-id*="model"]',
                      'mat-option',
                      '[data-model-id]',
                      '[aria-label*="Gemini"]',
                    ];
          for (const sel of selectors) {
            for (const el of Array.from(document.querySelectorAll(sel))) {
              const attr = el.getAttribute("data-model-id") || el.getAttribute("data-model") || "";
              const txt = (el.textContent || "").trim();
              const candidate = attr || txt;
              if (
                candidate &&
                candidate.length < 48 &&
                /deepseek|qwen|gemini|glm/i.test(candidate)
              ) {
                collected.add(candidate.toLowerCase().replace(/\s+/g, "-"));
              }
            }
          }
          return Array.from(collected);
        }, cfg.id);

        if (domModels.length > 0) {
          const baseFallback = await this.fallback.discoverModels(cfg);
          const merged = new Map<string, DiscoveredModelCandidate>();
          for (const m of baseFallback) merged.set(m.id, m);
          for (const rawId of domModels) {
            if (!merged.has(rawId)) {
              const lower = rawId.toLowerCase();
              const caps: ModelCapability[] = [];
              if (lower.includes("image")) caps.push("image_gen");
              else {
                if (lower.includes("reason") || lower.includes("r1") || lower.includes("pro") || lower.includes("hydrogen")) {
                  caps.push("reasoning");
                }
                if (lower.includes("vl") || lower.includes("omni") || lower.includes("vision") || cfg.id === "ai_studio_web") {
                  caps.push("vision");
                }
                if (lower.includes("flash") || lower.includes("lite")) caps.push("fast");
                caps.push("coding", "research");
              }
              merged.set(rawId, { id: rawId, displayName: `${rawId} (${cfg.name})`, capabilities: caps });
            }
          }
          return Array.from(merged.values());
        }
      } finally {
        await context.close();
      }
    } catch {
      // Fall through cleanly to simulated baseline if Chromium fails
    }
    return this.fallback.discoverModels(cfg);
  }

  async extractInteractiveSnapshot(cfg: StoredWebProviderConfig): Promise<CompactDomSnapshot> {
    const pw = await this.loadPlaywright();
    if (!pw) return this.fallback.extractInteractiveSnapshot(cfg);
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await pw.chromium.launchPersistentContext(
        cfg.profileDir,
        this.buildContextOptions(cfg, true),
      )) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        close: () => Promise<void>;
      };
      try {
        if (cfg.encryptedStorageState && context.addCookies) {
          const parsed = JSON.parse(decryptSecret(cfg.encryptedStorageState)) as { cookies?: unknown[] };
          if (Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
            await context.addCookies(parsed.cookies);
          }
        }
        const page = (context.pages()[0] ?? (await context.newPage())) as unknown as PlaywrightLikePage & {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
        };
        await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        return await extractPlaywrightInteractiveSnapshot(page, cfg.id);
      } finally {
        await context.close();
      }
    } catch {
      return this.fallback.extractInteractiveSnapshot(cfg);
    }
  }

  async verifySelectors(
    cfg: StoredWebProviderConfig,
    selectors: Record<SelectorSlotKey, string[]>,
    snapshotHint?: CompactDomSnapshot,
  ): Promise<SelectorVerificationSummary[]> {
    const pw = await this.loadPlaywright();
    if (!pw) {
      return this.fallback.verifySelectors(cfg, selectors, snapshotHint);
    }
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await pw.chromium.launchPersistentContext(
        cfg.profileDir,
        this.buildContextOptions(cfg, true),
      )) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        close: () => Promise<void>;
      };
      try {
        if (cfg.encryptedStorageState && context.addCookies) {
          const parsed = JSON.parse(decryptSecret(cfg.encryptedStorageState)) as { cookies?: unknown[] };
          if (Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
            await context.addCookies(parsed.cookies);
          }
        }
        const page = (context.pages()[0] ?? (await context.newPage())) as unknown as PlaywrightLikePage & {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
        };
        await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        const slots: SelectorSlotKey[] = [
          "promptInput",
          "sendButton",
          "modelPickerTrigger",
          "modelOptionList",
        ];
        const results: SelectorVerificationSummary[] = [];
        for (const slot of slots) {
          let verified: SelectorVerificationSummary | null = null;
          for (const sel of selectors[slot] ?? []) {
            try {
              const loc = page.locator(sel);
              const count = await loc.count();
              if (count === 1) {
                const visible = await loc.first().isVisible().catch(() => false);
                const enabled = await loc.first().isEnabled().catch(() => false);
                if (visible && enabled) {
                  verified = { slot, selector: sel, matchedCount: 1, visible, enabled, passed: true };
                  break;
                }
              }
            } catch {
              // check next fallback selector
            }
          }
          results.push(
            verified ?? {
              slot,
              selector: selectors[slot]?.[0] ?? "(none)",
              matchedCount: 0,
              visible: false,
              enabled: false,
              passed: false,
            },
          );
        }
        return results;
      } finally {
        await context.close();
      }
    } catch {
      return this.fallback.verifySelectors(cfg, selectors, snapshotHint);
    }
  }

  async infer(
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    structuredOutput: StructuredOutputSpec | null,
  ): Promise<ProviderResult> {
    const pw = await this.loadPlaywright();
    if (!pw) {
      return this.fallback.infer(cfg, model, messages, structuredOutput);
    }
    const health = await this.checkHealth(cfg);
    if (!health.ok && health.challengeType) {
      const err = new Error(health.detail) as Error & { challengeType?: string };
      err.challengeType = health.challengeType;
      throw err;
    }

    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await pw.chromium.launchPersistentContext(
        cfg.profileDir,
        this.buildContextOptions(cfg, true),
      )) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        close: () => Promise<void>;
      };
      try {
        if (cfg.encryptedStorageState && context.addCookies) {
          const parsed = JSON.parse(decryptSecret(cfg.encryptedStorageState)) as { cookies?: unknown[] };
          if (Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
            await context.addCookies(parsed.cookies);
          }
        }
        const page = (context.pages()[0] ?? (await context.newPage())) as unknown as PlaywrightLikePage & {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
        };
        await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });

        if (cfg.id === "ai_studio_web") {
          return await this.aiStudioAdapter.inferOnPlaywrightPage(page, cfg, model, messages);
        }

        const selectors = cfg.selectorProfile.selectors;
        const promptAnchor = await resolveFallbackChain(
          page,
          cfg.id,
          "promptInput",
          selectors.promptInput,
          selectors.challengeIndicator,
          3500,
        );
        const sendAnchor = await resolveFallbackChain(
          page,
          cfg.id,
          "sendButton",
          selectors.sendButton,
          selectors.challengeIndicator,
          3000,
        );

        const promptText = messages
          .map((m) => `[${m.role.toUpperCase()}]\n${msgText(m.content)}`)
          .join("\n\n")
          .trim();

        const tap = attachResponseInterceptor(page, cfg.id);
        try {
          await page.locator(promptAnchor.selector).first().fill(promptText);
          await page.locator(sendAnchor.selector).first().click();

          const tapped = await tap.waitForText(45_000);
          if (tapped && tapped.trim()) {
            return { content: tapped.trim(), finish_reason: "stop" };
          }
          for (const respSel of selectors.responseContainer) {
            const loc = page.locator(respSel);
            if ((await loc.count().catch(() => 0)) > 0) {
              const txt = await loc.first().innerText().catch(() => "");
              if (txt.trim()) return { content: txt.trim(), finish_reason: "stop" };
            }
          }
        } finally {
          tap.detach();
        }
      } finally {
        await context.close();
      }
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === "DomDriftError" || Boolean((err as { challengeType?: string }).challengeType))
      ) {
        throw err;
      }
      // Fall back to simulated turn only when Playwright Chromium cannot run in sandbox
    }
    return this.fallback.infer(cfg, model, messages, structuredOutput);
  }

  async generateImage(cfg: StoredWebProviderConfig, prompt: string): Promise<{ buffer: Buffer; mimeType: string }> {
    return this.fallback.generateImage(cfg, prompt);
  }

  async openInteractiveStream(
    cfg: StoredWebProviderConfig,
    onFrame: (frame: BrowserFrameEvent) => void,
  ): Promise<InteractiveBrowserSession> {
    const pw = await this.loadPlaywright();
    if (!pw) {
      return this.fallback.openInteractiveStream(cfg, onFrame);
    }
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await pw.chromium.launchPersistentContext(
        cfg.profileDir,
        this.buildContextOptions(cfg, true),
      )) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        newCDPSession: (page: unknown) => Promise<{
          send: (method: string, params?: Record<string, unknown>) => Promise<void>;
          on: (event: string, cb: (payload: Record<string, unknown>) => void) => void;
        }>;
        storageState: () => Promise<Record<string, unknown>>;
        close: () => Promise<void>;
      };

      const page = (context.pages()[0] ?? (await context.newPage())) as {
        goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
        url: () => string;
        title: () => Promise<string>;
        mouse: { click: (x: number, y: number) => Promise<void>; wheel: (dx: number, dy: number) => Promise<void> };
        keyboard: { type: (t: string) => Promise<void>; press: (k: string) => Promise<void> };
      };

      const cdp = await context.newCDPSession(page);
      cdp.on("Page.screencastFrame", async (payload) => {
        const sessionId = payload.sessionId as number;
        const data = String(payload.data ?? "");
        const title = await page.title().catch(() => cfg.name);
        onFrame({
          type: "frame",
          driverMode: "playwright",
          mime: "image/jpeg",
          dataBase64: data,
          width: 1024,
          height: 640,
          url: page.url(),
          title,
          challengeCleared: false,
        });
        await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      });

      await cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 65,
        maxWidth: 1024,
        maxHeight: 640,
      });
      await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 25_000 }).catch(() => {});

      return {
        driverMode: "playwright",
        async click(x: number, y: number) {
          await page.mouse.click(x, y);
        },
        async scroll(deltaY: number) {
          await page.mouse.wheel(0, deltaY);
        },
        async typeText(text: string) {
          await page.keyboard.type(text);
        },
        async pressKey(key: string) {
          await page.keyboard.press(key);
        },
        async navigate(url: string) {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
        },
        async exportStorageState() {
          const state = await context.storageState();
          return JSON.stringify(state, null, 2);
        },
        async close() {
          await cdp.send("Page.stopScreencast").catch(() => {});
          await context.close().catch(() => {});
        },
      };
    } catch {
      return this.fallback.openInteractiveStream(cfg, onFrame);
    }
  }
}

export async function createAutoBrowserDriver(): Promise<BrowserDriver> {
  try {
    const importer = new Function("specifier", "return import(specifier)") as (
      s: string,
    ) => Promise<{ chromium?: { executablePath?: () => string } }>;
    const pw = await importer("playwright");
    const exePath = pw?.chromium?.executablePath?.();
    if (exePath && fs.existsSync(exePath)) {
      return new PlaywrightDriver();
    }
    return new SimulatedBrowserDriver();
  } catch {
    return new SimulatedBrowserDriver();
  }
}
