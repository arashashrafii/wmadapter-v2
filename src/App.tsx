import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Cpu,
  FileCode2,
  GitFork,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  PauseOctagon,
  PlayCircle,
  ScrollText,
  Server,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import {
  type AdminJobsResponse,
  type AdminOverviewResponse,
  type AdminProvider,
  type AntiBotPolicy,
  type AuthStatusResponse,
  type ChallengeLinkStreamNotice,
  type DistributionPolicy,
  type DistributionStatsResponse,
  type GatewayLogEntry,
  type HealSelectorsResult,
  type LogCategory,
  type PlaygroundChatResponse,
  type ProviderActionRequest,
  type ProviderActionResponse,
  type RoutingCombo,
  type TaskCategory,
  type TaskCategoryBucket,
  type WMAdapterSettings,
  wmadapterClient,
} from "./api/wmadapterClient";
import { ChallengeVerifyPage } from "./components/ChallengeVerifyPage";
import { ClientsHubPage } from "./components/ClientsHubPage";
import { EvolutionCenterPage } from "./components/EvolutionCenterPage";
import { LiveQueuePage } from "./components/LiveQueuePage";
import { LoginScreen } from "./components/LoginScreen";
import { LogsSettingsPage } from "./components/LogsSettingsPage";
import { OnboardingWizard } from "./components/OnboardingWizard";
import { OverviewPage } from "./components/OverviewPage";
import { ProvidersPage } from "./components/ProvidersPage";
import { RemoteBrowserModal } from "./components/RemoteBrowserModal";
import { RoutingCombosPage } from "./components/RoutingCombosPage";

type NavTab = "overview" | "providers" | "routing" | "jobs" | "clients" | "evolution" | "logs";

const NAV_ITEMS: Array<{ id: NavTab; label: string; icon: React.FC<{ className?: string }> }> = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "providers", label: "Providers & Auth", icon: Server },
  { id: "routing", label: "Routing & Combos", icon: GitFork },
  { id: "jobs", label: "Live Queue & Jobs", icon: ListChecks },
  { id: "clients", label: "Clients & Snippets", icon: FileCode2 },
  { id: "evolution", label: "Evolution Center", icon: Sparkles },
  { id: "logs", label: "Logs & Settings", icon: ScrollText },
];

function tabPath(tab: NavTab): string {
  return tab === "overview" ? "/" : `/${tab}`;
}

function tabFromUrl(): NavTab {
  const path = window.location.pathname.replace(/^\/+|\/+$/g, "");
  return NAV_ITEMS.find((item) => item.id === path)?.id ?? "overview";
}

