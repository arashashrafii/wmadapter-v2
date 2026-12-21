import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { PlaywrightDriver } from "../src/server/browserDriver";
import { encryptSecret } from "../src/server/crypto";
import {
  closeOutboundAgents,
  defaultOutboundClient,
  effectiveProxy,
  envProxyUrl,
  noProxyMatches,
  parseProxyUrl,
} from "../src/server/outbound";
import type { StoredProxyConfig } from "../src/server/store";

/**
 * Issue #60: a container can be pointed at a proxy on the host (or any
 * process-wide egress proxy) with one env var. Per-provider proxies stay the
 * explicit override; when none is configured, API calls and browser launches
 * must both honour the env proxy.
 */

const emptyProxy: StoredProxyConfig = {
  enabled: false,
  url: "",
  username: "",
  encryptedPassword: "",
};

const saved = { ...process.env };
/** Isolate every test from the developer's/CI's own proxy variables. */
function clearProxyEnv(): void {
  for (const key of [
    "WMADAPTER_PROXY_URL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ]) {
    delete process.env[key];
  }
}
function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  Object.assign(process.env, saved);
}

test("envProxyUrl prefers WMADAPTER_PROXY_URL over conventional proxy vars", () => {
  process.env.HTTP_PROXY = "";
  assert.equal(
    envProxyUrl({ WMADAPTER_PROXY_URL: "http://127.0.0.1:2080", HTTPS_PROXY: "http://other:1" }),
    "http://127.0.0.1:2080",
  );
  assert.equal(envProxyUrl({ HTTPS_PROXY: "http://127.0.0.1:2080" }), "http://127.0.0.1:2080");
  assert.equal(envProxyUrl({ http_proxy: "http://127.0.0.1:2080" }), "http://127.0.0.1:2080");
  assert.equal(envProxyUrl({}), "");
});

test("effectiveProxy keeps a provider proxy and falls back to the env proxy", (t) => {
  t.after(restoreEnv);
  clearProxyEnv();
  process.env.WMADAPTER_PROXY_URL = "http://127.0.0.1:2080";

  const provider: StoredProxyConfig = {
    enabled: true,
    url: "http://provider-proxy:8080",
    username: "",
    encryptedPassword: "",
  };
  assert.equal(effectiveProxy(provider)?.url, "http://provider-proxy:8080");
  assert.equal(effectiveProxy(emptyProxy)?.url, "http://127.0.0.1:2080");
  assert.equal(effectiveProxy(null)?.url, "http://127.0.0.1:2080");

  delete process.env.WMADAPTER_PROXY_URL;
  assert.equal(effectiveProxy(emptyProxy), null);
});

test("parseProxyUrl accepts SOCKS only for browser launches", () => {
  assert.equal(parseProxyUrl("socks5://127.0.0.1:1080", { browserOnly: true }).host, "127.0.0.1:1080");
  assert.throws(() => parseProxyUrl("socks5://127.0.0.1:1080"), /SOCKS proxy only for browser providers/);
  assert.throws(() => parseProxyUrl("ftp://127.0.0.1:21"), /Unsupported proxy scheme/);
});

test("noProxyMatches follows the standard NO_PROXY forms", () => {
  const list = "localhost,127.0.0.1,.internal.example,api.example.com:8443";
  assert.equal(noProxyMatches("http://localhost:3000/health", list), true);
  assert.equal(noProxyMatches("http://127.0.0.1:11555/ready", list), true);
  assert.equal(noProxyMatches("https://sub.internal.example/x", list), true);
  assert.equal(noProxyMatches("https://api.example.com:8443/x", list), true);
  assert.equal(noProxyMatches("https://api.example.com/x", list), false);
  assert.equal(noProxyMatches("https://chat.qwen.ai/", list), false);
  assert.equal(noProxyMatches("https://chat.qwen.ai/", "*"), true);
});

test("env proxy is applied to Playwright launches when no provider proxy is set", async (t) => {
  t.after(restoreEnv);
  clearProxyEnv();
  process.env.WMADAPTER_PROXY_URL = "http://127.0.0.1:2080";
  process.env.WMADAPTER_BROWSER_HEADLESS = "true";

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-env-proxy-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const captured: Array<Record<string, unknown>> = [];
  const fakePw = {
    chromium: {
      launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
        captured.push(options);
        return { close: async () => {} };
      },
    },
  };
  const driver = new PlaywrightDriver() as any;
  const cfg = {
    id: "deepseek_web",
    name: "DeepSeek Web",
    profileDir,
    loginUrl: "https://chat.deepseek.com/",
    encryptedStorageState: "",
    proxy: emptyProxy,
  };

  await driver.openContext(fakePw, cfg);
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].proxy, { server: "http://127.0.0.1:2080" });

  // A provider proxy still wins over the env proxy.
  captured.length = 0;
  await driver.openContext(fakePw, {
    ...cfg,
    proxy: { enabled: true, url: "http://provider-proxy:8080", username: "", encryptedPassword: "" },
  });
  assert.deepEqual(captured[0].proxy, { server: "http://provider-proxy:8080" });
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );
}

