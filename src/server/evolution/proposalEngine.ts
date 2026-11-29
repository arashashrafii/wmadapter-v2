import type { ResilienceManager } from "../resilience";
import {
  type EvolutionConfigSnapshot,
  type EvolutionConstitution,
  type EvolutionProposalRecord,
  type SelectorProfile,
  type StoreRepository,
  type TaskCategory,
  WEB_PROVIDER_IDS,
  type WebProviderId,
} from "../store";
import type { FitnessSnapshot, TelemetryCollector } from "./telemetryCollector";

export class EvolutionProposalEngine {
  private readonly store: StoreRepository;
  private readonly telemetry: TelemetryCollector;
  private readonly resilience?: ResilienceManager;

  constructor(store: StoreRepository, telemetry: TelemetryCollector, resilience?: ResilienceManager) {
    this.store = store;
    this.telemetry = telemetry;
    this.resilience = resilience;
  }

  async runReflectionAnalysis(
    invokeModel?: (modelId: string, prompt: string) => Promise<string | null>,
  ): Promise<{
    fitness: FitnessSnapshot;
    newProposals: EvolutionProposalRecord[];
    usedModel: string;
  }> {
    const data = this.store.get();
    const fitness = this.telemetry.computeFitness();
    const existingPendingTitles = new Set(
      data.evolutionProposals.filter((p) => p.status === "pending").map((p) => p.title),
    );
    const candidates: EvolutionProposalRecord[] = [];
    const nowIso = new Date().toISOString();

    let aiRationaleNote: string | null = null;
    const configuredModel = data.settings.evolutionModel || "gemini-4-hydrogen";
    let usedModel = "deterministic-heuristic-analyzer";

    if (invokeModel) {
      try {
        const prompt =
          `Summarize the top 1 operational bottleneck for an AI gateway with: ` +
          `fitness=${fitness.overallScore}/100, challenges=${fitness.metrics.challengeRatePct}%, ` +
          `429s=${fitness.metrics.rateLimit429Count}, malformedTools=${fitness.metrics.malformedToolCount}, ` +
          `medianLatencyMs=${fitness.metrics.medianLatencyMs}, safeApiShare=${fitness.metrics.safeApiSharePct}%. ` +
          `Keep response under 35 words.`;
        const out = await invokeModel(configuredModel, prompt);
        if (out && out.trim().length > 8) {
          aiRationaleNote = out.trim().slice(0, 260);
          usedModel = configuredModel;
        }
      } catch {
        // Gracefully fall back to deterministic telemetry analysis
      }
    }

    // Rule 1: Detect web provider challenge spikes -> Tier 1 config_tuning (increase jitter & reduce max turns)
    const challengedProviders = fitness.byProvider.filter((p) => p.challenges > 0);
    for (const cp of challengedProviders) {
      if (WEB_PROVIDER_IDS.includes(cp.providerId as WebProviderId)) {
        const wp = data.webProviders[cp.providerId as WebProviderId];
        const title = `Increase anti-bot jitter & tighten turn cap on ${wp.name}`;
        if (!existingPendingTitles.has(title) && wp.antiBot.minJitterMs < 6000) {
          const nextMin = Math.min(8000, wp.antiBot.minJitterMs + 1500);
          const nextMax = Math.min(14000, Math.max(nextMin + 2000, wp.antiBot.maxJitterMs + 2500));
          const nextTurns = Math.max(4, wp.antiBot.maxConsecutiveTurns - 3);
          candidates.push({
            id: `prop-${Date.now()}-antibot-${cp.providerId}`,
            createdAt: nowIso,
            tier: "config_tuning",
            title,
            summary:
              aiRationaleNote ??
              `${wp.name} triggered ${cp.challenges} anti-bot challenge(s) across ${cp.total} recent turns. Raising humanized turn jitter and tightening consecutive-turn cap reduces Cloudflare/Captcha triggers.`,
            evidence: [
              `${cp.providerId}: ${cp.challenges} challenge_triggered events out of ${cp.total} turns`,
              `Current jitter=${wp.antiBot.minJitterMs}..${wp.antiBot.maxJitterMs}ms, maxConsecutiveTurns=${wp.antiBot.maxConsecutiveTurns}`,
              `Target max challenge rate: <= ${data.evolutionConstitution.targets.maxChallengeRatePct}%`,
            ],
            beforeState: {
              providerId: wp.id,
              minJitterMs: wp.antiBot.minJitterMs,
              maxJitterMs: wp.antiBot.maxJitterMs,
              maxConsecutiveTurns: wp.antiBot.maxConsecutiveTurns,
            },
            afterState: {
              providerId: wp.id,
              minJitterMs: nextMin,
              maxJitterMs: nextMax,
              maxConsecutiveTurns: nextTurns,
            },
            predictedImpact: "+12% Anti-Bot Safety score · fewer session freezes",
            riskLevel: "low",
            status: "pending",
            patchPayload: {
              kind: "antibot",
              targetId: wp.id,
              patch: {
                minJitterMs: nextMin,
                maxJitterMs: nextMax,
                maxConsecutiveTurns: nextTurns,
              },
            },
            generatedByModel: usedModel,
          });
        }
      }
    }

    // Rule 2: Detect 429 or challenge spillover opportunity in coding/reasoning categories -> Tier 1 api-first-then-web
    const codingBucket = data.categories.coding;
    const minSafeShare = data.evolutionConstitution.targets.minSafeApiSharePct ?? 70;
    if (
      (fitness.metrics.rateLimit429Count > 0 ||
        fitness.metrics.challengeRatePct > data.evolutionConstitution.targets.maxChallengeRatePct ||
        fitness.metrics.safeApiSharePct < minSafeShare) &&
      codingBucket.policy !== "api-first-then-web"
    ) {
      const title = "Switch 'coding' bucket policy to api-first-then-web";
      if (!existingPendingTitles.has(title)) {
        candidates.push({
          id: `prop-${Date.now()}-cat-coding`,
          createdAt: nowIso,
          tier: "config_tuning",
          title,
          summary:
            `Prioritize tos:safe official free API pools (Gemini / Z.ai / NIM / Groq) for Coding & Tools before spilling over to browser-backed sessions.`,
          evidence: [
            `Current coding policy: ${codingBucket.policy}`,
            `Safe API share: ${fitness.metrics.safeApiSharePct}% (target >= ${minSafeShare}%) · Challenge rate: ${fitness.metrics.challengeRatePct}%`,
            `429 events observed: ${fitness.metrics.rateLimit429Count}`,
          ],
          beforeState: { category: "coding", policy: codingBucket.policy },
          afterState: { category: "coding", policy: "api-first-then-web" },
          predictedImpact: "+15% ToS Compliance & lower median coding latency",
          riskLevel: "low",
          status: "pending",
          patchPayload: {
            kind: "category_policy",
            targetId: "coding",
            patch: { policy: "api-first-then-web" },
          },
          generatedByModel: usedModel,
        });
      }
    }

    // Rule 3: Detect malformed tool calls -> Tier 1 prompt_tuning (webToolBridgePromptSuffix)
    if (
      fitness.metrics.malformedToolCount > 0 ||
      !data.settings.webToolBridgePromptSuffix.includes("valid RFC-8259 JSON")
    ) {
      const title = "Harden Web Tool-Calling JSON Bridge prompt suffix";
      if (!existingPendingTitles.has(title)) {
        const nextSuffix =
          "CRITICAL: Emit strictly valid RFC-8259 JSON inside <tool_call>...</tool_call> with double-quoted keys and no trailing commas or markdown fences.";
        candidates.push({
          id: `prop-${Date.now()}-prompt-tools`,
          createdAt: nowIso,
          tier: "prompt_tuning",
          title,
          summary:
            fitness.metrics.malformedToolCount > 0
              ? `Detected ${fitness.metrics.malformedToolCount} malformed tool call parse failure(s). Appending strict RFC-8259 JSON constraints to the Web Tool Bridge reduces syntax drift on web chat models.`
              : `Proactively enforce strict RFC-8259 JSON formatting in the Web Tool Bridge system instruction for browser-backed coding agents.`,
          evidence: [
            `Malformed tool calls: ${fitness.metrics.malformedToolCount}`,
            `Current tool success rate: ${fitness.metrics.toolSuccessPct}% (target >= ${data.evolutionConstitution.targets.minToolSuccessPct}%)`,
          ],
          beforeState: {
            webToolBridgePromptSuffix: data.settings.webToolBridgePromptSuffix || "(none)",
          },
          afterState: {
            webToolBridgePromptSuffix: nextSuffix,
          },
          predictedImpact: "+8% Tool-Call Formatting Accuracy across web models",
          riskLevel: "low",
          status: "pending",
          patchPayload: {
            kind: "prompt_suffix",
            patch: { webToolBridgePromptSuffix: nextSuffix },
          },
          generatedByModel: usedModel,
        });
      }
    }

    // Rule 4: Detect context trimming pressure on OpenCode/OpenClaw -> Tier 1 context_budget
    if (fitness.metrics.contextTrimmedCount > 0 && data.settings.contextBudgets.openclaw < 32000) {
      const title = "Expand OpenClaw context budget to reduce mid-loop truncation";
      if (!existingPendingTitles.has(title)) {
        const nextOpenClaw = Math.min(48000, data.settings.contextBudgets.openclaw + 8000);
        candidates.push({
          id: `prop-${Date.now()}-ctx-openclaw`,
          createdAt: nowIso,
          tier: "config_tuning",
          title,
          summary: `${fitness.metrics.contextTrimmedCount} recent request(s) hit client context-budget trimming. Increasing OpenClaw char cap preserves more tool history.`,
          evidence: [
            `Context-trimmed turns: ${fitness.metrics.contextTrimmedCount}`,
            `Current OpenClaw budget: ${data.settings.contextBudgets.openclaw} chars`,
          ],
          beforeState: { openclawBudgetChars: data.settings.contextBudgets.openclaw },
          afterState: { openclawBudgetChars: nextOpenClaw },
          predictedImpact: "Fewer lost tool declarations in multi-turn loops",
          riskLevel: "low",
          status: "pending",
          patchPayload: {
            kind: "context_budget",
            patch: { openclaw: nextOpenClaw },
          },
          generatedByModel: usedModel,
        });
      }
    }

    // Rule 5: Always offer a read-only Tier 2 code_patch draft if challenges or malformed tools exist (NEVER auto-applied)
    const tier2Title = "Read-only Code Patch Draft: Tolerant JSON tool-call extractor & Turnstile iframe probe";
    if (!existingPendingTitles.has(tier2Title)) {
      const unifiedDiff = [
        "--- a/src/server/providersV2.ts",
        "+++ b/src/server/providersV2.ts",
        "@@ -105,6 +105,11 @@ export function extractToolCallsFromText(text: string): ToolCall[] | null {",
        "   const match = /<tool_call>\\s*([\\s\\S]*?)\\s*<\\/tool_call>/i.exec(text);",
        "   if (!match) return null;",
        "+  // Strip optional markdown code fences emitted by web models",
        "+  const sanitized = match[1]",
        "+    .replace(/^```(?:json)?\\s*/i, \"\")",
        "+    .replace(/\\s*```$/i, \"\")",
        "+    .trim();",
        "   try {",
        "-    const parsed = JSON.parse(match[1]) as { name?: string; arguments?: unknown };",
        "+    const parsed = JSON.parse(sanitized) as { name?: string; arguments?: unknown };",
      ].join("\n");

      candidates.push({
        id: `prop-${Date.now()}-codepatch-extractor`,
        createdAt: nowIso,
        tier: "code_patch",
        title: tier2Title,
        summary:
          "Read-only patch suggestion stripping accidental ```json markdown fences inside <tool_call> tags. Never auto-executed — export diff for manual review and commit.",
        evidence: [
          `Observed ${fitness.metrics.malformedToolCount} malformed tool call(s) & ${fitness.metrics.totalEvents} total analyzed event(s)`,
          "Tier 2 enforcement: read-only unified diff export only",
        ],
        beforeState: { parser: "Direct JSON.parse(match[1])" },
        afterState: { parser: "Fence-stripped JSON.parse(sanitized)" },
        predictedImpact: "Eliminates fenced-JSON tool-call parse errors on web providers",
        riskLevel: "medium",
        status: "pending",
        unifiedDiff,
        generatedByModel: usedModel,
      });
    }

    if (candidates.length > 0) {
      this.store.update((draft) => {
        draft.evolutionProposals.unshift(...candidates);
        if (draft.evolutionProposals.length > 50) {
          draft.evolutionProposals.length = 50;
        }
      });
      this.store.appendLog(
        "info",
        "evolution",
        "evolution_analysis_completed",
        `Generated ${candidates.length} evolution proposal(s) via ${usedModel} (Fitness ${fitness.overallScore}/100)`,
      );
    }

    return { fitness, newProposals: candidates, usedModel };
  }

