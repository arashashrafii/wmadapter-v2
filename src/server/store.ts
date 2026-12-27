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

export type ModelCapability = "coding" | "reasoning" | "research" | "fast" | "vision" | "image_gen";

export type TaskCategory = ModelCapability;

export type DistributionPolicy = "least-loaded" | "sticky-spillover" | "round-robin" | "api-first-then-web";

export interface DiscoveredModelRecord {
  id: string;
  displayName: string;
  providerId: string;
  capabilities: ModelCapability[];
  tosRisk: TosRiskClass;
  isEnabled: boolean;
  source: "discovered" | "builtin";
  /** Set only when a live discovery actually observed this model. */
  lastDiscoveredAt: string | null;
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
  preferGroundedSearch?: boolean;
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
  rpmWindowStartedAt?: number;
  rpdWindowStartedAt?: number;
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
  /** Egress proxy used for this provider's API calls (null = direct). */
  proxy?: StoredProxyConfig;
}

/**
 * One official API pool (Gemini free tier, Z.ai free tier). Each pool has its own
 * outbound proxy because providers often need different egress regions.
 */
export interface StoredApiPool {
  enabled: boolean;
  requestsToday: number;
  avgLatencyMs: number;
  keys: StoredGeminiKey[];
  proxy?: StoredProxyConfig;
}

/** Proxy config with defaults filled in. */
export function emptyProxyConfig(): StoredProxyConfig {
  return { enabled: false, url: "", username: "", encryptedPassword: "" };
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
  /** Rolling 60-second cap on submitted web prompts. 0 or unset: no cap. */
  maxRequestsPerMinute?: number;
}

export type SelectorSlotKey =
  | "promptInput"
  | "sendButton"
  | "modelPickerTrigger"
  | "modelOptionList"
  | "stopButton"
  | "responseContainer"
  | "challengeIndicator";

export const SELECTOR_SLOT_KEYS: readonly SelectorSlotKey[] = [
  "promptInput",
  "sendButton",
  "modelPickerTrigger",
  "modelOptionList",
  "stopButton",
  "responseContainer",
  "challengeIndicator",
] as const;

export interface SelectorProfile {
  version: number;
  updatedAt: string;
  lastVerifiedAt: string | null;
  source: "default" | "healed" | "manual";
  driftCount: number;
  lastDriftReason: string | null;
  lastSnapshotPreview: string | null;
  selectors: Record<SelectorSlotKey, string[]>;
}

export interface AiStudioPlaygroundConfig {
  enableGoogleSearchGrounding: boolean;
  enableUrlContext: boolean;
  enableCodeExecution: boolean;
  thinkingLevel: "low" | "medium" | "high";
}

export type WebProviderId = "deepseek_web" | "qwen_web" | "ai_studio_web" | "z_ai_web";

export const WEB_PROVIDER_IDS: readonly WebProviderId[] = [
  "deepseek_web",
  "qwen_web",
  "ai_studio_web",
  "z_ai_web",
] as const;

export interface StoredWebProviderConfig {
  id: WebProviderId;
  name: string;
  enabled: boolean;
  loginUrl: string;
  models: string[];
  profileDir: string;
  proxy: StoredProxyConfig;
  encryptedStorageState: string;
  antiBot: StoredAntiBotConfig;
  selectorProfile: SelectorProfile;
  playgroundConfig?: AiStudioPlaygroundConfig;
  requestsToday: number;
  avgLatencyMs: number;
  successRatePct: number;
}

export type ComboStrategy = "priority_fallback" | "round_robin" | "quota_aware" | "sticky_session";
export type ChallengeRoutingPolicy = "spillover_first" | "hold_and_link";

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
  challengePolicy?: ChallengeRoutingPolicy;
  enabled: boolean;
  steps: StoredComboStep[];
  requestsToday: number;
  avgLatencyMs: number;
}

export type LogCategory =
  "info" | "warning" | "antibot_challenge" | "rate_limit_429" | "breaker_tripped" | "dom_drift";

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
  publicBaseUrl: string;
  challengeHoldTimeoutSeconds: number;
  challengePolicy: ChallengeRoutingPolicy;
  challengeEmitContentNote: boolean;
  challengeFallbackStatus: 503 | 429;
  challengePinEnabled: boolean;
  challengePinHash: string | null;
  webToolBridgePromptSuffix: string;
  evolutionScheduleEnabled: boolean;
  evolutionIntervalMinutes: number;
  evolutionModel: string;
  selectorHealMode: "require_approval" | "auto_apply_verified";
  selectorHealModel: string;
  contextBudgets: {
    /** Character budget for prompts typed into a browser chat console. */
    web: number;
    opencode: number;
    dsh: number;
    hermes: number;
    pi: number;
    omp: number;
  };
}

export interface EvolutionConstitution {
  weights: {
    antiBotSafety: number; // e.g. 35
    toolCallAccuracy: number; // e.g. 30
    latencySpeed: number; // e.g. 20
    tosCompliance: number; // e.g. 15
  };
  targets: {
    maxChallengeRatePct: number;
    minToolSuccessPct: number;
    targetMedianLatencyMs: number;
    minSafeApiSharePct: number;
  };
}

export type TelemetryOutcome =
  "success" | "malformed_tool_call" | "rate_limit_429" | "challenge_triggered" | "dom_drift" | "error";

