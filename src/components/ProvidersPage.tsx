import React, { useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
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
  Sparkles,
  Stethoscope,
  Trash2,
  Upload,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import {
  type AdminProvider,
  type ApiKeyValidationResult,
  type AiStudioPlaygroundConfig,
  type BrowserDriverMode,
  type HealSelectorsResult,
  type ProviderActionRequest,
  type ProviderActionResponse,
  type SelectorSlotKey,
  type SelectorVerificationSummary,
  wmadapterClient,
} from "../api/wmadapterClient";
import { ManualVerificationLink } from "./ManualVerificationLink";
import { CircuitBreakerBadge, ProviderStateBadge, TosClassTag } from "./StatusBadge";
import { HelpTip } from "./ui/HelpTip";

const SESSION_GUIDES: Record<string, { url: string; steps: string[]; field?: string }> = {
  deepseek_web: {
    url: "https://chat.deepseek.com/",
    field: "DeepSeek userToken",
    steps: [
      "Open DeepSeek in Chrome and sign in.",
      "Open DevTools → Application → Local Storage → https://chat.deepseek.com.",
      "Copy the complete value of userToken, including the braces if it is JSON.",
    ],
  },
  qwen_web: {
    url: "https://chat.qwen.ai/",
    field: "Qwen Cookie request header",
    steps: [
      "Open Qwen in Chrome and sign in.",
      "In DevTools → Network, select an authenticated request to chat.qwen.ai.",
      "Under Request Headers, copy the Cookie value.",
    ],
  },
  ai_studio_web: {
    url: "https://aistudio.google.com/",
    steps: [
      "Sign in to AI Studio in its dedicated Chrome profile.",
      "Close the dedicated Chrome window before testing the profile.",
    ],
  },
  z_ai_web: {
    url: "https://chat.z.ai/",
    steps: [
      "Sign in to Z.ai in its dedicated Chrome profile.",
      "Close the dedicated Chrome window before testing the profile.",
    ],
  },
};

const SELECTOR_SLOTS: Array<{ key: SelectorSlotKey; label: string }> = [
  { key: "promptInput", label: "Prompt Input" },
  { key: "sendButton", label: "Send / Submit Button" },
  { key: "modelPickerTrigger", label: "Model Picker Trigger" },
  { key: "modelOptionList", label: "Model Option List" },
  { key: "stopButton", label: "Stop Generation Button" },
  { key: "responseContainer", label: "Response Container" },
  { key: "challengeIndicator", label: "Challenge / Captcha Indicator" },
];

interface ProvidersPageProps {
  onOpenRemoteAuth: (provider: AdminProvider) => void;
  providers: AdminProvider[];
  driverMode: BrowserDriverMode;
  busyProviderId: string | null;
  onProviderAction: (
    providerId: string,
    action: ProviderActionRequest["action"],
    payload?: ProviderActionRequest["payload"],
  ) => Promise<ProviderActionResponse | void>;
  onNavigate?: (
    tab: "overview" | "providers" | "routing" | "jobs" | "clients" | "evolution" | "logs",
  ) => void;
  onRefresh: () => Promise<void>;
  onNotify: (kind: "ok" | "warn" | "err", text: string) => void;
}

export const ProvidersPage: React.FC<ProvidersPageProps> = ({
  onOpenRemoteAuth,
  providers,
  driverMode,
  busyProviderId,
  onProviderAction,
  onNavigate,
  onRefresh,
  onNotify,
}) => {
  const [doctorReports, setDoctorReports] = useState<
    Record<string, NonNullable<ProviderActionResponse["doctorChecks"]>>
  >({});
  const [keyDrawerProviderId, setKeyDrawerProviderId] = useState<string | null>(null);
  // Snapshot of the provider shown in the drawer. Keeping it independent of the
  // live props list means a background refresh cannot unmount the drawer and
  // discard unsaved proxy/key form state.
  const [keyDrawerSnapshot, setKeyDrawerSnapshot] = useState<AdminProvider | null>(null);
  const [discoveringProviderId, setDiscoveringProviderId] = useState<string | null>(null);
  const [togglingModelKey, setTogglingModelKey] = useState<string | null>(null);

  // Add Pool Key form (Gemini or Z.ai)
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

  // API provider egress proxy + key validation (Gemini / Z.ai / custom OpenAI)
  const [apiProxyEnabled, setApiProxyEnabled] = useState(false);
  const [apiProxyUrl, setApiProxyUrl] = useState("");
  const [apiProxyUser, setApiProxyUser] = useState("");
  const [apiProxyPass, setApiProxyPass] = useState("");
  const [apiProxySaving, setApiProxySaving] = useState(false);
  const [keyTestResult, setKeyTestResult] = useState<ApiKeyValidationResult | null>(null);
  const [keyTestPending, setKeyTestPending] = useState<string | null>(null);
  const [proxyNote, setProxyNote] = useState("");
  const proxyLoadSeq = useRef(0);
  const [editingKey, setEditingKey] = useState<{
    id: string;
    projectLabel: string;
    rpmLimit: number;
    rpdLimit: number;
    assignedModelsText: string;
    apiKey: string;
  } | null>(null);
  const [apiProxyTarget, setApiProxyTarget] = useState<{ id: string; name: string } | null>(null);

  // StorageState Import/Export Modal
  const [stateProvider, setStateProvider] = useState<AdminProvider | null>(null);
  const [importCookies, setImportCookies] = useState(true);
  const [testChallengeUrl, setTestChallengeUrl] = useState<string | null>(null);
  const [cookieValidationAttempt, setCookieValidationAttempt] = useState<string | null>(null);
  const [stateImportNote, setStateImportNote] = useState("");
  const [stateImportTone, setStateImportTone] = useState<"info" | "ok" | "err">("info");
  const [stateImportPending, setStateImportPending] = useState(false);
  const [tokenValidated, setTokenValidated] = useState(false);
  const [stateJson, setStateJson] = useState("");

  // Selectors & Health Drawer
  const [selectorDrawerProviderId, setSelectorDrawerProviderId] = useState<string | null>(null);
  const [selectorDraftText, setSelectorDraftText] = useState<Record<SelectorSlotKey, string>>({
    promptInput: "",
    sendButton: "",
    modelPickerTrigger: "",
    modelOptionList: "",
    stopButton: "",
    responseContainer: "",
    challengeIndicator: "",
  });
  const [selectorVerifications, setSelectorVerifications] = useState<SelectorVerificationSummary[]>([]);
  const [healResult, setHealResult] = useState<HealSelectorsResult | null>(null);
  const [savingSelectors, setSavingSelectors] = useState(false);
  const [healError, setHealError] = useState("");
  const [healingSelectors, setHealingSelectors] = useState(false);
  const [savingAiStudio, setSavingAiStudio] = useState(false);

  const safeApis = providers.filter((p) => p.kind === "official_api_pool" || p.kind === "custom_openai_api");
  const browserSessions = providers.filter((p) => p.kind === "browser_session");
  const keyDrawerProvider =
    providers.find((p) => p.id === keyDrawerProviderId) ?? keyDrawerSnapshot;
  const selectorDrawerProvider = providers.find((p) => p.id === selectorDrawerProviderId) ?? null;

  const [doctorVerifications, setDoctorVerifications] = useState<
    Record<
      string,
      NonNullable<ProviderActionResponse["verification"]> & { result?: string; error?: string }
    >
  >({});

  const handleDoctor = async (providerId: string) => {
    const res = await onProviderAction(providerId, "run_doctor");
    if (res && res.doctorChecks) {
      setDoctorReports((prev) => ({ ...prev, [providerId]: res.doctorChecks! }));
    }
    if (res?.verification) {
      const attempt = res.verification;
      setDoctorVerifications((prev) => ({ ...prev, [providerId]: attempt }));
      // Poll the shared #24 attempt until the user verifies (or it ends).
      const deadline = Date.now() + Math.max(5_000, attempt.expiresInSeconds * 1000);
      for (;;) {
        await new Promise((resolve) => window.setTimeout(resolve, 1_500));
        const status = await wmadapterClient
          .getManualVerificationStatus(attempt.attemptId)
          .catch(() => null);
        if (!status || Date.now() > deadline) break;
        setDoctorVerifications((prev) => ({
          ...prev,
          [providerId]: { ...attempt, state: status.state, result: status.result, error: status.error },
        }));
        if (status.state !== "waiting") break;
      }
    }
  };

  const handleDiscoverModels = async (provider: AdminProvider) => {
    setDiscoveringProviderId(provider.id);
    try {
      const res = await wmadapterClient.discoverModels(provider.id);
      const observationLabel =
        res.observation === "live"
          ? "Live discovery"
          : res.observation === "live+default"
            ? "Live and default catalog"
            : res.observation === "cached"
              ? "Cached catalog"
              : res.observation === "default"
                ? "Default catalog"
                : "Discovery";
      onNotify(
        "ok",
        `${observationLabel}: ${res.discovered.length} models on ${provider.name} (${res.newlyAddedCount} new)`,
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

  const openKeyDrawer = (provider: AdminProvider) => {
    setKeyDrawerProviderId(provider.id);
    setKeyDrawerSnapshot(provider);
    setEditingKey(null);
    setNewApiKey("");
    setKeyTestResult(null);
    void loadApiProxy(provider.id);
    if (provider.id === "z_ai_api") {
      setNewRpmLimit(20);
      setNewRpdLimit(2000);
      setSelectedModels(["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"]);
    } else {
      setNewRpmLimit(15);
      setNewRpdLimit(1500);
      setSelectedModels(["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash"]);
    }
  };

  const applyCustomPreset = (preset: "nvidia_nim" | "groq" | "openrouter") => {
    if (preset === "nvidia_nim") {
      setCustomName("NVIDIA NIM Free");
      setCustomBaseUrl("https://integrate.api.nvidia.com/v1");
      setCustomModelsText(
        "z-ai/glm-5.3-flash, deepseek-ai/deepseek-v3.2, qwen/qwen3-coder-480b-a35b-instruct",
      );
    } else if (preset === "groq") {
      setCustomName("Groq Free Tier");
      setCustomBaseUrl("https://api.groq.com/openai/v1");
      setCustomModelsText("llama-3.3-70b-versatile, qwen-qwq-32b");
    } else {
      setCustomName("OpenRouter (:free)");
      setCustomBaseUrl("https://openrouter.ai/api/v1");
      setCustomModelsText("qwen/qwen3-coder:free, deepseek/deepseek-chat-v3-0324:free");
    }
  };

  const loadApiProxy = async (providerId: string) => {
    const seq = ++proxyLoadSeq.current;
    setKeyTestResult(null);
    setApiProxyPass("");
    setProxyNote("");
    try {
      const res = await wmadapterClient.getApiProxy(providerId);
      // Ignore a slow load that resolves after the user already saved a proxy.
      if (seq !== proxyLoadSeq.current) return;
      setApiProxyEnabled(res.proxy.enabled);
      setApiProxyUrl(res.proxy.url);
      setApiProxyUser(res.proxy.username);
    } catch {
      if (seq !== proxyLoadSeq.current) return;
      setApiProxyEnabled(false);
      setApiProxyUrl("");
      setApiProxyUser("");
    }
  };

  const handleSaveApiProxy = async (providerId: string): Promise<boolean> => {
    setApiProxySaving(true);
    setProxyNote("");
    // Bump the load sequence: any in-flight initial load must not overwrite this.
    proxyLoadSeq.current += 1;
    try {
      const res = await wmadapterClient.updateApiProxy(providerId, {
        enabled: apiProxyEnabled,
        url: apiProxyUrl.trim(),
        username: apiProxyUser.trim(),
        ...(apiProxyPass.trim() ? { password: apiProxyPass.trim() } : {}),
      });
      setApiProxyEnabled(res.proxy.enabled);
      setApiProxyUrl(res.proxy.url);
      setApiProxyUser(res.proxy.username);
      setApiProxyPass("");
      setProxyNote(
        res.proxy.enabled
          ? `Saved — traffic uses ${res.proxy.url}`
          : "Saved — direct connection (no proxy)",
      );
      setKeyDrawerSnapshot((snapshot) => (snapshot ? { ...snapshot } : snapshot));
      onNotify(
        "ok",
        res.proxy.enabled
          ? `Egress proxy saved for ${providerId}: ${res.proxy.url}`
          : `Egress proxy disabled for ${providerId} (direct connection)`,
      );
      return true;
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to save API proxy");
      return false;
    } finally {
      setApiProxySaving(false);
    }
  };

  const apiProxyPayload = () => ({
    enabled: apiProxyEnabled,
    url: apiProxyUrl.trim(),
    username: apiProxyUser.trim(),
    ...(apiProxyPass.trim() ? { password: apiProxyPass.trim() } : {}),
  });

  const handleTestStoredKey = async (providerId: string, keyId: string) => {
    setKeyTestPending(keyId);
    setKeyTestResult(null);
    try {
      setKeyTestResult(
        await wmadapterClient.validateApiKey({
          providerId,
          keyId,
          proxy: apiProxyPayload(),
        }),
      );
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Key validation failed");
    } finally {
      setKeyTestPending(null);
    }
  };

  const handleTestNewKey = async (providerId: string) => {
    if (!newApiKey.trim()) return;
    setKeyTestPending("new");
    setKeyTestResult(null);
    try {
      setKeyTestResult(await wmadapterClient.validateApiKey({ providerId, apiKey: newApiKey.trim() }));
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Key validation failed");
    } finally {
      setKeyTestPending(null);
    }
  };

  const handleTestStoredCustom = async (id: string) => {
    setKeyTestPending(id);
    try {
      const res = await wmadapterClient.validateApiKey({
        providerId: "custom_openai_api",
        keyId: id,
      });
      onNotify(
        res.ok ? "ok" : "err",
        `${res.ok ? "Key accepted" : "Key rejected"} · ${res.latencyMs}ms · egress: ${res.proxy} — ${res.message}`,
      );
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Key validation failed");
    } finally {
      setKeyTestPending(null);
    }
  };

  const openApiProxyModal = async (provider: AdminProvider) => {
    setApiProxyTarget({ id: provider.id, name: provider.name });
    await loadApiProxy(provider.id);
  };

  const handleTestCustomApi = async () => {
    setKeyTestPending("custom");
    setKeyTestResult(null);
    try {
      const res = await wmadapterClient.validateApiKey({
        providerId: "custom_openai_api",
        apiKey: customApiKey.trim() || undefined,
        baseUrl: customBaseUrl.trim(),
      });
      setKeyTestResult(res);
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Connection test failed");
    } finally {
      setKeyTestPending(null);
    }
  };

  const handleAddKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!keyDrawerProvider || !newApiKey.trim()) return;
    const isZai = keyDrawerProvider.id === "z_ai_api";
    await onProviderAction(keyDrawerProvider.id, "add_api_key", {
      projectLabel: newProjectLabel.trim() || (isZai ? "zai-free-project" : "gemini-free-project"),
      apiKey: newApiKey.trim(),
      rpmLimit: newRpmLimit,
      rpdLimit: newRpdLimit,
      assignedModels:
        selectedModels.length > 0
          ? selectedModels
          : isZai
            ? ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"]
            : ["gemini-4-hydrogen"],
      // Saving a key also saves the proxy shown above it, so "enabled" never
      // silently reverts to direct when the drawer is reopened.
      proxy: apiProxyPayload(),
    });
    setNewProjectLabel("");
    setNewApiKey("");
    if (apiProxyEnabled) {
      setProxyNote(`Saved with key — traffic uses ${apiProxyUrl}`);
    }
  };

  const handleSaveKeyEdit = async (providerId: string) => {
    if (!editingKey) return;
    setKeyTestPending("edit");
    try {
      await onProviderAction(providerId, "update_api_key", {
        keyId: editingKey.id,
        projectLabel: editingKey.projectLabel,
        rpmLimit: editingKey.rpmLimit,
        rpdLimit: editingKey.rpdLimit,
        assignedModels: editingKey.assignedModelsText
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        ...(editingKey.apiKey.trim() ? { apiKey: editingKey.apiKey.trim() } : {}),
      });
      setEditingKey(null);
    } finally {
      setKeyTestPending(null);
    }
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
        proxy: apiProxyPayload(),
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
      onNotify(
        "ok",
        `Saved proxy settings for ${proxyProvider.name}. Reopen its sign-in window to apply them.`,
      );
      setProxyProvider(null);
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to update proxy");
    }
  };

  const openStorageStateModal = async (p: AdminProvider) => {
    setStateProvider(p);
    setImportCookies(false);
    setStateImportNote("");
    setStateImportTone("info");
    setTestChallengeUrl(null);
    try {
      const res = await wmadapterClient.getStorageState(p.id);
      setStateJson(res.storageStateJson);
    } catch {
      setStateJson("{}");
    }
  };

  /** Opens the manual credential form (token/cookie header) for a provider. */
  const openCredentialImport = (p: AdminProvider) => {
    setStateJson("");
    // Providers with a documented single credential (DeepSeek token, Qwen
    // cookie header) get that field; the rest paste a storageState JSON.
    setImportCookies(Boolean(SESSION_GUIDES[p.id]?.field));
    setTokenValidated(false);
    setStateImportNote("");
    setStateImportTone("info");
    setStateProvider(p);
  };

  const handleImportState = async (checkOnly = false) => {
    if (!stateProvider || stateImportPending) return;
    setStateImportPending(true);
    setStateImportNote("");
    setStateImportTone("info");
    if (checkOnly) setTokenValidated(false);
    try {
      const pastedToken = stateProvider.id === "deepseek_web" ? stateJson.trim() : "";
      const result = await wmadapterClient.importStorageState(
        stateProvider.id,
        importCookies
          ? stateProvider.id === "deepseek_web"
            ? { sessionToken: pastedToken, checkOnly }
            : { cookieHeader: stateJson, checkOnly }
          : { storageStateJson: stateJson },
      );
      if (checkOnly && result.pending && result.attemptId) {
        const attemptId = result.attemptId;
        setCookieValidationAttempt(attemptId);
        setTestChallengeUrl(result.challengeUrl ?? null);
        setStateImportNote(result.verificationNote ?? "Waiting for human verification to resume validation…");
        for (;;) {
          await new Promise((resolve) => window.setTimeout(resolve, 1000));
          const status = await wmadapterClient.getCookieValidationStatus(attemptId);
          if (status.challengeUrl) setTestChallengeUrl(status.challengeUrl);
          if (status.status === "succeeded") {
            setTestChallengeUrl(null);
            setCookieValidationAttempt(null);
            setStateImportTone("ok");
            setStateImportNote(status.result || "Provider session validated. Nothing was saved.");
            return;
          }
          // "validating" and "finishing" mean the user is still completing the challenge.
          if (["failed", "cancelled", "expired"].includes(status.status)) {
            setTestChallengeUrl(null);
            setCookieValidationAttempt(null);
            throw new Error(`${status.result || `Cookie validation ${status.status}.`} No session was saved.`);
          }
        }
      }
      if (result.verificationNote) {
        if (stateProvider.id === "deepseek_web") setTokenValidated(true);
        // A pasted DeepSeek token is validated and then stored in one action:
        // an accepted credential that is not persisted is the most common
        // "my token disappeared" report.
        if (checkOnly && pastedToken) {
          await wmadapterClient.importStorageState("deepseek_web", { sessionToken: pastedToken });
          setStateJson("");
          setStateProvider({ ...stateProvider, hasStorageState: true });
          setStateImportTone("ok");
          setStateImportNote(
            driverMode === "playwright"
              ? "Token validated and saved. Use Test chat to run a live turn."
              : "Token validated and saved encrypted. Live Test chat requires Chrome (unavailable in Simulation Mode).",
          );
          void onRefresh();
          return;
        }
        setStateImportTone("ok");
        setStateImportNote(result.verificationNote);
        return;
      }
      if (importCookies) {
        setStateProvider({ ...stateProvider, hasStorageState: true });
        setStateJson("");
        setStateImportTone("ok");
        setStateImportNote(
          driverMode === "playwright"
            ? "Session saved. Use Test chat to try it."
            : "Session saved encrypted. Live Test chat requires Chrome (unavailable in Simulation Mode).",
        );
        void onRefresh();
        return;
      }
      onNotify("ok", `Session data saved for ${stateProvider.name}. Send a test request to verify it.`);
      setStateProvider(null);
      setStateJson("");
      await onRefresh();
    } catch (err) {
      setStateImportTone("err");
      setTestChallengeUrl((err as Error & { challengeUrl?: string }).challengeUrl ?? null);
      setStateImportNote(err instanceof Error ? err.message : "Failed to import session.");
    } finally {
      setStateImportPending(false);
    }
  };

  const handleTestChat = async () => {
    if (!stateProvider || stateImportPending) return;
    setStateImportPending(true);
    setStateImportTone("info");
    setTestChallengeUrl(null);
    const draft = stateProvider.id === "deepseek_web" ? stateJson.trim() : "";
    setStateImportNote(
      draft ? "Saving the validated token and testing chat…" : "Testing chat with the saved session…",
    );
    // Every browser-backed provider uses the same streamed test (#24): a
    // challenge emits a one-time link and holds this stream until the user
    // verifies, then the original test turn resumes exactly once.
    let streamChallengeState: "expired" | "cancelled" | undefined;
    try {
      if (draft) {
        await wmadapterClient.importStorageState(stateProvider.id, { sessionToken: draft });
        setStateProvider({ ...stateProvider, hasStorageState: true });
        setStateJson("");
        void onRefresh();
      }
      let reply = "";
      let streamError: string | undefined;
      await wmadapterClient.streamPlaygroundChat(
        {
          model: `${stateProvider.id}/${stateProvider.models?.[0] ?? stateProvider.id}`,
          prompt: "Reply with OK.",
          enableTestTool: false,
          providerTestId: stateProvider.id,
        },
        {
          onChallengeLink: ({ challengeUrl }) => {
            setTestChallengeUrl(challengeUrl);
            setStateImportNote("Waiting for human verification. This test will resume after you confirm.");
          },
          onResult: ({ content }) => { reply = content ?? ""; },
          onError: ({ message, challengeUrl, challengeState }) => {
            streamError = message;
            if (challengeState === "expired" || challengeState === "cancelled") {
              streamChallengeState = challengeState;
            }
            if (challengeUrl) setTestChallengeUrl(challengeUrl);
          },
        },
      );
      if (streamError) {
        if (streamChallengeState === "expired") {
          throw new Error("Human verification expired before the chat test could resume. Start the test again.");
        }
        if (streamChallengeState === "cancelled") {
          throw new Error("Human verification was cancelled before the chat test could resume. Start the test again.");
        }
        throw new Error(streamError);
      }
      if (!reply.trim()) throw new Error(`${stateProvider.name} did not return a live chat response.`);
      setStateImportTone("ok");
      setStateImportNote(`Live chat replied: ${reply}`);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Live chat test failed.";
      setStateImportTone("err");
      setStateImportNote(
        message === "Provider page returned HTTP 403."
          ? "Chat test stopped before sending a message. The provider blocked the browser page (HTTP 403). Use Validate token to verify the credential separately."
          : message,
      );
    } finally {
      // Keep the link visible on expired/cancelled so its state stays clear.
      if (!streamChallengeState) setTestChallengeUrl(null);
      setStateImportPending(false);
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

  const syncDraftFromProfile = (selectors: Record<SelectorSlotKey, string[]>) => {
    const next = {} as Record<SelectorSlotKey, string>;
    for (const slot of SELECTOR_SLOTS) {
      next[slot.key] = (selectors[slot.key] ?? []).join("\n");
    }
    setSelectorDraftText(next);
  };

  const openSelectorDrawer = async (p: AdminProvider) => {
    setSelectorDrawerProviderId(p.id);
    setSelectorVerifications([]);
    setHealResult(null);
    setHealError("");
    if (p.selectorProfile) {
      syncDraftFromProfile(p.selectorProfile.selectors);
    }
    try {
      const res = await wmadapterClient.getProviderSelectors(p.id);
      syncDraftFromProfile(res.selectorProfile.selectors);
    } catch {
      // Keep local provider snapshot if fetch fails
    }
  };

  const handleSaveSelectors = async () => {
    if (!selectorDrawerProvider) return;
    setSavingSelectors(true);
    try {
      const payload = {} as Record<SelectorSlotKey, string[]>;
      for (const slot of SELECTOR_SLOTS) {
        payload[slot.key] = selectorDraftText[slot.key]
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);
      }
      const res = await wmadapterClient.updateProviderSelectors(selectorDrawerProvider.id, {
        selectors: payload,
        verify: true,
      });
      syncDraftFromProfile(res.selectorProfile.selectors);
      setSelectorVerifications(res.verifications);
      onNotify("ok", `Saved & verified selector chains for ${selectorDrawerProvider.name}`);
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to save selectors");
    } finally {
      setSavingSelectors(false);
    }
  };

  const handleResetDefaultSelectors = async () => {
    if (!selectorDrawerProvider) return;
    setSavingSelectors(true);
    try {
      const res = await wmadapterClient.updateProviderSelectors(selectorDrawerProvider.id, {
        resetDefaults: true,
        verify: true,
      });
      syncDraftFromProfile(res.selectorProfile.selectors);
      setSelectorVerifications(res.verifications);
      setHealResult(null);
      onNotify("ok", `Restored default fallback chains for ${selectorDrawerProvider.name}`);
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to reset selectors");
    } finally {
      setSavingSelectors(false);
    }
  };

  const handleTestAndHealSelectors = async () => {
    if (!selectorDrawerProvider) return;
    setHealingSelectors(true);
    setHealError("");
    setHealResult(null);
    setSelectorVerifications([]);
    try {
      const res = await wmadapterClient.healProviderSelectors(
        selectorDrawerProvider.id,
        "Manual Test & Heal Selectors check from Providers & Auth",
      );
      setHealResult(res);
      setSelectorVerifications(res.verifications);
      if (res.applied) {
        syncDraftFromProfile(res.proposedSelectors);
        onNotify(
          "ok",
          `Verified & auto-applied healed selectors (${res.usedModel}) on ${selectorDrawerProvider.name}`,
        );
      } else {
        onNotify(
          "warn",
          `Healed selector proposal queued for approval in Evolution Center (${res.usedModel})`,
        );
      }
      await onRefresh();
    } catch (err) {
      setHealError(err instanceof Error ? err.message : "Selector heal test failed");
    } finally {
      setHealingSelectors(false);
    }
  };

  const handleToggleAiStudioFlag = async (patch: Partial<AiStudioPlaygroundConfig>) => {
    setSavingAiStudio(true);
    try {
      await wmadapterClient.updateAiStudioConfig(patch);
      onNotify("ok", "Updated Google AI Studio Web Playground flags");
      await onRefresh();
    } catch (err) {
      onNotify("err", err instanceof Error ? err.message : "Failed to update AI Studio flags");
    } finally {
      setSavingAiStudio(false);
    }
  };

  const renderProviderCard = (provider: AdminProvider) => {
    const isBusy = busyProviderId === provider.id;
    const isEnabled = provider.enabled !== false;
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
            <div className="flex flex-wrap items-center gap-2">
              {provider.id === "ai_studio_web" && (
                <span
                  className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono text-[11px] font-medium whitespace-nowrap ${
                    provider.proxy?.enabled
                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                      : "border-amber-500/40 bg-amber-500/15 text-amber-200"
                  }`}
                >
                  <Globe className="h-3 w-3" />
                  {provider.proxy?.enabled ? "Proxy Protected" : "No Proxy · VPS Risk"}
                </span>
              )}
              <ProviderStateBadge
                state={provider.state}
                cooldownSeconds={provider.resilience.cooldownRemainingSeconds}
              />
            </div>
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
                          <code className="truncate font-mono text-[11px] text-slate-100">{m.id}</code>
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
              <div className="text-[11px] text-slate-400">3. Auth / Challenge / DOM</div>
              <div className="mt-1 font-mono text-xs flex items-center justify-between gap-2">
                {provider.state === "DOM_DRIFT" ? (
                  <span className="text-orange-300">{provider.reasonCode}</span>
                ) : provider.state === "CHALLENGE_PAUSED" || provider.state === "NEEDS_AUTH" ? (
                  <span className="text-rose-300">{provider.reasonCode}</span>
                ) : (
                  <span className="text-slate-300">Clear</span>
                )}
                {provider.selectorProfile && (
                  <span className="text-[10px] text-slate-500">sel v{provider.selectorProfile.version}</span>
                )}
              </div>
            </div>
          </div>

          {/* Google AI Studio Web VPS Warning + Playground Capabilities */}
          {provider.id === "ai_studio_web" && (
            <div className="space-y-3">
              {provider.vpsWarning && (
                <div className="rounded-md border border-amber-500/35 bg-amber-950/25 px-3 py-2 text-xs text-amber-200/90 flex items-start gap-2">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span>{provider.vpsWarning}</span>
                </div>
              )}

              {provider.playgroundConfig && (
                <div className="rounded-md border border-slate-800 bg-[#0B101B] p-3 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                      AI Studio Playground Capabilities
                    </span>
                    <div className="flex items-center gap-1.5 text-[11px]">
                      <span className="text-slate-400">Thinking:</span>
                      {(["low", "medium", "high"] as const).map((lvl) => (
                        <button
                          key={lvl}
                          type="button"
                          disabled={savingAiStudio}
                          onClick={() => void handleToggleAiStudioFlag({ thinkingLevel: lvl })}
                          className={`rounded border px-2 py-0.5 font-mono uppercase cursor-pointer ${
                            provider.playgroundConfig?.thinkingLevel === lvl
                              ? "border-cyan-500/50 bg-cyan-500/15 text-cyan-200"
                              : "border-slate-700 bg-[#111827] text-slate-400"
                          }`}
                        >
                          {lvl}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    {(
                      [
                        ["enableGoogleSearchGrounding", "Google Search Grounding"],
                        ["enableUrlContext", "URL Context"],
                        ["enableCodeExecution", "Code Execution"],
                      ] as const
                    ).map(([flagKey, label]) => {
                      const active = Boolean(provider.playgroundConfig?.[flagKey]);
                      return (
                        <button
                          key={flagKey}
                          type="button"
                          disabled={savingAiStudio}
                          onClick={() => void handleToggleAiStudioFlag({ [flagKey]: !active })}
                          className={`rounded border px-2.5 py-1.5 text-left font-mono text-[11px] cursor-pointer ${
                            active
                              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                              : "border-slate-800 bg-[#111827] text-slate-400"
                          }`}
                        >
                          {label}: {active ? "ON" : "OFF"}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Official Free API Key Pool Preview (Gemini or Z.ai) */}
          {provider.kind === "official_api_pool" && (
            <div className="rounded-md border border-slate-800 bg-[#0B101B] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-medium text-slate-200">
                  {provider.id === "z_ai_api" ? "Z.ai Official Free Key Pool" : "Google AI Studio Key Pool"} (
                  {provider.apiKeys?.length ?? 0} keys encrypted)
                </div>
                <button
                  type="button"
                  onClick={() => openKeyDrawer(provider)}
                  className="inline-flex items-center gap-1.5 rounded border border-blue-500/35 bg-blue-500/10 px-2.5 py-1 text-xs font-medium text-blue-300 hover:bg-blue-500/20 whitespace-nowrap cursor-pointer"
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  {provider.id === "z_ai_api" ? "Manage Z.ai Keys" : "Manage Gemini Keys"}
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
                  {provider.id === "z_ai_api"
                    ? 'No Z.ai API keys added yet. Click "Manage Z.ai Keys" to enable $0 GLM-4.7-Flash & GLM-4.6V-Flash.'
                    : 'No Google AI Studio API keys added yet. Click "Manage Gemini Keys" to enable direct REST execution.'}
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
              {doctorVerifications[provider.id] && (
                <div className="flex items-center justify-between gap-2 pt-1 text-xs">
                  <span className="text-amber-300">
                    Human verification: {doctorVerifications[provider.id].state}
                    {doctorVerifications[provider.id].result
                      ? ` — ${doctorVerifications[provider.id].result}`
                      : doctorVerifications[provider.id].error
                        ? ` — ${doctorVerifications[provider.id].error}`
                        : ""}
                  </span>
                  {doctorVerifications[provider.id].state === "waiting" && (
                    <ManualVerificationLink
                      url={doctorVerifications[provider.id].challengeUrl}
                      className="underline text-amber-200"
                    />
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Action Footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 bg-[#0D1320] px-5 py-3 rounded-b-lg">
          <div className="flex flex-wrap items-center gap-2">
            <details className="group relative">
              <summary className="list-none inline-flex cursor-pointer items-center rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 [&::-webkit-details-marker]:hidden">
                Diagnostics <span className="ml-1 text-slate-500">▾</span>
              </summary>
              <div className="absolute left-0 top-9 z-20 flex min-w-[17rem] flex-col gap-2 rounded-lg border border-slate-700 bg-[#0B101B] p-3 shadow-xl">
                <p className="text-[11px] leading-relaxed text-slate-400">Troubleshooting tools. Use when checking provider health, session state, models, or browser selectors.</p>
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleDoctor(provider.id)}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <Stethoscope className="h-3.5 w-3.5 text-cyan-400" />
              Doctor
              <span title="Checks provider health. Browser checks may pause the queue on a detected challenge and offer a manual verification link. Review the reported check results to choose the next step." aria-label="Doctor help" className="cursor-help text-slate-500">ⓘ</span>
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
              <span title="Queries the provider’s model discovery source, which may be live or cached, then updates the discovered model list. Browser providers may need an active signed-in session." aria-label="Discover Models help" className="cursor-help text-slate-500">ⓘ</span>
            </button>
              </div>
            </details>

            {provider.kind === "browser_session" && (
              <>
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
                  onClick={() => {
                    if (driverMode === "playwright") {
                      onOpenRemoteAuth(provider);
                      return;
                    }
                    openCredentialImport(provider);
                  }}
                  className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
                >
                  Login
                </button>
                {driverMode === "playwright" && (
                  <button
                    type="button"
                    onClick={() => openCredentialImport(provider)}
                    className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                  >
                    {provider.id === "deepseek_web"
                      ? "Paste token"
                      : provider.id === "qwen_web"
                        ? "Import cookies"
                        : "Import JSON"}
                  </button>
                )}
                <details className="group relative">
                  <summary className="list-none inline-flex cursor-pointer items-center rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 [&::-webkit-details-marker]:hidden">Session &amp; browser tools <span className="ml-1 text-slate-500">▾</span></summary>
                  <div className="absolute left-0 top-9 z-20 flex min-w-[18rem] flex-col gap-2 rounded-lg border border-slate-700 bg-[#0B101B] p-3 shadow-xl">
                <button
                  type="button"
                  onClick={() => void openStorageStateModal(provider)}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                >
                  <FileJson className="h-3.5 w-3.5 text-slate-400" />
                  storageState
                  <span title="Import or export browser cookies and local storage for this provider. The exported file can grant access to your account, so keep it private." aria-label="storageState help" className="cursor-help text-slate-500">ⓘ</span>
                </button>
                <button
                  type="button"
                  onClick={() => void openSelectorDrawer(provider)}
                  className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                    provider.state === "DOM_DRIFT"
                      ? "border-orange-500/45 bg-orange-500/15 text-orange-200 hover:bg-orange-500/25"
                      : "border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800"
                  }`}
                >
                  <Wrench className="h-3.5 w-3.5 text-orange-300" />
                  Selectors &amp; Health
                  <span title="Inspect, test, save, or heal the page selectors used to operate chat. A signed-in browser session is needed for live checks." aria-label="Selectors and Health help" className="cursor-help text-slate-500">ⓘ</span>
                </button>
                  </div>
                </details>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <details className="group relative">
              <summary className="list-none inline-flex cursor-pointer items-center rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-300 hover:bg-slate-800 [&::-webkit-details-marker]:hidden">Diagnostics <span className="ml-1 text-slate-500">▾</span></summary>
              <div className="absolute right-0 top-9 z-20 flex min-w-[17rem] flex-col gap-2 rounded-lg border border-slate-700 bg-[#0B101B] p-3 shadow-xl">
            {provider.kind === "browser_session" && provider.state === "HEALTHY" && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void onProviderAction(provider.id, "simulate_challenge")}
                title="Test Queue Freeze on Captcha/Turnstile"
                className="rounded border border-slate-700 bg-slate-900 px-2 py-1.5 text-[11px] text-amber-300 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
              >
                Test Challenge Freeze
                <span title="Available for healthy browser providers. Simulates a Cloudflare challenge to verify the queue freezes without retrying. This changes the provider’s resilience state." aria-label="Test Challenge Freeze help" className="cursor-help text-slate-500">ⓘ</span>
              </button>
            )}

            <button
              type="button"
              disabled={isBusy}
              onClick={() =>
                void onProviderAction(
                  provider.id,
                  !isEnabled ? "toggle_enabled" : isPaused ? "resume" : "toggle_enabled",
                )
              }
              className={`inline-flex items-center gap-1 rounded border px-2.5 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                !isEnabled || isPaused
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20"
                  : "border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800"
              }`}
            >
              {!isEnabled || isPaused ? (
                <>
                  <Play className="h-3.5 w-3.5 text-emerald-400" />
                  {!isEnabled ? "Enable" : "Resume"}
                </>
              ) : (
                <>
                  <Pause className="h-3.5 w-3.5 text-amber-400" />
                  Disable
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
              <span title="Clears this provider’s circuit-breaker state and failure count. Use after resolving the cause of failures to allow requests to try again." aria-label="Reset Breaker help" className="cursor-help text-slate-500">ⓘ</span>
            </button>
              </div>
            </details>

            {provider.kind === "custom_openai_api" && (
              <>
                <button
                  type="button"
                  disabled={keyTestPending === provider.id}
                  onClick={() => void handleTestStoredCustom(provider.id)}
                  className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                >
                  {keyTestPending === provider.id ? "Testing…" : "Test key"}
                </button>
                <button
                  type="button"
                  onClick={() => void openApiProxyModal(provider)}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                >
                  <Globe className="h-3.5 w-3.5 text-slate-400" />
                  Proxy
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteCustom(provider.id)}
                  className="rounded border border-rose-500/35 bg-rose-500/10 p-1.5 text-rose-300 hover:bg-rose-500/20 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </>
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
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-slate-100">Providers &amp; Auth</h1>
            <HelpTip title="What lives here">
              <p>
                <strong>API pools</strong> use a provider key directly. <strong>Browser sessions</strong>{" "}
                drive a real chat page with your saved login.
              </p>
              <p>
                Every provider has <strong>Test</strong> and an optional <strong>proxy</strong>; use them
                before sending real traffic.
              </p>
            </HelpTip>
          </div>
          <p className="mt-1 text-sm text-slate-400">Connect API providers and sign in to web providers.</p>
        </div>
        <button
          type="button"
          onClick={() => {
            setKeyTestResult(null);
            setApiProxyEnabled(false);
            setApiProxyUrl("");
            setApiProxyUser("");
            setApiProxyPass("");
            setShowCustomModal(true);
          }}
          className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Plus className="h-3.5 w-3.5" />
          Add Custom OpenAI API
        </button>
      </div>

      {/* Section 1: Safe APIs */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Official Free-Tier &amp; Custom OpenAI-Compatible APIs
            </h2>
            <HelpTip title="API providers">
              These use an API key directly (no browser). Add a key, optionally set an egress proxy, then
              press <strong>Test</strong> before sending traffic.
            </HelpTip>
          </div>
          <span className="text-xs text-emerald-400 font-mono">tos: safe</span>
        </div>
        <div className="grid grid-cols-1 gap-4">{safeApis.map(renderProviderCard)}</div>
      </section>

      {/* Section 2: Browser-Backed Sessions */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Browser-Backed Web Sessions (Playwright / CDP Stream)
            </h2>
            <HelpTip title="Browser providers">
              A real chat page driven for you. Press <strong>Login</strong>, sign in (or paste the token),
              then <strong>Test chat</strong>. These sessions are experimental and can pause for human
              verification.
            </HelpTip>
          </div>
          <span className="text-xs text-amber-300 font-mono">tos: experimental/web</span>
        </div>
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">{browserSessions.map(renderProviderCard)}</div>
      </section>

      {/* Official API Key Pool Drawer (Gemini & Z.ai) */}
      {keyDrawerProvider && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/70">
          <div className="flex h-full w-full max-w-xl flex-col border-l border-slate-800 bg-[#0F172A] shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
              <div>
                <h3 className="text-base font-semibold text-slate-100">
                  {keyDrawerProvider.id === "z_ai_api"
                    ? "Z.ai Official Free-Tier Key Pool"
                    : "Google Gemini Free-Tier Key Pool"}
                </h3>
                <p className="text-xs text-slate-400">
                  Encrypted at rest with AES-256-GCM · Automatic rotation on HTTP 429
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setKeyDrawerProviderId(null);
                  setKeyDrawerSnapshot(null);
                }}
                className="rounded p-1.5 text-slate-400 hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Pool Keys ({keyDrawerProvider.apiKeys?.length ?? 0})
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
                          <span className="text-sm font-medium text-slate-100">{k.projectLabel}</span>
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
                            {k.cooldownRemainingSeconds > 0 ? ` · ${k.cooldownRemainingSeconds}s` : ""}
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
                            setEditingKey({
                              id: k.id,
                              projectLabel: k.projectLabel,
                              rpmLimit: k.rpmLimit,
                              rpdLimit: k.rpdLimit,
                              assignedModelsText: k.assignedModels.join(", "),
                              apiKey: "",
                            })
                          }
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 cursor-pointer"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          disabled={keyTestPending === k.id}
                          onClick={() => void handleTestStoredKey(keyDrawerProvider.id, k.id)}
                          className="rounded border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-300 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                        >
                          {keyTestPending === k.id ? "Testing…" : "Test"}
                        </button>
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
                    {editingKey?.id === k.id && (
                      <div className="mt-2 space-y-2 rounded border border-slate-800 bg-[#0B101B] p-3">
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                          <label className="text-[11px] text-slate-400">
                            Label
                            <input
                              value={editingKey.projectLabel}
                              onChange={(event) =>
                                setEditingKey({ ...editingKey, projectLabel: event.target.value })
                              }
                              className="mt-1 w-full rounded border border-slate-700 bg-[#111827] px-2 py-1 text-xs text-slate-100"
                            />
                          </label>
                          <label className="text-[11px] text-slate-400">
                            RPM
                            <input
                              type="number"
                              value={editingKey.rpmLimit}
                              onChange={(event) =>
                                setEditingKey({ ...editingKey, rpmLimit: Number(event.target.value) })
                              }
                              className="mt-1 w-full rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-slate-100"
                            />
                          </label>
                          <label className="text-[11px] text-slate-400">
                            RPD
                            <input
                              type="number"
                              value={editingKey.rpdLimit}
                              onChange={(event) =>
                                setEditingKey({ ...editingKey, rpdLimit: Number(event.target.value) })
                              }
                              className="mt-1 w-full rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-slate-100"
                            />
                          </label>
                        </div>
                        <label className="block text-[11px] text-slate-400">
                          Models (comma-separated)
                          <input
                            value={editingKey.assignedModelsText}
                            onChange={(event) =>
                              setEditingKey({ ...editingKey, assignedModelsText: event.target.value })
                            }
                            className="mt-1 w-full rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-slate-100"
                          />
                        </label>
                        <label className="block text-[11px] text-slate-400">
                          Replace key (leave blank to keep {k.maskedKey})
                          <input
                            type="password"
                            value={editingKey.apiKey}
                            onChange={(event) => setEditingKey({ ...editingKey, apiKey: event.target.value })}
                            className="mt-1 w-full rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-slate-100"
                          />
                        </label>
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setEditingKey(null)}
                            className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-300"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={keyTestPending === "edit"}
                            onClick={() => void handleSaveKeyEdit(keyDrawerProvider.id)}
                            className="rounded bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                          >
                            {keyTestPending === "edit" ? "Saving…" : "Save changes"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <section className="rounded-lg border border-slate-800 bg-[#111827] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <div className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                      Egress proxy for this provider
                    </div>
                    <p className="mt-1 text-[11px] text-slate-400">
                      Used for key validation, model discovery and every chat request. Saving a key
                      below also saves this proxy. HTTP/HTTPS CONNECT, e.g.{" "}
                      <code>http://127.0.0.1:8080</code>.
                    </p>
                    <p className="mt-1 text-[11px]">
                      <span className={apiProxyEnabled ? "text-emerald-300" : "text-slate-500"}>
                        {apiProxyEnabled
                          ? `Enabled — ${apiProxyUrl || "set a URL"}`
                          : "Direct connection (disabled)"}
                      </span>
                      {proxyNote && <span className="ml-2 text-emerald-300">{proxyNote}</span>}
                    </p>
                  </div>
                  <label className="inline-flex items-center gap-1.5 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={apiProxyEnabled}
                      onChange={(e) => setApiProxyEnabled(e.target.checked)}
                      className="h-3.5 w-3.5 accent-blue-500"
                    />
                    Enabled
                  </label>
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] text-slate-400 mb-1">Proxy URL</label>
                    <input
                      type="text"
                      value={apiProxyUrl}
                      disabled={!apiProxyEnabled}
                      onChange={(e) => setApiProxyUrl(e.target.value)}
                      placeholder="http://127.0.0.1:8080"
                      className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">Username (optional)</label>
                    <input
                      type="text"
                      value={apiProxyUser}
                      disabled={!apiProxyEnabled}
                      onChange={(e) => setApiProxyUser(e.target.value)}
                      className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-400 mb-1">Password (optional)</label>
                    <input
                      type="password"
                      value={apiProxyPass}
                      disabled={!apiProxyEnabled}
                      onChange={(e) => setApiProxyPass(e.target.value)}
                      placeholder="Leave blank to keep the saved password"
                      className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-slate-500">
                    Direct connection is used when the proxy is disabled.
                  </span>
                  <button
                    type="button"
                    disabled={apiProxySaving}
                    onClick={() => void handleSaveApiProxy(keyDrawerProvider.id)}
                    className="rounded border border-blue-500/40 bg-blue-500/10 px-2.5 py-1 text-[11px] text-blue-200 hover:bg-blue-500/20 disabled:opacity-50 cursor-pointer"
                  >
                    {apiProxySaving ? "Saving…" : "Save proxy"}
                  </button>
                </div>
              </section>

              {keyTestResult && (
                <div
                  role="status"
                  className={`rounded-lg border p-3 text-xs ${
                    keyTestResult.ok
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-100"
                      : "border-rose-500/40 bg-rose-500/10 text-rose-100"
                  }`}
                >
                  <div className="flex items-center gap-2 font-semibold">
                    {keyTestResult.ok ? (
                      <CheckCircle2 className="h-4 w-4" />
                    ) : (
                      <AlertTriangle className="h-4 w-4" />
                    )}
                    {keyTestResult.ok ? "Key accepted" : "Key rejected"}
                    <span className="font-normal opacity-80">
                      · {keyTestResult.latencyMs}ms · egress: {keyTestResult.proxy}
                    </span>
                  </div>
                  <p className="mt-1 opacity-90">{keyTestResult.message}</p>
                  {keyTestResult.keyId === undefined && keyTestResult.maskedKey && (
                    <p className="mt-1 font-mono opacity-70">{keyTestResult.maskedKey}</p>
                  )}
                </div>
              )}

              <form
                onSubmit={(e) => void handleAddKey(e)}
                className="rounded-lg border border-slate-800 bg-[#111827] p-4 space-y-3"
              >
                <div className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                  {keyDrawerProvider.id === "z_ai_api"
                    ? "Add Z.ai Official Free API Key"
                    : "Add Google AI Studio API Key"}
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <label className="block text-xs text-slate-400 mb-1">
                      {keyDrawerProvider.id === "z_ai_api" ? "Z.ai Account Label" : "GCP Project Label"}
                    </label>
                    <input
                      type="text"
                      value={newProjectLabel}
                      onChange={(e) => setNewProjectLabel(e.target.value)}
                      placeholder={
                        keyDrawerProvider.id === "z_ai_api" ? "e.g. zai-free-01" : "e.g. gcp-free-01"
                      }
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
                      placeholder={keyDrawerProvider.id === "z_ai_api" ? "zai-..." : "AIza..."}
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
                  {(keyDrawerProvider.id === "z_ai_api"
                    ? ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"]
                    : ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"]
                  ).map((m) => (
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
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={!newApiKey.trim() || keyTestPending === "new"}
                    onClick={() => void handleTestNewKey(keyDrawerProvider.id)}
                    className="rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                  >
                    {keyTestPending === "new" ? "Testing…" : "Test key"}
                  </button>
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
              <h3 className="text-sm font-semibold text-slate-100">Add Custom OpenAI-Compatible API</h3>
              <button
                type="button"
                onClick={() => setShowCustomModal(false)}
                className="text-slate-400 hover:text-slate-100 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-1.5">
              <div className="text-[11px] font-medium text-slate-400">
                1-Click Free API Presets (paste API key below)
              </div>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => applyCustomPreset("nvidia_nim")}
                  className="rounded border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/20 whitespace-nowrap cursor-pointer"
                >
                  NVIDIA NIM
                </button>
                <button
                  type="button"
                  onClick={() => applyCustomPreset("groq")}
                  className="rounded border border-cyan-500/35 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-200 hover:bg-cyan-500/20 whitespace-nowrap cursor-pointer"
                >
                  Groq
                </button>
                <button
                  type="button"
                  onClick={() => applyCustomPreset("openrouter")}
                  className="rounded border border-blue-500/35 bg-blue-500/10 px-2.5 py-1 text-[11px] font-medium text-blue-200 hover:bg-blue-500/20 whitespace-nowrap cursor-pointer"
                >
                  OpenRouter (:free)
                </button>
              </div>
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
            <section className="rounded-lg border border-slate-800 bg-[#0B101B] p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-300">
                  Egress proxy (optional)
                </span>
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={apiProxyEnabled}
                    onChange={(e) => setApiProxyEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 accent-blue-500"
                  />
                  Enabled
                </label>
              </div>
              <input
                type="text"
                value={apiProxyUrl}
                disabled={!apiProxyEnabled}
                onChange={(e) => setApiProxyUrl(e.target.value)}
                placeholder="http://127.0.0.1:8080 (HTTP/HTTPS)"
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
              />
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="text"
                  value={apiProxyUser}
                  disabled={!apiProxyEnabled}
                  onChange={(e) => setApiProxyUser(e.target.value)}
                  placeholder="Username"
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
                />
                <input
                  type="password"
                  value={apiProxyPass}
                  disabled={!apiProxyEnabled}
                  onChange={(e) => setApiProxyPass(e.target.value)}
                  placeholder="Password"
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
                />
              </div>
            </section>

            {keyTestResult && (
              <div
                role="status"
                className={`rounded border p-2.5 text-xs ${
                  keyTestResult.ok
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-100"
                    : "border-rose-500/40 bg-rose-500/10 text-rose-100"
                }`}
              >
                <div className="font-semibold">
                  {keyTestResult.ok ? "Connection OK" : "Connection failed"} · {keyTestResult.latencyMs}ms ·
                  egress: {keyTestResult.proxy}
                </div>
                <p className="mt-0.5 opacity-90">{keyTestResult.message}</p>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={keyTestPending === "custom" || !customName.trim() || !customBaseUrl.trim()}
                onClick={() => void handleTestCustomApi()}
                className="mr-auto rounded border border-blue-500/40 bg-blue-500/10 px-3 py-1.5 text-xs text-blue-200 hover:bg-blue-500/20 disabled:opacity-50 cursor-pointer"
              >
                {keyTestPending === "custom" ? "Testing…" : "Test connection"}
              </button>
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

      {/* API egress proxy modal (custom OpenAI-compatible providers) */}
      {apiProxyTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="w-full max-w-md rounded-lg border border-slate-700 bg-[#111827] p-5 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 pb-3">
              <h3 className="text-sm font-semibold text-slate-100">
                API egress proxy — {apiProxyTarget.name}
              </h3>
              <button
                type="button"
                onClick={() => setApiProxyTarget(null)}
                className="rounded p-1 text-slate-400 hover:bg-slate-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={apiProxyEnabled}
                onChange={(e) => setApiProxyEnabled(e.target.checked)}
                className="h-3.5 w-3.5 accent-blue-500"
              />
              Route this provider through a proxy
            </label>
            <input
              type="text"
              value={apiProxyUrl}
              disabled={!apiProxyEnabled}
              onChange={(e) => setApiProxyUrl(e.target.value)}
              placeholder="http://127.0.0.1:8080"
              className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
            />
            <div className="grid grid-cols-2 gap-2">
              <input
                type="text"
                value={apiProxyUser}
                disabled={!apiProxyEnabled}
                onChange={(e) => setApiProxyUser(e.target.value)}
                placeholder="Username"
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
              />
              <input
                type="password"
                value={apiProxyPass}
                disabled={!apiProxyEnabled}
                onChange={(e) => setApiProxyPass(e.target.value)}
                placeholder="Password (leave blank to keep)"
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
              />
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-800 pt-3">
              <button
                type="button"
                onClick={() => setApiProxyTarget(null)}
                className="rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-300"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={apiProxySaving}
                onClick={async () => {
                  await handleSaveApiProxy(apiProxyTarget.id);
                  setApiProxyTarget(null);
                }}
                className="rounded bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              >
                {apiProxySaving ? "Saving…" : "Save proxy"}
              </button>
            </div>
          </div>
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
                required={proxyEnabled}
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

      {stateProvider &&
        (() => {
          const guide = importCookies ? SESSION_GUIDES[stateProvider.id] : undefined;
          const canImport = !importCookies || Boolean(guide?.field);
          const closeGuide = () => {
            setStateJson("");
            setStateProvider(null);
          };
          return (
            <div className="fixed inset-0 z-50 grid place-items-center bg-black/75 p-4">
              <form
                role="dialog"
                aria-modal="true"
                aria-labelledby="provider-session-heading"
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleImportState();
                }}
                className="max-h-[calc(100dvh-2rem)] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-700 bg-[#111827] p-5 shadow-2xl sm:p-6"
              >
                <div className="flex items-start justify-between gap-4">
                  <h3 id="provider-session-heading" className="text-xl font-semibold text-slate-100">
                    {stateProvider.name}{" "}
                    <span className="text-slate-400">{importCookies ? "login" : "session JSON"}</span>
                  </h3>
                  <button
                    type="button"
                    onClick={closeGuide}
                    disabled={stateImportPending}
                    aria-label="Close session guide"
                    className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                  >
                    <X className="h-5 w-5" />
                  </button>
                </div>

                {guide && (
                  <div className="mt-5 space-y-4">
                    <a
                      href={guide.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-2 rounded-md border border-blue-500/40 px-3 py-2 text-sm text-blue-200 hover:bg-blue-500/10"
                    >
                      <Globe className="h-4 w-4" /> Open {new URL(guide.url).hostname}
                    </a>
                    <section className="rounded-lg border border-slate-700 bg-[#0B101B] p-4">
                      <h4 className="text-sm font-semibold text-slate-100">
                        {guide.field ? "Find your session credential" : "Use a dedicated Chrome profile"}
                      </h4>
                      <ol className="mt-2 list-decimal space-y-2 pl-5 text-sm text-slate-300">
                        {guide.steps.map((step) => (
                          <li key={step}>{step}</li>
                        ))}
                      </ol>
                      {guide.field && (
                        <p className="mt-3 text-xs text-amber-200">
                          Treat this value like a password. Paste it only into this form.
                        </p>
                      )}
                    </section>
                  </div>
                )}

                {canImport && (
                  <label className="mt-5 block space-y-2 text-sm text-slate-200">
                    <span>{guide?.field ?? "Session JSON"}</span>
                    {guide?.field && (
                      <span className="flex flex-wrap gap-2 text-xs">
                        {stateProvider.hasStorageState && (
                          <span className="rounded bg-slate-800 px-2 py-1 text-slate-200">Saved session</span>
                        )}
                        {tokenValidated && (
                          <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-1 text-emerald-300">
                            <CheckCircle2 className="h-3.5 w-3.5" /> Token validated
                          </span>
                        )}
                      </span>
                    )}
                    {guide?.field ? (
                      <input
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        disabled={stateImportPending}
                        placeholder={
                          stateProvider.hasStorageState
                            ? "Enter a new value to replace the saved session"
                            : undefined
                        }
                        value={stateJson}
                        onChange={(e) => {
                          setStateJson(e.target.value);
                          setTokenValidated(false);
                        }}
                        className="w-full rounded-md border border-slate-700 bg-[#0B101B] p-3 font-mono text-sm focus:border-blue-500 focus:outline-none"
                      />
                    ) : (
                      <textarea
                        rows={10}
                        spellCheck={false}
                        disabled={stateImportPending}
                        value={stateJson}
                        onChange={(e) => setStateJson(e.target.value)}
                        className="w-full rounded-md border border-slate-700 bg-[#0B101B] p-3 font-mono text-sm focus:border-blue-500 focus:outline-none"
                      />
                    )}
                  </label>
                )}

                {stateImportNote && (
                  <p
                    role="status"
                    className={`mt-4 rounded-md border p-3 text-sm ${
                      stateImportTone === "err"
                        ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
                        : stateImportTone === "ok"
                          ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                          : "border-slate-700 bg-[#0B101B] text-slate-200"
                    }`}
                  >
                    {stateImportNote}
                    {testChallengeUrl && (
                      <ManualVerificationLink url={testChallengeUrl} className="ml-2 underline" />
                    )}
                    {cookieValidationAttempt && (
                      <button className="ml-3 underline" onClick={() => {
                        void wmadapterClient.cancelCookieValidation(cookieValidationAttempt);
                        setCookieValidationAttempt(null);
                        setTestChallengeUrl(null);
                        setStateImportPending(false);
                        setStateImportTone("err");
                        setStateImportNote("Cookie validation cancelled. No session was saved.");
                      }}>Cancel validation</button>
                    )}
                  </p>
                )}

                {guide && driverMode !== "playwright" && (
                  <div className="mt-4 flex items-start gap-2 rounded-md border border-amber-500/35 bg-amber-950/25 p-3 text-xs text-amber-200">
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                    <span>
                      Running in <strong>Simulation Mode</strong> (no Chrome/Chromium binary in this
                      container). Token validation and encrypted saving work, while live browser{" "}
                      <strong>Test chat</strong> requires Playwright Chromium (available in Docker Compose
                      or a local Chrome setup).
                    </span>
                  </div>
                )}

                <div className="mt-5 flex flex-wrap items-center justify-end gap-2 border-t border-slate-800 pt-4">
                  {!importCookies && (
                    <button
                      type="button"
                      onClick={handleDownloadState}
                      className="mr-auto inline-flex items-center gap-2 px-2 py-2 text-sm text-slate-300 hover:text-white"
                    >
                      <Download className="h-4 w-4" /> Export JSON
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={closeGuide}
                    disabled={stateImportPending}
                    className="rounded-md px-3 py-2 text-sm text-slate-300 hover:bg-slate-800"
                  >
                    Close
                  </button>
                  {guide && (
                    <button
                      type="button"
                      disabled={
                        stateImportPending ||
                        driverMode !== "playwright" ||
                        (stateProvider.id === "deepseek_web" && Boolean(stateJson.trim()) && !tokenValidated)
                      }
                      title={
                        driverMode !== "playwright"
                          ? "Live chat testing requires Chrome (unavailable in Simulation Mode)"
                          : undefined
                      }
                      onClick={() => void handleTestChat()}
                      className="rounded-md border border-blue-500/40 px-3 py-2 text-sm text-blue-200 disabled:opacity-50"
                    >
                      {stateProvider.id === "deepseek_web" && stateJson.trim()
                        ? "Save and test chat"
                        : "Test chat"}
                    </button>
                  )}
                  {guide?.field && (
                    <button
                      type="button"
                      disabled={
                        stateImportPending || (!stateJson.trim() && stateProvider.id !== "deepseek_web")
                      }
                      onClick={() => void handleImportState(true)}
                      className="rounded-md border border-blue-500/40 px-3 py-2 text-sm text-blue-200 disabled:opacity-50"
                    >
                      {stateProvider.id === "deepseek_web" && !stateJson.trim()
                        ? "Validate saved token"
                        : stateProvider.id === "deepseek_web"
                          ? "Validate & save token"
                          : "Validate cookies"}
                    </button>
                  )}
                  {canImport && (
                    <button
                      type="submit"
                      disabled={stateImportPending || !stateJson.trim()}
                      className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
                    >
                      <Upload className="h-4 w-4" />
                      {stateImportPending ? "Working…" : guide?.field ? "Save session" : "Import JSON"}
                    </button>
                  )}
                </div>
              </form>
            </div>
          );
        })()}

      {/* Selectors & Self-Healing Health Drawer */}
      {selectorDrawerProvider && (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/70">
          <div className="flex h-full w-full max-w-2xl flex-col border-l border-slate-800 bg-[#0F172A] shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-800 px-5 py-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <h3 className="text-base font-semibold text-slate-100">
                    Selectors &amp; Self-Healing — {selectorDrawerProvider.name}
                  </h3>
                  <ProviderStateBadge state={selectorDrawerProvider.state} />
                </div>
                <p className="mt-0.5 font-mono text-xs text-slate-400">
                  Profile v{selectorDrawerProvider.selectorProfile?.version ?? 1} · Source:{" "}
                  {selectorDrawerProvider.selectorProfile?.source ?? "default"} · Network Stream Tap Active
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectorDrawerProviderId(null)}
                className="rounded p-1.5 text-slate-400 hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-5">
              {(selectorDrawerProvider.state === "CHALLENGE_PAUSED" ||
                selectorDrawerProvider.state === "NEEDS_AUTH") && (
                <p className="text-sm text-amber-300">
                  Restore the provider session before testing chat selectors.
                </p>
              )}
              {healError && (
                <p role="alert" className="text-sm text-rose-300">
                  {healError}
                </p>
              )}
              {/* Top Action Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#111827] p-3.5">
                <div className="text-xs text-slate-300">
                  Ordered fallback chains (top-to-bottom). Edit 1 locator per line or run self-heal
                  verification.
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={
                      healingSelectors ||
                      selectorDrawerProvider.state === "CHALLENGE_PAUSED" ||
                      selectorDrawerProvider.state === "NEEDS_AUTH"
                    }
                    onClick={() => void handleTestAndHealSelectors()}
                    className="inline-flex items-center gap-1.5 rounded bg-orange-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-orange-500 disabled:opacity-50 whitespace-nowrap cursor-pointer"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    {healingSelectors ? "Probing & Healing..." : "Test & Heal Selectors"}
                  </button>
                  <button
                    type="button"
                    disabled={savingSelectors}
                    onClick={() => void handleResetDefaultSelectors()}
                    className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
                  >
                    Reset Defaults
                  </button>
                  <button
                    type="button"
                    disabled={savingSelectors}
                    onClick={() => void handleSaveSelectors()}
                    className="rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 whitespace-nowrap cursor-pointer"
                  >
                    {savingSelectors ? "Saving..." : "Save Selectors"}
                  </button>
                </div>
              </div>

              {/* Drift Metadata Banner (if any) */}
              {selectorDrawerProvider.selectorProfile &&
                ((selectorDrawerProvider.selectorProfile.driftCount ?? 0) > 0 ||
                  selectorDrawerProvider.selectorProfile.lastDriftReason ||
                  selectorDrawerProvider.selectorProfile.lastVerifiedAt) && (
                  <div className="rounded-lg border border-slate-800 bg-[#111827] px-3.5 py-2.5 text-xs space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-slate-300">
                      <span>
                        Drift Events:{" "}
                        <strong className="text-orange-300">
                          {selectorDrawerProvider.selectorProfile.driftCount ?? 0}
                        </strong>
                      </span>
                      <span>
                        Last Verified:{" "}
                        <span className="text-slate-200">
                          {selectorDrawerProvider.selectorProfile.lastVerifiedAt
                            ? new Date(selectorDrawerProvider.selectorProfile.lastVerifiedAt).toLocaleString()
                            : "Not verified yet"}
                        </span>
                      </span>
                    </div>
                    {selectorDrawerProvider.selectorProfile.lastDriftReason && (
                      <div className="font-mono text-[11px] text-orange-200/90">
                        Last Drift: {selectorDrawerProvider.selectorProfile.lastDriftReason}
                      </div>
                    )}
                  </div>
                )}

              {/* Heal Report & Live Verification Results */}
              {(healResult || selectorVerifications.length > 0) && (
                <div className="rounded-lg border border-slate-800 bg-[#111827] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                      Live Verification Checks (unique · visible)
                    </span>
                    {healResult && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`font-mono text-[11px] font-medium ${
                            healResult.applied ? "text-emerald-300" : "text-amber-300"
                          }`}
                        >
                          {healResult.applied
                            ? `AUTO-APPLIED (${healResult.usedModel})`
                            : `PROPOSAL QUEUED IN EVOLUTION CENTER (${healResult.usedModel})`}
                        </span>
                        {!healResult.applied && onNavigate && (
                          <button
                            type="button"
                            onClick={() => {
                              setSelectorDrawerProviderId(null);
                              onNavigate("evolution");
                            }}
                            className="rounded border border-orange-500/40 bg-orange-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-orange-200 hover:bg-orange-500/25 cursor-pointer"
                          >
                            Review in Evolution Center →
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Controls pass when one visible match is found; enabled is diagnostic only. Model options are counted inside the related panel. An empty chat response is reported as NOT OBSERVED.
                  </p>

                  <div className="grid grid-cols-1 gap-1.5">
                    {selectorVerifications.map((v) => (
                      <div key={v.slot}>
                      <div
                        className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-2 font-mono text-[11px]"
                      >
                        <div className="flex items-center gap-2 min-w-0 flex-1">
                          {v.observationStatus === "not_observed" ? (
                            <span className="w-3.5 text-center text-slate-500 shrink-0">—</span>
                          ) : v.passed ? (
                            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                          ) : (
                            <XCircle className="h-3.5 w-3.5 text-rose-400 shrink-0" />
                          )}
                          <span className="text-cyan-300 shrink-0">{v.slot}</span>
                          <span className="text-slate-600">·</span>
                          <span className="text-slate-300 break-all">{v.selector}</span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0 tabular-nums">
                          <span className="text-slate-400">
                            cnt={v.matchedCount} · {v.visible ? "vis" : "hid"} · {v.enabled ? "en" : "dis"}
                          </span>
                          <span
                            className={
                              v.observationStatus === "not_observed"
                                ? "font-semibold text-slate-400"
                                : v.passed
                                  ? "font-semibold text-emerald-400"
                                  : "font-semibold text-rose-400"
                            }
                          >
                            {v.observationStatus === "not_observed"
                              ? "NOT OBSERVED"
                              : v.passed
                                ? "PASS"
                                : "FAIL"}
                          </span>
                        </div>
                      </div>
                      {v.slot === "modelOptionList" && v.menuEvidence && (
                        <div className="pl-2 text-[10px] text-slate-400">
                          {`click=${v.menuEvidence.clickSucceeded ? "ok" : "failed"} · menu=${v.menuEvidence.outcome} · open=${v.menuEvidence.openConfirmed ? "yes" : "unconfirmed"} · related visible options=${v.menuEvidence.visibleRelevantOptionCount} · selector visible matches=${v.menuEvidence.selectorMatchedCount} · Escape=${v.menuEvidence.escapePressed ? "sent" : "not sent"}`}
                          {v.menuEvidence.diagnostic && (
                            <div>{`panel=${v.menuEvidence.diagnostic.panelRelationship} · visible mat-option=${v.menuEvidence.diagnostic.relatedVisibleMatOptionCount} · closed=${v.menuEvidence.diagnostic.escapeClosed === null ? "unconfirmed" : v.menuEvidence.diagnostic.escapeClosed ? "yes" : "no"}${v.menuEvidence.diagnostic.truncated ? " · scan incomplete" : ""}`}</div>
                          )}
                        </div>
                      )}
                      </div>
                    ))}
                  </div>

                  {healResult && !healResult.applied && (
                    <div className="rounded border border-slate-800 bg-[#0B101B] p-3 space-y-1.5">
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-300">
                        Proposed Fallback Chain Updates
                      </div>
                      <div className="space-y-1 font-mono text-[11px]">
                        {(
                          ["promptInput", "sendButton", "modelPickerTrigger", "modelOptionList", "responseContainer"] as const
                        ).map((slotKey) => (
                          <div key={slotKey} className="flex flex-wrap items-baseline gap-2">
                            <span className="text-cyan-300 w-36 shrink-0">{slotKey}:</span>
                            <span className="text-emerald-300 break-all">
                              {healResult.proposedSelectors[slotKey]?.[0] ?? "(unchanged)"}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {healResult && (
                    <details className="rounded border border-slate-800 bg-[#0B101B]">
                      <summary className="cursor-pointer px-3 py-2 font-mono text-[11px] text-slate-400 hover:text-slate-200">
                        Sanitized DOM Snapshot ({healResult.snapshot.byteLength}B ·{" "}
                        {healResult.snapshot.nodes.length} controls · response {healResult.snapshot.responseRegions.status})
                      </summary>
                      <pre className="max-h-48 overflow-auto border-t border-slate-800 p-3 font-mono text-[10px] text-slate-300">
                        {JSON.stringify({ controls: healResult.snapshot.nodes, responseRegions: healResult.snapshot.responseRegions }, null, 2)}
                      </pre>
                    </details>
                  )}
                </div>
              )}

              {/* Editable Fallback Chains */}
              <div className="space-y-3">
                {SELECTOR_SLOTS.map((slot) => (
                  <div
                    key={slot.key}
                    className="rounded-lg border border-slate-800 bg-[#111827] p-3.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-medium text-slate-200">{slot.label}</label>
                      <code className="font-mono text-[11px] text-cyan-300">{slot.key}</code>
                    </div>
                    <textarea
                      rows={3}
                      value={selectorDraftText[slot.key] ?? ""}
                      onChange={(e) =>
                        setSelectorDraftText((prev) => ({
                          ...prev,
                          [slot.key]: e.target.value,
                        }))
                      }
                      className="w-full rounded border border-slate-700 bg-[#0B101B] p-2 font-mono text-[11px] text-slate-200 focus:border-blue-500 focus:outline-none"
                    />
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
