import React, { useEffect, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  GripVertical,
  Layers,
  Plus,
  Save,
  Shield,
  Sliders,
  Trash2,
  X,
} from "lucide-react";
import type {
  AdminProvider,
  AntiBotPolicy,
  ChallengeRoutingPolicy,
  ComboStep,
  ComboStrategy,
  DistributionPolicy,
  RoutingCombo,
  TaskCategory,
  TaskCategoryBucket,
} from "../api/wmadapterClient";
import { ProviderStateBadge, TosClassTag } from "./StatusBadge";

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

const POLICY_OPTIONS: Array<{ value: DistributionPolicy; label: string }> = [
  { value: "least-loaded", label: "Least Loaded (1h count + latency)" },
  { value: "sticky-spillover", label: "Sticky + Spillover (conversation pin)" },
  { value: "round-robin", label: "Round-Robin (even rotation)" },
  { value: "api-first-then-web", label: "API First, Then Web Fallback" },
];

const STRATEGY_INFO: Record<ComboStrategy, { label: string; desc: string }> = {
  priority_fallback: {
    label: "Priority Fallback",
    desc: "Always try Step #1 unless its breaker is OPEN, queue is frozen, or keys hit 429.",
  },
  round_robin: {
    label: "Round-Robin",
    desc: "Distribute turns sequentially across steps in the chain.",
  },
  quota_aware: {
    label: "Quota-Aware",
    desc: "Prioritize tos: safe API pools before falling back to browser sessions.",
  },
  sticky_session: {
    label: "Sticky Session",
    desc: "Keep multi-turn agent conversation_id pinned to the same browser tab/session.",
  },
};