export const App: React.FC = () => {
  const [authStatus, setAuthStatus] = useState<AuthStatusResponse | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  const [activeTab, setActiveTabState] = useState<NavTab>(tabFromUrl);
  const setActiveTab = useCallback((tab: NavTab) => {
    const path = tabPath(tab);
    if (location.pathname !== path) history.pushState(null, "", path);
    setActiveTabState(tab);
  }, []);
  useEffect(() => {
    const onPopState = () => setActiveTabState(tabFromUrl());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  const followTabLink = (event: React.MouseEvent<HTMLAnchorElement>, tab: NavTab) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    setActiveTab(tab);
    event.preventDefault();
  };
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const [overview, setOverview] = useState<AdminOverviewResponse | null>(null);
  const [distributionStats, setDistributionStats] = useState<DistributionStatsResponse | null>(null);
  const [providers, setProviders] = useState<AdminProvider[]>([]);
  const [combos, setCombos] = useState<RoutingCombo[]>([]);
  const [categories, setCategories] = useState<TaskCategoryBucket[]>([]);
  const [jobsData, setJobsData] = useState<AdminJobsResponse>({
    jobs: [],
    activeCount: 0,
    queuedCount: 0,
  });
  const [logs, setLogs] = useState<GatewayLogEntry[]>([]);
  const [logCategory, setLogCategory] = useState<LogCategory | "all">("all");
  const [settings, setSettings] = useState<WMAdapterSettings | null>(null);
  const [challengePinConfigured, setChallengePinConfigured] = useState(false);
  const [gatewayApiKey, setGatewayApiKey] = useState<string>("");

  const [loading, setLoading] = useState(true);
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [remoteAuthProvider, setRemoteAuthProvider] = useState<AdminProvider | null>(null);
  const [toast, setToast] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);

  const notify = useCallback((kind: "ok" | "warn" | "err", text: string) => {
    setToast({ kind, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 3800);
    return () => window.clearTimeout(t);
  }, [toast]);

  const checkAuth = useCallback(async () => {
    try {
      const status = await wmadapterClient.getAuthStatus();
      setAuthStatus(status);
    } catch {
      setAuthStatus(null);
    } finally {
      setAuthChecked(true);
    }
  }, []);

  useEffect(() => {
    wmadapterClient.setUnauthorizedHandler(() => {
      setAuthStatus((prev) => (prev ? { ...prev, authenticated: false } : prev));
    });
    void checkAuth();
  }, [checkAuth]);

  const fetchAll = useCallback(async () => {
    if (!authStatus?.authenticated) return;
    try {
      const [ov, provs, cmb, cats, jbs, lgs, stg] = await Promise.all([
        wmadapterClient.getOverview(),
        wmadapterClient.getProviders(),
        wmadapterClient.getCombos(),
        wmadapterClient.getCategories(),
        wmadapterClient.getJobs(),
        wmadapterClient.getLogs(logCategory),
        wmadapterClient.getSettings(),
      ]);
      setOverview(ov);
      setProviders(provs.providers);
      setCombos(cmb.combos);
      setCategories(cats.categories);
      setDistributionStats(cats.distribution);
      setJobsData(jbs);
      setLogs(lgs.logs);
      setSettings(stg.settings);
      setChallengePinConfigured(Boolean(stg.challengePinConfigured));
      setGatewayApiKey(stg.gatewayApiKey);
    } catch (err) {
      notify("err", err instanceof Error ? err.message : "Failed to load gateway telemetry");
    } finally {
      setLoading(false);
    }
  }, [authStatus?.authenticated, logCategory, notify]);

  useEffect(() => {
    if (authStatus?.authenticated) {
      void fetchAll();
    }
  }, [authStatus?.authenticated, fetchAll]);

  useEffect(() => {
    if (!authStatus?.authenticated || remoteAuthProvider) return;
    const timer = window.setInterval(() => {
      void fetchAll();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [authStatus?.authenticated, fetchAll, remoteAuthProvider]);

  const closeRemoteAuth = useCallback(() => setRemoteAuthProvider(null), []);
  const handleRemoteSessionSaved = useCallback(async () => {
    if (!remoteAuthProvider) return;
    notify("ok", `Saved browser session for ${remoteAuthProvider.name}`);
    await fetchAll();
  }, [fetchAll, notify, remoteAuthProvider]);

  const handleProviderAction = async (
    providerId: string,
    action: ProviderActionRequest["action"],
    payload?: ProviderActionRequest["payload"],
  ): Promise<ProviderActionResponse | void> => {
    setBusyProviderId(providerId);
    try {
      const res = await wmadapterClient.performProviderAction(providerId, { action, payload });
      notify(res.ok ? "ok" : "warn", res.message);
      await fetchAll();
      return res;
    } catch (err) {
      notify("err", err instanceof Error ? err.message : "Provider action failed");
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleUpdateAntiBot = async (providerId: string, antiBot: AntiBotPolicy) => {
    await handleProviderAction(providerId, "update_antibot", { antiBot });
  };

  const handleEmergencyPause = async () => {
    const currentlyPaused = overview?.allWebProvidersPaused ?? false;
    try {
      const res = await wmadapterClient.emergencyToggleWebProviders(!currentlyPaused);
      notify(res.paused ? "warn" : "ok", res.message);
      await fetchAll();
    } catch (err) {
      notify("err", err instanceof Error ? err.message : "Emergency toggle failed");
    }
  };

  const handleSaveCombos = async (nextCombos: RoutingCombo[]) => {
    const res = await wmadapterClient.saveCombos(nextCombos);
    setCombos(res.combos);
    notify("ok", `Saved ${res.combos.length} routing combo definitions`);
    await fetchAll();
  };

  const handleUpdateCategory = async (
    category: TaskCategory,
    payload: {
      policy?: DistributionPolicy;
      modelKeys?: string[];
      preferGroundedSearch?: boolean;
    },
  ) => {
    const res = await wmadapterClient.updateCategory(category, payload);
    notify("ok", `Updated task category '${res.category.label}' (${res.category.policy})`);
    await fetchAll();
  };

  const handleCancelJob = async (jobId: string) => {
    const res = await wmadapterClient.cancelJob(jobId);
    notify("warn", `Cancelled inference job ${res.job.id}`);
    await fetchAll();
  };

  const handleClearLogs = async () => {
    await wmadapterClient.clearLogs();
    notify("ok", "Cleared gateway event logs");
    await fetchAll();
  };

  const handleSaveSettings = async (
    next: WMAdapterSettings,
    opts?: { newChallengePin?: string; clearChallengePin?: boolean },
  ) => {
    const saved = await wmadapterClient.saveSettings(next, opts);
    setSettings(saved.settings);
    if (typeof saved.challengePinConfigured === "boolean") {
      setChallengePinConfigured(saved.challengePinConfigured);
    }
    notify("ok", "Saved runtime & context budget settings");
    await fetchAll();
  };

  const handleStreamPlaygroundChat = async (
    req: {
      model: string;
      prompt: string;
      enableTestTool: boolean;
      taskHeader?: string;
      simulateChallenge?: boolean;
      simulateDomDrift?: boolean;
    },
    handlers: {
      onChallengeLink?: (info: ChallengeLinkStreamNotice) => void;
      onDomDrift?: (report: HealSelectorsResult) => void;
      onResult?: (res: PlaygroundChatResponse) => void;
      onError?: (err: {
        message: string;
        challengeUrl?: string;
        domDriftHealReport?: HealSelectorsResult;
      }) => void;
    },
  ) => {
    await wmadapterClient.streamPlaygroundChat(req, handlers);
    await fetchAll();
  };

  const handleLogout = async () => {
    await wmadapterClient.logout();
    setAuthStatus((prev) => (prev ? { ...prev, authenticated: false } : prev));
  };

  // Standalone one-time challenge verification route (completely isolated from admin shell/login)
  if (window.location.pathname.startsWith("/challenge/")) {
    const challengeToken = decodeURIComponent(
      window.location.pathname.slice("/challenge/".length).split("/")[0] || "",
    ).trim();
    return <ChallengeVerifyPage token={challengeToken} />;
  }

  if (!authChecked) {
    return (
      <div className="min-h-screen bg-[#080B12] text-slate-300 flex items-center justify-center text-xs font-mono">
        Connecting to WMAdapter V2 Control Plane...
      </div>
    );
  }

  if (authStatus?.onboardingRequired) {
    return (
      <OnboardingWizard
        onComplete={async () => {
          await checkAuth();
        }}
      />
    );
  }

  if (!authStatus?.authenticated) {
    return (
      <LoginScreen
        onSuccess={async () => {
          await checkAuth();
        }}
      />
    );
  }

  const antiBotAlerts = overview?.kpis.antiBotAlerts ?? 0;
  const activeRequests = overview?.kpis.activeRequests ?? 0;
  const gatewayHealthy = overview?.gatewayHealth === "ok";
  const gatewayReady = overview?.gatewayReady ?? false;
  const webPaused = overview?.allWebProvidersPaused ?? false;
  const driverMode = overview?.driverMode ?? authStatus.driverMode;

  return (
    <div className="min-h-screen bg-[#080B12] text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside
        className={`hidden md:flex flex-col border-r border-slate-800/90 bg-[#0B101B] transition-all duration-150 shrink-0 ${
          sidebarCollapsed ? "w-[68px]" : "w-[240px]"
        }`}
      >
        <div className="flex h-14 items-center justify-between border-b border-slate-800/90 px-4">
          {!sidebarCollapsed && (
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-7 w-7 items-center justify-center rounded-md border border-blue-500/40 bg-blue-600/20 text-blue-300 shrink-0">
                <Cpu className="h-4 w-4" />
              </div>
              <div className="truncate">
                <div className="text-sm font-bold tracking-tight text-slate-100">WMAdapter V2</div>
                <div className="font-mono text-[10px] text-slate-400">GATEWAY CONTROL</div>
              </div>
            </div>
          )}
          <button
            type="button"
            onClick={() => setSidebarCollapsed((c) => !c)}
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </button>
        </div>

        <nav className="flex-1 space-y-1 p-2.5">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            const badge =
              item.id === "providers" && antiBotAlerts > 0
                ? antiBotAlerts
                : item.id === "jobs" && activeRequests > 0
                  ? activeRequests
                  : null;
            return (
              <a
                key={item.id}
                href={tabPath(item.id)}
                aria-current={active ? "page" : undefined}
                onClick={(event) => followTabLink(event, item.id)}
                title={sidebarCollapsed ? item.label : undefined}
                className={`w-full flex items-center justify-between rounded-md px-3 py-2 text-xs font-medium transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? "bg-blue-600/15 text-blue-200 border border-blue-500/30"
                    : "text-slate-400 hover:bg-slate-900 hover:text-slate-100 border border-transparent"
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className={`h-4 w-4 shrink-0 ${active ? "text-blue-400" : "text-slate-400"}`} />
                  {!sidebarCollapsed && <span className="truncate">{item.label}</span>}
                </span>
                {!sidebarCollapsed && badge !== null && (
                  <span
                    className={`font-mono text-[10px] px-1.5 py-0.5 rounded tabular-nums ${
                      item.id === "providers"
                        ? "bg-rose-500/20 text-rose-300"
                        : "bg-cyan-500/20 text-cyan-300"
                    }`}
                  >
                    {badge}
                  </span>
                )}
              </a>
            );
          })}
        </nav>

        {!sidebarCollapsed && (
          <div className="border-t border-slate-800/90 p-3.5 text-[11px] text-slate-400 space-y-1.5">
            <div className="flex items-center justify-between font-mono">
              <span>API Base</span>
              <span className="text-slate-200">/v1</span>
            </div>
            <div className="flex items-center justify-between font-mono">
              <span>Driver</span>
              <span className={driverMode === "playwright" ? "text-emerald-300" : "text-amber-300"}>
                {driverMode === "playwright" ? "Playwright" : "Simulated"}
              </span>
            </div>
          </div>
        )}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden bg-black/75">
          <div className="w-64 bg-[#0B101B] border-r border-slate-800 flex flex-col">
            <div className="flex h-14 items-center justify-between border-b border-slate-800 px-4">
              <span className="text-sm font-bold text-slate-100">WMAdapter V2</span>
              <button
                type="button"
                onClick={() => setMobileMenuOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-100"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <nav className="flex-1 p-3 space-y-1">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = activeTab === item.id;
                return (
                  <a
                    key={item.id}
                    href={tabPath(item.id)}
                    aria-current={active ? "page" : undefined}
                    onClick={(event) => {
                      followTabLink(event, item.id);
                      setMobileMenuOpen(false);
                    }}
                    className={`w-full flex items-center gap-2.5 rounded-md px-3 py-2 text-xs font-medium ${
                      active ? "bg-blue-600/20 text-blue-200" : "text-slate-300"
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    {item.label}
                  </a>
                );
              })}
            </nav>
          </div>
        </div>
      )}

      {/* Main Content Shell */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Top Status Bar */}
        <header className="sticky top-0 z-30 flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-[#0B101B]/95 backdrop-blur px-4 sm:px-6 py-2.5">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="md:hidden rounded border border-slate-800 p-1.5 text-slate-300"
            >
              <Menu className="h-4 w-4" />
            </button>

            <div className="flex items-center gap-2 rounded border border-slate-800 bg-[#111827] px-2.5 py-1 text-xs whitespace-nowrap shrink-0">
              {gatewayHealthy ? (
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
              )}
              <span className={gatewayHealthy && gatewayReady ? "text-emerald-300" : "text-amber-300"}>
                {!gatewayHealthy ? "Gateway unavailable" : gatewayReady ? "Gateway ready" : "Gateway degraded"}
              </span>
            </div>

            <div className="flex items-center gap-1.5 rounded border border-slate-800 bg-[#111827] px-2.5 py-1 text-xs whitespace-nowrap shrink-0 tabular-nums">
              <Activity className="h-3.5 w-3.5 text-cyan-400" />
              <span className="text-slate-400">Active requests</span>
              <span className="font-mono font-semibold text-slate-100">{activeRequests}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {driverMode === "simulated" && (
              <span className="text-xs text-amber-300">Browser simulation enabled</span>
            )}

            <button
              type="button"
              onClick={() => void handleEmergencyPause()}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1 text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                webPaused
                  ? "border border-emerald-500/40 bg-emerald-600 text-white hover:bg-emerald-500"
                  : "border border-rose-500/50 bg-rose-600/20 text-rose-200 hover:bg-rose-600/35"
              }`}
            >
              {webPaused ? (
                <>
                  <PlayCircle className="h-3.5 w-3.5" />
                  Resume web providers
                </>
              ) : (
                <>
                  <PauseOctagon className="h-3.5 w-3.5" />
                  Pause web providers
                </>
              )}
            </button>

            <button
              type="button"
              onClick={() => void handleLogout()}
              title="Sign Out"
              className="inline-flex items-center gap-1 rounded border border-slate-800 bg-[#111827] px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5 text-slate-400" />
              Sign Out
            </button>
          </div>
        </header>

        {/* Operator Toast */}
        {toast && (
          <div className="fixed bottom-4 right-4 z-50 max-w-md rounded-lg border border-slate-700 bg-[#111827] px-4 py-2.5 shadow-2xl flex items-center gap-2.5 text-xs">
            <span
              className={`h-2 w-2 rounded-full shrink-0 ${
                toast.kind === "ok"
                  ? "bg-emerald-400"
                  : toast.kind === "warn"
                    ? "bg-amber-400"
                    : "bg-rose-400"
              }`}
            />
            <span className="text-slate-100">{toast.text}</span>
          </div>
        )}

        {/* Active Page Canvas */}
        <main className="flex-1 p-4 sm:p-6 max-w-[1480px] w-full mx-auto">
          {activeTab === "overview" && (
            <OverviewPage
              overview={overview}
              distributionStats={distributionStats}
              loading={loading}
              busyProviderId={busyProviderId}
              onProviderAction={(pid, action) => handleProviderAction(pid, action).then(() => {})}
              onOpenRemoteAuth={(p) => setRemoteAuthProvider(p)}
              onNavigate={setActiveTab}
              onRefresh={() => void fetchAll()}
            />
          )}

          {activeTab === "providers" && (
            <ProvidersPage
              onOpenRemoteAuth={setRemoteAuthProvider}
              providers={providers}
              driverMode={driverMode}
              busyProviderId={busyProviderId}
              onProviderAction={handleProviderAction}
              onNavigate={setActiveTab}
              onRefresh={fetchAll}
              onNotify={notify}
            />
          )}

          {activeTab === "routing" && (
            <RoutingCombosPage
              combos={combos}
              categories={categories}
              providers={providers}
              onSaveCombos={handleSaveCombos}
              onUpdateCategory={handleUpdateCategory}
              onUpdateAntiBot={(pid, antiBot) => handleUpdateAntiBot(pid, antiBot)}
            />
          )}

          {activeTab === "jobs" && (
            <LiveQueuePage
              jobs={jobsData.jobs}
              activeCount={jobsData.activeCount}
              queuedCount={jobsData.queuedCount}
              onCancelJob={handleCancelJob}
              onRefresh={() => void fetchAll()}
            />
          )}

          {activeTab === "clients" && (
            <ClientsHubPage
              gatewayBaseUrl={window.location.origin}
              gatewayApiKey={gatewayApiKey}
              providers={providers}
              combos={combos}
              onNavigate={setActiveTab}
              onStreamPlaygroundChat={handleStreamPlaygroundChat}
            />
          )}

          {activeTab === "evolution" && (
            <EvolutionCenterPage
              settings={settings}
              onSaveSettings={(next) => handleSaveSettings(next)}
              onRefreshParent={fetchAll}
              onNotify={notify}
            />
          )}

          {activeTab === "logs" && (
            <LogsSettingsPage
              logs={logs}
              settings={settings}
              challengePinConfigured={challengePinConfigured}
              gatewayApiKey={gatewayApiKey}
              logCategory={logCategory}
              onChangeLogCategory={setLogCategory}
              onClearLogs={handleClearLogs}
              onSaveSettings={handleSaveSettings}
              onRefresh={fetchAll}
              onNotify={notify}
            />
          )}
        </main>
      </div>

      {/* Remote Browser Interactive Auth Modal */}
      {remoteAuthProvider && (
        <RemoteBrowserModal
          provider={remoteAuthProvider}
          onClose={closeRemoteAuth}
          onSessionSaved={handleRemoteSessionSaved}
        />
      )}
    </div>
  );
};

export default App;
