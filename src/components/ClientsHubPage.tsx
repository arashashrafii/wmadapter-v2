import React, { useState } from "react";
import {
  Check,
  Copy,
  Play,
  Terminal,
  Wrench,
} from "lucide-react";
import type {
  AdminProvider,
  PlaygroundChatResponse,
  RoutingCombo,
} from "../api/wmadapterClient";

interface ClientsHubPageProps {
  gatewayBaseUrl: string;
  gatewayApiKey: string;
  providers: AdminProvider[];
  combos: RoutingCombo[];
  onSendPlaygroundChat: (req: {
    model: string;
    prompt: string;
    enableTestTool: boolean;
    taskHeader?: string;
  }) => Promise<PlaygroundChatResponse>;
}

interface ClientTemplate {
  id: string;
  name: string;
  subtitle: string;
  configPath: string;
  cliCommand: string;
  snippetLabel: string;
  snippet: string;
}

export const ClientsHubPage: React.FC<ClientsHubPageProps> = ({
  gatewayBaseUrl,
  gatewayApiKey,
  providers,
  combos,
  onSendPlaygroundChat,
}) => {
  const apiBase = `${gatewayBaseUrl.replace(/\/$/, "")}/v1`;
  const effectiveKey = gatewayApiKey || "<YOUR_WMADAPTER_GATEWAY_KEY>";
  const [selectedClientId, setSelectedClientId] = useState("opencode");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const availableTargets = [
    { value: "auto/smart", label: "Smart Auto-Route (auto/smart)" },
    { value: "auto/coding", label: "Task Category: Coding (auto/coding)" },
    { value: "auto/reasoning", label: "Task Category: Reasoning (auto/reasoning)" },
    { value: "auto/research", label: "Task Category: Research (auto/research)" },
    { value: "auto/fast", label: "Task Category: Fast (auto/fast)" },
    { value: "auto/vision", label: "Task Category: Vision (auto/vision)" },
    ...combos.map((c) => ({ value: c.alias, label: `Combo: ${c.alias}` })),
    ...providers.flatMap((p) =>
      p.models.map((m) => ({ value: m, label: `${p.name} · ${m}` })),
    ),
  ];

  const [testModel, setTestModel] = useState<string>("auto/smart");
  const [testTaskHeader, setTestTaskHeader] = useState<string>("");
  const [testPrompt, setTestPrompt] = useState(
    "Refactor src/server/routerV2.ts to handle rate-limit retries cleanly.",
  );
  const [enableTestTool, setEnableTestTool] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<PlaygroundChatResponse | null>(null);

  const templates: ClientTemplate[] = [
    {
      id: "opencode",
      name: "OpenCode",
      subtitle: "Context compaction · SSE heartbeat keepalive · tool-call bridge",
      configPath: "~/.config/opencode/opencode.json",
      cliCommand: `OPENAI_BASE_URL=${apiBase} OPENAI_API_KEY=${effectiveKey} opencode`,
      snippetLabel: "opencode.json",
      snippet: JSON.stringify(
        {
          provider: {
            wmadapter: {
              npm: "@ai-sdk/openai-compatible",
              name: "WMAdapter v2",
              options: {
                baseURL: apiBase,
                apiKey: effectiveKey,
              },
              models: {
                "auto/coding-free": { name: "Auto Coding Free (Combo)" },
                "gemini-4-hydrogen": { name: "Gemini 4 Hydrogen (Free Pool)" },
                "deepseek-chat": { name: "DeepSeek Web" },
              },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: "openclaw",
      name: "OpenClaw",
      subtitle: "Browser automation harness · compact agent history",
      configPath: "~/.openclaw/openclaw.json",
      cliCommand: `OPENAI_BASE_URL=${apiBase} OPENAI_API_KEY=${effectiveKey} openclaw --model auto/coding-free`,
      snippetLabel: "openclaw.json",
      snippet: JSON.stringify(
        {
          models: {
            providers: {
              wmadapter: {
                baseUrl: apiBase,
                apiKey: effectiveKey,
                api: "openai-completions",
                models: [
                  { id: "auto/coding-free", name: "Auto Coding Free" },
                  { id: "qwen3.8-max", name: "Qwen 3.8 Max Web" },
                ],
              },
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: "dsh",
      name: "DeepSeek Harness (dsh)",
      subtitle: "CLI coding harness with idempotency keys & structured JSON",
      configPath: "~/.config/dsh/config.yaml",
      cliCommand: `DSH_BASE_URL=${apiBase} DSH_API_KEY=${effectiveKey} dsh --model deepseek-chat`,
      snippetLabel: "config.yaml",
      snippet: `provider: openai_compatible\nbase_url: ${apiBase}\napi_key: ${effectiveKey}\ndefault_model: auto/coding-free\nstream: true\nidempotency_header: Idempotency-Key`,
    },
    {
      id: "hermes",
      name: "Hermes",
      subtitle: "Multi-agent research & synthesis runner",
      configPath: "~/.hermes/providers.yaml",
      cliCommand: `hermes --openai-base-url ${apiBase} --openai-api-key ${effectiveKey} --model coding/balanced`,
      snippetLabel: "providers.yaml",
      snippet: `wmadapter:\n  type: openai\n  base_url: ${apiBase}\n  api_key: ${effectiveKey}\n  model: coding/balanced`,
    },
    {
      id: "pi",
      name: "Pi",
      subtitle: "Lightweight terminal coding agent & Qwen image client",
      configPath: "~/.pi/agent/models.json",
      cliCommand: `PI_OPENAI_BASE_URL=${apiBase} OPENAI_API_KEY=${effectiveKey} pi --model qwen3.8-max`,
      snippetLabel: "models.json",
      snippet: JSON.stringify(
        {
          providers: {
            wmadapter: {
              baseUrl: apiBase,
              apiKey: effectiveKey,
              models: ["auto/coding-free", "qwen3.8-max", "qwen-image-3.0"],
            },
          },
        },
        null,
        2,
      ),
    },
    {
      id: "omp",
      name: "OMP",
      subtitle: "Open Model Proxy / multi-model orchestrator client",
      configPath: "~/.omp/config.toml",
      cliCommand: `omp connect --endpoint ${apiBase} --api-key ${effectiveKey} --model reasoning/deep`,
      snippetLabel: "config.toml",
      snippet: `[gateway]\nbase_url = "${apiBase}"\napi_key = "${effectiveKey}"\nmodel = "reasoning/deep"\ntimeout_ms = 180000`,
    },
  ];

  const activeTemplate = templates.find((t) => t.id === selectedClientId) ?? templates[0];

  const copyText = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(id);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // Clipboard blocked in restricted context; ignore gracefully
    }
  };

  const handleRunTest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testPrompt.trim()) return;
    setTesting(true);
    setTestError(null);
    try {
      const res = await onSendPlaygroundChat({
        model: testModel,
        prompt: testPrompt.trim(),
        enableTestTool,
        taskHeader: testTaskHeader || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestError(err instanceof Error ? err.message : "Test chat failed");
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-slate-100">
          Clients &amp; Integration Hub
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Ready-to-copy client presets pointing to{" "}
          <code className="font-mono text-cyan-300">{apiBase}</code> with your Gateway Bearer Key plus a live routing test console.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        {/* Client Snippets */}
        <div className="xl:col-span-7 rounded-lg border border-slate-800 bg-[#111827] flex flex-col">
          <div className="border-b border-slate-800 p-3 flex flex-wrap gap-1.5">
            {templates.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setSelectedClientId(t.id)}
                className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                  selectedClientId === t.id
                    ? "bg-blue-600 text-white"
                    : "text-slate-300 hover:bg-slate-800"
                }`}
              >
                {t.name}
              </button>
            ))}
          </div>

          <div className="p-5 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-base font-semibold text-slate-100">{activeTemplate.name}</h2>
                <p className="mt-0.5 text-xs text-slate-400">{activeTemplate.subtitle}</p>
              </div>
              <span className="font-mono text-xs text-slate-400">
                {activeTemplate.configPath}
              </span>
            </div>

            {/* CLI Command */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
                  <Terminal className="h-3.5 w-3.5 text-cyan-400" />
                  Launch Command
                </span>
                <button
                  type="button"
                  onClick={() => void copyText("cli", activeTemplate.cliCommand)}
                  className="inline-flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 cursor-pointer"
                >
                  {copiedKey === "cli" ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      Copy CLI
                    </>
                  )}
                </button>
              </div>
              <pre className="overflow-x-auto rounded border border-slate-800 bg-[#0B101B] px-3.5 py-2.5 font-mono text-xs text-emerald-300">
                {activeTemplate.cliCommand}
              </pre>
            </div>

            {/* Config Snippet */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-mono font-medium text-slate-300">
                  {activeTemplate.snippetLabel}
                </span>
                <button
                  type="button"
                  onClick={() => void copyText("snippet", activeTemplate.snippet)}
                  className="inline-flex items-center gap-1 text-xs text-blue-400 hover:text-blue-300 cursor-pointer"
                >
                  {copiedKey === "snippet" ? (
                    <>
                      <Check className="h-3.5 w-3.5 text-emerald-400" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3.5 w-3.5" />
                      Copy Config
                    </>
                  )}
                </button>
              </div>
              <pre className="overflow-x-auto rounded border border-slate-800 bg-[#0B101B] p-3.5 font-mono text-xs leading-relaxed text-slate-200">
                {activeTemplate.snippet}
              </pre>
            </div>
          </div>
        </div>

        {/* Built-in Playground Chat Panel */}
        <div className="xl:col-span-5 rounded-lg border border-slate-800 bg-[#111827] flex flex-col">
          <div className="border-b border-slate-800 px-5 py-3.5">
            <h2 className="text-sm font-semibold text-slate-100">Test Chat &amp; Fallback Trace</h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Probe any virtual combo or provider model and inspect circuit-breaker &amp; tool-call hops
            </p>
          </div>

          <form onSubmit={(e) => void handleRunTest(e)} className="p-5 space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="sm:col-span-2">
                <label className="block text-xs text-slate-400 mb-1">Target Model / Combo</label>
                <select
                  value={testModel}
                  onChange={(e) => setTestModel(e.target.value)}
                  className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                >
                  {availableTargets.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-end gap-2">
                <button
                  type="button"
                  onClick={() => setEnableTestTool((v) => !v)}
                  className={`w-full inline-flex items-center justify-center gap-1.5 rounded border px-2.5 py-1.5 font-mono text-xs cursor-pointer ${
                    enableTestTool
                      ? "border-cyan-500/40 bg-cyan-500/10 text-cyan-300"
                      : "border-slate-700 bg-[#0B101B] text-slate-400"
                  }`}
                >
                  <Wrench className="h-3 w-3" />
                  Tools: {enableTestTool ? "ON" : "OFF"}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">
                X-WMAdapter-Task Override (optional)
              </label>
              <select
                value={testTaskHeader}
                onChange={(e) => setTestTaskHeader(e.target.value)}
                className="w-full rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
              >
                <option value="">Auto-Detect (&lt;1ms deterministic classifier)</option>
                <option value="coding">coding</option>
                <option value="reasoning">reasoning</option>
                <option value="research">research</option>
                <option value="fast">fast</option>
                <option value="vision">vision</option>
              </select>
            </div>

            <div>
              <label className="block text-xs text-slate-400 mb-1">Prompt</label>
              <textarea
                rows={3}
                value={testPrompt}
                onChange={(e) => setTestPrompt(e.target.value)}
                className="w-full rounded border border-slate-700 bg-[#0B101B] p-2.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={testing}
              className="w-full inline-flex items-center justify-center gap-1.5 rounded bg-blue-600 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50 cursor-pointer"
            >
              <Play className="h-3.5 w-3.5" />
              {testing ? "Executing Gateway Request..." : "Send Test Prompt"}
            </button>

            {testError && (
              <div className="rounded border border-rose-500/40 bg-rose-950/35 p-3 font-mono text-xs text-rose-200">
                {testError}
              </div>
            )}

            {testResult && (
              <div className="space-y-3 border-t border-slate-800 pt-4 text-xs">
                {/* Routing Trace */}
                <div className="rounded border border-blue-500/30 bg-[#0B101B] p-3 space-y-1.5 font-mono text-[11px]">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-blue-300">
                    Routing Trace
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 text-slate-200">
                    <span className="text-cyan-300">
                      {testResult.classification?.category ?? "direct"}
                    </span>
                    <span className="text-slate-500">
                      ({testResult.classification?.reason ?? "Direct model match"})
                    </span>
                    <span className="text-slate-600">→</span>
                    <span className="text-amber-300">
                      {testResult.distributionPolicy ?? "direct/combo"}
                    </span>
                    <span className="text-slate-600">→</span>
                    <span className="text-emerald-400">
                      {testResult.resolvedProvider} / {testResult.resolvedModel}
                    </span>
                    <span className="text-slate-600">→</span>
                    <span className="text-slate-200 tabular-nums">{testResult.latencyMs}ms</span>
                  </div>
                </div>

                {/* Fallback Hops */}
                <div className="space-y-1">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                    Routing Hops
                  </div>
                  {testResult.fallbackHops.map((hop, i) => (
                    <div
                      key={`${hop.providerId}-${i}`}
                      className="flex flex-col gap-0.5 rounded border border-slate-800 bg-[#0B101B] px-2.5 py-1.5 font-mono text-[11px]"
                    >
                      <div className="flex items-center justify-between">
                        <span className="text-slate-200">
                          {i + 1}. {hop.providerId} · {hop.modelId}
                        </span>
                        <span
                          className={
                            hop.outcome === "served" ? "text-emerald-400" : "text-amber-300"
                          }
                        >
                          {hop.outcome} ({hop.latencyMs}ms)
                        </span>
                      </div>
                      {hop.detail && <div className="text-[10px] text-slate-500">{hop.detail}</div>}
                    </div>
                  ))}
                </div>

                {/* Emitted Tool Calls */}
                {testResult.toolCalls && testResult.toolCalls.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-cyan-400">
                      Tool Calls Emitted
                    </div>
                    <pre className="overflow-x-auto rounded border border-cyan-500/30 bg-[#0B101B] p-2.5 font-mono text-[11px] text-cyan-200">
                      {JSON.stringify(testResult.toolCalls, null, 2)}
                    </pre>
                  </div>
                )}

                {/* Response Text */}
                {testResult.content && (
                  <div className="rounded border border-slate-800 bg-[#0B101B] p-3 text-slate-200 leading-relaxed whitespace-pre-wrap">
                    {testResult.content}
                  </div>
                )}

                {/* Raw Metadata */}
                <details className="rounded border border-slate-800 bg-[#0B101B]">
                  <summary className="cursor-pointer px-3 py-2 font-mono text-[11px] text-slate-400 hover:text-slate-200">
                    Raw OpenAI Response JSON
                  </summary>
                  <pre className="overflow-x-auto border-t border-slate-800 p-3 font-mono text-[11px] text-slate-300">
                    {JSON.stringify(testResult.rawMetadata, null, 2)}
                  </pre>
                </details>
              </div>
            )}
          </form>
        </div>
      </div>
    </div>
  );
};
