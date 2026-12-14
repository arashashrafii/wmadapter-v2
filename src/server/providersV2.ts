import crypto from "node:crypto";
import {
  type ChatMessage,
  type ChatRequest,
  type ProviderResult,
  STRUCTURED_OUTPUT_INVALID,
  STRUCTURED_REPAIR_MAX_OUTPUT_CHARS,
  type StructuredOutputSpec,
  type ToolCall,
  validateStructuredOutput,
} from "../contract";
import { decryptSecret, isValidOutboundEndpoint } from "./crypto";
import { defaultOutboundClient, type OutboundClient } from "./outbound";
import { DispatchRefusedError, ProviderCapacityError } from "./resilience/dispatchWindow";
import { DomDriftError, type ResilienceManager } from "./resilience";
import { HttpError } from "../validation";
import {
  extractToolCallStatus,
  extractToolCalls,
  normalizeVisibleText,
  toOpenAIToolCall,
  type ToolSchemaEntry,
} from "./providers/webProtocol";
import type {
  StoreRepository,
  StoredCustomApiProvider,
  StoredGeminiKey,
  StoredWebProviderConfig,
} from "./store";

export type ClientId = "OpenCode" | "DSH" | "Hermes" | "Pi" | "OMP" | "TestConsole" | "API";

export function detectClientFromHeaders(headers: Record<string, string | string[] | undefined>): ClientId {
  const explicit = String(headers["x-wmadapter-client"] ?? "").toLowerCase();
  const ua = String(headers["user-agent"] ?? "").toLowerCase();
  const combined = `${explicit} ${ua}`;
  if (combined.includes("opencode")) return "OpenCode";
  if (combined.includes("dsh")) return "DSH";
  if (combined.includes("hermes")) return "Hermes";
  if (combined.includes("omp")) return "OMP";
  if (/\bpi\b/.test(combined)) return "Pi";
  return "API";
}

function messageChars(m: ChatMessage): number {
  if (typeof m.content === "string") return m.content.length;
  return JSON.stringify(m.content ?? "").length;
}

/**
 * Safely trims middle conversation turns when client exceeds context budget,
 * keeping system instructions and the most recent user/assistant turns intact.
 */
export function applyClientContextBudget(
  messages: ChatMessage[],
  client: ClientId,
  store: StoreRepository,
  overrides: { budgetChars?: number } = {},
): { messages: ChatMessage[]; promptChars: number; budgetChars: number | null; truncatedChars: number } {
  const budgets = store.get().settings.contextBudgets;
  const budgetMap: Partial<Record<ClientId, number>> = {
    OpenCode: budgets.opencode,
    DSH: budgets.dsh,
    Hermes: budgets.hermes,
    Pi: budgets.pi,
    OMP: budgets.omp,
  };
  const budgetChars = overrides.budgetChars ?? budgetMap[client] ?? null;
  const totalChars = messages.reduce((sum, m) => sum + messageChars(m), 0);

  if (!budgetChars || totalChars <= budgetChars || messages.length <= 2) {
    return { messages, promptChars: totalChars, budgetChars, truncatedChars: 0 };
  }

  const systemMsgs = messages.filter((m) => m.role === "system");
  const nonSystem = messages.filter((m) => m.role !== "system");
  const keptTail: ChatMessage[] = [];
  let running = systemMsgs.reduce((s, m) => s + messageChars(m), 0);

  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const m = nonSystem[i];
    const len = messageChars(m);
    if (running + len <= budgetChars || keptTail.length === 0) {
      keptTail.unshift(m);
      running += len;
    } else {
      break;
    }
  }

  const trimmed = [...systemMsgs, ...keptTail];
  const trimmedChars = Math.max(0, totalChars - running);
  return {
    messages: trimmed,
    promptChars: running,
    budgetChars,
    truncatedChars: trimmedChars,
  };
}

