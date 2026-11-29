import crypto from "node:crypto";
import type { ChatRequest, ProviderResult, StructuredOutputSpec } from "../contract";
import type { BrowserDriver } from "./browserDriver";
import { ModelDiscoveryService } from "./discovery/modelDiscovery";
import {
  applyClientContextBudget,
  buildWebProviderInferenceWrapper,
  type ClientId,
  CustomApiService,
  GEMINI_FREE_MODELS,
  GeminiApiPoolService,
  injectWebToolBridge,
} from "./providersV2";
import {
  BreakerOpenError,
  ChallengeFrozenError,
  type ProviderResilienceSnapshot,
  ResilienceManager,
} from "./resilience";
import { LoadDistributor } from "./routing/loadDistributor";
import {
  AUTO_CATEGORY_MODELS,
  type ClassificationResult,
  classifyTask,
} from "./routing/taskClassifier";
import type {
  DistributionPolicy,
  StoreRepository,
  StoredCombo,
  TaskCategory,
} from "./store";

export type JobStatusV2 =
  | "queued"
  | "running"
  | "streaming_heartbeat"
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

export interface FallbackHopTrace {
  providerId: string;
  modelId: string;
  outcome:
    | "served"
    | "skipped_breaker_open"
    | "skipped_challenge_paused"
    | "skipped_cooldown"
    | "skipped_tos_policy"
    | "skipped_no_keys"
    | "failed_429"
    | "failed_error";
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
  private readonly customApiService = new CustomApiService();
  private readonly jobHistory: TrackedJobRecord[] = [];
  private readonly stickySessions = new Map<string, number>();
  private readonly rrCursors = new Map<string, number>();

