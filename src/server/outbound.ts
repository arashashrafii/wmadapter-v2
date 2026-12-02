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

/** Validates proxy URLs so a typo cannot silently fall back to a direct call. */
export function parseProxyUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("Proxy URL must look like http://host:port, https://host:port or socks5://host:port");
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    // The API client uses undici's CONNECT-based ProxyAgent. Browser sessions
    // (Playwright) still accept SOCKS proxies through their own proxy option.
    throw new Error("API providers support HTTP/HTTPS proxies; use a SOCKS proxy only for browser providers");
  }
  if (!url.hostname) throw new Error("Proxy URL is missing a host");
  return url;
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
    const resolved = resolveProxy(proxy);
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