export interface TelemetryEventRecord {
  id: string;
  timestamp: string;
  outcome: TelemetryOutcome;
  clientName: string;
  providerId: string;
  modelId: string;
  category: TaskCategory;
  latencyMs: number;
  contextTrimmed: boolean;
  tosRisk: TosRiskClass;
  detail?: string;
}

export type EvolutionProposalTier = "config_tuning" | "prompt_tuning" | "selector_patch" | "code_patch";
export type EvolutionProposalStatus = "pending" | "applied" | "rejected";

export interface SelectorVerificationSummary {
  slot: SelectorSlotKey;
  selector: string;
  matchedCount: number;
  visible: boolean;
  enabled: boolean;
  passed: boolean;
  observationStatus?: "observed" | "not_observed";
  menuEvidence?: {
    clickSucceeded: boolean;
    outcome: "click_failed" | "open_unconfirmed" | "open_without_options" | "options_unmatched" | "options_matched" | "evaluate_failed" | "ambiguous";
    openConfirmed: boolean;
    visibleRelevantOptionCount: number;
    selectorMatchedCount: number;
    escapePressed: boolean;
    diagnostic?: {
      click: "ok" | "failed";
      clickErrorType: string | null;
      locatorEvaluateErrorType: string | null;
      pageEvaluateErrorType: null;
      locatorOperationErrors: Array<{ operation: "trigger.isVisible" | "trigger.isEnabled" | "control.isVisible" | "control.isEnabled" | "option.isVisible" | "option.isEnabled" | "option.evaluate" | "selector.count"; errorType: string }>;
      panelRelationship: "aria-linked" | "component-owned" | "unique-fresh-portal" | "ambiguous" | "none";
      truncated: boolean;
      escapeErrorType: string | null;
      before: Array<{ tag: string; role: string | null; visible: boolean; expanded: string | null; controlsPresent: boolean; controlsResolves: boolean; labelledByPresent: boolean; labelledByMatchesTrigger: boolean; relationship: "trigger" | "parent" | "panel"; fresh?: boolean; becameVisible?: boolean; visibleOptionCount?: number; matOptionCount?: number; visibleMatOptionCount?: number }>;
      after: Array<{ tag: string; role: string | null; visible: boolean; expanded: string | null; controlsPresent: boolean; controlsResolves: boolean; labelledByPresent: boolean; labelledByMatchesTrigger: boolean; relationship: "trigger" | "parent" | "panel"; fresh?: boolean; becameVisible?: boolean; visibleOptionCount?: number; matOptionCount?: number; visibleMatOptionCount?: number }>;
      afterEscape: Array<{ tag: string; role: string | null; visible: boolean; expanded: string | null; controlsPresent: boolean; controlsResolves: boolean; labelledByPresent: boolean; labelledByMatchesTrigger: boolean; relationship: "trigger" | "parent" | "panel"; fresh?: boolean; becameVisible?: boolean; visibleOptionCount?: number; matOptionCount?: number; visibleMatOptionCount?: number }>;
      escapeClosed: boolean | null;
      relatedVisiblePanelCount: number;
      relatedVisibleOptionCount: number;
      relatedMatOptionCount: number;
      relatedVisibleMatOptionCount: number;
    };
  };
}

export interface EvolutionProposalRecord {
  id: string;
  createdAt: string;
  resolvedAt?: string;
  tier: EvolutionProposalTier;
  title: string;
  summary: string;
  evidence: string[];
  beforeState: Record<string, unknown>;
  afterState: Record<string, unknown>;
  predictedImpact: string;
  riskLevel: "low" | "medium" | "high";
  status: EvolutionProposalStatus;
  patchPayload?: {
    kind:
      | "antibot"
      | "category_policy"
      | "context_budget"
      | "prompt_suffix"
      | "challenge_policy"
      | "selector_patch";
    targetId?: string;
    patch: Record<string, unknown>;
  };
  selectorVerification?: SelectorVerificationSummary[];
  unifiedDiff?: string;
  generatedByModel: string;
}

export interface EvolutionConfigSnapshot {
  id: string;
  createdAt: string;
  proposalId: string;
  proposalTitle: string;
  settings: StoreSettings;
  categories: Record<TaskCategory, TaskCategoryBucket>;
  webAntiBot: Record<WebProviderId, StoredAntiBotConfig>;
  webSelectorProfiles?: Record<WebProviderId, SelectorProfile>;
}

export interface WMAdapterStoreData {
  version: 2;
  onboardingComplete: boolean;
  auth: {
    adminPasswordHash: string | null;
    encryptedGatewayApiKey: string;
  };
  geminiPool: StoredApiPool;
  zaiPool: StoredApiPool;
  customApis: StoredCustomApiProvider[];
  webProviders: Record<WebProviderId, StoredWebProviderConfig>;
  combos: StoredCombo[];
  discoveredModels: DiscoveredModelRecord[];
  categories: Record<TaskCategory, TaskCategoryBucket>;
  settings: StoreSettings;
  logs: StoredLogEntry[];
  hourlyTraffic: Array<{
    hourLabel: string;
    /** Requests that reached a provider (sent). */
    requests: number;
    /** Requests that returned a complete answer. */
    completed: number;
    /** Requests that reached a provider but never produced an answer. */
    noResponse: number;
    avgLatencyMs: number;
    errors: number;
  }>;
  evolutionConstitution: EvolutionConstitution;
  telemetryEvents: TelemetryEventRecord[];
  evolutionProposals: EvolutionProposalRecord[];
  evolutionSnapshots: EvolutionConfigSnapshot[];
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
  /** Flush and release the underlying handle (tests / graceful shutdown). */
  close?(): void;
}

