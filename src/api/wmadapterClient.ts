/**
 * WMAdapter v2 Unified Control Plane API Client & TypeScript Contract
 */

export type ProviderKind = "official_api_pool" | "custom_openai_api" | "browser_session";
export type TosRiskClass = "safe" | "experimental/web";
export type BrowserDriverMode = "playwright" | "simulated";

export type ProviderReadinessState =
  "HEALTHY" | "COOLDOWN" | "CIRCUIT_OPEN" | "NEEDS_AUTH" | "CHALLENGE_PAUSED" | "DOM_DRIFT" | "DISABLED";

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
  maxRequestsPerMinute?: number;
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

export type ModelCapability = "coding" | "reasoning" | "research" | "fast" | "vision" | "image_gen";

export type TaskCategory = ModelCapability;

export type DistributionPolicy = "least-loaded" | "sticky-spillover" | "round-robin" | "api-first-then-web";

export type DiscoveryObservation = "live" | "live+default" | "cached" | "default";

export interface DiscoveredModel {
  id: string;
  displayName: string;
  providerId: string;
  capabilities: ModelCapability[];
  tosRisk: TosRiskClass;
  isEnabled: boolean;
  source: "discovered" | "builtin";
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
  modelKeys: string[];
  excludedKeys: string[];
  manualOverride: boolean;
  preferGroundedSearch?: boolean;
  /** False when no driver can serve this category. */
  available?: boolean;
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

export type SelectorSlotKey =
  | "promptInput"
  | "sendButton"
  | "modelPickerTrigger"
  | "modelOptionList"
  | "stopButton"
  | "responseContainer"
  | "challengeIndicator";

export interface SelectorProfile {
  version: number;
  updatedAt: string;
  lastVerifiedAt: string | null;
  source: "default" | "healed" | "manual";
  driftCount?: number;
  lastDriftReason?: string | null;
  lastSnapshotPreview?: string | null;
  selectors: Record<SelectorSlotKey, string[]>;
}

export interface AiStudioPlaygroundConfig {
  enableGoogleSearchGrounding: boolean;
  enableUrlContext: boolean;
  enableCodeExecution: boolean;
  thinkingLevel: "low" | "medium" | "high";
}

export interface InteractiveDomNode {
  tag: string;
  role: string | null;
  type: string | null;
  ariaLabel: string | null;
  placeholder: string | null;
  id: string | null;
  dataTestId: string | null;
  text: string | null;
  x: number;
  y: number;
  visible: boolean;
  enabled: boolean;
}

export interface CompactDomSnapshot {
  providerId: string;
  capturedAt: string;
  url: string;
  byteLength: number;
  truncated: boolean;
  nodes: InteractiveDomNode[];
  responseRegions: {
    status: "observed" | "not_observed";
    candidates: Array<{
      tag: string;
      role: string | null;
      id: string | null;
      dataTestId: string | null;
      dataRole: string | null;
      dataMessageRole: string | null;
      dataMessageAuthorRole: string | null;
      dataTurnRole: string | null;
      className: string | null;
      visible: boolean;
      hasContent: boolean;
      evidenceSelector: string;
    }>;
  };
}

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

export interface HealSelectorsResult {
  providerId: string;
  mode: "require_approval" | "auto_apply_verified";
  applied: boolean;
  allVerified: boolean;
  usedModel: string;
  snapshot: CompactDomSnapshot;
  verifications: SelectorVerificationSummary[];
  proposedSelectors: Record<SelectorSlotKey, string[]>;
  proposal: EvolutionProposalRecord;
  snapshotId?: string;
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
  selectorProfile?: SelectorProfile;
  playgroundConfig?: AiStudioPlaygroundConfig;
  vpsWarning?: string | null;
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
  completed: number;
  noResponse: number;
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
    domDriftAlerts?: number;
    avgLatencyMs: number;
    activeQueueDepth: number;
    activeRequests: number;
    requestsSent: number;
    requestsCompleted: number;
    requestsNoResponse: number;
    successRatePct: number;
    windowHours: number;
  };
  providers: AdminProvider[];
  hourlyTraffic: HourlyTrafficPoint[];
}

export interface ApiProxyConfig {
  enabled: boolean;
  url: string;
  username: string;
  /** True when a password is stored (the value itself is never returned). */
  hasPassword?: boolean;
}

export interface ApiProxyResponse {
  ok: boolean;
  providerId: string;
  proxy: ApiProxyConfig;
}

