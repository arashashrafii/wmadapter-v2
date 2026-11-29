import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";

export const BUILTIN_PROVIDER_MODELS: Record<string, readonly string[]> = {
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
  qwen: [
    "qwen-chat",
    "qwen3.7-plus",
    "qwen3.8-max",
    "qwen3.8-omni-flash",
    "qwen-image-3.0",
  ],
};

export interface ServerConfig {
  host: string;
  port: number;
  api_key: string | null;
  async_job_retention_ms: number;
}

export interface DeepSeekConfig {
  chat_url: string;
  timeout_ms: number;
  system_prompt: string;
}

export interface QwenConfig {
  chat_url: string;
  timeout_ms: number;
  default_model: string;
  models: string[];
  image_generation_verified: boolean;
  image_generation_verified_models: string[] | null;
}

export interface ProviderSettings {
  default: string;
  enabled: string[];
  enabled_models: string[] | null;
  queue_capacity: number;
  queue_wait_timeout_ms: number;
}

export interface GatewayLimits {
  max_input_chars: number | null;
  max_output_chars: number | null;
  context_budget_chars: number | null;
  context_budget_profiles: Record<string, number>;
}

export interface AppConfig {
  server: ServerConfig;
  deepseek: DeepSeekConfig;
  qwen: QwenConfig;
  providers: ProviderSettings;
  limits: GatewayLimits;
}

function defaultConfig(): AppConfig {
  return {
    server: {
      host: process.env.HOST || "0.0.0.0",
      port: Number(process.env.PORT) || 3000,
      api_key: process.env.WMADAPTER_API_KEY || null,
      async_job_retention_ms: 3_600_000,
    },
    deepseek: {
      chat_url: "https://chat.deepseek.com/",
      timeout_ms: 180_000,
      system_prompt:
        "Absolute mode. Answer briefly. No fluff, no hedging, no follow-up questions unless required.",
    },
    qwen: {
      chat_url: "https://chat.qwen.ai/auth",
      timeout_ms: 180_000,
      default_model: "qwen3.7-plus",
      models: [...BUILTIN_PROVIDER_MODELS.qwen],
      image_generation_verified: true,
      image_generation_verified_models: ["qwen-chat", "qwen-image-3.0"],
    },
    providers: {
      default: "deepseek",
      enabled: ["deepseek", "qwen"],
      enabled_models: null,
      queue_capacity: 32,
      queue_wait_timeout_ms: 30_000,
    },
    limits: {
      max_input_chars: null,
      max_output_chars: null,
      context_budget_chars: null,
      context_budget_profiles: {
        "deepseek-chat": 48_000,
      },
    },
  };
}

export function loadConfig(): AppConfig {
  const defaults = defaultConfig();
  const candidates = [
    process.env.WMADAPTER_CONFIG,
    "config.yaml",
    "config.example.yaml",
  ].filter((p): p is string => Boolean(p));

  let raw: Record<string, unknown> = {};
  for (const candidate of candidates) {
    const resolved = path.resolve(process.cwd(), candidate);
    if (fs.existsSync(resolved)) {
      try {
        const parsed = yaml.load(fs.readFileSync(resolved, "utf-8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          raw = parsed as Record<string, unknown>;
          break;
        }
      } catch {
        // Fallback to defaults if config file is unreadable
      }
    }
  }

  const rawServer = (raw.server as Record<string, unknown> | undefined) ?? {};
  const rawDeepseek = (raw.deepseek as Record<string, unknown> | undefined) ?? {};
  const rawQwen = (raw.qwen as Record<string, unknown> | undefined) ?? {};
  const rawProviders = (raw.providers as Record<string, unknown> | undefined) ?? {};
  const rawLimits = (raw.limits as Record<string, unknown> | undefined) ?? {};

  const qwenModels = Array.isArray(rawQwen.models)
    ? rawQwen.models.filter((m): m is string => typeof m === "string" && m.trim().length > 0)
    : defaults.qwen.models;

  const verifiedModels =
    rawQwen.image_generation_verified_models === null
      ? null
      : Array.isArray(rawQwen.image_generation_verified_models)
        ? rawQwen.image_generation_verified_models.filter((m): m is string => typeof m === "string")
        : defaults.qwen.image_generation_verified_models;

  return {
    server: {
      host: process.env.HOST || "0.0.0.0",
      port: Number(process.env.PORT) || 3000,
      api_key:
        process.env.WMADAPTER_API_KEY ||
        (typeof rawServer.api_key === "string" && rawServer.api_key ? rawServer.api_key : null),
      async_job_retention_ms:
        typeof rawServer.async_job_retention_ms === "number" && rawServer.async_job_retention_ms >= 1000
          ? rawServer.async_job_retention_ms
          : defaults.server.async_job_retention_ms,
    },
    deepseek: {
      chat_url: typeof rawDeepseek.chat_url === "string" ? rawDeepseek.chat_url : defaults.deepseek.chat_url,
      timeout_ms:
        typeof rawDeepseek.timeout_ms === "number" ? rawDeepseek.timeout_ms : defaults.deepseek.timeout_ms,
      system_prompt:
        typeof rawDeepseek.system_prompt === "string"
          ? rawDeepseek.system_prompt
          : defaults.deepseek.system_prompt,
    },
    qwen: {
      chat_url: typeof rawQwen.chat_url === "string" ? rawQwen.chat_url : defaults.qwen.chat_url,
      timeout_ms: typeof rawQwen.timeout_ms === "number" ? rawQwen.timeout_ms : defaults.qwen.timeout_ms,
      default_model:
        typeof rawQwen.default_model === "string" ? rawQwen.default_model : defaults.qwen.default_model,
      models: qwenModels.length > 0 ? qwenModels : defaults.qwen.models,
      image_generation_verified:
        typeof rawQwen.image_generation_verified === "boolean"
          ? rawQwen.image_generation_verified
          : defaults.qwen.image_generation_verified,
      image_generation_verified_models: verifiedModels,
    },
    providers: {
      default:
        typeof rawProviders.default === "string" ? rawProviders.default : defaults.providers.default,
      enabled: Array.isArray(rawProviders.enabled)
        ? rawProviders.enabled.filter((p): p is string => typeof p === "string")
        : defaults.providers.enabled,
      enabled_models: Array.isArray(rawProviders.enabled_models)
        ? rawProviders.enabled_models.filter((m): m is string => typeof m === "string")
        : defaults.providers.enabled_models,
      queue_capacity:
        typeof rawProviders.queue_capacity === "number" && rawProviders.queue_capacity >= 1
          ? rawProviders.queue_capacity
          : defaults.providers.queue_capacity,
      queue_wait_timeout_ms:
        typeof rawProviders.queue_wait_timeout_ms === "number" && rawProviders.queue_wait_timeout_ms >= 0
          ? rawProviders.queue_wait_timeout_ms
          : defaults.providers.queue_wait_timeout_ms,
    },
    limits: {
      max_input_chars:
        typeof rawLimits.max_input_chars === "number" ? rawLimits.max_input_chars : null,
      max_output_chars:
        typeof rawLimits.max_output_chars === "number" ? rawLimits.max_output_chars : null,
      context_budget_chars:
        typeof rawLimits.context_budget_chars === "number" ? rawLimits.context_budget_chars : null,
      context_budget_profiles:
        rawLimits.context_budget_profiles && typeof rawLimits.context_budget_profiles === "object"
          ? (rawLimits.context_budget_profiles as Record<string, number>)
          : defaults.limits.context_budget_profiles,
    },
  };
}
