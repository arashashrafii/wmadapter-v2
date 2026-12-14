import { RollingDispatchWindow } from "./resilience/dispatchWindow";
import type { StoreRepository, StoredAntiBotConfig } from "./store";

export type CircuitBreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";
export type ProviderReadinessState =
  | "HEALTHY"
  | "COOLDOWN"
  | "CIRCUIT_OPEN"
  | "NEEDS_AUTH"
  | "CHALLENGE_PAUSED"
  | "DOM_DRIFT"
  | "DISABLED";

export interface ModelLockout {
  modelId: string;
  lockedUntilMs: number;
  reason: string;
}

export interface ProviderResilienceSnapshot {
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
  modelLockouts: Array<{
    modelId: string;
    remainingSeconds: number;
    reason: string;
  }>;
  currentTurnStreak: number;
  queueDepth: number;
  activeRequests: number;
}

export class ChallengeFrozenError extends Error {
  readonly providerId: string;
  readonly challengeType: string;

  constructor(providerId: string, challengeType: string, message: string) {
    super(message);
    this.name = "ChallengeFrozenError";
    this.providerId = providerId;
    this.challengeType = challengeType;
  }
}

export class BreakerOpenError extends Error {
  readonly providerId: string;
  readonly resetAfterSeconds: number;

  constructor(providerId: string, resetAfterSeconds: number) {
    super(`Circuit breaker OPEN for ${providerId}; retry after ${resetAfterSeconds}s`);
    this.name = "BreakerOpenError";
    this.providerId = providerId;
    this.resetAfterSeconds = resetAfterSeconds;
  }
}

export class DomDriftError extends Error {
  readonly providerId: string;
  readonly failedSlot: string;
  readonly attemptedSelectors: string[];

  constructor(
    providerId: string,
    failedSlot: string,
    attemptedSelectors: string[],
    message: string,
  ) {
    super(message);
    this.name = "DomDriftError";
    this.providerId = providerId;
    this.failedSlot = failedSlot;
    this.attemptedSelectors = attemptedSelectors;
  }
}

interface InternalProviderState {
  circuitState: CircuitBreakerState;
  failureCount: number;
  lastTrippedAtMs: number | null;
  breakerUntilMs: number;
  halfOpenProbeInFlight: boolean;

  cooldownUntilMs: number;
  cooldownReason: string | null;
  rateLimitStreak: number;

  challengePaused: boolean;
  needsAuth: boolean;
  domDriftActive: boolean;
  domDriftDetail: string | null;
  challengeType: "cloudflare" | "captcha" | "login_wall" | "abuse_banner" | null;
  challengeDetail: string | null;

  pausedByOperator: boolean;
  modelLockouts: Map<string, ModelLockout>;

  // Humanized queue fields (for web providers)
  currentTurnStreak: number;
  lastTurnFinishedMs: number;
  activeRequests: number;
  queueChain: Promise<unknown>;
  queueDepth: number;
}

export class ResilienceManager {
  private readonly states = new Map<string, InternalProviderState>();
  private readonly store: StoreRepository;
  allWebProvidersPaused = false;
  /** Web providers only; API-key providers never use this window. */
  readonly dispatchWindow = new RollingDispatchWindow();

  constructor(store: StoreRepository) {
    this.store = store;
  }

  private ensure(providerId: string): InternalProviderState {
    let st = this.states.get(providerId);
    if (!st) {
      st = {
        circuitState: "CLOSED",
        failureCount: 0,
        lastTrippedAtMs: null,
        breakerUntilMs: 0,
        halfOpenProbeInFlight: false,
        cooldownUntilMs: 0,
        cooldownReason: null,
        rateLimitStreak: 0,
        challengePaused: false,
        needsAuth: false,
        domDriftActive: false,
        domDriftDetail: null,
        challengeType: null,
        challengeDetail: null,
        pausedByOperator: false,
        modelLockouts: new Map(),
        currentTurnStreak: 0,
        lastTurnFinishedMs: 0,
        activeRequests: 0,
        queueChain: Promise.resolve(),
        queueDepth: 0,
      };
      this.states.set(providerId, st);
    }
    return st;
  }

