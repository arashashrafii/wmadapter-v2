export type OpenAIErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "permission_error"
  | "not_found_error"
  | "rate_limit_error"
  | "server_error"
  | "api_error";

export interface ModelCapabilities {
  tool_calling: "none" | "emulated" | "native";
  streaming: "buffered";
  image_input: boolean;
  embeddings: boolean;
  image_generation: boolean;
  web_search: boolean;
  code_interpreter: boolean;
  artifacts: boolean;
  citations: boolean;
  generated_files: boolean;
  image_editing: boolean;
  video_generation: boolean;
  audio_input: boolean;
  audio_output: boolean;
  realtime: boolean;
  video_input: boolean;
  file_input: boolean;
  pdf_input: boolean;
  batching: boolean;
  context_window: number | null;
  max_output_tokens: number | null;
  sampling_controls: boolean;
  parallel_tool_calls: boolean;
  reasoning: boolean;
  usage_reporting: "unavailable" | "provider_observed";
  gateway_max_input_chars: number | null;
  gateway_max_output_chars: number | null;
}

export function defaultCapabilities(overrides: Partial<ModelCapabilities> = {}): ModelCapabilities {
  return {
    tool_calling: "emulated",
    streaming: "buffered",
    image_input: false,
    embeddings: false,
    image_generation: false,
    web_search: false,
    code_interpreter: false,
    artifacts: false,
    citations: false,
    generated_files: false,
    image_editing: false,
    video_generation: false,
    audio_input: false,
    audio_output: false,
    realtime: false,
    video_input: false,
    file_input: false,
    pdf_input: false,
    batching: false,
    context_window: null,
    max_output_tokens: null,
    sampling_controls: false,
    parallel_tool_calls: false,
    reasoning: false,
    usage_reporting: "unavailable",
    gateway_max_input_chars: null,
    gateway_max_output_chars: null,
    ...overrides,
  };
}

export interface StructuredOutputSpec {
  type: "json_object" | "json_schema";
  name?: string;
  schema?: Record<string, unknown>;
  strict?: boolean;
  metadata: Record<string, unknown>;
}

const SUPPORTED_SCHEMA_KEYS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "description",
  "title",
  "default",
]);
const SUPPORTED_SCHEMA_TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);

function validateSchema(schema: unknown, path = "schema"): void {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error(`${path} must be an object`);
  }
  const obj = schema as Record<string, unknown>;
  const unsupported = Object.keys(obj).filter((k) => !SUPPORTED_SCHEMA_KEYS.has(k)).sort();
  if (unsupported.length > 0) {
    throw new Error(`Unsupported JSON schema feature: ${unsupported[0]}`);
  }
  if (obj.type !== undefined && (typeof obj.type !== "string" || !SUPPORTED_SCHEMA_TYPES.has(obj.type))) {
    throw new Error(`Unsupported JSON schema type: ${String(obj.type)}`);
  }
  const properties = obj.properties ?? {};
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    throw new Error(`${path}.properties must be an object`);
  }
  for (const [name, child] of Object.entries(properties as Record<string, unknown>)) {
    validateSchema(child, `${path}.properties.${name}`);
  }
  const required = obj.required ?? [];
  if (!Array.isArray(required) || !required.every((item) => typeof item === "string")) {
    throw new Error(`${path}.required must be a list of strings`);
  }
  const propKeys = new Set(Object.keys(properties as Record<string, unknown>));
  if (required.some((name) => !propKeys.has(name))) {
    throw new Error(`${path}.required names must exist in properties`);
  }
  const additional = obj.additionalProperties ?? true;
  if (typeof additional !== "boolean") {
    throw new Error(`${path}.additionalProperties must be boolean`);
  }
  if ("items" in obj) {
    validateSchema(obj.items, `${path}.items`);
  }
}

export function normalizeStructuredOutput(
  responseFormat?: unknown,
  textFormat?: unknown,
): StructuredOutputSpec | null {
  if (responseFormat !== undefined && responseFormat !== null && textFormat !== undefined && textFormat !== null) {
    throw new Error("Specify only one structured output format");
  }
  const value = responseFormat !== undefined && responseFormat !== null ? responseFormat : textFormat;
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Structured output format must be an object");
  }
  const obj = value as Record<string, unknown>;
  const kind = obj.type;
  if (kind === "json_object") {
    const extra = Object.keys(obj).filter((k) => k !== "type").sort();
    if (extra.length > 0) {
      throw new Error(`Unsupported JSON object feature: ${extra[0]}`);
    }
    return { type: "json_object", metadata: { ...obj } };
  }
  if (kind !== "json_schema") {
    throw new Error("Only json_object and json_schema output formats are supported");
  }
  const schemaValue = "json_schema" in obj ? obj.json_schema : obj;
  if (!schemaValue || typeof schemaValue !== "object" || Array.isArray(schemaValue)) {
    throw new Error("json_schema must be an object");
  }
  const metadata = { ...(schemaValue as Record<string, unknown>) };
  const name = metadata.name;
  const schema = metadata.schema;
  if (typeof name !== "string" || !name) {
    throw new Error("JSON schema name must be nonempty");
  }
  validateSchema(schema);
  const strict = metadata.strict;
  if (strict !== undefined && typeof strict !== "boolean") {
    throw new Error("JSON schema strict must be boolean");
  }
  return {
    type: "json_schema",
    name,
    schema: schema as Record<string, unknown>,
    strict: strict as boolean | undefined,
    metadata,
  };
}

