import type { Express } from "express";

import type { AppContext } from "../context";
import { HttpError } from "../../../validation";
import { redact } from "../../../security";
import { type LogCategory, type StoredCombo, type StoreSettings } from "../../store";
import { hashPassword, isValidPublicBaseUrl } from "../../crypto";

/** Runtime operations: combos, job queue, logs and tunable settings. */
export function registerOperationsRoutes(app: Express, ctx: AppContext): void {
  const { store, resilience, router: gatewayRouter } = ctx;

  app.get("/admin/combos", (_req, res) => {
    res.json({ combos: store.get().combos });
  });

  app.put("/admin/combos", (req, res) => {
    const combos = (req.body as { combos?: StoredCombo[] } | undefined)?.combos;
    if (!Array.isArray(combos)) throw new HttpError(400, "combos array is required");
    store.update((draft) => {
      draft.combos = combos;
    });
    store.appendLog("info", "router", "combos_saved", `Updated ${combos.length} routing combo definitions`);
    res.json({ combos: store.get().combos });
  });

  app.get("/admin/jobs", (_req, res) => {
    res.json(gatewayRouter.listJobs());
  });

  app.post("/admin/jobs/:id/cancel", (req, res) => {
    const job = gatewayRouter.cancelJob(req.params.id);
    if (!job) throw new HttpError(404, `Unknown job ${req.params.id}`);
    res.json({ ok: true, job });
  });

  app.get("/admin/logs", (req, res) => {
    const category = String(req.query.category ?? "all") as LogCategory | "all";
    const allLogs = store.get().logs;
    const filtered = category === "all" ? allLogs : allLogs.filter((l) => l.category === category);
    res.json({ logs: filtered });
  });

  app.delete("/admin/logs", (_req, res) => {
    store.update((draft) => {
      draft.logs = [];
    });
    res.json({ ok: true });
  });

  app.get("/admin/settings", (_req, res) => {
    const s = store.get().settings;
    res.json({
      settings: {
        ...s,
        challengePinHash: null,
      },
      challengePinConfigured: Boolean(s.challengePinHash),
      gatewayApiKey: store.getGatewayApiKeyPlaintext(),
    });
  });

  app.put("/admin/settings", (req, res) => {
    const body = (req.body ?? {}) as {
      settings?: Partial<StoreSettings>;
      newChallengePin?: string;
      clearChallengePin?: boolean;
    };
    const settings = body.settings;
    if (!settings || typeof settings !== "object") {
      throw new HttpError(400, "settings object is required");
    }
    if (typeof settings.publicBaseUrl === "string" && !isValidPublicBaseUrl(settings.publicBaseUrl)) {
      throw new HttpError(400, "Invalid publicBaseUrl (must be http:// or https://)");
    }
    if (settings.webDispatchesPerMinute !== undefined &&
      (!Number.isInteger(settings.webDispatchesPerMinute) || settings.webDispatchesPerMinute < 1 || settings.webDispatchesPerMinute > 600)) {
      throw new HttpError(400, "webDispatchesPerMinute must be an integer from 1 to 600");
    }
    if (body.newChallengePin && body.newChallengePin.trim().length < 4) {
      throw new HttpError(400, "Challenge PIN must be at least 4 characters");
    }

    store.update((draft) => {
      const { challengePinHash: _ignoredHash, ...safePatch } = settings;
      draft.settings = {
        ...draft.settings,
        ...safePatch,
        publicBaseUrl:
          typeof safePatch.publicBaseUrl === "string"
            ? safePatch.publicBaseUrl.trim().replace(/\/$/, "")
            : draft.settings.publicBaseUrl,
        contextBudgets: {
          ...draft.settings.contextBudgets,
          ...(safePatch.contextBudgets ?? {}),
        },
      };
      if (body.clearChallengePin) {
        draft.settings.challengePinHash = null;
        draft.settings.challengePinEnabled = false;
      } else if (body.newChallengePin && body.newChallengePin.trim()) {
        draft.settings.challengePinHash = hashPassword(body.newChallengePin.trim());
      }
    });
    store.appendLog("info", "gateway", "settings_updated", "Saved runtime settings to data/store.json");
    const updated = store.get().settings;
    res.json({
      settings: { ...updated, challengePinHash: null },
      challengePinConfigured: Boolean(updated.challengePinHash),
    });
  });

  /* -------------------------------------------------------------------------- */
  /* Goal-Driven Evolution Center Admin Endpoints                               */
  /* -------------------------------------------------------------------------- */
}
