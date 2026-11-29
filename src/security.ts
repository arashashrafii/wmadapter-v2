const SECRET_KEYS = ["password", "token", "secret", "cookie", "authorization", "credential"];
const SECRET_PATTERNS = [
  /(password|token|secret|cookie|authorization|credential)([\s:=]+)([^\s,;]+)/gi,
  /gho_[A-Za-z0-9_]+/g,
];

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redact(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const lower = key.toLowerCase();
      if (SECRET_KEYS.some((part) => lower.includes(part))) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redact(item);
      }
    }
    return out;
  }
  if (typeof value === "string") {
    let text = value;
    text = text.replace(SECRET_PATTERNS[0], (_match, k: string, sep: string) => `${k}${sep}[REDACTED]`);
    text = text.replace(SECRET_PATTERNS[1], "[REDACTED]");
    return text;
  }
  return value;
}