function validateJsonValue(value: unknown, schema: Record<string, unknown>, path: string): void {
  const expected = schema.type as string | undefined;
  if (expected) {
    const valid =
      (expected === "object" && value !== null && typeof value === "object" && !Array.isArray(value)) ||
      (expected === "array" && Array.isArray(value)) ||
      (expected === "string" && typeof value === "string") ||
      (expected === "number" && typeof value === "number" && Number.isFinite(value)) ||
      (expected === "integer" && typeof value === "number" && Number.isInteger(value)) ||
      (expected === "boolean" && typeof value === "boolean") ||
      (expected === "null" && value === null);
    if (!valid) {
      throw new Error(`Provider output does not match ${path} type`);
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw new Error(`Provider output does not match ${path} enum`);
  }
  if ("const" in schema && value !== schema.const) {
    throw new Error(`Provider output does not match ${path} const`);
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const properties = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
    for (const req of (schema.required as string[] | undefined) ?? []) {
      if (!(req in obj)) {
        throw new Error(`Provider output is missing ${path}.${req}`);
      }
    }
    if (schema.additionalProperties === false) {
      const extra = Object.keys(obj).filter((k) => !(k in properties)).sort();
      if (extra.length > 0) {
        throw new Error(`Provider output has unsupported field ${path}.${extra[0]}`);
      }
    }
    for (const [name, child] of Object.entries(properties)) {
      if (name in obj) {
        validateJsonValue(obj[name], child, `${path}.${name}`);
      }
    }
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
    for (let i = 0; i < value.length; i += 1) {
      validateJsonValue(value[i], schema.items as Record<string, unknown>, `${path}[${i}]`);
    }
  }
}

/**
 * Instruction appended to web-provider prompts when `response_format` is set.
 * API providers send the native `response_format` instead; a browser chat box
 * has no such field, so the expectation has to be stated in the prompt itself
 * (mirrors the Python `_structured_instruction`).
 */
export function structuredOutputInstruction(spec: StructuredOutputSpec): string {
  if (spec.type === "json_object") {
    return "Return only one valid JSON object. Do not include markdown fences or commentary.";
  }
  return (
    "Return only one valid JSON value matching this schema, without markdown fences or commentary: " +
    JSON.stringify(spec.schema ?? {})
  );
}

/** Original outputs longer than this are not resent for repair (prompt bound). */
export const STRUCTURED_REPAIR_MAX_OUTPUT_CHARS = 4096;

/** Page-safe error detail for exhausted structured-output repair. */
export const STRUCTURED_OUTPUT_INVALID = "structured_output_invalid";

/**
 * The single bounded repair prompt: the invalid output plus the validation
 * feedback, asking for corrected JSON only.
 */
export function structuredOutputRepairPrompt(
  spec: StructuredOutputSpec,
  original: string,
  validationError: string,
): string {
  return (
    "Repair the following provider output into valid JSON matching the requested format. " +
    "Return only the corrected JSON and no explanation.\n" +
    `Validation error: ${validationError}\n` +
    `${structuredOutputInstruction(spec)}\n\n` +
    original
  );
}

export function validateStructuredOutput(text: string, spec: StructuredOutputSpec): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Provider output is not valid JSON");
  }
  if (spec.type === "json_object" && (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))) {
    throw new Error("Provider output must be a JSON object");
  }
  if (spec.schema) {
    validateJsonValue(parsed, spec.schema, "output");
  }
  return parsed;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export function normalizeToolCalls(calls: unknown[]): ToolCall[] {
  const normalized: ToolCall[] = [];
  const seen = new Set<string>();
  for (const call of calls) {
    if (!call || typeof call !== "object" || Array.isArray(call)) {
      throw new Error("Malformed tool call");
    }
    const obj = call as Record<string, unknown>;
    if (typeof obj.id !== "string" || !obj.id) {
      throw new Error("Malformed tool call");
    }
    if (obj.type !== undefined && obj.type !== "function") {
      throw new Error("Malformed tool call");
    }
    const fn = obj.function;
    if (!fn || typeof fn !== "object" || Array.isArray(fn)) {
      throw new Error("Malformed tool call");
    }
    const fnObj = fn as Record<string, unknown>;
    if (seen.has(obj.id)) {
      throw new Error("Duplicate tool call id");
    }
    if (typeof fnObj.name !== "string" || !fnObj.name) {
      throw new Error("Tool calls require a nonempty function name");
    }
    if (typeof fnObj.arguments !== "string") {
      throw new Error("Tool calls require string arguments");
    }
    let parsedArgs: unknown;
    try {
      parsedArgs = JSON.parse(fnObj.arguments);
    } catch {
      throw new Error("Tool calls require valid JSON arguments");
    }
    if (!parsedArgs || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
      throw new Error("Tool call arguments must be a JSON object");
    }
    seen.add(obj.id);
    normalized.push({
      id: obj.id,
      type: "function",
      function: {
        name: fnObj.name,
        arguments: fnObj.arguments,
      },
    });
  }
  return normalized;
}

