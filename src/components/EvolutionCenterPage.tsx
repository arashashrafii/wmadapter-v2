import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileDiff,
  History,
  Play,
  RotateCcw,
  Save,
  ShieldCheck,
  Sparkles,
  XCircle,
} from "lucide-react";
import {
  type EvolutionConstitution,
  type EvolutionProposalRecord,
  type EvolutionStateResponse,
  type WMAdapterSettings,
  wmadapterClient,
} from "../api/wmadapterClient";
import { ManualVerificationLink } from "./ManualVerificationLink";
import { HelpTip } from "./ui/HelpTip";
import { formatTimestamp } from "./StatusBadge";

interface EvolutionCenterPageProps {
  settings: WMAdapterSettings | null;
  onSaveSettings: (next: WMAdapterSettings) => Promise<void>;
  onRefreshParent: () => Promise<void>;
  onNotify: (kind: "ok" | "warn" | "err", text: string) => void;
}

export const EvolutionCenterPage: React.FC<EvolutionCenterPageProps> = ({
  settings,
  onSaveSettings,
  onRefreshParent,
  onNotify,
}) => {
  const [state, setState] = useState<EvolutionStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [analyzing, setAnalyzing] = useState(false);
  const [savingConst, setSavingConst] = useState(false);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [busySnapshotId, setBusySnapshotId] = useState<string | null>(null);
  const [proposalFilter, setProposalFilter] = useState<"pending" | "history">("pending");
  const [copiedDiffId, setCopiedDiffId] = useState<string | null>(null);
  const [draftConst, setDraftConst] = useState<EvolutionConstitution | null>(null);

  const loadEvolution = useCallback(async () => {
    try {
      const data = await wmadapterClient.getEvolutionState();
      setState(data);
      setDraftConst((prev) => prev ?? JSON.parse(JSON.stringify(data.constitution)));
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to load Evolution Center");
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadEvolution();
  }, [loadEvolution]);

  const handleSaveConstitution = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftConst) return;
    setSavingConst(true);
    try {
      const res = await wmadapterClient.updateConstitution(draftConst);
      setDraftConst(res.constitution);
      onNotify("ok", "Updated Goal & Fitness Constitution weights and targets");
      await loadEvolution();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to save constitution");
    } finally {
      setSavingConst(false);
    }
  };

  const handleAnalyze = async () => {
    setAnalyzing(true);
    try {
      const res = await wmadapterClient.runEvolutionAnalysis();
      onNotify(
        "ok",
        res.newProposals.length > 0
          ? `Generated ${res.newProposals.length} proposal(s) via ${res.usedModel}`
          : `Analysis complete (${res.usedModel}) — no new optimization bottlenecks found`,
      );
      await loadEvolution();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Reflection analysis failed");
    } finally {
      setAnalyzing(false);
    }
  };

  const handleApprove = async (p: EvolutionProposalRecord) => {
    setBusyProposalId(p.id);
    try {
      await wmadapterClient.approveProposal(p.id);
      onNotify("ok", `Applied Tier 1 change "${p.title}" with rollback snapshot`);
      await Promise.all([loadEvolution(), onRefreshParent()]);
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to approve proposal");
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleReject = async (p: EvolutionProposalRecord) => {
    setBusyProposalId(p.id);
    try {
      await wmadapterClient.rejectProposal(p.id);
      onNotify("warn", `Rejected proposal "${p.title}"`);
      await loadEvolution();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to reject proposal");
    } finally {
      setBusyProposalId(null);
    }
  };

  const handleRollback = async (snapshotId: string) => {
    setBusySnapshotId(snapshotId);
    try {
      const res = await wmadapterClient.rollbackSnapshot(snapshotId);
      onNotify("warn", `Rolled back config prior to "${res.proposalTitle}"`);
      await Promise.all([loadEvolution(), onRefreshParent()]);
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Rollback failed");
    } finally {
      setBusySnapshotId(null);
    }
  };

  const handleCopyDiff = async (p: EvolutionProposalRecord) => {
    if (!p.unifiedDiff) return;
    try {
      await navigator.clipboard.writeText(p.unifiedDiff);
      setCopiedDiffId(p.id);
      window.setTimeout(() => setCopiedDiffId(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDownloadDiff = (p: EvolutionProposalRecord) => {
    if (!p.unifiedDiff) return;
    const blob = new Blob([p.unifiedDiff + "\n"], { type: "text/x-diff" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${p.id}.patch`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const [savingHealMode, setSavingHealMode] = useState(false);

  const handleChangeHealMode = async (mode: "require_approval" | "auto_apply_verified") => {
    if (!settings || settings.selectorHealMode === mode) return;
    setSavingHealMode(true);
    try {
      await onSaveSettings({ ...settings, selectorHealMode: mode });
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to update selector heal mode");
    } finally {
      setSavingHealMode(false);
    }
  };

  if (loading || !state || !draftConst) {
    return (
      <div className="py-16 text-center font-mono text-xs text-slate-400">
        Loading Evolution Telemetry &amp; Proposals...
      </div>
    );
  }

  const { fitness, proposals, snapshots, activeChallengeHolds } = state;
  const visibleProposals = proposals.filter((p) =>
    proposalFilter === "pending" ? p.status === "pending" : p.status !== "pending",
  );
  const healMode = settings?.selectorHealMode ?? "require_approval";

  const subScoreRows = [
    { label: "Anti-Bot Safety", value: fitness.subScores.antiBotSafety, color: "bg-emerald-400" },
    { label: "Tool-Call Accuracy", value: fitness.subScores.toolCallAccuracy, color: "bg-cyan-400" },
    { label: "Latency Speed", value: fitness.subScores.latencySpeed, color: "bg-blue-400" },
    { label: "ToS Compliance", value: fitness.subScores.tosCompliance, color: "bg-amber-400" },
  ];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-slate-100">
              Goal-Driven Evolution Center
            </h1>
            <HelpTip title="Advanced tuning">
              Optional self-tuning: scores the gateway, proposes selector or pacing changes and
              stores a rollback snapshot. Nothing is applied without your approval — you can ignore
              this page entirely.
            </HelpTip>
          </div>
          <p className="mt-1 text-sm text-slate-400">
            Telemetry-driven optimization &amp; self-healing DOM selector proposals with rollback snapshots and read-only Tier 2 diff exports.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="inline-flex items-center rounded-md border border-slate-800 bg-[#111827] p-1 text-xs">
            <span className="px-2 text-[11px] text-slate-400 whitespace-nowrap">Selector Heal:</span>
            <button
              type="button"
              disabled={savingHealMode}
              onClick={() => void handleChangeHealMode("require_approval")}
              className={`rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap cursor-pointer ${
                healMode === "require_approval"
                  ? "bg-blue-600 text-white"
                  : "text-slate-300 hover:text-slate-100"
              }`}
            >
              Require Approval
            </button>
            <button
              type="button"
              disabled={savingHealMode}
              onClick={() => void handleChangeHealMode("auto_apply_verified")}
              className={`rounded px-2.5 py-1 text-[11px] font-medium whitespace-nowrap cursor-pointer ${
                healMode === "auto_apply_verified"
                  ? "bg-emerald-600 text-white"
                  : "text-slate-300 hover:text-slate-100"
              }`}
            >
              Auto-Apply Verified
            </button>
          </div>

          <button
            type="button"
            disabled={analyzing}
            onClick={() => void handleAnalyze()}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Sparkles className="h-3.5 w-3.5" />
            {analyzing ? "Analyzing Telemetry..." : "Run Reflection Analysis"}
          </button>
        </div>
      </div>

      {/* Active Challenge Holds Notice (if any) */}
      {activeChallengeHolds.length > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-950/25 p-4 space-y-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-amber-200">
            <AlertTriangle className="h-4 w-4 text-amber-400" />
            {activeChallengeHolds.length} Stream(s) Holding for Human Challenge Verification
          </div>
          <div className="space-y-1.5">
            {activeChallengeHolds.map((h) => (
              <div
                key={h.jti}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/25 bg-[#0B101B] px-3 py-2 font-mono text-xs"
              >
                <span className="text-slate-200">
                  {h.providerName} · {h.challengeType} · {h.expiresInSeconds}s left
                </span>
                <ManualVerificationLink
                  url={h.challengeUrl}
                  label="Open Verification Link"
                  className="text-cyan-300 underline hover:text-cyan-200"
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Row 1: Overall Fitness + Constitution */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Overall Fitness Card */}
        <div className="lg:col-span-5 rounded-lg border border-slate-800 bg-[#111827] p-5 flex flex-col justify-between space-y-5">
          {!fitness.hasData ? (
            <div className="flex flex-col justify-between h-full space-y-4">
              <div>
                <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Goal Fitness Score
                </div>
                <div className="mt-3 rounded-md border border-dashed border-slate-700 bg-[#0B101B] p-5 space-y-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-slate-200">
                    <Activity className="h-4 w-4 text-cyan-400" />
                    Awaiting Gateway Telemetry
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    No inference requests have been recorded since initialization. Run requests through{" "}
                    <code className="font-mono text-cyan-300">/v1/chat/completions</code> or Clients Hub Playground to compute real Anti-Bot, Tool-Call, Latency, and ToS fitness scores.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={analyzing}
                onClick={() => void handleAnalyze()}
                className="inline-flex items-center justify-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
              >
                <Play className="h-3.5 w-3.5 text-blue-400" />
                Run Baseline Inspection
              </button>
            </div>
          ) : (
            <>
              <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
                <div>
                  <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Overall Goal Fitness
                  </div>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="font-mono text-3xl font-bold text-slate-100 tabular-nums">
                      {fitness.overallScore}
                    </span>
                    <span className="font-mono text-xs text-slate-400">/ 100</span>
                  </div>
                </div>
                <div className="text-right font-mono text-xs text-slate-400 tabular-nums space-y-0.5">
                  <div>{fitness.metrics.totalEvents} events</div>
                  <div className="text-emerald-300">{fitness.metrics.successRatePct}% success</div>
                  <div>{fitness.metrics.medianLatencyMs}ms median</div>
                </div>
              </div>

              <div className="space-y-3">
                {subScoreRows.map((row) => (
                  <div key={row.label} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-300">{row.label}</span>
                      <span className="font-mono text-slate-200 tabular-nums">{row.value}/100</span>
                    </div>
                    <div className="h-1.5 w-full rounded bg-slate-800">
                      <div
                        className={`h-1.5 rounded ${row.color}`}
                        style={{ width: `${Math.min(100, Math.max(0, row.value))}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-3 gap-2 border-t border-slate-800 pt-3 font-mono text-[11px] tabular-nums">
                <div>
                  <div className="text-slate-500">Challenges</div>
                  <div className="text-amber-300">{fitness.metrics.challengeRatePct}%</div>
                </div>
                <div>
                  <div className="text-slate-500">HTTP 429s</div>
                  <div className="text-slate-200">{fitness.metrics.rateLimit429Count}</div>
                </div>
                <div>
                  <div className="text-slate-500">Safe API Share</div>
                  <div className="text-emerald-300">{fitness.metrics.safeApiSharePct}%</div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Editable Constitution Card */}
        <form
          onSubmit={(e) => void handleSaveConstitution(e)}
          className="lg:col-span-7 rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Goal &amp; Fitness Constitution
              </h2>
              <p className="text-xs text-slate-400">
                Adjust objective weights and KPI thresholds used by the reflection analyzer.
              </p>
            </div>
            <button
              type="submit"
              disabled={savingConst}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Save className="h-3.5 w-3.5 text-blue-400" />
              {savingConst ? "Saving..." : "Save Constitution"}
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Objective Weights
              </div>
              {(
                [
                  ["antiBotSafety", "Anti-Bot Safety Weight"],
                  ["toolCallAccuracy", "Tool-Call Accuracy Weight"],
                  ["latencySpeed", "Latency Speed Weight"],
                  ["tosCompliance", "ToS Compliance Weight"],
                ] as const
              ).map(([key, label]) => (
                <div key={key} className="flex items-center justify-between gap-3">
                  <label className="text-xs text-slate-300">{label}</label>
                  <input
                    type="number"
                    min={0}
                    max={100}
                    value={draftConst.weights[key]}
                    onChange={(e) =>
                      setDraftConst({
                        ...draftConst,
                        weights: { ...draftConst.weights, [key]: Number(e.target.value) },
                      })
                    }
                    className="w-20 rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1 text-right font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
              ))}
            </div>

            <div className="space-y-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                KPI Targets
              </div>
              {(
                [
                  ["maxChallengeRatePct", "Max Challenge Rate (%)"],
                  ["minToolSuccessPct", "Min Tool Success (%)"],
                  ["targetMedianLatencyMs", "Target Median Latency (ms)"],
                  ["minSafeApiSharePct", "Min Safe API Share (%)"],
                ] as const
              ).map(([key, label]) => (
                <div key={key} className="flex items-center justify-between gap-3">
                  <label className="text-xs text-slate-300">{label}</label>
                  <input
                    type="number"
                    min={0}
                    value={draftConst.targets[key]}
                    onChange={(e) =>
                      setDraftConst({
                        ...draftConst,
                        targets: { ...draftConst.targets, [key]: Number(e.target.value) },
                      })
                    }
                    className="w-24 rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1 text-right font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
              ))}
            </div>
          </div>
        </form>
      </div>

      {/* Proposals Section */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="h-4 w-4 text-blue-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              Optimization Proposals (Creator Approval Required)
            </h2>
          </div>

          <div className="inline-flex rounded-md border border-slate-800 bg-[#111827] p-1">
            <button
              type="button"
              onClick={() => setProposalFilter("pending")}
              className={`rounded px-3 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                proposalFilter === "pending"
                  ? "bg-blue-600 text-white"
                  : "text-slate-300 hover:text-slate-100"
              }`}
            >
              Pending Review ({proposals.filter((p) => p.status === "pending").length})
            </button>
            <button
              type="button"
              onClick={() => setProposalFilter("history")}
              className={`rounded px-3 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                proposalFilter === "history"
                  ? "bg-blue-600 text-white"
                  : "text-slate-300 hover:text-slate-100"
              }`}
            >
              Applied &amp; Rejected ({proposals.filter((p) => p.status !== "pending").length})
            </button>
          </div>
        </div>

        {visibleProposals.length === 0 ? (
          <div className="rounded-lg border border-slate-800 bg-[#111827] p-8 text-center text-xs text-slate-400">
            {proposalFilter === "pending"
              ? 'No pending optimization proposals. Click "Run Reflection Analysis" after sending traffic to generate recommendations.'
              : "No approved or rejected proposal history yet."}
          </div>
        ) : (
          <div className="space-y-4">
            {visibleProposals.map((p) => {
              const isTier2 = p.tier === "code_patch";
              const isBusy = busyProposalId === p.id;
              return (
                <div
                  key={p.id}
                  className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-100">{p.title}</h3>
                        <span
                          className={`font-mono text-[11px] font-medium ${
                            isTier2
                              ? "text-amber-300"
                              : p.tier === "selector_patch"
                                ? "text-orange-300"
                                : "text-cyan-300"
                          }`}
                        >
                          {isTier2
                            ? "Tier 2 · Read-Only Code Patch"
                            : p.tier === "selector_patch"
                              ? "Tier 1 · Selector Patch"
                              : `Tier 1 · ${p.tier}`}
                        </span>
                        <span
                          className={`font-mono text-[11px] ${
                            p.riskLevel === "low"
                              ? "text-emerald-400"
                              : p.riskLevel === "medium"
                                ? "text-amber-300"
                                : "text-rose-400"
                          }`}
                        >
                          risk: {p.riskLevel}
                        </span>
                      </div>
                      <p className="text-xs text-slate-300 leading-relaxed">{p.summary}</p>
                    </div>

                    <div className="text-right font-mono text-[11px] text-slate-400 shrink-0">
                      <div>{formatTimestamp(p.createdAt)}</div>
                      <div className="text-emerald-300">{p.predictedImpact}</div>
                    </div>
                  </div>

                  {/* Evidence */}
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                      Telemetry Evidence
                    </div>
                    <ul className="space-y-1 text-xs text-slate-300">
                      {p.evidence.map((ev, i) => (
                        <li key={i} className="font-mono text-[11px] text-slate-300">
                          • {ev}
                        </li>
                      ))}
                    </ul>
                  </div>

                  {/* Before / After Diff or Tier 2 Unified Diff */}
                  {p.unifiedDiff ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-[11px] text-slate-400">
                        <span className="inline-flex items-center gap-1.5 font-semibold uppercase tracking-wider">
                          <FileDiff className="h-3.5 w-3.5 text-amber-400" />
                          Read-Only Unified Diff (Manual Review Required)
                        </span>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCopyDiff(p)}
                            className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300 cursor-pointer"
                          >
                            {copiedDiffId === p.id ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-400" />
                                Copied
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" />
                                Copy Diff
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownloadDiff(p)}
                            className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300 cursor-pointer"
                          >
                            <Download className="h-3 w-3" />
                            Export .patch
                          </button>
                        </div>
                      </div>
                      <pre className="overflow-x-auto rounded border border-slate-800 bg-[#0B101B] p-3 font-mono text-[11px] leading-relaxed text-slate-200">
                        {p.unifiedDiff}
                      </pre>
                    </div>
                  ) : p.tier === "selector_patch" ? (
                    <div className="space-y-2">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        Selector Chain Diff (Old vs. Proposed)
                      </div>
                      <div className="space-y-2">
                        {Array.from(
                          new Set([...Object.keys(p.beforeState ?? {}), ...Object.keys(p.afterState ?? {})]),
                        ).map((slot) => {
                          const oldList = Array.isArray(p.beforeState?.[slot])
                            ? (p.beforeState[slot] as string[])
                            : [];
                          const newList = Array.isArray(p.afterState?.[slot])
                            ? (p.afterState[slot] as string[])
                            : [];
                          const changed = JSON.stringify(oldList) !== JSON.stringify(newList);
                          return (
                            <div
                              key={slot}
                              className={`rounded border p-2.5 space-y-1.5 ${
                                changed
                                  ? "border-orange-500/35 bg-[#0B101B]"
                                  : "border-slate-800/80 bg-[#0B101B]/60 opacity-75"
                              }`}
                            >
                              <div className="flex items-center justify-between font-mono text-[11px]">
                                <span className="text-cyan-300 font-semibold">{slot}</span>
                                <span className={changed ? "text-orange-300" : "text-slate-500"}>
                                  {changed ? "MODIFIED" : "UNCHANGED"}
                                </span>
                              </div>
                              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 font-mono text-[11px]">
                                <div className="rounded border border-slate-800 bg-[#080B12] p-2">
                                  <div className="text-[10px] uppercase text-slate-500 mb-1">Old Chain</div>
                                  {oldList.map((s, idx) => (
                                    <div key={idx} className="text-rose-300/90 break-all">
                                      - {s}
                                    </div>
                                  ))}
                                </div>
                                <div className="rounded border border-slate-800 bg-[#080B12] p-2">
                                  <div className="text-[10px] uppercase text-slate-500 mb-1">New Chain</div>
                                  {newList.map((s, idx) => (
                                    <div key={idx} className="text-emerald-300 break-all">
                                      + {s}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="rounded border border-slate-800 bg-[#0B101B] p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                          Before
                        </div>
                        <pre className="overflow-x-auto font-mono text-[11px] text-rose-300">
                          {JSON.stringify(p.beforeState, null, 2)}
                        </pre>
                      </div>
                      <div className="rounded border border-slate-800 bg-[#0B101B] p-3">
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                          After (Proposed)
                        </div>
                        <pre className="overflow-x-auto font-mono text-[11px] text-emerald-300">
                          {JSON.stringify(p.afterState, null, 2)}
                        </pre>
                      </div>
                    </div>
                  )}

                  {p.selectorVerification && p.selectorVerification.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                        Live Selector Verification (controls unique · response regions observed)
                      </div>
                      <p className="text-[11px] text-slate-500">
                        Enabled is diagnostic state. An idle Send button may be disabled while its visible selector is valid.
                      </p>
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {p.selectorVerification.map((v) => (
                          <div
                            key={v.slot}
                            className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-1.5 font-mono text-[11px]"
                          >
                            <span className="flex items-center gap-1.5 truncate text-slate-200">
                              {v.observationStatus === "not_observed" ? (
                                <span className="w-3.5 text-center text-slate-500 shrink-0">—</span>
                              ) : v.passed ? (
                                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                              ) : (
                                <XCircle className="h-3.5 w-3.5 text-rose-400 shrink-0" />
                              )}
                              <span className="text-cyan-300">{v.slot}</span>: {v.selector}
                            </span>
                            <span
                              className={`shrink-0 tabular-nums ${
                                v.observationStatus === "not_observed"
                                  ? "text-slate-400"
                                  : v.passed
                                    ? "text-emerald-400"
                                    : "text-rose-400"
                              }`}
                            >
                              cnt={v.matchedCount} · {v.visible ? "vis" : "hid"} · {v.enabled ? "en" : "dis"} ·{" "}
                              {v.observationStatus === "not_observed"
                                ? "NOT OBSERVED"
                                : v.passed
                                  ? "PASS"
                                  : "FAIL"}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Footer Actions */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-3">
                    <span className="font-mono text-[11px] text-slate-500">
                      Analyzer: {p.generatedByModel ?? "deterministic-heuristic-analyzer"} · Status:{" "}
                      <span className="text-slate-300">{p.status.toUpperCase()}</span>
                    </span>

                    {p.status === "pending" && (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => void handleReject(p)}
                          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-300 hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <XCircle className="h-3.5 w-3.5" />
                          Reject
                        </button>
                        {!isTier2 && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleApprove(p)}
                            className="inline-flex items-center gap-1.5 rounded bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {isBusy ? "Applying..." : "Approve & Apply"}
                          </button>
                        )}
                      </div>
                    )}

                    {p.status === "applied" && (() => {
                      const matchedSnap = snapshots.find((s) => s.proposalId === p.id);
                      if (!matchedSnap) return null;
                      return (
                        <button
                          type="button"
                          disabled={busySnapshotId === matchedSnap.id}
                          onClick={() => void handleRollback(matchedSnap.id)}
                          className="inline-flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                          {busySnapshotId === matchedSnap.id ? "Rolling back..." : "1-Click Rollback"}
                        </button>
                      );
                    })()}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Rollback Snapshots */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-3">
        <div className="flex items-center gap-2 border-b border-slate-800 pb-2.5">
          <History className="h-4 w-4 text-cyan-400" />
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Versioned Config Snapshots ({snapshots.length})
          </h2>
        </div>

        {snapshots.length === 0 ? (
          <div className="text-xs text-slate-500">
            Automatic snapshots are recorded before every approved Tier 1 proposal.
          </div>
        ) : (
          <div className="divide-y divide-slate-800/80">
            {snapshots.map((snap) => (
              <div
                key={snap.id}
                className="flex flex-wrap items-center justify-between gap-3 py-2.5 text-xs"
              >
                <div>
                  <div className="font-medium text-slate-200">{snap.proposalTitle}</div>
                  <div className="font-mono text-[11px] text-slate-500">
                    {snap.id} · {formatTimestamp(snap.createdAt)}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busySnapshotId === snap.id}
                  onClick={() => void handleRollback(snap.id)}
                  className="inline-flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  {busySnapshotId === snap.id ? "Rolling back..." : "Rollback to This State"}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
