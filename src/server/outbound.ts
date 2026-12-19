import { Agent, ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici";

import { decryptSecret } from "./crypto";
import type { StoredProxyConfig } from "./store";

/**
 * Outbound HTTP client for API providers.
 *
 * Provider APIs (Gemini, Z.ai, OpenRouter, custom endpoints) are reached from
 * regions where the provider may refuse the server IP, and operators often need
 * a different egress per provider. Every API call therefore goes through
 * `outboundFetch()` with that provider's proxy configuration; without a proxy it
 * uses the runtime `fetch`, with one it uses an undici `ProxyAgent`
 * (HTTP, HTTPS and SOCKS5 URLs) with connection pooling per proxy.
 */

/** Minimal dependency surface used by the outbound callers (easy to fake in tests). */
export interface OutboundClient {
  fetch(
    url: string,
    init?: Record<string, unknown>,
    proxy?: StoredProxyConfig | null,
  ): Promise<globalThis.Response>;
}

const HTTP_TIMEOUT_MS = 120_000;
const agents = new Map<string, Dispatcher>();

export interface ResolvedProxy {
  url: string;
  /** URL including credentials, never logged. */
  endpoint: string;
  label: string;
}

/**
 * Validates proxy URLs so a typo cannot silently fall back to a direct call.
 * `browserOnly` drops the SOCKS5 restriction: the API client uses undici's
 * CONNECT-based ProxyAgent, while Playwright (and Chromium) accept SOCKS.
 */
export function parseProxyUrl(raw: string, options?: { browserOnly?: boolean }): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Proxy URL must look like http://host:port, https://host:port or socks5://host:port");
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol)) {
    throw new Error("Unsupported proxy scheme (use HTTP/HTTPS, or socks5:// for browser providers)");
  }
  if (!options?.browserOnly && !["http:", "https:"].includes(url.protocol)) {
    // The API client uses undici's CONNECT-based ProxyAgent. Browser sessions
    // (Playwright) still accept SOCKS proxies through their own proxy option.
    throw new Error("API providers support HTTP/HTTPS proxies; use a SOCKS proxy only for browser providers");
  }
  if (!url.hostname) throw new Error("Proxy URL is missing a host");
  return url;
}

/**
 * Proxy every outbound connection should fall back to when a provider has no
 * proxy of its own (e.g. a container whose whole egress must pass through a
 * proxy on the host). `WMADAPTER_PROXY_URL` wins over the conventional
 * `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` variables. Returns the raw URL (may
 * carry credentials).
 */
export function envProxyUrl(env: Record<string, string | undefined> = process.env): string {
  for (const name of [
    "WMADAPTER_PROXY_URL",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
  ]) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return "";
}

/**
 * Standard `NO_PROXY` matching (`*`, `host`, `.domain`, `host:port`) for one
 * target URL. Used only for the env-proxy fallback; an explicitly configured
 * provider proxy always wins.
 */
export function noProxyMatches(
  target: string,
  noProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? "",
): boolean {
  const entries = noProxy
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  if (!entries.length) return false;
  let host: string;
  let port: string;
  try {
    const url = new URL(target);
    host = url.hostname.toLowerCase();
    port = url.port || (url.protocol === "https:" ? "443" : "80");
  } catch {
    return false;
  }
  return entries.some((entry) => {
    if (entry === "*") return true;
    const separator = entry.lastIndexOf(":");
    const hasPort = separator > 0 && /^\d+$/.test(entry.slice(separator + 1));
    const entryHost = (hasPort ? entry.slice(0, separator) : entry).replace(/^\./, "");
    if (hasPort && entry.slice(separator + 1) !== port) return false;
    return host === entryHost || host.endsWith(`.${entryHost}`);
  });
}

/** Returns the effective proxy for a provider, or null for a direct connection. */
export function resolveProxy(config: StoredProxyConfig | null | undefined): ResolvedProxy | null {
  if (!config?.enabled) return null;
  const url = parseProxyUrl(config.url);
  const password = config.encryptedPassword ? decryptSecret(config.encryptedPassword) : "";
  if (config.username) url.username = config.username;
  if (password) url.password = password;
  const label = `${url.protocol}//${url.host}`;
  return { url: config.url.trim(), endpoint: url.toString(), label };
}