export interface ChatMessage {
  role: string;
  content?: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: unknown[];
  [key: string]: unknown;
}

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  stream?: boolean;
  stream_options?: Record<string, unknown> | null;
  store?: boolean | null;
  temperature?: number | null;
  top_p?: number | null;
  max_tokens?: number | null;
  max_completion_tokens?: number | null;
  user?: string | null;
  conversation_id?: string | null;
  previous_response_id?: string | null;
  tools?: Array<Record<string, unknown>> | null;
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  response_format?: Record<string, unknown> | null;
  stop?: string | string[] | null;
  presence_penalty?: number | null;
  frequency_penalty?: number | null;
  seed?: number | null;
  n?: number;
  reasoning_effort?: string | null;
  [key: string]: unknown;
}

export interface ProviderResult {
  /** Internal web-adapter evidence that the browser accepted this submission. */
  submissionConfirmed?: boolean;
  response_id?: string | null;
  conversation_id?: string | null;
  content: string | null;
  tool_calls?: ToolCall[];
  finish_reason: "stop" | "tool_calls" | "length" | "content_filter";
  usage?: Record<string, number> | null;
  citations?: Array<Record<string, unknown>>;
  generated_files?: Array<Record<string, unknown>>;
  artifacts?: Array<Record<string, unknown>>;
  events?: Array<Record<string, unknown>>;
}

export const QWEN_IMAGE_MODEL = "qwen-image-3.0";
export const QWEN_IMAGE_ASPECT_RATIOS = ["auto", "1:1", "3:4", "4:3", "16:9", "9:16"] as const;
export const QWEN_IMAGE_STUDIO_PRESETS = ["1:1", "3:4", "4:3", "16:9", "9:16"] as const;
export const ASPECT_RATIO_SIZES: Record<string, string> = {
  "1:1": "1024x1024",
  "3:4": "960x1280",
  "4:3": "1280x960",
  "16:9": "1280x720",
  "9:16": "720x1280",
};
const SIZE_PATTERN = /^([1-9]\d{0,4})x([1-9]\d{0,4})$/i;
const ASPECT_RATIO_TOLERANCE = 0.01;
const MAX_REQUESTED_DIMENSION = 16384;

export function qwenImagePresetForDimensions(width: number, height: number): string {
  if (width <= 0 || height <= 0 || width > MAX_REQUESTED_DIMENSION || height > MAX_REQUESTED_DIMENSION) {
    throw new Error("Image size dimensions must be positive and within 16384");
  }
  const ratio = width / height;
  for (const [aspect, preset] of Object.entries(ASPECT_RATIO_SIZES)) {
    const [pw, ph] = preset.split("x").map(Number);
    const presetRatio = pw / ph;
    if (Math.abs(ratio - presetRatio) <= ASPECT_RATIO_TOLERANCE * presetRatio) {
      return aspect;
    }
  }
  throw new Error(`Image size aspect ratio must match one of: ${QWEN_IMAGE_STUDIO_PRESETS.join(", ")}`);
}

export function normalizeQwenImageSize(options: { size?: string | null; aspect_ratio?: string | null }): string {
  const { size, aspect_ratio } = options;
  if (size !== undefined && size !== null && aspect_ratio !== undefined && aspect_ratio !== null) {
    throw new Error("Specify only one of size or aspect_ratio");
  }
  const value = aspect_ratio !== undefined && aspect_ratio !== null ? aspect_ratio : size;
  if (value === undefined || value === null) {
    return "auto";
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Image size or aspect_ratio must be a non-empty string");
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "auto" || normalized === "automatic") {
    return "auto";
  }
  if (normalized in ASPECT_RATIO_SIZES) {
    return ASPECT_RATIO_SIZES[normalized];
  }
  if (aspect_ratio !== undefined && aspect_ratio !== null) {
    throw new Error(`Unsupported aspect_ratio; expected one of: ${QWEN_IMAGE_ASPECT_RATIOS.join(", ")}`);
  }
  const match = SIZE_PATTERN.exec(normalized);
  if (!match) {
    throw new Error("Unsupported image size; expected auto, an aspect preset, or widthxheight");
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  const aspect = qwenImagePresetForDimensions(width, height);
  return ASPECT_RATIO_SIZES[aspect];
}

export function qwenImageAspectForSize(size: string): string {
  if (size === "auto") {
    return "auto";
  }
  for (const [aspect, presetSize] of Object.entries(ASPECT_RATIO_SIZES)) {
    if (presetSize === size) {
      return aspect;
    }
  }
  throw new Error("Image size has no supported Qwen Studio aspect-ratio preset");
}
