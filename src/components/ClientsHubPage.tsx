import React, { useMemo, useState } from "react";
import { Check, Copy, Play, Terminal } from "lucide-react";
import type {
  AdminProvider,
  ChallengeLinkStreamNotice,
  HealSelectorsResult,
  PlaygroundChatResponse,
  RoutingCombo,
} from "../api/wmadapterClient";
import { HelpTip } from "./ui/HelpTip";

interface ClientsHubPageProps {
  gatewayBaseUrl: string;
  gatewayApiKey: string;
  providers: AdminProvider[];
  combos: RoutingCombo[];
  onNavigate?: (
    tab: "overview" | "providers" | "routing" | "jobs" | "clients" | "evolution" | "logs",
  ) => void;
  onStreamPlaygroundChat: (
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
      onError?: (err: { message: string; challengeUrl?: string }) => void;
    },
  ) => Promise<void>;
}

type AccessMode = "all" | "single";

interface ClientTemplate {
  id: string;
  name: string;
  configPath: string;
  render: (baseUrl: string, apiKey: string, models: Record<string, string>) => string;
}

const modelsFor = (combos: RoutingCombo[], providers: AdminProvider[], mode: AccessMode, single: string) => {
  if (mode === "single") return { [single]: single };
  const entries: Record<string, string> = {};
  for (const combo of combos) {
    if (combo.enabled)
      entries[combo.alias] = `Combo · ${combo.steps.map((step) => step.modelId).join(" → ") || "empty"}`;
  }
  for (const provider of providers) {
    if (!provider.enabled) continue;
    for (const model of provider.models) {
      const key = `${model}`;
      if (!entries[key]) entries[key] = `${provider.name}`;
    }
  }
  return entries;
};

/**
 * Client setup in one place: choose what every client may use (all aliases, or
 * a single model) and copy a ready config. No per-client model surgery.
 */