/**
 * Durable storage behind the store repository. The repository owns the entire
 * in-memory model; a backend only has to persist a whole snapshot atomically.
 */
export interface StorePersistenceBackend {
  load(): unknown | null;
  save(data: WMAdapterStoreData): void;
  close?(): void;
}

export function inferCapabilitiesFromModelId(modelId: string): ModelCapability[] {
  const m = modelId.toLowerCase();
  const caps = new Set<ModelCapability>();
  if (m.includes("image") || m.includes("imagen") || m.includes("flux")) {
    caps.add("image_gen");
    return [...caps];
  }
  if (m.includes("vl") || m.includes("vision") || m.includes("omni") || m.includes("4.6v")) {
    caps.add("vision");
  }
  if (
    m.includes("reason") ||
    m.includes("r1") ||
    m.includes("pro") ||
    m.includes("hydrogen") ||
    m.includes("max") ||
    m.includes("qwq") ||
    m === "glm-5.3"
  ) {
    caps.add("reasoning");
  }
  if (
    m.includes("code") ||
    m.includes("chat") ||
    m.includes("hydrogen") ||
    m.includes("flash") ||
    m.includes("max") ||
    m.includes("plus") ||
    m.includes("glm") ||
    m.includes("deepseek")
  ) {
    caps.add("coding");
  }
  if (
    m.includes("flash") ||
    m.includes("lite") ||
    m.includes("mini") ||
    m.includes("turbo") ||
    m.includes("haiku")
  ) {
    caps.add("fast");
  }
  if (
    m.includes("chat") ||
    m.includes("plus") ||
    m.includes("pro") ||
    m.includes("hydrogen") ||
    m.includes("flash") ||
    m.includes("max") ||
    m.includes("glm-5") ||
    m.includes("versatile")
  ) {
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
    lastDiscoveredAt: null,
    stats: {
      requestsLastHour: 0,
      requestsLastHourResetAt: nowMs,
      requestsToday: 0,
      consecutiveTurns: 0,
      avgLatencyMs,
    },
  });

  return [
    mk(
      "gemini_api",
      "gemini-4-hydrogen",
      "Gemini 4 Hydrogen (Free API)",
      ["coding", "reasoning", "research", "vision"],
      "safe",
      520,
    ),
    mk(
      "gemini_api",
      "gemini-3.8-flash",
      "Gemini 3.8 Flash (Free API)",
      ["coding", "fast", "research", "vision"],
      "safe",
      340,
    ),
    mk("gemini_api", "gemini-3.6-flash", "Gemini 3.6 Flash (Free API)", ["fast", "research"], "safe", 290),
    mk("gemini_api", "gemini-3.5-flash-lite", "Gemini 3.5 Flash Lite (Free API)", ["fast"], "safe", 210),

    mk("z_ai_api", "glm-4.7-flash", "GLM-4.7 Flash (Z.ai Free API)", ["fast", "coding"], "safe", 310),
    mk("z_ai_api", "glm-4.5-flash", "GLM-4.5 Flash (Z.ai Free API)", ["fast"], "safe", 260),
    mk("z_ai_api", "glm-4.6v-flash", "GLM-4.6V Flash (Z.ai Free Vision)", ["vision", "fast"], "safe", 410),

    mk(
      "deepseek_web",
      "deepseek-chat",
      "DeepSeek V3 Chat (Web)",
      ["coding", "research", "fast"],
      "experimental/web",
      2400,
    ),
    mk(
      "deepseek_web",
      "deepseek-reasoner",
      "DeepSeek R1 Reasoner (Web)",
      ["reasoning", "coding"],
      "experimental/web",
      3600,
    ),

    mk("qwen_web", "qwen-chat", "Qwen Chat (Web)", ["coding", "research", "fast"], "experimental/web", 2100),
    mk(
      "qwen_web",
      "qwen3.8-max",
      "Qwen 3.8 Max (Web)",
      ["coding", "reasoning", "research"],
      "experimental/web",
      2800,
    ),
    mk(
      "qwen_web",
      "qwen3.7-plus",
      "Qwen 3.7 Plus (Web)",
      ["coding", "research", "fast"],
      "experimental/web",
      2200,
    ),
    mk(
      "qwen_web",
      "qwen3.8-omni-flash",
      "Qwen 3.8 Omni Flash (Web)",
      ["vision", "fast", "research"],
      "experimental/web",
      1900,
    ),
    mk("qwen_web", "qwen-image-3.0", "Qwen Image 3.0 (Web)", ["image_gen"], "experimental/web", 4500),

    mk(
      "ai_studio_web",
      "gemini-4-hydrogen-web",
      "Gemini 4 Hydrogen (AI Studio Web)",
      ["coding", "reasoning", "research", "vision"],
      "experimental/web",
      2600,
    ),
    mk(
      "ai_studio_web",
      "gemini-3.8-pro-web",
      "Gemini 3.8 Pro (AI Studio Web)",
      ["reasoning", "research", "vision"],
      "experimental/web",
      2900,
    ),
    mk(
      "ai_studio_web",
      "gemini-3.8-flash-web",
      "Gemini 3.8 Flash (AI Studio Web)",
      ["fast", "coding", "research", "vision"],
      "experimental/web",
      1950,
    ),
    mk(
      "ai_studio_web",
      "gemini-4-pro-preview-web",
      "Gemini 4 Pro Preview (AI Studio Web)",
      ["coding", "reasoning", "research"],
      "experimental/web",
      3100,
    ),

    mk(
      "z_ai_web",
      "glm-5.3",
      "GLM-5.3 (Z.ai Web)",
      ["coding", "reasoning", "research"],
      "experimental/web",
      2300,
    ),
    mk("z_ai_web", "glm-5.3-flash", "GLM-5.3 Flash (Z.ai Web)", ["fast", "coding"], "experimental/web", 1700),
    mk("z_ai_web", "glm-5.2", "GLM-5.2 (Z.ai Web)", ["coding", "research"], "experimental/web", 2500),
  ];
}