export interface ApiKeyValidationResult {
  ok: boolean;
  providerId: string;
  keyId?: string;
  maskedKey?: string;
  status: number | null;
  latencyMs: number;
  reason?: string;
  message: string;
  proxy: string;
  modelCount?: number;
  sampleModels?: string[];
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
  | "update_api_key"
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
    proxy?: { enabled: boolean; url: string; username: string; password?: string };
    status?: "ACTIVE" | "DISABLED";
  };
}

export interface ProviderActionResponse {
  ok: boolean;
  message: string;
  doctorChecks?: Array<{ check: string; status: "pass" | "warn" | "fail"; detail: string }>;
  pending?: boolean;
  verification?: {
    state: ManualVerificationState;
    attemptId: string;
    challengeUrl: string;
    challengeType: string;
    providerId: string;
    providerName: string;
    expiresAtMs: number;
    expiresInSeconds: number;
  };
}

export type ComboStrategy = "priority_fallback" | "round_robin" | "quota_aware" | "sticky_session";

export interface ComboStep {
  id: string;
  providerId: string;
  providerName: string;
  modelId: string;
  tosClass: TosRiskClass;
}

export type ChallengeRoutingPolicy = "spillover_first" | "hold_and_link";

export interface RoutingCombo {
  id: string;
  alias: string;
  description: string;
  strategy: ComboStrategy;
  allowExperimentalWeb: boolean;
  challengePolicy?: ChallengeRoutingPolicy;
  enabled: boolean;
  steps: ComboStep[];
  requestsToday: number;
  avgLatencyMs: number;
}

export type JobStatus =
  | "queued"
  | "running"
  | "streaming_heartbeat"
  | "awaiting_verification"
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
  "info" | "warning" | "antibot_challenge" | "dom_drift" | "rate_limit_429" | "breaker_tripped";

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
  publicBaseUrl: string;
  challengeHoldTimeoutSeconds: number;
  challengePolicy: ChallengeRoutingPolicy;
  challengeEmitContentNote: boolean;
  challengeFallbackStatus: 503 | 429;
  challengePinEnabled: boolean;
  webToolBridgePromptSuffix: string;
  evolutionScheduleEnabled: boolean;
  evolutionIntervalMinutes: number;
  evolutionModel: string;
  selectorHealMode: "require_approval" | "auto_apply_verified";
  selectorHealModel: string;
  contextBudgets: {
    opencode: number;
    dsh: number;
    hermes: number;
    pi: number;
    omp: number;
  };
}

export type ManualVerificationState = "waiting" | "resolved" | "expired" | "cancelled";

export interface PublicChallengeInfo {
  providerId: string;
  providerName: string;
  challengeType: string;
  driverMode: BrowserDriverMode;
  expiresInSeconds: number;
  pinRequired: boolean;
  status: "pending" | "resolved" | "expired" | "cancelled";
  state: ManualVerificationState;
  attemptId: string;
  purpose?: "cookie_validation" | "chat_stream" | "provider_test_chat";
}

export interface ActiveChallengeHold {
  jti: string;
  providerId: string;
  providerName: string;
  jobId: string;
  challengeType: string;
  challengeUrl: string;
  expiresInSeconds: number;
}

export interface ChallengeLinkStreamNotice {
  providerId: string;
  providerName: string;
  challengeUrl: string;
  expiresInSeconds: number;
  notice?: string;
  attemptId?: string;
  state?: ManualVerificationState;
  challengeType?: string;
}