const NATIVE_ONLY_TOOL = /^(generate_image|generate_video|image_generation|video_generation)$/i;

/**
 * Drops tools a web console cannot call (image/video generators). Their schemas
 * only bloat the prompt and make the request look like an automation harness.
 */
export function stripNativeOnlyTools<T extends { function?: { name?: string } }>(tools: T[]): T[] {
  return tools.filter((tool) => !NATIVE_ONLY_TOOL.test(tool.function?.name ?? ""));
}

/**
 * Extracts tool calls from a web answer using the full protocol port
 * (`webProtocol.ts`): `<tool_call>`, DeepSeek tokens, DSML, Action/Action Input,
 * standalone fenced JSON.
 */
export function extractToolCallsFromText(text: string, tools?: unknown[]): ToolCall[] | null {
  const { calls } = extractToolCalls(text, tools as ToolSchemaEntry[] | undefined);
  if (!calls.length) return null;
  return calls.map((call) => toOpenAIToolCall(call));
}

export const GEMINI_FREE_MODELS = [
  "gemini-4-hydrogen",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
] as const;

export const ZAI_FREE_MODELS = ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"] as const;

export class GeminiUpstreamError extends Error {
  readonly status: number;
  readonly isRateLimit: boolean;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GeminiUpstreamError";
    this.status = status;
    this.isRateLimit = status === 429 || message.includes("RESOURCE_EXHAUSTED");
  }
}

export class GeminiApiPoolService {
  constructor(private readonly outbound: OutboundClient = defaultOutboundClient) {}

  private rrCursor = 0;

  private selectAvailableKey(store: StoreRepository, model: string, requireQuota: boolean): StoredGeminiKey | null {
    const now = Date.now();
    const usable = store.get().geminiPool.keys.filter((k) => keyServesModel(k, model, now));
    if (usable.length === 0) return null;
    // Quota is re-read from the store on every attempt, so a key that spent
    // its quota (or cooled down on a 429) earlier in this call is never
    // re-dispatched to. An automatic route must not dispatch at all when no
    // usable key has quota left; an explicit request still reaches the
    // provider, where its 429 stays authoritative.
    const withQuota = usable.filter((k) => hasQuota(k, now));
    if (withQuota.length === 0 && requireQuota) return null;
    const eligible = withQuota.length > 0 ? withQuota : usable;
    const selected = eligible[this.rrCursor % eligible.length];
    this.rrCursor += 1;
    store.update((draft) => {
      const target = draft.geminiPool.keys.find((k) => k.id === selected.id);
      if (target) reserveQuota(target, now);
    });
    return selected;
  }

  async infer(
    store: StoreRepository,
    resilience: ResilienceManager,
    chat: ChatRequest,
    structuredOutput: StructuredOutputSpec | null,
    onStreamDelta?: (delta: { content?: string; tool_calls?: unknown[] }) => void,
    options: { requireQuota?: boolean } = {},
  ): Promise<ProviderResult> {
    const keysCount = store.get().geminiPool.keys.length;
    if (keysCount === 0) {
      throw new Error("No Gemini API keys configured in Google AI Studio Free API Pool");
    }

    let lastError: Error | null = null;
    for (let attempt = 0; attempt < keysCount; attempt++) {
      const selected = this.selectAvailableKey(store, chat.model, options.requireQuota ?? false);
      if (!selected) break;

      const apiKey = decryptSecret(selected.encryptedKey);
      if (!apiKey) continue;

      const payload: Record<string, unknown> = {
        model: chat.model,
        messages: chat.messages,
        stream: Boolean(onStreamDelta),
      };
      if (chat.tools && chat.tools.length > 0) {
        payload.tools = chat.tools;
        if (chat.tool_choice !== undefined && chat.tool_choice !== null) {
          payload.tool_choice = chat.tool_choice;
        }
      }
      if (structuredOutput) {
        payload.response_format =
          structuredOutput.type === "json_object"
            ? { type: "json_object" }
            : {
                type: "json_schema",
                json_schema: {
                  name: structuredOutput.name ?? "response",
                  schema: structuredOutput.schema ?? {},
                },
              };
      }

      const started = Date.now();
      const res = await this.outbound.fetch(
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
        },
        store.get().geminiPool.proxy,
      );

      if (res.status === 429) {
        const bodyText = await res.text().catch(() => "RESOURCE_EXHAUSTED");
        store.update((draft) => {
          const target = draft.geminiPool.keys.find((k) => k.id === selected.id);
          if (target) {
            target.status = "COOLDOWN";
            target.cooldownUntilMs = Date.now() + 60_000;
            target.rpmUsed = target.rpmLimit;
            target.rpmWindowStartedAt = Date.now();
          }
        });
        store.appendLog(
          "rate_limit_429",
          "gemini_api",
          "gemini_key_429_rotated",
          `Key ${selected.projectLabel} hit 429 RESOURCE_EXHAUSTED; rotating to next project key`,
        );
        lastError = new GeminiUpstreamError(429, bodyText);
        continue;
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => res.statusText);
        throw new GeminiUpstreamError(res.status, bodyText || `HTTP ${res.status}`);
      }

