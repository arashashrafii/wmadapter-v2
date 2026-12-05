import React, { useEffect, useState } from "react";
import {
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import {
  type ChallengeRoutingPolicy,
  type GatewayLogEntry,
  type LogCategory,
  type WMAdapterSettings,
  wmadapterClient,
} from "../api/wmadapterClient";
import { HelpTip } from "./ui/HelpTip";
import { LogCategoryBadge, formatTimestamp } from "./StatusBadge";

interface LogsSettingsPageProps {
  logs: GatewayLogEntry[];
  settings: WMAdapterSettings | null;
  challengePinConfigured?: boolean;
  gatewayApiKey: string;
  logCategory: LogCategory | "all";
  onChangeLogCategory: (cat: LogCategory | "all") => void;
  onClearLogs: () => Promise<void>;
  onSaveSettings: (
    next: WMAdapterSettings,
    opts?: { newChallengePin?: string; clearChallengePin?: boolean },
  ) => Promise<void>;
  onRefresh: () => Promise<void>;
  onNotify: (kind: "ok" | "warn" | "err", text: string) => void;
}

export const LogsSettingsPage: React.FC<LogsSettingsPageProps> = ({
  logs,
  settings,
  challengePinConfigured = false,
  gatewayApiKey,
  logCategory,
  onChangeLogCategory,
  onClearLogs,
  onSaveSettings,
  onRefresh,
  onNotify,
}) => {
  const [subTab, setSubTab] = useState<"logs" | "settings" | "security">("logs");
  const [logSearch, setLogSearch] = useState("");
  const [draftSettings, setDraftSettings] = useState<WMAdapterSettings | null>(settings);
  const [savingSettings, setSavingSettings] = useState(false);
  const [newChallengePin, setNewChallengePin] = useState("");
  const [clearChallengePin, setClearChallengePin] = useState(false);

  // Security & backup state
  const [showGatewayKey, setShowGatewayKey] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [customGatewayKey, setCustomGatewayKey] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [rotating, setRotating] = useState(false);
  const [restoreJson, setRestoreJson] = useState("");
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    if (settings && !draftSettings) {
      setDraftSettings(JSON.parse(JSON.stringify(settings)) as WMAdapterSettings);
    }
  }, [settings, draftSettings]);

  const filteredLogs = logs.filter((entry) => {
    if (!logSearch.trim()) return true;
    const q = logSearch.trim().toLowerCase();
    return (
      entry.message.toLowerCase().includes(q) ||
      entry.providerId.toLowerCase().includes(q) ||
      entry.eventCode.toLowerCase().includes(q)
    );
  });

  const handleExportLogs = () => {
    const blob = new Blob([JSON.stringify(filteredLogs, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `wmadapter-logs-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draftSettings) return;
    setSavingSettings(true);
    try {
      await onSaveSettings(draftSettings, {
        newChallengePin: newChallengePin.trim() || undefined,
        clearChallengePin,
      });
      setNewChallengePin("");
      setClearChallengePin(false);
    } finally {
      setSavingSettings(false);
    }
  };

  const handleRotateGatewayKey = async (useCustom: boolean) => {
    setRotating(true);
    try {
      const res = await wmadapterClient.rotateSecurity({
        rotateGatewayKey: true,
        customGatewayKey: useCustom ? customGatewayKey.trim() : undefined,
      });
      setCustomGatewayKey("");
      onNotify("ok", `Rotated Gateway Bearer API Key (${res.gatewayApiKey.slice(0, 12)}…)`);
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to rotate key");
    } finally {
      setRotating(false);
    }
  };

  const handleUpdatePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword.length < 8) {
      onNotify("err", "New admin password must be at least 8 characters");
      return;
    }
    if (newPassword !== confirmPassword) {
      onNotify("err", "Passwords do not match");
      return;
    }
    setRotating(true);
    try {
      await wmadapterClient.rotateSecurity({ newAdminPassword: newPassword });
      setNewPassword("");
      setConfirmPassword("");
      onNotify("ok", "Admin dashboard password updated (scrypt hash saved)");
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Password update failed");
    } finally {
      setRotating(false);
    }
  };

  const handleDownloadBackup = async () => {
    try {
      const backup = await wmadapterClient.exportBackup();
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `wmadapter-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify("ok", "Downloaded encrypted configuration backup");
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Backup export failed");
    }
  };

  const handleRestoreBackup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restoreJson.trim()) return;
    setRestoring(true);
    try {
      const parsed = JSON.parse(restoreJson) as Record<string, unknown>;
      await wmadapterClient.restoreBackup(parsed);
      setRestoreJson("");
      onNotify("ok", "Configuration restored from backup JSON");
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Invalid backup JSON");
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header + Sub-nav */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-slate-100">
              Logs, Runtime &amp; Security
            </h1>
            <HelpTip title="Logs and settings">
              Provider and gateway events, the gateway API key, runtime limits and backups. Change settings
              only when the defaults do not fit your deployment.
            </HelpTip>
          </div>
          <p className="mt-1 text-sm text-slate-400">
            Inspect anti-bot / 429 / circuit-breaker events, tune runtime budgets, rotate keys, and export
            encrypted config backups.
          </p>
        </div>
        <div className="inline-flex rounded-md border border-slate-800 bg-[#111827] p-1">
          <button
            type="button"
            onClick={() => setSubTab("logs")}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
              subTab === "logs" ? "bg-blue-600 text-white" : "text-slate-300 hover:text-slate-100"
            }`}
          >
            Live Log Viewer ({logs.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab("settings")}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
              subTab === "settings" ? "bg-blue-600 text-white" : "text-slate-300 hover:text-slate-100"
            }`}
          >
            Runtime &amp; Context Budgets
          </button>
          <button
            type="button"
            onClick={() => setSubTab("security")}
            className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
              subTab === "security" ? "bg-blue-600 text-white" : "text-slate-300 hover:text-slate-100"
            }`}
          >
            Security &amp; Backup
          </button>
        </div>
      </div>

      {subTab === "logs" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#111827] px-4 py-3">
            <div className="flex flex-wrap items-center gap-1.5">
              {[
                { id: "all", label: "All Events" },
                { id: "info", label: "Info" },
                { id: "warning", label: "Warning" },
                { id: "antibot_challenge", label: "Anti-Bot Challenge" },
                { id: "dom_drift", label: "DOM Drift" },
                { id: "rate_limit_429", label: "Rate Limit 429" },
                { id: "breaker_tripped", label: "Breaker Tripped" },
              ].map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => onChangeLogCategory(cat.id as LogCategory | "all")}
                  className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    logCategory === cat.id ? "bg-blue-600 text-white" : "text-slate-300 hover:bg-slate-800"
                  }`}
                >
                  {cat.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2 h-3.5 w-3.5 text-slate-500" />
                <input
                  type="text"
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                  placeholder="Search events..."
                  className="rounded border border-slate-700 bg-[#0B101B] py-1.5 pl-8 pr-3 text-xs text-slate-200 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={handleExportLogs}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5 text-slate-400" />
                Export
              </button>
              <button
                type="button"
                onClick={() => void onClearLogs()}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:border-rose-500/40 hover:text-rose-300 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Clear
              </button>
            </div>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#0B101B] divide-y divide-slate-800/70">
            {filteredLogs.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No log events match the active filter.
              </div>
            ) : (
              filteredLogs.map((entry) => (
                <div
                  key={entry.id}
                  className="flex flex-wrap items-baseline gap-3 px-4 py-2.5 font-mono text-xs hover:bg-slate-900/50"
                >
                  <span className="text-slate-500 tabular-nums shrink-0">
                    {formatTimestamp(entry.timestamp)}
                  </span>
                  <LogCategoryBadge category={entry.category} />
                  <span className="text-cyan-300 shrink-0">{entry.providerId}</span>
                  <span className="text-slate-500 shrink-0">[{entry.eventCode}]</span>
                  {(entry.taskCategory || entry.resolvedModel) && (
                    <span className="text-blue-300 shrink-0">
                      {[entry.taskCategory, entry.resolvedModel].filter(Boolean).join(" / ")}
                    </span>
                  )}
                  <span className="text-slate-200 flex-1 min-w-[240px]">{entry.message}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {subTab === "settings" && draftSettings && (
        <form onSubmit={(e) => void handleSaveSettings(e)} className="space-y-6">
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            {/* Streaming & Gateway Auth */}
            <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4">
              <div className="border-b border-slate-800 pb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
                Streaming &amp; Gateway Access
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Heartbeat (sec)</label>
                  <input
                    type="number"
                    min={1}
                    max={60}
                    value={draftSettings.streamHeartbeatSeconds}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        streamHeartbeatSeconds: Number(e.target.value),
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Watchdog (sec)</label>
                  <input
                    type="number"
                    min={10}
                    max={3600}
                    value={draftSettings.streamWatchdogSeconds}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        streamWatchdogSeconds: Number(e.target.value),
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Provider Timeout (ms)</label>
                  <input
                    type="number"
                    min={5000}
                    step={1000}
                    value={draftSettings.providerTimeoutMs}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        providerTimeoutMs: Number(e.target.value),
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Breaker Failure Threshold</label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={draftSettings.failureThreshold}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        failureThreshold: Number(e.target.value),
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Breaker Reset Cooldown (sec)</label>
                  <input
                    type="number"
                    min={10}
                    max={3600}
                    value={draftSettings.breakerResetSeconds}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        breakerResetSeconds: Number(e.target.value),
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
              </div>

              <label className="flex items-center justify-between rounded border border-slate-800 bg-[#0B101B] px-3 py-2.5 cursor-pointer">
                <div>
                  <div className="text-xs font-medium text-slate-200">
                    Allow Loopback Bypass (127.0.0.1 / ::1)
                  </div>
                  <div className="text-[11px] text-slate-500">
                    When disabled, all /v1/* callers must send Authorization: Bearer &lt;key&gt;
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draftSettings.allowLocalhostBypass}
                  onChange={(e) =>
                    setDraftSettings({
                      ...draftSettings,
                      allowLocalhostBypass: e.target.checked,
                    })
                  }
                  className="h-4 w-4 accent-blue-600"
                />
              </label>
            </div>

            {/* Browser Runtime */}
            <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4">
              <div className="border-b border-slate-800 pb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
                Playwright Supervisor &amp; Display
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Max Pages</label>
                  <input
                    type="number"
                    min={1}
                    max={32}
                    value={draftSettings.maxPages}
                    onChange={(e) => setDraftSettings({ ...draftSettings, maxPages: Number(e.target.value) })}
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Idle Tab Reclamation (ms)</label>
                  <input
                    type="number"
                    value={draftSettings.idleTimeoutMs}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        idleTimeoutMs: Number(e.target.value),
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setDraftSettings({ ...draftSettings, headless: !draftSettings.headless })}
                  className={`rounded border px-3 py-2 text-left text-xs cursor-pointer ${
                    draftSettings.headless
                      ? "border-blue-500/40 bg-blue-500/10 text-blue-200"
                      : "border-slate-700 bg-[#0B101B] text-slate-400"
                  }`}
                >
                  Headless Chromium: {draftSettings.headless ? "ON" : "OFF (Visible)"}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setDraftSettings({ ...draftSettings, xvfbEnabled: !draftSettings.xvfbEnabled })
                  }
                  className={`rounded border px-3 py-2 text-left text-xs cursor-pointer ${
                    draftSettings.xvfbEnabled
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                      : "border-slate-700 bg-[#0B101B] text-slate-400"
                  }`}
                >
                  Xvfb Virtual Display: {draftSettings.xvfbEnabled ? "ENABLED" : "DISABLED"}
                </button>
              </div>
            </div>

            {/* Human-in-the-Loop Challenge Link & Auto-Resume */}
            <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4">
              <div className="border-b border-slate-800 pb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
                Human Challenge Links &amp; Stream Auto-Resume
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Public Base URL (for verification links; blank = auto from Host header)
                </label>
                <input
                  type="url"
                  value={draftSettings.publicBaseUrl ?? ""}
                  onChange={(e) => setDraftSettings({ ...draftSettings, publicBaseUrl: e.target.value })}
                  placeholder="https://gateway.example.com"
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Default Challenge Policy</label>
                  <select
                    value={draftSettings.challengePolicy ?? "spillover_first"}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        challengePolicy: e.target.value as ChallengeRoutingPolicy,
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 text-xs text-slate-100"
                  >
                    <option value="spillover_first">Spillover First</option>
                    <option value="hold_and_link">Hold &amp; Emit Verify Link</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Stream Hold Timeout (sec)</label>
                  <input
                    type="number"
                    min={15}
                    max={600}
                    value={draftSettings.challengeHoldTimeoutSeconds ?? 180}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        challengeHoldTimeoutSeconds: Number(e.target.value),
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">
                    Non-Stream / Expired HTTP Status
                  </label>
                  <select
                    value={draftSettings.challengeFallbackStatus ?? 503}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        challengeFallbackStatus: Number(e.target.value) as 503 | 429,
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-xs text-slate-100"
                  >
                    <option value={503}>503 Service Unavailable</option>
                    <option value={429}>429 Too Many Requests</option>
                  </select>
                </div>
                <label className="flex items-center justify-between rounded border border-slate-800 bg-[#0B101B] px-3 py-2 cursor-pointer mt-5">
                  <span className="text-xs text-slate-200">Emit Content Notice</span>
                  <input
                    type="checkbox"
                    checked={Boolean(draftSettings.challengeEmitContentNote)}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        challengeEmitContentNote: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-blue-600"
                  />
                </label>
              </div>

              <div className="rounded border border-slate-800 bg-[#0B101B] p-3 space-y-2.5">
                <label className="flex items-center justify-between cursor-pointer">
                  <span className="text-xs font-medium text-slate-200">
                    Require PIN on /challenge/:token ({challengePinConfigured ? "PIN Set" : "No PIN Set"})
                  </span>
                  <input
                    type="checkbox"
                    checked={Boolean(draftSettings.challengePinEnabled)}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        challengePinEnabled: e.target.checked,
                      })
                    }
                    className="h-4 w-4 accent-blue-600"
                  />
                </label>
                <div className="flex gap-2">
                  <input
                    type="password"
                    value={newChallengePin}
                    onChange={(e) => {
                      setNewChallengePin(e.target.value);
                      setClearChallengePin(false);
                    }}
                    placeholder="Set / update PIN (min 4 chars)"
                    className="flex-1 rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-slate-100"
                  />
                  {challengePinConfigured && (
                    <button
                      type="button"
                      onClick={() => {
                        setClearChallengePin((v) => !v);
                        setNewChallengePin("");
                      }}
                      className={`rounded border px-2.5 py-1 text-xs cursor-pointer ${
                        clearChallengePin
                          ? "border-rose-500/50 bg-rose-500/20 text-rose-200"
                          : "border-slate-700 bg-slate-900 text-slate-300"
                      }`}
                    >
                      {clearChallengePin ? "Will Clear PIN" : "Clear PIN"}
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Evolution Scheduler & Web Tool Bridge */}
            <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4">
              <div className="border-b border-slate-800 pb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
                Evolution Scheduler &amp; Web Tool Bridge
              </div>
              <label className="flex items-center justify-between rounded border border-slate-800 bg-[#0B101B] px-3 py-2.5 cursor-pointer">
                <div>
                  <div className="text-xs font-medium text-slate-200">
                    Periodic Background Reflection Analysis
                  </div>
                  <div className="text-[11px] text-slate-500">
                    Generates proposals only — creator approval always required
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={Boolean(draftSettings.evolutionScheduleEnabled)}
                  onChange={(e) =>
                    setDraftSettings({
                      ...draftSettings,
                      evolutionScheduleEnabled: e.target.checked,
                    })
                  }
                  className="h-4 w-4 accent-blue-600"
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Interval (minutes)</label>
                  <input
                    type="number"
                    min={5}
                    max={1440}
                    value={draftSettings.evolutionIntervalMinutes ?? 60}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        evolutionIntervalMinutes: Number(e.target.value),
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Reflection Model Alias</label>
                  <input
                    type="text"
                    value={draftSettings.evolutionModel ?? "gemini-4-hydrogen"}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        evolutionModel: e.target.value,
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  Web Tool Bridge Prompt Suffix (Tunable by Tier 1 Evolution)
                </label>
                <textarea
                  rows={3}
                  value={draftSettings.webToolBridgePromptSuffix ?? ""}
                  onChange={(e) =>
                    setDraftSettings({
                      ...draftSettings,
                      webToolBridgePromptSuffix: e.target.value,
                    })
                  }
                  placeholder="Optional strict JSON / tool-bridge instruction suffix..."
                  className="w-full rounded border border-slate-700 bg-[#0B101B] p-2.5 font-mono text-xs text-slate-200"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 pt-2 border-t border-slate-800">
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Self-Healing DOM Mode</label>
                  <select
                    value={draftSettings.selectorHealMode ?? "require_approval"}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        selectorHealMode: e.target.value as "require_approval" | "auto_apply_verified",
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 text-xs text-slate-100"
                  >
                    <option value="require_approval">Require Creator Approval (Default)</option>
                    <option value="auto_apply_verified">Auto-Apply Verified Selectors</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs text-slate-400 mb-1">Selector Healing Model Alias</label>
                  <input
                    type="text"
                    value={draftSettings.selectorHealModel ?? "gemini-4-hydrogen"}
                    onChange={(e) =>
                      setDraftSettings({
                        ...draftSettings,
                        selectorHealModel: e.target.value,
                      })
                    }
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100"
                  />
                </div>
              </div>
            </div>

            {/* Agent Context Budgets */}
            <div className="lg:col-span-2 rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4">
              <div className="border-b border-slate-800 pb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
                Agent Context Budgets (chars per coding client)
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
                {(
                  [
                    ["opencode", "OpenCode"],
                    ["dsh", "DSH"],
                    ["hermes", "Hermes"],
                    ["pi", "Pi"],
                    ["omp", "OMP"],
                  ] as const
                ).map(([key, label]) => (
                  <div key={key}>
                    <label className="block text-xs text-slate-400 mb-1">{label}</label>
                    <input
                      type="number"
                      min={2000}
                      step={1000}
                      value={draftSettings.contextBudgets[key]}
                      onChange={(e) =>
                        setDraftSettings({
                          ...draftSettings,
                          contextBudgets: {
                            ...draftSettings.contextBudgets,
                            [key]: Number(e.target.value),
                          },
                        })
                      }
                      className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums"
                    />
                  </div>
                ))}
              </div>
              <div className="max-w-xs">
                <label className="block text-xs text-slate-400 mb-1">Web submissions per provider / rolling minute</label>
                <input type="number" min={1} max={600} step={1} value={draftSettings.webDispatchesPerMinute}
                  onChange={(e) => setDraftSettings({ ...draftSettings, webDispatchesPerMinute: Number(e.target.value) })}
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 tabular-nums" />
              </div>
            </div>
          </div>

          <div className="flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={() => settings && setDraftSettings(JSON.parse(JSON.stringify(settings)))}
              className="rounded border border-slate-700 bg-slate-900 px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 cursor-pointer"
            >
              Reset Unsaved Changes
            </button>
            <button
              type="submit"
              disabled={savingSettings}
              className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
            >
              <Save className="h-3.5 w-3.5" />
              {savingSettings ? "Saving..." : "Save Runtime Settings"}
            </button>
          </div>
        </form>
      )}

      {subTab === "security" && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Gateway Bearer API Key */}
          <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4">
            <div className="flex items-center gap-2 border-b border-slate-800 pb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
              <KeyRound className="h-3.5 w-3.5 text-cyan-400" />
              Gateway Bearer API Key (/v1/*)
            </div>
            <div className="flex gap-2">
              <input
                type={showGatewayKey ? "text" : "password"}
                readOnly
                value={gatewayApiKey}
                className="flex-1 rounded border border-slate-700 bg-[#0B101B] px-3 py-2 font-mono text-xs text-emerald-300"
              />
              <button
                type="button"
                onClick={() => setShowGatewayKey((v) => !v)}
                className="rounded border border-slate-700 bg-slate-900 px-2.5 text-slate-300 hover:bg-slate-800 cursor-pointer"
              >
                {showGatewayKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(gatewayApiKey);
                  setCopiedKey(true);
                  window.setTimeout(() => setCopiedKey(false), 1500);
                }}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                {copiedKey ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedKey ? "Copied" : "Copy"}
              </button>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={rotating}
                onClick={() => void handleRotateGatewayKey(false)}
                className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                Auto-Rotate Key
              </button>
            </div>

            <div className="pt-2 border-t border-slate-800 space-y-2">
              <label className="block text-xs text-slate-400">Or Set Custom Bearer Key</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={customGatewayKey}
                  onChange={(e) => setCustomGatewayKey(e.target.value)}
                  placeholder="wm_live_custom..."
                  className="flex-1 rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100"
                />
                <button
                  type="button"
                  disabled={rotating || !customGatewayKey.trim()}
                  onClick={() => void handleRotateGatewayKey(true)}
                  className="rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                >
                  Apply
                </button>
              </div>
            </div>
          </div>

          {/* Admin Password */}
          <form
            onSubmit={(e) => void handleUpdatePassword(e)}
            className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4"
          >
            <div className="border-b border-slate-800 pb-2.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
              Change Admin Dashboard Password
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">New Password (min 8 characters)</label>
              <input
                type="password"
                minLength={8}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Confirm New Password</label>
              <input
                type="password"
                minLength={8}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100"
              />
            </div>
            <button
              type="submit"
              disabled={rotating || !newPassword}
              className="rounded bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
            >
              Update Admin Password
            </button>
          </form>

          {/* Config Backup & Restore */}
          <form
            onSubmit={(e) => void handleRestoreBackup(e)}
            className="lg:col-span-2 rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-2.5">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                <span className="inline-flex items-center gap-2">
                  Full Store Backup &amp; Restore
                  <HelpTip title="Backup contents">
                    Includes routing, providers, settings and encrypted secrets. Keep the file private: treat
                    it like a password vault.
                  </HelpTip>
                </span>
              </span>
              <button
                type="button"
                onClick={() => void handleDownloadBackup()}
                className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5 text-blue-400" />
                Download Backup JSON
              </button>
            </div>
            <p className="text-xs text-slate-400">
              Secrets remain AES-256-GCM encrypted inside the backup payload. Paste a previously exported
              backup JSON below to restore providers, combos, and settings.
            </p>
            <textarea
              rows={5}
              value={restoreJson}
              onChange={(e) => setRestoreJson(e.target.value)}
              placeholder='{"version": 2, "settings": {...}, ...}'
              className="w-full rounded border border-slate-700 bg-[#0B101B] p-3 font-mono text-xs text-slate-200"
            />
            <button
              type="submit"
              disabled={restoring || !restoreJson.trim()}
              className="inline-flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/15 px-3.5 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50 cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5" />
              {restoring ? "Restoring..." : "Restore From Backup JSON"}
            </button>
          </form>
        </div>
      )}
    </div>
  );
};
