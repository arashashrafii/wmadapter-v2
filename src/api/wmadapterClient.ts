/**
 * WMAdapter v2 Unified Control Plane API Client & TypeScript Contract
 */

export type ProviderKind = "official_api_pool" | "custom_openai_api" | "browser_session";
export type TosRiskClass = "safe" | "experimental/web";
export type BrowserDriverMode = "playwright" | "simulated";

export type ProviderReadinessState =
  | "HEALTHY"
  | "COOLDOWN"
  | "CIRCUIT_OPEN"
  | "NEEDS_AUTH"
  | "CHALLENGE_PAUSED"
  | "DISABLED";

export type CircuitBreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface ModelLockout {
  modelId: string;
  remainingSeconds: number;
  reason: string;
}

export interface GeminiApiKeyEntry {
  id: string;
  projectLabel: string;
  maskedKey: string;
  status: "ACTIVE" | "COOLDOWN" | "DISABLED";
  rpmUsed: number;
  rpmLimit: number;
  rpdUsed: number;
  rpdLimit: number;
  cooldownRemainingSeconds: number;
  assignedModels: string[];
  lastUsedAt: string;
}

export interface AntiBotPolicy {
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

export interface ProxySummary {
  enabled: boolean;
  url: string;
  username: string;
  hasPassword: boolean;
}

export interface ProviderResilience {
  state: ProviderReadinessState;
  reasonCode: string;
  challengeType: "cloudflare" | "captcha" | "login_wall" | "abuse_banner" | null;
  cooldownRemainingSeconds: number;
  cooldownReason: string | null;
  circuitBreaker: {
    state: CircuitBreakerState;
    failureCount: number;
    failureThreshold: number;
    lastTrippedAt: string | null;
    resetAfterSeconds: number;
  };
  modelLockouts: ModelLockout[];
  currentTurnStreak: number;
  queueDepth: number;
  activeRequests: number;
}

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

export interface DiscoveredModel {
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
  modelKeys: string[];
  excludedKeys: string[];
  manualOverride: boolean;
}

export interface DistributionStatsResponse {
  windowStartedAt: string;
  totalRequestsLastHour: number;
  totalRequestsToday: number;
  byProvider: Array<{
    providerId: string;
    name: string;
    requestsLastHour: number;
    requestsToday: number;
    sharePct: number;
    avgLatencyMs: number;
    enabledModels: number;
  }>;
  byCategory: Array<{
    category: TaskCategory;
    label: string;
    policy: DistributionPolicy;
    requestsLastHour: number;
    requestsToday: number;
    healthyModels: number;
    totalModels: number;
  }>;
  models: DiscoveredModel[];
}

export interface ClassificationResult {
  category: TaskCategory;
  confidence: number;
  reason: string;
  isAutoRoute: boolean;
}

export interface AdminProvider {
  id: string;
  name: string;
  kind: ProviderKind;
  tosClass: TosRiskClass;
  driverMode: string;
  state: ProviderReadinessState;
  reasonCode: string;
  enabled?: boolean;
  baseUrl?: string;
  maskedKey?: string;
  loginUrl?: string;
  profileDir?: string;
  hasStorageState?: boolean;
  proxy?: ProxySummary;
  challengeType?: "cloudflare" | "captcha" | "login_wall" | "abuse_banner" | null;
  models: string[];
  discoveredModels?: DiscoveredModel[];
  activeRequests: number;
  queueDepth: number;
  queueCapacity: number;
  requestsToday: number;
  avgLatencyMs: number;
  successRatePct: number;
  resilience: ProviderResilience;
  antiBot?: AntiBotPolicy;
  apiKeys?: GeminiApiKeyEntry[];
}

export interface HourlyTrafficPoint {
  hourLabel: string;
  requests: number;
  avgLatencyMs: number;
  errors: number;
}

export interface AuthStatusResponse {
  onboardingRequired: boolean;
  authenticated: boolean;
  driverMode: BrowserDriverMode;
  envPasswordOverride: boolean;
}

export interface AdminOverviewResponse {
  gatewayHealth: "ok" | "degraded";
  gatewayReady: boolean;
  driverMode: BrowserDriverMode;
  uptimeSeconds: number;
  allWebProvidersPaused: boolean;
  gatewayApiKeyMasked: string;
  kpis: {
    activeHealthyProviders: number;
    totalProviders: number;
    requestsToday: number;
    antiBotAlerts: number;
    avgLatencyMs: number;
    activeQueueDepth: number;
    activeRequests: number;
  };
  providers: AdminProvider[];
  hourlyTraffic: HourlyTrafficPoint[];
}

export interface AdminProvidersResponse {
  providers: AdminProvider[];
  allWebProvidersPaused: boolean;
  driverMode: BrowserDriverMode;
}

export type ProviderActionType =
  | "run_doctor"
  | "solve_challenge"
  | "simulate_challenge"
  | "pause"
  | "resume"
  | "reset_breaker"
  | "toggle_enabled"
  | "add_api_key"
  | "remove_api_key"
  | "toggle_api_key"
  | "rotate_key"
  | "update_antibot";

export interface ProviderActionRequest {
  action: ProviderActionType;
  payload?: {
    keyId?: string;
    projectLabel?: string;
    apiKey?: string;
    rpmLimit?: number;
    rpdLimit?: number;
    assignedModels?: string[];
    antiBot?: AntiBotPolicy;
  };
}

export interface ProviderActionResponse {
  ok: boolean;
  message: string;
  doctorChecks?: Array<{ check: string; status: "pass" | "warn" | "fail"; detail: string }>;
}

export type ComboStrategy =
  | "priority_fallback"
  | "round_robin"
  | "quota_aware"
  | "sticky_session";

export interface ComboStep {
  id: string;
  providerId: string;
  providerName: string;
  modelId: string;
  tosClass: TosRiskClass;
}

export interface RoutingCombo {
  id: string;
  alias: string;
  description: string;
  strategy: ComboStrategy;
  allowExperimentalWeb: boolean;
  enabled: boolean;
  steps: ComboStep[];
  requestsToday: number;
  avgLatencyMs: number;
}

export type JobStatus =
  | "queued"
  | "running"
  | "streaming_heartbeat"
  | "completed"
  | "failed"
  | "cancelled";

export interface InferenceJobRecord {
  id: string;
  idempotencyKey: string | null;
  client: string;
  model: string;
  resolvedModel?: string | null;
  comboAlias: string | null;
  taskCategory?: TaskCategory;
  classificationReason?: string;
  distributionPolicy?: DistributionPolicy | null;
  providerId: string;
  status: JobStatus;
  createdAt: string;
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
}

export interface AdminJobsResponse {
  jobs: InferenceJobRecord[];
  activeCount: number;
  queuedCount: number;
}

export type LogCategory =
  | "info"
  | "warning"
  | "antibot_challenge"
  | "rate_limit_429"
  | "breaker_tripped";

export interface GatewayLogEntry {
  id: string;
  timestamp: string;
  category: LogCategory;
  providerId: string;
  eventCode: string;
  message: string;
  taskCategory?: TaskCategory;
  resolvedModel?: string;
}

export interface WMAdapterSettings {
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

export interface PlaygroundChatResponse {
  id: string;
  model: string;
  resolvedProvider: string;
  resolvedModel: string;
  latencyMs: number;
  classification?: ClassificationResult;
  distributionPolicy?: DistributionPolicy | null;
  fallbackHops: Array<{
    providerId: string;
    modelId: string;
    outcome: string;
    latencyMs: number;
    detail?: string;
  }>;
  content: string;
  toolCalls: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }> | null;
  rawMetadata: Record<string, unknown>;
}

export class WMAdapterClient {
  private adminToken: string | null = null;
  private onUnauthorized: (() => void) | null = null;