      // Mark key usage
      const latency = Date.now() - started;
      store.update((draft) => {
        draft.geminiPool.requestsToday += 1;
        draft.geminiPool.avgLatencyMs = Math.round(draft.geminiPool.avgLatencyMs * 0.8 + latency * 0.2);
        const target = draft.geminiPool.keys.find((k) => k.id === selected.id);
        if (target) {
          target.status = "ACTIVE";
          target.cooldownUntilMs = 0;
          target.lastUsedAt = new Date().toISOString();
        }
      });
      resilience.recordSuccess("gemini_api");

      if (onStreamDelta && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let fullText = "";
        let finishReason = "stop";
        const collectedTools: ToolCall[] = [];

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const data = trimmed.slice(5).trim();
            if (data === "[DONE]") continue;
            try {
              const chunk = JSON.parse(data) as {
                choices?: Array<{
                  delta?: { content?: string; tool_calls?: ToolCall[] };
                  finish_reason?: string | null;
                }>;
              };
              const ch = chunk.choices?.[0];
              if (ch?.delta?.content) {
                fullText += ch.delta.content;
                onStreamDelta({ content: ch.delta.content });
              }
              if (ch?.delta?.tool_calls) {
                collectedTools.push(...ch.delta.tool_calls);
                onStreamDelta({ tool_calls: ch.delta.tool_calls });
              }
              if (ch?.finish_reason) finishReason = ch.finish_reason;
            } catch {
              // Ignore malformed SSE partial chunk
            }
          }
        }
        const normalizedFinish =
          finishReason === "tool_calls" || finishReason === "length" || finishReason === "content_filter"
            ? finishReason
            : "stop";
        return {
          content: collectedTools.length > 0 ? null : fullText,
          tool_calls: collectedTools.length > 0 ? collectedTools : undefined,
          finish_reason: normalizedFinish,
        };
      }

      const json = (await res.json()) as {
        choices?: Array<{
          message?: { content?: string | null; tool_calls?: ToolCall[] };
          finish_reason?: string;
        }>;
        usage?: Record<string, number>;
      };
      const choice = json.choices?.[0];
      const rawFinish = choice?.finish_reason;
      const finishReason =
        rawFinish === "tool_calls" || rawFinish === "length" || rawFinish === "content_filter"
          ? rawFinish
          : "stop";
      return {
        content: choice?.message?.content ?? "",
        tool_calls: choice?.message?.tool_calls,
        finish_reason: finishReason,
        usage: json.usage ?? null,
      };
    }

    resilience.recordRateLimitCooldown(
      "gemini_api",
      lastError?.message || "All Gemini pool keys exhausted / cooling down",
      chat.model,
    );
    throw lastError ?? new GeminiUpstreamError(429, "All Gemini API pool keys in cooldown");
  }
}

