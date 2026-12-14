import { GEMINI_FREE_MODELS, ZAI_FREE_MODELS } from "../providersV2";
import type { ResilienceManager } from "../resilience";
import {
  type DiscoveredModelRecord,
  type DistributionPolicy,
  type StoreRepository,
  type TaskCategory,
  type TosRiskClass,
  WEB_PROVIDER_IDS,
  type WebProviderId,
} from "../store";
import { hasQuota, keyServesModel } from "./apiQuota";

const FREE_API_MODELS: Record<string, readonly string[]> = {
  gemini_api: GEMINI_FREE_MODELS,
  z_ai_api: ZAI_FREE_MODELS,
};

export interface DistributedCandidate {
  providerId: string;
  modelId: string;
  displayName: string;
  tosClass: TosRiskClass;
  requestsLastHour: number;
  requestsToday: number;
  avgLatencyMs: number;
  consecutiveTurns: number;
}

export interface CategorySelectionResult {
  category: TaskCategory;
  policy: DistributionPolicy;
  candidates: DistributedCandidate[];
}

export interface DistributionStatsSnapshot {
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
  models: DiscoveredModelRecord[];
}

interface StickyPin {
  providerId: string;
  modelId: string;
  turns: number;
}

export class LoadDistributor {
  private readonly store: StoreRepository;
  private readonly resilience: ResilienceManager;
  private readonly rrCursors = new Map<TaskCategory, number>();
  private readonly stickyPins = new Map<string, StickyPin>();

  constructor(store: StoreRepository, resilience: ResilienceManager) {
    this.store = store;
  this.resilience = resilience;
  }

  private getProviderMeta(providerId: string): { isBrowser: boolean; enabled: boolean; name: string; maxTurns: number } {
    const data = this.store.get();
    if (providerId === "gemini_api") {
      return {
        isBrowser: false,
        enabled: data.geminiPool.enabled && data.geminiPool.keys.length > 0,
        name: "Google Gemini Free API Pool",
        maxTurns: 12,
      };
    }
    if (providerId === "z_ai_api") {
      return {
        isBrowser: false,
        enabled: data.zaiPool.enabled && data.zaiPool.keys.length > 0,
        name: "Z.ai Official Free API Pool",
        maxTurns: 12,
      };
    }
    if (WEB_PROVIDER_IDS.includes(providerId as WebProviderId)) {
      const wp = data.webProviders[providerId as WebProviderId];
      return {
        isBrowser: true,
        enabled: wp.enabled,
        name: wp.name,
        maxTurns: wp.antiBot.maxConsecutiveTurns || 10,
      };
    }
    const custom = data.customApis.find((c) => c.id === providerId);
    if (custom) {
      return {
        isBrowser: false,
        enabled: custom.enabled,
        name: custom.name,
        maxTurns: 12,
      };
    }
    return { isBrowser: false, enabled: false, name: providerId, maxTurns: 10 };
  }

  isModelHealthy(providerId: string, modelId: string): boolean {
    const meta = this.getProviderMeta(providerId);
    if (!meta.enabled) return false;

    const snap = this.resilience.getSnapshot(providerId, meta.isBrowser, meta.enabled);
    if (snap.state !== "HEALTHY") {
      // Allow HALF_OPEN probe through if circuit is no longer OPEN
      if (snap.circuitBreaker.state !== "HALF_OPEN") {
        return false;
      }
    }
    if (snap.modelLockouts.some((l) => l.modelId === modelId)) {
      return false;
    }
    return true;
  }

  /** Official API pools need a usable key with configured quota left. */
  private hasApiQuota(providerId: string, modelId: string): boolean {
    const data = this.store.get();
    const pool = providerId === "gemini_api" ? data.geminiPool : providerId === "z_ai_api" ? data.zaiPool : null;
    if (!pool) return true;
    const now = Date.now();
    return pool.keys.some((k) => keyServesModel(k, modelId, now) && hasQuota(k, now));
  }

  private effectiveHourCount(model: DiscoveredModelRecord, nowMs: number): number {
    if (nowMs - model.stats.requestsLastHourResetAt >= 3_600_000) {
      return 0;
    }
    return model.stats.requestsLastHour;
  }

