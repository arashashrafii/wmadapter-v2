import { decryptSecret } from "./crypto";
import type { OutboundClient } from "./outbound";
import { resolveProxy } from "./outbound";

/**
 * Provider API catalogue + credential validation for key-based providers.
 *
 * Validation performs a *minimal authenticated call* through the provider's own
 * proxy and reports a typed outcome. It never echoes the key: responses carry
 * only the masked value the UI already shows.
 */

export type ApiProviderKind = "gemini_api" | "z_ai_api" | "custom_openai_api";

export interface ApiProviderDefinition {
  id: ApiProviderKind;
  name: string;
  /** URL used to validate a credential (authenticated, cheap). */
  modelsPath(baseUrl?: string): string;
  docsUrl: string;
}

export const API_PROVIDER_DEFINITIONS: Record<ApiProviderKind, ApiProviderDefinition> = {
  gemini_api: {
    id: "gemini_api",
    name: "Google Gemini Free API",
    modelsPath: () => "https://generativelanguage.googleapis.com/v1beta/openai/models",
    docsUrl: "https://aistudio.google.com/apikey",
  },
  z_ai_api: {
    id: "z_ai_api",
    name: "Z.ai Official Free API",
    modelsPath: () => "https://api.z.ai/api/paas/v4/models",
    docsUrl: "https://z.ai/manage-apikey/apikey-list",
  },
  custom_openai_api: {
    id: "custom_openai_api",
    name: "Custom OpenAI-compatible API",
    modelsPath: (baseUrl = "") => `${baseUrl.replace(/\/$/, "")}/models`,
    docsUrl: "",
  },
};

export type ValidationFailureReason =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "proxy_error"
  | "network_error"
  | "timeout"
  | "upstream_error";

export interface KeyValidationResult {
  ok: boolean;
  providerId: string;
  keyId?: string;
  maskedKey?: string;
  status: number | null;
  latencyMs: number;
  reason?: ValidationFailureReason;
  message: string;
  proxy: string;
  modelCount?: number;
  sampleModels?: string[];
}

/** Classifies a failed validation into an actionable reason. */
export function classifyValidationFailure(
  status: number | null,
  body: string,
  proxyActive: boolean,
): { reason: ValidationFailureReason; message: string } {
  const text = /^\s*</.test(body)
    ? "(the provider returned an HTML error page; check the key, the base URL and the proxy)"
    : body.replace(/\s+/g, " ").slice(0, 220);
  if (status === null) {
    const upstreamRefused = /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ECONNRESET|socket|tunnel|proxy/i.test(body);
    if (/timeout|aborted/i.test(body)) {
      return { reason: "timeout", message: "The provider did not answer before the timeout." };
    }
    if (proxyActive && upstreamRefused) {
      return {
        reason: "proxy_error",
        message: `The configured proxy could not reach the provider: ${text || "connection failed"}`,
      };
    }
    return {
      reason: "network_error",
      message: `Could not reach the provider: ${text || "connection failed"}`,
    };
  }
  if (status === 401) return { reason: "unauthorized", message: "The provider rejected the API key (401)." };
  if (status === 403) {
    return {
      reason: "forbidden",
      message: `The provider refused this key or network location (403). ${text}`.trim(),
    };
  }
  if (status === 404)
    return { reason: "not_found", message: "The API base URL answered 404. Check the endpoint path." };
  if (status === 429)
    return { reason: "rate_limited", message: "The key is valid but rate limited right now (429)." };
  return { reason: "upstream_error", message: `The provider answered HTTP ${status}. ${text}`.trim() };
}

function readModelIds(payload: unknown): string[] {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  return data
    .map((item) => {
      if (typeof item === "string") return item;
      const id = (item as { id?: unknown; model?: unknown })?.id ?? (item as { model?: unknown })?.model;
      return typeof id === "string" ? id.replace(/^models\//, "") : "";
    })
    .filter(Boolean);
}

export interface ValidateKeyInput {
  providerId: string;
  /** Bare key for an already-stored key, or a pasted value. */
  apiKey: string;
  proxy: { enabled: boolean; url: string } | null | undefined;
  maskedKey?: string;
  keyId?: string;
  baseUrl?: string;
  outbound: OutboundClient;
  fetchProxy: Parameters<OutboundClient["fetch"]>[2];
}

/**
 * Validates one API key by listing models (`GET {base}/models`) with the key.
 * A 200 proves the key is accepted by the provider through the same proxy path
 * the gateway later uses for chat.
 */
export async function validateApiKey(input: ValidateKeyInput): Promise<KeyValidationResult> {
  const started = Date.now();
  const definition =
    input.providerId === "gemini_api" || input.providerId === "z_ai_api"
      ? API_PROVIDER_DEFINITIONS[input.providerId]
      : API_PROVIDER_DEFINITIONS.custom_openai_api;
  const proxyLabel = resolveProxy(input.fetchProxy)?.label ?? "direct";
  const base: Omit<KeyValidationResult, "ok" | "status" | "message"> = {
    providerId: input.providerId,
    keyId: input.keyId,
    maskedKey: input.maskedKey,
    latencyMs: 0,
    proxy: proxyLabel,
  };
  if (definition.id === "custom_openai_api" && !input.baseUrl) {
    return {
      ...base,
      ok: false,
      status: null,
      latencyMs: Date.now() - started,
      reason: "not_found",
      message: "Custom provider has no base URL configured.",
    };
  }

  try {
    const response = await input.outbound.fetch(
      definition.modelsPath(input.baseUrl),
      {
        method: "GET",
        headers: {
          ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
          Accept: "application/json",
        },
      },
      input.fetchProxy,
    );
    const body = await response.text().catch(() => "");
    const latencyMs = Date.now() - started;
    if (response.ok) {
      let models: string[] = [];
      try {
        models = readModelIds(JSON.parse(body));
      } catch {
        models = [];
      }
      return {
        ...base,
        ok: true,
        status: response.status,
        latencyMs,
        message: `Key accepted by ${definition.name}${models.length ? ` (${models.length} models available)` : ""}.`,
        modelCount: models.length,
        sampleModels: models.slice(0, 8),
      };
    }
    const failure = classifyValidationFailure(response.status, body, proxyLabel !== "direct");
    return { ...base, ok: false, status: response.status, latencyMs, ...failure };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failure = classifyValidationFailure(null, message, proxyLabel !== "direct");
    return { ...base, ok: false, status: null, latencyMs: Date.now() - started, ...failure };
  }
}

/** Resolves the stored key for a pool entry without exposing it to callers. */
export function decryptStoredKey(encryptedKey: string): string {
  return decryptSecret(encryptedKey);
}
