import type { Response } from "express";

import type { OpenAIErrorType } from "../../contract";
import { HttpError } from "../../validation";

/** OpenAI-compatible error envelope used by every HTTP boundary. */
export function errorEnvelope(
  message: string,
  kind: OpenAIErrorType = "invalid_request_error",
  code: string | null = null,
) {
  return { error: { message, type: kind, param: null, code } };
}

function kindForStatus(status: number): OpenAIErrorType {
  if (status === 401) return "authentication_error";
  if (status === 404) return "not_found_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "server_error";
  return "invalid_request_error";
}

function retryAfterSeconds(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  for (const key of ["retryAfterSeconds", "retryAfter", "retry_after"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  }
  const headers = record.headers;
  if (headers && typeof headers === "object") {
    for (const key of ["Retry-After", "retry-after"]) {
      const value = (headers as Record<string, unknown>)[key];
      if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number(value.trim());
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
    }
  }
  return undefined;
}

/**
 * Maps an untyped provider failure to the public error contract (Python parity):
 * rate limit -> 429 (Retry-After only when the provider reported a delay),
 * timeout -> 504, anything unexpected -> 502 with the internal detail suppressed.
 * Already-typed HTTP errors, and operator-actionable resilience failures whose
 * message is meant for the dashboard, pass through unchanged.
 */
export function providerFailureHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  const record = err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const name = typeof record.name === "string" ? record.name : "";
  const message = err instanceof Error ? err.message : "";
  if (
    name === "BreakerOpenError" ||
    name === "ChallengeFrozenError" ||
    name === "DomDriftError" ||
    name === "DomDriftReportError"
  ) {
    return new HttpError(503, message || "Provider temporarily unavailable", {
      "Retry-After": "1",
    });
  }
  const status =
    typeof record.status === "number" ? record.status : typeof record.statusCode === "number" ? record.statusCode : undefined;
  const isTimeoutName = name === "TimeoutError" || name === "AbortError";
  const rateLimited =
    status === 429 ||
    record.isRateLimit === true ||
    retryAfterSeconds(err) !== undefined ||
    /rate[_ ]limit|too many requests|resource_exhausted|http 429|\b429\b|40029/i.test(message);
  if (!isTimeoutName && rateLimited) {
    const delay = retryAfterSeconds(err);
    const httpError = new HttpError(
      429,
      "Provider rate limit reached",
      delay === undefined ? undefined : { "Retry-After": String(delay) },
    );
    httpError.code = "provider_rate_limited";
    return httpError;
  }
  if (isTimeoutName || /timed?\s?out|deadline exceeded/i.test(message)) {
    const httpError = new HttpError(504, "Provider request timed out");
    httpError.code = "provider_timeout";
    return httpError;
  }
  const httpError = new HttpError(502, "Provider failed to produce a response");
  httpError.code = "provider_internal_error";
  return httpError;
}

/** Writes a typed HttpError, preserving auth headers such as WWW-Authenticate. */
export function sendHttpError(res: Response, err: HttpError): void {
  if (err.headers) {
    for (const [key, value] of Object.entries(err.headers)) {
      res.setHeader(key, value);
    }
  }
  const kind = kindForStatus(err.statusCode);
  res.status(err.statusCode).json({
    ...errorEnvelope(err.message, kind, err.code ?? (err.message.includes("model") ? "model_not_found" : kind)),
    ...(err.challengeUrl ? { challengeUrl: err.challengeUrl } : {}),
  });
}
