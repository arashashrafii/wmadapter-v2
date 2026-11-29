import crypto from "node:crypto";
import { AppConfig, BUILTIN_PROVIDER_MODELS } from "./config";
import {
  ChatMessage,
  ChatRequest,
  defaultCapabilities,
  ModelCapabilities,
  ProviderResult,
  QWEN_IMAGE_MODEL,
  StructuredOutputSpec,
  ToolCall,
} from "./contract";
import { ProviderScheduler } from "./scheduler";

// Valid 1x1 PNG pixel (transparent) used by the mocked Qwen Image adapter.
const MOCK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        const val = obj.text ?? obj.content;
        if (typeof val === "string") parts.push(val);
      }
    }
    return parts.join("\n");
  }
  return content == null ? "" : String(content);
}

export function isTitleRequest(messages: ChatMessage[]): boolean {
  for (const message of messages) {
    if (message.role.toLowerCase() !== "system") continue;
    const text = contentText(message.content).toLowerCase();
    if (
      text.includes("generate a concise session title") ||
      text
        .trim()
        .startsWith("you name conversations so the user can find them later in a list of past sessions.")
    ) {
      return true;
    }
  }
  return false;
}

export function localTitle(messages: ChatMessage[]): string {
  for (const message of messages) {
    if (message.role.toLowerCase() !== "user") continue;
    let text = contentText(message.content).trim();
    const match =
      /^Here is the first message of the conversation:\s*<message>\s*([\s\S]*?)\s*<\/message>\s*Reply with only the title\.$/i.exec(
        text,
      );
    if (match) {
      text = match[1];
    }
    text = text.split(/\s+/).join(" ");
    if (text) {
      return text.slice(0, 60).trimEnd();
    }
  }
  return "New conversation";
}

export function fallbackConversationId(messages: ChatMessage[]): string | null {
  for (const message of messages) {
    if (message.role.toLowerCase() !== "user") continue;
    const text = contentText(message.content).split(/\s+/).join(" ");
    if (text) {
      const digest = crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
      return `auto:${digest}`;
    }
  }
  return null;
}

function synthesizeFromSchema(schema: Record<string, unknown> | undefined): unknown {
  if (!schema) return { ok: true };
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if ("default" in schema) return schema.default;

  const type = schema.type as string | undefined;
  if (type === "string") return "ok";
  if (type === "number") return 1;
  if (type === "integer") return 1;
  if (type === "boolean") return true;
  if (type === "null") return null;
  if (type === "array") {
    const items = schema.items as Record<string, unknown> | undefined;
    return items ? [synthesizeFromSchema(items)] : [];
  }
  const properties = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
  const required = (schema.required as string[] | undefined) ?? Object.keys(properties);
  const obj: Record<string, unknown> = {};
  for (const key of required) {
    obj[key] = synthesizeFromSchema(properties[key]);
  }
  for (const [key, propSchema] of Object.entries(properties)) {
    if (!(key in obj)) {
      obj[key] = synthesizeFromSchema(propSchema);
    }
  }
  return obj;
}

export interface InferenceInput {
  chat: ChatRequest;
  requestId: string;
  conversationId: string;
  structuredOutput: StructuredOutputSpec | null;
}

export interface WebProvider {
  readonly name: string;
  readonly modelIds: readonly string[];
  readonly capabilities: ModelCapabilities;
  ready: boolean;
  lastError: string | null;
  capabilitiesForModel(model: string): ModelCapabilities;
  status(): Record<string, unknown>;
  infer(input: InferenceInput): Promise<ProviderResult>;
  generateImage?(prompt: string, options?: { model?: string; size?: string }): Promise<{ buffer: Buffer; mimeType: string }>;
  stop(): void;
}

export class StubWebProvider implements WebProvider {
  readonly name: string;
  readonly modelIds: readonly string[];
  readonly capabilities: ModelCapabilities;
  ready = true;
  lastError: string | null = null;
  private readonly verifiedImageModels: Set<string>;
  private readonly conversations = new Map<string, ChatMessage[]>();
  private readonly updatedAt = Date.now() / 1000;

