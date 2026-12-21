import { HttpError } from "../validation";
import crypto from "node:crypto";
import type { ChatRequest, ProviderResult, StructuredOutputSpec } from "../contract";
import { structuredOutputRepairPrompt } from "../contract";
import { type HealSelectorsResult, SelectorHealerService } from "./browser/selectorHealer";
import { type BrowserDriver, PlaywrightDriver } from "./browserDriver";
import { ModelDiscoveryService } from "./discovery/modelDiscovery";
import { EvolutionProposalEngine } from "./evolution/proposalEngine";
import { TelemetryCollector } from "./evolution/telemetryCollector";
import { getAiStudioVpsWarning } from "./providers/aiStudioWeb";
import {
  applyClientContextBudget,
  buildWebProviderInferenceWrapper,
  type ClientId,
  CustomApiService,
  GEMINI_FREE_MODELS,
  GeminiApiPoolService,
  injectWebToolBridge,
  stripNativeOnlyTools,
  ZAI_FREE_MODELS,
  ZAiApiPoolService,
} from "./providersV2";
import { applyWebPromptBudget } from "./prompt/humanPrompt";
import {
  BreakerOpenError,
  ChallengeFrozenError,
  DomDriftError,
  type ProviderResilienceSnapshot,
  ResilienceManager,
} from "./resilience";
import { ChallengeHoldExpiredError, ChallengeLinkManager } from "./resilience/challengeLinks";
import { classifyChallengeFailure, type ManualVerificationState } from "./resilience/manualVerification";
import { providerFailureHttpError } from "./http/errors";
import { mediaNotSupported } from "./http/media";
import { DispatchCancelledError, ProviderCapacityError } from "./resilience/dispatchWindow";
import { currentUsage } from "./routing/apiQuota";
import { LoadDistributor } from "./routing/loadDistributor";
import { AUTO_CATEGORY_MODELS, type ClassificationResult, classifyTask } from "./routing/taskClassifier";
import {
  type DistributionPolicy,
  type StoreRepository,
  type StoredCombo,
  type TaskCategory,
  WEB_PROVIDER_IDS,
  type WebProviderId,
  inferCapabilitiesFromModelId,
} from "./store";

export type JobStatusV2 =
  | "queued"
  | "running"
  | "streaming_heartbeat"
  | "awaiting_verification"
  | "completed"
  | "failed"
  | "cancelled";

export interface TrackedJobRecord {
  id: string;
  idempotencyKey: string | null;
  client: ClientId;
  model: string;
  resolvedModel: string | null;
  comboAlias: string | null;
  taskCategory: TaskCategory;
  classificationReason: string;
  distributionPolicy: DistributionPolicy | null;
  providerId: string;
  status: JobStatusV2;
  createdAt: string;
  startedAtMs: number;
  elapsedMs: number;
  queueWaitMs: number;
  ttfbMs: number | null;
  heartbeatCount: number;
  promptChars: number;
  contextBudgetChars: number | null;
  truncatedChars: number;
  promptPreview: string;
  responsePreview: string | null;
  errorMessage: string | null;
  cancelled: boolean;
}

export class DomDriftReportError extends Error {
  readonly healReport: HealSelectorsResult;

  constructor(message: string, healReport: HealSelectorsResult) {
    super(message);
    this.name = "DomDriftReportError";
    this.healReport = healReport;
  }
}

export interface FallbackHopTrace {
  providerId: string;
  modelId: string;
  outcome:
    | "served"
    | "skipped_breaker_open"
    | "skipped_challenge_paused"
    | "skipped_dom_drift"
    | "skipped_cooldown"
    | "skipped_capacity"
    | "skipped_tos_policy"
    | "skipped_no_keys"
    | "failed_429"
    | "failed_dom_drift"
    | "failed_error"
    | "needs_auth"
    | "challenge_paused"
    | "dom_drift";
  latencyMs: number;
  detail?: string;
}

export interface RoutedExecutionResult {
  jobId: string;
  resolvedProvider: string;
  resolvedModel: string;
  result: ProviderResult;
  latencyMs: number;
  fallbackHops: FallbackHopTrace[];
  classification: ClassificationResult;
  distributionPolicy: DistributionPolicy | null;
  domDriftHealReport?: HealSelectorsResult;
  budget: {
    promptChars: number;
    budgetChars: number | null;
    truncatedChars: number;
  };
}

export class SmartGatewayRouter {
  private readonly store: StoreRepository;
  readonly resilience: ResilienceManager;
  private driver: BrowserDriver;
  readonly discovery: ModelDiscoveryService;
  readonly loadDistributor: LoadDistributor;
  private readonly geminiService = new GeminiApiPoolService();
  private readonly zaiService = new ZAiApiPoolService();
  private readonly customApiService = new CustomApiService();
  readonly challengeLinks: ChallengeLinkManager;
  readonly telemetry: TelemetryCollector;
  readonly evolution: EvolutionProposalEngine;
  readonly selectorHealer: SelectorHealerService;
  private readonly jobHistory: TrackedJobRecord[] = [];
  private readonly stickySessions = new Map<string, number>();
  private readonly rrCursors = new Map<string, number>();

  constructor(store: StoreRepository, resilience: ResilienceManager, driver: BrowserDriver) {
    this.store = store;
    this.resilience = resilience;
    this.driver = driver;
    this.discovery = new ModelDiscoveryService(store, () => this.driver);
    this.loadDistributor = new LoadDistributor(store, resilience);
    this.challengeLinks = new ChallengeLinkManager(store);
    this.telemetry = new TelemetryCollector(store);
    this.evolution = new EvolutionProposalEngine(store, this.telemetry, resilience);
    this.selectorHealer = new SelectorHealerService(store, resilience);
  }

  setBrowserDriver(driver: BrowserDriver): void {
    this.driver = driver;
  }

  getBrowserDriver(): BrowserDriver {
    return this.driver;
  }

