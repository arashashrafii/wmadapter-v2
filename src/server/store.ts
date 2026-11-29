import fs from "node:fs";
import path from "node:path";
import {
  decryptSecret,
  encryptSecret,
  generateGatewayApiKey,
  getDataDir,
  getProfilesDir,
  maskSecret,
} from "./crypto";

export type ProviderKind = "official_api_pool" | "custom_openai_api" | "browser_session";
export type TosRiskClass = "safe" | "experimental/web";

export type ModelCapability =
  | "coding"
  | "reasoning"
  | "research"
  | "fast"
  | "vision"
  | "image_gen";

export type TaskCategory = ModelCapability;

export type DistributionPolicy =
  | "least-loaded"
  | "sticky-spillover"
  | "round-robin"
  | "api-first-then-web";

export interface DiscoveredModelRecord {
  id: string;
  displayName: string;
  providerId: string;
  capabilities: ModelCapability[];
  tosRisk: TosRiskClass;
  isEnabled: boolean;
  source: "discovered" | "builtin";
  lastDiscoveredAt: string;
  stats: {
    requestsLastHour: number;
    requestsLastHourResetAt: number;
    requestsToday: number;
    consecutiveTurns: number;
    avgLatencyMs: number;
  };
}

export interface TaskCategoryBucket {
  category: TaskCategory;
  label: string;
  description: string;
  policy: DistributionPolicy;
  modelKeys: string[]; // `${providerId}::${modelId}`
  excludedKeys: string[];
  manualOverride: boolean;
}

export interface StoredGeminiKey {
  id: string;
  projectLabel: string;
  encryptedKey: string;
  maskedKey: string;
  status: "ACTIVE" | "COOLDOWN" | "DISABLED";
  rpmUsed: number;
  rpmLimit: number;
  rpdUsed: number;
  rpdLimit: number;
  cooldownUntilMs: number;
  assignedModels: string[];
  lastUsedAt: string;
}

export interface StoredCustomApiProvider {
  id: string;
  name: string;
  baseUrl: string;
  encryptedApiKey: string;
  maskedKey: string;
  models: string[];
  enabled: boolean;
  requestsToday: number;
  avgLatencyMs: number;
}

export interface StoredProxyConfig {
  enabled: boolean;
  url: string;
  username: string;
  encryptedPassword: string;
}

export interface StoredAntiBotConfig {
  minJitterMs: number;
  maxJitterMs: number;
  maxConsecutiveTurns: number;
  turnCooldownSeconds: number;
  contextBudgetTrimming: {
    opencode: boolean;
    openclaw: boolean;
    dsh: boolean;
  };
}

export interface StoredWebProviderConfig {
  id: "deepseek_web" | "qwen_web" | "ai_studio_web";
  name: string;
  enabled: boolean;
  loginUrl: string;
  models: string[];
  profileDir: string;
  proxy: StoredProxyConfig;
  encryptedStorageState: string;
  antiBot: StoredAntiBotConfig;
  requestsToday: number;
  avgLatencyMs: number;
  successRatePct: number;
}

export type ComboStrategy = "priority_fallback" | "round_robin" | "quota_aware" | "sticky_session";

export interface StoredComboStep {
  id: string;
  providerId: string;
  providerName: string;
  modelId: string;
  tosClass: TosRiskClass;
}

export interface StoredCombo {
  id: string;
  alias: string;
  description: string;
  strategy: ComboStrategy;
  allowExperimentalWeb: boolean;
  enabled: boolean;
  steps: StoredComboStep[];
  requestsToday: number;
  avgLatencyMs: number;
}

export type LogCategory =
  | "info"
  | "warning"
  | "antibot_challenge"
  | "rate_limit_429"
  | "breaker_tripped";

export interface StoredLogEntry {
  id: string;
  timestamp: string;
  category: LogCategory;
  providerId: string;
  eventCode: string;
  message: string;
  taskCategory?: TaskCategory;
  resolvedModel?: string;
}

export interface StoreSettings {
  streamHeartbeatSeconds: number;
  streamWatchdogSeconds: number;
  providerTimeoutMs: number;
  allowLocalhostBypass: boolean;
  headless: boolean;
  xvfbEnabled: boolean;
  maxPages: number;
  idleTimeoutMs: number;
  failureThreshold: number;
  breakerResetSeconds: number;
  contextBudgets: {
    opencode: number;
    openclaw: number;
    dsh: number;
    hermes: number;
    pi: number;
    omp: number;
  };
}

