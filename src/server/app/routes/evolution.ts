import type { Express } from "express";

import type { AppContext } from "../context";
import { HttpError } from "../../../validation";
import { redact } from "../../../security";
import { encryptSecret, generateGatewayApiKey, hashPassword } from "../../crypto";
import type { EvolutionConstitution } from "../../store";

/** Evolution Center, credential rotation and backup/restore. */
export function registerEvolutionRoutes(app: Express, ctx: AppContext): void {
  const { store, router: gatewayRouter } = ctx;

  app.get("/admin/evolution", (_req, res) => {
    const data = store.get();
    const fitness = gatewayRouter.telemetry.computeFitness();
    res.json({
      constitution: data.evolutionConstitution,
      fitness,
      telemetrySummary: fitness.metrics,
      recentEvents: data.telemetryEvents.slice(0, 60),
      proposals: data.evolutionProposals,
      snapshots: data.evolutionSnapshots.map((s) => ({
        id: s.id,
        createdAt: s.createdAt,
        proposalId: s.proposalId,
        proposalTitle: s.proposalTitle,
      })),
      activeChallengeHolds: gatewayRouter.challengeLinks.listActiveHolds(),
    });
  });

  app.put("/admin/evolution/constitution", (req, res) => {
    const body = (req.body ?? {}) as { constitution?: EvolutionConstitution };
    if (!body.constitution || !body.constitution.weights || !body.constitution.targets) {
      throw new HttpError(400, "constitution weights and targets are required");
    }
    const updated = gatewayRouter.evolution.updateConstitution(body.constitution);
    res.json({ ok: true, constitution: updated });
  });

  app.post("/admin/evolution/analyze", async (_req, res) => {
    const result = await gatewayRouter.runEvolutionAnalysis();
    res.json({ ok: true, ...result });
  });

  app.post("/admin/evolution/proposals/:id/approve", (req, res) => {
    const id = String(req.params.id ?? "").trim();
    try {
      const out = gatewayRouter.evolution.approveProposal(id);
      res.json({ ok: true, ...out });
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : "Failed to approve proposal");
    }
  });

  app.post("/admin/evolution/proposals/:id/reject", (req, res) => {
    const id = String(req.params.id ?? "").trim();
    try {
      const proposal = gatewayRouter.evolution.rejectProposal(id);
      res.json({ ok: true, proposal });
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : "Proposal not found");
    }
  });

  app.post("/admin/evolution/rollback/:snapshotId", (req, res) => {
    const snapshotId = String(req.params.snapshotId ?? "").trim();
    try {
      const snapshot = gatewayRouter.evolution.rollbackSnapshot(snapshotId);
      res.json({ ok: true, snapshotId: snapshot.id, proposalTitle: snapshot.proposalTitle });
    } catch (err) {
      throw new HttpError(404, err instanceof Error ? err.message : "Snapshot not found");
    }
  });

  app.post("/admin/security/rotate", (req, res) => {
    const body = (req.body ?? {}) as {
      rotateGatewayKey?: boolean;
      customGatewayKey?: string;
      newAdminPassword?: string;
    };

    let newGatewayKey = store.getGatewayApiKeyPlaintext();
    if (body.rotateGatewayKey) {
      newGatewayKey = body.customGatewayKey?.trim() || generateGatewayApiKey();
      store.update((draft) => {
        draft.auth.encryptedGatewayApiKey = encryptSecret(newGatewayKey);
      });
      store.appendLog("warning", "security", "gateway_key_rotated", "Gateway Bearer API key rotated");
    }

    if (body.newAdminPassword) {
      if (body.newAdminPassword.length < 8) {
        throw new HttpError(400, "New admin password must be at least 8 characters");
      }
      store.update((draft) => {
        draft.auth.adminPasswordHash = hashPassword(body.newAdminPassword!);
      });
      store.appendLog("warning", "security", "admin_password_changed", "Admin password updated");
    }

    res.json({ ok: true, gatewayApiKey: newGatewayKey });
  });

  app.get("/admin/backup", (_req, res) => {
    res.json(store.exportBackup());
  });

  app.post("/admin/restore", (req, res) => {
    const payload = req.body as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") {
      throw new HttpError(400, "Valid JSON backup object required");
    }
    store.restoreBackup(payload);
    store.appendLog("info", "gateway", "backup_restored", "Configuration restored from JSON backup");
    res.json({ ok: true });
  });
}
