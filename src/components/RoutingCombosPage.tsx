import React, { useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Check, Copy, Plus, Save, Trash2 } from "lucide-react";
import type {
  AdminProvider,
  AntiBotPolicy,
  ComboStep,
  DistributionPolicy,
  RoutingCombo,
  TaskCategory,
  TaskCategoryBucket,
} from "../api/wmadapterClient";
import { TosClassTag } from "./StatusBadge";
import { HelpTip } from "./ui/HelpTip";

interface RoutingCombosPageProps {
  combos: RoutingCombo[];
  categories: TaskCategoryBucket[];
  providers: AdminProvider[];
  onSaveCombos: (combos: RoutingCombo[]) => Promise<void>;
  onUpdateCategory: (
    category: TaskCategory,
    payload: { policy?: DistributionPolicy; modelKeys?: string[]; preferGroundedSearch?: boolean },
  ) => Promise<void>;
  onUpdateAntiBot: (providerId: string, antiBot: AntiBotPolicy) => Promise<void>;
}

const POLICIES: Array<{ value: DistributionPolicy; label: string }> = [
  { value: "sticky-spillover", label: "Sticky, spill on error" },
  { value: "least-loaded", label: "Least loaded" },
  { value: "round-robin", label: "Round-robin" },
  { value: "api-first-then-web", label: "API first, web fallback" },
];

const DEFAULT_MODEL_KEY = "wmadapter:default-model";

/**
 * Routing is intentionally two levels deep:
 *   - everyday view: one endpoint, one default model, one policy per task;
 *   - advanced view (collapsed): combo steps, browser pacing, new aliases.
 */