  constructor(name: "deepseek" | "qwen", config: AppConfig) {
    this.name = name;
    if (name === "deepseek") {
      this.modelIds = BUILTIN_PROVIDER_MODELS.deepseek;
      this.capabilities = defaultCapabilities({ image_input: false });
      this.verifiedImageModels = new Set();
    } else {
      this.modelIds = config.qwen.models;
      const imageVerified = Boolean(config.qwen.image_generation_verified);
      this.capabilities = defaultCapabilities({
        image_input: false,
        image_generation: imageVerified,
      });
      const verifiedList = config.qwen.image_generation_verified_models;
      if (verifiedList === null) {
        this.verifiedImageModels = imageVerified ? new Set(["qwen-chat"]) : new Set();
      } else {
        this.verifiedImageModels = imageVerified
          ? new Set(verifiedList.filter((m) => this.modelIds.includes(m)))
          : new Set();
      }
    }
  }

  capabilitiesForModel(model: string): ModelCapabilities {
    if (this.name !== "qwen") {
      return { ...this.capabilities };
    }
    if (model === "qwen-chat" || model === QWEN_IMAGE_MODEL) {
      return {
        ...this.capabilities,
        image_generation: this.capabilities.image_generation && this.verifiedImageModels.has(model),
      };
    }
    return { ...this.capabilities, image_generation: false };
  }

  status(): Record<string, unknown> {
    return {
      browser_running: true,
      browser_mode: "in-memory-stub",
      browser_ownership: "managed",
      provider: this.name,
      ready: this.ready,
      last_error: this.lastError,
      conversations: this.conversations.size,
      unique_pages: this.conversations.size,
      conversation_aliases: this.conversations.size,
      state: "READY",
      reason_code: "authenticated",
      updated_at: this.updatedAt,
      watcher_running: false,
    };
  }

  async infer(input: InferenceInput): Promise<ProviderResult> {
    const { chat, conversationId, structuredOutput } = input;
    const history = this.conversations.get(conversationId) ?? [];
    const updatedHistory = [...history, ...chat.messages];
    this.conversations.set(conversationId, updatedHistory);

    if (structuredOutput) {
      const payload =
        structuredOutput.type === "json_object"
          ? { ok: true, model: chat.model, conversation_id: conversationId }
          : synthesizeFromSchema(structuredOutput.schema);
      return {
        content: JSON.stringify(payload),
        finish_reason: "stop",
      };
    }

    const tools = chat.tools ?? [];
    const choice = chat.tool_choice;
    const forceTool =
      choice === "required" || (choice !== null && typeof choice === "object" && !Array.isArray(choice));
    const hasPendingToolResult = chat.messages.some((m) => m.role === "tool");

    if (tools.length > 0 && choice !== "none" && forceTool && !hasPendingToolResult) {
      const targetName =
        choice && typeof choice === "object" && !Array.isArray(choice)
          ? ((choice as { function?: { name?: string } }).function?.name ?? "")
          : (((tools[0].function as Record<string, unknown> | undefined)?.name as string) ?? "tool");
      const toolDef =
        tools.find((t) => (t.function as Record<string, unknown> | undefined)?.name === targetName) ?? tools[0];
      const fn = (toolDef.function as Record<string, unknown>) ?? {};
      const paramsSchema = fn.parameters as Record<string, unknown> | undefined;
      const args = paramsSchema ? synthesizeFromSchema(paramsSchema) : {};
      const call: ToolCall = {
        id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
        type: "function",
        function: {
          name: String(fn.name ?? targetName),
          arguments: JSON.stringify(args),
        },
      };
      return {
        content: null,
        tool_calls: [call],
        finish_reason: "tool_calls",
      };
    }

    const lastUser = [...chat.messages].reverse().find((m) => m.role === "user");
    const lastTool = [...chat.messages].reverse().find((m) => m.role === "tool");
    const promptText = contentText(lastUser?.content ?? chat.messages[chat.messages.length - 1]?.content).trim();
    const reply = lastTool
      ? `Processed tool result (${contentText(lastTool.content).slice(0, 120)}) for ${chat.model}.`
      : promptText
        ? `[${this.name}:${chat.model}] Received: ${promptText}`
        : `[${this.name}:${chat.model}] Ready.`;

    return {
      content: reply,
      finish_reason: "stop",
    };
  }

