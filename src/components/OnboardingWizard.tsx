import React, { useState } from "react";
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  KeyRound,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { type BrowserDriverMode, wmadapterClient } from "../api/wmadapterClient";

interface OnboardingWizardProps {
  driverMode: BrowserDriverMode;
  onComplete: () => Promise<void>;
}

function randomGatewayKey(): string {
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return (
    "wm_live_" +
    Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")
  );
}

export const OnboardingWizard: React.FC<OnboardingWizardProps> = ({
  driverMode,
  onComplete,
}) => {
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Step 1
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [gatewayApiKey, setGatewayApiKey] = useState<string>(() => randomGatewayKey());

  // Step 2
  const [geminiKeys, setGeminiKeys] = useState<Array<{ projectLabel: string; apiKey: string }>>([]);
  const [draftLabel, setDraftLabel] = useState("");
  const [draftKey, setDraftKey] = useState("");
  const [enableDeepSeekWeb, setEnableDeepSeekWeb] = useState(true);
  const [enableQwenWeb, setEnableQwenWeb] = useState(true);
  const [enableAiStudioWeb, setEnableAiStudioWeb] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const baseUrl = `${window.location.origin}/v1`;

  const handleAddGeminiKey = () => {
    if (!draftKey.trim()) return;
    setGeminiKeys((prev) => [
      ...prev,
      {
        projectLabel: draftLabel.trim() || `gcp-free-${prev.length + 1}`,
        apiKey: draftKey.trim(),
      },
    ]);
    setDraftLabel("");
    setDraftKey("");
  };

  const handleNextStep1 = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError("Admin password must be at least 8 characters.");
      return;
    }
    if (password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }
    setStep(2);
  };

  const handleFinishSetup = async () => {
    setSubmitting(true);
    setError(null);
    try {
      await wmadapterClient.completeOnboarding({
        adminPassword: password,
        gatewayApiKey: gatewayApiKey.trim(),
        geminiApiKeys: geminiKeys,
        enableDeepSeekWeb,
        enableQwenWeb,
        enableAiStudioWeb,
      });
      setStep(3);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to complete onboarding");
    } finally {
      setSubmitting(false);
    }
  };

  const copyText = async (id: string, txt: string) => {
    try {
      await navigator.clipboard.writeText(txt);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  const opencodeCmd = `OPENAI_BASE_URL=${baseUrl} OPENAI_API_KEY=${gatewayApiKey} opencode`;
  const openclawCmd = `wmadapter run openclaw --base-url ${baseUrl} --api-key ${gatewayApiKey}`;

  return (
    <div className="min-h-screen bg-[#080B12] text-slate-100 flex items-center justify-center p-4 sm:p-8">
      <div className="w-full max-w-2xl rounded-lg border border-slate-800 bg-[#111827] shadow-2xl">
        {/* Top Progress Header */}
        <div className="border-b border-slate-800 px-6 py-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded-md border border-blue-500/40 bg-blue-600/20 text-blue-300">
                <Cpu className="h-4 w-4" />
              </div>
              <div>
                <h1 className="text-base font-bold text-slate-100">
                  WMAdapter v2 — First-Run VPS Setup
                </h1>
                <p className="text-xs text-slate-400">
                  Zero-YAML interactive configuration · Driver:{" "}
                  <span className="font-mono text-cyan-300">
                    {driverMode === "simulated"
                      ? "Sandbox Simulation Mode"
                      : "Playwright Live Browser"}
                  </span>
                </p>
              </div>
            </div>
            <div className="font-mono text-xs text-slate-400 tabular-nums">
              Step {step} of 3
            </div>
          </div>

          <div className="mt-4 grid grid-cols-3 gap-2">
            {[
              { n: 1, label: "01. Admin & Bearer Key" },
              { n: 2, label: "02. Initial Providers" },
              { n: 3, label: "03. Agent Snippets" },
            ].map((s) => (
              <div
                key={s.n}
                className={`rounded border px-3 py-1.5 text-xs font-medium ${
                  step === s.n
                    ? "border-blue-500/60 bg-blue-500/15 text-blue-200"
                    : step > s.n
                      ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                      : "border-slate-800 bg-[#0B101B] text-slate-500"
                }`}
              >
                {s.label}
              </div>
            ))}
          </div>
        </div>

        <div className="p-6">
          {error && (
            <div className="mb-4 rounded border border-rose-500/40 bg-rose-950/35 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          {step === 1 && (
            <form onSubmit={handleNextStep1} className="space-y-4">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Secure Your Control Plane &amp; Gateway Endpoint
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Passwords are hashed with scrypt and secrets are encrypted at rest with AES-256-GCM inside{" "}
                  <code className="font-mono text-slate-300">data/store.json</code>.
                </p>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="block text-xs text-slate-300 mb-1">
                    Admin Dashboard Password
                  </label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Minimum 8 characters"
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs text-slate-300 mb-1">Confirm Password</label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repeat password"
                    className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs text-slate-300">
                    Gateway Bearer API Key (for OpenCode / OpenClaw / dsh)
                  </label>
                  <button
                    type="button"
                    onClick={() => setGatewayApiKey(randomGatewayKey())}
                    className="inline-flex items-center gap-1 text-[11px] text-blue-400 hover:text-blue-300 cursor-pointer"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Regenerate
                  </button>
                </div>
                <input
                  type="text"
                  required
                  value={gatewayApiKey}
                  onChange={(e) => setGatewayApiKey(e.target.value)}
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-2 font-mono text-xs text-cyan-300 focus:border-blue-500 focus:outline-none"
                />
              </div>

              <div className="flex justify-end pt-2">
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 cursor-pointer"
                >
                  Continue to Providers
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </form>
          )}

          {step === 2 && (
            <div className="space-y-5">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">
                  Configure Initial Free-Tier APIs &amp; Browser Sessions
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  You can add more Google AI Studio project keys, custom OpenAI APIs, and VPS proxies later inside the dashboard.
                </p>
              </div>

              {/* Gemini API Pool */}
              <div className="rounded-md border border-slate-800 bg-[#0B101B] p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                    <KeyRound className="h-3.5 w-3.5 text-emerald-400" />
                    Google AI Studio Free API Pool
                  </div>
                  <span className="font-mono text-[11px] text-emerald-400">tos: safe</span>
                </div>

                {geminiKeys.length > 0 && (
                  <div className="space-y-1.5">
                    {geminiKeys.map((k, idx) => (
                      <div
                        key={idx}
                        className="flex items-center justify-between rounded border border-slate-800 bg-[#111827] px-3 py-1.5 text-xs"
                      >
                        <span className="font-medium text-slate-200">{k.projectLabel}</span>
                        <div className="flex items-center gap-2 font-mono text-slate-400">
                          <span>{k.apiKey.slice(0, 6)}...{k.apiKey.slice(-4)}</span>
                          <button
                            type="button"
                            onClick={() =>
                              setGeminiKeys((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="text-slate-400 hover:text-rose-300 cursor-pointer"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                  <input
                    type="text"
                    value={draftLabel}
                    onChange={(e) => setDraftLabel(e.target.value)}
                    placeholder="Project label"
                    className="sm:col-span-4 rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                  <input
                    type="password"
                    value={draftKey}
                    onChange={(e) => setDraftKey(e.target.value)}
                    placeholder="Gemini API key (optional now)"
                    className="sm:col-span-6 rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={handleAddGeminiKey}
                    className="sm:col-span-2 inline-flex items-center justify-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Add
                  </button>
                </div>
              </div>

              {/* Browser Web Providers */}
              <div className="rounded-md border border-slate-800 bg-[#0B101B] p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-100">
                    Browser-Backed Web Sessions
                  </span>
                  <span className="font-mono text-[11px] text-amber-300">tos: experimental/web</span>
                </div>

                {[
                  {
                    id: "deepseek",
                    label: "DeepSeek Web (deepseek-chat, deepseek-reasoner)",
                    checked: enableDeepSeekWeb,
                    toggle: () => setEnableDeepSeekWeb((v) => !v),
                  },
                  {
                    id: "qwen",
                    label: "Qwen Web (qwen3.8-max, qwen-chat, qwen-image-3.0)",
                    checked: enableQwenWeb,
                    toggle: () => setEnableQwenWeb((v) => !v),
                  },
                  {
                    id: "aistudio",
                    label: "Google AI Studio Web (Experimental web-only Playground models)",
                    checked: enableAiStudioWeb,
                    toggle: () => setEnableAiStudioWeb((v) => !v),
                  },
                ].map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={item.toggle}
                    className={`w-full flex items-center justify-between rounded border px-3 py-2 text-left text-xs cursor-pointer ${
                      item.checked
                        ? "border-blue-500/40 bg-blue-500/10 text-slate-100"
                        : "border-slate-800 bg-[#111827] text-slate-400"
                    }`}
                  >
                    <span>{item.label}</span>
                    <span className="font-mono text-[11px]">
                      {item.checked ? "ENABLED" : "DISABLED"}
                    </span>
                  </button>
                ))}
              </div>

              <div className="flex items-center justify-between pt-2">
                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className="rounded border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
                >
                  Back
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void handleFinishSetup()}
                  className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
                >
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {submitting ? "Initializing Vault..." : "Save & Generate Client Configs"}
                </button>
              </div>
            </div>
          )}

          {step === 3 && (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-emerald-300">
                <CheckCircle2 className="h-5 w-5" />
                <h2 className="text-sm font-semibold text-slate-100">
                  WMAdapter v2 Initialized — Copy Your Agent Commands
                </h2>
              </div>
              <p className="text-xs text-slate-400">
                Your admin password and secrets are stored encrypted in{" "}
                <code className="font-mono text-slate-300">data/store.json</code>. Point your coding agents to{" "}
                <code className="font-mono text-cyan-300">{baseUrl}</code>.
              </p>

              <div className="space-y-3">
                {[
                  { id: "opencode", label: "OpenCode CLI", cmd: opencodeCmd },
                  { id: "openclaw", label: "OpenClaw CLI", cmd: openclawCmd },
                ].map((item) => (
                  <div key={item.id} className="space-y-1">
                    <div className="flex items-center justify-between text-xs text-slate-300">
                      <span>{item.label}</span>
                      <button
                        type="button"
                        onClick={() => void copyText(item.id, item.cmd)}
                        className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300 cursor-pointer"
                      >
                        {copiedId === item.id ? (
                          <>
                            <Check className="h-3 w-3 text-emerald-400" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3 w-3" />
                            Copy
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="overflow-x-auto rounded border border-slate-800 bg-[#0B101B] px-3 py-2 font-mono text-[11px] text-emerald-300">
                      {item.cmd}
                    </pre>
                  </div>
                ))}
              </div>

              <div className="flex justify-end pt-3">
                <button
                  type="button"
                  onClick={() => void onComplete()}
                  className="inline-flex items-center gap-1.5 rounded bg-emerald-600 px-5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 cursor-pointer"
                >
                  Open Control Plane Dashboard
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