export interface WMAdapterStoreData {
  version: 2;
  onboardingComplete: boolean;
  auth: {
    adminPasswordHash: string | null;
    encryptedGatewayApiKey: string;
  };
  geminiPool: {
    enabled: boolean;
    requestsToday: number;
    avgLatencyMs: number;
    keys: StoredGeminiKey[];
  };
  customApis: StoredCustomApiProvider[];
  webProviders: Record<"deepseek_web" | "qwen_web" | "ai_studio_web", StoredWebProviderConfig>;
  combos: StoredCombo[];
  discoveredModels: DiscoveredModelRecord[];
  categories: Record<TaskCategory, TaskCategoryBucket>;
  settings: StoreSettings;
  logs: StoredLogEntry[];
  hourlyTraffic: Array<{
    hourLabel: string;
    requests: number;
    avgLatencyMs: number;
    errors: number;
  }>;
}

export interface StoreRepository {
  get(): WMAdapterStoreData;
  update(mutator: (draft: WMAdapterStoreData) => void): WMAdapterStoreData;
  appendLog(
    category: LogCategory,
    providerId: string,
    eventCode: string,
    message: string,
    extra?: { taskCategory?: TaskCategory; resolvedModel?: string },
  ): void;
  getGatewayApiKeyPlaintext(): string;
  exportBackup(): Record<string, unknown>;
  restoreBackup(raw: Record<string, unknown>): WMAdapterStoreData;
}

export function inferCapabilitiesFromModelId(modelId: string): ModelCapability[] {
  const m = modelId.toLowerCase();
  const caps = new Set<ModelCapability>();
  if (m.includes("image") || m.includes("imagen") || m.includes("flux")) {
    caps.add("image_gen");
    return [...caps];
  }
  if (m.includes("vl") || m.includes("vision") || m.includes("omni")) {
    caps.add("vision");
  }
  if (m.includes("reason") || m.includes("r1") || m.includes("pro") || m.includes("hydrogen") || m.includes("max")) {
    caps.add("reasoning");
  }
  if (m.includes("code") || m.includes("chat") || m.includes("hydrogen") || m.includes("flash") || m.includes("max") || m.includes("plus")) {
    caps.add("coding");
  }
  if (m.includes("flash") || m.includes("lite") || m.includes("mini") || m.includes("turbo") || m.includes("haiku")) {
    caps.add("fast");
  }
  if (m.includes("chat") || m.includes("plus") || m.includes("pro") || m.includes("hydrogen") || m.includes("flash") || m.includes("max")) {
    caps.add("research");
  }
  if (caps.size === 0) {
    caps.add("coding");
    caps.add("research");
    caps.add("fast");
  }
  return [...caps];
}

export function createDefaultDiscoveredModels(): DiscoveredModelRecord[] {
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();
  const mk = (
    providerId: string,
    id: string,
    displayName: string,
    capabilities: ModelCapability[],
    tosRisk: TosRiskClass,
    avgLatencyMs: number,
  ): DiscoveredModelRecord => ({
    id,
    displayName,
    providerId,
    capabilities,
    tosRisk,
    isEnabled: true,
    source: "builtin",
    lastDiscoveredAt: nowIso,
    stats: {
      requestsLastHour: 0,
      requestsLastHourResetAt: nowMs,
      requestsToday: 0,
      consecutiveTurns: 0,
      avgLatencyMs,
    },
  });

  return [
    mk("gemini_api", "gemini-4-hydrogen", "Gemini 4 Hydrogen (Free API)", ["coding", "reasoning", "research", "vision"], "safe", 520),
    mk("gemini_api", "gemini-3.8-flash", "Gemini 3.8 Flash (Free API)", ["coding", "fast", "research", "vision"], "safe", 340),
    mk("gemini_api", "gemini-3.6-flash", "Gemini 3.6 Flash (Free API)", ["fast", "research"], "safe", 290),
    mk("gemini_api", "gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite (Free API)", ["fast"], "safe", 210),

    mk("deepseek_web", "deepseek-chat", "DeepSeek V3 Chat (Web)", ["coding", "research", "fast"], "experimental/web", 2400),
    mk("deepseek_web", "deepseek-reasoner", "DeepSeek R1 Reasoner (Web)", ["reasoning", "coding"], "experimental/web", 3600),

    mk("qwen_web", "qwen3.8-max", "Qwen 3.8 Max (Web)", ["coding", "reasoning", "research"], "experimental/web", 2800),
    mk("qwen_web", "qwen3.7-plus", "Qwen 3.7 Plus (Web)", ["coding", "research", "fast"], "experimental/web", 2200),
    mk("qwen_web", "qwen3.8-omni-flash", "Qwen 3.8 Omni Flash (Web)", ["vision", "fast", "research"], "experimental/web", 1900),
    mk("qwen_web", "qwen-image-3.0", "Qwen Image 3.0 (Web)", ["image_gen"], "experimental/web", 4500),

    mk("ai_studio_web", "gemini-4-hydrogen-web", "Gemini 4 Hydrogen (AI Studio Web)", ["coding", "reasoning", "vision"], "experimental/web", 2600),
    mk("ai_studio_web", "gemini-3.8-pro-web", "Gemini 3.8 Pro (AI Studio Web)", ["reasoning", "research", "vision"], "experimental/web", 2900),
  ];
}