export class ZAiApiPoolService {
  constructor(private readonly outbound: OutboundClient = defaultOutboundClient) {}

  private rrCursor = 0;

  private selectAvailableKey(store: StoreRepository, model: string, requireQuota: boolean): StoredGeminiKey | null {
    const now = Date.now();
    const usable = store.get().zaiPool.keys.filter((k) => keyServesModel(k, model, now));
    if (usable.length === 0) return null;
    // Quota is re-read from the store on every attempt, so a key that spent
    // its quota (or cooled down on a 429) earlier in this call is never
    // re-dispatched to. An automatic route must not dispatch at all when no
    // usable key has quota left; an explicit request still reaches the
    // provider, where its 429 stays authoritative.
    const withQuota = usable.filter((k) => hasQuota(k, now));
    if (withQuota.length === 0 && requireQuota) return null;
    const eligible = withQuota.length > 0 ? withQuota : usable;
    const selected = eligible[this.rrCursor % eligible.length];
    this.rrCursor += 1;
    store.update((draft) => {
      const target = draft.zaiPool.keys.find((k) => k.id === selected.id);
      if (target) reserveQuota(target, now);
    });
    return selected;
  }

  async infer(
    store: StoreRepository,
    resilience: ResilienceManager,
    chat: ChatRequest,
    structuredOutput: StructuredOutputSpec | null,
    onStreamDelta?: (delta: { content?: string; tool_calls?: unknown[] }) => void,
    options: { requireQuota?: boolean } = {},
  ): Promise<ProviderResult> {
    const keysCount = store.get().zaiPool.keys.length;
    if (keysCount === 0) {
      throw new Error("No API keys configured in Z.ai Official Free API Pool");
    }

    const endpoint = "https://api.z.ai/api/paas/v4/chat/completions";
    if (!isValidOutboundEndpoint(endpoint)) {
      throw new Error("Invalid Z.ai API endpoint");
    }

    let lastError: Error | null = null;
    for (let attempt = 0; attempt < keysCount; attempt++) {
      const selected = this.selectAvailableKey(store, chat.model, options.requireQuota ?? false);
      if (!selected) break;

      const apiKey = decryptSecret(selected.encryptedKey);
      if (!apiKey) continue;

      const payload: Record<string, unknown> = {
        model: chat.model,
        messages: chat.messages,
        stream: Boolean(onStreamDelta),
      };
      if (chat.tools && chat.tools.length > 0) {
        payload.tools = chat.tools;
        if (chat.tool_choice !== undefined && chat.tool_choice !== null) {
          payload.tool_choice = chat.tool_choice;
        }
      }
      if (structuredOutput) {
        payload.response_format =
          structuredOutput.type === "json_object"
            ? { type: "json_object" }
            : {
                type: "json_schema",
                json_schema: {
                  name: structuredOutput.name ?? "response",
                  schema: structuredOutput.schema ?? {},
                },
              };
      }

      const started = Date.now();
      const res = await this.outbound.fetch(
        endpoint,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(payload),
        },
        store.get().zaiPool.proxy,
      );

      if (res.status === 429) {
        const bodyText = await res.text().catch(() => "RATE_LIMIT");
        store.update((draft) => {
          const target = draft.zaiPool.keys.find((k) => k.id === selected.id);
          if (target) {
            target.status = "COOLDOWN";
            target.cooldownUntilMs = Date.now() + 60_000;
            target.rpmUsed = target.rpmLimit;
            target.rpmWindowStartedAt = Date.now();
          }
        });
        store.appendLog(
          "rate_limit_429",
          "z_ai_api",
          "zai_key_429_rotated",
          `Z.ai key ${selected.projectLabel} hit 429; rotating to next key`,
        );
        lastError = new GeminiUpstreamError(429, bodyText);
        continue;
      }

      if (!res.ok) {
        const bodyText = await res.text().catch(() => res.statusText);
        throw new GeminiUpstreamError(res.status, bodyText || `HTTP ${res.status}`);
      }

      const latency = Date.now() - started;
      store.update((draft) => {
        draft.zaiPool.requestsToday += 1;
        draft.zaiPool.avgLatencyMs = Math.round(draft.zaiPool.avgLatencyMs * 0.8 + latency * 0.2);
        const target = draft.zaiPool.keys.find((k) => k.id === selected.id);
        if (target) {
          target.status = "ACTIVE";
          target.cooldownUntilMs = 0;
          target.lastUsedAt = new Date().toISOString();
        }
      });
      resilience.recordSuccess("z_ai_api");

      if (onStreamDelta && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let fullText = "";
        let finishReason = "stop";
        const collectedTools: ToolCall[] = [];

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith("data:")) continue;
            const data = trimmed.slice(5).trim();
            if (data === "[DONE]") continue;
            try {
              const chunk = JSON.parse(data) as {
                choices?: Array<{
                  delta?: { content?: string; tool_calls?: ToolCall[] };
                  finish_reason?: string | null;
                }>;
              };
              const ch = chunk.choices?.[0];
              if (ch?.delta?.content) {
                fullText += ch.delta.content;
                onStreamDelta({ content: ch.delta.content });
              }
              if (ch?.delta?.tool_calls) {
                collectedTools.push(...ch.delta.tool_calls);
                onStreamDelta({ tool_calls: ch.delta.tool_calls });
              }
              if (ch?.finish_reason) finishReason = ch.finish_reason;
            } catch {
              // ignore malformed SSE chunk
            }
          }
        }
        const normalizedFinish =
          finishReason === "tool_calls" || finishReason === "length" || finishReason === "content_filter"
            ? finishReason
            : "stop";
        return {
          content: collectedTools.length > 0 ? null : fullText,
          tool_calls: collectedTools.length > 0 ? collectedTools : undefined,
          finish_reason: normalizedFinish,
        };
      }

      const json = (await res.json()) as {
        choices?: Array<{
          message?: { content?: string | null; tool_calls?: ToolCall[] };
          finish_reason?: string;
        }>;
        usage?: Record<string, number>;
      };
      const choice = json.choices?.[0];
      const rawFinish = choice?.finish_reason;
      const finishReason =
        rawFinish === "tool_calls" || rawFinish === "length" || rawFinish === "content_filter"
          ? rawFinish
          : "stop";
      return {
        content: choice?.message?.content ?? "",
        tool_calls: choice?.message?.tool_calls,
        finish_reason: finishReason,
        usage: json.usage ?? null,
      };
    }

    resilience.recordRateLimitCooldown(
      "z_ai_api",
      lastError?.message || "All Z.ai pool keys exhausted / cooling down",
      chat.model,
    );
    throw lastError ?? new GeminiUpstreamError(429, "All Z.ai API pool keys in cooldown");
  }
}