export function createDefaultAiStudioPlaygroundConfig(): AiStudioPlaygroundConfig {
  return {
    enableGoogleSearchGrounding: true,
    enableUrlContext: false,
    enableCodeExecution: false,
    thinkingLevel: "medium",
  };
}

export function createDefaultSelectorProfile(providerId: WebProviderId): SelectorProfile {
  const now = new Date().toISOString();
  if (providerId === "deepseek_web") {
    return {
      version: 1,
      updatedAt: now,
      lastVerifiedAt: null,
      source: "default",
      driftCount: 0,
      lastDriftReason: null,
      lastSnapshotPreview: null,
      selectors: {
        promptInput: [
          "textarea#chat-input",
          'textarea[placeholder*="DeepSeek" i]',
          'textarea[placeholder*="Message" i]',
          'div[role="textbox"][contenteditable="true"]',
          "main textarea",
        ],
        sendButton: [
          'div[role="button"].ds-button--primary:not(.ds-button--disabled)',
          'button[aria-label*="Send" i]',
          'div[role="button"][aria-label*="Send" i]',
          'button[data-testid="send-button"]',
          'form button[type="submit"]',
        ],
        modelPickerTrigger: [
          'button[aria-label*="DeepThink" i]',
          'button[aria-label*="Model" i]',
          '[role="combobox"]',
        ],
        modelOptionList: [
          '[role="listbox"] [role="option"]',
          '[role="menu"] [role="menuitem"]',
          "[data-model-id]",
        ],
        stopButton: ['button[aria-label*="Stop" i]', 'button[data-testid="stop-button"]'],
        responseContainer: [
          '[data-message-author-role="assistant"]',
          ".ds-markdown",
          'main [role="article"]',
        ],
        challengeIndicator: [
          'iframe[src*="challenges.cloudflare.com"]',
          '[class*="cf-turnstile"]',
          'iframe[src*="hcaptcha"]',
          'iframe[src*="recaptcha"]',
          ".h-captcha",
          "#captcha-container",
          'iframe[src*="captcha"]',
        ],
      },
    };
  }

  if (providerId === "qwen_web") {
    return {
      version: 1,
      updatedAt: now,
      lastVerifiedAt: null,
      source: "default",
      driftCount: 0,
      lastDriftReason: null,
      lastSnapshotPreview: null,
      selectors: {
        promptInput: [
          'textarea[placeholder*="Qwen" i]',
          'textarea[placeholder*="Ask" i]',
          'div[role="textbox"][contenteditable="true"]',
          "main textarea",
        ],
        sendButton: [
          'button[aria-label*="Send" i]',
          'button[type="submit"]',
          'button:has(svg[data-icon="send"])',
        ],
        modelPickerTrigger: [
          'button[aria-label*="model" i]',
          '[data-testid="model-selector"]',
          '[role="combobox"]',
        ],
        modelOptionList: [
          '[role="listbox"] [role="option"]',
          "[data-model]",
          '[class*="model-selector"] button',
        ],
        stopButton: ['button[aria-label*="Stop" i]', 'button:has-text("Stop")'],
        responseContainer: ['[data-role="assistant"]', ".qwen-markdown", 'main [class*="message-content"]'],
        challengeIndicator: [
          'iframe[src*="challenges.cloudflare.com"]',
          '[class*="captcha"]',
          'iframe[src*="aliyun"]',
        ],
      },
    };
  }

  if (providerId === "z_ai_web") {
    return {
      version: 1,
      updatedAt: now,
      lastVerifiedAt: null,
      source: "default",
      driftCount: 0,
      lastDriftReason: null,
      lastSnapshotPreview: null,
      selectors: {
        promptInput: [
          'textarea[placeholder*="GLM" i]',
          'textarea[placeholder*="Ask" i]',
          'div[role="textbox"][contenteditable="true"]',
          "main textarea",
        ],
        sendButton: [
          'button[aria-label*="Send" i]',
          'button[data-testid="send-button"]',
          'button[type="submit"]',
        ],
        modelPickerTrigger: [
          'button[aria-label*="Model" i]',
          '[role="combobox"]',
          '[data-testid="model-picker"]',
        ],
        modelOptionList: [
          '[role="listbox"] [role="option"]',
          "[data-model-id]",
          '[class*="model-select"] button',
        ],
        stopButton: ['button[aria-label*="Stop" i]', 'button[data-testid="stop-generation"]'],
        responseContainer: ['[data-message-role="assistant"]', ".markdown-body", 'main [role="article"]'],
        challengeIndicator: [
          'iframe[src*="challenges.cloudflare.com"]',
          '[class*="cf-turnstile"]',
          'iframe[src*="captcha"]',
        ],
      },
    };
  }

  // ai_studio_web (Angular / Material semantics)
  return {
    version: 1,
    updatedAt: now,
    lastVerifiedAt: null,
    source: "default",
    driftCount: 0,
    lastDriftReason: null,
    lastSnapshotPreview: null,
    selectors: {
      promptInput: [
        'textarea[aria-label*="Type something" i]',
        'textarea[placeholder*="Type something" i]',
        "ms-autosize-textarea textarea",
        'div[role="textbox"][contenteditable="true"]',
      ],
      sendButton: [
        'button[aria-label*="Run" i]',
        "run-button button",
        'button:has-text("Run")',
        'button[type="submit"]',
      ],
      modelPickerTrigger: [
        "ms-model-selector button",
        'button[aria-label*="Model" i]',
        'mat-select[aria-label*="Model" i]',
        '[role="combobox"]',
      ],
      modelOptionList: [
        "mat-option",
        '[role="listbox"] [role="option"]',
        'ms-model-selector [role="menuitem"]',
      ],
      stopButton: ['button[aria-label*="Stop" i]', 'run-button button:has-text("Stop")'],
      responseContainer: [
        'ms-chat-turn [data-turn-role="Model"]',
        '[data-message-role="model"]',
        "ms-text-chunk",
      ],
      challengeIndicator: [
        'iframe[src*="accounts.google.com"]',
        'iframe[src*="recaptcha"]',
        'input[type="password"]',
      ],
    },
  };
}