  approveProposal(proposalId: string): {
    proposal: EvolutionProposalRecord;
    snapshot: EvolutionConfigSnapshot;
  } {
    const data = this.store.get();
    const target = data.evolutionProposals.find((p) => p.id === proposalId);
    if (!target) {
      throw new Error(`Proposal not found: ${proposalId}`);
    }
    if (target.tier === "code_patch") {
      throw new Error(
        "Tier 2 code_patch proposals are strictly read-only and cannot be auto-applied. Use Export Diff instead.",
      );
    }
    if (target.status !== "pending") {
      throw new Error(`Proposal ${proposalId} is already ${target.status}`);
    }
    if (!target.patchPayload) {
      throw new Error("Proposal lacks an executable Tier 1 patchPayload");
    }

    // Create automatic rollback snapshot BEFORE applying
    const snapshot: EvolutionConfigSnapshot = {
      id: `snap-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      createdAt: new Date().toISOString(),
      proposalId: target.id,
      proposalTitle: target.title,
      settings: JSON.parse(JSON.stringify(data.settings)),
      categories: JSON.parse(JSON.stringify(data.categories)),
      webAntiBot: {
        deepseek_web: JSON.parse(JSON.stringify(data.webProviders.deepseek_web.antiBot)),
        qwen_web: JSON.parse(JSON.stringify(data.webProviders.qwen_web.antiBot)),
        ai_studio_web: JSON.parse(JSON.stringify(data.webProviders.ai_studio_web.antiBot)),
        z_ai_web: JSON.parse(JSON.stringify(data.webProviders.z_ai_web.antiBot)),
      },
      webSelectorProfiles: {
        deepseek_web: JSON.parse(JSON.stringify(data.webProviders.deepseek_web.selectorProfile)),
        qwen_web: JSON.parse(JSON.stringify(data.webProviders.qwen_web.selectorProfile)),
        ai_studio_web: JSON.parse(JSON.stringify(data.webProviders.ai_studio_web.selectorProfile)),
        z_ai_web: JSON.parse(JSON.stringify(data.webProviders.z_ai_web.selectorProfile)),
      },
    };

    let healedProviderId: WebProviderId | null = null;
    this.store.update((draft) => {
      draft.evolutionSnapshots.unshift(snapshot);
      if (draft.evolutionSnapshots.length > 20) {
        draft.evolutionSnapshots.length = 20;
      }

      const payload = target.patchPayload!;
      if (payload.kind === "antibot" && payload.targetId) {
        const wp = draft.webProviders[payload.targetId as WebProviderId];
        if (wp) {
          wp.antiBot = { ...wp.antiBot, ...(payload.patch as Partial<typeof wp.antiBot>) };
        }
      } else if (payload.kind === "category_policy" && payload.targetId) {
        const cat = draft.categories[payload.targetId as TaskCategory];
        if (cat && typeof payload.patch.policy === "string") {
          cat.policy = payload.patch.policy as typeof cat.policy;
        }
      } else if (payload.kind === "prompt_suffix") {
        if (typeof payload.patch.webToolBridgePromptSuffix === "string") {
          draft.settings.webToolBridgePromptSuffix = payload.patch.webToolBridgePromptSuffix;
        }
      } else if (payload.kind === "context_budget") {
        draft.settings.contextBudgets = {
          ...draft.settings.contextBudgets,
          ...(payload.patch as Partial<typeof draft.settings.contextBudgets>),
        };
      } else if (payload.kind === "challenge_policy") {
        if (
          payload.patch.challengePolicy === "spillover_first" ||
          payload.patch.challengePolicy === "hold_and_link"
        ) {
          draft.settings.challengePolicy = payload.patch.challengePolicy;
        }
      } else if (payload.kind === "selector_patch" && payload.targetId) {
        const wp = draft.webProviders[payload.targetId as WebProviderId];
        const nextSelectors = payload.patch.selectors as SelectorProfile["selectors"] | undefined;
        if (wp && nextSelectors) {
          wp.selectorProfile = {
            ...wp.selectorProfile,
            version: (wp.selectorProfile.version || 1) + 1,
            updatedAt: new Date().toISOString(),
            lastVerifiedAt: new Date().toISOString(),
            source: "healed",
            selectors: nextSelectors,
          };
          healedProviderId = wp.id;
        }
      }

      const rec = draft.evolutionProposals.find((p) => p.id === proposalId);
      if (rec) {
        rec.status = "applied";
        rec.resolvedAt = new Date().toISOString();
      }
    });

    if (healedProviderId && this.resilience) {
      this.resilience.resumeProvider(healedProviderId);
    }

    this.store.appendLog(
      "info",
      healedProviderId ?? "evolution",
      "proposal_approved_applied",
      `Creator approved & applied Tier 1 proposal: "${target.title}" (snapshot ${snapshot.id})`,
    );

    const updated = this.store.get().evolutionProposals.find((p) => p.id === proposalId)!;
    return { proposal: updated, snapshot };
  }

  rejectProposal(proposalId: string): EvolutionProposalRecord {
    let found: EvolutionProposalRecord | undefined;
    this.store.update((draft) => {
      found = draft.evolutionProposals.find((p) => p.id === proposalId);
      if (found) {
        found.status = "rejected";
        found.resolvedAt = new Date().toISOString();
      }
    });
    if (!found) {
      throw new Error(`Proposal not found: ${proposalId}`);
    }
    this.store.appendLog(
      "warning",
      "evolution",
      "proposal_rejected",
      `Creator rejected proposal: "${found.title}"`,
    );
    return found;
  }

  rollbackSnapshot(snapshotId: string): EvolutionConfigSnapshot {
    const snap = this.store.get().evolutionSnapshots.find((s) => s.id === snapshotId);
    if (!snap) {
      throw new Error(`Snapshot not found: ${snapshotId}`);
    }
    this.store.update((draft) => {
      draft.settings = JSON.parse(JSON.stringify(snap.settings));
      draft.categories = JSON.parse(JSON.stringify(snap.categories));
      for (const id of WEB_PROVIDER_IDS) {
        if (snap.webAntiBot[id]) {
          draft.webProviders[id].antiBot = JSON.parse(JSON.stringify(snap.webAntiBot[id]));
        }
        if (snap.webSelectorProfiles?.[id]) {
          draft.webProviders[id].selectorProfile = JSON.parse(
            JSON.stringify(snap.webSelectorProfiles[id]),
          );
        }
      }
    });
    this.store.appendLog(
      "warning",
      "evolution",
      "snapshot_rolled_back",
      `Rolled back configuration to snapshot ${snap.id} (prior to "${snap.proposalTitle}")`,
    );
    return snap;
  }

  updateConstitution(next: EvolutionConstitution): EvolutionConstitution {
    this.store.update((draft) => {
      draft.evolutionConstitution = {
        weights: {
          antiBotSafety: Number(next.weights.antiBotSafety) || 35,
          toolCallAccuracy: Number(next.weights.toolCallAccuracy) || 30,
          latencySpeed: Number(next.weights.latencySpeed) || 20,
          tosCompliance: Number(next.weights.tosCompliance) || 15,
        },
        targets: {
          maxChallengeRatePct: Number(next.targets.maxChallengeRatePct ?? 5),
          minToolSuccessPct: Number(next.targets.minToolSuccessPct ?? 95),
          targetMedianLatencyMs: Number(next.targets.targetMedianLatencyMs ?? 1500),
          minSafeApiSharePct: Number(next.targets.minSafeApiSharePct ?? 70),
        },
      };
    });
    this.store.appendLog(
      "info",
      "evolution",
      "constitution_updated",
      "Updated Goal & Fitness Constitution weights and targets",
    );
    return this.store.get().evolutionConstitution;
  }
}