export class CustomApiService {
  constructor(private readonly outbound: OutboundClient = defaultOutboundClient) {}

  async infer(
    custom: StoredCustomApiProvider,
    store: StoreRepository,
    resilience: ResilienceManager,
    chat: ChatRequest,
    onStreamDelta?: (delta: { content?: string; tool_calls?: unknown[] }) => void,
  ): Promise<ProviderResult> {
    if (!isValidOutboundEndpoint(custom.baseUrl)) {
      throw new Error(`Invalid custom API endpoint URL: ${custom.baseUrl}`);
    }
    const apiKey = decryptSecret(custom.encryptedApiKey);
    const endpoint = `${custom.baseUrl.replace(/\/$/, "")}/chat/completions`;
    const started = Date.now();
    const res = await this.outbound.fetch(
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: chat.model,
          messages: chat.messages,
          tools: chat.tools,
          tool_choice: chat.tool_choice,
          stream: Boolean(onStreamDelta),
        }),
      },
      custom.proxy,
    );

    if (res.status === 429) {
      const txt = await res.text().catch(() => "429 Rate Limit");
      resilience.recordRateLimitCooldown(custom.id, txt, chat.model);
      throw new GeminiUpstreamError(429, txt);
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => res.statusText);
      resilience.recordFailure(custom.id, txt);
      throw new Error(`Custom API HTTP ${res.status}: ${txt}`);
    }

    const latency = Date.now() - started;
    store.update((draft) => {
      const target = draft.customApis.find((c) => c.id === custom.id);
      if (target) {
        target.requestsToday += 1;
        target.avgLatencyMs = Math.round(target.avgLatencyMs * 0.8 + latency * 0.2);
      }
    });
    resilience.recordSuccess(custom.id);

    if (onStreamDelta && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let content = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith("data:")) continue;
          const d = t.slice(5).trim();
          if (d === "[DONE]") continue;
          try {
            const parsed = JSON.parse(d) as { choices?: Array<{ delta?: { content?: string } }> };
            const deltaText = parsed.choices?.[0]?.delta?.content;
            if (deltaText) {
              content += deltaText;
              onStreamDelta({ content: deltaText });
            }
          } catch {
            // ignore
          }
        }
      }
      return { content, finish_reason: "stop" };
    }

    const data = (await res.json()) as {
      choices?: Array<{
        message?: { content?: string | null; tool_calls?: ToolCall[] };
        finish_reason?: string;
      }>;
      usage?: Record<string, number>;
    };
    const c = data.choices?.[0];
    const rawFinish = c?.finish_reason;
    const finishReason =
      rawFinish === "tool_calls" || rawFinish === "length" || rawFinish === "content_filter"
        ? rawFinish
        : "stop";
    return {
      content: c?.message?.content ?? "",
      tool_calls: c?.message?.tool_calls,
      finish_reason: finishReason,
      usage: data.usage ?? null,
    };
  }
}