export function createDefaultCategories(
  models: DiscoveredModelRecord[] = createDefaultDiscoveredModels(),
): Record<TaskCategory, TaskCategoryBucket> {
  const keysFor = (cat: TaskCategory) =>
    models
      .filter((m) => m.capabilities.includes(cat))
      .map((m) => `${m.providerId}::${m.id}`);

  return {
    coding: {
      category: "coding",
      label: "Coding & Tools",
      description: "Tool-calling agent loops, code patches, diffs, file path debugging.",
      policy: "sticky-spillover",
      modelKeys: keysFor("coding"),
      excludedKeys: [],
      manualOverride: false,
    },
    reasoning: {
      category: "reasoning",
      label: "Deep Reasoning",
      description: "Architecture design, complex multi-step planning, math & logic.",
      policy: "api-first-then-web",
      modelKeys: keysFor("reasoning"),
      excludedKeys: [],
      manualOverride: false,
    },
    research: {
      category: "research",
      label: "Research & Search",
      description: "Summarization, documentation analysis, and comparative synthesis.",
      policy: "least-loaded",
      modelKeys: keysFor("research"),
      excludedKeys: [],
      manualOverride: false,
    },
    fast: {
      category: "fast",
      label: "Fast / Light",
      description: "Short queries, quick rewrites, and lightweight conversational turns.",
      policy: "least-loaded",
      modelKeys: keysFor("fast"),
      excludedKeys: [],
      manualOverride: false,
    },
    vision: {
      category: "vision",
      label: "Vision & Multimodal",
      description: "Requests containing screenshot attachments, UI mockups, or images.",
      policy: "api-first-then-web",
      modelKeys: keysFor("vision"),
      excludedKeys: [],
      manualOverride: false,
    },
    image_gen: {
      category: "image_gen",
      label: "Image Gen",
      description: "Image generation requests routed to /v1/images/generations.",
      policy: "least-loaded",
      modelKeys: keysFor("image_gen"),
      excludedKeys: [],
      manualOverride: false,
    },
  };
}