export function createDefaultCategories(
  models: DiscoveredModelRecord[] = createDefaultDiscoveredModels(),
): Record<TaskCategory, TaskCategoryBucket> {
  const keysFor = (cat: TaskCategory) =>
    models.filter((m) => m.capabilities.includes(cat)).map((m) => `${m.providerId}::${m.id}`);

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
      description: "Summarization, documentation analysis, and grounded web synthesis.",
      policy: "least-loaded",
      modelKeys: keysFor("research"),
      excludedKeys: [],
      manualOverride: false,
      preferGroundedSearch: true,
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
  const initialGatewayKey = process.env.WMADAPTER_API_KEY?.trim() || generateGatewayApiKey();
  const defaultDiscovered = createDefaultDiscoveredModels();

  return {
    version: 2,
    onboardingComplete: false,
    auth: {
      adminPasswordHash: null,
      encryptedGatewayApiKey: encryptSecret(initialGatewayKey),
    },
    geminiPool: {
      proxy: emptyProxyConfig(),
      enabled: true,
      requestsToday: 0,
      avgLatencyMs: 480,
      keys: [],
    },
    zaiPool: {
      proxy: emptyProxyConfig(),
      enabled: true,
      requestsToday: 0,
      avgLatencyMs: 320,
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
        },
        selectorProfile: createDefaultSelectorProfile("deepseek_web"),
        requestsToday: 0,
        avgLatencyMs: 2850,
        successRatePct: 99.0,
      },
      qwen_web: {
        id: "qwen_web",
        name: "Qwen Web",
        enabled: true,
        loginUrl: "https://chat.qwen.ai/",
        models: ["qwen-chat", "qwen3.7-plus", "qwen3.8-max", "qwen3.8-omni-flash", "qwen-image-3.0"],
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
        },
        selectorProfile: createDefaultSelectorProfile("qwen_web"),
        requestsToday: 0,
        avgLatencyMs: 3120,
        successRatePct: 97.5,
      },
      ai_studio_web: {
        id: "ai_studio_web",
        name: "Google AI Studio Web",
        enabled: false,
        loginUrl: "https://aistudio.google.com/",
        models: [
          "gemini-4-hydrogen-web",
          "gemini-3.8-pro-web",
          "gemini-3.8-flash-web",
          "gemini-4-pro-preview-web",
        ],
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
        },
        selectorProfile: createDefaultSelectorProfile("ai_studio_web"),
        playgroundConfig: createDefaultAiStudioPlaygroundConfig(),
        requestsToday: 0,
        avgLatencyMs: 2640,
        successRatePct: 96.0,
      },
      z_ai_web: {
        id: "z_ai_web",
        name: "Z.ai Web Chat",
        enabled: true,
        loginUrl: "https://chat.z.ai/",
        models: ["glm-5.3", "glm-5.3-flash", "glm-5.2"],
        profileDir: path.join(profilesRoot, "z_ai_web"),
        proxy: {
          enabled: false,
          url: "",
          username: "",
          encryptedPassword: "",
        },
        encryptedStorageState: "",
        antiBot: {
          minJitterMs: 2500,
          maxJitterMs: 6500,
          maxConsecutiveTurns: 12,
          turnCooldownSeconds: 45,
        },
        selectorProfile: createDefaultSelectorProfile("z_ai_web"),
        requestsToday: 0,
        avgLatencyMs: 2180,
        successRatePct: 98.5,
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
        description: "Official Free-Tier API only route (excludes ToS-experimental browser sessions).",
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
      {
        id: "combo-coding-balanced",
        alias: "coding/balanced",
        description:
          "Balanced multi-provider coding route combining Gemini Free API, Z.ai Free API, and DeepSeek Web fallback.",
        strategy: "priority_fallback",
        allowExperimentalWeb: true,
        enabled: true,
        requestsToday: 0,
        avgLatencyMs: 780,
        steps: [
          {
            id: "step-cb-1",
            providerId: "gemini_api",
            providerName: "Google Gemini Free API Pool",
            modelId: "gemini-4-hydrogen",
            tosClass: "safe",
          },
          {
            id: "step-cb-2",
            providerId: "z_ai_api",
            providerName: "Z.ai Official Free API Pool",
            modelId: "glm-4.7-flash",
            tosClass: "safe",
          },
          {
            id: "step-cb-3",
            providerId: "deepseek_web",
            providerName: "DeepSeek Web",
            modelId: "deepseek-chat",
            tosClass: "experimental/web",
          },
        ],
      },
      {
        id: "combo-reasoning-deep",
        alias: "reasoning/deep",
        description:
          "Deep multi-step reasoning chain across Gemini 4 Hydrogen, DeepSeek R1 Reasoner, and Qwen 3.8 Max.",
        strategy: "priority_fallback",
        allowExperimentalWeb: true,
        enabled: true,
        requestsToday: 0,
        avgLatencyMs: 1450,
        steps: [
          {
            id: "step-rd-1",
            providerId: "gemini_api",
            providerName: "Google Gemini Free API Pool",
            modelId: "gemini-4-hydrogen",
            tosClass: "safe",
          },
          {
            id: "step-rd-2",
            providerId: "deepseek_web",
            providerName: "DeepSeek Web",
            modelId: "deepseek-reasoner",
            tosClass: "experimental/web",
          },
          {
            id: "step-rd-3",
            providerId: "qwen_web",
            providerName: "Qwen Web",
            modelId: "qwen3.8-max",
            tosClass: "experimental/web",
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
      publicBaseUrl: process.env.WMADAPTER_PUBLIC_BASE_URL?.trim() || "",
      challengeHoldTimeoutSeconds: 180,
      challengePolicy: "spillover_first",
      challengeEmitContentNote: true,
      challengeFallbackStatus: 503,
      challengePinEnabled: false,
      challengePinHash: null,
      webToolBridgePromptSuffix: "",
      evolutionScheduleEnabled: false,
      evolutionIntervalMinutes: 60,
      evolutionModel: "gemini-4-hydrogen",
      selectorHealMode: "require_approval",
      selectorHealModel: "gemini-4-hydrogen",
      contextBudgets: {
        web: Number(process.env.WMADAPTER_WEB_CONTEXT_BUDGET_CHARS) || 12_000,
        opencode: Number(process.env.WMADAPTER_OPENCODE_CONTEXT_BUDGET_CHARS) || 48_000,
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
        message:
          "WMAdapter v2 atomic JSON store initialized with Auto-Discovery, Challenge Links & Evolution Engine",
      },
    ],
    hourlyTraffic: [
      { hourLabel: "00:00", requests: 0, completed: 0, noResponse: 0, avgLatencyMs: 0, errors: 0 },
    ],
    evolutionConstitution: {
      weights: {
        antiBotSafety: 35,
        toolCallAccuracy: 30,
        latencySpeed: 20,
        tosCompliance: 15,
      },
      targets: {
        maxChallengeRatePct: 5,
        minToolSuccessPct: 95,
        targetMedianLatencyMs: 1500,
        minSafeApiSharePct: 70,
      },
    },
    telemetryEvents: [],
    evolutionProposals: [],
    evolutionSnapshots: [],
  };
}

/**
 * Normalises a raw persisted snapshot into the current schema: fills new
 * settings/selectors with defaults, drops unknown shapes, keeps arrays.
 * Shared by the JSON file store and the SQLite backend.
 */
export function hydrateStoreData(parsed: Partial<WMAdapterStoreData>): WMAdapterStoreData {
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
  const mergedWebProviders = { ...base.webProviders };
  if (parsed.webProviders && typeof parsed.webProviders === "object") {
    for (const id of WEB_PROVIDER_IDS) {
      const incoming = (parsed.webProviders as Partial<Record<WebProviderId, StoredWebProviderConfig>>)[id];
      if (incoming) {
        const defaultProfile = base.webProviders[id].selectorProfile;
        mergedWebProviders[id] = {
          ...base.webProviders[id],
          ...incoming,
          proxy: {
            ...base.webProviders[id].proxy,
            ...(incoming.proxy ?? {}),
          },
          antiBot: {
            ...base.webProviders[id].antiBot,
            ...(incoming.antiBot ?? {}),
          },
          selectorProfile: {
            ...defaultProfile,
            ...(incoming.selectorProfile ?? {}),
            selectors: {
              ...defaultProfile.selectors,
              ...(incoming.selectorProfile?.selectors ?? {}),
            },
          },
          ...(id === "ai_studio_web"
            ? {
                playgroundConfig: {
                  ...createDefaultAiStudioPlaygroundConfig(),
                  ...(incoming.playgroundConfig ?? {}),
                },
              }
            : {}),
        };
      }
    }
  }
  return {
    ...base,
    ...parsed,
    auth: { ...base.auth, ...(parsed.auth ?? {}) },
    geminiPool: {
      ...base.geminiPool,
      ...(parsed.geminiPool ?? {}),
      proxy: { ...emptyProxyConfig(), ...(parsed.geminiPool?.proxy ?? {}) },
      keys: Array.isArray(parsed.geminiPool?.keys) ? parsed.geminiPool.keys : base.geminiPool.keys,
    },
    zaiPool: {
      ...base.zaiPool,
      ...(parsed.zaiPool ?? {}),
      proxy: { ...emptyProxyConfig(), ...(parsed.zaiPool?.proxy ?? {}) },
      keys: Array.isArray(parsed.zaiPool?.keys) ? parsed.zaiPool.keys : base.zaiPool.keys,
    },
    webProviders: mergedWebProviders,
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
    customApis: Array.isArray(parsed.customApis)
      ? parsed.customApis.map((api) => ({ ...api, proxy: { ...emptyProxyConfig(), ...(api.proxy ?? {}) } }))
      : [],
    logs: Array.isArray(parsed.logs) ? parsed.logs : base.logs,
    hourlyTraffic:
      Array.isArray(parsed.hourlyTraffic) && parsed.hourlyTraffic.length > 0
        ? parsed.hourlyTraffic.map((point) => ({
            ...point,
            completed:
              typeof point.completed === "number"
                ? point.completed
                : Math.max(0, point.requests - (point.errors ?? 0)),
            noResponse: typeof point.noResponse === "number" ? point.noResponse : (point.errors ?? 0),
          }))
        : base.hourlyTraffic,
    evolutionConstitution: parsed.evolutionConstitution
      ? {
          weights: {
            ...base.evolutionConstitution.weights,
            ...(parsed.evolutionConstitution.weights ?? {}),
          },
          targets: {
            ...base.evolutionConstitution.targets,
            ...(parsed.evolutionConstitution.targets ?? {}),
          },
        }
      : base.evolutionConstitution,
    telemetryEvents: Array.isArray(parsed.telemetryEvents) ? parsed.telemetryEvents : [],
    evolutionProposals: Array.isArray(parsed.evolutionProposals) ? parsed.evolutionProposals : [],
    evolutionSnapshots: Array.isArray(parsed.evolutionSnapshots) ? parsed.evolutionSnapshots : [],
  };
}

/** Apply the temporary environment-backed provider profile after store hydration. */
export function applyProviderEnvironment(data: WMAdapterStoreData): WMAdapterStoreData {
  if (process.env.WMADAPTER_PROVIDER_CONFIG_SOURCE?.trim().toLowerCase() !== "env") return data;
  const readJson = <T>(name: string, fallback: T): T => {
    const raw = process.env[name]?.trim();
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as T;
    } catch {
      throw new Error(`Invalid JSON in ${name}`);
    }
  };
  const flag = (name: string, fallback: boolean): boolean => {
    const value = process.env[name]?.trim().toLowerCase();
    if (!value) return fallback;
    if (["1", "true", "yes", "on"].includes(value)) return true;
    if (["0", "false", "no", "off"].includes(value)) return false;
    throw new Error(`Expected a boolean value for ${name}`);
  };
  const list = (name: string, fallback: string[]): string[] => {
    const value = process.env[name]?.trim();
    return value
      ? value
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean)
      : fallback;
  };
  const proxy = (prefix: string): StoredProxyConfig => {
    const url = process.env[`${prefix}_PROXY_URL`]?.trim() ?? "";
    const password = process.env[`${prefix}_PROXY_PASSWORD`]?.trim() ?? "";
    return {
      enabled: Boolean(url),
      url,
      username: process.env[`${prefix}_PROXY_USERNAME`]?.trim() ?? "",
      encryptedPassword: password ? encryptSecret(password) : "",
    };
  };
  const apiKeys = (name: string, label: string, defaultModels: string[]) => {
    const entries = readJson<
      Array<{
        projectLabel?: string;
        apiKey: string;
        rpmLimit?: number;
        rpdLimit?: number;
        models?: string[];
      }>
    >(name, []);
    return entries
      .filter((entry) => typeof entry.apiKey === "string" && entry.apiKey.trim())
      .map((entry) => ({
        ...buildMaskedKeyRecord(
          entry.projectLabel ?? label,
          entry.apiKey,
          entry.rpmLimit ?? 15,
          entry.rpdLimit ?? 1500,
          entry.models ?? defaultModels,
        ),
        status: "ACTIVE" as const,
      }));
  };

  data.geminiPool = {
    ...data.geminiPool,
    enabled: flag("WMADAPTER_GEMINI_ENABLED", true),
    keys: apiKeys("WMADAPTER_GEMINI_API_KEYS", "gemini-free-project", [
      "gemini-4-hydrogen",
      "gemini-3.8-flash",
      "gemini-3.6-flash",
    ]),
    proxy: proxy("WMADAPTER_GEMINI"),
  };
  data.zaiPool = {
    ...data.zaiPool,
    enabled: flag("WMADAPTER_ZAI_API_ENABLED", true),
    keys: apiKeys("WMADAPTER_ZAI_API_KEYS", "zai-free-project", ["glm-4.7-flash"]),
    proxy: proxy("WMADAPTER_ZAI_API"),
  };

  const custom = readJson<
    Array<{
      id: string;
      name: string;
      baseUrl: string;
      apiKey: string;
      models?: string[];
      enabled?: boolean;
      proxyUrl?: string;
      proxyUsername?: string;
      proxyPassword?: string;
    }>
  >("WMADAPTER_CUSTOM_API_PROVIDERS", []);
  data.customApis = custom
    .filter((api) => api.id && api.baseUrl && api.apiKey)
    .map((api) => ({
      id: api.id,
      name: api.name || api.id,
      baseUrl: api.baseUrl,
      encryptedApiKey: encryptSecret(api.apiKey),
      maskedKey: maskSecret(api.apiKey),
      models: api.models ?? [],
      enabled: api.enabled ?? true,
      requestsToday: 0,
      avgLatencyMs: 0,
      proxy: {
        enabled: Boolean(api.proxyUrl?.trim()),
        url: api.proxyUrl?.trim() ?? "",
        username: api.proxyUsername?.trim() ?? "",
        encryptedPassword: api.proxyPassword ? encryptSecret(api.proxyPassword) : "",
      },
    }));

  const webEnv: Record<WebProviderId, { prefix: string; enabledName: string }> = {
    deepseek_web: { prefix: "WMADAPTER_DEEPSEEK_WEB", enabledName: "WMADAPTER_DEEPSEEK_WEB_ENABLED" },
    qwen_web: { prefix: "WMADAPTER_QWEN_WEB", enabledName: "WMADAPTER_QWEN_WEB_ENABLED" },
    ai_studio_web: { prefix: "WMADAPTER_AI_STUDIO_WEB", enabledName: "WMADAPTER_AI_STUDIO_WEB_ENABLED" },
    z_ai_web: { prefix: "WMADAPTER_ZAI_WEB", enabledName: "WMADAPTER_ZAI_WEB_ENABLED" },
  };
  for (const id of WEB_PROVIDER_IDS) {
    const { prefix, enabledName } = webEnv[id];
    const provider = data.webProviders[id];
    const state = process.env[`${prefix}_STORAGE_STATE`]?.trim() ?? "";
    if (state) {
      try {
        JSON.parse(state);
      } catch {
        throw new Error(`Invalid JSON in ${prefix}_STORAGE_STATE`);
      }
    }
    provider.enabled = flag(enabledName, false);
    provider.encryptedStorageState = state ? encryptSecret(state) : "";
    provider.loginUrl = process.env[`${prefix}_LOGIN_URL`]?.trim() || provider.loginUrl;
    provider.models = list(`${prefix}_MODELS`, provider.models);
    provider.proxy = proxy(prefix);
  }
  return data;
}