/** Feedback handed to the bounded repair callback after an invalid reply. */
export interface WebRepairFeedback {
  validationError: string;
  originalContent: string;
}

export function buildWebProviderInferenceWrapper(
  cfg: StoredWebProviderConfig,
  store: StoreRepository,
  resilience: ResilienceManager,
  driverInfer: () => Promise<ProviderResult>,
  tools?: ToolSchemaEntry[],
  repair?: (feedback?: WebRepairFeedback) => Promise<ProviderResult>,
  repairAfterToolResult = false,
  structuredOutput?: StructuredOutputSpec | null,
): Promise<ProviderResult> {
  // Reject before queueing: a full window should not grow the queue.
  try {
    resilience.dispatchWindow.assertCapacity(cfg.id, cfg.antiBot.maxRequestsPerMinute);
  } catch (err) {
    return Promise.reject(err);
  }
  return resilience.enqueueWebTurn(cfg.id, cfg.antiBot, async () => {
    const started = Date.now();
    try {
      resilience.markHalfOpenProbeStart(cfg.id);
      let result = await driverInfer();
      let structuredRepaired = false;
      if (structuredOutput) {
        let validationError: string | null = null;
        try {
          validateStructuredOutput(result.content ?? "", structuredOutput);
        } catch (err) {
          validationError = err instanceof Error ? err.message : "Provider output is not valid JSON";
        }
        if (validationError !== null) {
          const original = result.content ?? "";
          // Safe-repair guard (WM-03 pattern): resubmit only when a submission
          // is known to have happened. A returned non-empty reply proves the
          // prompt was sent even for drivers that do not set the flag.
          const confirmed = result.submissionConfirmed === true || original.trim() !== "";
          if (!repair || !confirmed || original.length > STRUCTURED_REPAIR_MAX_OUTPUT_CHARS) {
            throw new HttpError(502, STRUCTURED_OUTPUT_INVALID);
          }
          const repaired = await repair({ validationError, originalContent: original }).catch((err) => {
            if (err instanceof ProviderCapacityError) throw new HttpError(429, err.message, err.headers);
            throw err;
          });
          try {
            validateStructuredOutput(repaired.content ?? "", structuredOutput);
          } catch {
            throw new HttpError(502, STRUCTURED_OUTPUT_INVALID);
          }
          result = repaired;
          structuredRepaired = true;
        }
      }
      const protocol = result.content == null ? null : extractToolCallStatus(result.content, tools);
      const repairable = !structuredRepaired && result.submissionConfirmed === true && Boolean(repair) &&
        ((repairAfterToolResult && !result.content?.trim()) || protocol?.status === "unresolved_marker");
      if (repairable && repair) {
        const repaired = await repair().catch((err) => {
          // The first prompt was already submitted, so the router must not
          // replay the request on another provider: drop the capacity type.
          if (err instanceof ProviderCapacityError) throw new HttpError(429, err.message, err.headers);
          throw err;
        });
        const repairedStatus = repaired.content == null ? null : extractToolCallStatus(repaired.content, tools);
        if (!repaired.content?.trim() || repairedStatus?.status !== "ordinary_text" || repaired.tool_calls?.length) {
          throw new HttpError(502, "Web response remained invalid after one safe repair.");
        }
        result = { ...repaired, content: normalizeVisibleText(repaired.content), tool_calls: undefined, finish_reason: "stop" };
      }
      const latency = Date.now() - started;
      store.update((draft) => {
        const target = draft.webProviders[cfg.id];
        if (target) {
          target.requestsToday += 1;
          target.avgLatencyMs = Math.round(target.avgLatencyMs * 0.8 + latency * 0.2);
        }
      });
      resilience.recordSuccess(cfg.id, cfg.antiBot);
      if (result.content && !result.tool_calls) {
        const parsed = extractToolCalls(result.content, tools as ToolSchemaEntry[] | undefined);
        if (parsed.calls.length) {
          const visible = normalizeVisibleText(parsed.visible).trim();
          return {
            content: visible ? visible : null,
            tool_calls: parsed.calls.map((call) => toOpenAIToolCall(call)),
            finish_reason: "tool_calls",
          };
        }
        // Web renderers inject toolbar labels and emit tab-separated tables;
        // normalize them so every client receives portable Markdown.
        const visible = normalizeVisibleText(result.content);
        if (visible !== result.content) return { ...result, content: visible };
      }
      return result;
    } catch (err) {
      // A refused dispatch says nothing about provider health.
      if (err instanceof DispatchRefusedError || (err instanceof HttpError && err.statusCode === 429)) {
        resilience.releaseHalfOpenProbe(cfg.id);
        throw err;
      }
      const challengeType = (err as { challengeType?: string } | null)?.challengeType;
      if (err instanceof DomDriftError) {
        resilience.markDomDrift(cfg.id, err.message);
      } else if (
        challengeType === "cloudflare" ||
        challengeType === "captcha" ||
        challengeType === "login_wall" ||
        challengeType === "abuse_banner"
      ) {
        resilience.freezeOnChallenge(
          cfg.id,
          challengeType,
          err instanceof Error ? err.message : "Anti-bot challenge detected",
        );
      } else {
        resilience.recordFailure(cfg.id, err instanceof Error ? err.message : "Web provider error");
      }
      throw err;
    }
  });
}

export {
  injectWebToolBridge,
  applyWebPromptBudget,
  budgetWebPrompt,
  buildWebPrompt,
  buildWebPromptBudget,
  prepareWebPrompt,
  trimWebPrompt,
  applyWholeBlockBudget,
  keepWebPromptBudget,
} from "./prompt/humanPrompt";
import { hasQuota, keyServesModel, reserveQuota } from "./routing/apiQuota";
