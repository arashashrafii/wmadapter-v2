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