  getAllProviderViews() {
    const data = this.store.get();
    const views: Array<Record<string, unknown>> = [];
    const modelsFor = (pid: string) => data.discoveredModels.filter((m) => m.providerId === pid);

    // 1. Google Gemini Official Free-Tier API Pool
    const geminiRes: ProviderResilienceSnapshot = this.resilience.getSnapshot(
      "gemini_api",
      false,
      data.geminiPool.enabled,
    );
    const now = Date.now();
    const geminiDiscovered = modelsFor("gemini_api");
    views.push({
      id: "gemini_api",
      name: "Google Gemini Free API Pool",
      kind: "official_api_pool",
      tosClass: "safe",
      driverMode: "http_fetch",
      enabled: data.geminiPool.enabled,
      state:
        data.geminiPool.keys.length === 0 && geminiRes.state === "HEALTHY" ? "NEEDS_AUTH" : geminiRes.state,
      reasonCode: data.geminiPool.keys.length === 0 ? "no_api_keys_configured" : geminiRes.reasonCode,
      models: geminiDiscovered.length > 0 ? geminiDiscovered.map((m) => m.id) : [...GEMINI_FREE_MODELS],
      discoveredModels: geminiDiscovered,
      activeRequests: geminiRes.activeRequests,
      queueDepth: geminiRes.queueDepth,
      queueCapacity: 64,
      requestsToday: data.geminiPool.requestsToday,
      avgLatencyMs: data.geminiPool.avgLatencyMs,
      successRatePct: 99.6,
      resilience: geminiRes,
      apiKeys: data.geminiPool.keys.map((k) => ({
        id: k.id,
        projectLabel: k.projectLabel,
        maskedKey: k.maskedKey,
        status: k.cooldownUntilMs > now ? "COOLDOWN" : k.status,
        rpmUsed: currentUsage(k, now).rpmUsed,
        rpmLimit: k.rpmLimit,
        rpdUsed: currentUsage(k, now).rpdUsed,
        rpdLimit: k.rpdLimit,
        cooldownRemainingSeconds: k.cooldownUntilMs > now ? Math.ceil((k.cooldownUntilMs - now) / 1000) : 0,
        assignedModels: k.assignedModels,
        lastUsedAt: k.lastUsedAt,
      })),
    });

    // 1b. Z.ai Official Free API Pool
    const zaiRes: ProviderResilienceSnapshot = this.resilience.getSnapshot(
      "z_ai_api",
      false,
      data.zaiPool.enabled,
    );
    const zaiDiscovered = modelsFor("z_ai_api");
    views.push({
      id: "z_ai_api",
      name: "Z.ai Official Free API Pool",
      kind: "official_api_pool",
      tosClass: "safe",
      driverMode: "http_fetch",
      enabled: data.zaiPool.enabled,
      baseUrl: "https://api.z.ai/api/paas/v4",
      state: data.zaiPool.keys.length === 0 && zaiRes.state === "HEALTHY" ? "NEEDS_AUTH" : zaiRes.state,
      reasonCode: data.zaiPool.keys.length === 0 ? "no_api_keys_configured" : zaiRes.reasonCode,
      models: zaiDiscovered.length > 0 ? zaiDiscovered.map((m) => m.id) : [...ZAI_FREE_MODELS],
      discoveredModels: zaiDiscovered,
      activeRequests: zaiRes.activeRequests,
      queueDepth: zaiRes.queueDepth,
      queueCapacity: 64,
      requestsToday: data.zaiPool.requestsToday,
      avgLatencyMs: data.zaiPool.avgLatencyMs,
      successRatePct: 99.5,
      resilience: zaiRes,
      apiKeys: data.zaiPool.keys.map((k) => ({
        id: k.id,
        projectLabel: k.projectLabel,
        maskedKey: k.maskedKey,
        status: k.cooldownUntilMs > now ? "COOLDOWN" : k.status,
        rpmUsed: currentUsage(k, now).rpmUsed,
        rpmLimit: k.rpmLimit,
        rpdUsed: currentUsage(k, now).rpdUsed,
        rpdLimit: k.rpdLimit,
        cooldownRemainingSeconds: k.cooldownUntilMs > now ? Math.ceil((k.cooldownUntilMs - now) / 1000) : 0,
        assignedModels: k.assignedModels,
        lastUsedAt: k.lastUsedAt,
      })),
    });

    // 2. Custom OpenAI-Compatible APIs
    for (const custom of data.customApis) {
      const cRes = this.resilience.getSnapshot(custom.id, false, custom.enabled);
      const customDiscovered = modelsFor(custom.id);
      views.push({
        id: custom.id,
        name: custom.name,
        kind: "custom_openai_api",
        tosClass: "safe",
        driverMode: "http_fetch",
        baseUrl: custom.baseUrl,
        maskedKey: custom.maskedKey,
        enabled: custom.enabled,
        state: cRes.state,
        reasonCode: cRes.reasonCode,
        models: customDiscovered.length > 0 ? customDiscovered.map((m) => m.id) : custom.models,
        discoveredModels: customDiscovered,
        activeRequests: cRes.activeRequests,
        queueDepth: cRes.queueDepth,
        queueCapacity: 64,
        requestsToday: custom.requestsToday,
        avgLatencyMs: custom.avgLatencyMs,
        successRatePct: 99.2,
        resilience: cRes,
      });
    }

    // 3. Browser-Backed Web Providers (deepseek_web, qwen_web, ai_studio_web, z_ai_web)
    for (const id of WEB_PROVIDER_IDS) {
      const wp = data.webProviders[id];
      const wRes = this.resilience.getSnapshot(wp.id, true, wp.enabled);
      const webDiscovered = modelsFor(wp.id);
      views.push({
        id: wp.id,
        name: wp.name,
        kind: "browser_session",
        tosClass: "experimental/web",
        driverMode: this.driver.mode,
        enabled: wp.enabled,
        loginUrl: wp.loginUrl,
        state: wRes.state,
        reasonCode: wRes.reasonCode,
        challengeType: wRes.challengeType,
        models: webDiscovered.length > 0 ? webDiscovered.map((m) => m.id) : wp.models,
        discoveredModels: webDiscovered,
        profileDir: wp.profileDir,
        hasStorageState: Boolean(wp.encryptedStorageState),
        proxy: {
          enabled: wp.proxy.enabled,
          url: wp.proxy.url,
          username: wp.proxy.username,
          hasPassword: Boolean(wp.proxy.encryptedPassword),
        },
        antiBot: wp.antiBot,
        selectorProfile: wp.selectorProfile,
        ...(wp.id === "ai_studio_web"
          ? {
              playgroundConfig: wp.playgroundConfig,
              vpsWarning: getAiStudioVpsWarning(wp),
            }
          : {}),
        activeRequests: wRes.activeRequests,
        queueDepth: wRes.queueDepth,
        queueCapacity: 32,
        requestsToday: wp.requestsToday,
        avgLatencyMs: wp.avgLatencyMs,
        successRatePct: wp.successRatePct,
        resilience: wRes,
      });
    }

    return views;
  }

  get imageGenerationAvailable(): boolean {
    return this.driver.supportsImageGeneration === true;
  }

  /** A web image generator that the current driver cannot run. */
  private isUnavailableImageModel(providerId: string, modelId: string): boolean {
    if (this.imageGenerationAvailable || !WEB_PROVIDER_IDS.includes(providerId as WebProviderId)) return false;
    const record = this.store.get().discoveredModels.find((m) => m.providerId === providerId && m.id === modelId);
    const capabilities = record?.capabilities ?? inferCapabilitiesFromModelId(modelId);
    return capabilities.length === 1 && capabilities[0] === "image_gen";
  }