export interface ManualVerificationStatus {
  attemptId: string;
  state: ManualVerificationState;
  providerId: string;
  providerName: string;
  challengeType: string;
  challengeUrl: string;
  expiresAtMs: number;
  expiresInSeconds: number;
  purpose: "chat_stream" | "provider_test_chat" | "cookie_validation";
  result?: string;
  error?: string;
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

export interface EvolutionConstitution {
  weights: {
    antiBotSafety: number;
    toolCallAccuracy: number;
    latencySpeed: number;
    tosCompliance: number;
  };
  targets: {
    maxChallengeRatePct: number;
    minToolSuccessPct: number;
    targetMedianLatencyMs: number;
    minSafeApiSharePct: number;
  };
}

export interface FitnessSnapshot {
  hasData: boolean;
  overallScore: number;
  subScores: {
    antiBotSafety: number;
    toolCallAccuracy: number;
    latencySpeed: number;
    tosCompliance: number;
  };
  metrics: {
    totalEvents: number;
    successRatePct: number;
    challengeRatePct: number;
    rateLimit429Count: number;
    malformedToolCount: number;
    toolSuccessPct: number;
    medianLatencyMs: number;
    safeApiSharePct: number;
    contextTrimmedCount: number;
  };
  countsByOutcome: Record<TelemetryOutcome, number>;
  byProvider: Array<{
    providerId: string;
    total: number;
    challenges: number;
    rateLimits: number;
    malformedTools: number;
    avgLatencyMs: number;
  }>;
}

export type EvolutionProposalTier = "config_tuning" | "prompt_tuning" | "selector_patch" | "code_patch";

export interface EvolutionProposalRecord {
  id: string;
  createdAt: string;
  tier: EvolutionProposalTier;
  title: string;
  summary: string;
  evidence: string[];
  beforeState: Record<string, unknown>;
  afterState: Record<string, unknown>;
  predictedImpact: string;
  riskLevel: "low" | "medium" | "high";
  status: "pending" | "applied" | "rejected";
  unifiedDiff?: string;
  selectorVerification?: SelectorVerificationSummary[];
  generatedByModel?: string;
  resolvedAt?: string;
}

export interface EvolutionSnapshotSummary {
  id: string;
  createdAt: string;
  proposalId: string;
  proposalTitle: string;
}

export interface EvolutionStateResponse {
  constitution: EvolutionConstitution;
  fitness: FitnessSnapshot;
  telemetrySummary: FitnessSnapshot["metrics"];
  recentEvents: TelemetryEventRecord[];
  proposals: EvolutionProposalRecord[];
  snapshots: EvolutionSnapshotSummary[];
  activeChallengeHolds: ActiveChallengeHold[];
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
  domDriftPaused?: boolean;
  domDriftHealReport?: HealSelectorsResult | null;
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
      let challengeUrl: string | undefined;
      try {
        const err = (await res.json()) as { error?: { message?: string }; message?: string; challengeUrl?: string };
        msg = err.error?.message || err.message || msg;
        challengeUrl = err.challengeUrl;
      } catch {
        if (msg === res.statusText) {
          const txt = await res.text().catch(() => "");
          if (txt) msg = txt;
        }
      }
      const failure = new Error(msg) as Error & { challengeUrl?: string };
      failure.challengeUrl = challengeUrl;
      throw failure;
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
    zaiApiKeys?: Array<{ projectLabel: string; apiKey: string }>;
    enableDeepSeekWeb?: boolean;
    enableQwenWeb?: boolean;
    enableAiStudioWeb?: boolean;
    enableZaiWeb?: boolean;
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

  performProviderAction(providerId: string, req: ProviderActionRequest): Promise<ProviderActionResponse> {
    return this.requestJson<ProviderActionResponse>(
      `/admin/providers/${encodeURIComponent(providerId)}/action`,
      { method: "POST", body: JSON.stringify(req) },
    );
  }

  updateProviderProxy(
    providerId: string,
    proxy: { enabled: boolean; url: string; username: string; password?: string },
  ): Promise<{ ok: boolean }> {
    return this.requestJson<{ ok: boolean }>(`/admin/providers/${encodeURIComponent(providerId)}/proxy`, {
      method: "PUT",
      body: JSON.stringify(proxy),
    });
  }

  getStorageState(providerId: string): Promise<{ storageStateJson: string }> {
    return this.requestJson<{ storageStateJson: string }>(
      `/admin/providers/${encodeURIComponent(providerId)}/storage-state`,
    );
  }

  testProviderChat(providerId: string): Promise<{
    reply?: string;
    pending?: boolean;
    expiresInSeconds?: number;
    state?: ManualVerificationState;
    attemptId?: string;
    challengeUrl?: string;
    challengeType?: string;
    verificationNote?: string;
  }> {
    return this.requestJson<{
      reply?: string;
      pending?: boolean;
      expiresInSeconds?: number;
      state?: ManualVerificationState;
      attemptId?: string;
      challengeUrl?: string;
      challengeType?: string;
      verificationNote?: string;
    }>(`/admin/providers/${encodeURIComponent(providerId)}/test-chat`, { method: "POST" });
  }