export const RoutingCombosPage: React.FC<RoutingCombosPageProps> = ({
  combos,
  categories,
  providers,
  onSaveCombos,
  onUpdateCategory,
  onUpdateAntiBot,
}) => {
  const [defaultModel, setDefaultModel] = useState(
    () => localStorage.getItem(DEFAULT_MODEL_KEY) || "auto/smart",
  );
  const [copied, setCopied] = useState(false);
  const [busyCategory, setBusyCategory] = useState<TaskCategory | null>(null);
  const [expandedCategory, setExpandedCategory] = useState<TaskCategory | null>(null);
  const [draftCombos, setDraftCombos] = useState<RoutingCombo[]>(combos);
  const [dirtyCombos, setDirtyCombos] = useState(false);
  const [expandedCombo, setExpandedCombo] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [newAlias, setNewAlias] = useState("");
  const [pacingDrafts, setPacingDrafts] = useState<Record<string, AntiBotPolicy>>({});

  useEffect(() => {
    if (!dirtyCombos) setDraftCombos(combos);
  }, [combos, dirtyCombos]);

  const modelChoices = useMemo(
    () => [
      { value: "auto/smart", label: "auto/smart — pick by task automatically" },
      ...combos.map((combo) => ({ value: combo.alias, label: `${combo.alias} — combo` })),
      ...providers.flatMap((provider) =>
        provider.models.map((model) => ({ value: model, label: `${model} — ${provider.name}` })),
      ),
    ],
    [combos, providers],
  );

  const allModelKeys = useMemo(
    () =>
      providers.flatMap((provider) =>
        provider.models.map((model) => ({
          key: `${provider.id}::${model}`,
          providerId: provider.id,
          providerName: provider.name,
          model,
          tosClass: provider.tosClass,
        })),
      ),
    [providers],
  );

  const apiBase = `${window.location.origin}/v1`;
  const curlExample = `curl ${apiBase}/chat/completions \\
  -H 'Content-Type: application/json' \\
  -d '{"model":"${defaultModel}","messages":[{"role":"user","content":"Hello"}]}'`;

  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard access can be blocked; the text stays selectable.
    }
  };

  const chooseDefaultModel = (value: string) => {
    setDefaultModel(value);
    localStorage.setItem(DEFAULT_MODEL_KEY, value);
  };

  const updateCategory = async (category: TaskCategory, payload: Parameters<typeof onUpdateCategory>[1]) => {
    setBusyCategory(category);
    try {
      await onUpdateCategory(category, payload);
    } finally {
      setBusyCategory(null);
    }
  };

  const toggleCategoryModel = (category: TaskCategory, key: string, included: boolean) => {
    const bucket = categories.find((item) => item.category === category);
    if (!bucket) return;
    const modelKeys = included ? [...bucket.modelKeys, key] : bucket.modelKeys.filter((item) => item !== key);
    void updateCategory(category, { modelKeys });
  };

  const patchCombo = (id: string, patch: (combo: RoutingCombo) => RoutingCombo) => {
    setDraftCombos((current) => current.map((combo) => (combo.id === id ? patch(combo) : combo)));
    setDirtyCombos(true);
  };

  const moveStep = (combo: RoutingCombo, index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= combo.steps.length) return;
    const steps = [...combo.steps];
    const [moved] = steps.splice(index, 1);
    steps.splice(target, 0, moved);
    patchCombo(combo.id, (current) => ({ ...current, steps }));
  };

  const removeStep = (combo: RoutingCombo, index: number) =>
    patchCombo(combo.id, (current) => ({
      ...current,
      steps: current.steps.filter((_, i) => i !== index),
    }));

  const addStep = (combo: RoutingCombo, providerId: string, modelId: string) => {
    const provider = providers.find((item) => item.id === providerId);
    if (!provider) return;
    const step: ComboStep = {
      id: `step-${Date.now()}`,
      providerId,
      providerName: provider.name,
      modelId: modelId || provider.models[0] || "",
      tosClass: provider.tosClass,
    };
    patchCombo(combo.id, (current) => ({ ...current, steps: [...current.steps, step] }));
  };

  const createCombo = () => {
    const alias = newAlias.trim();
    if (!alias) return;
    const first = providers[0];
    const created: RoutingCombo = {
      id: `combo-${Date.now()}`,
      alias,
      description: "Custom routing alias",
      strategy: "priority_fallback",
      allowExperimentalWeb: true,
      enabled: true,
      requestsToday: 0,
      avgLatencyMs: 0,
      steps: first
        ? [
            {
              id: `step-${Date.now()}`,
              providerId: first.id,
              providerName: first.name,
              modelId: first.models[0] || "",
              tosClass: first.tosClass,
            },
          ]
        : [],
    };
    setDraftCombos((current) => [...current, created]);
    setExpandedCombo(created.id);
    setNewAlias("");
    setDirtyCombos(true);
  };

  const saveCombos = async () => {
    setSaving(true);
    try {
      await onSaveCombos(draftCombos);
      setDirtyCombos(false);
    } finally {
      setSaving(false);
    }
  };

  const browserProviders = providers.filter(
    (provider) => provider.kind === "browser_session" && provider.antiBot,
  );
  const pacingFor = (provider: AdminProvider): AntiBotPolicy =>
    pacingDrafts[provider.id] ?? (provider.antiBot as AntiBotPolicy);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold tracking-tight text-slate-100">Routing</h1>
            <HelpTip title="How routing works">
              Clients call one endpoint. A request is classified by task (coding, reasoning, …) and served by
              the first healthy model in that task's list. Combo aliases let a client pick a specialist chain
              directly.
            </HelpTip>
          </div>
          <p className="mt-1 text-sm text-slate-400">
            One endpoint, one default model, and a simple policy per task.
          </p>
        </div>
        {dirtyCombos && (
          <button
            type="button"
            onClick={() => void saveCombos()}
            disabled={saving}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
          >
            <Save className="h-3.5 w-3.5" /> {saving ? "Saving…" : "Save combo changes"}
          </button>
        )}
      </div>

      {/* Endpoint */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] p-4">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-slate-100">Your endpoint</h2>
          <HelpTip title="Endpoint and default model">
            Point any OpenAI-compatible client at this URL. The default model is what you copy into client
            configs; per-request clients can still send any alias or model id.
          </HelpTip>
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="min-w-[260px] flex-1 text-xs text-slate-400">
            Base URL
            <code className="mt-1 block rounded border border-slate-700 bg-[#0B101B] px-3 py-2 font-mono text-xs text-cyan-200">
              {apiBase}
            </code>
          </label>
          <label className="min-w-[260px] flex-1 text-xs text-slate-400">
            Default model
            <select
              value={defaultModel}
              onChange={(event) => chooseDefaultModel(event.target.value)}
              className="mt-1 w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
            >
              {modelChoices.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            onClick={() => void copy(curlExample)}
            className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200 hover:bg-slate-800"
          >
            {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
            {copied ? "Copied" : "Copy curl"}
          </button>
        </div>
      </section>

      {/* Task routing */}
      <section className="rounded-lg border border-slate-800 bg-[#111827]">
        <div className="flex items-center gap-2 border-b border-slate-800 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-100">Task routing</h2>
          <HelpTip title="Task categories">
            <p>Requests are classified into one of these buckets and served in list order.</p>
            <p>
              <strong>Human-like pacing</strong> (below) spaces browser turns so a provider sees a person, not
              an agent loop.
            </p>
          </HelpTip>
        </div>
        <div className="divide-y divide-slate-800/70">
          {categories.map((bucket) => {
            const keys = bucket.modelKeys
              .map((key) => {
                const [providerId, model] = key.split("::");
                return { key, providerId, model, provider: providers.find((p) => p.id === providerId) };
              })
              .filter((entry) => entry.provider);
            const expanded = expandedCategory === bucket.category;
            return (
              <div key={bucket.category} className="px-4 py-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm text-slate-100">{bucket.label}</span>
                      <span className="font-mono text-[11px] text-slate-500">{bucket.category}</span>
                      {bucket.available === false && (
                        <span className="rounded border border-amber-700 px-1.5 text-[11px] text-amber-300">
                          Unavailable: no live image generation
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-slate-400">{bucket.description}</p>
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      {keys.slice(0, 3).map((entry) => (
                        <span
                          key={entry.key}
                          className="rounded border border-slate-700 bg-[#0B101B] px-2 py-0.5 font-mono text-[11px] text-slate-300"
                        >
                          {entry.model}
                        </span>
                      ))}
                      {keys.length > 3 && (
                        <span className="text-[11px] text-slate-500">+{keys.length - 3} more</span>
                      )}
                      {keys.length === 0 && <span className="text-[11px] text-rose-300">no models</span>}
                    </div>
                  </div>
                  <select
                    value={bucket.policy}
                    disabled={busyCategory === bucket.category}
                    onChange={(event) =>
                      void updateCategory(bucket.category, {
                        policy: event.target.value as DistributionPolicy,
                      })
                    }
                    className="rounded border border-slate-700 bg-[#0B101B] px-2 py-1.5 text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
                  >
                    {POLICIES.map((policy) => (
                      <option key={policy.value} value={policy.value}>
                        {policy.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => setExpandedCategory(expanded ? null : bucket.category)}
                    className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                  >
                    {expanded ? "Done" : "Models"}
                  </button>
                </div>
                {expanded && (
                  <div className="mt-3 grid grid-cols-1 gap-1.5 rounded border border-slate-800 bg-[#0B101B] p-3 sm:grid-cols-2">
                    {allModelKeys.map((option) => (
                      <label key={option.key} className="flex items-center gap-2 text-xs text-slate-300">
                        <input
                          type="checkbox"
                          checked={bucket.modelKeys.includes(option.key)}
                          disabled={busyCategory === bucket.category}
                          onChange={(event) =>
                            toggleCategoryModel(bucket.category, option.key, event.target.checked)
                          }
                          className="h-3.5 w-3.5 accent-blue-500"
                        />
                        <span className="font-mono">{option.model}</span>
                        <span className="text-slate-500">{option.providerName}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Combos, collapsed by default */}
      <details className="rounded-lg border border-slate-800 bg-[#111827]">
        <summary className="flex cursor-pointer items-center gap-2 px-4 py-3 text-sm font-semibold text-slate-100">
          Combos (specialist chains)
          <HelpTip title="What is a combo?">
            A combo is a named chain of provider/model steps with a strategy. Clients can pass the alias as
            their model. Keep chains short: two to three steps cover most failures.
          </HelpTip>
          <span className="ml-auto text-xs font-normal text-slate-400">{draftCombos.length} aliases</span>
        </summary>
        <div className="space-y-3 border-t border-slate-800 p-4">
          {draftCombos.map((combo) => {
            const expanded = expandedCombo === combo.id;
            return (
              <div key={combo.id} className="rounded border border-slate-800 bg-[#0B101B] p-3">
                <div className="flex flex-wrap items-center gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-sm text-cyan-200">{combo.alias}</span>
                      <span className="text-[11px] text-slate-500">{combo.strategy.replace(/_/g, " ")}</span>
                      {combo.requestsToday > 0 && (
                        <span className="text-[11px] text-slate-500">
                          {combo.requestsToday} req · {combo.avgLatencyMs}ms
                        </span>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {combo.steps.map((step, index) => (
                        <span
                          key={step.id}
                          className="rounded border border-slate-700 px-1.5 py-0.5 font-mono text-[11px] text-slate-300"
                        >
                          {index + 1}. {step.modelId}
                        </span>
                      ))}
                      {combo.steps.length === 0 && <span className="text-[11px] text-rose-300">empty</span>}
                    </div>
                  </div>
                  <label className="flex items-center gap-1.5 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={combo.enabled}
                      onChange={(event) =>
                        patchCombo(combo.id, (current) => ({ ...current, enabled: event.target.checked }))
                      }
                      className="h-3.5 w-3.5 accent-blue-500"
                    />
                    Enabled
                  </label>
                  <button
                    type="button"
                    onClick={() => setExpandedCombo(expanded ? null : combo.id)}
                    className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                  >
                    {expanded ? "Done" : "Edit steps"}
                  </button>
                </div>

                {expanded && (
                  <div className="mt-3 space-y-2">
                    {combo.steps.map((step, index) => (
                      <div key={step.id} className="flex flex-wrap items-center gap-2">
                        <span className="w-5 text-center font-mono text-xs text-slate-500">{index + 1}</span>
                        <select
                          value={step.providerId}
                          onChange={(event) => {
                            const provider = providers.find((item) => item.id === event.target.value);
                            if (!provider) return;
                            patchCombo(combo.id, (current) => ({
                              ...current,
                              steps: current.steps.map((item) =>
                                item.id === step.id
                                  ? {
                                      ...item,
                                      providerId: provider.id,
                                      providerName: provider.name,
                                      modelId: provider.models[0] || "",
                                      tosClass: provider.tosClass,
                                    }
                                  : item,
                              ),
                            }));
                          }}
                          className="rounded border border-slate-700 bg-[#111827] px-2 py-1 text-xs text-slate-200"
                        >
                          {providers.map((provider) => (
                            <option key={provider.id} value={provider.id}>
                              {provider.name}
                            </option>
                          ))}
                        </select>
                        <select
                          value={step.modelId}
                          onChange={(event) =>
                            patchCombo(combo.id, (current) => ({
                              ...current,
                              steps: current.steps.map((item) =>
                                item.id === step.id ? { ...item, modelId: event.target.value } : item,
                              ),
                            }))
                          }
                          className="rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-slate-200"
                        >
                          {(providers.find((provider) => provider.id === step.providerId)?.models ?? []).map(
                            (model) => (
                              <option key={model} value={model}>
                                {model}
                              </option>
                            ),
                          )}
                        </select>
                        <TosClassTag tosClass={step.tosClass} />
                        <button
                          type="button"
                          onClick={() => moveStep(combo, index, -1)}
                          className="rounded border border-slate-700 p-1 text-slate-400 hover:bg-slate-800"
                          aria-label="Move step up"
                        >
                          <ArrowUp className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveStep(combo, index, 1)}
                          className="rounded border border-slate-700 p-1 text-slate-400 hover:bg-slate-800"
                          aria-label="Move step down"
                        >
                          <ArrowDown className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => removeStep(combo, index)}
                          className="rounded border border-slate-700 p-1 text-rose-300 hover:bg-rose-500/10"
                          aria-label="Remove step"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    ))}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <select
                        defaultValue=""
                        onChange={(event) => {
                          const [providerId, modelId] = event.target.value.split("::");
                          if (providerId) addStep(combo, providerId, modelId);
                          event.target.value = "";
                        }}
                        className="rounded border border-slate-700 bg-[#111827] px-2 py-1 text-xs text-slate-300"
                      >
                        <option value="">Add step…</option>
                        {providers.flatMap((provider) =>
                          provider.models.map((model) => (
                            <option key={`${provider.id}::${model}`} value={`${provider.id}::${model}`}>
                              {provider.name} · {model}
                            </option>
                          )),
                        )}
                      </select>
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
            <input
              value={newAlias}
              onChange={(event) => setNewAlias(event.target.value)}
              placeholder="new-alias (e.g. auto/fast-free)"
              className="rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100"
            />
            <button
              type="button"
              onClick={createCombo}
              disabled={!newAlias.trim()}
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" /> Add combo
            </button>
            <button
              type="button"
              onClick={() => void saveCombos()}
              disabled={!dirtyCombos || saving}
              className="inline-flex items-center gap-1 rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
            >
              <Save className="h-3.5 w-3.5" /> Save
            </button>
          </div>
        </div>
      </details>

      {/* Human pacing */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] p-4">
        <div className="flex items-center gap-2">
          <h2 className="text-sm font-semibold text-slate-100">Human-like pacing</h2>
          <HelpTip title="Why pacing matters">
            Browser providers expect a human. A random pause between turns, a cap on consecutive turns and a
            cooldown make traffic look natural and protect the account from rate-limit or challenge spikes.
          </HelpTip>
        </div>
        <div className="mt-3 space-y-3">
          {browserProviders.map((provider) => {
            const pacing = pacingFor(provider);
            return (
              <div
                key={provider.id}
                className="flex flex-wrap items-end gap-3 rounded border border-slate-800 bg-[#0B101B] p-3"
              >
                <div className="min-w-[160px] flex-1">
                  <div className="text-xs text-slate-200">{provider.name}</div>
                  <div className="font-mono text-[11px] text-slate-500">{provider.id}</div>
                </div>
                <Field
                  label="Pause min (ms)"
                  value={pacing.minJitterMs}
                  onChange={(value) =>
                    setPacingDrafts((drafts) => ({
                      ...drafts,
                      [provider.id]: { ...pacing, minJitterMs: value },
                    }))
                  }
                />
                <Field
                  label="Pause max (ms)"
                  value={pacing.maxJitterMs}
                  onChange={(value) =>
                    setPacingDrafts((drafts) => ({
                      ...drafts,
                      [provider.id]: { ...pacing, maxJitterMs: value },
                    }))
                  }
                />
                <Field
                  label="Max turns"
                  value={pacing.maxConsecutiveTurns}
                  onChange={(value) =>
                    setPacingDrafts((drafts) => ({
                      ...drafts,
                      [provider.id]: { ...pacing, maxConsecutiveTurns: value },
                    }))
                  }
                />
                <Field
                  label="Cooldown (s)"
                  value={pacing.turnCooldownSeconds}
                  onChange={(value) =>
                    setPacingDrafts((drafts) => ({
                      ...drafts,
                      [provider.id]: { ...pacing, turnCooldownSeconds: value },
                    }))
                  }
                />
                <Field
                  label="Max per 60s (0 = off)"
                  value={pacing.maxRequestsPerMinute ?? 0}
                  onChange={(value) =>
                    setPacingDrafts((drafts) => ({
                      ...drafts,
                      [provider.id]: { ...pacing, maxRequestsPerMinute: value },
                    }))
                  }
                />
                <button
                  type="button"
                  onClick={() => void onUpdateAntiBot(provider.id, pacing)}
                  className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-800"
                >
                  Save
                </button>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
};

const Field: React.FC<{ label: string; value: number; onChange: (value: number) => void }> = ({
  label,
  value,
  onChange,
}) => (
  <label className="text-[11px] text-slate-400">
    {label}
    <input
      type="number"
      min={0}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
      className="mt-1 w-24 rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-slate-100"
    />
  </label>
);
