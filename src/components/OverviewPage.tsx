import React, { useState } from "react";
import {
  Activity,
  AlertTriangle,
  Clock,
  ExternalLink,
  Layers,
  RefreshCw,
  Server,
  ShieldAlert,
  Sparkles,
  Stethoscope,
  Wrench,
  Zap,
} from "lucide-react";
import type {
  AdminOverviewResponse,
  AdminProvider,
  DistributionStatsResponse,
  ProviderActionType,
} from "../api/wmadapterClient";
import {
  CircuitBreakerBadge,
  ProviderStateBadge,
  TosClassTag,
  formatUptime,
} from "./StatusBadge";

interface OverviewPageProps {
  overview: AdminOverviewResponse | null;
  distributionStats: DistributionStatsResponse | null;
  loading: boolean;
  busyProviderId: string | null;
  onProviderAction: (providerId: string, action: ProviderActionType) => Promise<void>;
  onOpenRemoteAuth: (provider: AdminProvider) => void;
  onNavigate: (tab: "overview" | "providers" | "routing" | "jobs" | "clients" | "evolution" | "logs") => void;
  onRefresh: () => void;
}

export const OverviewPage: React.FC<OverviewPageProps> = ({
  overview,
  distributionStats,
  loading,
  busyProviderId,
  onProviderAction,
  onOpenRemoteAuth,
  onNavigate,
  onRefresh,
}) => {
  const [hoveredBarIndex, setHoveredBarIndex] = useState<number | null>(null);

  if (!overview) {
    return (
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-8 text-center text-sm text-slate-400">
        {loading ? "Loading WMAdapter v2 telemetry..." : "No gateway telemetry available."}
      </div>
    );
  }

  const challengedProviders = overview.providers.filter(
    (p) => p.state === "CHALLENGE_PAUSED" || (p.kind === "browser_session" && p.state === "NEEDS_AUTH"),
  );
  const domDriftProviders = overview.providers.filter((p) => p.state === "DOM_DRIFT");

  const maxTraffic = Math.max(1, ...overview.hourlyTraffic.map((p) => p.requests));
  const maxLatency = Math.max(1, ...overview.hourlyTraffic.map((p) => p.avgLatencyMs));
  const chartW = 640;
  const chartH = 190;
  const padX = 36;
  const padY = 20;
  const plotW = chartW - padX * 2;
  const plotH = chartH - padY * 2;

  const latencyPoints = overview.hourlyTraffic
    .map((pt, idx) => {
      const x =
        padX +
        (overview.hourlyTraffic.length > 1
          ? (idx / (overview.hourlyTraffic.length - 1)) * plotW
          : plotW / 2);
      const y = padY + plotH - (pt.avgLatencyMs / maxLatency) * plotH;
      return `${x},${y}`;
    })
    .join(" ");

  const activePoint =
    hoveredBarIndex !== null
      ? overview.hourlyTraffic[hoveredBarIndex]
      : overview.hourlyTraffic[overview.hourlyTraffic.length - 1];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Gateway Overview
          </h1>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span>
              Uptime{" "}
              <span className="font-mono text-slate-200 tabular-nums">
                {formatUptime(overview.uptimeSeconds)}
              </span>
            </span>
            <span>·</span>
            <span>
              Driver:{" "}
              <span className="font-mono text-cyan-300">
                {overview.driverMode === "simulated"
                  ? "Sandbox Simulation Mode"
                  : "Playwright Live Browser"}
              </span>
            </span>
            <span>·</span>
            <span>
              Gateway Key:{" "}
              <code className="font-mono text-slate-300">{overview.gatewayApiKeyMasked}</code>
            </span>
          </div>
        </div>
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => onNavigate("routing")}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Layers className="h-3.5 w-3.5 text-blue-400" />
            Routing &amp; Combos
          </button>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-slate-400 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Challenge / Auth Freeze Alert Banner */}
      {challengedProviders.length > 0 && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/35 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 rounded-md border border-rose-500/30 bg-rose-500/15 p-2 text-rose-300">
                <ShieldAlert className="h-4 w-4" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-rose-100">
                    Queue Frozen — Anti-Bot / Auth Challenge Detected
                  </span>
                  <span className="font-mono text-xs text-rose-300">
                    {challengedProviders.map((p) => p.name).join(", ")}
                  </span>
                </div>
                <p className="mt-1 text-xs text-rose-200/80">
                  {challengedProviders[0].resilience.cooldownReason ||
                    `Provider frozen cleanly (${challengedProviders[0].reasonCode}) to avoid account bans. Open the interactive Remote Browser Login modal to solve and resume.`}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {challengedProviders.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => onOpenRemoteAuth(p)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open Remote Browser Login ({p.name})
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* DOM Drift Alert Banner (Distinct from Anti-Bot Challenge) */}
      {domDriftProviders.length > 0 && (
        <div className="rounded-lg border border-orange-500/40 bg-orange-950/30 px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 rounded-md border border-orange-500/30 bg-orange-500/15 p-2 text-orange-300">
                <AlertTriangle className="h-4 w-4" />
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-orange-100">
                    DOM Selector Drift Detected (Not a Captcha)
                  </span>
                  <span className="font-mono text-xs text-orange-300">
                    {domDriftProviders.map((p) => p.name).join(", ")}
                  </span>
                </div>
                <p className="mt-1 text-xs text-orange-200/85">
                  {domDriftProviders[0].selectorProfile?.lastDriftReason ||
                    domDriftProviders[0].resilience.cooldownReason ||
                    "An expected UI anchor selector timed out without an anti-bot challenge. Review the proposed selector patch or inspect fallback chains."}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => onNavigate("providers")}
                className="inline-flex items-center gap-1.5 rounded-md border border-orange-500/40 bg-orange-500/15 px-3 py-1.5 text-xs font-semibold text-orange-100 hover:bg-orange-500/25 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Wrench className="h-3.5 w-3.5" />
                Inspect Selectors &amp; Health
              </button>
              <button
                type="button"
                onClick={() => onNavigate("evolution")}
                className="inline-flex items-center gap-1.5 rounded-md bg-orange-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-orange-500 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Review Selector Patch
              </button>
            </div>
          </div>
        </div>
      )}

      {/* KPI Cards */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Healthy Providers</span>
            <Server className="h-4 w-4 text-emerald-400" />
          </div>
          <div className="mt-2.5 font-mono text-2xl font-semibold text-slate-100 tabular-nums">
            {overview.kpis.activeHealthyProviders} / {overview.kpis.totalProviders}
          </div>
          <div className="mt-2 text-xs text-slate-400">
            {overview.allWebProvidersPaused ? "Web sessions paused" : "Ready for /v1 traffic"}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Requests Today</span>
            <Activity className="h-4 w-4 text-blue-400" />
          </div>
          <div className="mt-2.5 font-mono text-2xl font-semibold text-slate-100 tabular-nums">
            {overview.kpis.requestsToday.toLocaleString()}
          </div>
          <div className="mt-2 text-xs text-slate-400">Persisted in data/store.json</div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Challenge Alerts</span>
            <ShieldAlert
              className={`h-4 w-4 ${
                overview.kpis.antiBotAlerts > 0 ? "text-rose-400" : "text-emerald-400"
              }`}
            />
          </div>
          <div
            className={`mt-2.5 font-mono text-2xl font-semibold tabular-nums ${
              overview.kpis.antiBotAlerts > 0 ? "text-rose-300" : "text-emerald-300"
            }`}
          >
            {overview.kpis.antiBotAlerts}
          </div>
          <div className="mt-2 text-xs text-slate-400">
            {overview.kpis.antiBotAlerts > 0
              ? `${domDriftProviders.length} DOM drift · ${challengedProviders.length} auth/challenge`
              : "No blocks or drift detected"}
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Avg Latency</span>
            <Clock className="h-4 w-4 text-cyan-400" />
          </div>
          <div className="mt-2.5 font-mono text-2xl font-semibold text-slate-100 tabular-nums">
            {(overview.kpis.avgLatencyMs / 1000).toFixed(2)}s
          </div>
          <div className="mt-2 text-xs text-slate-400">Across APIs &amp; web turns</div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
          <div className="flex items-center justify-between text-xs font-medium text-slate-400">
            <span>Active Queue</span>
            <Zap className="h-4 w-4 text-amber-400" />
          </div>
          <div className="mt-2.5 font-mono text-2xl font-semibold text-slate-100 tabular-nums">
            {overview.kpis.activeRequests} run / {overview.kpis.activeQueueDepth} q
          </div>
          <div className="mt-2 text-xs text-slate-400">Serialized web &amp; async jobs</div>
        </div>
      </div>

      {/* Readiness Matrix + Hourly Traffic */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-3">
        <div className="xl:col-span-2 rounded-lg border border-slate-800 bg-[#111827]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Provider Readiness Matrix</h2>
              <p className="text-xs text-slate-400">
                Real-time readiness reported at <code className="font-mono text-slate-300">/ready</code>
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigate("providers")}
              className="text-xs font-medium text-blue-400 hover:text-blue-300 whitespace-nowrap shrink-0 cursor-pointer"
            >
              Manage Providers &amp; Keys →
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-800/80 text-[11px] font-medium uppercase tracking-wider text-slate-400">
                  <th className="px-5 py-3">Provider</th>
                  <th className="px-4 py-3">State</th>
                  <th className="px-4 py-3">Breaker</th>
                  <th className="px-4 py-3 text-right">Requests</th>
                  <th className="px-4 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {overview.providers.map((p: AdminProvider) => (
                  <tr key={p.id} className="hover:bg-slate-900/50 transition-colors">
                    <td className="px-5 py-3.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-slate-100">{p.name}</span>
                        <TosClassTag tosClass={p.tosClass} />
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-slate-400">
                        {p.models.slice(0, 3).join(" · ")}
                        {p.models.length > 3 ? ` +${p.models.length - 3}` : ""}
                      </div>
                    </td>
                    <td className="px-4 py-3.5">
                      <ProviderStateBadge
                        state={p.state}
                        cooldownSeconds={p.resilience.cooldownRemainingSeconds}
                      />
                      <div className="mt-1 font-mono text-[11px] text-slate-500">
                        {p.reasonCode}
                      </div>
                    </td>
                    <td className="px-4 py-3.5">
                      <CircuitBreakerBadge state={p.resilience.circuitBreaker.state} />
                      <div className="mt-1 font-mono text-[11px] text-slate-500 tabular-nums">
                        {p.resilience.circuitBreaker.failureCount}/
                        {p.resilience.circuitBreaker.failureThreshold} fails
                      </div>
                    </td>
                    <td className="px-4 py-3.5 text-right font-mono text-slate-200 tabular-nums">
                      {p.requestsToday}
                      <div className="mt-0.5 text-[11px] text-slate-500">{p.avgLatencyMs}ms</div>
                    </td>
                    <td className="px-4 py-3.5 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {p.kind === "browser_session" && (
                          <button
                            type="button"
                            onClick={() => onOpenRemoteAuth(p)}
                            className="rounded border border-blue-500/35 bg-blue-500/10 px-2.5 py-1 text-[11px] font-medium text-blue-300 hover:bg-blue-500/20 whitespace-nowrap cursor-pointer"
                          >
                            Remote Login
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busyProviderId === p.id}
                          onClick={() => void onProviderAction(p.id, "run_doctor")}
                          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] font-medium text-slate-300 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                        >
                          <Stethoscope className="h-3 w-3 text-slate-400" />
                          Doctor
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-lg border border-slate-800 bg-[#111827] flex flex-col justify-between">
          <div className="border-b border-slate-800 px-5 py-3.5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-slate-100">Hourly Throughput</h2>
              <span className="font-mono text-xs text-slate-400 tabular-nums">
                {activePoint?.hourLabel ?? "00:00"} · {activePoint?.requests ?? 0} req
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">Live gateway request distribution</p>
          </div>
          <div className="p-4">
            <svg viewBox={`0 0 ${chartW} ${chartH + 28}`} className="w-full h-52 overflow-visible">
              {[0.25, 0.5, 0.75, 1].map((frac) => {
                const y = padY + plotH * (1 - frac);
                return (
                  <g key={frac}>
                    <line
                      x1={padX}
                      x2={chartW - padX}
                      y1={y}
                      y2={y}
                      stroke="#1E293B"
                      strokeDasharray="3 3"
                    />
                    <text
                      x={padX - 6}
                      y={y + 4}
                      textAnchor="end"
                      className="fill-slate-500 font-mono text-[10px]"
                    >
                      {Math.round(maxTraffic * frac)}
                    </text>
                  </g>
                );
              })}

              {overview.hourlyTraffic.map((pt, idx) => {
                const count = overview.hourlyTraffic.length;
                const xCenter =
                  padX + (count > 1 ? (idx / (count - 1)) * plotW : plotW / 2);
                const barW = Math.min(34, plotW / Math.max(count * 1.8, 1));
                const barH = (pt.requests / maxTraffic) * plotH;
                const y = padY + plotH - barH;
                return (
                  <g
                    key={pt.hourLabel}
                    onMouseEnter={() => setHoveredBarIndex(idx)}
                    onMouseLeave={() => setHoveredBarIndex(null)}
                    className="cursor-pointer"
                  >
                    <rect
                      x={xCenter - barW / 2}
                      y={y}
                      width={barW}
                      height={Math.max(2, barH)}
                      rx={3}
                      fill={hoveredBarIndex === idx ? "#3B82F6" : "#1D4ED8"}
                      fillOpacity={hoveredBarIndex === idx ? 0.8 : 0.48}
                    />
                    <text
                      x={xCenter}
                      y={chartH + 10}
                      textAnchor="middle"
                      className="fill-slate-400 font-mono text-[10px]"
                    >
                      {pt.hourLabel}
                    </text>
                  </g>
                );
              })}

              <polyline
                fill="none"
                stroke="#22D3EE"
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
                points={latencyPoints}
              />
            </svg>
            <div className="mt-2 flex items-center justify-between border-t border-slate-800/80 pt-3 text-xs text-slate-400">
              <span>Run prompts in Playground to see live traffic bars update.</span>
              <button
                type="button"
                onClick={() => onNavigate("clients")}
                className="text-blue-400 hover:text-blue-300 cursor-pointer whitespace-nowrap"
              >
                Open Playground →
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Load Distribution Breakdown */}
      {distributionStats && (
        <div className="rounded-lg border border-slate-800 bg-[#111827]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-5 py-3.5">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">Load Distribution</h2>
              <p className="text-xs text-slate-400">
                Rolling 1h &amp; daily request balance across providers and task categories
              </p>
            </div>
            <div className="flex items-center gap-4 font-mono text-xs text-slate-300 tabular-nums">
              <span>{distributionStats.totalRequestsLastHour} req (1h)</span>
              <span>{distributionStats.totalRequestsToday} req (today)</span>
              <button
                type="button"
                onClick={() => onNavigate("routing")}
                className="font-sans font-medium text-blue-400 hover:text-blue-300 cursor-pointer whitespace-nowrap"
              >
                Configure Task Buckets →
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-6 p-5 lg:grid-cols-2">
            {/* By Provider Share */}
            <div className="space-y-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Provider Share
              </div>
              <div className="space-y-2.5">
                {distributionStats.byProvider.map((row) => (
                  <div key={row.providerId} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-slate-200">{row.name}</span>
                      <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                        {row.requestsLastHour} 1h · {row.requestsToday} today ·{" "}
                        <span className="text-cyan-300">{row.sharePct}%</span>
                      </span>
                    </div>
                    <div className="h-2 w-full rounded bg-slate-800/90 overflow-hidden">
                      <div
                        className="h-full rounded bg-blue-500 transition-all duration-300"
                        style={{ width: `${Math.max(row.sharePct, row.requestsToday > 0 ? 4 : 0)}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>

            {/* By Task Category */}
            <div className="space-y-3">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Task Category Breakdown
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {distributionStats.byCategory.map((cat) => (
                  <div
                    key={cat.category}
                    className="rounded border border-slate-800 bg-[#0B101B] px-3 py-2.5 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-slate-200">{cat.label}</span>
                      <span className="font-mono text-[10px] text-emerald-400 tabular-nums">
                        {cat.healthyModels}/{cat.totalModels} ready
                      </span>
                    </div>
                    <div className="flex items-center justify-between font-mono text-[11px] text-slate-400 tabular-nums">
                      <span>{cat.policy}</span>
                      <span className="text-slate-200">
                        {cat.requestsLastHour} 1h · {cat.requestsToday} d
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
