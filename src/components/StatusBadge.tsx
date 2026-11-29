import React from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Lock,
  PauseCircle,
  ShieldAlert,
  ShieldCheck,
  XCircle,
  Zap,
} from "lucide-react";
import type {
  CircuitBreakerState,
  JobStatus,
  LogCategory,
  ProviderReadinessState,
  TosRiskClass,
} from "../api/wmadapterClient";

export function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

export function formatUptime(seconds: number): string {
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, "0")}m`;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export const ProviderStateBadge: React.FC<{
  state: ProviderReadinessState;
  cooldownSeconds?: number;
}> = ({ state, cooldownSeconds }) => {
  switch (state) {
    case "HEALTHY":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-300 whitespace-nowrap shrink-0">
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          HEALTHY
        </span>
      );
    case "COOLDOWN":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-300 whitespace-nowrap shrink-0 tabular-nums">
          <Clock className="h-3.5 w-3.5 text-amber-400" />
          COOLDOWN{typeof cooldownSeconds === "number" && cooldownSeconds > 0 ? ` · ${cooldownSeconds}s` : ""}
        </span>
      );
    case "CIRCUIT_OPEN":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-rose-500/35 bg-rose-500/10 px-2 py-0.5 text-xs font-medium text-rose-300 whitespace-nowrap shrink-0">
          <Zap className="h-3.5 w-3.5 text-rose-400" />
          CIRCUIT_OPEN
        </span>
      );
    case "CHALLENGE_PAUSED":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-xs font-medium text-rose-200 whitespace-nowrap shrink-0">
          <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
          CHALLENGE_PAUSED
        </span>
      );
    case "DOM_DRIFT":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-orange-500/40 bg-orange-500/15 px-2 py-0.5 text-xs font-medium text-orange-200 whitespace-nowrap shrink-0">
          <AlertTriangle className="h-3.5 w-3.5 text-orange-400" />
          DOM_DRIFT
        </span>
      );
    case "NEEDS_AUTH":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-amber-500/35 bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-200 whitespace-nowrap shrink-0">
          <Lock className="h-3.5 w-3.5 text-amber-400" />
          NEEDS_AUTH
        </span>
      );
    case "DISABLED":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/80 px-2 py-0.5 text-xs font-medium text-slate-400 whitespace-nowrap shrink-0">
          <PauseCircle className="h-3.5 w-3.5 text-slate-400" />
          DISABLED
        </span>
      );
  }
};

export const CircuitBreakerBadge: React.FC<{ state: CircuitBreakerState }> = ({ state }) => {
  if (state === "CLOSED") {
    return (
      <span className="inline-flex items-center gap-1 font-mono text-xs font-medium text-emerald-400 whitespace-nowrap">
        <CheckCircle2 className="h-3 w-3" />
        CLOSED
      </span>
    );
  }
  if (state === "HALF_OPEN") {
    return (
      <span className="inline-flex items-center gap-1 font-mono text-xs font-medium text-amber-400 whitespace-nowrap">
        <AlertTriangle className="h-3 w-3" />
        HALF_OPEN
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 font-mono text-xs font-medium text-rose-400 whitespace-nowrap">
      <XCircle className="h-3 w-3" />
      OPEN
    </span>
  );
};

export const TosClassTag: React.FC<{ tosClass: TosRiskClass }> = ({ tosClass }) => {
  if (tosClass === "safe") {
    return (
      <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-emerald-300 whitespace-nowrap shrink-0">
        <ShieldCheck className="h-3 w-3 text-emerald-400" />
        tos: safe
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-amber-300 whitespace-nowrap shrink-0">
      <AlertTriangle className="h-3 w-3 text-amber-400" />
      tos: experimental/web
    </span>
  );
};

export const JobStatusBadge: React.FC<{ status: JobStatus; heartbeatCount?: number }> = ({
  status,
  heartbeatCount,
}) => {
  switch (status) {
    case "queued":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/80 px-2 py-0.5 text-xs font-medium text-slate-300 whitespace-nowrap">
          <Clock className="h-3 w-3 text-slate-400" />
          Queued
        </span>
      );
    case "running":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-blue-500/30 bg-blue-500/10 px-2 py-0.5 text-xs font-medium text-blue-300 whitespace-nowrap">
          <Activity className="h-3 w-3 text-blue-400" />
          Running
        </span>
      );
    case "streaming_heartbeat":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-0.5 text-xs font-medium text-cyan-300 whitespace-nowrap tabular-nums">
          <Activity className="h-3 w-3 animate-pulse text-cyan-400" />
          Streaming HB{typeof heartbeatCount === "number" ? ` (${heartbeatCount})` : ""}
        </span>
      );
    case "awaiting_verification":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-200 whitespace-nowrap">
          <ShieldAlert className="h-3 w-3 text-amber-400" />
          Awaiting Verify
        </span>
      );
    case "completed":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-300 whitespace-nowrap">
          <CheckCircle2 className="h-3 w-3 text-emerald-400" />
          Completed
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-rose-500/35 bg-rose-500/10 px-2 py-0.5 text-xs font-medium text-rose-300 whitespace-nowrap">
          <XCircle className="h-3 w-3 text-rose-400" />
          Failed
        </span>
      );
    case "cancelled":
      return (
        <span className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-xs font-medium text-slate-400 whitespace-nowrap">
          <PauseCircle className="h-3 w-3 text-slate-500" />
          Cancelled
        </span>
      );
  }
};

export const LogCategoryBadge: React.FC<{ category: LogCategory }> = ({ category }) => {
  switch (category) {
    case "info":
      return (
        <span className="inline-flex items-center font-mono text-[11px] text-slate-400 whitespace-nowrap">
          INFO
        </span>
      );
    case "warning":
      return (
        <span className="inline-flex items-center font-mono text-[11px] font-semibold text-amber-300 whitespace-nowrap">
          WARN
        </span>
      );
    case "antibot_challenge":
      return (
        <span className="inline-flex items-center font-mono text-[11px] font-semibold text-rose-300 whitespace-nowrap">
          ANTI-BOT
        </span>
      );
    case "dom_drift":
      return (
        <span className="inline-flex items-center font-mono text-[11px] font-semibold text-orange-300 whitespace-nowrap">
          DOM DRIFT
        </span>
      );
    case "rate_limit_429":
      return (
        <span className="inline-flex items-center font-mono text-[11px] font-semibold text-amber-200 whitespace-nowrap">
          HTTP 429
        </span>
      );
    case "breaker_tripped":
      return (
        <span className="inline-flex items-center font-mono text-[11px] font-semibold text-rose-200 whitespace-nowrap">
          BREAKER
        </span>
      );
  }
};
