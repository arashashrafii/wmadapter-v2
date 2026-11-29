import React, { useState } from "react";
import { ArrowRight, Cpu, Lock, ShieldCheck } from "lucide-react";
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
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      await wmadapterClient.completeOnboarding({
        adminPassword: password,
      });
      await onComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to set dashboard password");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#080B12] text-slate-100 flex items-center justify-center p-4 sm:p-8">
      <div className="w-full max-w-md rounded-lg border border-slate-800 bg-[#111827] shadow-2xl">
        <div className="border-b border-slate-800 px-6 py-5">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-md border border-blue-500/40 bg-blue-600/20 text-blue-300 shrink-0">
              <Cpu className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-base font-bold text-slate-100">
                WMAdapter v2 — Set Dashboard Password
              </h1>
              <p className="text-xs text-slate-400">
                Driver:{" "}
                <span className="font-mono text-cyan-300">
                  {driverMode === "simulated"
                    ? "Sandbox Simulation Mode"
                    : "Playwright Live Browser"}
                </span>
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="p-6 space-y-4">
          <p className="text-xs text-slate-400 leading-relaxed">
            Set an admin password to protect your Control Plane. Once signed in, you can configure providers, API keys, routing rules, challenge links, and agent snippets inside the dashboard.
          </p>

          {error && (
            <div className="rounded border border-rose-500/40 bg-rose-950/35 px-3.5 py-2.5 text-xs text-rose-200">
              {error}
            </div>
          )}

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

          <div className="flex items-start gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-2.5 text-[11px] text-slate-400">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400 shrink-0 mt-0.5" />
            <span>
              Your password is hashed with <code className="font-mono text-slate-300">scrypt</code> and a gateway Bearer API key is encrypted at rest inside{" "}
              <code className="font-mono text-slate-300">data/store.json</code>.
            </span>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full inline-flex items-center justify-center gap-1.5 rounded bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
          >
            {submitting ? "Initializing Vault..." : "Set Password & Open Dashboard"}
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </form>
      </div>
    </div>
  );
};