function createInitialStore(): WMAdapterStoreData {
  const profilesRoot = getProfilesDir();
  const initialGatewayKey =
    process.env.WMADAPTER_API_KEY?.trim() || generateGatewayApiKey();
  const defaultDiscovered = createDefaultDiscoveredModels();

  return {
    version: 2,
    onboardingComplete: false,
    auth: {
      adminPasswordHash: null,
      encryptedGatewayApiKey: encryptSecret(initialGatewayKey),
    },
    geminiPool: {
      enabled: true,
      requestsToday: 0,
      avgLatencyMs: 480,
      keys: [],
    },
    customApis: [],
    webProviders: {
      deepseek_web: {
        id: "deepseek_web",
        name: "DeepSeek Web",
        enabled: true,
        loginUrl: "https://chat.deepseek.com/",
        models: ["deepseek-chat", "deepseek-reasoner"],
        profileDir: path.join(profilesRoot, "deepseek_web"),
        proxy: {
          enabled: false,
          url: "",
          username: "",
          encryptedPassword: "",
        },
        encryptedStorageState: "",
        antiBot: {
          minJitterMs: 2500,
          maxJitterMs: 7000,
          maxConsecutiveTurns: 12,
          turnCooldownSeconds: 45,
          contextBudgetTrimming: { opencode: true, openclaw: true, dsh: true },
        },
        requestsToday: 0,
        avgLatencyMs: 2850,
        successRatePct: 99.0,
      },
      qwen_web: {
        id: "qwen_web",
        name: "Qwen Web",
        enabled: true,
        loginUrl: "https://chat.qwen.ai/",
        models: [
          "qwen3.7-plus",
          "qwen3.8-max",
          "qwen3.8-omni-flash",
          "qwen-image-3.0",
        ],
        profileDir: path.join(profilesRoot, "qwen_web"),
        proxy: {
          enabled: false,
          url: "",
          username: "",
          encryptedPassword: "",
        },
        encryptedStorageState: "",
        antiBot: {
          minJitterMs: 3000,
          maxJitterMs: 8500,
          maxConsecutiveTurns: 10,
          turnCooldownSeconds: 60,
          contextBudgetTrimming: { opencode: true, openclaw: true, dsh: false },
        },
        requestsToday: 0,
        avgLatencyMs: 3120,
        successRatePct: 97.5,
      },
      ai_studio_web: {
        id: "ai_studio_web",
        name: "Google AI Studio Web",
        enabled: false,
        loginUrl: "https://aistudio.google.com/",
        models: ["gemini-4-hydrogen-web", "gemini-3.8-pro-web"],
        profileDir: path.join(profilesRoot, "ai_studio_web"),
        proxy: {
          enabled: false,
          url: "",
          username: "",
          encryptedPassword: "",
        },
        encryptedStorageState: "",
        antiBot: {
          minJitterMs: 4000,
          maxJitterMs: 9000,
          maxConsecutiveTurns: 8,
          turnCooldownSeconds: 60,
          contextBudgetTrimming: { opencode: true, openclaw: true, dsh: true },
        },
        requestsToday: 0,
        avgLatencyMs: 2640,
        successRatePct: 96.0,
      },
    },
    combos: [
      {
        id: "combo-coding-free",
        alias: "auto/coding-free",
        description:
          "Primary coding agent route prioritizing official Gemini free-tier API keys before browser fallback.",
        strategy: "priority_fallback",
        allowExperimentalWeb: true,
        enabled: true,
        requestsToday: 0,
        avgLatencyMs: 650,
        steps: [
          {
            id: "step-1",
            providerId: "gemini_api",
            providerName: "Google Gemini Free API Pool",
            modelId: "gemini-4-hydrogen",
            tosClass: "safe",
          },
          {
            id: "step-2",
            providerId: "deepseek_web",
            providerName: "DeepSeek Web",
            modelId: "deepseek-chat",
            tosClass: "experimental/web",
          },
          {
            id: "step-3",
            providerId: "qwen_web",
            providerName: "Qwen Web",
            modelId: "qwen3.8-max",
            tosClass: "experimental/web",
          },
        ],
      },
      {
        id: "combo-safe-only",
        alias: "coding/safe-api",
        description:
          "Official Free-Tier API only route (excludes ToS-experimental browser sessions).",
        strategy: "quota_aware",
        allowExperimentalWeb: false,
        enabled: true,
        requestsToday: 0,
        avgLatencyMs: 490,
        steps: [
          {
            id: "step-4",
            providerId: "gemini_api",
            providerName: "Google Gemini Free API Pool",
            modelId: "gemini-4-hydrogen",
            tosClass: "safe",
          },
          {
            id: "step-5",
            providerId: "gemini_api",
            providerName: "Google Gemini Free API Pool",
            modelId: "gemini-3.8-flash",
            tosClass: "safe",
          },
        ],
      },
    ],
    discoveredModels: defaultDiscovered,
    categories: createDefaultCategories(defaultDiscovered),
    settings: {
      streamHeartbeatSeconds: 5,
      streamWatchdogSeconds: 900,
      providerTimeoutMs: 180_000,
      allowLocalhostBypass: true,
      headless: true,
      xvfbEnabled: true,
      maxPages: 8,
      idleTimeoutMs: 300_000,
      failureThreshold: 3,
      breakerResetSeconds: 60,
      contextBudgets: {
        opencode: Number(process.env.WMADAPTER_OPENCODE_CONTEXT_BUDGET_CHARS) || 48_000,
        openclaw: Number(process.env.WMADAPTER_OPENCLAW_CONTEXT_BUDGET_CHARS) || 24_000,
        dsh: 32_000,
        hermes: 36_000,
        pi: 32_000,
        omp: 40_000,
      },
    },
    logs: [
      {
        id: `log-boot-${Date.now()}`,
        timestamp: new Date().toISOString(),
        category: "info",
        providerId: "gateway",
        eventCode: "v2_store_initialized",
        message: "WMAdapter v2 atomic JSON store initialized with Auto-Discovery & Task Category Router",
      },
    ],
    hourlyTraffic: [
      { hourLabel: "00:00", requests: 0, avgLatencyMs: 0, errors: 0 },
    ],
  };
}