  getAvailableModels(): Array<{ id: string; providerId: string; tosClass: string }> {
    const data = this.store.get();
    const out: Array<{ id: string; providerId: string; tosClass: string }> = [];

    // Smart Task-Category Auto-Routes first
    for (const alias of AUTO_CATEGORY_MODELS) {
      if (alias === "auto/image_gen" && !this.imageGenerationAvailable) continue;
      out.push({ id: alias, providerId: "task_router", tosClass: "mixed" });
    }

    // Custom Combos
    for (const combo of data.combos) {
      if (combo.enabled) {
        out.push({
          id: combo.alias,
          providerId: "combo_router",
          tosClass: combo.allowExperimentalWeb ? "mixed" : "safe",
        });
      }
    }

    const isDiscoveredEnabled = (pid: string, mid: string) => {
      const rec = data.discoveredModels.find((m) => m.providerId === pid && m.id === mid);
      return rec ? rec.isEnabled : true;
    };

    if (data.geminiPool.enabled && data.geminiPool.keys.length > 0) {
      const geminiIds = new Set<string>([
        ...GEMINI_FREE_MODELS,
        ...data.discoveredModels.filter((m) => m.providerId === "gemini_api").map((m) => m.id),
      ]);
      for (const m of geminiIds) {
        if (isDiscoveredEnabled("gemini_api", m)) {
          out.push({ id: m, providerId: "gemini_api", tosClass: "safe" });
        }
      }
    }

    if (data.zaiPool.enabled && data.zaiPool.keys.length > 0) {
      const zaiIds = new Set<string>([
        ...ZAI_FREE_MODELS,
        ...data.discoveredModels.filter((m) => m.providerId === "z_ai_api").map((m) => m.id),
      ]);
      for (const m of zaiIds) {
        if (isDiscoveredEnabled("z_ai_api", m)) {
          out.push({ id: m, providerId: "z_ai_api", tosClass: "safe" });
        }
      }
    }

    for (const c of data.customApis) {
      if (!c.enabled) continue;
      for (const m of c.models) {
        if (isDiscoveredEnabled(c.id, m)) {
          out.push({ id: m, providerId: c.id, tosClass: "safe" });
        }
      }
    }

    for (const id of WEB_PROVIDER_IDS) {
      const wp = data.webProviders[id];
      const snap = this.resilience.getSnapshot(wp.id, true, wp.enabled);
      if (wp.enabled && snap.state !== "DISABLED") {
        for (const m of wp.models) {
          if (isDiscoveredEnabled(wp.id, m) && !this.isUnavailableImageModel(wp.id, m)) {
            out.push({ id: m, providerId: wp.id, tosClass: "experimental/web" });
          }
        }
      }
    }

    return out;
  }

  private orderStepsForCombo(combo: StoredCombo, conversationKey: string): StoredCombo["steps"] {
    const steps = [...combo.steps];
    if (steps.length <= 1) return steps;

    if (combo.strategy === "round_robin") {
      const cursor = this.rrCursors.get(combo.id) ?? 0;
      this.rrCursors.set(combo.id, cursor + 1);
      const idx = cursor % steps.length;
      return [...steps.slice(idx), ...steps.slice(0, idx)];
    }

    if (combo.strategy === "sticky_session") {
      const pinnedIdx = this.stickySessions.get(`${combo.id}:${conversationKey}`);
      if (pinnedIdx !== undefined && pinnedIdx >= 0 && pinnedIdx < steps.length) {
        return [steps[pinnedIdx], ...steps.filter((_, i) => i !== pinnedIdx)];
      }
    }

    if (combo.strategy === "quota_aware") {
      // Safe API pool / custom APIs first, web sessions later
      return steps.sort((a, b) => {
        if (a.tosClass === b.tosClass) return 0;
        return a.tosClass === "safe" ? -1 : 1;
      });
    }

    return steps;
  }

  private resolveDirectCandidates(
    requestedModel: string,
  ): Array<{ providerId: string; modelId: string; tosClass: "safe" | "experimental/web" }> {
    const data = this.store.get();
    const cleanModel = requestedModel.includes(":") ? requestedModel.split(":", 2)[1] : requestedModel;

    // Explicit prefix match (e.g. gemini_api/gemini-4-hydrogen)
    if (requestedModel.includes("/")) {
      const [prefix, rest] = requestedModel.split("/", 2);
      if (prefix === "gemini_api") {
        return [{ providerId: "gemini_api", modelId: rest, tosClass: "safe" }];
      }
      if (prefix === "z_ai_api") {
        return [{ providerId: "z_ai_api", modelId: rest, tosClass: "safe" }];
      }
      if (prefix === "deepseek" || prefix === "deepseek_web") {
        return [{ providerId: "deepseek_web", modelId: rest, tosClass: "experimental/web" }];
      }
      if (prefix === "qwen" || prefix === "qwen_web") {
        return [{ providerId: "qwen_web", modelId: rest, tosClass: "experimental/web" }];
      }
      if (prefix === "ai_studio_web") {
        return [{ providerId: "ai_studio_web", modelId: rest, tosClass: "experimental/web" }];
      }
      if (prefix === "z_ai_web") {
        return [{ providerId: "z_ai_web", modelId: rest, tosClass: "experimental/web" }];
      }
      const custom = data.customApis.find((c) => c.id === prefix);
      if (custom) {
        return [{ providerId: custom.id, modelId: rest, tosClass: "safe" }];
      }
    }

    if ((GEMINI_FREE_MODELS as readonly string[]).includes(cleanModel)) {
      return [{ providerId: "gemini_api", modelId: cleanModel, tosClass: "safe" }];
    }
    if ((ZAI_FREE_MODELS as readonly string[]).includes(cleanModel)) {
      return [{ providerId: "z_ai_api", modelId: cleanModel, tosClass: "safe" }];
    }

    for (const c of data.customApis) {
      if (c.enabled && c.models.includes(cleanModel)) {
        return [{ providerId: c.id, modelId: cleanModel, tosClass: "safe" }];
      }
    }

    for (const id of WEB_PROVIDER_IDS) {
      if (data.webProviders[id].models.includes(cleanModel)) {
        return [{ providerId: id, modelId: cleanModel, tosClass: "experimental/web" }];
      }
    }

    const discoveredMatch = data.discoveredModels.find((m) => m.id === cleanModel && m.isEnabled);
    if (discoveredMatch) {
      return [
        {
          providerId: discoveredMatch.providerId,
          modelId: discoveredMatch.id,
          tosClass: discoveredMatch.tosRisk,
        },
      ];
    }

    return [];
  }

  private hasHealthyFallbackRemaining(
    remaining: Array<{ providerId: string; modelId: string; tosClass: "safe" | "experimental/web" }>,
    combo: StoredCombo | undefined,
  ): boolean {
    const data = this.store.get();
    for (const cand of remaining) {
      if (combo && !combo.allowExperimentalWeb && cand.tosClass === "experimental/web") {
        continue;
      }
      if (cand.providerId === "gemini_api" && data.geminiPool.keys.length === 0) continue;
      if (cand.providerId === "z_ai_api" && data.zaiPool.keys.length === 0) continue;
      if (this.loadDistributor.isModelHealthy(cand.providerId, cand.modelId)) {
        return true;
      }
    }
    return false;
  }