/** Local forwarding proxy that accepts HTTP requests and CONNECT tunnels. */
function createForwardProxy(onConnect: () => void): http.Server {
  const server = http.createServer((req, res) => {
    onConnect();
    let target: URL;
    try {
      target = new URL(req.url ?? "");
    } catch {
      res.writeHead(400);
      res.end("Expected an absolute proxy request URL");
      return;
    }
    const upstream = http.request(target, {
      method: req.method,
      headers: req.headers,
    }, (upstreamResponse) => {
      res.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  server.on("connect", (req, socket, head) => {
    onConnect();
    const [host, port] = (req.url ?? "").split(":");
    const upstream = net.connect(Number(port), host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
  return server;
}

test("API client uses the env proxy when the provider has none, and NO_PROXY wins", async (t) => {
  t.after(restoreEnv);
  t.after(closeOutboundAgents);
  clearProxyEnv();
  let proxyHits = 0;
  let targetHits = 0;
  const target = http.createServer((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  const targetPort = await listen(target);
  const proxy = createForwardProxy(() => {
    proxyHits += 1;
  });
  const proxyPort = await listen(proxy);
  t.after(() => {
    target.close();
    proxy.close();
  });
  process.env.WMADAPTER_PROXY_URL = `http://127.0.0.1:${proxyPort}`;

  const url = `http://127.0.0.1:${targetPort}/models`;
  assert.equal((await defaultOutboundClient.fetch(url, { method: "GET" }, emptyProxy)).status, 200);
  assert.equal(proxyHits, 1, "env proxy must carry the request");
  assert.equal(targetHits, 1, "the target is reached through the CONNECT tunnel");

  process.env.NO_PROXY = "127.0.0.1";
  assert.equal((await defaultOutboundClient.fetch(url, { method: "GET" }, null)).status, 200);
  assert.equal(proxyHits, 1, "NO_PROXY match must bypass the env proxy");
  assert.equal(targetHits, 2, "the second request goes direct");

  // An explicit provider proxy still wins over NO_PROXY (separate proxy so the
  // pooled CONNECT tunnel of the env proxy cannot hide the new request).
  process.env.NO_PROXY = "*";
  let explicitHits = 0;
  const explicitProxy = createForwardProxy(() => {
    explicitHits += 1;
  });
  const explicitPort = await listen(explicitProxy);
  t.after(() => explicitProxy.close());
  assert.equal(
    (
      await defaultOutboundClient.fetch(
        url,
        { method: "GET" },
        { enabled: true, url: `http://127.0.0.1:${explicitPort}`, username: "", encryptedPassword: "" },
      )
    ).status,
    200,
  );
  assert.equal(explicitHits, 1, "an explicit provider proxy ignores NO_PROXY");
  assert.equal(proxyHits, 1);
});

test("env proxy credentials embedded in the URL are forwarded to the browser", async (t) => {
  t.after(restoreEnv);
  clearProxyEnv();
  process.env.WMADAPTER_PROXY_URL = "http://proxy-user:proxy-pass@127.0.0.1:2080";
  process.env.WMADAPTER_BROWSER_HEADLESS = "true";
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-env-proxy-creds-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const captured: Array<Record<string, unknown>> = [];
  const fakePw = {
    chromium: {
      launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
        captured.push(options);
        return { close: async () => {} };
      },
    },
  };
  const driver = new PlaywrightDriver() as any;
  await driver.openContext(fakePw, {
    id: "deepseek_web",
    name: "DeepSeek Web",
    profileDir,
    loginUrl: "https://chat.deepseek.com/",
    encryptedStorageState: "",
    proxy: emptyProxy,
  });
  assert.deepEqual(captured[0].proxy, {
    server: "http://127.0.0.1:2080",
    username: "proxy-user",
    password: "proxy-pass",
  });
});

test("a provider proxy with a SOCKS URL stays browser-only and keeps its credentials", async (t) => {
  t.after(restoreEnv);
  clearProxyEnv();
  process.env.WMADAPTER_PROXY_URL = "http://127.0.0.1:2080";
  process.env.WMADAPTER_MASTER_KEY = "test-master-key-for-env-proxy-fallback-only-0123456789";
  process.env.WMADAPTER_BROWSER_HEADLESS = "true";
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-socks-proxy-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const captured: Array<Record<string, unknown>> = [];
  const fakePw = {
    chromium: {
      launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
        captured.push(options);
        return { close: async () => {} };
      },
    },
  };
  const driver = new PlaywrightDriver() as any;
  await driver.openContext(fakePw, {
    id: "deepseek_web",
    name: "DeepSeek Web",
    profileDir,
    loginUrl: "https://chat.deepseek.com/",
    encryptedStorageState: "",
    proxy: {
      enabled: true,
      url: "socks5h://socks-user@127.0.0.1:1080",
      username: "",
      encryptedPassword: encryptSecret("socks-pass"),
    },
  });
  assert.deepEqual(captured[0].proxy, {
    server: "socks5://127.0.0.1:1080",
    username: "socks-user",
    password: "socks-pass",
  });

  // A proxy with credentials cannot be used over CDP, so Qwen falls back to a
  // Playwright-owned context instead of attaching to the shared browser.
  captured.length = 0;
  const qwenDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-qwen-proxy-"));
  t.after(() => fs.rmSync(qwenDir, { recursive: true, force: true }));
  let cdpCalls = 0;
  await driver.openContext(
    {
      chromium: {
        ...fakePw.chromium,
        connectOverCDP: async () => {
          cdpCalls += 1;
          return {};
        },
      },
    },
    {
      id: "qwen_web",
      name: "Qwen Web",
      profileDir: qwenDir,
      loginUrl: "https://chat.qwen.ai/",
      encryptedStorageState: "",
      proxy: {
        enabled: true,
        url: "http://127.0.0.1:2080",
        username: "proxy-user",
        encryptedPassword: "",
      },
    },
  );
  assert.equal(cdpCalls, 0);
  assert.deepEqual(captured[0].proxy, {
    server: "http://127.0.0.1:2080",
    username: "proxy-user",
  });
});