export class FileStoreRepository implements StoreRepository {
  private readonly filePath: string;
  private data: WMAdapterStoreData;

  constructor(filename = "store.json") {
    this.filePath = path.join(getDataDir(), filename);
    this.data = this.loadFromDisk();
  }

  private loadFromDisk(): WMAdapterStoreData {
    if (fs.existsSync(this.filePath)) {
      try {
        const raw = fs.readFileSync(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<WMAdapterStoreData>;
        if (parsed && parsed.version === 2) {
          const base = createInitialStore();
          const discoveredModels =
            Array.isArray(parsed.discoveredModels) && parsed.discoveredModels.length > 0
              ? parsed.discoveredModels
              : base.discoveredModels;
          const defaultCats = createDefaultCategories(discoveredModels);
          const mergedCats = { ...defaultCats };
          if (parsed.categories && typeof parsed.categories === "object") {
            for (const catKey of Object.keys(defaultCats) as TaskCategory[]) {
              const incoming = (parsed.categories as Partial<Record<TaskCategory, TaskCategoryBucket>>)[catKey];
              if (incoming) {
                mergedCats[catKey] = {
                  ...defaultCats[catKey],
                  ...incoming,
                  modelKeys: Array.isArray(incoming.modelKeys) ? incoming.modelKeys : defaultCats[catKey].modelKeys,
                  excludedKeys: Array.isArray(incoming.excludedKeys) ? incoming.excludedKeys : [],
                };
              }
            }
          }
          return {
            ...base,
            ...parsed,
            auth: { ...base.auth, ...(parsed.auth ?? {}) },
            geminiPool: { ...base.geminiPool, ...(parsed.geminiPool ?? {}) },
            webProviders: { ...base.webProviders, ...(parsed.webProviders ?? {}) },
            discoveredModels,
            categories: mergedCats,
            settings: {
              ...base.settings,
              ...(parsed.settings ?? {}),
              contextBudgets: {
                ...base.settings.contextBudgets,
                ...(parsed.settings?.contextBudgets ?? {}),
              },
            },
            combos: Array.isArray(parsed.combos) ? parsed.combos : base.combos,
            customApis: Array.isArray(parsed.customApis) ? parsed.customApis : [],
            logs: Array.isArray(parsed.logs) ? parsed.logs : base.logs,
            hourlyTraffic:
              Array.isArray(parsed.hourlyTraffic) && parsed.hourlyTraffic.length > 0
                ? parsed.hourlyTraffic
                : base.hourlyTraffic,
          };
        }
      } catch {
        // Fall through and recreate cleanly if corrupted
      }
    }
    const fresh = createInitialStore();
    this.atomicWrite(fresh);
    return fresh;
  }

  private atomicWrite(next: WMAdapterStoreData): void {
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, this.filePath);
  }

  get(): WMAdapterStoreData {
    return this.data;
  }

  update(mutator: (draft: WMAdapterStoreData) => void): WMAdapterStoreData {
    mutator(this.data);
    this.atomicWrite(this.data);
    return this.data;
  }