  async executeChat(params: {
    jobId: string;
    idempotencyKey: string | null;
    client: ClientId;
    chat: ChatRequest;
    structuredOutput: StructuredOutputSpec | null;
    conversationId: string;
    tabConversationId?: string;
    taskHeader?: string | null;
    requestOriginUrl?: string;
    simulateChallenge?: boolean;
    requireLiveWeb?: boolean;
    simulateDomDrift?: boolean;
    onDomDrift?: (report: HealSelectorsResult) => void;
    onChallengeLink?: (info: {
      token: string;
      challengeUrl: string;
      providerId: string;
      providerName: string;
      ttlSeconds: number;
      holdTimeoutSeconds: number;
      attemptId: string;
      state: ManualVerificationState;
      challengeType: string;
    }) => void;
    onChallengeSettled?: () => void;
    onStreamDelta?: (delta: { content?: string; tool_calls?: unknown[] }) => void;
    onHeartbeat?: () => void;
  }): Promise<RoutedExecutionResult> {
    const data = this.store.get();
    const startedAtMs = Date.now();

    const classification = classifyTask({
      requestedModel: params.chat.model,
      messages: params.chat.messages,
      tools: params.chat.tools ?? undefined,
      client: params.client,
      endpoint: "chat",
      taskHeader: params.taskHeader,
    });

    const combo = classification.isAutoRoute
      ? undefined
      : data.combos.find((c) => c.enabled && (c.alias === params.chat.model || c.id === params.chat.model));

    if (classification.category === "image_gen" && !this.imageGenerationAvailable) {
      throw mediaNotSupported("image_generation_not_supported");
    }

    let distributionPolicy: DistributionPolicy | null = null;
    let candidates: Array<{
      providerId: string;
      modelId: string;
      tosClass: "safe" | "experimental/web";
    }> = [];

    if (classification.isAutoRoute) {
      const dist = this.loadDistributor.selectCandidatesForCategory(
        classification.category,
        params.conversationId,
      );
      distributionPolicy = dist.policy;
      candidates = dist.candidates.map((c) => ({
        providerId: c.providerId,
        modelId: c.modelId,
        tosClass: c.tosClass,
      }));
    } else if (combo) {
      candidates = this.orderStepsForCombo(combo, params.conversationId);
    } else {
      candidates = this.resolveDirectCandidates(params.chat.model);
    }

    const usable = candidates.filter((c) => !this.isUnavailableImageModel(c.providerId, c.modelId));
    if (usable.length === 0 && candidates.length > 0) {
      throw mediaNotSupported("image_generation_not_supported");
    }
    candidates = usable;

    if (candidates.length === 0) {
      throw new Error(
        classification.isAutoRoute
          ? `No healthy enabled models in category '${classification.category}'`
          : `Unknown model or disabled combo: ${params.chat.model}`,
      );
    }

    if (params.simulateDomDrift || params.simulateChallenge) {
      const allowedWeb = candidates.filter(
        (c) => c.tosClass === "experimental/web" && (!combo || combo.allowExperimentalWeb),
      );
      if (allowedWeb.length === 0) {
        throw new Error(
          "Simulation requires at least one enabled browser-backed web provider. Select a web provider model or hybrid route (e.g. auto/smart, auto/research, or ai_studio_web).",
        );
      }
      candidates = [...allowedWeb, ...candidates.filter((c) => c.tosClass !== "experimental/web")];
    }

    const budgeted = applyClientContextBudget(params.chat.messages, params.client, this.store);
    // A browser chat box usually rejects very long prompts, so web turns are
    // trimmed much earlier than an API client's own context window allows.
    const webBudget = this.store.get().settings.contextBudgets.web;
    const lastUser = [...budgeted.messages].reverse().find((m) => m.role === "user");
    const preview =
      typeof lastUser?.content === "string"
        ? lastUser.content.slice(0, 180)
        : JSON.stringify(lastUser?.content ?? "").slice(0, 180);

    const jobRec: TrackedJobRecord = {
      id: params.jobId,
      idempotencyKey: params.idempotencyKey,
      client: params.client,
      model: params.chat.model,
      resolvedModel: null,
      comboAlias: combo ? combo.alias : classification.isAutoRoute ? `auto/${classification.category}` : null,
      taskCategory: classification.category,
      classificationReason: classification.reason,
      distributionPolicy,
      providerId: candidates[0].providerId,
      status: params.chat.stream ? "streaming_heartbeat" : "running",
      createdAt: new Date(startedAtMs).toISOString(),
      startedAtMs,
      elapsedMs: 0,
      queueWaitMs: 0,
      ttfbMs: null,
      heartbeatCount: 0,
      promptChars: budgeted.promptChars,
      contextBudgetChars: budgeted.budgetChars,
      truncatedChars: budgeted.truncatedChars,
      promptPreview: preview,
      responsePreview: null,
      errorMessage: null,
      cancelled: false,
    };
    this.jobHistory.unshift(jobRec);
    if (this.jobHistory.length > 200) this.jobHistory.length = 200;

    const hops: FallbackHopTrace[] = [];
    let capacityError: ProviderCapacityError | null = null;
    let lastProviderError: unknown = null;

    for (let idx = 0; idx < candidates.length; idx++) {
      const step = candidates[idx];
      if (jobRec.cancelled) {
        jobRec.status = "cancelled";
        throw new Error("Job cancelled by operator");
      }

      if (combo && !combo.allowExperimentalWeb && step.tosClass === "experimental/web") {
        hops.push({
          providerId: step.providerId,
          modelId: step.modelId,
          outcome: "skipped_tos_policy",
          latencyMs: 1,
          detail: "Excluded because combo disables tos: experimental/web",
        });
        continue;
      }

      const hopStart = Date.now();
      jobRec.providerId = step.providerId;

      if (step.providerId === "gemini_api") {
        if (data.geminiPool.keys.length === 0) {
          hops.push({
            providerId: step.providerId,
            modelId: step.modelId,
            outcome: "skipped_no_keys",
            latencyMs: 1,
            detail: "No Gemini API keys configured in pool",
          });
          continue;
        }
        try {
          this.resilience.canAttempt("gemini_api", step.modelId, false, data.geminiPool.enabled);
          const result = await this.geminiService.infer(
            this.store,
            this.resilience,
            { ...params.chat, model: step.modelId, messages: budgeted.messages },
            params.structuredOutput,
            params.onStreamDelta
              ? (delta) => {
                  if (jobRec.ttfbMs === null) jobRec.ttfbMs = Date.now() - startedAtMs;
                  params.onStreamDelta?.(delta);
                }
              : undefined,
            { requireQuota: classification.isAutoRoute },
          );
          const latencyMs = Date.now() - hopStart;
          hops.push({ providerId: step.providerId, modelId: step.modelId, outcome: "served", latencyMs });
          return this.finishJob(
            jobRec,
            combo,
            step.providerId,
            step.modelId,
            result,
            hops,
            budgeted,
            startedAtMs,
            classification,
            distributionPolicy,
            params.conversationId,
          );
        } catch (err) {
          const latencyMs = Date.now() - hopStart;
          this.loadDistributor.recordModelExecution(step.providerId, step.modelId, latencyMs, false);
          const is429 =
            err instanceof Error && (err.message.includes("429") || err.message.includes("cooldown"));
          if (!(err instanceof BreakerOpenError)) lastProviderError = err;
          this.telemetry.record({
            outcome: is429 ? "rate_limit_429" : "error",
            clientName: params.client,
            providerId: step.providerId,
            modelId: step.modelId,
            category: classification.category,
            latencyMs,
            contextTrimmed: budgeted.truncatedChars > 0,
            tosRisk: step.tosClass,
            detail: err instanceof Error ? err.message : "Gemini error",
          });
          if (err instanceof BreakerOpenError) {
            hops.push({
              providerId: step.providerId,
              modelId: step.modelId,
              outcome: "skipped_breaker_open",
              latencyMs,
              detail: err.message,
            });
          } else {
            hops.push({
              providerId: step.providerId,
              modelId: step.modelId,
              outcome: is429 ? "failed_429" : "failed_error",
              latencyMs,
              detail: err instanceof Error ? err.message : "Gemini error",
            });
          }
          continue;
        }
      }

      if (step.providerId === "z_ai_api") {
        if (data.zaiPool.keys.length === 0) {
          hops.push({
            providerId: step.providerId,
            modelId: step.modelId,
            outcome: "skipped_no_keys",
            latencyMs: 1,
            detail: "No Z.ai API keys configured in pool",
          });
          continue;
        }
        try {
          this.resilience.canAttempt("z_ai_api", step.modelId, false, data.zaiPool.enabled);
          const result = await this.zaiService.infer(
            this.store,
            this.resilience,
            { ...params.chat, model: step.modelId, messages: budgeted.messages },
            params.structuredOutput,
            params.onStreamDelta
              ? (delta) => {
                  if (jobRec.ttfbMs === null) jobRec.ttfbMs = Date.now() - startedAtMs;
                  params.onStreamDelta?.(delta);
                }
              : undefined,
            { requireQuota: classification.isAutoRoute },
          );
          const latencyMs = Date.now() - hopStart;
          hops.push({ providerId: step.providerId, modelId: step.modelId, outcome: "served", latencyMs });
          return this.finishJob(
            jobRec,
            combo,
            step.providerId,
            step.modelId,
            result,
            hops,
            budgeted,
            startedAtMs,
            classification,
            distributionPolicy,
            params.conversationId,
          );
        } catch (err) {
          const latencyMs = Date.now() - hopStart;
          this.loadDistributor.recordModelExecution(step.providerId, step.modelId, latencyMs, false);
          const is429 =
            err instanceof Error && (err.message.includes("429") || err.message.includes("cooldown"));
          if (!(err instanceof BreakerOpenError)) lastProviderError = err;
          this.telemetry.record({
            outcome: is429 ? "rate_limit_429" : "error",
            clientName: params.client,
            providerId: step.providerId,
            modelId: step.modelId,
            category: classification.category,
            latencyMs,
            contextTrimmed: budgeted.truncatedChars > 0,
            tosRisk: step.tosClass,
            detail: err instanceof Error ? err.message : "Z.ai API error",
          });
          if (err instanceof BreakerOpenError) {
            hops.push({
              providerId: step.providerId,
              modelId: step.modelId,
              outcome: "skipped_breaker_open",
              latencyMs,
              detail: err.message,
            });
          } else {
            hops.push({
              providerId: step.providerId,
              modelId: step.modelId,
              outcome: is429 ? "failed_429" : "failed_error",
              latencyMs,
              detail: err instanceof Error ? err.message : "Z.ai API error",
            });
          }
          continue;
        }
      }

      const customApi = data.customApis.find((c) => c.id === step.providerId);
      if (customApi) {
        try {
          this.resilience.canAttempt(customApi.id, step.modelId, false, customApi.enabled);
          const result = await this.customApiService.infer(
            customApi,
            this.store,
            this.resilience,
            { ...params.chat, model: step.modelId, messages: budgeted.messages },
            params.onStreamDelta
              ? (delta) => {
                  if (jobRec.ttfbMs === null) jobRec.ttfbMs = Date.now() - startedAtMs;
                  params.onStreamDelta?.(delta);
                }
              : undefined,
          );
          const latencyMs = Date.now() - hopStart;
          hops.push({ providerId: step.providerId, modelId: step.modelId, outcome: "served", latencyMs });
          return this.finishJob(
            jobRec,
            combo,
            step.providerId,
            step.modelId,
            result,
            hops,
            budgeted,
            startedAtMs,
            classification,
            distributionPolicy,
            params.conversationId,
          );
        } catch (err) {
          const latencyMs = Date.now() - hopStart;
          this.loadDistributor.recordModelExecution(step.providerId, step.modelId, latencyMs, false);
          const is429 = err instanceof Error && err.message.includes("429");
          if (!(err instanceof BreakerOpenError)) lastProviderError = err;
          this.telemetry.record({
            outcome: is429 ? "rate_limit_429" : "error",
            clientName: params.client,
            providerId: step.providerId,
            modelId: step.modelId,
            category: classification.category,
            latencyMs,
            contextTrimmed: budgeted.truncatedChars > 0,
            tosRisk: step.tosClass,
            detail: err instanceof Error ? err.message : "Custom API failed",
          });
          hops.push({
            providerId: step.providerId,
            modelId: step.modelId,
            outcome: err instanceof BreakerOpenError ? "skipped_breaker_open" : "failed_error",
            latencyMs,
            detail: err instanceof Error ? err.message : "Custom API failed",
          });
          continue;
        }
      }

      // Browser-backed web provider
      const webCfg = data.webProviders[step.providerId as WebProviderId];
      if (!webCfg) continue;

      // Web consoles get a human prompt. The machine-readable tool protocol is
      // added only when the client actually declared usable tools; a plain chat
      // turn is then indistinguishable from a person typing.
      const callableTools =
        Array.isArray(params.chat.tools) && params.chat.tool_choice !== "none"
          ? stripNativeOnlyTools(params.chat.tools)
          : [];
      // Whole-block budgeting: drop whole history messages before the browser
      // turn instead of slicing the rendered prompt. Required blocks (system
      // directives, complete tool schemas, final request) are never truncated;
      // if they alone exceed the budget, reject before browser submission.
      const budgetedWeb = applyWebPromptBudget(params.chat.messages, {
        tools: callableTools,
        tool_choice: params.chat.tool_choice,
        budgetChars: webBudget,
        promptSuffix: data.settings.webToolBridgePromptSuffix,
        structuredOutput: params.structuredOutput,
      });
      const webMessages = budgetedWeb.messages;
      budgeted.promptChars = budgetedWeb.promptChars;
      budgeted.truncatedChars = budgetedWeb.truncatedChars;
      budgeted.budgetChars = budgetedWeb.budgetChars;
      const bridgedChat = injectWebToolBridge(
        { ...params.chat, model: step.modelId, messages: webMessages, tools: callableTools },
        data.settings.webToolBridgePromptSuffix,
      );
      // The budgeting pass returns the exact rendered prompt with truncation
      // disabled. Rebuilding via buildHumanPrompt here would reintroduce its
      // default 1,500-character history quote truncation.
      const webPromptText = budgetedWeb.promptText;

      // Runs at the moment of submission, once per prompt actually sent.
      // The cap is read fresh from the store, as PR #16 did for its setting,
      // so a heal/retry with a refreshed config counts against the current cap.
      const onDispatch = () => {
        if (jobRec.cancelled) throw new DispatchCancelledError();
        const freshCfg = this.store.get().webProviders[webCfg.id] ?? webCfg;
        this.resilience.dispatchWindow.reserve(webCfg.id, freshCfg.antiBot.maxRequestsPerMinute);
      };

      const runWebTurn = async (allowRepair = true, cfg = webCfg): Promise<ProviderResult> => {
        jobRec.status = "queued";
        const queueStart = Date.now();
        return buildWebProviderInferenceWrapper(
          cfg,
          this.store,
          this.resilience,
          async () => {
            jobRec.queueWaitMs = Date.now() - queueStart;
            jobRec.status = params.chat.stream ? "streaming_heartbeat" : "running";
            return this.driver.infer(
              cfg,
              step.modelId,
              bridgedChat.messages,
              params.structuredOutput,
              params.requireLiveWeb ?? false,
              Boolean(params.requireLiveWeb && cfg.encryptedStorageState),
              { promptText: webPromptText, conversationId: params.tabConversationId, onDispatch },
            );
          },
          callableTools as unknown as Array<{ function?: { name?: string } }>,
          allowRepair ? async (feedback) => this.driver.infer(
            cfg,
            step.modelId,
            bridgedChat.messages,
            params.structuredOutput,
            params.requireLiveWeb ?? false,
            Boolean(params.requireLiveWeb && cfg.encryptedStorageState),
            {
              conversationId: params.tabConversationId,
              promptText: feedback && params.structuredOutput
                ? `${webPromptText}\n\n${structuredOutputRepairPrompt(params.structuredOutput, feedback.originalContent, feedback.validationError)}`
                : `${webPromptText}\n\nYour previous response was empty or did not follow the required response protocol. Give a valid user-facing text response now. Do not call tools or repeat any action.`,
              onDispatch,
            },
          ) : undefined,
          params.chat.messages.slice(Math.max(0, params.chat.messages.map((message) => message.role).lastIndexOf("user"))).some((message) => message.role === "tool"),
          params.structuredOutput,
        );
      };

      let simulatedDriftTriggered = false;
      let latestHealReport: HealSelectorsResult | undefined;

      try {
        this.resilience.canAttempt(webCfg.id, step.modelId, true, webCfg.enabled);
        if (params.simulateChallenge) {
          this.resilience.freezeOnChallenge(
            webCfg.id,
            "cloudflare",
            `Simulated anti-bot challenge triggered mid-turn on ${webCfg.name}`,
          );
          throw new ChallengeFrozenError(
            webCfg.id,
            "cloudflare",
            `Simulated anti-bot challenge triggered on ${webCfg.name}`,
          );
        }
        if (params.simulateDomDrift) {
          simulatedDriftTriggered = true;
          const detail = `Simulated DOM_DRIFT on ${webCfg.name}: anchor 'promptInput' (${webCfg.selectorProfile.selectors.promptInput[0] ?? "textarea"}) did not match`;
          this.resilience.markDomDrift(webCfg.id, detail);
          throw new DomDriftError(
            webCfg.id,
            "promptInput",
            webCfg.selectorProfile.selectors.promptInput,
            detail,
          );
        }

        const result = await runWebTurn();
        if (
          bridgedChat.tools &&
          bridgedChat.tools.length > 0 &&
          result.content &&
          /<tool_call>/i.test(result.content) &&
          (!result.tool_calls || result.tool_calls.length === 0)
        ) {
          this.telemetry.record({
            outcome: "malformed_tool_call",
            clientName: params.client,
            providerId: webCfg.id,
            modelId: step.modelId,
            category: classification.category,
            latencyMs: Date.now() - hopStart,
            contextTrimmed: budgeted.truncatedChars > 0,
            tosRisk: "experimental/web",
            detail: "Detected unparsed <tool_call> block in web response",
          });
        }

        if (combo && combo.strategy === "sticky_session") {
          this.stickySessions.set(`${combo.id}:${params.conversationId}`, idx);
        }
        const latencyMs = Date.now() - hopStart;
        hops.push({ providerId: webCfg.id, modelId: step.modelId, outcome: "served", latencyMs });
        return this.finishJob(
          jobRec,
          combo,
          webCfg.id,
          step.modelId,
          result,
          hops,
          budgeted,
          startedAtMs,
          classification,
          distributionPolicy,
          params.conversationId,
          latestHealReport,
        );
      } catch (err) {
        const latencyMs = Date.now() - hopStart;
        if (err instanceof ProviderCapacityError) {
          capacityError = err;
          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "skipped_capacity",
            latencyMs,
            detail: err.message,
          });
          continue;
        }
        if (err instanceof HttpError) {
          if (err.statusCode === 429 || err instanceof DispatchCancelledError) {
            jobRec.status = err instanceof DispatchCancelledError ? "cancelled" : "failed";
            jobRec.elapsedMs = Date.now() - startedAtMs;
            jobRec.errorMessage = err.message;
            throw err;
          }
        }
        this.loadDistributor.recordModelExecution(webCfg.id, step.modelId, latencyMs, false);

        if (err instanceof HttpError) throw err;

        if (err instanceof DomDriftError) {
          this.telemetry.record({
            outcome: "dom_drift",
            clientName: params.client,
            providerId: webCfg.id,
            modelId: step.modelId,
            category: classification.category,
            latencyMs,
            contextTrimmed: budgeted.truncatedChars > 0,
            tosRisk: "experimental/web",
            detail: err.message,
          });
          latestHealReport = await this.runHealProviderSelectors(webCfg.id, err.message);
          params.onDomDrift?.(latestHealReport);

          if (latestHealReport.applied) {
            const refreshedCfg = this.store.get().webProviders[webCfg.id];
            const retryStart = Date.now();
            const healedResult = await buildWebProviderInferenceWrapper(
              refreshedCfg,
              this.store,
              this.resilience,
              async () =>
                this.driver.infer(refreshedCfg, step.modelId, bridgedChat.messages, params.structuredOutput, false, false, {
                  promptText: webPromptText,
                  conversationId: params.tabConversationId,
                  onDispatch,
                }),
              callableTools as unknown as Array<{ function?: { name?: string } }>,
              undefined,
              false,
              params.structuredOutput,
            );
            hops.push({
              providerId: webCfg.id,
              modelId: step.modelId,
              outcome: "served",
              latencyMs: Date.now() - retryStart,
              detail: `Auto-healed DOM_DRIFT (v${refreshedCfg.selectorProfile.version}) via ${latestHealReport.usedModel} & retried cleanly`,
            });
            return this.finishJob(
              jobRec,
              combo,
              webCfg.id,
              step.modelId,
              healedResult,
              hops,
              budgeted,
              startedAtMs,
              classification,
              distributionPolicy,
              params.conversationId,
              latestHealReport,
            );
          }

          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "failed_dom_drift",
            latencyMs,
            detail: `DOM_DRIFT paused ${webCfg.id}; Tier-1 selector_patch proposal ${latestHealReport.proposal.id} created`,
          });

