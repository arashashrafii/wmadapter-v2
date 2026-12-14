import { ChatRequest, ModelCapabilities, normalizeToolCalls } from "./contract";

export class HttpError extends Error {
  statusCode: number;
  headers?: Record<string, string>;
  challengeUrl?: string;
  /** Overrides the default `error.code` of the response envelope. */
  code?: string;

  constructor(statusCode: number, message: string, headers?: Record<string, string>) {
    super(message);
    this.statusCode = statusCode;
    this.headers = headers;
  }
}

const SUPPORTED_CHAT_FIELDS = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "store",
  "temperature",
  "top_p",
  "max_tokens",
  "max_completion_tokens",
  "user",
  "conversation_id",
  "previous_response_id",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "response_format",
  "stop",
  "presence_penalty",
  "frequency_penalty",
  "seed",
  "n",
  "reasoning_effort",
]);

const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function invalid(message: string): never {
  throw new HttpError(400, message);
}

function validateImageUrl(url: string): void {
  if (!url.startsWith("data:")) {
    invalid("Image input must be an inline data URL");
  }
  const commaIdx = url.indexOf(",");
  if (commaIdx < 0) {
    invalid("Image input must be a base64 PNG, JPEG, WebP, or GIF data URL");
  }
  const header = url.slice(0, commaIdx);
  const encoded = url.slice(commaIdx + 1);
  const mime = header.slice(5).split(";", 1)[0].toLowerCase();
  if (!IMAGE_MIME_TYPES.has(mime) || !header.toLowerCase().includes(";base64")) {
    invalid("Image input must be a base64 PNG, JPEG, WebP, or GIF data URL");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    invalid("Image input contains invalid base64 data");
  }
  const decoded = Buffer.from(encoded, "base64");
  if (decoded.length === 0) {
    invalid("Image input must not be empty");
  }
  if (decoded.length > MAX_IMAGE_BYTES) {
    invalid("Image input exceeds the 10 MiB limit");
  }
}

export function validateInputLimit(chat: ChatRequest, maxInputChars: number | null): void {
  if (maxInputChars === null || maxInputChars === undefined) {
    return;
  }
  let total = 0;
  for (const message of chat.messages) {
    if (typeof message.content === "string") {
      total += message.content.length;
    } else if (Array.isArray(message.content)) {
      total += JSON.stringify(message.content).length;
    }
  }
  if (total > maxInputChars) {
    throw new HttpError(400, "Gateway input character limit exceeded");
  }
}