  async generateImage(): Promise<{ buffer: Buffer; mimeType: string }> {
    return {
      buffer: Buffer.from(MOCK_PNG_BASE64, "base64"),
      mimeType: "image/png",
    };
  }

  stop(): void {
    this.conversations.clear();
  }
}

export class ScheduledProvider {
  readonly rawProvider: WebProvider;
  readonly scheduler: ProviderScheduler;

  constructor(provider: WebProvider, scheduler: ProviderScheduler) {
    this.rawProvider = provider;
    this.scheduler = scheduler;
  }

  get name(): string {
    return this.rawProvider.name;
  }

  get modelIds(): readonly string[] {
    return this.rawProvider.modelIds;
  }

  get capabilities(): ModelCapabilities {
    return this.rawProvider.capabilities;
  }

  get ready(): boolean {
    return this.rawProvider.ready;
  }

  capabilitiesForModel(model: string): ModelCapabilities {
    return this.rawProvider.capabilitiesForModel(model);
  }

  status(): Record<string, unknown> {
    return {
      ...this.rawProvider.status(),
      scheduler: this.scheduler.schedulerStatus(),
    };
  }

  infer(input: InferenceInput): Promise<ProviderResult> {
    return this.scheduler.submit(() => this.rawProvider.infer(input));
  }

  generateImage(prompt: string, options?: { model?: string; size?: string }): Promise<{ buffer: Buffer; mimeType: string }> {
    const gen = this.rawProvider.generateImage;
    if (!gen) {
      return Promise.reject(new Error("image_generation_not_supported"));
    }
    return this.scheduler.submit(() => gen.call(this.rawProvider, prompt, options));
  }

  stop(): void {
    this.scheduler.stop();
    this.rawProvider.stop();
  }
}

export class ProviderRouter {
  readonly providers: Record<string, WebProvider>;
  readonly schedulers: Record<string, ScheduledProvider>;
  readonly defaultProvider: string | null;

  constructor(config: AppConfig) {
    const deepseek = new StubWebProvider("deepseek", config);
    const qwen = new StubWebProvider("qwen", config);
    this.providers = { deepseek, qwen };
    this.defaultProvider = config.providers.default in this.providers ? config.providers.default : "deepseek";
    const cap = config.providers.queue_capacity;
    const waitMs = config.providers.queue_wait_timeout_ms;
    this.schedulers = {
      deepseek: new ScheduledProvider(deepseek, new ProviderScheduler("deepseek", cap, waitMs)),
      qwen: new ScheduledProvider(qwen, new ProviderScheduler("qwen", cap, waitMs)),
    };
  }

  resolveModel(model: string): ScheduledProvider {
    const normalized = model.includes("/") ? model.split("/", 2)[1] : model;
    const plain = normalized.includes(":") ? normalized.split(":", 2)[1] : normalized;
    for (const scheduled of Object.values(this.schedulers)) {
      if (scheduled.modelIds.includes(plain)) {
        return scheduled;
      }
    }
    throw new Error(`Unknown model ${model}`);
  }

  modelsForProvider(name: string): readonly string[] {
    return this.providers[name]?.modelIds ?? [];
  }

  status(): Record<string, Record<string, unknown>> {
    const result: Record<string, Record<string, unknown>> = {};
    for (const [name, scheduled] of Object.entries(this.schedulers)) {
      result[name] = scheduled.status();
    }
    return result;
  }

  stop(): void {
    for (const scheduled of Object.values(this.schedulers)) {
      scheduled.stop();
    }
  }
}
