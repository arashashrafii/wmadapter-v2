import React, { useState } from "react";
import {
  Ban,
  Eye,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { InferenceJobRecord, JobStatus } from "../api/wmadapterClient";
import { HelpTip } from "./ui/HelpTip";
import { JobStatusBadge, formatDurationMs, formatTimestamp } from "./StatusBadge";

interface LiveQueuePageProps {
  jobs: InferenceJobRecord[];
  activeCount: number;
  queuedCount: number;
  onCancelJob: (jobId: string) => Promise<void>;
  onRefresh: () => void;
}

export const LiveQueuePage: React.FC<LiveQueuePageProps> = ({
  jobs,
  activeCount,
  queuedCount,
  onCancelJob,
  onRefresh,
}) => {
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | JobStatus>("all");
  const [search, setSearch] = useState("");
  const [inspectedJobId, setInspectedJobId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const filteredJobs = jobs.filter((job) => {
    if (statusFilter === "active") {
      if (!["queued", "running", "streaming_heartbeat", "awaiting_verification"].includes(job.status)) {
        return false;
      }
    } else if (statusFilter !== "all" && job.status !== statusFilter) {
      return false;
    }

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      return (
        job.id.toLowerCase().includes(q) ||
        (job.idempotencyKey ?? "").toLowerCase().includes(q) ||
        job.client.toLowerCase().includes(q) ||
        job.model.toLowerCase().includes(q) ||
        job.providerId.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const inspectedJob = jobs.find((j) => j.id === inspectedJobId) ?? null;

  const handleCancel = async (id: string) => {
    setCancellingId(id);
    try {
      await onCancelJob(id);
    } finally {
      setCancellingId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-slate-100">
              Live Queue &amp; Jobs
            </h1>
            <HelpTip title="Watching requests">
              Every request gets an id, a resolved model and a status. <strong>Queued</strong> and
              <strong>running</strong> are in flight; <strong>failed</strong> shows the exact provider
              error. Use this page when a client appears stuck.
            </HelpTip>
          </div>
          <p className="mt-1 text-sm text-slate-400">
            Real-time <code className="font-mono text-slate-300">inference_jobs</code> scheduler ·{" "}
            <span className="font-mono text-cyan-300 tabular-nums">{activeCount} running</span> ·{" "}
            <span className="font-mono text-amber-300 tabular-nums">{queuedCount} queued</span>
          </p>
        </div>
        <button
          type="button"
          onClick={onRefresh}
          className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RefreshCw className="h-3.5 w-3.5 text-slate-400" />
          Sync Queue
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#111827] px-4 py-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { id: "all", label: "All Jobs" },
            { id: "active", label: "In-Flight / Queued" },
            { id: "streaming_heartbeat", label: "Streaming Heartbeat" },
            { id: "awaiting_verification", label: "Awaiting Verify" },
            { id: "completed", label: "Completed" },
            { id: "failed", label: "Failed" },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id as typeof statusFilter)}
              className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                statusFilter === tab.id
                  ? "bg-blue-600 text-white"
                  : "text-slate-300 hover:bg-slate-800"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative min-w-[230px]">
          <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter key, client, or model..."
            className="w-full rounded border border-slate-700 bg-[#0B101B] py-1.5 pl-8 pr-3 text-xs text-slate-200 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
          />
        </div>
      </div>

      {/* Jobs Table */}
      <div className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-slate-800 text-[11px] font-medium uppercase tracking-wider text-slate-400">
                <th className="px-4 py-3">Job &amp; Idempotency Key</th>
                <th className="px-4 py-3">Client</th>
                <th className="px-4 py-3">Model / Route</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Context Budget</th>
                <th className="px-4 py-3 text-right">Elapsed</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/70">
              {filteredJobs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-400">
                    No matching inference jobs found.
                  </td>
                </tr>
              ) : (
                filteredJobs.map((job) => {
                  const canCancel = [
                    "queued",
                    "running",
                    "streaming_heartbeat",
                    "awaiting_verification",
                  ].includes(job.status);
                  return (
                    <tr key={job.id} className="hover:bg-slate-900/50">
                      <td className="px-4 py-3">
                        <div className="font-mono text-xs font-medium text-slate-200">
                          {job.id}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                          key: {job.idempotencyKey ?? "—"}
                        </div>
                      </td>
                      <td className="px-4 py-3 font-medium text-slate-200 whitespace-nowrap">
                        {job.client}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-mono text-xs text-cyan-300">
                          {job.model}
                          {job.resolvedModel && job.resolvedModel !== job.model
                            ? ` → ${job.resolvedModel}`
                            : ""}
                        </div>
                        <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                          via {job.providerId}
                          {job.taskCategory ? ` · ${job.taskCategory}` : ""}
                          {job.distributionPolicy ? ` (${job.distributionPolicy})` : ""}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <JobStatusBadge
                          status={job.status}
                          heartbeatCount={job.heartbeatCount}
                        />
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-[11px] tabular-nums">
                        <span className="text-slate-200">
                          {job.promptChars.toLocaleString()} ch
                        </span>
                        {job.truncatedChars > 0 ? (
                          <div className="text-amber-300">-{job.truncatedChars.toLocaleString()} trimmed</div>
                        ) : job.contextBudgetChars ? (
                          <div className="text-slate-500">
                            / {job.contextBudgetChars.toLocaleString()}
                          </div>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-slate-200 tabular-nums">
                        {formatDurationMs(job.elapsedMs)}
                        <div className="mt-0.5 text-[11px] text-slate-500">
                          {formatTimestamp(job.createdAt)}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <div className="inline-flex items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setInspectedJobId(job.id)}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                          >
                            <Eye className="h-3 w-3 text-blue-400" />
                            Inspect
                          </button>
                          {canCancel && (
                            <button
                              type="button"
                              disabled={cancellingId === job.id}
                              onClick={() => void handleCancel(job.id)}
                              className="inline-flex items-center gap-1 rounded border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                            >
                              <Ban className="h-3 w-3" />
                              Cancel
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Job Inspection Slide-Over Drawer */}
      {inspectedJob && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/70">
          <div className="flex h-full w-full max-w-lg flex-col border-l border-slate-800 bg-[#0F172A] shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
              <div>
                <div className="flex items-center gap-2">
                  <code className="font-mono text-sm font-semibold text-slate-100">
                    {inspectedJob.id}
                  </code>
                  <JobStatusBadge
                    status={inspectedJob.status}
                    heartbeatCount={inspectedJob.heartbeatCount}
                  />
                </div>
                <div className="mt-1 font-mono text-xs text-slate-400">
                  {inspectedJob.client} → {inspectedJob.model}
                  {inspectedJob.resolvedModel ? ` / ${inspectedJob.resolvedModel}` : ""} (
                  {inspectedJob.providerId})
                </div>
                {inspectedJob.taskCategory && (
                  <div className="mt-1 font-mono text-[11px] text-cyan-300">
                    Category: {inspectedJob.taskCategory}
                    {inspectedJob.classificationReason
                      ? ` (${inspectedJob.classificationReason})`
                      : ""}
                    {inspectedJob.distributionPolicy
                      ? ` · ${inspectedJob.distributionPolicy}`
                      : ""}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setInspectedJobId(null)}
                className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
              {/* Buffered Response Timing Breakdown */}
              <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 space-y-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Buffered Response Timing
                </div>
                <div className="grid grid-cols-2 gap-3 font-mono tabular-nums">
                  <div className="rounded border border-slate-800 bg-[#0B101B] p-2.5">
                    <div className="text-[11px] text-slate-400">Queue Wait</div>
                    <div className="mt-1 text-sm font-semibold text-slate-100">
                      {formatDurationMs(inspectedJob.queueWaitMs)}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#0B101B] p-2.5">
                    <div className="text-[11px] text-slate-400">Time to First Byte</div>
                    <div className="mt-1 text-sm font-semibold text-cyan-300">
                      {inspectedJob.ttfbMs !== null ? formatDurationMs(inspectedJob.ttfbMs) : "Pending"}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#0B101B] p-2.5">
                    <div className="text-[11px] text-slate-400">Total Elapsed</div>
                    <div className="mt-1 text-sm font-semibold text-slate-100">
                      {formatDurationMs(inspectedJob.elapsedMs)}
                    </div>
                  </div>
                  <div className="rounded border border-slate-800 bg-[#0B101B] p-2.5">
                    <div className="text-[11px] text-slate-400">SSE Heartbeats Sent</div>
                    <div className="mt-1 text-sm font-semibold text-slate-100">
                      {inspectedJob.heartbeatCount} pulses
                    </div>
                  </div>
                </div>
              </div>

              {/* Context Budget Usage */}
              <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Context Budget Compaction
                  </span>
                  <span className="font-mono text-slate-200 tabular-nums">
                    {inspectedJob.promptChars.toLocaleString()}
                    {inspectedJob.contextBudgetChars
                      ? ` / ${inspectedJob.contextBudgetChars.toLocaleString()} chars`
                      : " chars"}
                  </span>
                </div>
                {inspectedJob.contextBudgetChars && (
                  <div className="h-2 w-full rounded bg-slate-800">
                    <div
                      className={`h-2 rounded ${
                        inspectedJob.truncatedChars > 0 ? "bg-amber-400" : "bg-blue-500"
                      }`}
                      style={{
                        width: `${Math.min(
                          100,
                          Math.round(
                            (inspectedJob.promptChars / inspectedJob.contextBudgetChars) * 100,
                          ),
                        )}%`,
                      }}
                    />
                  </div>
                )}
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>Idempotency-Key: {inspectedJob.idempotencyKey ?? "None"}</span>
                  {inspectedJob.truncatedChars > 0 && (
                    <span className="font-mono text-amber-300">
                      {inspectedJob.truncatedChars.toLocaleString()} chars trimmed
                    </span>
                  )}
                </div>
              </div>

              {/* Prompt Preview */}
              <div className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                  Truncated Prompt Preview
                </div>
                <pre className="whitespace-pre-wrap rounded-lg border border-slate-800 bg-[#0B101B] p-3.5 font-mono text-xs leading-relaxed text-slate-200">
                  {inspectedJob.promptPreview}
                </pre>
              </div>

              {inspectedJob.responsePreview && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Buffered Response Preview
                  </div>
                  <pre className="whitespace-pre-wrap rounded-lg border border-slate-800 bg-[#0B101B] p-3.5 font-mono text-xs leading-relaxed text-emerald-300">
                    {inspectedJob.responsePreview}
                  </pre>
                </div>
              )}

              {inspectedJob.errorMessage && (
                <div className="rounded-lg border border-rose-500/35 bg-rose-950/30 p-3.5 font-mono text-xs text-rose-200">
                  {inspectedJob.errorMessage}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
