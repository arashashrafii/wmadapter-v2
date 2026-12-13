import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { loadConfig } from "../src/config";
import { InferenceJobStore } from "../src/jobs";
import { createApp, registerErrorHandler } from "../src/server/app";
import { GatewayState } from "../src/state";
import type { ChatMessage, ProviderResult } from "../src/contract";
import { encryptSecret } from "../src/server/crypto";
import { ResilienceManager } from "../src/server/resilience";
import { FileStoreRepository } from "../src/server/store";
import type { BrowserDriver } from "../src/server/browserDriver";
import { SmartGatewayRouter } from "../src/server/routerV2";

import { SimulatedBrowserDriver, type InferOptions } from "../src/server/browserDriver";
import {
  DispatchCancelledError,
  ProviderCapacityError,
  RollingDispatchWindow,
} from "../src/server/resilience/dispatchWindow";

function setupRouter(webBudget: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-web-budget-"));
  const oldData = process.env.WMADAPTER_DATA_DIR;
  const oldProfiles = process.env.WMADAPTER_PROFILES_DIR;
  process.env.WMADAPTER_DATA_DIR = path.join(root, "data");
  process.env.WMADAPTER_PROFILES_DIR = path.join(root, "profiles");
  fs.mkdirSync(process.env.WMADAPTER_DATA_DIR, { recursive: true });
  fs.mkdirSync(process.env.WMADAPTER_PROFILES_DIR, { recursive: true });
  const store = new FileStoreRepository();
  store.update((draft) => {
    draft.settings.contextBudgets.web = webBudget;
    draft.settings.selectorHealMode = "auto_apply_verified";
    draft.settings.streamHeartbeatSeconds = 60;
    draft.webProviders.deepseek_web.enabled = true;
    draft.webProviders.deepseek_web.antiBot.minJitterMs = 0;
    draft.webProviders.deepseek_web.antiBot.maxJitterMs = 0;
    draft.webProviders.deepseek_web.encryptedStorageState = encryptSecret("{}");
  });
  const resilience = new ResilienceManager(store);
  const router = new SmartGatewayRouter(store, resilience, {} as BrowserDriver);
  const cleanup = () => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    if (oldData === undefined) delete process.env.WMADAPTER_DATA_DIR;
    else process.env.WMADAPTER_DATA_DIR = oldData;
    if (oldProfiles === undefined) delete process.env.WMADAPTER_PROFILES_DIR;
    else process.env.WMADAPTER_PROFILES_DIR = oldProfiles;
  };
  return { store, router, cleanup };
}

function execute(router: SmartGatewayRouter, messages: ChatMessage[], tools?: unknown[]) {
  return router.executeChat({
    jobId: `job-${Math.random()}`,
    idempotencyKey: null,
    client: "API",
    chat: {
      model: "deepseek_web/deepseek-chat",
      messages,
      ...(tools ? { tools } : {}),
    } as never,
    structuredOutput: null,
    conversationId: `conversation-${Math.random()}`,
  });
}

function mockDriver(infer: (...args: unknown[]) => Promise<ProviderResult>): BrowserDriver {
  return {
    mode: "simulated",
    checkHealth: async () => ({ ok: true, driverMode: "simulated", challengeType: null, detail: "ok", latencyMs: 0 }),
    discoverModels: async () => [],
    extractInteractiveSnapshot: async () => ({ nodes: [], byteLength: 0 }) as never,
    verifySelectors: async () => [],
    infer: infer as BrowserDriver["infer"],
    generateImage: async () => ({ buffer: Buffer.alloc(0), mimeType: "image/png" }),
    openInteractiveStream: async () => { throw new Error("not used"); },
  };
}

const success = (content: string): ProviderResult => ({ content, finish_reason: "stop" });

const dispatch = (args: unknown[]) => (args[6] as InferOptions).onDispatch?.();
const isCapacity = (error: unknown) => {
  assert.equal((error as { statusCode?: number }).statusCode, 429);
  assert.match((error as ProviderCapacityError).headers?.["Retry-After"] ?? "", /^[0-9]+$/);
  return true;
};