  selectCandidatesForCategory(
    category: TaskCategory,
    conversationKey: string,
  ): CategorySelectionResult {
    const data = this.store.get();
    const bucket = data.categories[category];
    const nowMs = Date.now();

    const eligible: DistributedCandidate[] = [];
    for (const compositeKey of bucket.modelKeys) {
      const sepIdx = compositeKey.indexOf("::");
      if (sepIdx <= 0) continue;
      const providerId = compositeKey.slice(0, sepIdx);
      const modelId = compositeKey.slice(sepIdx + 2);

      const rec = data.discoveredModels.find(
        (m) => m.providerId === providerId && m.id === modelId,
      );
      if (!rec || !rec.isEnabled) continue;
      if (!this.isModelHealthy(providerId, modelId)) continue;
      if (!this.hasApiQuota(providerId, modelId)) continue;

      eligible.push({
        providerId,
        modelId,
        displayName: rec.displayName,
        tosClass: rec.tosRisk,
        requestsLastHour: this.effectiveHourCount(rec, nowMs),
        requestsToday: rec.stats.requestsToday,
        avgLatencyMs: rec.stats.avgLatencyMs,
        consecutiveTurns: rec.stats.consecutiveTurns,
      });
    }

    const applyGroundedPreference = (list: DistributedCandidate[]): DistributedCandidate[] => {
      if (category === "research" && bucket.preferGroundedSearch) {
        const grounded = list.filter((c) => c.providerId === "ai_studio_web");
        if (grounded.length > 0) {
          const rest = list.filter((c) => c.providerId !== "ai_studio_web");
          return [...grounded, ...rest];
        }
      }
      return list;
    };

    if (eligible.length <= 1) {
      return { category, policy: bucket.policy, candidates: applyGroundedPreference(eligible) };
    }

    const loadScore = (c: DistributedCandidate) => {
      const meta = this.getProviderMeta(c.providerId);
      const snap = this.resilience.getSnapshot(c.providerId, meta.isBrowser, meta.enabled);
      return c.requestsLastHour * 10 + snap.activeRequests * 25 + snap.queueDepth * 15 + c.avgLatencyMs / 1000;
    };

    // Free official API models come first; the category policy orders each group.
    const isFreeApi = (c: DistributedCandidate) => Boolean(FREE_API_MODELS[c.providerId]?.includes(c.modelId));
    const groups = [eligible.filter(isFreeApi), eligible.filter((c) => !isFreeApi(c))];
    const leastLoaded = (list: DistributedCandidate[]) => [...list].sort((a, b) => loadScore(a) - loadScore(b));
    const result = (order: (list: DistributedCandidate[]) => DistributedCandidate[]) => ({
      category,
      policy: bucket.policy,
      candidates: applyGroundedPreference(groups.flatMap(order)),
    });

    if (bucket.policy === "least-loaded") {
      return result(leastLoaded);
    }

    if (bucket.policy === "round-robin") {
      const cursor = this.rrCursors.get(category) ?? 0;
      this.rrCursors.set(category, cursor + 1);
      return result((list) => {
        const idx = list.length > 0 ? cursor % list.length : 0;
        return [...list.slice(idx), ...list.slice(0, idx)];
      });
    }

    if (bucket.policy === "api-first-then-web") {
      return result((list) => {
        const sorted = leastLoaded(list);
        return [...sorted.filter((c) => c.tosClass === "safe"), ...sorted.filter((c) => c.tosClass !== "safe")];
      });
    }

    // sticky-spillover: pin to current provider/model for the conversation until max turns or unhealthy.
    // A pin never moves a paid or web model ahead of an available free API model.
    const pinKey = `${category}:${conversationKey}`;
    const existingPin = this.stickyPins.get(pinKey);
    const pinned = existingPin
      ? eligible.find((c) => c.providerId === existingPin.providerId && c.modelId === existingPin.modelId)
      : undefined;
    if (existingPin && pinned && existingPin.turns < this.getProviderMeta(existingPin.providerId).maxTurns) {
      return result((list) =>
        list.includes(pinned) ? [pinned, ...leastLoaded(list).filter((c) => c !== pinned)] : leastLoaded(list),
      );
    }

    const fresh = result(leastLoaded);
    this.stickyPins.set(pinKey, {
      providerId: fresh.candidates[0].providerId,
      modelId: fresh.candidates[0].modelId,
      turns: 0,
    });
    return fresh;
  }

