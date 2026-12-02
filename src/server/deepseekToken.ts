/**
 * DeepSeek Web stores its session in `localStorage.userToken` as a JSON string:
 *
 *   {"value":"<64-char token>","__version":"0"}
 *
 * The `__version` field must be a *string*. The web app writes `"0"` itself and
 * silently rewrites the entry to `{"value":null,"__version":"0"}` (then bounces
 * to /sign_in) when it finds a numeric version or a bare token. The account API
 * only needs the bare `value` as a Bearer token, which is why a raw token can
 * validate successfully and still leave the browser logged out.
 */

export interface NormalizedDeepSeekToken {
  /** Bare token used for `Authorization: Bearer <token>` requests. */
  value: string;
  /** Exact string to keep in localStorage.userToken. */
  storageValue: string;
}

export class InvalidDeepSeekTokenError extends Error {
  constructor(message = "Paste the complete DeepSeek userToken, including the braces if it is JSON.") {
    super(message);
    this.name = "InvalidDeepSeekTokenError";
  }
}

/**
 * Accepts a bare token or the JSON form the DeepSeek UI shows in DevTools and
 * returns both the bare value and the canonical localStorage string.
 */
export function normalizeDeepSeekUserToken(raw: string): NormalizedDeepSeekToken {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) throw new InvalidDeepSeekTokenError("Paste the DeepSeek userToken value.");

  let value = trimmed;
  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new InvalidDeepSeekTokenError("That JSON is not valid. Paste the complete userToken value.");
    }
    const candidate = (parsed as { value?: unknown })?.value;
    if (typeof candidate !== "string" || !candidate.trim()) {
      throw new InvalidDeepSeekTokenError("That JSON has no userToken value. Paste the complete userToken.");
    }
    value = candidate.trim();
  }

  if (value.length > 16_384 || !/^[!-~]+$/.test(value)) {
    throw new InvalidDeepSeekTokenError("Paste the complete DeepSeek userToken. No session was saved.");
  }

  return {
    value,
    storageValue: JSON.stringify({ value, __version: "0" }),
  };
}

/** True when the stored string already is the canonical localStorage envelope. */
export function isCanonicalDeepSeekStorageValue(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw) as { value?: unknown; __version?: unknown };
    return typeof parsed.value === "string" && parsed.value.length > 0 && parsed.__version === "0";
  } catch {
    return false;
  }
}