export const RoutingCombosPage: React.FC<RoutingCombosPageProps> = ({
  combos,
  categories,
  providers,
  onSaveCombos,
  onUpdateCategory,
  onUpdateAntiBot,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<"categories" | "combos">("categories");
  const [busyCategory, setBusyCategory] = useState<TaskCategory | null>(null);
  const [categoryAddSelection, setCategoryAddSelection] = useState<Record<string, string>>({});

  const [draftCombos, setDraftCombos] = useState<RoutingCombo[]>(combos);
  const [selectedComboId, setSelectedComboId] = useState<string>(combos[0]?.id ?? "");
  const [dirtyCombos, setDirtyCombos] = useState(false);
  const [savingCombos, setSavingCombos] = useState(false);

  const [addProviderId, setAddProviderId] = useState<string>(providers[0]?.id ?? "gemini_api");
  const [addModelId, setAddModelId] = useState<string>(providers[0]?.models[0] ?? "gemini-4-hydrogen");

  const [showNewCombo, setShowNewCombo] = useState(false);
  const [newAlias, setNewAlias] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [dragStepIdx, setDragStepIdx] = useState<number | null>(null);

  const [antiBotDrafts, setAntiBotDrafts] = useState<Record<string, AntiBotPolicy>>({});
  const [savingAntiBotId, setSavingAntiBotId] = useState<string | null>(null);

  useEffect(() => {
    if (!dirtyCombos) {
      setDraftCombos(combos);
      if (!combos.some((c) => c.id === selectedComboId) && combos[0]) {
        setSelectedComboId(combos[0].id);
      }
    }
  }, [combos, dirtyCombos, selectedComboId]);

  useEffect(() => {
    setAntiBotDrafts((prev) => {
      const next = { ...prev };
      for (const p of providers) {
        if (p.kind === "browser_session" && p.antiBot && !next[p.id]) {
          next[p.id] = JSON.parse(JSON.stringify(p.antiBot)) as AntiBotPolicy;
        }
      }
      return next;
    });
  }, [providers]);

  const activeCombo = draftCombos.find((c) => c.id === selectedComboId) ?? draftCombos[0] ?? null;

  const updateActiveCombo = (updater: (combo: RoutingCombo) => RoutingCombo) => {
    if (!activeCombo) return;
    setDraftCombos((prev) => prev.map((c) => (c.id === activeCombo.id ? updater(c) : c)));
    setDirtyCombos(true);
  };

  const moveStep = (fromIdx: number, toIdx: number) => {
    if (!activeCombo || toIdx < 0 || toIdx >= activeCombo.steps.length || fromIdx === toIdx) return;
    updateActiveCombo((c) => {
      const steps = [...c.steps];
      const [moved] = steps.splice(fromIdx, 1);
      steps.splice(toIdx, 0, moved);
      return { ...c, steps };
    });
  };

  const handleAddStep = () => {
    const prov = providers.find((p) => p.id === addProviderId);
    if (!prov || !activeCombo) return;
    const step: ComboStep = {
      id: `step-${Date.now()}-${Math.floor(Math.random() * 100)}`,
      providerId: prov.id,
      providerName: prov.name,
      modelId: addModelId || prov.models[0],
      tosClass: prov.tosClass,
    };
    updateActiveCombo((c) => ({ ...c, steps: [...c.steps, step] }));
  };

  const handleCreateCombo = (e: React.FormEvent) => {
    e.preventDefault();
    const alias = newAlias.trim();
    if (!alias) return;
    const created: RoutingCombo = {
      id: `combo-${Date.now()}`,
      alias,
      description: newDesc.trim() || "Custom virtual model routing alias",
      strategy: "priority_fallback",
      allowExperimentalWeb: false,
      enabled: true,
      requestsToday: 0,
      avgLatencyMs: 0,
      steps: providers[0]
        ? [
            {
              id: `step-${Date.now()}`,
              providerId: providers[0].id,
              providerName: providers[0].name,
              modelId: providers[0].models[0],
              tosClass: providers[0].tosClass,
            },
          ]
        : [],
    };
    setDraftCombos((prev) => [...prev, created]);
    setSelectedComboId(created.id);
    setDirtyCombos(true);
    setNewAlias("");
    setNewDesc("");
    setShowNewCombo(false);
  };

  const handleSaveCombos = async () => {
    setSavingCombos(true);
    try {
      await onSaveCombos(draftCombos);
      setDirtyCombos(false);
    } finally {
      setSavingCombos(false);
    }
  };

  const browserProviders = providers.filter((p) => p.kind === "browser_session" && p.antiBot);

  const handleAntiBotChange = (pid: string, patch: Partial<AntiBotPolicy>) => {
    setAntiBotDrafts((prev) => {
      const current = prev[pid];
      if (!current) return prev;
      return { ...prev, [pid]: { ...current, ...patch } };
    });
  };

  const handleSaveAntiBot = async (pid: string) => {
    const policy = antiBotDrafts[pid];
    if (!policy) return;
    setSavingAntiBotId(pid);
    try {
      await onUpdateAntiBot(pid, policy);
    } finally {
      setSavingAntiBotId(null);
    }
  };

  const allDiscoveredModels = providers.flatMap((p) =>
    (p.discoveredModels ?? []).map((m) => ({
      key: `${p.id}::${m.id}`,
      provider: p,
      model: m,
    })),
  );

  const handleCategoryPolicyChange = async (category: TaskCategory, policy: DistributionPolicy) => {
    setBusyCategory(category);
    try {
      await onUpdateCategory(category, { policy });
    } finally {
      setBusyCategory(null);
    }
  };

  const handleRemoveModelFromCategory = async (bucket: TaskCategoryBucket, keyToRemove: string) => {
    setBusyCategory(bucket.category);
    try {
      await onUpdateCategory(bucket.category, {
        modelKeys: bucket.modelKeys.filter((k) => k !== keyToRemove),
      });
    } finally {
      setBusyCategory(null);
    }
  };

  const handleAddModelToCategory = async (bucket: TaskCategoryBucket, keyToAdd: string) => {
    if (!keyToAdd || bucket.modelKeys.includes(keyToAdd)) return;
    setBusyCategory(bucket.category);
    try {
      await onUpdateCategory(bucket.category, {
        modelKeys: [...bucket.modelKeys, keyToAdd],
      });
    } finally {
      setBusyCategory(null);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-slate-100">
            Routing &amp; Task Categories
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Auto-route requests with <code className="font-mono text-cyan-300">auto/smart</code> across task buckets, build virtual combos, and tune anti-bot caps.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex rounded-md border border-slate-800 bg-[#111827] p-1">
            <button
              type="button"
              onClick={() => setActiveSubTab("categories")}
              className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                activeSubTab === "categories"
                  ? "bg-blue-600 text-white"
                  : "text-slate-300 hover:text-slate-100"
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              Task Category Routing
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab("combos")}
              className={`rounded px-3 py-1.5 text-xs font-medium whitespace-nowrap cursor-pointer ${
                activeSubTab === "combos"
                  ? "bg-blue-600 text-white"
                  : "text-slate-300 hover:text-slate-100"
              }`}
            >
              Custom Combos &amp; Anti-Bot
            </button>
          </div>

          {activeSubTab === "combos" && (
            <>
              <button
                type="button"
                onClick={() => setShowNewCombo((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 whitespace-nowrap cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5 text-blue-400" />
                New Combo Alias
              </button>
              <button
                type="button"
                disabled={!dirtyCombos || savingCombos}
                onClick={() => void handleSaveCombos()}
                className={`inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap cursor-pointer ${
                  dirtyCombos
                    ? "bg-blue-600 text-white hover:bg-blue-500"
                    : "border border-slate-800 bg-slate-900 text-slate-500 cursor-not-allowed"
                }`}
              >
                <Save className="h-3.5 w-3.5" />
                {savingCombos ? "Saving..." : dirtyCombos ? "Save Combos" : "Combos Synced"}
              </button>
            </>
          )}
        </div>
      </div>

      {activeSubTab === "categories" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {categories.map((bucket) => {
            const availableToAdd = allDiscoveredModels.filter(
              (item) => !bucket.modelKeys.includes(item.key),
            );
            const selectedAdd =
              categoryAddSelection[bucket.category] &&
              availableToAdd.some((a) => a.key === categoryAddSelection[bucket.category])
                ? categoryAddSelection[bucket.category]
                : availableToAdd[0]?.key ?? "";
            const isBusy = busyCategory === bucket.category;

            return (
              <div
                key={bucket.category}
                className="rounded-lg border border-slate-800 bg-[#111827] p-5 flex flex-col justify-between space-y-4"
              >
                <div className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-3">
                    <div>
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold text-slate-100">{bucket.label}</h3>
                        <code className="font-mono text-[11px] text-cyan-300">
                          auto/{bucket.category}
                        </code>
                      </div>
                      <p className="mt-1 text-xs text-slate-400">{bucket.description}</p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                      Distribution Policy
                    </label>
                    <select
                      disabled={isBusy}
                      value={bucket.policy}
                      onChange={(e) =>
                        void handleCategoryPolicyChange(
                          bucket.category,
                          e.target.value as DistributionPolicy,
                        )
                      }
                      className="rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    >
                      {POLICY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {bucket.category === "research" && (
                    <label className="flex items-center justify-between gap-3 rounded border border-slate-800 bg-[#0B101B] px-3 py-2 cursor-pointer">
                      <div>
                        <div className="text-xs font-medium text-slate-200">
                          Prefer Grounded Search (<code className="font-mono text-cyan-300">ai_studio_web</code>)
                        </div>
                        <div className="text-[11px] text-slate-400">
                          Route <code className="font-mono">auto/research</code> to Google Search-grounded AI Studio Web first when healthy
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        disabled={isBusy}
                        checked={Boolean(bucket.preferGroundedSearch)}
                        onChange={(e) => {
                          setBusyCategory(bucket.category);
                          void onUpdateCategory("research", {
                            preferGroundedSearch: e.target.checked,
                          }).finally(() => setBusyCategory(null));
                        }}
                        className="h-4 w-4 accent-blue-600"
                      />
                    </label>
                  )}

                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
                      Assigned Models ({bucket.modelKeys.length})
                    </div>
                    {bucket.modelKeys.length === 0 ? (
                      <div className="rounded border border-dashed border-slate-800 bg-[#0B101B] px-3 py-2.5 text-xs text-slate-500">
                        No models assigned to this category yet.
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {bucket.modelKeys.map((key) => {
                          const sep = key.indexOf("::");
                          const pid = sep > 0 ? key.slice(0, sep) : "";
                          const mid = sep > 0 ? key.slice(sep + 2) : key;
                          const prov = providers.find((p) => p.id === pid);
                          const mod = prov?.discoveredModels?.find((m) => m.id === mid);
                          const isHealthy =
                            prov?.state === "HEALTHY" && (mod ? mod.isEnabled : true);

                          return (
                            <div
                              key={key}
                              className="flex items-center justify-between gap-2 rounded border border-slate-800 bg-[#0B101B] px-3 py-2 text-xs"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span
                                    className={`h-1.5 w-1.5 rounded-full shrink-0 ${
                                      isHealthy ? "bg-emerald-400" : "bg-amber-400"
                                    }`}
                                  />
                                  <code className="font-mono text-[11px] font-medium text-slate-100">
                                    {mid}
                                  </code>
                                  <span className="font-mono text-[11px] text-slate-400">
                                    {prov?.name ?? pid}
                                  </span>
                                </div>
                              </div>

                              <div className="flex items-center gap-3 shrink-0">
                                <span className="font-mono text-[10px] text-slate-400 tabular-nums">
                                  {mod?.stats.requestsLastHour ?? 0} 1h ·{" "}
                                  {mod && !mod.isEnabled
                                    ? "MODEL OFF"
                                    : prov?.state ?? "UNKNOWN"}
                                </span>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleRemoveModelFromCategory(bucket, key)}
                                  title="Remove from category"
                                  className="rounded border border-slate-800 bg-slate-900 p-1 text-slate-400 hover:text-rose-300 cursor-pointer"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                {availableToAdd.length > 0 && (
                  <div className="flex items-center gap-2 border-t border-slate-800/80 pt-3">
                    <select
                      value={selectedAdd}
                      onChange={(e) =>
                        setCategoryAddSelection((prev) => ({
                          ...prev,
                          [bucket.category]: e.target.value,
                        }))
                      }
                      className="flex-1 min-w-0 rounded border border-slate-700 bg-[#0B101B] px-2.5 py-1.5 font-mono text-[11px] text-slate-200"
                    >
                      {availableToAdd.map((item) => (
                        <option key={item.key} value={item.key}>
                          {item.provider.name} · {item.model.id}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={isBusy || !selectedAdd}
                      onClick={() => void handleAddModelToCategory(bucket, selectedAdd)}
                      className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Plus className="h-3.5 w-3.5 text-blue-400" />
                      Add
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {activeSubTab === "combos" && (
        <>

      {showNewCombo && (
        <form
          onSubmit={handleCreateCombo}
          className="rounded-lg border border-blue-500/35 bg-[#111827] p-4 flex flex-wrap items-end gap-3"
        >
          <div className="flex-1 min-w-[200px]">
            <label className="block text-xs text-slate-400 mb-1">Alias</label>
            <input
              type="text"
              required
              value={newAlias}
              onChange={(e) => setNewAlias(e.target.value)}
              placeholder="e.g. coding/fast"
              className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
            />
          </div>
          <div className="flex-[2] min-w-[240px]">
            <label className="block text-xs text-slate-400 mb-1">Description</label>
            <input
              type="text"
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder="Auto-fallback chain for IDE requests"
              className="w-full rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
            />
          </div>
          <button
            type="submit"
            className="rounded bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 cursor-pointer"
          >
            Create
          </button>
        </form>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="lg:col-span-4 space-y-2.5">
          <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Virtual Combos ({draftCombos.length})
          </div>
          {draftCombos.map((c) => (
            <div
              key={c.id}
              onClick={() => setSelectedComboId(c.id)}
              className={`rounded-lg border p-3.5 transition-colors cursor-pointer ${
                activeCombo?.id === c.id
                  ? "border-blue-500/60 bg-blue-950/25"
                  : "border-slate-800 bg-[#111827] hover:border-slate-700"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <code className="font-mono text-sm font-semibold text-slate-100">{c.alias}</code>
                <span className="font-mono text-[11px] text-slate-400">
                  {c.allowExperimentalWeb ? "Web+API" : "Safe API Only"}
                </span>
              </div>
              <p className="mt-1 text-xs text-slate-400 line-clamp-2">{c.description}</p>
            </div>
          ))}
        </div>

        <div className="lg:col-span-8">
          {activeCombo && (
            <div className="rounded-lg border border-slate-800 bg-[#111827] p-5 space-y-5">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800 pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <code className="font-mono text-base font-semibold text-slate-100">
                      {activeCombo.alias}
                    </code>
                    <button
                      type="button"
                      onClick={() =>
                        updateActiveCombo((c) => ({
                          ...c,
                          allowExperimentalWeb: !c.allowExperimentalWeb,
                        }))
                      }
                      className={`rounded border px-2.5 py-0.5 text-[11px] font-medium cursor-pointer ${
                        activeCombo.allowExperimentalWeb
                          ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                          : "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                      }`}
                    >
                      {activeCombo.allowExperimentalWeb
                        ? "Allow tos: experimental/web"
                        : "Exclude tos: experimental/web (Safe Only)"}
                    </button>
                    <select
                      value={activeCombo.challengePolicy ?? "spillover_first"}
                      onChange={(e) =>
                        updateActiveCombo((c) => ({
                          ...c,
                          challengePolicy: e.target.value as ChallengeRoutingPolicy,
                        }))
                      }
                      title="Behavior when a browser provider hits a Captcha/Cloudflare challenge"
                      className="rounded border border-slate-700 bg-[#0B101B] px-2 py-0.5 text-[11px] text-slate-200 focus:border-blue-500 focus:outline-none"
                    >
                      <option value="spillover_first">Challenge: Spillover First</option>
                      <option value="hold_and_link">Challenge: Hold &amp; Emit Verify Link</option>
                    </select>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">{activeCombo.description}</p>
                </div>

                {draftCombos.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      const next = draftCombos.filter((c) => c.id !== activeCombo.id);
                      setDraftCombos(next);
                      setSelectedComboId(next[0]?.id ?? "");
                      setDirtyCombos(true);
                    }}
                    className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2.5 py-1 text-xs text-slate-400 hover:text-rose-300 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {(Object.keys(STRATEGY_INFO) as ComboStrategy[]).map((strat) => (
                  <button
                    key={strat}
                    type="button"
                    onClick={() => updateActiveCombo((c) => ({ ...c, strategy: strat }))}
                    className={`rounded-md border p-3 text-left cursor-pointer ${
                      activeCombo.strategy === strat
                        ? "border-blue-500/60 bg-blue-500/10"
                        : "border-slate-800 bg-[#0B101B] hover:border-slate-700"
                    }`}
                  >
                    <div className="text-xs font-semibold text-slate-100">
                      {STRATEGY_INFO[strat].label}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-400">
                      {STRATEGY_INFO[strat].desc}
                    </div>
                  </button>
                ))}
              </div>

              <div className="space-y-2">
                {activeCombo.steps.map((step, idx) => {
                  const liveProv = providers.find((p) => p.id === step.providerId);
                  return (
                    <div
                      key={step.id}
                      draggable
                      onDragStart={() => setDragStepIdx(idx)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => {
                        if (dragStepIdx !== null) moveStep(dragStepIdx, idx);
                        setDragStepIdx(null);
                      }}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-slate-800 bg-[#0B101B] px-3.5 py-2.5"
                    >
                      <div className="flex items-center gap-3">
                        <GripVertical className="h-4 w-4 text-slate-500 cursor-grab" />
                        <span className="font-mono text-xs font-semibold text-slate-300">
                          {idx + 1}.
                        </span>
                        <span className="text-xs font-semibold text-slate-100">
                          {step.providerName}
                        </span>
                        <code className="rounded bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] text-cyan-300">
                          {step.modelId}
                        </code>
                        <TosClassTag tosClass={step.tosClass} />
                      </div>
                      <div className="flex items-center gap-2">
                        {liveProv && (
                          <ProviderStateBadge
                            state={liveProv.state}
                            cooldownSeconds={liveProv.resilience.cooldownRemainingSeconds}
                          />
                        )}
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveStep(idx, idx - 1)}
                          className="rounded border border-slate-800 bg-slate-900 p-1 text-slate-300 disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === activeCombo.steps.length - 1}
                          onClick={() => moveStep(idx, idx + 1)}
                          className="rounded border border-slate-800 bg-slate-900 p-1 text-slate-300 disabled:opacity-30 cursor-pointer"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            updateActiveCombo((c) => ({
                              ...c,
                              steps: c.steps.filter((s) => s.id !== step.id),
                            }))
                          }
                          className="rounded border border-slate-800 bg-slate-900 p-1 text-slate-400 hover:text-rose-300 cursor-pointer"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}

                <div className="flex flex-wrap items-center gap-2 rounded-md border border-dashed border-slate-700/80 bg-[#0B101B]/60 p-3">
                  <select
                    value={addProviderId}
                    onChange={(e) => {
                      const pid = e.target.value;
                      setAddProviderId(pid);
                      const found = providers.find((p) => p.id === pid);
                      if (found && found.models[0]) setAddModelId(found.models[0]);
                    }}
                    className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-slate-200"
                  >
                    {providers.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={addModelId}
                    onChange={(e) => setAddModelId(e.target.value)}
                    className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 font-mono text-xs text-slate-200"
                  >
                    {(providers.find((p) => p.id === addProviderId)?.models ?? []).map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={handleAddStep}
                    className="inline-flex items-center gap-1 rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-700 cursor-pointer"
                  >
                    <Plus className="h-3.5 w-3.5 text-blue-400" />
                    Add Fallback Hop
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Anti-Bot Protection Controls */}
      <section className="space-y-3 pt-2">
        <div className="flex items-center gap-2">
          <Shield className="h-4 w-4 text-amber-400" />
          <h2 className="text-sm font-semibold text-slate-100">
            Humanized Web Queue &amp; Anti-Bot Protection
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
          {browserProviders.map((prov) => {
            const policy = antiBotDrafts[prov.id] ?? prov.antiBot!;
            return (
              <div
                key={prov.id}
                className="rounded-lg border border-slate-800 bg-[#111827] p-4 flex flex-col justify-between space-y-4"
              >
                <div className="space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
                    <div>
                      <div className="text-sm font-semibold text-slate-100">{prov.name}</div>
                      <div className="font-mono text-[11px] text-slate-400">
                        Streak: {prov.resilience.currentTurnStreak}/{policy.maxConsecutiveTurns}
                      </div>
                    </div>
                    <ProviderStateBadge state={prov.state} />
                  </div>

                  <div>
                    <div className="flex justify-between text-xs">
                      <span className="text-slate-300 flex items-center gap-1">
                        <Sliders className="h-3 w-3 text-cyan-400" />
                        Min Turn Jitter
                      </span>
                      <span className="font-mono text-cyan-300 tabular-nums">
                        {(policy.minJitterMs / 1000).toFixed(1)}s
                      </span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={10000}
                      step={500}
                      value={policy.minJitterMs}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        handleAntiBotChange(prov.id, {
                          minJitterMs: val,
                          maxJitterMs: Math.max(val, policy.maxJitterMs),
                        });
                      }}
                      className="mt-1 w-full accent-blue-500 cursor-pointer"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between text-xs">
                      <span className="text-slate-300">Max Turn Jitter</span>
                      <span className="font-mono text-cyan-300 tabular-nums">
                        {(policy.maxJitterMs / 1000).toFixed(1)}s
                      </span>
                    </div>
                    <input
                      type="range"
                      min={500}
                      max={15000}
                      step={500}
                      value={policy.maxJitterMs}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        handleAntiBotChange(prov.id, {
                          maxJitterMs: val,
                          minJitterMs: Math.min(val, policy.minJitterMs),
                        });
                      }}
                      className="mt-1 w-full accent-blue-500 cursor-pointer"
                    />
                  </div>

                  <div>
                    <div className="flex justify-between text-xs">
                      <span className="text-slate-300">Max Consecutive Turns</span>
                      <span className="font-mono text-amber-300 tabular-nums">
                        {policy.maxConsecutiveTurns} turns
                      </span>
                    </div>
                    <input
                      type="range"
                      min={2}
                      max={30}
                      step={1}
                      value={policy.maxConsecutiveTurns}
                      onChange={(e) =>
                        handleAntiBotChange(prov.id, {
                          maxConsecutiveTurns: Number(e.target.value),
                        })
                      }
                      className="mt-1 w-full accent-amber-500 cursor-pointer"
                    />
                  </div>
                </div>

                <button
                  type="button"
                  disabled={savingAntiBotId === prov.id}
                  onClick={() => void handleSaveAntiBot(prov.id)}
                  className="w-full rounded border border-slate-700 bg-slate-900 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800 cursor-pointer"
                >
                  {savingAntiBotId === prov.id ? "Saving..." : "Apply Anti-Bot Policy"}
                </button>
              </div>
            );
          })}
        </div>
      </section>
        </>
      )}
    </div>
  );
};