  /** One live test, pinned to this provider. The server alone resumes a held turn. */
  async runProviderChatTest(providerId: string, onVerification: (url: string | null) => void): Promise<string> {
    const test = await this.testProviderChat(providerId);
    const noReply = "No live reply received. Check Login and Proxy, then retry Test chat.";
    if (!test.pending) {
      if (!test.reply?.trim()) throw new Error(noReply);
      return test.reply.trim();
    }
    const { attemptId, challengeUrl } = test;
    if (!attemptId || !challengeUrl) throw new Error("Missing verification link. Reopen Login and retry.");
    onVerification(challengeUrl);
    const deadline = Date.now() + (test.expiresInSeconds ?? 600) * 1000;
    let resumed = false;
    while (Date.now() < deadline) {
      const status = await this.getManualVerificationStatus(attemptId);
      if (status.providerId !== providerId || status.attemptId !== attemptId || status.purpose !== "provider_test_chat") {
        throw new Error("The verification result does not belong to this chat test.");
      }
      if (status.state === "expired" || status.state === "cancelled") {
        throw new Error(`Human verification ${status.state}. Start the test again.`);
      }
      if (status.state === "resolved") {
        // The link is consumed before the resumed browser request finishes.
        if (!resumed) onVerification(null);
        resumed = true;
        if (status.error !== undefined) throw new Error(noReply);
        if (status.result !== undefined) {
          if (!status.result.trim()) throw new Error(noReply);
          return status.result.trim();
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    throw new Error("Verification timed out. Start the chat test again.");
  }

  getManualVerificationStatus(attemptId: string): Promise<ManualVerificationStatus> {
    return this.requestJson<ManualVerificationStatus>(
      `/admin/manual-verification/${encodeURIComponent(attemptId)}`,
    );
  }

  cancelManualVerification(attemptId: string): Promise<{ ok: boolean; cancelled: boolean }> {
    return this.requestJson(`/admin/manual-verification/${encodeURIComponent(attemptId)}`, {
      method: "DELETE",
    });
  }

  importStorageState(
    providerId: string,
    state:
      | { storageStateJson: string }
      | { cookieHeader: string; checkOnly?: boolean }
      | { sessionToken: string; checkOnly?: boolean },
  ): Promise<{ ok: boolean; verificationNote?: string; pending?: boolean; attemptId?: string; challengeUrl?: string }> {
    return this.requestJson<{ ok: boolean; verificationNote?: string; pending?: boolean; attemptId?: string; challengeUrl?: string }>(
      `/admin/providers/${encodeURIComponent(providerId)}/storage-state`,
      { method: "POST", body: JSON.stringify(state) },
    );
  }

  getCookieValidationStatus(attemptId: string): Promise<{ status: string; challengeUrl?: string; result?: string }> {
    return this.requestJson(`/admin/cookie-validation/${encodeURIComponent(attemptId)}`);
  }

  cancelCookieValidation(attemptId: string): Promise<{ ok: boolean; cancelled: boolean }> {
    return this.requestJson(`/admin/cookie-validation/${encodeURIComponent(attemptId)}`, { method: "DELETE" });
  }

  addCustomApi(payload: {
    name: string;
    baseUrl: string;
    apiKey: string;
    models: string[];
    proxy?: { enabled: boolean; url: string; username: string; password?: string };
  }): Promise<{ ok: boolean; id: string }> {
    return this.requestJson<{ ok: boolean; id: string }>("/admin/custom-apis", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  getApiProxy(providerId: string): Promise<ApiProxyResponse> {
    return this.requestJson<ApiProxyResponse>(`/admin/api-proxy/${encodeURIComponent(providerId)}`);
  }

  updateApiProxy(
    providerId: string,
    payload: { enabled: boolean; url: string; username: string; password?: string },
  ): Promise<ApiProxyResponse> {
    return this.requestJson<ApiProxyResponse>(`/admin/api-proxy/${encodeURIComponent(providerId)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
  }

  validateApiKey(payload: {
    providerId: string;
    keyId?: string;
    apiKey?: string;
    customApiId?: string;
    baseUrl?: string;
    proxy?: { enabled: boolean; url: string; username: string; password?: string };
  }): Promise<ApiKeyValidationResult> {
    return this.requestJson<ApiKeyValidationResult>("/admin/api-keys/validate", {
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

  getSettings(): Promise<{
    settings: WMAdapterSettings;
    challengePinConfigured?: boolean;
    gatewayApiKey: string;
  }> {
    return this.requestJson<{
      settings: WMAdapterSettings;
      challengePinConfigured?: boolean;
      gatewayApiKey: string;
    }>("/admin/settings");
  }

  saveSettings(
    settings: WMAdapterSettings,
    opts?: { newChallengePin?: string; clearChallengePin?: boolean },
  ): Promise<{ settings: WMAdapterSettings; challengePinConfigured?: boolean }> {
    return this.requestJson<{ settings: WMAdapterSettings; challengePinConfigured?: boolean }>(
      "/admin/settings",
      {
        method: "PUT",
        body: JSON.stringify({
          settings,
          newChallengePin: opts?.newChallengePin,
          clearChallengePin: opts?.clearChallengePin,
        }),
      },
    );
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

  discoverModels(providerId: string): Promise<{
    ok: boolean;
    providerId: string;
    discovered: DiscoveredModel[];
    newlyAddedCount: number;
    observation: DiscoveryObservation;
  }> {
    return this.requestJson(`/admin/providers/${encodeURIComponent(providerId)}/discover`, {
      method: "POST",
    });
  }

  toggleModelEnabled(providerId: string, modelId: string): Promise<{ ok: boolean; model: DiscoveredModel }> {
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

  getProviderSelectors(providerId: string): Promise<{
    ok: boolean;
    providerId: string;
    state: ProviderReadinessState;
    reasonCode: string;
    selectorProfile: SelectorProfile;
    selectorHealMode: "require_approval" | "auto_apply_verified";
  }> {
    return this.requestJson(`/admin/providers/${encodeURIComponent(providerId)}/selectors`);
  }

  updateProviderSelectors(
    providerId: string,
    payload: {
      selectors?: Partial<Record<SelectorSlotKey, string[]>>;
      resetDefaults?: boolean;
      verify?: boolean;
    },
  ): Promise<{
    ok: boolean;
    selectorProfile: SelectorProfile;
    verifications: SelectorVerificationSummary[];
  }> {
    return this.requestJson(`/admin/providers/${encodeURIComponent(providerId)}/selectors`, {
      method: "PUT",
      body: JSON.stringify(payload),
    });
  }

  healProviderSelectors(providerId: string, reason?: string): Promise<{ ok: boolean } & HealSelectorsResult> {
    return this.requestJson(`/admin/providers/${encodeURIComponent(providerId)}/selectors/heal`, {
      method: "POST",
      body: JSON.stringify({ reason }),
    });
  }

  updateAiStudioConfig(
    config: Partial<AiStudioPlaygroundConfig>,
  ): Promise<{ ok: boolean; playgroundConfig: AiStudioPlaygroundConfig }> {
    return this.requestJson(`/admin/providers/ai_studio_web/ai-studio-config`, {
      method: "PUT",
      body: JSON.stringify(config),
    });
  }

  updateCategory(
    category: TaskCategory,
    payload: {
      policy?: DistributionPolicy;
      modelKeys?: string[];
      preferGroundedSearch?: boolean;
    },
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
    simulateChallenge?: boolean;
    simulateDomDrift?: boolean;
  }): Promise<PlaygroundChatResponse> {
    return this.requestJson<PlaygroundChatResponse>("/admin/playground/chat", {
      method: "POST",
      body: JSON.stringify(req),
    });
  }

  async streamPlaygroundChat(
    req: {
      model: string;
      prompt: string;
      enableTestTool: boolean;
      taskHeader?: string;
      conversationId?: string;
      simulateChallenge?: boolean;
      simulateDomDrift?: boolean;
      qwenTest?: boolean;
      providerTestId?: string;
    },
    handlers: {
      onChallengeLink?: (info: ChallengeLinkStreamNotice) => void;
      onDomDrift?: (report: HealSelectorsResult) => void;
      onResult?: (res: PlaygroundChatResponse) => void;
      onError?: (err: {
        message: string;
        challengeUrl?: string;
        challengeState?: ManualVerificationState;
        domDriftHealReport?: HealSelectorsResult;
      }) => void;
    },
  ): Promise<void> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-Requested-With": "WMAdapter-UI",
    };
    if (this.adminToken) {
      headers.Authorization = `Bearer ${this.adminToken}`;
    }
    const res = await fetch("/admin/playground/chat/stream", {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify(req),
    });
    if (res.status === 401) {
      this.adminToken = null;
      this.onUnauthorized?.();
      throw new Error("Admin session expired");
    }
    if (!res.ok || !res.body) {
      const txt = await res.text().catch(() => res.statusText);
      throw new Error(txt || "Playground stream failed");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const dispatchBlock = (block: string) => {
      const lines = block.split("\n");
      let eventName = "message";
      const dataLines: string[] = [];
      for (const raw of lines) {
        const line = raw.replace(/\r$/, "");
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      const dataText = dataLines.join("\n");
      if (eventName === "done" || dataText === "[DONE]") return;
      try {
        const parsed = JSON.parse(dataText) as Record<string, unknown>;
        if (eventName === "challenge_link") {
          handlers.onChallengeLink?.(parsed as unknown as ChallengeLinkStreamNotice);
        } else if (eventName === "dom_drift") {
          handlers.onDomDrift?.(parsed as unknown as HealSelectorsResult);
        } else if (eventName === "result") {
          handlers.onResult?.(parsed as unknown as PlaygroundChatResponse);
        } else if (eventName === "error") {
          handlers.onError?.({
            message: String(parsed.message ?? "Playground stream failed"),
            challengeUrl: typeof parsed.challengeUrl === "string" ? parsed.challengeUrl : undefined,
            challengeState:
              parsed.challengeState === "expired" || parsed.challengeState === "cancelled"
                ? parsed.challengeState
                : undefined,
            domDriftHealReport:
              parsed.domDriftHealReport && typeof parsed.domDriftHealReport === "object"
                ? (parsed.domDriftHealReport as HealSelectorsResult)
                : undefined,
          });
        }
      } catch {
        // Ignore malformed partial frame
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep = buffer.indexOf("\n\n");
      while (sep !== -1) {
        const block = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        dispatchBlock(block);
        sep = buffer.indexOf("\n\n");
      }
    }
    if (buffer.trim()) {
      dispatchBlock(buffer);
    }
  }

  getChallengeInfo(token: string): Promise<{ ok: boolean; challenge: PublicChallengeInfo }> {
    return this.requestJson<{ ok: boolean; challenge: PublicChallengeInfo }>(
      `/api/challenge/${encodeURIComponent(token)}`,
    );
  }

  verifyChallengeToken(
    token: string,
    pin?: string,
  ): Promise<{ ok: boolean; providerId: string; jobId: string; message: string }> {
    return this.requestJson<{ ok: boolean; providerId: string; jobId: string; message: string }>(
      `/api/challenge/${encodeURIComponent(token)}/verify`,
      {
        method: "POST",
        body: JSON.stringify({ pin: pin?.trim() || undefined, confirmSolved: true }),
      },
    );
  }

  getChallengeWsUrl(token: string): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}/ws/challenge-auth/${encodeURIComponent(token)}`;
  }

  getEvolutionState(): Promise<EvolutionStateResponse> {
    return this.requestJson<EvolutionStateResponse>("/admin/evolution");
  }

  updateConstitution(
    constitution: EvolutionConstitution,
  ): Promise<{ ok: boolean; constitution: EvolutionConstitution }> {
    return this.requestJson<{ ok: boolean; constitution: EvolutionConstitution }>(
      "/admin/evolution/constitution",
      {
        method: "PUT",
        body: JSON.stringify({ constitution }),
      },
    );
  }

  runEvolutionAnalysis(): Promise<{
    ok: boolean;
    fitness: FitnessSnapshot;
    newProposals: EvolutionProposalRecord[];
    usedModel: string;
  }> {
    return this.requestJson("/admin/evolution/analyze", { method: "POST" });
  }

  approveProposal(
    id: string,
  ): Promise<{ ok: boolean; proposal: EvolutionProposalRecord; snapshot: EvolutionSnapshotSummary }> {
    return this.requestJson(`/admin/evolution/proposals/${encodeURIComponent(id)}/approve`, {
      method: "POST",
    });
  }

  rejectProposal(id: string): Promise<{ ok: boolean; proposal: EvolutionProposalRecord }> {
    return this.requestJson(`/admin/evolution/proposals/${encodeURIComponent(id)}/reject`, {
      method: "POST",
    });
  }

  rollbackSnapshot(snapshotId: string): Promise<{ ok: boolean; snapshotId: string; proposalTitle: string }> {
    return this.requestJson(`/admin/evolution/rollback/${encodeURIComponent(snapshotId)}`, {
      method: "POST",
    });
  }

  getBrowserAuthWsUrl(providerId: string): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const base = `${proto}//${window.location.host}/ws/browser-auth/${encodeURIComponent(providerId)}`;
    return this.adminToken ? `${base}?token=${encodeURIComponent(this.adminToken)}` : base;
  }
}

export const wmadapterClient = new WMAdapterClient();
