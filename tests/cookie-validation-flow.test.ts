import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import express from "express";
import { WebSocket } from "ws";

import { registerProviderRoutes } from "../src/server/app/routes/providers";
import { registerChallengeRoutes } from "../src/server/app/routes/challenge";
import { registerErrorHandler } from "../src/server/app/index";
import { attachWebSockets } from "../src/server/app/websocket";
import { ChallengeLinkManager } from "../src/server/resilience/challengeLinks";
import { decryptSecret } from "../src/server/crypto";
import type { AppContext } from "../src/server/app/context";

async function until(check: () => unknown, label: string) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function setup(t: import("node:test").TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cookie-flow-"));
  process.env.WMADAPTER_DATA_DIR = dataDir;
  process.env.WMADAPTER_MASTER_KEY = "cookie-flow-test-key";
  process.env.WMADAPTER_SESSION_SECRET = "cookie-flow-test-secret";

  const provider = {
    id: "qwen_web", name: "Qwen", models: ["qwen-test"], loginUrl: "https://chat.qwen.ai/",
    profileDir: path.join(dataDir, "profile"), encryptedStorageState: "saved-credential", proxy: { enabled: false, url: "" },
  };
  let updates = 0;
  const store = {
    get: () => ({ settings: { publicBaseUrl: "", challengePinEnabled: false, challengePinHash: "" }, webProviders: { qwen_web: provider } }),
    update: () => { updates += 1; },
    appendLog: () => undefined,
  };
  const log = { opens: [] as Array<{ restore: boolean; profileDir: string }>, closes: 0, checks: [] as string[] };
  let challenged = true;
  const driver = {
    mode: "playwright",
    async infer(cfg: typeof provider) {
      if (challenged) {
        challenged = false;
        throw Object.assign(new Error("Qwen asked for verification."), { challengeType: "captcha" });
      }
      log.checks.push(decryptSecret(cfg.encryptedStorageState));
      return { content: "OK" };
    },
    async openInteractiveStream(cfg: typeof provider, _onFrame: unknown, options?: { restoreSession?: boolean }) {
      log.opens.push({ restore: Boolean(options?.restoreSession), profileDir: cfg.profileDir });
      return {
        click: async () => { throw new Error("mock click failure"); },
        scroll: async () => {}, typeText: async () => {}, pressKey: async () => {}, navigate: async () => {},
        exportStorageState: async () => '{"cookies":[{"name":"solved"}]}',
        close: async () => { log.closes += 1; },
      };
    },
    async closeProfile() {},
  };
  const links = new ChallengeLinkManager(store as never);
  const ctx = {
    store, startedAtMs: Date.now(), resilience: { resumeProvider() {} },
    router: { getBrowserDriver: () => driver, challengeLinks: links },
  } as unknown as AppContext;

  const app = express();
  app.use(express.json());
  registerProviderRoutes(app, ctx);
  registerChallengeRoutes(app, ctx);
  registerErrorHandler(app);
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const sockets = attachWebSockets(server, ctx);
  t.after(() => {
    for (const socket of sockets) {
      for (const client of socket.clients) client.terminate();
      socket.close();
    }
    server.closeAllConnections();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const host = `127.0.0.1:${address.port}`;
  const request = async (url: string, method = "GET", body?: unknown) => {
    const res = await fetch(`http://${host}${url}`, {
      method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };

  const started = await request("/admin/providers/qwen_web/storage-state", "POST", { cookieHeader: "token=candidate", checkOnly: true });
  assert.equal(started.status, 202);
  const token = new URL(started.body.challengeUrl).pathname.split("/").pop()!;
  const attemptId = String(started.body.attemptId);
  const status = async () => (await request(`/admin/cookie-validation/${attemptId}`)).body.status as string;
  const connect = async () => {
    const ws = new WebSocket(`ws://${host}/ws/challenge-auth/${token}`);
    const messages: Array<Record<string, any>> = [];
    ws.on("message", (raw) => messages.push(JSON.parse(raw.toString())));
    await once(ws, "open");
    return { ws, messages };
  };
  return { token, attemptId, status, connect, request, log, updates: () => updates };
}

test("cookie validation survives a reload, resumes once and saves nothing", async (t) => {
  const s = await setup(t);
  assert.equal(await s.status(), "pending");

  const first = await s.connect();
  await until(() => s.log.opens.length === 1, "first browser");
  assert.equal(await s.status(), "validating");
  assert.equal(s.log.opens[0].restore, true);

  // The REST button must not consume the link without a live check.
  const rest = await s.request(`/api/challenge/${s.token}/verify`, "POST", {});
  assert.equal(rest.status, 409);

  // A failed interaction keeps the attempt alive.
  first.ws.send(JSON.stringify({ type: "click", x: 1, y: 1 }));
  await until(() => first.messages.some((m) => m.type === "error"), "click error");
  assert.equal(await s.status(), "validating");

  first.ws.close();
  await until(async () => (await s.status()) === "pending", "release after disconnect");
  assert.equal(s.log.closes, 1);
  assert.ok(fs.existsSync(s.log.opens[0].profileDir));

  const second = await s.connect();
  await until(() => s.log.opens.length === 2, "second browser");
  assert.equal(s.log.opens[1].restore, false);
  assert.equal(s.log.opens[1].profileDir, s.log.opens[0].profileDir);
  second.ws.send(JSON.stringify({ type: "finish" }));
  await until(() => second.messages.some((m) => m.type === "saved"), "saved message");

  assert.equal(await s.status(), "succeeded");
  assert.deepEqual(s.log.checks, ['{"cookies":[{"name":"solved"}]}']);
  assert.equal(s.updates(), 0);
  await until(() => !fs.existsSync(s.log.opens[0].profileDir), "profile removal");
});

test("cancelling an open cookie validation closes its browser and removes the profile", async (t) => {
  const s = await setup(t);
  const socket = await s.connect();
  await until(() => s.log.opens.length === 1, "browser");
  const attempt = await s.request(`/api/challenge/${s.token}`);
  assert.equal(attempt.body.challenge.purpose, "cookie_validation");
  await s.request(`/admin/cookie-validation/${s.attemptId}`, "DELETE");
  assert.equal(s.log.closes, 1);
  assert.equal(fs.existsSync(s.log.opens[0].profileDir), false);
  socket.ws.close();
});

test("an expired cookie validation closes its browser and removes the profile", async (t) => {
  const s = await setup(t);
  const socket = await s.connect();
  await until(() => s.log.opens.length === 1, "browser");
  const now = Date.now;
  Date.now = () => now() + 3_600_000;
  try {
    assert.equal(await s.status(), "expired");
  } finally {
    Date.now = now;
  }
  await until(() => !fs.existsSync(s.log.opens[0].profileDir), "profile removal");
  assert.equal(s.log.closes, 1);
  socket.ws.close();
});
