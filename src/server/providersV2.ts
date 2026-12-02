import crypto from "node:crypto";
import type { ChatMessage, ChatRequest, ProviderResult, StructuredOutputSpec, ToolCall } from "../contract";
import { decryptSecret, isValidOutboundEndpoint } from "./crypto";
import { defaultOutboundClient, type OutboundClient } from "./outbound";
import { DomDriftError, type ResilienceManager } from "./resilience";
import {
  extractToolCallStatus,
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

export type ClientId = "OpenCode" | "OpenClaw" | "DSH" | "Hermes" | "Pi" | "OMP" | "TestConsole" | "API";

export function detectClientFromHeaders(headers: Record<string, string | string[] | undefined>): ClientId {
  const explicit = String(headers["x-wmadapter-client"] ?? "").toLowerCase();
  const ua = String(headers["user-agent"] ?? "").toLowerCase();
  const combined = `${explicit} ${ua}`;
  if (combined.includes("opencode")) return "OpenCode";
  if (combined.includes("openclaw")) return "OpenClaw";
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
    OpenClaw: budgets.openclaw,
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
 * Injects structured JSON tool-calling instructions for browser-backed providers
 * that lack native OpenAI tool_calls protocol support.
 */
export function injectWebToolBridge(chat: ChatRequest, promptSuffix?: string): ChatRequest {
  const tools = chat.tools ? stripNativeOnlyTools(chat.tools) : chat.tools;
  if (!tools || tools.length === 0 || chat.tool_choice === "none") {
    return chat;
  }
  const suffix = promptSuffix?.trim() ? `\n${promptSuffix.trim()}` : "";
  // Written as instructions a person would reasonably give, not as a machine
  // scaffold: the command form plus one compact tool list.
  const names = tools
    .map((tool) => (tool as { function?: { name?: string } })?.function?.name)
    .filter((name): name is string => Boolean(name))
    .join(", ");
  const instruction =
    `You can use these commands: ${names}. ` +
    `If you need one, reply only with <tool_call>{"name":"...","arguments":{...}}</tool_call> and nothing else. ` +
    `Otherwise answer normally.${suffix}\n` +
    `<wmadapter_tools>${JSON.stringify(tools)}</wmadapter_tools>`;

  const hasSystem = chat.messages.some((m) => m.role === "system");
  const nextMessages: ChatMessage[] = hasSystem
    ? chat.messages.map((m, idx) =>
        idx === chat.messages.findIndex((x) => x.role === "system")
          ? { ...m, content: `${typeof m.content === "string" ? m.content : ""}\n\n${instruction}` }
          : m,
      )
    : [{ role: "system", content: instruction }, ...chat.messages];

  return { ...chat, messages: nextMessages };
}

/**
 * Extracts tool calls from a web answer using the full protocol port
 * (`webProtocol.ts`): `<tool_call>`, DeepSeek tokens, DSML, Action/Action Input,
 * fenced JSON and the conservative unescaped-quote recovery.
 */
export function extractToolCallsFromText(text: string, tools?: unknown[]): ToolCall[] | null {
  const { status, call } = extractToolCallStatus(text, tools as ToolSchemaEntry[] | undefined);
  if (status !== "valid_tool_call" || !call) return null;
  return [toOpenAIToolCall(call)];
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

  private selectAvailableKey(store: StoreRepository, model: string): StoredGeminiKey | null {
    const now = Date.now();
    const keys = store.get().geminiPool.keys;
    const eligible = keys.filter(
      (k) =>
        k.status !== "DISABLED" &&
        (k.cooldownUntilMs <= now || k.status !== "COOLDOWN") &&
        (k.assignedModels.length === 0 || k.assignedModels.includes(model)),
    );
    if (eligible.length === 0) return null;
    const idx = this.rrCursor % eligible.length;
    this.rrCursor += 1;
    return eligible[idx];
  }

  async infer(
    store: StoreRepository,
    resilience: ResilienceManager,
    chat: ChatRequest,
    structuredOutput: StructuredOutputSpec | null,
    onStreamDelta?: (delta: { content?: string; tool_calls?: unknown[] }) => void,
  ): Promise<ProviderResult> {
    const keysCount = store.get().geminiPool.keys.length;
    if (keysCount === 0) {
      throw new Error("No Gemini API keys configured in Google AI Studio Free API Pool");
    }

    let lastError: Error | null = null;
    for (let attempt = 0; attempt < keysCount; attempt++) {
      const selected = this.selectAvailableKey(store, chat.model);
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
          target.rpmUsed = Math.min(target.rpmLimit, target.rpmUsed + 1);
          target.rpdUsed += 1;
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

  private selectAvailableKey(store: StoreRepository, model: string): StoredGeminiKey | null {
    const now = Date.now();
    const keys = store.get().zaiPool.keys;
    const eligible = keys.filter(
      (k) =>
        k.status !== "DISABLED" &&
        (k.cooldownUntilMs <= now || k.status !== "COOLDOWN") &&
        (k.assignedModels.length === 0 || k.assignedModels.includes(model)),
    );
    if (eligible.length === 0) return null;
    const idx = this.rrCursor % eligible.length;
    this.rrCursor += 1;
    return eligible[idx];
  }

  async infer(
    store: StoreRepository,
    resilience: ResilienceManager,
    chat: ChatRequest,
    structuredOutput: StructuredOutputSpec | null,
    onStreamDelta?: (delta: { content?: string; tool_calls?: unknown[] }) => void,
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
      const selected = this.selectAvailableKey(store, chat.model);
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
          target.rpmUsed = Math.min(target.rpmLimit, target.rpmUsed + 1);
          target.rpdUsed += 1;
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

export function buildWebProviderInferenceWrapper(
  cfg: StoredWebProviderConfig,
  store: StoreRepository,
  resilience: ResilienceManager,
  driverInfer: () => Promise<ProviderResult>,
  tools?: ToolSchemaEntry[],
): Promise<ProviderResult> {
  return resilience.enqueueWebTurn(cfg.id, cfg.antiBot, async () => {
    const started = Date.now();
    try {
      resilience.markHalfOpenProbeStart(cfg.id);
      const result = await driverInfer();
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
        const parsedCalls = extractToolCallsFromText(result.content, tools);
        if (parsedCalls) {
          return {
            content: null,
            tool_calls: parsedCalls,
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
