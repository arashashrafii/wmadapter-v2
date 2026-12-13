import React from "react";
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import type { AdminOverviewResponse, AdminProvider, ProviderActionType } from "../api/wmadapterClient";
import { ProviderStateBadge, TosClassTag, formatUptime } from "./StatusBadge";
import { HelpTip } from "./ui/HelpTip";

interface OverviewPageProps {
  overview: AdminOverviewResponse | null;
  distributionStats: unknown;
  loading: boolean;
  busyProviderId: string | null;
  onProviderAction: (providerId: string, action: ProviderActionType) => Promise<void>;
  onOpenRemoteAuth: (provider: AdminProvider) => void;
  onNavigate: (tab: "overview" | "providers" | "routing" | "jobs" | "clients" | "evolution" | "logs") => void;
  onRefresh: () => void;
}

/**
 * One screen that answers three questions:
 *   1. Is the gateway healthy right now?
 *   2. How many requests were sent, and how many actually came back?
 *   3. Which provider needs attention?
 */
export const OverviewPage: React.FC<OverviewPageProps> = ({
  overview,
  loading,
  onOpenRemoteAuth,
  onNavigate,
  onRefresh,
}) => {
  if (!overview) {
    return (
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-8 text-center text-sm text-slate-400">
        {loading ? "Loading gateway telemetry…" : "No gateway telemetry available."}
      </div>
    );
  }

  const { kpis } = overview;
  const sent = kpis.requestsSent;
  const completed = kpis.requestsCompleted;
  const noResponse = kpis.requestsNoResponse;
  const successRate = kpis.successRatePct;
  const traffic = overview.hourlyTraffic;
  const maxPerHour = Math.max(1, ...traffic.map((point) => point.requests));

  const attention = overview.providers.filter((provider) =>
    ["CHALLENGE_PAUSED", "NEEDS_AUTH", "DOM_DRIFT"].includes(provider.state),
  );
  const gatewayLabel = !overview.gatewayReady
    ? { text: "Degraded", className: "text-amber-300", icon: ShieldAlert }
    : { text: "Operational", className: "text-emerald-300", icon: CheckCircle2 };
  const GatewayIcon = gatewayLabel.icon;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-slate-100">System overview</h1>
            <HelpTip title="What this page shows">
              The current health of the gateway, how many requests were sent to providers, and how many
              returned a complete answer. Use it to spot a provider that accepts requests but never answers.
            </HelpTip>
          </div>
          <p className="mt-1 text-sm text-slate-400">
            Live status, request outcomes and the provider that needs attention.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onNavigate("routing")}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            Routing <ArrowRight className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 text-slate-400 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Health strip */}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-lg border border-slate-800 bg-[#111827] px-4 py-3 text-xs text-slate-400">
        <span className={`inline-flex items-center gap-1.5 font-medium ${gatewayLabel.className}`}>
          <GatewayIcon className="h-4 w-4" /> Gateway {gatewayLabel.text}
        </span>
        <span>
          <span className="text-slate-500">Uptime </span>
          <span className="font-mono text-slate-200">{formatUptime(overview.uptimeSeconds)}</span>
        </span>
        <span>
          <span className="text-slate-500">Providers </span>
          <span className="font-mono text-slate-200">
            {kpis.activeHealthyProviders}/{kpis.totalProviders} healthy
          </span>
        </span>
        <span>
          <span className="text-slate-500">Driver </span>
          <span className="font-mono text-cyan-300">{overview.driverMode}</span>
        </span>
        {overview.allWebProvidersPaused && (
          <span className="font-medium text-amber-300">Web providers paused</span>
        )}
        <button
          type="button"
          onClick={() => onNavigate("providers")}
          className="ml-auto text-xs font-medium text-blue-300 hover:text-blue-200"
        >
          Fix providers →
        </button>
      </div>

      {attention.length > 0 && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-sm font-medium text-amber-100">
              <ShieldAlert className="h-4 w-4" />
              {attention.length} provider{attention.length > 1 ? "s need" : " needs"} attention
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {attention.map((provider) => (
                <button
                  key={provider.id}
                  type="button"
                  onClick={() =>
                    provider.kind === "browser_session" ? onOpenRemoteAuth(provider) : onNavigate("providers")
                  }
                  className="inline-flex items-center gap-1.5 rounded border border-amber-400/40 bg-amber-500/15 px-2.5 py-1 text-xs text-amber-100 hover:bg-amber-500/25"
                >
                  <ExternalLink className="h-3 w-3" />
                  {provider.name}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Request outcome tiles */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <Tile
          label="Requests sent"
          help="Requests that reached a provider in the last 12 hours."
          value={sent}
          hint="to providers"
          icon={<Activity className="h-4 w-4 text-blue-400" />}
        />
        <Tile
          label="Completed"
          help="Requests that returned a complete answer."
          value={completed}
          hint={`${successRate}% success`}
          tone="emerald"
          icon={<CheckCircle2 className="h-4 w-4 text-emerald-400" />}
        />
        <Tile
          label="No response"
          help="The provider accepted the request but never produced an answer (timeout, challenge or upstream error)."
          value={noResponse}
          hint={noResponse > 0 ? "investigate below" : "nothing stuck"}
          tone={noResponse > 0 ? "rose" : "slate"}
          icon={<XCircle className="h-4 w-4 text-rose-400" />}
        />
      </div>

      {/* Single chart: sent vs completed vs no-response per hour */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-100">Request outcomes — last 12 hours</h2>
            <HelpTip title="Reading the chart">
              Each bar is one hour. Green is a complete round trip; red is a request that was sent but never
              answered; grey is still in flight or otherwise unfinished.
            </HelpTip>
          </div>
          <div className="flex items-center gap-4 text-[11px] text-slate-400">
            <Legend className="bg-emerald-400" label="Completed" />
            <Legend className="bg-rose-400" label="No response" />
            <Legend className="bg-slate-500" label="Other" />
          </div>
        </div>

        <div className="mt-4 flex h-40 items-end gap-2">
          {traffic.map((point) => {
            const other = Math.max(0, point.requests - point.completed - point.noResponse);
            const scale = (value: number) => (value / maxPerHour) * 100;
            const total = point.completed + point.noResponse + other;
            return (
              <div key={point.hourLabel} className="flex h-full flex-1 flex-col justify-end">
                <div
                  className="flex w-full flex-col justify-end overflow-hidden rounded-t"
                  style={{ height: `${Math.max(total > 0 ? 4 : 0, scale(point.requests))}%` }}
                  title={`${point.hourLabel} — sent ${point.requests}, completed ${point.completed}, no response ${point.noResponse}`}
                >
                  {other > 0 && (
                    <div
                      className="w-full bg-slate-500/70"
                      style={{ height: `${(other / point.requests) * 100}%` }}
                    />
                  )}
                  {point.noResponse > 0 && (
                    <div
                      className="w-full bg-rose-400/80"
                      style={{ height: `${(point.noResponse / point.requests) * 100}%` }}
                    />
                  )}
                  {point.completed > 0 && (
                    <div
                      className="w-full bg-emerald-400/80"
                      style={{ height: `${(point.completed / point.requests) * 100}%` }}
                    />
                  )}
                </div>
                <span className="mt-1 text-center font-mono text-[10px] text-slate-500">
                  {point.hourLabel.slice(0, 2)}
                </span>
              </div>
            );
          })}
          {traffic.length === 0 && (
            <p className="w-full text-center text-xs text-slate-500">No requests recorded yet.</p>
          )}
        </div>
      </section>

      {/* Providers, one row each */}
      <section className="rounded-lg border border-slate-800 bg-[#111827]">
        <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-100">Providers</h2>
          <HelpTip title="Provider health">
            A provider is healthy when it can answer. Requests and latency are for today; a provider that
            stays in NEEDS_AUTH or CHALLENGE_PAUSED will not receive traffic.
          </HelpTip>
        </div>
        <div className="divide-y divide-slate-800/70">
          {overview.providers.map((provider) => (
            <div key={provider.id} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-xs">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm text-slate-100">{provider.name}</span>
                  <TosClassTag tosClass={provider.tosClass} />
                </div>
                <div className="mt-0.5 font-mono text-[11px] text-slate-500">
                  {provider.id} · {provider.driverMode}
                </div>
              </div>
              <ProviderStateBadge state={provider.state} />
              <span className="w-24 text-right font-mono text-slate-300">{provider.requestsToday} req</span>
              <span className="w-20 text-right font-mono text-slate-400">{provider.avgLatencyMs} ms</span>
              <button
                type="button"
                onClick={() => onNavigate(provider.kind === "browser_session" ? "providers" : "providers")}
                className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800"
              >
                Manage
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};

const Tile: React.FC<{
  label: string;
  help: string;
  value: number;
  hint: string;
  icon: React.ReactNode;
  tone?: "emerald" | "rose" | "slate";
}> = ({ label, help, value, hint, icon, tone = "slate" }) => {
  const valueTone =
    tone === "emerald" ? "text-emerald-300" : tone === "rose" ? "text-rose-300" : "text-slate-100";
  return (
    <div className="rounded-lg border border-slate-800 bg-[#111827] p-4">
      <div className="flex items-center justify-between text-xs font-medium text-slate-400">
        <span className="flex items-center gap-1.5">
          {label}
          <HelpTip title={label}>{help}</HelpTip>
        </span>
        {icon}
      </div>
      <div className={`mt-2 font-mono text-2xl font-semibold tabular-nums ${valueTone}`}>{value}</div>
      <div className="mt-1 text-xs text-slate-500">{hint}</div>
    </div>
  );
};

const Legend: React.FC<{ className: string; label: string }> = ({ className, label }) => (
  <span className="inline-flex items-center gap-1.5">
    <span className={`h-2 w-2 rounded-sm ${className}`} />
    {label}
  </span>
);