  recordModelExecution(
    providerId: string,
    modelId: string,
    latencyMs: number,
    success: boolean,
    conversationKey?: string,
    category?: TaskCategory,
  ): void {
    const nowMs = Date.now();
    this.store.update((draft) => {
      for (const m of draft.discoveredModels) {
        if (nowMs - m.stats.requestsLastHourResetAt >= 3_600_000) {
          m.stats.requestsLastHour = 0;
          m.stats.requestsLastHourResetAt = nowMs;
        }
        if (m.providerId === providerId && m.id === modelId) {
          if (success) {
            m.stats.requestsLastHour += 1;
            m.stats.requestsToday += 1;
            m.stats.consecutiveTurns += 1;
            m.stats.avgLatencyMs = Math.round(m.stats.avgLatencyMs * 0.75 + latencyMs * 0.25);
          } else {
            m.stats.consecutiveTurns = 0;
          }
        } else if (m.providerId === providerId) {
          m.stats.consecutiveTurns = 0;
        }
      }
    });

    if (success && conversationKey && category) {
      const pinKey = `${category}:${conversationKey}`;
      const pin = this.stickyPins.get(pinKey);
      if (pin && pin.providerId === providerId && pin.modelId === modelId) {
        pin.turns += 1;
      } else {
        this.stickyPins.set(pinKey, { providerId, modelId, turns: 1 });
      }
    }
  }

  getDistributionStats(): DistributionStatsSnapshot {
    const data = this.store.get();
    const nowMs = Date.now();

    let totalLastHour = 0;
    let totalToday = 0;
    let oldestWindow = nowMs;

    const providerBuckets = new Map<
      string,
      {
        providerId: string;
        name: string;
        requestsLastHour: number;
        requestsToday: number;
        latencySum: number;
        latencyCount: number;
        enabledModels: number;
      }
    >();

    const ensureProv = (providerId: string) => {
      let row = providerBuckets.get(providerId);
      if (!row) {
        const meta = this.getProviderMeta(providerId);
        row = {
          providerId,
          name: meta.name,
          requestsLastHour: 0,
          requestsToday: 0,
          latencySum: 0,
          latencyCount: 0,
          enabledModels: 0,
        };
        providerBuckets.set(providerId, row);
      }
      return row;
    };

    ensureProv("gemini_api");
    ensureProv("z_ai_api");
    ensureProv("deepseek_web");
    ensureProv("qwen_web");
    ensureProv("ai_studio_web");
    ensureProv("z_ai_web");
    for (const c of data.customApis) ensureProv(c.id);

    const normalizedModels = data.discoveredModels.map((m) => {
      const hourCount = this.effectiveHourCount(m, nowMs);
      if (m.stats.requestsLastHourResetAt < oldestWindow) {
        oldestWindow = m.stats.requestsLastHourResetAt;
      }
      totalLastHour += hourCount;
      totalToday += m.stats.requestsToday;

      const row = ensureProv(m.providerId);
      row.requestsLastHour += hourCount;
      row.requestsToday += m.stats.requestsToday;
      row.latencySum += m.stats.avgLatencyMs;
      row.latencyCount += 1;
      if (m.isEnabled) row.enabledModels += 1;

      return {
        ...m,
        stats: {
          ...m.stats,
          requestsLastHour: hourCount,
        },
      };
    });

    const denominator = totalLastHour > 0 ? totalLastHour : totalToday;
    const byProvider = Array.from(providerBuckets.values()).map((row) => {
      const num = totalLastHour > 0 ? row.requestsLastHour : row.requestsToday;
      return {
        providerId: row.providerId,
        name: row.name,
        requestsLastHour: row.requestsLastHour,
        requestsToday: row.requestsToday,
        sharePct: denominator > 0 ? Math.round((num / denominator) * 100) : 0,
        avgLatencyMs:
          row.latencyCount > 0 ? Math.round(row.latencySum / row.latencyCount) : 0,
        enabledModels: row.enabledModels,
      };
    });

    const byCategory = (Object.keys(data.categories) as TaskCategory[]).map((cat) => {
      const bucket = data.categories[cat];
      let req1h = 0;
      let reqToday = 0;
      let healthyModels = 0;

      for (const compositeKey of bucket.modelKeys) {
        const sep = compositeKey.indexOf("::");
        if (sep <= 0) continue;
        const pid = compositeKey.slice(0, sep);
        const mid = compositeKey.slice(sep + 2);
        const rec = normalizedModels.find((m) => m.providerId === pid && m.id === mid);
        if (!rec) continue;
        req1h += rec.stats.requestsLastHour;
        reqToday += rec.stats.requestsToday;
        if (rec.isEnabled && this.isModelHealthy(pid, mid)) {
          healthyModels += 1;
        }
      }

      return {
        category: cat,
        label: bucket.label,
        policy: bucket.policy,
        requestsLastHour: req1h,
        requestsToday: reqToday,
        healthyModels,
        totalModels: bucket.modelKeys.length,
      };
    });

    return {
      windowStartedAt: new Date(oldestWindow).toISOString(),
      totalRequestsLastHour: totalLastHour,
      totalRequestsToday: totalToday,
      byProvider,
      byCategory,
      models: normalizedModels,
    };
  }
}