function capped(limit: number) {
  const ctx = setupRouter(5_000);
  ctx.store.update((draft) => {
    draft.webProviders.deepseek_web.antiBot.maxRequestsPerMinute = limit;
  });
  let sent = 0;
  const replies: ProviderResult[] = [];
  ctx.router.setBrowserDriver(mockDriver(async (...args) => {
    dispatch(args);
    sent += 1;
    return replies.shift() ?? success("done");
  }));
  return { ...ctx, replies, sent: () => sent };
}

const ask: ChatMessage[] = [{ role: "user", content: "hello" }];

test("window rolls over 60 seconds on a fake clock", () => {
  let now = 1_000_000;
  const window = new RollingDispatchWindow(() => now);
  window.reserve("p", 2);
  now += 20_000;
  window.reserve("p", 2);
  assert.throws(() => window.reserve("p", 2), (error: unknown) => {
    assert.equal((error as ProviderCapacityError).headers?.["Retry-After"], "40");
    return true;
  });
  window.reserve("other", 2);
  now += 39_999;
  assert.throws(() => window.assertCapacity("p", 2), ProviderCapacityError);
  now += 1;
  window.reserve("p", 2);
  assert.throws(() => window.reserve("p", 2), ProviderCapacityError);
});

test("no cap when the limit is 0 or unset; a lowered cap waits for enough slots", () => {
  let now = 0;
  const window = new RollingDispatchWindow(() => now);
  for (let i = 0; i < 3; i++) {
    window.reserve("p", i === 0 ? 0 : undefined);
    now += 10_000;
  }
  // Sends at 0s, 10s and 20s; at 30s a cap of 2 frees once the 10s send expires.
  assert.throws(() => window.reserve("p", 2), (error: unknown) => {
    assert.equal((error as ProviderCapacityError).headers?.["Retry-After"], "40");
    return true;
  });
});

test("a full window rejects before the driver and keeps the provider healthy", async (t) => {
  const ctx = capped(1);
  t.after(ctx.cleanup);
  await execute(ctx.router, ask);
  for (let i = 0; i < 5; i++) await assert.rejects(execute(ctx.router, ask), isCapacity);
  assert.equal(ctx.sent(), 1);
  const snapshot = ctx.router.resilience.getSnapshot("deepseek_web", true, true);
  assert.equal(snapshot.state, "HEALTHY");
  assert.equal(snapshot.circuitBreaker.failureCount, 0);
});

test("concurrent requests cannot pass the cap through the queue", async (t) => {
  const ctx = capped(2);
  t.after(ctx.cleanup);
  const outcomes = await Promise.allSettled([1, 2, 3, 4].map(() => execute(ctx.router, ask)));
  assert.equal(outcomes.filter((o) => o.status === "fulfilled").length, 2);
  assert.equal(ctx.sent(), 2);
});

test("a repair dispatch counts against the cap", async (t) => {
  const ctx = capped(2);
  t.after(ctx.cleanup);
  ctx.replies.push({ content: "<tool_call>{oops}</tool_call>", finish_reason: "stop", submissionConfirmed: true });
  const tool = { type: "function", function: { name: "lookup", parameters: { type: "object" } } };
  await execute(ctx.router, ask, [tool]);
  assert.equal(ctx.sent(), 2);
  await assert.rejects(execute(ctx.router, ask), isCapacity);
});

test("a refused repair is a 429 and is not replayed", async (t) => {
  const ctx = capped(1);
  t.after(ctx.cleanup);
  ctx.replies.push({ content: "<tool_call>{oops}</tool_call>", finish_reason: "stop", submissionConfirmed: true });
  const tool = { type: "function", function: { name: "lookup", parameters: { type: "object" } } };
  await assert.rejects(execute(ctx.router, ask, [tool]), isCapacity);
  assert.equal(ctx.sent(), 1);
});

test("a job cancelled before dispatch is not submitted or counted", async (t) => {
  const ctx = capped(1);
  t.after(ctx.cleanup);
  let sent = 0;
  ctx.router.setBrowserDriver(mockDriver(async (...args) => {
    if (sent === 0 && ctx.router.listJobs().jobs[0].id === "cancel-me") ctx.router.cancelJob("cancel-me");
    dispatch(args);
    sent += 1;
    return success("done");
  }));
  await assert.rejects(
    ctx.router.executeChat({
      jobId: "cancel-me", idempotencyKey: null, client: "API", structuredOutput: null,
      conversationId: "cancel", chat: { model: "deepseek_web/deepseek-chat", messages: ask },
    }),
    DispatchCancelledError,
  );
  assert.equal(sent, 0);
  assert.equal(ctx.router.resilience.getSnapshot("deepseek_web", true, true).circuitBreaker.failureCount, 0);
  await execute(ctx.router, ask);
  assert.equal(sent, 1);
});