  private evaluateBreakerTransition(st: InternalProviderState): void {
    if (st.circuitState === "OPEN" && Date.now() >= st.breakerUntilMs) {
      st.circuitState = "HALF_OPEN";
      st.halfOpenProbeInFlight = false;
    }
    if (st.cooldownUntilMs > 0 && Date.now() >= st.cooldownUntilMs) {
      st.cooldownUntilMs = 0;
      st.cooldownReason = null;
    }
    for (const [modelId, lock] of st.modelLockouts.entries()) {
      if (Date.now() >= lock.lockedUntilMs) {
        st.modelLockouts.delete(modelId);
      }
    }
  }

  getSnapshot(
    providerId: string,
    isBrowserProvider: boolean,
    enabled: boolean,
  ): ProviderResilienceSnapshot {
    const st = this.ensure(providerId);
    this.evaluateBreakerTransition(st);
    const settings = this.store.get().settings;
    const now = Date.now();

    let state: ProviderReadinessState = "HEALTHY";
    let reasonCode = "authenticated";

    if (!enabled || st.pausedByOperator || (isBrowserProvider && this.allWebProvidersPaused)) {
      state = "DISABLED";
      reasonCode = this.allWebProvidersPaused && isBrowserProvider
        ? "emergency_pause_active"
        : "disabled_or_paused";
    } else if (st.challengePaused) {
      state = "CHALLENGE_PAUSED";
      reasonCode = st.challengeType ? `${st.challengeType}_detected` : "challenge_visible";
    } else if (st.needsAuth) {
      state = "NEEDS_AUTH";
      reasonCode = "login_required";
    } else if (st.domDriftActive) {
      state = "DOM_DRIFT";
      reasonCode = "dom_selector_drift";
    } else if (st.circuitState === "OPEN") {
      state = "CIRCUIT_OPEN";
      reasonCode = "circuit_breaker_open";
    } else if (st.cooldownUntilMs > now) {
      state = "COOLDOWN";
      reasonCode = "cooldown_active";
    }

    const cooldownRemainingSeconds =
      st.cooldownUntilMs > now ? Math.ceil((st.cooldownUntilMs - now) / 1000) : 0;
    const resetAfterSeconds =
      st.circuitState === "OPEN" && st.breakerUntilMs > now
        ? Math.ceil((st.breakerUntilMs - now) / 1000)
        : 0;

    return {
      state,
      reasonCode,
      challengeType: st.challengeType,
      cooldownRemainingSeconds,
      cooldownReason: st.challengeDetail ?? st.domDriftDetail ?? st.cooldownReason,
      circuitBreaker: {
        state: st.circuitState,
        failureCount: st.failureCount,
        failureThreshold: settings.failureThreshold,
        lastTrippedAt: st.lastTrippedAtMs ? new Date(st.lastTrippedAtMs).toISOString() : null,
        resetAfterSeconds,
      },
      modelLockouts: [...st.modelLockouts.values()].map((l) => ({
        modelId: l.modelId,
        remainingSeconds: Math.max(0, Math.ceil((l.lockedUntilMs - now) / 1000)),
        reason: l.reason,
      })),
      currentTurnStreak: st.currentTurnStreak,
      queueDepth: st.queueDepth,
      activeRequests: st.activeRequests,
    };
  }

  canAttempt(providerId: string, modelId: string, isBrowserProvider: boolean, enabled: boolean): void {
    const st = this.ensure(providerId);
    this.evaluateBreakerTransition(st);

    if (!enabled || st.pausedByOperator || (isBrowserProvider && this.allWebProvidersPaused)) {
      throw new Error(`Provider ${providerId} is paused or disabled`);
    }
    if (st.challengePaused || st.needsAuth) {
      throw new ChallengeFrozenError(
        providerId,
        st.challengeType ?? "login_wall",
        `Provider ${providerId} queue is frozen (${st.challengeType ?? "NEEDS_AUTH"})`,
      );
    }
    if (st.domDriftActive) {
      throw new DomDriftError(
        providerId,
        "unknown",
        [],
        st.domDriftDetail || `Provider ${providerId} is paused in DOM_DRIFT awaiting selector heal`,
      );
    }
    if (st.circuitState === "OPEN") {
      const rem = Math.max(1, Math.ceil((st.breakerUntilMs - Date.now()) / 1000));
      throw new BreakerOpenError(providerId, rem);
    }
    if (st.circuitState === "HALF_OPEN" && st.halfOpenProbeInFlight) {
      throw new BreakerOpenError(providerId, 5);
    }
    if (st.cooldownUntilMs > Date.now()) {
      const rem = Math.max(1, Math.ceil((st.cooldownUntilMs - Date.now()) / 1000));
      throw new BreakerOpenError(providerId, rem);
    }
    const lock = st.modelLockouts.get(modelId);
    if (lock && Date.now() < lock.lockedUntilMs) {
      throw new Error(`Model ${modelId} locked out on ${providerId}: ${lock.reason}`);
    }
  }