export const ClientsHubPage: React.FC<ClientsHubPageProps> = ({
  gatewayBaseUrl,
  gatewayApiKey,
  providers,
  combos,
  onStreamPlaygroundChat,
}) => {
  const apiBase = `${gatewayBaseUrl.replace(/\/$/, "")}/v1`;
  const apiKey = gatewayApiKey || "<YOUR_WMADAPTER_GATEWAY_KEY>";
  const [mode, setMode] = useState<AccessMode>("all");
  const [singleModel, setSingleModel] = useState("auto/smart");
  const [selectedClientId, setSelectedClientId] = useState("opencode");
  const [copied, setCopied] = useState<string | null>(null);

  const [testModel, setTestModel] = useState("auto/smart");
  const [testPrompt, setTestPrompt] = useState("Reply with exactly: OK");
  const [enableTool, setEnableTool] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [challengeUrl, setChallengeUrl] = useState<string | null>(null);

  const modelChoices = useMemo(
    () => [
      { value: "auto/smart", label: "auto/smart — route by task" },
      ...combos.map((combo) => ({ value: combo.alias, label: `${combo.alias} — combo` })),
      ...providers.flatMap((provider) =>
        provider.models.map((model) => ({ value: model, label: `${model} — ${provider.name}` })),
      ),
    ],
    [combos, providers],
  );

  const models = modelsFor(combos, providers, mode, singleModel);

  const templates: ClientTemplate[] = [
    {
      id: "opencode",
      name: "OpenCode",
      configPath: "~/.config/opencode/opencode.json",
      render: (base, key, modelMap) =>
        JSON.stringify(
          {
            $schema: "https://opencode.ai/config.json",
            provider: {
              wmadapter: {
                npm: "@ai-sdk/openai-compatible",
                name: "WMAdapter v2",
                options: { baseURL: base, apiKey: key },
                models: Object.fromEntries(Object.entries(modelMap).map(([id, name]) => [id, { name }])),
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
      configPath: "~/.openclaw/openclaw.json",
      render: (base, key, modelMap) =>
        JSON.stringify(
          {
            models: {
              providers: {
                wmadapter: {
                  baseUrl: base,
                  apiKey: key,
                  api: "openai-completions",
                  models: Object.entries(modelMap).map(([id, name]) => ({ id, name })),
                },
              },
            },
          },
          null,
          2,
        ),
    },
    {
      id: "hermes",
      name: "Hermes",
      configPath: "~/.hermes/providers.yaml",
      render: (base, key, modelMap) =>
        `wmadapter:\n  type: openai\n  base_url: ${base}\n  api_key: ${key}\n  model: ${Object.keys(modelMap)[0] ?? "auto/smart"}\n  models:\n${Object.keys(
          modelMap,
        )
          .map((id) => `    - ${id}`)
          .join("\n")}`,
    },
    {
      id: "pi",
      name: "Pi",
      configPath: "~/.pi/agent/models.json",
      render: (base, key, modelMap) =>
        JSON.stringify(
          {
            providers: {
              wmadapter: { baseUrl: base, apiKey: key, models: Object.keys(modelMap) },
            },
          },
          null,
          2,
        ),
    },
    {
      id: "omp",
      name: "OMP",
      configPath: "~/.omp/config.toml",
      render: (base, key, modelMap) =>
        `[gateway]\nbase_url = "${base}"\napi_key = "${key}"\ndefault_model = "${Object.keys(modelMap)[0] ?? "auto/smart"}"\ntimeout_ms = 180000`,
    },
    {
      id: "dsh",
      name: "DeepSeek Harness (dsh)",
      configPath: "~/.config/dsh/config.yaml",
      render: (base, key, modelMap) =>
        `provider: openai_compatible\nbase_url: ${base}\napi_key: ${key}\ndefault_model: ${Object.keys(modelMap)[0] ?? "auto/smart"}\nstream: true\nidempotency_header: Idempotency-Key`,
    },
  ];

  const active = templates.find((template) => template.id === selectedClientId) ?? templates[0];
  const snippet = active.render(apiBase, apiKey, models);

  const copy = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(id);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      // Clipboard may be blocked in an insecure context.
    }
  };

  const copyAll = () => {
    const bundle = templates
      .map(
        (template) =>
          `### ${template.name} — ${template.configPath}\n\`\`\`\n${template.render(apiBase, apiKey, models)}\n\`\`\``,
      )
      .join("\n\n");
    void copy("all", bundle);
  };

  const runTest = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!testPrompt.trim() || testing) return;
    setTesting(true);
    setTestResult(null);
    setTestError(null);
    setChallengeUrl(null);
    try {
      await onStreamPlaygroundChat(
        { model: testModel, prompt: testPrompt.trim(), enableTestTool: enableTool },
        {
          onChallengeLink: (info) => setChallengeUrl(info.challengeUrl),
          onResult: (res) => setTestResult(res.content || "(empty response)"),
          onError: (err) => {
            setTestError(err.message);
            if (err.challengeUrl) setChallengeUrl(err.challengeUrl);
          },
        },
      );
    } catch (err) {
      setTestError(err instanceof Error ? err.message : "Test failed");
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <div className="flex items-center gap-2">
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">Clients &amp; integrations</h1>
          <HelpTip title="One setup for every client">
            Choose what your agents may use — every combo, or one model — and copy a working config. The
            choice applies to all client snippets at once.
          </HelpTip>
        </div>
        <p className="mt-1 text-sm text-slate-400">
          Pick access once, then copy the config for the client you use.
        </p>
      </div>

      {/* Access */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] p-4">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-slate-100">What clients can use</h2>
          <HelpTip title="Access mode">
            <p>
              <strong>All combos and models</strong> gives the client every alias and provider model the
              gateway exposes. <strong>One model</strong> locks every client to a single alias or model.
            </p>
          </HelpTip>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-4">
          <label className="flex items-center gap-2 text-sm text-slate-200">
            <input
              type="radio"
              checked={mode === "all"}
              onChange={() => setMode("all")}
              className="h-4 w-4 accent-blue-500"
            />
            All combos &amp; models
          </label>
          <label className="flex items-center gap-2 text-sm text-slate-200">
            <input
              type="radio"
              checked={mode === "single"}
              onChange={() => setMode("single")}
              className="h-4 w-4 accent-blue-500"
            />
            One model
          </label>
          {mode === "single" && (
            <select
              value={singleModel}
              onChange={(event) => setSingleModel(event.target.value)}
              className="rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100"
            >
              {modelChoices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
          )}
          <span className="text-xs text-slate-500">
            {mode === "all" ? `${Object.keys(models).length} models exposed` : "1 model exposed"}
          </span>
          <button
            type="button"
            onClick={copyAll}
            className="ml-auto inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
          >
            {copied === "all" ? (
              <Check className="h-3.5 w-3.5 text-emerald-400" />
            ) : (
              <Copy className="h-3.5 w-3.5" />
            )}
            {copied === "all" ? "Copied all" : "Copy all configs"}
          </button>
        </div>
      </section>

      {/* Client tabs + snippet */}
      <section className="rounded-lg border border-slate-800 bg-[#111827]">
        <div className="flex flex-wrap gap-1 border-b border-slate-800 p-2">
          {templates.map((template) => (
            <button
              key={template.id}
              type="button"
              onClick={() => setSelectedClientId(template.id)}
              className={`rounded px-3 py-1.5 text-xs font-medium ${
                template.id === active.id
                  ? "bg-blue-600 text-white"
                  : "text-slate-300 hover:bg-slate-800 hover:text-slate-100"
              }`}
            >
              {template.name}
            </button>
          ))}
        </div>
        <div className="p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2 text-sm text-slate-100">
                {active.name} config
                <HelpTip title="Where to save this">
                  Save the snippet at <code>{active.configPath}</code>, then start the client. The gateway key
                  is the same one shown in Logs &amp; Settings.
                </HelpTip>
              </div>
              <div className="mt-0.5 font-mono text-[11px] text-slate-500">{active.configPath}</div>
            </div>
            <button
              type="button"
              onClick={() => void copy("snippet", snippet)}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
            >
              {copied === "snippet" ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copied === "snippet" ? "Copied" : "Copy"}
            </button>
          </div>
          <pre className="mt-3 max-h-80 overflow-auto rounded border border-slate-800 bg-[#0B101B] p-3 font-mono text-xs text-slate-200">
            {snippet}
          </pre>
        </div>
      </section>

      {/* Test */}
      <details className="rounded-lg border border-slate-800 bg-[#111827]">
        <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-sm font-semibold text-slate-100">
          <Terminal className="h-4 w-4 text-slate-400" />
          Test the connection
          <HelpTip title="Smoke test">
            Sends one request through the same endpoint your client uses and shows the answer or the exact
            error. Enable “tools” to check the tool-call bridge.
          </HelpTip>
        </summary>
        <form onSubmit={(event) => void runTest(event)} className="space-y-3 border-t border-slate-800 p-4">
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-xs text-slate-400">
              Model
              <select
                value={testModel}
                onChange={(event) => setTestModel(event.target.value)}
                className="mt-1 block rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100"
              >
                {modelChoices.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-300">
              <input
                type="checkbox"
                checked={enableTool}
                onChange={(event) => setEnableTool(event.target.checked)}
                className="h-3.5 w-3.5 accent-blue-500"
              />
              Include a test tool
            </label>
          </div>
          <textarea
            value={testPrompt}
            onChange={(event) => setTestPrompt(event.target.value)}
            rows={3}
            className="w-full rounded border border-slate-700 bg-[#0B101B] p-3 text-xs text-slate-100"
          />
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={testing || !testPrompt.trim()}
              className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" /> {testing ? "Running…" : "Run test"}
            </button>
          </div>
          {testResult && (
            <div className="rounded border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-100">
              {testResult}
            </div>
          )}
          {testError && (
            <div className="rounded border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-100">
              {testError}
              {challengeUrl && (
                <a href={challengeUrl} className="ml-2 underline" target="_blank" rel="noreferrer">
                  Open verification
                </a>
              )}
            </div>
          )}
        </form>
      </details>
    </div>
  );
};
