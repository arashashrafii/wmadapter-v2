import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";

import { classifyValidationFailure, validateApiKey } from "../src/server/apiKeys";
import { defaultOutboundClient, resolveProxy } from "../src/server/outbound";
import type { StoredProxyConfig } from "../src/server/store";

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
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

function validProxy(url: string): StoredProxyConfig {
  return { enabled: true, url, username: "", encryptedPassword: "" };
}

test("outbound client routes API requests through the configured proxy", async (t) => {
  let proxyHits = 0;
  const target = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "model-a" }] }));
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

  const response = await defaultOutboundClient.fetch(
    `http://127.0.0.1:${targetPort}/models`,
    { method: "GET" },
    validProxy(`http://127.0.0.1:${proxyPort}`),
  );
  assert.equal(response.status, 200);
  assert.equal(proxyHits, 1, "the request must go through the proxy, not direct");
});

test("resolveProxy rejects unusable URLs instead of silently going direct", () => {
  assert.equal(resolveProxy(null), null);
  assert.equal(
    resolveProxy({ enabled: false, url: "http://x:1", username: "", encryptedPassword: "" }),
    null,
  );
  assert.throws(
    () => resolveProxy({ enabled: true, url: "ftp://bad", username: "", encryptedPassword: "" }),
    /HTTP\/HTTPS/,
  );
  assert.throws(
    () => resolveProxy({ enabled: true, url: "not a url", username: "", encryptedPassword: "" }),
    /Proxy URL/,
  );
});

test("validateApiKey accepts a working key and reports models", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer good-key") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid key" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "gpt-test" }, { id: "gpt-mini" }] }));
  });
  const port = await listen(server);
  t.after(() => server.close());

  const result = await validateApiKey({
    providerId: "custom_openai_api",
    apiKey: "good-key",
    baseUrl: `http://127.0.0.1:${port}`,
    proxy: null,
    fetchProxy: null,
    outbound: defaultOutboundClient,
  });
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.modelCount, 2);
  assert.deepEqual(result.sampleModels, ["gpt-test", "gpt-mini"]);
  assert.equal(result.proxy, "direct");
  assert.ok(!result.message.includes("good-key"), "validation output must never include the key");
});

test("validateApiKey reports a rejected key without leaking it", async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid key" } }));
  });
  const port = await listen(server);
  t.after(() => server.close());

  const result = await validateApiKey({
    providerId: "custom_openai_api",
    apiKey: "secret-bad-key",
    baseUrl: `http://127.0.0.1:${port}`,
    proxy: null,
    fetchProxy: null,
    outbound: defaultOutboundClient,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "unauthorized");
  assert.ok(!JSON.stringify(result).includes("secret-bad-key"));
});

test("validateApiKey classifies proxy failures distinctly", () => {
  const failure = classifyValidationFailure(null, "connect ECONNREFUSED 127.0.0.1:9", true);
  assert.equal(failure.reason, "proxy_error");
  const direct = classifyValidationFailure(null, "connect ECONNREFUSED 127.0.0.1:9", false);
  assert.equal(direct.reason, "network_error");
});

test("validateApiKey uses the proxy for the provider call", async (t) => {
  let proxyHits = 0;
  const target = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer proxied-key") {
      res.writeHead(401);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "m" }] }));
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

  const result = await validateApiKey({
    providerId: "custom_openai_api",
    apiKey: "proxied-key",
    baseUrl: `http://127.0.0.1:${targetPort}`,
    proxy: validProxy(`http://127.0.0.1:${proxyPort}`),
    fetchProxy: validProxy(`http://127.0.0.1:${proxyPort}`),
    outbound: defaultOutboundClient,
  });
  assert.equal(result.ok, true);
  assert.equal(proxyHits, 1);
  assert.match(result.proxy, /127\.0\.0\.1/);
});
