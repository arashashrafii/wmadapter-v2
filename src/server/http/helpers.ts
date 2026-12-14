import crypto from "node:crypto";
import type { Request, Response } from "express";

import type { AppConfig } from "../../config";
import { type ModelCapabilities, type ProviderResult, defaultCapabilities } from "../../contract";
import type { InferenceJob } from "../../jobs";

/** Default capability envelope advertised for gateway-only models. */
export function defaultGatewayCaps(config: AppConfig): ModelCapabilities {
  return defaultCapabilities({
    context_window: 128_000,
    max_output_tokens: 8192,
    gateway_max_input_chars: config.limits.max_input_chars,
    gateway_max_output_chars: config.limits.max_output_chars,
  });
}

export function completedChatResponse(requestId: string, model: string, result: ProviderResult) {
  const hasToolCalls = Boolean(result.tool_calls && result.tool_calls.length > 0);
  const message: Record<string, unknown> = {
    role: "assistant",
    content: hasToolCalls ? (result.content ?? null) : (result.content ?? ""),
  };
  if (hasToolCalls) {
    message.tool_calls = result.tool_calls;
  }
  return {
    id: requestId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: result.finish_reason }],
    usage: result.usage ?? null,
  };
}

export function pollUrlFor(config: AppConfig, req: Request, requestId: string): string {
  const host = req.get("host") || `127.0.0.1:${config.server.port}`;
  const proto = req.protocol || "http";
  return `${proto}://${host}/v1/jobs/${requestId}`;
}

export function sendJobStatus(config: AppConfig, res: Response, req: Request, job: InferenceJob): void {
  res
    .status(202)
    .setHeader("Retry-After", "1")
    .json({
      id: job.jobId,
      object: "chat.completion",
      status: job.status,
      model: job.model,
      created: Math.floor(job.createdAt),
      poll_url: pollUrlFor(config, req, job.jobId),
    });
}

/** One SSE frame. */
export function sse(data: unknown): string {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  return `data: ${payload}\n\n`;
}

/** JSON with object keys sorted recursively, so key order never changes identity. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

export function requestFingerprint(payload: unknown): string {
  return crypto.createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/** Public origin for this request, honouring reverse-proxy headers. */
export function resolveRequestOrigin(req: Request): string {
  const protoHeader = req.headers["x-forwarded-proto"];
  const proto =
    typeof protoHeader === "string" && protoHeader.trim()
      ? protoHeader.split(",")[0].trim()
      : req.protocol || "http";
  const hostHeader = req.headers["x-forwarded-host"] || req.headers.host;
  const hostVal =
    typeof hostHeader === "string" && hostHeader.trim()
      ? hostHeader.split(",")[0].trim()
      : `127.0.0.1:${Number(process.env.PORT) || 3000}`;
  return `${proto}://${hostVal}`;
}
