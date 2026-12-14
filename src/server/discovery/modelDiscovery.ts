import type { BrowserDriver, DiscoveredModelCandidate } from "../browserDriver";
import { defaultOutboundClient, type OutboundClient } from "../outbound";
import { isValidOutboundEndpoint, decryptSecret } from "../crypto";
import { GEMINI_FREE_MODELS, ZAI_FREE_MODELS } from "../providersV2";
import {
  type DiscoveredModelRecord,
  inferCapabilitiesFromModelId,
  type ModelCapability,
  type StoreRepository,
  type TaskCategory,
  type TosRiskClass,
  WEB_PROVIDER_IDS,
  type WebProviderId,
} from "../store";

export type DiscoveryObservation = "live" | "live+default" | "cached" | "default";

export interface DiscoveryResult {
  providerId: string;
  discovered: DiscoveredModelRecord[];
  newlyAddedCount: number;
  /**
   * What the returned catalog actually came from: models observed live on the
   * provider during this run, the previously cached catalog, or the
   * configured default catalog.
   */
  observation: DiscoveryObservation;
}

type SourcedCandidate = {
  id: string;
  displayName: string;
  capabilities: ModelCapability[];
  latency: number;
  source: NonNullable<DiscoveredModelCandidate["source"]>;
};

const GEMINI_DISPLAY_NAMES: Record<
  string,
  { displayName: string; capabilities: ModelCapability[]; latency: number }
> = {
  "gemini-4-hydrogen": {
    displayName: "Gemini 4 Hydrogen (Free API)",
    capabilities: ["coding", "reasoning", "research", "vision"],
    latency: 520,
  },
  "gemini-3.8-flash": {
    displayName: "Gemini 3.8 Flash (Free API)",
    capabilities: ["coding", "fast", "research", "vision"],
    latency: 340,
  },
  "gemini-3.6-flash": {
    displayName: "Gemini 3.6 Flash (Free API)",
    capabilities: ["fast", "research"],
    latency: 290,
  },
  "gemini-3.5-flash-lite": {
    displayName: "Gemini 3.5 Flash Lite (Free API)",
    capabilities: ["fast"],
    latency: 210,
  },
};

const ZAI_DISPLAY_NAMES: Record<
  string,
  { displayName: string; capabilities: ModelCapability[]; latency: number }
> = {
  "glm-4.7-flash": {
    displayName: "GLM-4.7 Flash (Z.ai Free API)",
    capabilities: ["fast", "coding"],
    latency: 310,
  },
  "glm-4.5-flash": {
    displayName: "GLM-4.5 Flash (Z.ai Free API)",
    capabilities: ["fast"],
    latency: 260,
  },
  "glm-4.6v-flash": {
    displayName: "GLM-4.6V Flash (Z.ai Free Vision)",
    capabilities: ["vision", "fast"],
    latency: 410,
  },
};

export class ModelDiscoveryService {
  private readonly store: StoreRepository;
  private readonly getDriver: () => BrowserDriver;

  constructor(
    store: StoreRepository,
    getDriver: () => BrowserDriver,
    private readonly outbound: OutboundClient = defaultOutboundClient,
  ) {
    this.store = store;
    this.getDriver = getDriver;
  }