  constructor(store: StoreRepository, resilience: ResilienceManager, driver: BrowserDriver) {
    this.store = store;
    this.resilience = resilience;
    this.driver = driver;
    this.discovery = new ModelDiscoveryService(store, () => this.driver);
    this.loadDistributor = new LoadDistributor(store, resilience);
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
    const modelsFor = (pid: string) =>
      data.discoveredModels.filter((m) => m.providerId === pid);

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
      state:
        data.geminiPool.keys.length === 0 && geminiRes.state === "HEALTHY"
          ? "NEEDS_AUTH"
          : geminiRes.state,
      reasonCode:
        data.geminiPool.keys.length === 0 ? "no_api_keys_configured" : geminiRes.reasonCode,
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
        rpmUsed: k.rpmUsed,
        rpmLimit: k.rpmLimit,
        rpdUsed: k.rpdUsed,
        rpdLimit: k.rpdLimit,
        cooldownRemainingSeconds:
          k.cooldownUntilMs > now ? Math.ceil((k.cooldownUntilMs - now) / 1000) : 0,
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

    // 3. Browser-Backed Web Providers (deepseek_web, qwen_web, ai_studio_web)
    for (const id of ["deepseek_web", "qwen_web", "ai_studio_web"] as const) {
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

  getAvailableModels(): Array<{ id: string; providerId: string; tosClass: string }> {
    const data = this.store.get();
    const out: Array<{ id: string; providerId: string; tosClass: string }> = [];

    // Smart Task-Category Auto-Routes first
    for (const alias of AUTO_CATEGORY_MODELS) {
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

    for (const c of data.customApis) {
      if (!c.enabled) continue;
      for (const m of c.models) {
        if (isDiscoveredEnabled(c.id, m)) {
          out.push({ id: m, providerId: c.id, tosClass: "safe" });
        }
      }
    }

    for (const id of ["deepseek_web", "qwen_web", "ai_studio_web"] as const) {
      const wp = data.webProviders[id];
      const snap = this.resilience.getSnapshot(wp.id, true, wp.enabled);
      if (wp.enabled && snap.state !== "DISABLED") {
        for (const m of wp.models) {
          if (isDiscoveredEnabled(wp.id, m)) {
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
    const cleanModel = requestedModel.includes(":")
      ? requestedModel.split(":", 2)[1]
      : requestedModel;

    // Explicit prefix match (e.g. gemini_api/gemini-4-hydrogen)
    if (requestedModel.includes("/")) {
      const [prefix, rest] = requestedModel.split("/", 2);
      if (prefix === "gemini_api") {
        return [{ providerId: "gemini_api", modelId: rest, tosClass: "safe" }];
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
      const custom = data.customApis.find((c) => c.id === prefix);
      if (custom) {
        return [{ providerId: custom.id, modelId: rest, tosClass: "safe" }];
      }
    }

    if ((GEMINI_FREE_MODELS as readonly string[]).includes(cleanModel)) {
      return [{ providerId: "gemini_api", modelId: cleanModel, tosClass: "safe" }];
    }

    for (const c of data.customApis) {
      if (c.enabled && c.models.includes(cleanModel)) {
        return [{ providerId: c.id, modelId: cleanModel, tosClass: "safe" }];
      }
    }

    for (const id of ["deepseek_web", "qwen_web", "ai_studio_web"] as const) {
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

  async executeChat(params: {
    jobId: string;
    idempotencyKey: string | null;
    client: ClientId;
    chat: ChatRequest;
    structuredOutput: StructuredOutputSpec | null;
    conversationId: string;
    taskHeader?: string | null;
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
      : data.combos.find(
          (c) => c.enabled && (c.alias === params.chat.model || c.id === params.chat.model),
        );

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

    if (candidates.length === 0) {
      throw new Error(
        classification.isAutoRoute
          ? `No healthy enabled models in category '${classification.category}'`
          : `Unknown model or disabled combo: ${params.chat.model}`,
      );
    }

    const budgeted = applyClientContextBudget(params.chat.messages, params.client, this.store);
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
          if (err instanceof BreakerOpenError) {
            hops.push({
              providerId: step.providerId,
              modelId: step.modelId,
              outcome: "skipped_breaker_open",
              latencyMs,
              detail: err.message,
            });
          } else {
            const is429 = err instanceof Error && (err.message.includes("429") || err.message.includes("cooldown"));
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
      const webCfg = data.webProviders[step.providerId as "deepseek_web" | "qwen_web" | "ai_studio_web"];
      if (!webCfg) continue;

      try {
        this.resilience.canAttempt(webCfg.id, step.modelId, true, webCfg.enabled);
        jobRec.status = "queued";
        const bridgedChat = injectWebToolBridge({
          ...params.chat,
          model: step.modelId,
          messages: budgeted.messages,
        });
        const queueStart = Date.now();
        const result = await buildWebProviderInferenceWrapper(webCfg, this.store, this.resilience, async () => {
          jobRec.queueWaitMs = Date.now() - queueStart;
          jobRec.status = params.chat.stream ? "streaming_heartbeat" : "running";
          return this.driver.infer(webCfg, step.modelId, bridgedChat.messages, params.structuredOutput);
        });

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
        );
      } catch (err) {
        const latencyMs = Date.now() - hopStart;
        this.loadDistributor.recordModelExecution(webCfg.id, step.modelId, latencyMs, false);
        if (err instanceof ChallengeFrozenError) {
          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "skipped_challenge_paused",
            latencyMs,
            detail: err.message,
          });
        } else if (err instanceof BreakerOpenError) {
          hops.push({
            providerId: webCfg.id,
            modelId: step.modelId,
            outcome: "skipped_breaker_open",
            latencyMs,
            detail: err.message,
          });
        } else {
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
    jobRec.status = "failed";
    jobRec.elapsedMs = Date.now() - startedAtMs;
    jobRec.errorMessage = `No healthy provider available (${summary})`;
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
  ): RoutedExecutionResult {
    const totalLatency = Date.now() - startedAtMs;
    jobRec.status = "completed";
    jobRec.elapsedMs = totalLatency;
    jobRec.resolvedModel = modelId;
    if (jobRec.ttfbMs === null) jobRec.ttfbMs = totalLatency;
    jobRec.responsePreview =
      result.content ?? (result.tool_calls ? JSON.stringify(result.tool_calls) : "");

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
        existingPt.avgLatencyMs = Math.round(existingPt.avgLatencyMs * 0.8 + totalLatency * 0.2);
      } else {
        draft.hourlyTraffic.push({ hourLabel, requests: 1, avgLatencyMs: totalLatency, errors: 0 });
        if (draft.hourlyTraffic.length > 12) draft.hourlyTraffic.shift();
      }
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
      budget,
    };
  }

  recordHeartbeat(jobId: string): void {
    const job = this.jobHistory.find((j) => j.id === jobId);
    if (job && (job.status === "running" || job.status === "streaming_heartbeat")) {
      job.heartbeatCount += 1;
      job.elapsedMs = Date.now() - job.startedAtMs;
    }
  }

  listJobs() {
    const now = Date.now();
    const mapped = this.jobHistory.map((j) => ({
      ...j,
      elapsedMs:
        j.status === "queued" || j.status === "running" || j.status === "streaming_heartbeat"
          ? now - j.startedAtMs
          : j.elapsedMs,
    }));
    const activeCount = mapped.filter(
      (j) => j.status === "running" || j.status === "streaming_heartbeat",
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
    this.store.appendLog("warning", job.providerId, "job_cancelled", `Cancelled job ${jobId}`);
    return job;
  }
}

