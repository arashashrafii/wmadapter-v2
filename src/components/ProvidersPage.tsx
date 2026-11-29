import React, { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink,
  FileJson,
  Globe,
  KeyRound,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  Stethoscope,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  type AdminProvider,
  type BrowserDriverMode,
  type ProviderActionRequest,
  type ProviderActionResponse,
  wmadapterClient,
} from "../api/wmadapterClient";
import {
  CircuitBreakerBadge,
  ProviderStateBadge,
  TosClassTag,
} from "./StatusBadge";

interface ProvidersPageProps {
  providers: AdminProvider[];
  driverMode: BrowserDriverMode;
  busyProviderId: string | null;
  onProviderAction: (
    providerId: string,
    action: ProviderActionRequest["action"],
    payload?: ProviderActionRequest["payload"],
  ) => Promise<ProviderActionResponse | void>;
  onOpenRemoteAuth: (provider: AdminProvider) => void;
  onRefresh: () => Promise<void>;
  onNotify: (kind: "ok" | "warn" | "err", text: string) => void;
}

export const ProvidersPage: React.FC<ProvidersPageProps> = ({
  providers,
  driverMode,
  busyProviderId,
  onProviderAction,
  onOpenRemoteAuth,
  onRefresh,
  onNotify,
}) => {
  const [doctorReports, setDoctorReports] = useState<
    Record<string, NonNullable<ProviderActionResponse["doctorChecks"]>>
  >({});
  const [keyDrawerProviderId, setKeyDrawerProviderId] = useState<string | null>(null);
  const [discoveringProviderId, setDiscoveringProviderId] = useState<string | null>(null);
  const [togglingModelKey, setTogglingModelKey] = useState<string | null>(null);

  // Add Gemini Key form
  const [newProjectLabel, setNewProjectLabel] = useState("");
  const [newApiKey, setNewApiKey] = useState("");
  const [newRpmLimit, setNewRpmLimit] = useState(15);
  const [newRpdLimit, setNewRpdLimit] = useState(1500);
  const [selectedModels, setSelectedModels] = useState<string[]>([
    "gemini-4-hydrogen",
    "gemini-3.8-flash",
    "gemini-3.6-flash",
  ]);

  // Add Custom OpenAI API modal
  const [showCustomModal, setShowCustomModal] = useState(false);
  const [customName, setCustomName] = useState("");
  const [customBaseUrl, setCustomBaseUrl] = useState("https://openrouter.ai/api/v1");
  const [customApiKey, setCustomApiKey] = useState("");
  const [customModelsText, setCustomModelsText] = useState("qwen/qwen3-coder:free");

  // Proxy Modal
  const [proxyProvider, setProxyProvider] = useState<AdminProvider | null>(null);
  const [proxyEnabled, setProxyEnabled] = useState(false);
  const [proxyUrl, setProxyUrl] = useState("");
  const [proxyUser, setProxyUser] = useState("");
  const [proxyPass, setProxyPass] = useState("");

  // StorageState Import/Export Modal
  const [stateProvider, setStateProvider] = useState<AdminProvider | null>(null);
  const [stateJson, setStateJson] = useState("");

  const safeApis = providers.filter(
    (p) => p.kind === "official_api_pool" || p.kind === "custom_openai_api",
  );
  const browserSessions = providers.filter((p) => p.kind === "browser_session");
  const keyDrawerProvider = providers.find((p) => p.id === keyDrawerProviderId) ?? null;

  const handleDoctor = async (providerId: string) => {
    const res = await onProviderAction(providerId, "run_doctor");
    if (res && res.doctorChecks) {
      setDoctorReports((prev) => ({ ...prev, [providerId]: res.doctorChecks! }));
    }
  };

  const handleDiscoverModels = async (provider: AdminProvider) => {
    setDiscoveringProviderId(provider.id);
    try {
      const res = await wmadapterClient.discoverModels(provider.id);
      onNotify(
        "ok",
        `Discovered ${res.discovered.length} models on ${provider.name} (${res.newlyAddedCount} new)`,
      );
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Model discovery failed");
    } finally {
      setDiscoveringProviderId(null);
    }
  };

  const handleToggleModel = async (providerId: string, modelId: string) => {
    const key = `${providerId}::${modelId}`;
    setTogglingModelKey(key);
    try {
      const res = await wmadapterClient.toggleModelEnabled(providerId, modelId);
      onNotify(
        res.model.isEnabled ? "ok" : "warn",
        `${res.model.isEnabled ? "Enabled" : "Disabled"} ${modelId} on ${providerId}`,
      );
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to toggle model");
    } finally {
      setTogglingModelKey(null);
    }
  };

  const handleAddKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyDrawerProvider || !newApiKey.trim()) return;
    await onProviderAction(keyDrawerProvider.id, "add_api_key", {
      projectLabel: newProjectLabel.trim() || "gemini-free-project",
      apiKey: newApiKey.trim(),
      rpmLimit: newRpmLimit,
      rpdLimit: newRpdLimit,
      assignedModels: selectedModels.length > 0 ? selectedModels : ["gemini-4-hydrogen"],
    });
    setNewProjectLabel("");
    setNewApiKey("");
  };

  const handleAddCustomApi = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await wmadapterClient.addCustomApi({
        name: customName.trim(),
        baseUrl: customBaseUrl.trim(),
        apiKey: customApiKey.trim(),
        models: customModelsText
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      });
      onNotify("ok", `Added custom provider ${customName}`);
      setShowCustomModal(false);
      setCustomName("");
      setCustomApiKey("");
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to add custom API");
    }
  };

  const handleDeleteCustom = async (id: string) => {
    try {
      await wmadapterClient.deleteCustomApi(id);
      onNotify("warn", `Removed custom provider ${id}`);
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to remove custom API");
    }
  };

  const openProxyModal = (p: AdminProvider) => {
    setProxyProvider(p);
    setProxyEnabled(Boolean(p.proxy?.enabled));
    setProxyUrl(p.proxy?.url ?? "");
    setProxyUser(p.proxy?.username ?? "");
    setProxyPass("");
  };

  const handleSaveProxy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!proxyProvider) return;
    try {
      await wmadapterClient.updateProviderProxy(proxyProvider.id, {
        enabled: proxyEnabled,
        url: proxyUrl.trim(),
        username: proxyUser.trim(),
        password: proxyPass.trim() || undefined,
      });
      onNotify("ok", `Saved proxy configuration for ${proxyProvider.name}`);
      setProxyProvider(null);
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to update proxy");
    }
  };

  const openStorageStateModal = async (p: AdminProvider) => {
    setStateProvider(p);
    try {
      const res = await wmadapterClient.getStorageState(p.id);
      setStateJson(res.storageStateJson);
    } catch {
      setStateJson("{}");
    }
  };

  const handleImportState = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!stateProvider) return;
    try {
      await wmadapterClient.importStorageState(stateProvider.id, stateJson);
      onNotify("ok", `Encrypted storageState.json imported for ${stateProvider.name}`);
      setStateProvider(null);
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to import storageState");
    }
  };

  const handleDownloadState = () => {
    if (!stateProvider) return;
    const blob = new Blob([stateJson], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${stateProvider.id}-storageState.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const toggleModelSelection = (modelId: string) => {
    setSelectedModels((prev) =>
      prev.includes(modelId) ? prev.filter((m) => m !== modelId) : [...prev, modelId],
    );
  };

  const renderProviderCard = (provider: AdminProvider) => {
    const isBusy = busyProviderId === provider.id;
    const isPaused = provider.state === "DISABLED";
    const checks = doctorReports[provider.id];

    return (
      <div
        key={provider.id}
        className="rounded-lg border border-slate-800 bg-[#111827] flex flex-col justify-between"
      >
        <div className="p-5 space-y-4">
          {/* Header */}
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h3 className="text-base font-semibold text-slate-100">{provider.name}</h3>
                <TosClassTag tosClass={provider.tosClass} />
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-xs text-slate-400">
                <span>id: {provider.id}</span>
                <span>·</span>
                <span>
                  {provider.kind === "browser_session"
                    ? driverMode === "simulated"
                      ? "Sandbox Simulation"
                      : "Playwright Chromium"
                    : provider.baseUrl || "generativelanguage.googleapis.com"}
                </span>
                {provider.kind === "browser_session" && (
                  <>
                    <span>·</span>
                    <span className={provider.proxy?.enabled ? "text-cyan-300" : "text-slate-500"}>
                      Proxy: {provider.proxy?.enabled ? provider.proxy.url : "Direct"}
                    </span>
                  </>
                )}
              </div>
            </div>
            <ProviderStateBadge
              state={provider.state}
              cooldownSeconds={provider.resilience.cooldownRemainingSeconds}
            />
          </div>

          {/* Discovered Models & Metrics */}
          <div className="space-y-2 border-y border-slate-800/80 py-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                Discovered Models ({provider.discoveredModels?.length ?? provider.models.length})
              </span>
              <div className="flex items-center gap-4 font-mono text-xs text-slate-300 tabular-nums">
                <span>{provider.requestsToday} req today</span>
                <span>{provider.avgLatencyMs}ms avg</span>
              </div>
            </div>

            {provider.discoveredModels && provider.discoveredModels.length > 0 ? (
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {provider.discoveredModels.map((m) => {
                  const toggleKey = `${provider.id}::${m.id}`;
                  const isToggling = togglingModelKey === toggleKey;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      disabled={isToggling}
                      onClick={() => void handleToggleModel(provider.id, m.id)}
                      title="Click to enable or disable model in Task Category Load Distributor"
                      className={`flex items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-left transition-colors cursor-pointer ${
                        m.isEnabled
                          ? "border-slate-800 bg-[#0B101B] hover:border-slate-700"
                          : "border-slate-800/60 bg-[#080B12] opacity-55 hover:opacity-80"
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span
                            className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                              m.isEnabled ? "bg-emerald-400" : "bg-slate-600"
                            }`}
                          />
                          <code className="truncate font-mono text-[11px] text-slate-100">
                            {m.id}
                          </code>
                        </div>
                        <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400">
                          {m.capabilities.join(" · ")}
                        </div>
                      </div>
                      <div className="shrink-0 text-right font-mono text-[10px] tabular-nums">
                        <div className={m.isEnabled ? "text-cyan-300" : "text-slate-500"}>
                          {m.stats.requestsLastHour} 1h
                        </div>
                        <div className="text-slate-500">{m.stats.requestsToday} d</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-300">
                {provider.models.join(" · ")}
              </div>
            )}
          </div>

          {/* 3-Layer Resilience */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-slate-800 rounded-md border border-slate-800/90 bg-[#0B101B] p-3">
            <div className="pb-2 sm:pb-0 sm:pr-3">
              <div className="text-[11px] text-slate-400">1. Circuit Breaker</div>
              <div className="mt-1 flex items-center justify-between">
                <CircuitBreakerBadge state={provider.resilience.circuitBreaker.state} />
                <span className="font-mono text-xs text-slate-400 tabular-nums">
                  {provider.resilience.circuitBreaker.failureCount}/
                  {provider.resilience.circuitBreaker.failureThreshold} fails
                </span>
              </div>
            </div>

            <div className="pt-2 sm:pt-0 sm:px-3">
              <div className="text-[11px] text-slate-400">2. Cooldown / Backoff</div>
              <div className="mt-1 font-mono text-xs tabular-nums">
                {provider.resilience.cooldownRemainingSeconds > 0 ? (
                  <span className="text-amber-300">
                    {provider.resilience.cooldownRemainingSeconds}s remaining
                  </span>
                ) : (
                  <span className="text-emerald-400">0s · Ready</span>
                )}
              </div>
            </div>

            <div className="pt-2 sm:pt-0 sm:pl-3">
              <div className="text-[11px] text-slate-400">3. Auth / Challenge Freeze</div>
              <div className="mt-1 font-mono text-xs">
                {provider.state === "CHALLENGE_PAUSED" || provider.state === "NEEDS_AUTH" ? (
                  <span className="text-rose-300">{provider.reasonCode}</span>
                ) : (
                  <span className="text-slate-300">Clear</span>
                )}
              </div>
            </div>
          </div>

          {/* Gemini Key Pool Preview */}
          {provider.kind === "official_api_pool" && (
            <div className="rounded-md border border-slate-800 bg-[#0B101B] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium text-slate-200">
                  Google AI Studio Key Pool ({provider.apiKeys?.length ?? 0} keys encrypted)
                </div>
                <button
                  type="button"
                  onClick={() => setKeyDrawerProviderId(provider.id)}
                  className="inline-flex items-center gap-1.5 rounded border border-blue-500/35 bg-blue-500/10 px-2.5 py-1 text-xs font-medium text-blue-300 hover:bg-blue-500/20 whitespace-nowrap cursor-pointer"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  Manage Gemini Keys
                </button>
              </div>
              {provider.apiKeys && provider.apiKeys.length > 0 ? (
                <div className="mt-2.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {provider.apiKeys.map((k) => (
                    <div
                      key={k.id}
                      className="rounded border border-slate-800/90 bg-[#111827] px-2.5 py-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="truncate font-medium text-slate-200">{k.projectLabel}</span>
                        <span
                          className={`font-mono text-[10px] ${
                            k.status === "ACTIVE"
                              ? "text-emerald-400"
                              : k.status === "COOLDOWN"
                                ? "text-amber-300"
                                : "text-slate-500"
                          }`}
                        >
                          {k.status}
                          {k.cooldownRemainingSeconds > 0 ? ` ${k.cooldownRemainingSeconds}s` : ""}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between font-mono text-[11px] text-slate-400 tabular-nums">
                        <span>{k.maskedKey}</span>
                        <span>
                          {k.rpmUsed}/{k.rpmLimit} RPM
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="mt-2 text-xs text-amber-300/90">
                  No Google AI Studio API keys added yet. Click &ldquo;Manage Gemini Keys&rdquo; to enable direct REST execution.
                </div>
              )}
            </div>
          )}

          {/* Doctor Output */}
          {checks && (
            <div className="rounded-md border border-slate-700/80 bg-[#0B101B] p-3 space-y-1.5">
              <div className="text-xs font-medium text-slate-200">Diagnostic Probe</div>
              {checks.map((c) => (
                <div key={c.check} className="flex items-center justify-between gap-2 text-xs">
                  <span className="inline-flex items-center gap-1.5 text-slate-300">
                    {c.status === "pass" ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                    ) : c.status === "warn" ? (
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
                    )}
                    {c.check}
                  </span>
                  <span className="font-mono text-[11px] text-slate-400">{c.detail}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Action Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-[#0D1320] px-5 py-3 rounded-b-lg">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleDoctor(provider.id)}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <Stethoscope className="h-3.5 w-3.5 text-cyan-400" />
              Doctor
            </button>

            <button
              type="button"
              disabled={discoveringProviderId === provider.id}
              onClick={() => void handleDiscoverModels(provider)}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <ScanSearch
                className={`h-3.5 w-3.5 text-blue-400 ${
                  discoveringProviderId === provider.id ? "animate-pulse" : ""
                }`}
              />
              {discoveringProviderId === provider.id ? "Discovering..." : "Discover Models"}
            </button>

            {provider.kind === "browser_session" && (
              <>
                <button
                  type="button"
                  onClick={() => onOpenRemoteAuth(provider)}
                  className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    provider.state === "CHALLENGE_PAUSED" || provider.state === "NEEDS_AUTH"
                      ? "border-rose-500/40 bg-rose-600/20 text-rose-200 hover:bg-rose-600/30"
                      : "border-blue-500/35 bg-blue-500/10 text-blue-200 hover:bg-blue-500/20"
                  }`}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Login / Solve Challenge
                </button>
                <button
                  type="button"
                  onClick={() => openProxyModal(provider)}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                >
                  <Globe className="h-3.5 w-3.5 text-slate-400" />
                  Proxy
                </button>
                <button
                  type="button"
                  onClick={() => void openStorageStateModal(provider)}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                >
                  <FileJson className="h-3.5 w-3.5 text-slate-400" />
                  storageState
                </button>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {provider.kind === "browser_session" && provider.state === "HEALTHY" && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onProviderAction(provider.id, "simulate_challenge")}
                title="Test Queue Freeze on Captcha/Turnstile"
                className="rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-[11px] text-amber-300 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
              >
                Test Challenge Freeze
              </button>
            )}

            <button
              type="button"
              disabled={isBusy}
              onClick={() => void onProviderAction(provider.id, isPaused ? "resume" : "pause")}
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              {isPaused ? (
                <>
                  <Play className="h-3.5 w-3.5 text-emerald-400" />
                  Resume
                </>
              ) : (
                <>
                  <Pause className="h-3.5 w-3.5 text-amber-400" />
                  Pause
                </>
              )}
            </button>

            <button
              type="button"
              disabled={isBusy}
              onClick={() => void onProviderAction(provider.id, "reset_breaker")}
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5 text-slate-400" />
              Reset Breaker
            </button>

            {provider.kind === "custom_openai_api" && (
              <button
                type="button"
                onClick={() => void handleDeleteCustom(provider.id)}
                className="rounded border border-rose-500/35 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20 cursor-pointer"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Providers &amp; Remote Auth
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Configure Google Gemini Free API pools, custom OpenAI-compatible endpoints, VPS proxies, and live remote browser logins.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowCustomModal(true)}
          className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" />
          Add Custom OpenAI API
        </button>
      </div>

      {/* Section 1: Safe APIs */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Official Free-Tier &amp; Custom OpenAI-Compatible APIs
          </h2>
          <span className="text-xs text-emerald-400 font-mono">tos: safe</span>
        </div>
        <div className="grid grid-cols-1 gap-4">{safeApis.map(renderProviderCard)}</div>
      </section>

      {/* Section 2: Browser-Backed Sessions */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Browser-Backed Web Sessions (Playwright / CDP Stream)
          </h2>
          <span className="text-xs text-amber-300 font-mono">tos: experimental/web</span>
        </div>
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {browserSessions.map(renderProviderCard)}
        </div>
      </section>

      {/* Gemini Keys Drawer */}
      {keyDrawerProvider && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/70">
          <div className="flex h-full w-full max-w-xl flex-col border-l border-slate-800 bg-[#0F172A] shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
              <div>
                <h3 className="text-base font-semibold text-slate-100">
                  Google Gemini Free-Tier Key Pool
                </h3>
                <p className="text-xs text-slate-400">
                  Encrypted at rest with AES-256-GCM · Automatic rotation on HTTP 429
                </p>
              </div>
              <button
                type="button"
                onClick={() => setKeyDrawerProviderId(null)}
                className="rounded p-1.5 text-slate-400 hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Project Keys ({keyDrawerProvider.apiKeys?.length ?? 0})
                </span>
                <button
                  type="button"
                  onClick={() => void onProviderAction(keyDrawerProvider.id, "rotate_key")}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
                >
                  <RefreshCw className="h-3 w-3 text-blue-400" />
                  Rotate Order
                </button>
              </div>

              <div className="space-y-3">
                {(keyDrawerProvider.apiKeys ?? []).map((k) => (
                  <div
                    key={k.id}
                    className="rounded-lg border border-slate-800 bg-[#111827] p-3.5 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-slate-100">
                            {k.projectLabel}
                          </span>
                          <span
                            className={`font-mono text-[11px] ${
                              k.status === "ACTIVE"
                                ? "text-emerald-400"
                                : k.status === "COOLDOWN"
                                  ? "text-amber-300"
                                  : "text-slate-500"
                            }`}
                          >
                            {k.status}
                            {k.cooldownRemainingSeconds > 0
                              ? ` · ${k.cooldownRemainingSeconds}s`
                              : ""}
                          </span>
                        </div>
                        <div className="mt-1 font-mono text-xs text-slate-400">
                          {k.maskedKey} · {k.assignedModels.join(", ")}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            void onProviderAction(keyDrawerProvider.id, "toggle_api_key", {
                              keyId: k.id,
                            })
                          }
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 cursor-pointer"
                        >
                          {k.status === "DISABLED" ? "Enable" : "Disable"}
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            void onProviderAction(keyDrawerProvider.id, "remove_api_key", {
                              keyId: k.id,
                            })
                          }
                          className="rounded border border-slate-800 bg-slate-900 p-1 text-slate-400 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <form
                onSubmit={(e) => void handleAddKey(e)}
                className="rounded-lg border border-slate-800 bg-[#111827] p-4 space-y-3"
              >
                <div className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  Add Google AI Studio API Key
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">GCP Project Label</label>
                    <input
                      type="text"
                      value={newProjectLabel}
                      onChange={(e) => setNewProjectLabel(e.target.value)}
                      placeholder="e.g. gcp-free-01"
                      className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">API Key</label>
                    <input
                      type="password"
                      required
                      value={newApiKey}
                      onChange={(e) => setNewApiKey(e.target.value)}
                      placeholder="AIza..."
                      className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">RPM Limit</label>
                    <input
                      type="number"
                      value={newRpmLimit}
                      onChange={(e) => setNewRpmLimit(Number(e.target.value))}
                      className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">RPD Limit</label>
                    <input
                      type="number"
                      value={newRpdLimit}
                      onChange={(e) => setNewRpdLimit(Number(e.target.value))}
                      className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {[
                    "gemini-4-hydrogen",
                    "gemini-3.8-flash",
                    "gemini-3.6-flash",
                    "gemini-3.5-flash-lite",
                  ].map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => toggleModelSelection(m)}
                      className={`rounded border px-2 py-1 font-mono text-[11px] cursor-pointer ${
                        selectedModels.includes(m)
                          ? "border-blue-500/50 bg-blue-500/15 text-blue-200"
                          : "border-slate-700 bg-[#0B101B] text-slate-400"
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                <div className="flex justify-end">
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Encrypt &amp; Save Key
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* Add Custom OpenAI API Modal */}
      {showCustomModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={(e) => void handleAddCustomApi(e)}
            className="w-full max-w-md rounded-lg border border-slate-700 bg-[#111827] p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-semibold text-slate-100">
                Add Custom OpenAI-Compatible API
              </h3>
              <button
                type="button"
                onClick={() => setShowCustomModal(false)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Provider Name</label>
              <input
                type="text"
                required
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                placeholder="OpenRouter Free / Groq / NVIDIA NIM"
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Base URL</label>
              <input
                type="url"
                required
                value={customBaseUrl}
                onChange={(e) => setCustomBaseUrl(e.target.value)}
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">API Key (Encrypted)</label>
              <input
                type="password"
                value={customApiKey}
                onChange={(e) => setCustomApiKey(e.target.value)}
                placeholder="Bearer key (optional for local Ollama)"
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="block text-xs text-slate-400 mb-1">Models (comma-separated)</label>
              <input
                type="text"
                required
                value={customModelsText}
                onChange={(e) => setCustomModelsText(e.target.value)}
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowCustomModal(false)}
                className="rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 cursor-pointer"
              >
                Save Provider
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Per-Provider VPS Proxy Modal */}
      {proxyProvider && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={(e) => void handleSaveProxy(e)}
            className="w-full max-w-md rounded-lg border border-slate-700 bg-[#111827] p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-semibold text-slate-100">
                Per-Provider VPS Proxy — {proxyProvider.name}
              </h3>
              <button
                type="button"
                onClick={() => setProxyProvider(null)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => setProxyEnabled((v) => !v)}
              className={`w-full rounded border px-3 py-2 text-left text-xs cursor-pointer ${
                proxyEnabled
                  ? "border-blue-500/40 bg-blue-500/10 text-blue-200"
                  : "border-slate-700 bg-[#0B101B] text-slate-400"
              }`}
            >
              Proxy Egress: {proxyEnabled ? "ENABLED" : "DISABLED (Direct VPS IP)"}
            </button>
            <div>
              <label className="block text-xs text-slate-400 mb-1">
                Proxy URL (http://, https://, socks5://)
              </label>
              <input
                type="text"
                value={proxyUrl}
                onChange={(e) => setProxyUrl(e.target.value)}
                placeholder="socks5://residential-proxy.example:1080"
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs text-slate-400 mb-1">Username</label>
                <input
                  type="text"
                  value={proxyUser}
                  onChange={(e) => setProxyUser(e.target.value)}
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400 mb-1">Password (AES-256-GCM)</label>
                <input
                  type="password"
                  value={proxyPass}
                  onChange={(e) => setProxyPass(e.target.value)}
                  placeholder={proxyProvider.proxy?.hasPassword ? "•••••••• (unchanged)" : "Optional"}
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setProxyProvider(null)}
                className="rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 cursor-pointer"
              >
                Save Proxy
              </button>
            </div>
          </form>
        </div>
      )}

      {/* storageState.json Import/Export Modal */}
      {stateProvider && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <form
            onSubmit={(e) => void handleImportState(e)}
            className="w-full max-w-lg rounded-lg border border-slate-700 bg-[#111827] p-5 space-y-4 shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-semibold text-slate-100">
                Encrypted storageState.json — {stateProvider.name}
              </h3>
              <button
                type="button"
                onClick={() => setStateProvider(null)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <textarea
              rows={10}
              value={stateJson}
              onChange={(e) => setStateJson(e.target.value)}
              className="w-full rounded border border-slate-700 bg-[#0B101B] p-3 font-mono text-[11px] text-slate-200 focus:border-blue-500 focus:outline-none"
            />
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={handleDownloadState}
                className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 cursor-pointer"
              >
                <Download className="h-3.5 w-3.5" />
                Export JSON
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setStateProvider(null)}
                  className="rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300 cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 cursor-pointer"
                >
                  <Upload className="h-3.5 w-3.5" />
                  Encrypt &amp; Import
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
