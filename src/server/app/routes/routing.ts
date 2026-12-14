import type { Express } from "express";

import type { AppContext } from "../context";
import { HttpError } from "../../../validation";
import { encryptSecret, isValidOutboundEndpoint, maskSecret } from "../../crypto";
import { parseProxyUrl } from "../../outbound";
import { ZAI_FREE_MODELS } from "../../providersV2";
import {
  buildMaskedKeyRecord,
  type DistributionPolicy,
  type TaskCategory,
  type WebProviderId,
} from "../../store";

/** Category buckets, custom OpenAI-compatible endpoints and emergency pause. */
export function registerRoutingRoutes(app: Express, ctx: AppContext): void {
  const { store, resilience, router: gatewayRouter } = ctx;

  app.get("/admin/categories", (_req, res) => {
    const cats = store.get().categories;
    res.json({
      categories: Object.values(cats).map((bucket) => ({
        ...bucket,
        available: bucket.category !== "image_gen" || gatewayRouter.imageGenerationAvailable,
      })),
      distribution: gatewayRouter.loadDistributor.getDistributionStats(),
    });
  });

  app.put("/admin/categories/:category", (req, res) => {
    const category = String(req.params.category ?? "").trim() as TaskCategory;
    const data = store.get();
    if (!(category in data.categories)) {
      throw new HttpError(404, `Unknown task category: ${category}`);
    }

    const body = (req.body ?? {}) as {
      policy?: DistributionPolicy;
      modelKeys?: string[];
      preferGroundedSearch?: boolean;
    };

    const validPolicies = new Set<DistributionPolicy>([
      "least-loaded",
      "sticky-spillover",
      "round-robin",
      "api-first-then-web",
    ]);
    if (body.policy && !validPolicies.has(body.policy)) {
      throw new HttpError(400, `Invalid distribution policy: ${body.policy}`);
    }

    store.update((draft) => {
      const bucket = draft.categories[category];
      if (body.policy) {
        bucket.policy = body.policy;
      }
      if (typeof body.preferGroundedSearch === "boolean") {
        bucket.preferGroundedSearch = body.preferGroundedSearch;
      }
      if (Array.isArray(body.modelKeys)) {
        const normalized = Array.from(
          new Set(body.modelKeys.map((k) => String(k).trim()).filter((k) => k.includes("::"))),
        );
        bucket.modelKeys = normalized;
        bucket.manualOverride = true;

        // Track user removals so future discovery passes do not re-inject excluded models
        const matchingNaturalKeys = draft.discoveredModels
          .filter((m) => m.capabilities.includes(category))
          .map((m) => `${m.providerId}::${m.id}`);
        bucket.excludedKeys = matchingNaturalKeys.filter((k) => !normalized.includes(k));
      }
    });

    store.appendLog(
      "info",
      "router",
      "category_updated",
      `Updated task category '${category}' (policy=${store.get().categories[category].policy}, models=${store.get().categories[category].modelKeys.length})`,
      { taskCategory: category },
    );

    res.json({ ok: true, category: store.get().categories[category] });
  });

  app.get("/admin/distribution-stats", (_req, res) => {
    res.json(gatewayRouter.loadDistributor.getDistributionStats());
  });

  app.post("/admin/custom-apis", async (req, res) => {
    const body = (req.body ?? {}) as {
      name?: string;
      baseUrl?: string;
      apiKey?: string;
      models?: string[];
      proxy?: { enabled?: boolean; url?: string; username?: string; password?: string } | null;
    };
    const name = String(body.name ?? "").trim();
    const baseUrl = String(body.baseUrl ?? "").trim();
    if (!name || !baseUrl || !isValidOutboundEndpoint(baseUrl)) {
      throw new HttpError(400, "Valid provider name and http/https baseUrl are required");
    }
    const models = Array.isArray(body.models) ? body.models.map((m) => String(m).trim()).filter(Boolean) : [];
    if (models.length === 0) {
      throw new HttpError(400, "Provide at least one model ID");
    }

    const id = `custom_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_")}_${Date.now().toString().slice(-4)}`;
    const rawKey = String(body.apiKey ?? "").trim();
    const proxyInput = (body.proxy ?? null) as {
      enabled?: boolean;
      url?: string;
      username?: string;
      password?: string;
    } | null;
    if (proxyInput?.enabled && proxyInput.url?.trim()) {
      try {
        parseProxyUrl(proxyInput.url);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : "Invalid proxy URL");
      }
    }
    store.update((draft) => {
      draft.customApis.push({
        id,
        name,
        baseUrl: baseUrl.replace(/\/$/, ""),
        encryptedApiKey: rawKey ? encryptSecret(rawKey) : "",
        maskedKey: rawKey ? maskSecret(rawKey) : "(none)",
        models,
        enabled: true,
        requestsToday: 0,
        avgLatencyMs: 600,
        proxy: {
          enabled: Boolean(proxyInput?.enabled && proxyInput.url?.trim()),
          url: proxyInput?.enabled ? String(proxyInput.url ?? "").trim() : "",
          username: String(proxyInput?.username ?? "").trim(),
          encryptedPassword: proxyInput?.password?.trim() ? encryptSecret(proxyInput.password.trim()) : "",
        },
      });
    });
    store.appendLog(
      "info",
      id,
      "custom_api_added",
      `Added Custom OpenAI-Compatible provider ${name} (${baseUrl})`,
    );
    await gatewayRouter.discovery.discoverForProvider(id).catch(() => null);
    res.json({ ok: true, id });
  });

  app.delete("/admin/custom-apis/:id", (req, res) => {
    const id = String(req.params.id ?? "");
    store.update((draft) => {
      draft.customApis = draft.customApis.filter((c) => c.id !== id);
      draft.discoveredModels = draft.discoveredModels.filter((m) => m.providerId !== id);
      for (const cat of Object.values(draft.categories)) {
        cat.modelKeys = cat.modelKeys.filter((k) => !k.startsWith(`${id}::`));
        cat.excludedKeys = cat.excludedKeys.filter((k) => !k.startsWith(`${id}::`));
      }
    });
    store.appendLog("warning", id, "custom_api_removed", `Removed custom provider ${id}`);
    res.json({ ok: true });
  });

  app.post("/admin/emergency-pause", (req, res) => {
    const paused = Boolean((req.body as { paused?: boolean } | undefined)?.paused);
    resilience.setEmergencyWebPause(paused);
    res.json({
      paused,
      message: paused ? "All web providers paused immediately" : "Web providers resumed",
    });
  });
}