  setUnauthorizedHandler(cb: () => void): void {
    this.onUnauthorized = cb;
  }

  setAdminToken(token: string | null): void {
    this.adminToken = token;
  }

  getAdminToken(): string | null {
    return this.adminToken;
  }

  private async requestJson<T>(path: string, init?: RequestInit): Promise<T> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Requested-With": "WMAdapter-UI",
      ...(init?.headers as Record<string, string> | undefined),
    };
    if (this.adminToken) {
      headers.Authorization = `Bearer ${this.adminToken}`;
    }

    const res = await fetch(path, {
      ...init,
      credentials: "include",
      headers,
    });

    if (res.status === 401 && path.startsWith("/admin")) {
      this.adminToken = null;
      this.onUnauthorized?.();
    }

    if (!res.ok) {
      let msg = res.statusText;
      try {
        const err = (await res.json()) as { error?: { message?: string }; message?: string };
        msg = err.error?.message || err.message || msg;
      } catch {
        const txt = await res.text().catch(() => "");
        if (txt) msg = txt;
      }
      throw new Error(msg);
    }

    return (await res.json()) as T;
  }

  getAuthStatus(): Promise<AuthStatusResponse> {
    return this.requestJson<AuthStatusResponse>("/api/auth/status");
  }

  async completeOnboarding(payload: {
    adminPassword: string;
    gatewayApiKey?: string;
    geminiApiKeys?: Array<{ projectLabel: string; apiKey: string }>;
    enableDeepSeekWeb: boolean;
    enableQwenWeb: boolean;
    enableAiStudioWeb: boolean;
  }): Promise<{ ok: boolean; token: string; gatewayApiKey: string }> {
    const res = await this.requestJson<{ ok: boolean; token: string; gatewayApiKey: string }>(
      "/api/onboarding/complete",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    );
    this.adminToken = res.token;
    return res;
  }

  async login(password: string): Promise<{ ok: boolean; token: string }> {
    const res = await this.requestJson<{ ok: boolean; token: string }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ password }),
    });
    this.adminToken = res.token;
    return res;
  }

  async logout(): Promise<void> {
    await this.requestJson<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
    this.adminToken = null;
  }

  getOverview(): Promise<AdminOverviewResponse> {
    return this.requestJson<AdminOverviewResponse>("/admin/overview");
  }

  getProviders(): Promise<AdminProvidersResponse> {
    return this.requestJson<AdminProvidersResponse>("/admin/providers");
  }

  performProviderAction(
    providerId: string,
    req: ProviderActionRequest,
  ): Promise<ProviderActionResponse> {
    return this.requestJson<ProviderActionResponse>(
      `/admin/providers/${encodeURIComponent(providerId)}/action`,
      { method: "POST", body: JSON.stringify(req) },
    );
  }

  updateProviderProxy(
    providerId: string,
    proxy: { enabled: boolean; url: string; username: string; password?: string },
  ): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(
      `/admin/providers/${encodeURIComponent(providerId)}/proxy`,
      { method: "PUT", body: JSON.stringify(proxy) },
    );
  }

  getStorageState(providerId: string): Promise<{ storageStateJson: string }> {
    return this.requestJson<{ storageStateJson: string }>(
      `/admin/providers/${encodeURIComponent(providerId)}/storage-state`,
    );
  }

  importStorageState(providerId: string, storageStateJson: string): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(
      `/admin/providers/${encodeURIComponent(providerId)}/storage-state`,
      { method: "POST", body: JSON.stringify({ storageStateJson }) },
    );
  }

  addCustomApi(payload: {
    name: string;
    baseUrl: string;
    apiKey: string;
    models: string[];
  }): Promise<{ ok: boolean; id: string }> {
    return this.requestJson<{ ok: boolean; id: string }>("/admin/custom-apis", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  deleteCustomApi(id: string): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(`/admin/custom-apis/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  emergencyToggleWebProviders(paused: boolean): Promise<{ paused: boolean; message: string }> {
    return this.requestJson<{ paused: boolean; message: string }>("/admin/emergency-pause", {
      method: "POST",
      body: JSON.stringify({ paused }),
    });
  }

  getCombos(): Promise<{ combos: RoutingCombo[] }> {
    return this.requestJson<{ combos: RoutingCombo[] }>("/admin/combos");
  }

  saveCombos(combos: RoutingCombo[]): Promise<{ combos: RoutingCombo[] }> {
    return this.requestJson<{ combos: RoutingCombo[] }>("/admin/combos", {
      method: "PUT",
      body: JSON.stringify({ combos }),
    });
  }

  getJobs(): Promise<AdminJobsResponse> {
    return this.requestJson<AdminJobsResponse>("/admin/jobs");
  }

  cancelJob(jobId: string): Promise<{ ok: boolean; job: InferenceJobRecord }> {
    return this.requestJson<{ ok: boolean; job: InferenceJobRecord }>(
      `/admin/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST" },
    );
  }

  getLogs(category: LogCategory | "all" = "all"): Promise<{ logs: GatewayLogEntry[] }> {
    const q = category === "all" ? "" : `?category=${encodeURIComponent(category)}`;
    return this.requestJson<{ logs: GatewayLogEntry[] }>(`/admin/logs${q}`);
  }

  clearLogs(): Promise<void> {
    return this.requestJson<{ ok: boolean }>("/admin/logs", { method: "DELETE" }).then(() => {});
  }

  getSettings(): Promise<{ settings: WMAdapterSettings; gatewayApiKey: string }> {
    return this.requestJson<{ settings: WMAdapterSettings; gatewayApiKey: string }>("/admin/settings");
  }

  saveSettings(settings: WMAdapterSettings): Promise<{ settings: WMAdapterSettings }> {
    return this.requestJson<{ settings: WMAdapterSettings }>("/admin/settings", {
      method: "PUT",
      body: JSON.stringify({ settings }),
    });
  }

  rotateSecurity(payload: {
    rotateGatewayKey?: boolean;
    customGatewayKey?: string;
    newAdminPassword?: string;
  }): Promise<{ ok: boolean; gatewayApiKey: string }> {
    return this.requestJson<{ ok: boolean; gatewayApiKey: string }>("/admin/security/rotate", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  exportBackup(): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>("/admin/backup");
  }

  restoreBackup(payload: Record<string, unknown>): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>("/admin/restore", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  discoverModels(
    providerId: string,
  ): Promise<{ ok: boolean; providerId: string; discovered: DiscoveredModel[]; newlyAddedCount: number }> {
    return this.requestJson(`/admin/providers/${encodeURIComponent(providerId)}/discover`, {
      method: "POST",
    });
  }

  toggleModelEnabled(
    providerId: string,
    modelId: string,
  ): Promise<{ ok: boolean; model: DiscoveredModel }> {
    return this.requestJson(
      `/admin/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelId)}/toggle`,
      { method: "POST" },
    );
  }

  getCategories(): Promise<{
    categories: TaskCategoryBucket[];
    distribution: DistributionStatsResponse;
  }> {
    return this.requestJson("/admin/categories");
  }

  updateCategory(
    category: TaskCategory,
    payload: { policy?: DistributionPolicy; modelKeys?: string[] },
  ): Promise<{ ok: boolean; category: TaskCategoryBucket }> {
    return this.requestJson(`/admin/categories/${encodeURIComponent(category)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
  }

  getDistributionStats(): Promise<DistributionStatsResponse> {
    return this.requestJson<DistributionStatsResponse>("/admin/distribution-stats");
  }

  sendPlaygroundChat(req: {
    model: string;
    prompt: string;
    enableTestTool: boolean;
    taskHeader?: string;
    conversationId?: string;
  }): Promise<PlaygroundChatResponse> {
    return this.requestJson<PlaygroundChatResponse>("/admin/playground/chat", {
      method: "POST",
      body: JSON.stringify(req),
    });
  }

  getBrowserAuthWsUrl(providerId: string): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const base = `${proto}//${window.location.host}/ws/browser-auth/${encodeURIComponent(providerId)}`;
    return this.adminToken ? `${base}?token=${encodeURIComponent(this.adminToken)}` : base;
  }
}

export const wmadapterClient = new WMAdapterClient();