/**
 * Proxy used for all outbound traffic when a provider has no proxy of its own:
 * the explicit provider config wins, otherwise the process-wide env proxy.
 * Returning a `StoredProxyConfig` keeps the call sites (API client and browser
 * launch) unchanged. Credentials can be embedded in the env URL.
 */
export function fallbackProxy(): StoredProxyConfig | null {
  const raw = envProxyUrl();
  if (!raw) return null;
  return { enabled: true, url: raw, username: "", encryptedPassword: "" };
}

/** Provider proxy if configured, else the process-wide env proxy (may be null). */
export function effectiveProxy(config: StoredProxyConfig | null | undefined): StoredProxyConfig | null {
  return config?.enabled && config.url.trim() ? config : fallbackProxy();
}

/**
 * Proxy for a browser session that navigates `targetUrl`: the provider proxy if
 * configured, else the env proxy unless `NO_PROXY` covers that URL (same rule
 * as `defaultOutboundClient.fetch`). An explicit provider proxy ignores
 * `NO_PROXY`, so a per-provider route is never silently dropped.
 */
export function browserProxyFor(
  config: StoredProxyConfig | null | undefined,
  targetUrl: string,
): StoredProxyConfig | null {
  if (config?.enabled && config.url.trim()) return config;
  const env = fallbackProxy();
  return env && !noProxyMatches(targetUrl) ? env : null;
}

/**
 * `NO_PROXY` entries expressed in Chromium's `--proxy-bypass-list` grammar
 * (semicolon-separated; a leading dot matches the domain and its subdomains).
 * Loopback and `localhost` are already bypassed by Chromium unless a rule
 * explicitly re-enables them, so they are dropped here. `*` is not expressible
 * as a bypass list and is handled by the caller (no proxy at all).
 */
export function chromiumProxyBypass(
  noProxy = process.env.NO_PROXY ?? process.env.no_proxy ?? "",
): string[] {
  const rules: string[] = [];
  for (const raw of noProxy.split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry || entry === "*") continue;
    // Chromium bypass entries are host patterns: a port suffix is meaningless.
    const host = entry.replace(/^\./, "").replace(/:\d+$/, "");
    if (!host) continue;
    const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
    if (loopback) continue;
    const rule = `.${host}`;
    if (!rules.includes(rule)) rules.push(rule);
  }
  return rules;
}

function getAgent(endpoint: string): Dispatcher {
  const cached = agents.get(endpoint);
  if (cached) return cached;
  const agent = new ProxyAgent({
    uri: endpoint,
    connectTimeout: 30_000,
    requestTls: { rejectUnauthorized: true },
  });
  agents.set(endpoint, agent);
  return agent;
}

/** Frees proxy sockets (tests and graceful shutdown). */
export async function closeOutboundAgents(): Promise<void> {
  const pending = [...agents.values()];
  agents.clear();
  await Promise.all(pending.map((agent) => agent.close().catch(() => {})));
}

export const defaultOutboundClient: OutboundClient = {
  async fetch(url, init = {}, proxy) {
    const explicit = proxy?.enabled && proxy.url.trim() ? proxy : null;
    // The env proxy is a process-wide default, so NO_PROXY still applies to it;
    // an explicit provider proxy always wins and ignores NO_PROXY.
    const envProxy = explicit ? null : fallbackProxy();
    const resolved = resolveProxy(explicit ?? (envProxy && !noProxyMatches(url) ? envProxy : null));
    const requested = (init as { signal?: AbortSignal }).signal;
    const signal = requested ?? AbortSignal.timeout(HTTP_TIMEOUT_MS);
    if (!resolved) {
      // Direct: keep the runtime fetch (honours standard env proxies).
      return globalThis.fetch(url, { ...(init as RequestInit), signal });
    }
    const dispatcher = getAgent(resolved.endpoint);
    const response = await undiciFetch(url, {
      ...(init as Record<string, never>),
      dispatcher,
      signal,
    });
    // undici exposes web streams that match the global Response contract.
    return response as unknown as globalThis.Response;
  },
};

/** Convenience wrapper with an injectable client for tests. */
export async function outboundFetch(
  client: OutboundClient,
  url: string,
  init: Record<string, unknown> | undefined,
  proxy: StoredProxyConfig | null | undefined,
): Promise<globalThis.Response> {
  return client.fetch(url, init, proxy ?? null);
}

/** Agent used by direct requests when callers need a configurable client. */
export function createDirectAgent(): Dispatcher {
  return new Agent({ connect: { timeout: 30_000 } });
}