test("the simulated driver reports its dispatch and can be refused", async () => {
  const ctx = setupRouter(5_000);
  try {
    const driver = new SimulatedBrowserDriver();
    const cfg = ctx.store.get().webProviders.deepseek_web;
    await assert.rejects(
      driver.infer(cfg, "deepseek-chat", ask, null, false, false, {
        onDispatch: () => { throw new DispatchCancelledError(); },
      }),
      DispatchCancelledError,
    );
  } finally {
    ctx.cleanup();
  }
});

test("API-key providers never use the web window", async (t) => {
  const ctx = setupRouter(5_000);
  t.after(ctx.cleanup);
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
    });
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  ctx.store.update((draft) => {
    draft.customApis.push({
      id: "native-fixture", name: "Native fixture", enabled: true, models: ["fixture-model"],
      baseUrl: `http://127.0.0.1:${address.port}/v1`, encryptedApiKey: "", maskedKey: "",
      requestsToday: 0, avgLatencyMs: 0,
    });
  });
  const forbidden = () => assert.fail("API providers must not use the web window");
  ctx.router.resilience.dispatchWindow.reserve = forbidden;
  ctx.router.resilience.dispatchWindow.assertCapacity = forbidden;
  const result = await ctx.router.executeChat({
    jobId: "native", idempotencyKey: null, client: "API", structuredOutput: null,
    conversationId: "native", chat: { model: "native-fixture/fixture-model", messages: ask },
  });
  assert.equal(result.result.content, "ok");
});

test("a full window moves a combo to the next candidate", async (t) => {
  const ctx = capped(1);
  t.after(ctx.cleanup);
  ctx.store.update((draft) => {
    draft.webProviders.qwen_web.enabled = true;
    draft.webProviders.qwen_web.antiBot.minJitterMs = 0;
    draft.webProviders.qwen_web.antiBot.maxJitterMs = 0;
    draft.combos.push({
      ...draft.combos[0],
      id: "two-web", alias: "two-web", enabled: true, strategy: "priority_fallback", allowExperimentalWeb: true,
      steps: [
        { providerId: "deepseek_web", modelId: "deepseek-chat", tosClass: "experimental/web" },
        { providerId: "qwen_web", modelId: "qwen-chat", tosClass: "experimental/web" },
      ],
    });
  });
  const run = () =>
    ctx.router.executeChat({
      jobId: `job-${Math.random()}`, idempotencyKey: null, client: "API", structuredOutput: null,
      conversationId: "combo", chat: { model: "two-web", messages: ask },
    });
  assert.equal((await run()).resolvedProvider, "deepseek_web");
  const second = await run();
  assert.equal(second.resolvedProvider, "qwen_web");
  assert.equal(second.fallbackHops[0].outcome, "skipped_capacity");
});

test("HTTP clients get 429 even when the cap is hit after queueing", async (t) => {
  const ctx = capped(1);
  t.after(ctx.cleanup);
  // Submit late, so the second request queues before the window is full.
  ctx.router.setBrowserDriver(mockDriver(async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    dispatch(args);
    return success("done");
  }));
  const app = createApp({
    config: loadConfig(), store: ctx.store, router: ctx.router, resilience: ctx.router.resilience,
    jobs: new InferenceJobStore(), state: new GatewayState(), startedAtMs: Date.now(),
  });
  registerErrorHandler(app);
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  const post = (text: string) =>
    fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.store.getGatewayApiKeyPlaintext()}` },
      body: JSON.stringify({ model: "deepseek_web/deepseek-chat", messages: [{ role: "user", content: text }] }),
    });
  // Both pass the pre-queue check; the second is refused only at dispatch.
  const responses = await Promise.all([post("one"), post("two")]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 429]);
  assert.ok(responses.find((r) => r.status === 429)!.headers.get("retry-after"));
});
