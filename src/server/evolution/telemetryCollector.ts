import type {
  StoreRepository,
  TelemetryEventRecord,
  TelemetryOutcome,
  TaskCategory,
  TosRiskClass,
} from "../store";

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

export class TelemetryCollector {
  private readonly store: StoreRepository;

  constructor(store: StoreRepository) {
    this.store = store;
  }

  record(input: {
    outcome: TelemetryOutcome;
    clientName: string;
    providerId: string;
    modelId: string;
    category: TaskCategory;
    latencyMs: number;
    contextTrimmed: boolean;
    tosRisk: TosRiskClass;
    detail?: string;
  }): TelemetryEventRecord {
    const entry: TelemetryEventRecord = {
      id: `tel-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      timestamp: new Date().toISOString(),
      ...input,
    };
    this.store.update((draft) => {
      draft.telemetryEvents.unshift(entry);
      if (draft.telemetryEvents.length > 500) {
        draft.telemetryEvents.length = 500;
      }
    });
    return entry;
  }

  computeFitness(): FitnessSnapshot {
    const data = this.store.get();
    const events = data.telemetryEvents;
    const constitution = data.evolutionConstitution;

    const counts: Record<TelemetryOutcome, number> = {
      success: 0,
      malformed_tool_call: 0,
      rate_limit_429: 0,
      challenge_triggered: 0,
      dom_drift: 0,
      error: 0,
    };

    if (events.length === 0) {
      return {
        hasData: false,
        overallScore: 100,
        subScores: {
          antiBotSafety: 100,
          toolCallAccuracy: 100,
          latencySpeed: 100,
          tosCompliance: 100,
        },
        metrics: {
          totalEvents: 0,
          successRatePct: 100,
          challengeRatePct: 0,
          rateLimit429Count: 0,
          malformedToolCount: 0,
          toolSuccessPct: 100,
          medianLatencyMs: 0,
          safeApiSharePct: 100,
          contextTrimmedCount: 0,
        },
        countsByOutcome: counts,
        byProvider: [],
      };
    }

    const latencies: number[] = [];
    let safeCount = 0;
    let contextTrimmedCount = 0;
    const provMap = new Map<
      string,
      {
        providerId: string;
        total: number;
        challenges: number;
        rateLimits: number;
        malformedTools: number;
        latencySum: number;
      }
    >();

    for (const ev of events) {
      counts[ev.outcome] = (counts[ev.outcome] ?? 0) + 1;
      if (ev.latencyMs > 0) latencies.push(ev.latencyMs);
      if (ev.tosRisk === "safe") safeCount += 1;
      if (ev.contextTrimmed) contextTrimmedCount += 1;

      let p = provMap.get(ev.providerId);
      if (!p) {
        p = {
          providerId: ev.providerId,
          total: 0,
          challenges: 0,
          rateLimits: 0,
          malformedTools: 0,
          latencySum: 0,
        };
        provMap.set(ev.providerId, p);
      }
      p.total += 1;
      if (ev.outcome === "challenge_triggered") p.challenges += 1;
      if (ev.outcome === "rate_limit_429") p.rateLimits += 1;
      if (ev.outcome === "malformed_tool_call") p.malformedTools += 1;
      p.latencySum += ev.latencyMs;
    }

    const total = events.length;
    latencies.sort((a, b) => a - b);
    const medianLatencyMs =
      latencies.length > 0 ? latencies[Math.floor(latencies.length / 2)] : 0;

    const successRatePct = Math.round((counts.success / total) * 1000) / 10;
    const challengeAnd429 = counts.challenge_triggered + counts.rate_limit_429;
    const challengeRatePct = Math.round((challengeAnd429 / total) * 1000) / 10;
    const toolSuccessPct = Math.max(
      0,
      Math.round(((total - counts.malformed_tool_call) / total) * 1000) / 10,
    );
    const safeApiSharePct = Math.round((safeCount / total) * 1000) / 10;

    // Subscores 0..100
    const antiBotPenalty =
      challengeRatePct <= constitution.targets.maxChallengeRatePct
        ? challengeRatePct * 1.5
        : constitution.targets.maxChallengeRatePct * 1.5 +
          (challengeRatePct - constitution.targets.maxChallengeRatePct) * 3.5;
    const antiBotSafety = Math.max(0, Math.min(100, Math.round(100 - antiBotPenalty)));

    const toolCallAccuracy = Math.max(
      0,
      Math.min(100, Math.round(toolSuccessPct)),
    );

    const targetLat = Math.max(200, constitution.targets.targetMedianLatencyMs);
    const latencySpeed =
      medianLatencyMs <= targetLat
        ? 100
        : Math.max(20, Math.round(100 - ((medianLatencyMs - targetLat) / targetLat) * 40));

    const tosCompliance = Math.max(30, Math.min(100, Math.round(50 + safeApiSharePct * 0.5)));

    const wSum =
      Math.max(
        1,
        constitution.weights.antiBotSafety +
          constitution.weights.toolCallAccuracy +
          constitution.weights.latencySpeed +
          constitution.weights.tosCompliance,
      );

    const overallScore = Math.round(
      (antiBotSafety * constitution.weights.antiBotSafety +
        toolCallAccuracy * constitution.weights.toolCallAccuracy +
        latencySpeed * constitution.weights.latencySpeed +
        tosCompliance * constitution.weights.tosCompliance) /
        wSum,
    );

    return {
      hasData: true,
      overallScore,
      subScores: {
        antiBotSafety,
        toolCallAccuracy,
        latencySpeed,
        tosCompliance,
      },
      metrics: {
        totalEvents: total,
        successRatePct,
        challengeRatePct,
        rateLimit429Count: counts.rate_limit_429,
        malformedToolCount: counts.malformed_tool_call,
        toolSuccessPct,
        medianLatencyMs,
        safeApiSharePct,
        contextTrimmedCount,
      },
      countsByOutcome: counts,
      byProvider: Array.from(provMap.values()).map((p) => ({
        providerId: p.providerId,
        total: p.total,
        challenges: p.challenges,
        rateLimits: p.rateLimits,
        malformedTools: p.malformedTools,
        avgLatencyMs: p.total > 0 ? Math.round(p.latencySum / p.total) : 0,
      })),
    };
  }
}