  markHalfOpenProbeStart(providerId: string): void {
    const st = this.ensure(providerId);
    if (st.circuitState === "HALF_OPEN") {
      st.halfOpenProbeInFlight = true;
    }
  }

  /** Frees the half-open probe when a turn ends without reaching the provider. */
  releaseHalfOpenProbe(providerId: string): void {
    this.ensure(providerId).halfOpenProbeInFlight = false;
  }

  recordSuccess(providerId: string, antiBot?: StoredAntiBotConfig): void {
    const st = this.ensure(providerId);
    st.circuitState = "CLOSED";
    st.failureCount = 0;
    st.halfOpenProbeInFlight = false;
    st.rateLimitStreak = 0;
    st.challengePaused = false;
    st.needsAuth = false;
    st.domDriftActive = false;
    st.domDriftDetail = null;
    st.challengeType = null;
    st.challengeDetail = null;
    st.lastTurnFinishedMs = Date.now();

    if (antiBot) {
      st.currentTurnStreak += 1;
      if (st.currentTurnStreak >= antiBot.maxConsecutiveTurns) {
        st.cooldownUntilMs = Date.now() + antiBot.turnCooldownSeconds * 1000;
        st.cooldownReason = `Anti-bot turn streak cap (${antiBot.maxConsecutiveTurns} consecutive turns)`;
        st.currentTurnStreak = 0;
        this.store.appendLog(
          "warning",
          providerId,
          "turn_streak_cooldown",
          `${providerId} hit ${antiBot.maxConsecutiveTurns} consecutive turns; pausing ${antiBot.turnCooldownSeconds}s`,
        );
      }
    }
  }

  recordRateLimitCooldown(providerId: string, detail: string, modelId?: string): void {
    const st = this.ensure(providerId);
    st.halfOpenProbeInFlight = false;
    st.rateLimitStreak += 1;
    const backoffSeconds = Math.min(300, 15 * Math.pow(2, st.rateLimitStreak - 1));
    st.cooldownUntilMs = Date.now() + backoffSeconds * 1000;
    st.cooldownReason = detail;
    if (modelId) {
      st.modelLockouts.set(modelId, {
        modelId,
        lockedUntilMs: st.cooldownUntilMs,
        reason: detail,
      });
    }
    this.store.appendLog(
      "rate_limit_429",
      providerId,
      "upstream_429_cooldown",
      `${providerId} rate-limited (streak ${st.rateLimitStreak}): cooldown ${backoffSeconds}s — ${detail}`,
    );
  }

  freezeOnChallenge(
    providerId: string,
    challengeType: "cloudflare" | "captcha" | "login_wall" | "abuse_banner",
    detail: string,
  ): void {
    const st = this.ensure(providerId);
    st.halfOpenProbeInFlight = false;
    if (challengeType === "login_wall") {
      st.needsAuth = true;
    } else {
      st.challengePaused = true;
    }
    st.challengeType = challengeType;
    st.challengeDetail = detail;
    this.store.appendLog(
      "antibot_challenge",
      providerId,
      `${challengeType}_freeze`,
      `Queue FROZEN on ${providerId}: ${detail}`,
    );
  }