  appendLog(
    category: LogCategory,
    providerId: string,
    eventCode: string,
    message: string,
    extra?: { taskCategory?: TaskCategory; resolvedModel?: string },
  ): void {
    this.update((draft) => {
      draft.logs.unshift({
        id: `log-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
        timestamp: new Date().toISOString(),
        category,
        providerId,
        eventCode,
        message,
        ...(extra?.taskCategory ? { taskCategory: extra.taskCategory } : {}),
        ...(extra?.resolvedModel ? { resolvedModel: extra.resolvedModel } : {}),
      });
      if (draft.logs.length > 500) {
        draft.logs.length = 500;
      }
    });
  }

  getGatewayApiKeyPlaintext(): string {
    const fromEnv = process.env.WMADAPTER_API_KEY?.trim();
    if (fromEnv) return fromEnv;
    return decryptSecret(this.data.auth.encryptedGatewayApiKey);
  }

  exportBackup(): Record<string, unknown> {
    return {
      exportedAt: new Date().toISOString(),
      version: 2,
      combos: this.data.combos,
      discoveredModels: this.data.discoveredModels,
      categories: this.data.categories,
      settings: this.data.settings,
      geminiPool: {
        enabled: this.data.geminiPool.enabled,
        keys: this.data.geminiPool.keys.map((k) => ({
          id: k.id,
          projectLabel: k.projectLabel,
          maskedKey: k.maskedKey,
          rpmLimit: k.rpmLimit,
          rpdLimit: k.rpdLimit,
          assignedModels: k.assignedModels,
        })),
      },
      customApis: this.data.customApis.map((c) => ({
        id: c.id,
        name: c.name,
        baseUrl: c.baseUrl,
        maskedKey: c.maskedKey,
        models: c.models,
        enabled: c.enabled,
      })),
      webProviders: Object.fromEntries(
        Object.entries(this.data.webProviders).map(([id, p]) => [
          id,
          {
            id: p.id,
            name: p.name,
            enabled: p.enabled,
            models: p.models,
            proxy: { enabled: p.proxy.enabled, url: p.proxy.url, username: p.proxy.username },
            antiBot: p.antiBot,
          },
        ]),
      ),
    };
  }

  restoreBackup(raw: Record<string, unknown>): WMAdapterStoreData {
    return this.update((draft) => {
      if (Array.isArray(raw.combos)) {
        draft.combos = raw.combos as StoredCombo[];
      }
      if (Array.isArray(raw.discoveredModels)) {
        draft.discoveredModels = raw.discoveredModels as DiscoveredModelRecord[];
      }
      if (raw.categories && typeof raw.categories === "object") {
        draft.categories = raw.categories as Record<TaskCategory, TaskCategoryBucket>;
      }
      if (raw.settings && typeof raw.settings === "object") {
        const s = raw.settings as Partial<StoreSettings>;
        draft.settings = {
          ...draft.settings,
          ...s,
          contextBudgets: {
            ...draft.settings.contextBudgets,
            ...(s.contextBudgets ?? {}),
          },
        };
      }
      if (raw.webProviders && typeof raw.webProviders === "object") {
        const wp = raw.webProviders as Record<string, Partial<StoredWebProviderConfig>>;
        for (const key of ["deepseek_web", "qwen_web", "ai_studio_web"] as const) {
          if (wp[key]) {
            if (typeof wp[key].enabled === "boolean") draft.webProviders[key].enabled = wp[key].enabled!;
            if (wp[key].antiBot) draft.webProviders[key].antiBot = wp[key].antiBot!;
            if (wp[key].proxy) {
              draft.webProviders[key].proxy = {
                ...draft.webProviders[key].proxy,
                enabled: Boolean(wp[key].proxy?.enabled),
                url: String(wp[key].proxy?.url ?? ""),
                username: String(wp[key].proxy?.username ?? ""),
              };
            }
          }
        }
      }
    });
  }
}

export function buildMaskedKeyRecord(
  projectLabel: string,
  plaintextKey: string,
  rpmLimit = 15,
  rpdLimit = 1500,
  assignedModels = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash"],
): StoredGeminiKey {
  return {
    id: `gkey-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    projectLabel: projectLabel.trim() || "gemini-free-project",
    encryptedKey: encryptSecret(plaintextKey.trim()),
    maskedKey: maskSecret(plaintextKey.trim()),
    status: "ACTIVE",
    rpmUsed: 0,
    rpmLimit,
    rpdUsed: 0,
    rpdLimit,
    cooldownUntilMs: 0,
    assignedModels,
    lastUsedAt: new Date().toISOString(),
  };
}