          if (simulatedDriftTriggered) {
            jobRec.status = "failed";
            jobRec.elapsedMs = Date.now() - startedAtMs;
            jobRec.errorMessage = `DOM_DRIFT on ${webCfg.name}: selector_patch proposal queued for Creator approval in Evolution Center`;
            throw new DomDriftReportError(jobRec.errorMessage, latestHealReport);
          }
          continue;
        }

        const classified = classifyChallengeFailure(
          err,
          (this.driver as PlaywrightDriver).failedChallenge,
        );
        const isChallenge = err instanceof ChallengeFrozenError || Boolean(classified);

        if (isChallenge) {
          const cType = classified?.type ?? "cloudflare";
          this.telemetry.record({
            outcome: "challenge_triggered",
            clientName: params.client,
            providerId: webCfg.id,
            modelId: step.modelId,
            category: classification.category,
            latencyMs,
            contextTrimmed: budgeted.truncatedChars > 0,
            tosRisk: "experimental/web",
            detail: err instanceof Error ? err.message : "Anti-bot challenge",
          });

          const effectivePolicy =
            combo?.challengePolicy ??
            (classification.isAutoRoute ? data.settings.challengePolicy : "hold_and_link");
          const canSpillover =
            effectivePolicy === "spillover_first" &&
            !params.simulateChallenge &&
            this.hasHealthyFallbackRemaining(candidates.slice(idx + 1), combo);

          if (canSpillover) {
            hops.push({
              providerId: webCfg.id,
              modelId: step.modelId,
              outcome: "skipped_challenge_paused",
              latencyMs,
              detail: "Spillover policy active: routed around challenged web session",
            });
            continue;
          }

          // Hold & Link workflow
          const session = this.challengeLinks.createChallengeSession({
            providerId: webCfg.id,
            providerName: webCfg.name,
            jobId: params.jobId,
            challengeType: cType,
            driverMode: this.driver.mode,
            originBaseUrl: params.requestOriginUrl,
            ttlSeconds: Math.max(600, data.settings.challengeHoldTimeoutSeconds + 120),
            purpose: "chat_stream",
          });

          if (!params.onChallengeLink) {
            // Non-streaming or no hold handler -> immediate actionable HTTP error containing link
            hops.push({
              providerId: webCfg.id,
              modelId: step.modelId,
              outcome: "skipped_challenge_paused",
              latencyMs,
              detail: `Challenge link issued: ${session.challengeUrl}`,
            });
            jobRec.status = "failed";
            jobRec.elapsedMs = Date.now() - startedAtMs;
            jobRec.errorMessage = `[WMAdapter] Human verification needed on ${webCfg.name}. Open ${session.challengeUrl} to verify and retry.`;
            throw new ChallengeHoldExpiredError(
              webCfg.id,
              session.challengeUrl,
              data.settings.challengeFallbackStatus,
              jobRec.errorMessage,
            );
          }

          // Streaming hold: emit link immediately & await resolution
          jobRec.status = "awaiting_verification";
          params.onChallengeLink({
            token: session.token,
            challengeUrl: session.challengeUrl,
            providerId: webCfg.id,
            providerName: webCfg.name,
            ttlSeconds: session.ttlSeconds,
            holdTimeoutSeconds: data.settings.challengeHoldTimeoutSeconds,
            attemptId: session.jti,
            state: "waiting",
            challengeType: cType,
          });

          const holdOutcome = await this.challengeLinks.waitForResolution(
            session.jti,
            data.settings.challengeHoldTimeoutSeconds * 1000,
          ).finally(() => params.onChallengeSettled?.());

          if (holdOutcome === "resolved" && this.challengeLinks.claimManualVerificationResume(session.jti)) {
            this.resilience.resumeProvider(webCfg.id);
            let resumedResult: ProviderResult;
            try {
              resumedResult = await runWebTurn(true, this.store.get().webProviders[webCfg.id]);
            } catch (resumeErr) {
              // The single claimed resume failed: close out the job record
              // instead of leaving it in an active (awaiting/running) state.
              hops.push({
                providerId: webCfg.id,
                modelId: step.modelId,
                outcome: "failed_error",
                latencyMs: Date.now() - hopStart,
                detail: resumeErr instanceof Error ? resumeErr.message : "Resumed turn failed",
              });
              jobRec.status = "failed";
              jobRec.elapsedMs = Date.now() - startedAtMs;
              jobRec.errorMessage = resumeErr instanceof Error ? resumeErr.message : "Resumed turn failed";
              throw resumeErr;
            }
            const resumedLatency = Date.now() - hopStart;
            hops.push({
              providerId: webCfg.id,
              modelId: step.modelId,
              outcome: "served",
              latencyMs: resumedLatency,
              detail: "Auto-resumed after human challenge verification",
            });
            return this.finishJob(
              jobRec,
              combo,
              webCfg.id,
              step.modelId,
              resumedResult,
              hops,
              budgeted,
              startedAtMs,
              classification,
              distributionPolicy,
              params.conversationId,
            );
          }

          jobRec.status = "failed";
          jobRec.elapsedMs = Date.now() - startedAtMs;
          const expiredOutcome = holdOutcome === "resolved" ? "cancelled" : holdOutcome;
          jobRec.errorMessage = `[WMAdapter] Verification hold ${expiredOutcome} for ${webCfg.name}. Open ${session.challengeUrl}`;
          throw new ChallengeHoldExpiredError(
            webCfg.id,
            session.challengeUrl,
            data.settings.challengeFallbackStatus,
            jobRec.errorMessage,
            expiredOutcome,
          );
        } else if (err instanceof BreakerOpenError) {
          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "skipped_breaker_open",
            latencyMs,
            detail: err.message,
          });
        } else if (
          err instanceof Error &&
          err.message.startsWith("Provider login required") &&
          this.driver instanceof PlaywrightDriver
        ) {
          // The saved DeepSeek userToken expires or is revoked upstream. Pause
          // the provider in NEEDS_AUTH instead of retrying it every turn.
          this.resilience.freezeOnChallenge(
            webCfg.id,
            "login_wall",
            `${webCfg.name} needs a fresh session: the saved token is no longer accepted.`,
          );
          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "needs_auth",
            latencyMs,
            detail: err.message,
          });
        } else if (
          err instanceof Error &&
          (err as { challengeType?: string }).challengeType &&
          !(err instanceof DomDriftError)
        ) {
          const type =
            (err as { challengeType?: "cloudflare" | "captcha" | "login_wall" }).challengeType ?? "captcha";
          this.resilience.freezeOnChallenge(webCfg.id, type, err.message);
          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "challenge_paused",
            latencyMs,
            detail: err.message,
          });
        } else if (this.driver instanceof PlaywrightDriver && this.driver.lastDomDrift) {
          const drift = this.driver.lastDomDrift;
          this.resilience.markDomDrift(webCfg.id, drift.reason);
          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "dom_drift",
            latencyMs,
            detail: drift.reason,
          });
        } else {
          lastProviderError = err;
          this.telemetry.record({
            outcome: "error",
            clientName: params.client,
            providerId: webCfg.id,
            modelId: step.modelId,
            category: classification.category,
            latencyMs,
            contextTrimmed: budgeted.truncatedChars > 0,
            tosRisk: "experimental/web",
            detail: err instanceof Error ? err.message : "Browser provider error",
          });
          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "failed_error",
            latencyMs,
            detail: err instanceof Error ? err.message : "Browser provider error",
          });
        }
      }
    }

    const summary = hops.map((h) => `${h.providerId}:${h.outcome}`).join(", ");
    const contacted = hops.some((hop) =>
      [
        "failed_error",
        "failed_dom_drift",
        "failed_429",
        "needs_auth",
        "challenge_paused",
        "dom_drift",
      ].includes(hop.outcome),
    );
    jobRec.status = "failed";
    jobRec.elapsedMs = Date.now() - startedAtMs;
    jobRec.errorMessage = `No healthy provider available (${summary})`;
    this.store.update((draft) => {
      const hourLabel = new Date().toISOString().slice(11, 13) + ":00";
      let point = draft.hourlyTraffic.find((p) => p.hourLabel === hourLabel);
      if (!point) {
        point = {
          hourLabel,
          requests: 0,
          completed: 0,
          noResponse: 0,
          avgLatencyMs: 0,
          errors: 0,
        };
        draft.hourlyTraffic.push(point);
        if (draft.hourlyTraffic.length > 12) draft.hourlyTraffic.shift();
      }
      point.errors += 1;
      if (contacted) {
        point.requests += 1;
        point.noResponse += 1;
      }
    });
    // Nothing was contacted and a web cap was one of the reasons: say so.
    if (capacityError && !contacted) throw capacityError;
    // A contacted provider failed: surface its public error kind (429/504/502),
    // with internal detail suppressed by the mapper.
    if (contacted && lastProviderError !== null) throw providerFailureHttpError(lastProviderError);
    throw new Error(jobRec.errorMessage);
  }

  private finishJob(
    jobRec: TrackedJobRecord,
    combo: StoredCombo | undefined,
    providerId: string,
    modelId: string,
    result: ProviderResult,
    hops: FallbackHopTrace[],
    budget: { promptChars: number; budgetChars: number | null; truncatedChars: number },
    startedAtMs: number,
    classification: ClassificationResult,
    distributionPolicy: DistributionPolicy | null,
    conversationId: string,
    domDriftHealReport?: HealSelectorsResult,
  ): RoutedExecutionResult {
    const totalLatency = Date.now() - startedAtMs;
    jobRec.status = "completed";
    jobRec.elapsedMs = totalLatency;
    jobRec.resolvedModel = modelId;
    if (jobRec.ttfbMs === null) jobRec.ttfbMs = totalLatency;
    jobRec.responsePreview = result.content ?? (result.tool_calls ? JSON.stringify(result.tool_calls) : "");

    this.loadDistributor.recordModelExecution(
      providerId,
      modelId,
      totalLatency,
      true,
      conversationId,
      classification.category,
    );

    this.store.update((draft) => {
      if (combo) {
        const target = draft.combos.find((c) => c.id === combo.id);
        if (target) {
          target.requestsToday += 1;
          target.avgLatencyMs = Math.round(target.avgLatencyMs * 0.8 + totalLatency * 0.2);
        }
      }
      const hourLabel = new Date().toISOString().slice(11, 13) + ":00";
      const existingPt = draft.hourlyTraffic.find((p) => p.hourLabel === hourLabel);
      if (existingPt) {
        existingPt.requests += 1;
        existingPt.completed += 1;
        existingPt.avgLatencyMs = Math.round(existingPt.avgLatencyMs * 0.8 + totalLatency * 0.2);
      } else {
        draft.hourlyTraffic.push({
          hourLabel,
          requests: 1,
          completed: 1,
          noResponse: 0,
          avgLatencyMs: totalLatency,
          errors: 0,
        });
        if (draft.hourlyTraffic.length > 12) draft.hourlyTraffic.shift();
      }
    });

    this.telemetry.record({
      outcome: "success",
      clientName: jobRec.client,
      providerId,
      modelId,
      category: classification.category,
      latencyMs: totalLatency,
      contextTrimmed: budget.truncatedChars > 0,
      tosRisk: WEB_PROVIDER_IDS.includes(providerId as WebProviderId) ? "experimental/web" : "safe",
    });

    this.store.appendLog(
      "info",
      providerId,
      classification.isAutoRoute ? "auto_route_served" : "request_served",
      `${jobRec.client} [${classification.category}] -> ${providerId}/${modelId} (${totalLatency}ms)`,
      { taskCategory: classification.category, resolvedModel: modelId },
    );

    return {
      jobId: jobRec.id,
      resolvedProvider: providerId,
      resolvedModel: modelId,
      result,
      latencyMs: totalLatency,
      fallbackHops: hops,
      classification,
      distributionPolicy,
      domDriftHealReport,
      budget,
    };
  }

  private async invokeOfficialApiModel(modelId: string, prompt: string): Promise<string | null> {
    const data = this.store.get();
    if (data.geminiPool.keys.length > 0) {
      const targetModel = modelId.startsWith("gemini") ? modelId : "gemini-4-hydrogen";
      try {
        const res = await this.geminiService.infer(
          this.store,
          this.resilience,
          { model: targetModel, messages: [{ role: "user", content: prompt }], stream: false },
          null,
        );
        if (res.content) return res.content;
      } catch {
        // try Z.ai official API pool next
      }
    }
    if (data.zaiPool.keys.length > 0) {
      const targetModel = modelId.startsWith("glm-4") ? modelId : "glm-4.7-flash";
      try {
        const res = await this.zaiService.infer(
          this.store,
          this.resilience,
          { model: targetModel, messages: [{ role: "user", content: prompt }], stream: false },
          null,
        );
        if (res.content) return res.content;
      } catch {
        // fall through to null
      }
    }
    return null;
  }

  async runHealProviderSelectors(
    providerId: WebProviderId,
    reason?: string,
    manual = false,
  ): Promise<HealSelectorsResult> {
    const wp = this.store.get().webProviders[providerId];
    if (!wp) {
      throw new Error(`Unknown web provider: ${providerId}`);
    }
    if (!wp.enabled) {
      throw new HttpError(409, "Enable the provider before testing its live selectors.");
    }
    if (manual) {
      const { state } = this.resilience.getSnapshot(wp.id, true, wp.enabled);
      if (state === "CHALLENGE_PAUSED" || state === "NEEDS_AUTH") {
        throw new HttpError(409, "Restore the provider session before testing chat selectors.");
      }
    }
    const translateSelectorVerificationError = (error: unknown): never => {
      const outcome = (error as { selectorCaptureOutcome?: string; selectorVerificationOutcome?: string } | null)
        ?.selectorCaptureOutcome ??
        (error as { selectorVerificationOutcome?: string } | null)?.selectorVerificationOutcome;
      if (outcome === "login_wall") throw new HttpError(409, "Provider login is required before selector verification.");
      if (outcome === "challenge") throw new HttpError(409, "Provider challenge must be resolved before selector verification.");
      if (outcome === "timeout") throw new HttpError(504, "Provider chat controls did not become ready before selector verification timed out.");
      if (outcome === "navigation_failure") throw new HttpError(502, "Provider page navigation failed during selector verification.");
      throw error;
    };
    let snapshot: Awaited<ReturnType<BrowserDriver["extractInteractiveSnapshot"]>>;
    try {
      snapshot = await this.driver.extractInteractiveSnapshot(wp);
    } catch (error) {
      return translateSelectorVerificationError(error);
    }
    if (manual && snapshot.nodes.length === 0) {
      throw new HttpError(
        409,
        "No interactive elements were found. Check that the provider chat opens before testing selectors.",
      );
    }
    try {
      return await this.selectorHealer.healProviderSelectors({
        providerId,
        snapshot,
        reason,
        verifyLive: (selectors) => this.driver.verifySelectors(wp, selectors, snapshot),
        invokeModel: (modelId, prompt) => this.invokeOfficialApiModel(modelId, prompt),
      });
    } catch (error) {
      return translateSelectorVerificationError(error);
    }
  }

  async runEvolutionAnalysis() {
    return this.evolution.runReflectionAnalysis((modelId, prompt) =>
      this.invokeOfficialApiModel(modelId, prompt),
    );
  }

  recordHeartbeat(jobId: string): void {
    const job = this.jobHistory.find((j) => j.id === jobId);
    if (
      job &&
      (job.status === "running" ||
        job.status === "streaming_heartbeat" ||
        job.status === "awaiting_verification")
    ) {
      job.heartbeatCount += 1;
      job.elapsedMs = Date.now() - job.startedAtMs;
    }
  }

  listJobs() {
    const now = Date.now();
    const mapped = this.jobHistory.map((j) => ({
      ...j,
      elapsedMs:
        j.status === "queued" ||
        j.status === "running" ||
        j.status === "streaming_heartbeat" ||
        j.status === "awaiting_verification"
          ? now - j.startedAtMs
          : j.elapsedMs,
    }));
    const activeCount = mapped.filter(
      (j) =>
        j.status === "running" || j.status === "streaming_heartbeat" || j.status === "awaiting_verification",
    ).length;
    const queuedCount = mapped.filter((j) => j.status === "queued").length;
    return { jobs: mapped, activeCount, queuedCount };
  }

  cancelJob(jobId: string): TrackedJobRecord | null {
    const job = this.jobHistory.find((j) => j.id === jobId);
    if (!job) return null;
    job.cancelled = true;
    job.status = "cancelled";
    job.errorMessage = "Cancelled from Control Plane";
    this.challengeLinks.cancelByJobId(jobId);
    this.store.appendLog("warning", job.providerId, "job_cancelled", `Cancelled job ${jobId}`);
    return job;
  }
}