  private async fetchGeminiModels(): Promise<SourcedCandidate[]> {
    const fallback: SourcedCandidate[] = GEMINI_FREE_MODELS.map((id) => ({
      id,
      displayName: GEMINI_DISPLAY_NAMES[id]?.displayName ?? `${id} (Gemini Free API)`,
      capabilities: GEMINI_DISPLAY_NAMES[id]?.capabilities ?? inferCapabilitiesFromModelId(id),
      latency: GEMINI_DISPLAY_NAMES[id]?.latency ?? 420,
      source: "default",
    }));

    const data = this.store.get();
    const activeKey = data.geminiPool.keys.find((k) => k.status === "ACTIVE");
    if (!activeKey) {
      return fallback;
    }

    const plaintext = decryptSecret(activeKey.encryptedKey);
    if (!plaintext) return fallback;

    try {
      const res = await this.outbound.fetch(
        "https://generativelanguage.googleapis.com/v1beta/openai/models",
        {
          method: "GET",
          headers: { Authorization: `Bearer ${plaintext}` },
          signal: AbortSignal.timeout(5000),
        },
        data.geminiPool.proxy,
      );
      if (!res.ok) return fallback;
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      if (!Array.isArray(body.data) || body.data.length === 0) return fallback;

      const merged = new Map<string, SourcedCandidate>(fallback.map((m) => [m.id, m]));
      for (const item of body.data) {
        const rawId = String(item.id ?? "")
          .replace(/^models\//, "")
          .trim();
        if (!rawId || !rawId.includes("gemini")) continue;
        const existing = merged.get(rawId);
        if (existing) {
          merged.set(rawId, { ...existing, source: "live" });
        } else {
          merged.set(rawId, {
            id: rawId,
            displayName: `${rawId} (Gemini API)`,
            capabilities: inferCapabilitiesFromModelId(rawId),
            latency: 450,
            source: "live",
          });
        }
      }
      return Array.from(merged.values());
    } catch {
      return fallback;
    }
  }

  private async fetchZaiModels(): Promise<SourcedCandidate[]> {
    const fallback: SourcedCandidate[] = ZAI_FREE_MODELS.map((id) => ({
      id,
      displayName: ZAI_DISPLAY_NAMES[id]?.displayName ?? `${id} (Z.ai Free API)`,
      capabilities: ZAI_DISPLAY_NAMES[id]?.capabilities ?? inferCapabilitiesFromModelId(id),
      latency: ZAI_DISPLAY_NAMES[id]?.latency ?? 320,
      source: "default",
    }));

    const data = this.store.get();
    const activeKey = data.zaiPool.keys.find((k) => k.status === "ACTIVE");
    if (!activeKey) return fallback;

    const plaintext = decryptSecret(activeKey.encryptedKey);
    if (!plaintext) return fallback;

    try {
      const res = await this.outbound.fetch(
        "https://api.z.ai/api/paas/v4/models",
        {
          method: "GET",
          headers: { Authorization: `Bearer ${plaintext}` },
          signal: AbortSignal.timeout(5000),
        },
        data.zaiPool.proxy,
      );
      if (!res.ok) return fallback;
      const body = (await res.json()) as { data?: Array<{ id?: string }> };
      if (!Array.isArray(body.data) || body.data.length === 0) return fallback;

      const merged = new Map<string, SourcedCandidate>(fallback.map((m) => [m.id, m]));
      for (const item of body.data) {
        const rawId = String(item.id ?? "").trim();
        if (!rawId) continue;
        const existing = merged.get(rawId);
        if (existing) {
          merged.set(rawId, { ...existing, source: "live" });
        } else {
          merged.set(rawId, {
            id: rawId,
            displayName: `${rawId} (Z.ai API)`,
            capabilities: inferCapabilitiesFromModelId(rawId),
            latency: 360,
            source: "live",
          });
        }
      }
      return Array.from(merged.values());
    } catch {
      return fallback;
    }
  }

  private async fetchCustomApiModels(providerId: string): Promise<SourcedCandidate[]> {
    const custom = this.store.get().customApis.find((c) => c.id === providerId);
    if (!custom) {
      throw new Error(`Unknown provider: ${providerId}`);
    }

    const merged = new Map<string, SourcedCandidate>();
    for (const id of custom.models) {
      merged.set(id, {
        id,
        displayName: `${id} (${custom.name})`,
        capabilities: inferCapabilitiesFromModelId(id),
        latency: custom.avgLatencyMs || 600,
        source: "default",
      });
    }

    if (isValidOutboundEndpoint(custom.baseUrl)) {
      try {
        const apiKey = decryptSecret(custom.encryptedApiKey);
        const res = await this.outbound.fetch(
          `${custom.baseUrl.replace(/\/$/, "")}/models`,
          {
            method: "GET",
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
            signal: AbortSignal.timeout(5000),
          },
          custom.proxy,
        );
        if (res.ok) {
          const body = (await res.json()) as { data?: Array<{ id?: string }> };
          if (Array.isArray(body.data)) {
            for (const item of body.data) {
              const id = String(item.id ?? "").trim();
              if (!id) continue;
              const existing = merged.get(id);
              if (existing) {
                merged.set(id, { ...existing, source: "live" });
              } else {
                merged.set(id, {
                  id,
                  displayName: `${id} (${custom.name})`,
                  capabilities: inferCapabilitiesFromModelId(id),
                  latency: custom.avgLatencyMs || 600,
                  source: "live",
                });
              }
            }
          }
        }
      } catch {
        // Keep configured model list if endpoint /models probe fails
      }
    }

    return Array.from(merged.values());
  }

  async discoverForProvider(providerId: string): Promise<DiscoveryResult> {
    const data = this.store.get();
    let tosRisk: TosRiskClass = "safe";
    let candidates: SourcedCandidate[] = [];

    if (providerId === "gemini_api") {
      tosRisk = "safe";
      candidates = await this.fetchGeminiModels();
    } else if (providerId === "z_ai_api") {
      tosRisk = "safe";
      candidates = await this.fetchZaiModels();
    } else if (WEB_PROVIDER_IDS.includes(providerId as WebProviderId)) {
      tosRisk = "experimental/web";
      const webCfg = data.webProviders[providerId as WebProviderId];
      const found = await this.getDriver().discoverModels(webCfg);
      // No live observation this run: prefer the previously cached catalog
      // over presenting the default catalog as a fresh discovery.
      const cached = this.store.get().discoveredModels.filter((model) => model.providerId === providerId);
      const hasPreviousLiveObservation = cached.some(
        (model) => model.source === "discovered" && model.lastDiscoveredAt != null,
      );
      const selected =
        !found.some((model) => model.source === "live") && hasPreviousLiveObservation
          ? cached.map((model) => ({
              id: model.id,
              displayName: model.displayName,
              capabilities: model.capabilities,
              latency: webCfg.avgLatencyMs || 2400,
              source: "cached" as const,
            }))
          : found.map((c) => ({
              id: c.id,
              displayName: c.displayName,
              capabilities: c.capabilities.length > 0 ? c.capabilities : inferCapabilitiesFromModelId(c.id),
              latency: webCfg.avgLatencyMs || 2400,
              source: c.source ?? ("default" as const),
            }));
      candidates = selected;
    } else {
      tosRisk = "safe";
      candidates = await this.fetchCustomApiModels(providerId);
    }

    const sources = new Set(candidates.map((cand) => cand.source));
    const observation: DiscoveryObservation =
      sources.has("live") && sources.has("default")
        ? "live+default"
        : sources.has("live")
          ? "live"
          : sources.has("cached")
            ? "cached"
            : "default";

    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    let newlyAddedCount = 0;

    this.store.update((draft) => {
      for (const cand of candidates) {
        const existing = draft.discoveredModels.find((m) => m.providerId === providerId && m.id === cand.id);
        const existedBefore = Boolean(existing);

        if (existing) {
          existing.displayName = cand.displayName;
          existing.capabilities = cand.capabilities;
          // Only a live observation may claim a discovery timestamp; cached
          // and default rows keep whatever provenance they already had.
          if (cand.source === "live") {
            existing.source = "discovered";
            existing.lastDiscoveredAt = nowIso;
          }
        } else {
          newlyAddedCount += 1;
          draft.discoveredModels.push({
            id: cand.id,
            displayName: cand.displayName,
            providerId,
            capabilities: cand.capabilities,
            tosRisk,
            isEnabled: true,
            source: cand.source === "live" ? "discovered" : "builtin",
            lastDiscoveredAt: cand.source === "live" ? nowIso : null,
            stats: {
              requestsLastHour: 0,
              requestsLastHourResetAt: nowMs,
              requestsToday: 0,
              consecutiveTurns: 0,
              avgLatencyMs: cand.latency,
            },
          });
        }

        // Sync webProviders/customApis model list
        if (WEB_PROVIDER_IDS.includes(providerId as WebProviderId)) {
          const wp = draft.webProviders[providerId as WebProviderId];
          if (!wp.models.includes(cand.id)) {
            wp.models.push(cand.id);
          }
        } else if (providerId !== "gemini_api" && providerId !== "z_ai_api") {
          const custom = draft.customApis.find((c) => c.id === providerId);
          if (custom && !custom.models.includes(cand.id)) {
            custom.models.push(cand.id);
          }
        }

        // Auto-assign to matching Task Category buckets while preserving user overrides
        const key = `${providerId}::${cand.id}`;
        for (const cap of cand.capabilities) {
          const bucket = draft.categories[cap as TaskCategory];
          if (!bucket) continue;
          if (bucket.excludedKeys.includes(key)) continue;
          if (bucket.manualOverride && existedBefore) continue;
          if (!bucket.modelKeys.includes(key)) {
            bucket.modelKeys.push(key);
          }
        }
      }
    });

    this.store.appendLog(
      "info",
      providerId,
      "models_discovered",
      `Discovered ${candidates.length} models on ${providerId} (${newlyAddedCount} new)`,
    );

    const updated = this.store.get().discoveredModels.filter((m) => m.providerId === providerId);
    return { providerId, discovered: updated, newlyAddedCount, observation };
  }

  toggleModelEnabled(providerId: string, modelId: string): DiscoveredModelRecord {
    let target: DiscoveredModelRecord | undefined;
    this.store.update((draft) => {
      target = draft.discoveredModels.find((m) => m.providerId === providerId && m.id === modelId);
      if (target) {
        target.isEnabled = !target.isEnabled;
      }
    });
    if (!target) {
      throw new Error(`Unknown model ${modelId} on provider ${providerId}`);
    }
    this.store.appendLog(
      "info",
      providerId,
      "model_toggled",
      `${target.isEnabled ? "Enabled" : "Disabled"} model ${modelId} on ${providerId}`,
      { resolvedModel: modelId },
    );
    return target;
  }
}
