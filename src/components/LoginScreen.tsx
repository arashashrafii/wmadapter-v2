import React, { useState } from "react";
import { Cpu, Lock } from "lucide-react";
import { wmadapterClient } from "../api/wmadapterClient";

interface LoginScreenProps {
  onSuccess: () => Promise<void>;
}

export const LoginScreen: React.FC<LoginScreenProps> = ({ onSuccess }) => {
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      await wmadapterClient.login(password);
      await onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid password");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#080B12] text-slate-100 flex items-center justify-center p-4">
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-sm rounded-lg border border-slate-800 bg-[#111827] p-6 space-y-5 shadow-2xl"
      >
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-md border border-blue-500/40 bg-blue-600/20 text-blue-300">
            <Cpu className="h-4 w-4" />
          </div>
          <div>
            <h1 className="text-base font-bold text-slate-100">WMAdapter v2 Control Plane</h1>
            <p className="text-xs text-slate-400">Sign in to manage gateway keys &amp; sessions</p>
          </div>
        </div>

        {error && (
          <div className="rounded border border-rose-500/40 bg-rose-950/35 px-3 py-2 text-xs text-rose-200">
            {error}
          </div>
        )}

        <div>
          <label className="block text-xs text-slate-300 mb-1.5">Admin Password</label>
          <div className="relative">
            <Lock className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
            <input
              type="password"
              required
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter admin password"
              className="w-full rounded border border-slate-700 bg-[#0B101B] py-2 pl-9 pr-3 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
            />
          </div>
        </div>

        <button
          type="submit"
          disabled={loading}
          className="w-full rounded bg-blue-600 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
        >
          {loading ? "Authenticating..." : "Sign In"}
        </button>
      </form>
    </div>
  );
};