export function validateChat(
  chat: ChatRequest,
  capabilities: ModelCapabilities,
  maxInputChars: number | null = null,
  options: { allowMaxTokens?: boolean } = {},
): void {
  const allowMaxTokens = options.allowMaxTokens ?? false;
  const unsupported = Object.keys(chat).filter((k) => !SUPPORTED_CHAT_FIELDS.has(k)).sort();
  if (unsupported.length > 0) {
    invalid(`Unsupported Chat Completions field: ${unsupported[0]}`);
  }
  if (!Array.isArray(chat.messages) || chat.messages.length === 0) {
    invalid("messages must not be empty");
  }
  if (chat.max_tokens !== undefined && chat.max_tokens !== null && chat.max_completion_tokens !== undefined && chat.max_completion_tokens !== null) {
    invalid("Specify only one of max_tokens or max_completion_tokens");
  }
  for (const field of [
    "temperature",
    "top_p",
    "max_tokens",
    "max_completion_tokens",
    "presence_penalty",
    "frequency_penalty",
    "seed",
    "stop",
  ] as const) {
    if ((field === "max_tokens" || field === "max_completion_tokens") && allowMaxTokens) {
      continue;
    }
    if (chat[field] !== undefined && chat[field] !== null) {
      invalid(`Unsupported sampling control: ${field}`);
    }
  }
  const n = chat.n ?? 1;
  if (n !== 1) {
    invalid("Only n=1 is supported");
  }
  if (chat.reasoning_effort !== undefined && chat.reasoning_effort !== null && chat.reasoning_effort !== "none" && !capabilities.reasoning) {
    invalid("Reasoning is not currently supported by this provider");
  }
  if (chat.parallel_tool_calls) {
    invalid("parallel_tool_calls=true is not supported by the web adapter");
  }
  if (Array.isArray(chat.stop) && (chat.stop.length === 0 || !chat.stop.every((s) => typeof s === "string" && s.length > 0))) {
    invalid("stop must be a non-empty string or array of non-empty strings");
  }
  if (chat.stream_options) {
    const unsupportedStream = Object.keys(chat.stream_options).filter((k) => k !== "include_usage").sort();
    if (unsupportedStream.length > 0) {
      invalid(`Unsupported stream_options field: ${unsupportedStream[0]}`);
    }
    if (!chat.stream) {
      invalid("stream_options requires stream=true");
    }
  }

  const pending = new Set<string>();
  for (const message of chat.messages) {
    if (!message || typeof message !== "object") {
      invalid("Invalid message");
    }
    if (!["system", "user", "assistant", "tool"].includes(message.role)) {
      invalid("Unsupported message role");
    }
    const calls = message.tool_calls;
    if (calls && calls.length > 0) {
      if (message.role !== "assistant" || !Array.isArray(calls)) {
        invalid("tool_calls must be an assistant array");
      }
      let normalizedCalls;
      try {
        normalizedCalls = normalizeToolCalls(calls);
      } catch (err) {
        invalid(err instanceof Error ? err.message : "Malformed tool call");
      }
      for (const call of normalizedCalls) {
        if (pending.has(call.id)) {
          invalid("Duplicate pending tool call id");
        }
        pending.add(call.id);
      }
    } else if (message.role !== "tool" && pending.size > 0) {
      invalid("Tool results must precede the next message");
    }
    if (message.role === "tool") {
      const callId = message.tool_call_id;
      if (typeof callId !== "string" || !pending.has(callId)) {
        invalid("tool_call_id must match a pending assistant call");
      }
      pending.delete(callId);
    }
    const content = message.content;
    if (content !== undefined && content !== null && typeof content !== "string" && !Array.isArray(content)) {
      invalid("content must be text, parts, or null");
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object" || Array.isArray(part)) {
          invalid("Content parts must be objects");
        }
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string") {
          continue;
        }
        if (p.type === "image_url") {
          const image = p.image_url;
          const url = image && typeof image === "object" ? (image as Record<string, unknown>).url : undefined;
          if (capabilities.image_input && typeof url === "string") {
            validateImageUrl(url);
            continue;
          }
          if (!capabilities.image_input) {
            invalid("Image input is not currently supported by this provider");
          }
        }
        if (typeof p.type === "string" && ["video_url", "input_video", "video", "audio_url", "input_audio", "audio"].includes(p.type)) {
          invalid("Unsupported audio or video input");
        }
        if (typeof p.type === "string" && ["file", "file_url", "input_file", "document", "pdf", "pdf_url"].includes(p.type)) {
          invalid("Unsupported file or PDF input");
        }
        invalid("Unsupported content part or image URL");
      }
    }
  }
  if (pending.size > 0) {
    invalid("Missing tool results for assistant calls");
  }

  const names = new Set<string>();
  for (const tool of chat.tools ?? []) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
      invalid("Tool definitions must be objects");
    }
    if (tool.type === "custom") {
      invalid("Custom tools are not supported by the web adapter");
    }
    const fn = tool.function;
    if (tool.type !== "function" || !fn || typeof fn !== "object" || Array.isArray(fn)) {
      invalid("Only function tools are supported");
    }
    const fnObj = fn as Record<string, unknown>;
    const allowedFnKeys = new Set(["name", "description", "parameters", "strict"]);
    const extraFn = Object.keys(fnObj).filter((k) => !allowedFnKeys.has(k)).sort();
    if (extraFn.length > 0) {
      invalid(`Unsupported function tool field: ${extraFn[0]}`);
    }
    const name = fnObj.name;
    if (typeof name !== "string" || !name || name.length > 64 || names.has(name)) {
      invalid("Tool names must be nonempty, at most 64 characters, and unique");
    }
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
      invalid("Tool names may contain only letters, numbers, underscores, and hyphens");
    }
    if ("description" in fnObj && typeof fnObj.description !== "string") {
      invalid("Tool description must be a string");
    }
    if ("parameters" in fnObj && (!fnObj.parameters || typeof fnObj.parameters !== "object" || Array.isArray(fnObj.parameters))) {
      invalid("Tool parameters must be a JSON schema object");
    }
    if ("strict" in fnObj && typeof fnObj.strict !== "boolean") {
      invalid("Tool strict must be boolean");
    }
    names.add(name);
  }

  const choice = chat.tool_choice;
  if (choice && typeof choice === "object" && !Array.isArray(choice)) {
    const choiceObj = choice as Record<string, unknown>;
    const choiceKeys = Object.keys(choiceObj);
    const fn = choiceObj.function as Record<string, unknown> | undefined;
    const fnKeys = fn && typeof fn === "object" && !Array.isArray(fn) ? Object.keys(fn) : [];
    if (
      choiceKeys.length !== 2 ||
      choiceObj.type !== "function" ||
      !fn ||
      fnKeys.length !== 1 ||
      fnKeys[0] !== "name" ||
      typeof fn.name !== "string" ||
      !names.has(fn.name)
    ) {
      invalid("tool_choice must name a supplied function");
    }
  } else if (choice !== undefined && choice !== null && !["auto", "none", "required"].includes(String(choice))) {
    invalid("Unsupported tool_choice");
  }
  if (choice === "required" && names.size === 0) {
    invalid("required tool_choice needs tools");
  }
  validateInputLimit(chat, maxInputChars);
}