export class FileStoreRepository implements StoreRepository {
  private readonly filePath: string;
  private readonly backend?: StorePersistenceBackend;
  private data: WMAdapterStoreData;

  constructor(filename = "store.json", backend?: StorePersistenceBackend) {
    this.filePath = path.join(getDataDir(), filename);
    this.backend = backend;
    this.data = this.loadFromDisk();
  }

  close(): void {
    this.backend?.close?.();
  }

  private loadFromDisk(): WMAdapterStoreData {
    let parsed: Partial<WMAdapterStoreData> | null = null;
    if (this.backend) {
      const loaded = this.backend.load();
      if (loaded && typeof loaded === "object") parsed = loaded as Partial<WMAdapterStoreData>;
    } else if (fs.existsSync(this.filePath)) {
      try {
        parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<WMAdapterStoreData>;
      } catch {
        parsed = null;
      }
    }
    if (parsed && parsed.version === 2) {
      return applyProviderEnvironment(hydrateStoreData(parsed));
    }
    const fresh = createInitialStore();
    this.atomicWrite(fresh);
    return applyProviderEnvironment(fresh);
  }

  private atomicWrite(next: WMAdapterStoreData): void {
    const persisted = structuredClone(next);
    if (process.env.WMADAPTER_PROVIDER_CONFIG_SOURCE?.trim().toLowerCase() === "env") {
      // Credentials belong to the environment profile while that source is active.
      // Keep normal runtime state writable without mirroring those secrets into SQLite/JSON.
      persisted.geminiPool.keys = [];
      persisted.geminiPool.proxy = emptyProxyConfig();
      persisted.zaiPool.keys = [];
      persisted.zaiPool.proxy = emptyProxyConfig();
      persisted.customApis = [];
      for (const id of WEB_PROVIDER_IDS) {
        persisted.webProviders[id].encryptedStorageState = "";
        persisted.webProviders[id].proxy = emptyProxyConfig();
      }
    }
    if (this.backend) {
      this.backend.save(persisted);
      return;
    }
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const handle = fs.openSync(tmpPath, "w", 0o600);
    try {
      fs.writeSync(handle, JSON.stringify(persisted, null, 2));
      // Rename is atomic, but without fsync the target can survive a power loss
      // with truncated content. Flush the temp file and the directory entry.
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(tmpPath, this.filePath);
    try {
      const dirFd = fs.openSync(path.dirname(this.filePath), "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is unsupported on some platforms; the file is still flushed.
    }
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
      zaiPool: {
        enabled: this.data.zaiPool.enabled,
        keys: this.data.zaiPool.keys.map((k) => ({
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
            selectorProfile: p.selectorProfile,
            ...(p.playgroundConfig ? { playgroundConfig: p.playgroundConfig } : {}),
          },
        ]),
      ),
      evolutionConstitution: this.data.evolutionConstitution,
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
        for (const key of WEB_PROVIDER_IDS) {
          if (wp[key]) {
            if (typeof wp[key].enabled === "boolean") draft.webProviders[key].enabled = wp[key].enabled!;
            if (wp[key].antiBot) draft.webProviders[key].antiBot = wp[key].antiBot!;
            if (wp[key].selectorProfile) {
              draft.webProviders[key].selectorProfile = {
                ...draft.webProviders[key].selectorProfile,
                ...wp[key].selectorProfile,
                selectors: {
                  ...draft.webProviders[key].selectorProfile.selectors,
                  ...(wp[key].selectorProfile?.selectors ?? {}),
                },
              };
            }
            if (key === "ai_studio_web" && wp[key].playgroundConfig) {
              draft.webProviders[key].playgroundConfig = {
                ...createDefaultAiStudioPlaygroundConfig(),
                ...wp[key].playgroundConfig,
              };
            }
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
