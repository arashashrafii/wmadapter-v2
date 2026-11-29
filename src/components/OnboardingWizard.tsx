import React, { useState } from "react";
import {
  ArrowRight,
  Check,
  Copy,
  Cpu,
  KeyRound,
  Lock,
  Server,
  ShieldCheck,
} from "lucide-react";
import { type BrowserDriverMode, wmadapterClient } from "../api/wmadapterClient";

interface OnboardingWizardProps {
  driverMode: BrowserDriverMode;
  onComplete: () => Promise<void>;
}

export const OnboardingWizard: React.FC<OnboardingWizardProps> = ({
  driverMode,
  onComplete,
}) => {
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [customGatewayKey, setCustomGatewayKey] = useState("");
  const [geminiApiKey, setGeminiApiKey] = useState("");
  const [zaiApiKey, setZaiApiKey] = useState("");

  const [enableDeepSeekWeb, setEnableDeepSeekWeb] = useState(true);
  const [enableQwenWeb, setEnableQwenWeb] = useState(true);
  const [enableZaiWeb, setEnableZaiWeb] = useState(true);
  const [enableAiStudioWeb, setEnableAiStudioWeb] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [generatedKey, setGeneratedKey] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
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

    setSubmitting(true);
    try {
      const res = await wmadapterClient.completeOnboarding({
        adminPassword: password,
        gatewayApiKey: customGatewayKey.trim() || undefined,
        geminiApiKeys: geminiApiKey.trim()
          ? [{ projectLabel: "primary-free-project", apiKey: geminiApiKey.trim() }]
          : undefined,
        zaiApiKeys: zaiApiKey.trim()
          ? [{ projectLabel: "zai-free-project", apiKey: zaiApiKey.trim() }]
          : undefined,
        enableDeepSeekWeb,
        enableQwenWeb,
        enableZaiWeb,
        enableAiStudioWeb,
      });
      setGeneratedKey(res.gatewayApiKey);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to initialize WMAdapter vault");
    } finally {
      setSubmitting(false);
    }
  };

  const apiBase = `${window.location.origin}/v1`;
  const clientEnvSnippet = generatedKey
    ? `OPENAI_BASE_URL=${apiBase} OPENAI_API_KEY=${generatedKey} opencode`
    : "";

  const handleCopy = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // Clipboard blocked in restricted browser contexts
    }
  };

  if (generatedKey) {
    return (
      <div className="min-h-screen bg-[#080B12] text-slate-100 flex items-center justify-center p-4 sm:p-8">
        <div className="w-full max-w-lg rounded-lg border border-slate-800 bg-[#111827] shadow-2xl overflow-hidden">
          <div className="border-b border-slate-800 px-6 py-5 flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-md border border-emerald-500/40 bg-emerald-500/15 text-emerald-300 shrink-0">
              <ShieldCheck className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-base font-bold text-slate-100">
                WMAdapter v2 Vault Initialized
              </h1>
              <p className="text-xs text-slate-400">
                Step 2 of 2 · Save your Gateway Bearer Key &amp; Client Config
              </p>
            </div>
          </div>

          <div className="p-6 space-y-4">
            <div className="rounded-md border border-slate-800 bg-[#0B101B] p-4 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-200 inline-flex items-center gap-1.5">
                  <KeyRound className="h-3.5 w-3.5 text-amber-400" />
                  Gateway Bearer API Key
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy("key", generatedKey)}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 cursor-pointer"
                >
                  {copiedId === "key" ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      Copy Key
                    </>
                  )}
                </button>
              </div>
              <pre className="overflow-x-auto rounded border border-slate-800 bg-[#070A10] px-3 py-2 font-mono text-xs text-emerald-300">
                {generatedKey}
              </pre>
            </div>

            <div className="rounded-md border border-slate-800 bg-[#0B101B] p-4 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-200">
                  Quick Client Launch (OpenCode / OpenAI SDK)
                </span>
                <button
                  type="button"
                  onClick={() => void handleCopy("snippet", clientEnvSnippet)}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200 hover:bg-slate-800 cursor-pointer"
                >
                  {copiedId === "snippet" ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      Copy Command
                    </>
                  )}
                </button>
              </div>
              <pre className="overflow-x-auto rounded border border-slate-800 bg-[#070A10] px-3 py-2 font-mono text-[11px] text-cyan-300">
                {clientEnvSnippet}
              </pre>
              <p className="text-[11px] text-slate-400">
                Full configs for OpenCode, OpenClaw, dsh, Hermes, Pi, and OMP are ready inside the Clients &amp; Snippets tab.
              </p>
            </div>

            <button
              type="button"
              onClick={() => void onComplete()}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-500 cursor-pointer"
            >
              Enter Control Plane Dashboard
              <ArrowRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#080B12] text-slate-100 flex items-center justify-center p-4 sm:p-8">
      <div className="w-full max-w-xl rounded-lg border border-slate-800 bg-[#111827] shadow-2xl">
        <div className="border-b border-slate-800 px-6 py-5">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-md border border-blue-500/40 bg-blue-600/20 text-blue-300 shrink-0">
              <Cpu className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-base font-bold text-slate-100">
                WMAdapter v2 — First-Run Setup Wizard
              </h1>
              <p className="text-xs text-slate-400">
                Step 1 of 2 · Driver:{" "}
                <span className="font-mono text-cyan-300">
                  {driverMode === "simulated"
                    ? "Sandbox Simulation Mode"
                    : "Playwright Live Browser"}
                </span>
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-6 space-y-5">
          {error && (
            <div className="rounded border border-rose-500/40 bg-rose-950/35 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

          {/* Admin Credentials */}
          <div className="space-y-3">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              1. Admin Control Plane Security
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs text-slate-300 mb-1.5">
                  Admin Dashboard Password
                </label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
                  <input
                    type="password"
                    required
                    autoFocus
                    minLength={8}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Minimum 8 characters"
                    className="w-full rounded border border-slate-700 bg-[#0B101B] py-2 pl-9 pr-3 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs text-slate-300 mb-1.5">
                  Confirm Password
                </label>
                <div className="relative">
                  <Lock className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repeat password"
                    className="w-full rounded border border-slate-700 bg-[#0B101B] py-2 pl-9 pr-3 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div>
              <label className="block text-xs text-slate-300 mb-1.5">
                Custom Gateway Bearer Key <span className="text-slate-500">(optional — auto-generated if empty)</span>
              </label>
              <input
                type="text"
                value={customGatewayKey}
                onChange={(e) => setCustomGatewayKey(e.target.value)}
                placeholder="wm_live_... (leave blank to auto-generate)"
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-2 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>
          </div>

          {/* Optional Initial Free API Keys */}
          <div className="space-y-3 border-t border-slate-800 pt-4">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                2. Official Free API Pools (Optional · tos: safe)
              </span>
              <span className="text-[11px] text-slate-500">Add more keys anytime in Providers</span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs text-slate-300 mb-1.5">
                  Google Gemini Free API Key
                </label>
                <input
                  type="password"
                  value={geminiApiKey}
                  onChange={(e) => setGeminiApiKey(e.target.value)}
                  placeholder="AIza... (optional)"
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-2 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-300 mb-1.5">
                  Z.ai Free API Key
                </label>
                <input
                  type="password"
                  value={zaiApiKey}
                  onChange={(e) => setZaiApiKey(e.target.value)}
                  placeholder="Optional Z.ai token"
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-2 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>
          </div>

          {/* Initial Browser Providers */}
          <div className="space-y-2.5 border-t border-slate-800 pt-4">
            <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400">
              <Server className="h-3.5 w-3.5 text-cyan-400" />
              3. Browser-Backed Providers (tos: experimental/web)
            </div>
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <label className="flex items-center gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableDeepSeekWeb}
                  onChange={(e) => setEnableDeepSeekWeb(e.target.checked)}
                />
                <span className="text-slate-200">DeepSeek Web</span>
              </label>
              <label className="flex items-center gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableQwenWeb}
                  onChange={(e) => setEnableQwenWeb(e.target.checked)}
                />
                <span className="text-slate-200">Qwen Web</span>
              </label>
              <label className="flex items-center gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableZaiWeb}
                  onChange={(e) => setEnableZaiWeb(e.target.checked)}
                />
                <span className="text-slate-200">Z.ai Web Chat</span>
              </label>
              <label className="flex items-center gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={enableAiStudioWeb}
                  onChange={(e) => setEnableAiStudioWeb(e.target.checked)}
                />
                <span className="text-slate-200">AI Studio Web (Proxy rec.)</span>
              </label>
            </div>
          </div>

          <div className="flex items-start gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-2.5 text-[11px] text-slate-400">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />
            <span>
              Your password is hashed with <code className="font-mono text-slate-300">scrypt</code> and all API keys, proxy passwords, and browser sessions are encrypted with AES-256-GCM inside{" "}
              <code className="font-mono text-slate-300">data/store.json</code>.
            </span>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
          >
            {submitting ? "Initializing Vault..." : "Initialize Vault & Generate Gateway Key"}
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </form>
      </div>
    </div>
  );
};