  markDomDrift(providerId: string, detail: string): void {
    const st = this.ensure(providerId);
    st.halfOpenProbeInFlight = false;
    st.domDriftActive = true;
    st.domDriftDetail = detail;
    this.store.appendLog(
      "dom_drift",
      providerId,
      "dom_selector_drift",
      `DOM_DRIFT detected on ${providerId} (not Captcha/429): ${detail}`,
    );
  }

  clearDomDrift(providerId: string): void {
    const st = this.ensure(providerId);
    st.domDriftActive = false;
    st.domDriftDetail = null;
  }

  recordFailure(providerId: string, errorMessage: string): void {
    const st = this.ensure(providerId);
    const settings = this.store.get().settings;
    st.halfOpenProbeInFlight = false;
    st.failureCount += 1;

    if (st.circuitState === "HALF_OPEN" || st.failureCount >= settings.failureThreshold) {
      st.circuitState = "OPEN";
      st.lastTrippedAtMs = Date.now();
      st.breakerUntilMs = Date.now() + settings.breakerResetSeconds * 1000;
      this.store.appendLog(
        "breaker_tripped",
        providerId,
        "circuit_breaker_open",
        `${providerId} circuit breaker TRIPPED OPEN after ${st.failureCount} failures (${settings.breakerResetSeconds}s reset): ${errorMessage}`,
      );
    } else {
      this.store.appendLog(
        "warning",
        providerId,
        "upstream_failure",
        `${providerId} failure ${st.failureCount}/${settings.failureThreshold}: ${errorMessage}`,
      );
    }
  }

  pauseProvider(providerId: string): void {
    const st = this.ensure(providerId);
    st.pausedByOperator = true;
    this.store.appendLog("warning", providerId, "operator_paused", `Paused ${providerId}`);
  }

  resumeProvider(providerId: string): void {
    const st = this.ensure(providerId);
    st.pausedByOperator = false;
    st.challengePaused = false;
    st.needsAuth = false;
    st.domDriftActive = false;
    st.domDriftDetail = null;
    st.challengeType = null;
    st.challengeDetail = null;
    st.cooldownUntilMs = 0;
    st.cooldownReason = null;
    st.circuitState = "CLOSED";
    st.failureCount = 0;
    this.store.appendLog("info", providerId, "operator_resumed", `Resumed ${providerId} to HEALTHY`);
  }

  resetBreaker(providerId: string): void {
    const st = this.ensure(providerId);
    st.circuitState = "CLOSED";
    st.failureCount = 0;
    st.breakerUntilMs = 0;
    st.halfOpenProbeInFlight = false;
    st.cooldownUntilMs = 0;
    st.cooldownReason = null;
    st.modelLockouts.clear();
    this.store.appendLog("info", providerId, "breaker_reset", `Circuit breaker reset for ${providerId}`);
  }

  setEmergencyWebPause(paused: boolean): void {
    this.allWebProvidersPaused = paused;
    this.store.appendLog(
      paused ? "warning" : "info",
      "gateway",
      paused ? "emergency_web_pause" : "emergency_web_resume",
      paused ? "Emergency pause engaged across all web providers" : "Web providers resumed",
    );
  }

  /**
   * Serialized concurrency=1 humanized web queue with random turn jitter.
   */
  enqueueWebTurn<T>(
    providerId: string,
    antiBot: StoredAntiBotConfig,
    task: () => Promise<T>,
  ): Promise<T> {
    const st = this.ensure(providerId);
    st.queueDepth += 1;

    const run = async (): Promise<T> => {
      st.queueDepth = Math.max(0, st.queueDepth - 1);
      // Humanized Turn Jitter between consecutive web turns
      if (st.lastTurnFinishedMs > 0) {
        const min = Math.max(0, antiBot.minJitterMs);
        const max = Math.max(min, antiBot.maxJitterMs);
        const jitterMs = min + Math.random() * (max - min);
        const elapsedSinceLast = Date.now() - st.lastTurnFinishedMs;
        const waitMs = Math.max(0, Math.round(jitterMs - elapsedSinceLast));
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, Math.min(waitMs, 15000)));
        }
      }

      st.activeRequests += 1;
      try {
        return await task();
      } finally {
        st.activeRequests = Math.max(0, st.activeRequests - 1);
      }
    };

    const next = st.queueChain.then(run, run);
    st.queueChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
