import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { loadConfig } from "../src/config";
import type { ChatMessage, ProviderResult, ToolCall } from "../src/contract";
import { InferenceJobStore } from "../src/jobs";
import { createApp, registerErrorHandler } from "../src/server/app";
import { GatewayState } from "../src/state";
import { encryptSecret } from "../src/server/crypto";
import { DomDriftError, ResilienceManager } from "../src/server/resilience";
import { FileStoreRepository } from "../src/server/store";
import type { BrowserDriver } from "../src/server/browserDriver";
import { SmartGatewayRouter } from "../src/server/routerV2";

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
    infer: async (...args) => {
      (args[6] as { beforeDispatch?: () => void } | undefined)?.beforeDispatch?.();
      return infer(...args);
    },
    generateImage: async () => ({ buffer: Buffer.alloc(0), mimeType: "image/png" }),
    openInteractiveStream: async () => { throw new Error("not used"); },
  };
}

const success = (content: string): ProviderResult => ({ content, finish_reason: "stop" });

test("router passes exact whole-block-budgeted prompt text to mock driver", async () => {
  const run = async (webBudget: number) => {
    const ctx = setupRouter(webBudget);
    const observed: string[] = [];
    ctx.router.setBrowserDriver(mockDriver(async (...args) => {
      observed.push((args[6] as { promptText?: string } | undefined)?.promptText ?? "");
      return success("done");
    }));
    try {
      const longHistory = "H".repeat(2_000);
      await execute(ctx.router, [{ role: "user", content: longHistory }, { role: "user", content: "final question" }]);
      return { observed, longHistory };
    } finally {
      ctx.cleanup();
    }
  };

  const enough = await run(5_000);
  assert.equal(enough.observed.length, 1);
  assert.ok(enough.observed[0].includes(enough.longHistory), "2000-character history must be sent in full");
  assert.ok(!enough.observed[0].includes("truncated"));

  const small = await run(100);
  assert.equal(small.observed.length, 1);
  assert.ok(!small.observed[0].includes("H".repeat(100)), "history should be dropped whole");
  assert.ok(small.observed[0].includes("final question"));
});

test("healed DOM retry reuses exact prompt and declared tool allowlist", async () => {
  const ctx = setupRouter(5_000);
  const prompts: string[] = [];
  const tool = {
    type: "function",
    function: { name: "lookup", parameters: { type: "object", properties: { query: { type: "string" } } } },
  };
  let attempts = 0;
  ctx.router.setBrowserDriver(mockDriver(async (...args) => {
    attempts += 1;
    prompts.push((args[6] as { promptText?: string } | undefined)?.promptText ?? "");
    if (attempts === 1) throw new DomDriftError("deepseek_web", "promptInput", ["textarea"], "mock drift");
    return success('<tool_call>{"name":"lookup","arguments":{"query":"weather"}}</tool_call>');
  }));
  const verify = ctx.router.getBrowserDriver().verifySelectors;
  (ctx.router as unknown as { selectorHealer: { healProviderSelectors: (...args: unknown[]) => Promise<unknown> } }).selectorHealer.healProviderSelectors = async () => ({
    applied: true,
    usedModel: "test",
    proposal: { id: "p1" },
  });
  void verify;

  try {
    const result = await execute(ctx.router, [{ role: "user", content: "look up the weather" }], [tool]);
    assert.equal(attempts, 2);
    assert.equal(prompts[1], prompts[0], "retry must receive byte-for-byte identical promptText");
    assert.equal(result.result.finish_reason, "tool_calls");
    assert.equal(result.result.tool_calls?.length, 1);
    assert.equal(result.result.tool_calls?.[0].function.name, "lookup");
  } finally {
    ctx.cleanup();
  }
});

test("required web prompt budget failure returns 400 before mock driver invocation", async () => {
  const ctx = setupRouter(10);
  let calls = 0;
  ctx.router.setBrowserDriver(mockDriver(async () => {
    calls += 1;
    return success("unexpected");
  }));
  try {
    await assert.rejects(
      execute(ctx.router, [{ role: "system", content: "required directive" }, { role: "user", content: "required question" }]),
      (error: unknown) => {
        assert.equal((error as { statusCode?: number }).statusCode, 400);
        return true;
      },
    );
    assert.equal(calls, 0);
  } finally {
    ctx.cleanup();
  }
});

test("web tool calls and results round-trip through chat completions", async (t) => {
  const ctx = setupRouter(5_000);
  t.after(ctx.cleanup);
  const observed: ChatMessage[][] = [];
  const prompts: string[] = [];
  const expectedCalls = [
    { name: "lookup", arguments: { query: "first" } },
    { name: "lookup", arguments: { query: "second" } },
  ];
  const marker = (index: number) => `<tool_call>${JSON.stringify(expectedCalls[index])}</tool_call>`;
  ctx.router.setBrowserDriver(mockDriver(async (_cfg, _model, rawMessages, ...options) => {
    prompts.push((options[3] as { promptText?: string })?.promptText ?? "");
    const messages = rawMessages as ChatMessage[];
    observed.push(messages);
    return success(messages.some((m) => m.role === "tool")
      ? "Results received."
      : `Before.\n${marker(0)}\nBetween.\n${marker(1)}\nAfter.`);
  }));
  const app = createApp({
    config: loadConfig(), store: ctx.store, router: ctx.router, resilience: ctx.router.resilience,
    jobs: new InferenceJobStore(), state: new GatewayState(), startedAtMs: Date.now(),
  });
  registerErrorHandler(app);
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const tools = [{ type: "function", function: { name: "lookup" } }];
  const user = { role: "user", content: "Find the first and second items." };
  const post = (messages: ChatMessage[], stream = false) =>
    fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ctx.store.getGatewayApiKeyPlaintext()}` },
      body: JSON.stringify({ model: "deepseek_web/deepseek-chat", messages, tools, stream }),
    });
  function checkOutput(content: string, calls: ToolCall[], finish: unknown) {
    assert.equal(content, "Before.\n\nBetween.\n\nAfter.");
    assert.equal(finish, "tool_calls");
    assert.deepEqual(calls.map((call) => ({
      name: call.function.name, arguments: JSON.parse(call.function.arguments),
    })), expectedCalls);
    for (const call of calls) {
      assert.equal(call.type, "function");
      assert.equal(typeof call.id, "string");
      assert.ok(call.id.trim());
    }
    assert.equal(new Set(calls.map((call) => call.id)).size, 2);
  }

  const json = await post([user]);
  assert.equal(json.status, 200);
  const [choice] = (await json.json()).choices;
  const assistant = choice.message as ChatMessage & { tool_calls: ToolCall[]; content: string };
  checkOutput(assistant.content, assistant.tool_calls, choice.finish_reason);

  await t.test("SSE reconstructs text and calls by index", async () => {
    const response = await post([user], true);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
    const events = (await response.text()).split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    assert.equal(events.pop(), "[DONE]");
    let content = "";
    const finishes: string[] = [];
    const calls: ToolCall[] = [];
    for (const event of events) {
      const [{ delta, finish_reason }] = JSON.parse(event).choices;
      content += delta.content ?? "";
      if (finish_reason !== null) finishes.push(finish_reason);
      for (const part of delta.tool_calls ?? []) {
        assert.ok(part.index === 0 || part.index === 1);
        const call = calls[part.index] ??= { id: "", type: part.type, function: { name: "", arguments: "" } };
        call.id += part.id ?? "";
        if (part.type) call.type = part.type;
        call.function.name += part.function?.name ?? "";
        call.function.arguments += part.function?.arguments ?? "";
      }
    }
    assert.equal(finishes.length, 1);
    checkOutput(content, calls, finishes[0]);
  });

  const [first, second] = assistant.tool_calls.map(({ id }, index) => ({
    role: "tool", tool_call_id: id, content: `Result ${index + 1}`,
  }));
  await t.test("reversed results reach the browser in input order", async () => {
    const response = await post([user, assistant, second, first]);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).choices[0].message.content, "Results received.");
    const prompt = prompts.at(-1) ?? "";
    for (const [index, result] of [first, second].entries()) {
      const id = `[tool_call_id=${JSON.stringify(result.tool_call_id)}]`;
      assert.ok(prompt.includes(`lookup(${JSON.stringify(expectedCalls[index].arguments)}) ${id}`));
      assert.ok(prompt.includes(`Tool result: ${id} ${result.content}`));
    }
    assert.deepEqual(observed.at(-1)?.filter((m) => m.role === "tool"), [second, first]);
  });
  const invalidCases: Array<[string, ChatMessage[], RegExp]> = [
    ["duplicate", [first, first], /tool_call_id must match/],
    ["unknown", [first, { ...second, tool_call_id: "unknown" }], /tool_call_id must match/],
    ["missing", [first, { role: "tool", content: second.content }], /tool_call_id must match/],
    ["incomplete", [first], /Missing tool results/],
  ];
  for (const [label, results, message] of invalidCases) {
    await t.test(`rejects ${label} tool results before browser inference`, async () => {
      const before = observed.length;
      const response = await post([user, assistant, ...results]);
      assert.equal(response.status, 400);
      assert.match((await response.json()).error.message, message);
      assert.equal(observed.length, before);
    });
  }
});

test("web budget does not change the native API payload", async (t) => {
  const ctx = setupRouter(1);
  t.after(ctx.cleanup);
  const messages = [
    { role: "system", content: "Keep this directive." },
    { role: "user", content: "History ".repeat(100) },
    { role: "user", content: "Look up a fixture." },
  ];
  const tools = [{ type: "function" as const, function: { name: "lookup", parameters: { type: "object" } } }];
  let outbound: unknown;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    outbound = JSON.parse(Buffer.concat(chunks).toString());
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }));
  }).listen(0, "127.0.0.1");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  ctx.store.update((draft) => {
    draft.customApis.push({
      id: "native-fixture", name: "Native fixture", enabled: true, models: ["fixture-model"],
      baseUrl: `http://127.0.0.1:${address.port}/v1`, encryptedApiKey: encryptSecret("fixture-api-key"), maskedKey: "fixture…",
      requestsToday: 0, avgLatencyMs: 0,
    });
  });
  const result = await ctx.router.executeChat({
    jobId: "native-fixture", idempotencyKey: null, client: "API", structuredOutput: null,
    conversationId: "native-fixture",
    chat: { model: "native-fixture/fixture-model", messages, tools, tool_choice: "none" },
  });
  assert.equal(result.result.content, "ok");
  assert.deepEqual(outbound, { model: "fixture-model", messages, tools, tool_choice: "none", stream: false });
  assert.equal(ctx.router.webDispatchLimiter.usage("native-fixture"), 0,
    "API-key custom providers must not consume browser dispatch capacity");
  assert.equal(ctx.router.webDispatchLimiter.usage("deepseek_web"), 0,
    "an API-key provider request must not be recorded as a browser submission");
});

test("the actual post-tool repair submission consumes web dispatch capacity", async (t) => {
  const ctx = setupRouter(12_000);
  t.after(ctx.cleanup);
  ctx.store.update((draft) => { draft.settings.webDispatchesPerMinute = 1; });
  let submissions = 0;
  ctx.router.setBrowserDriver(mockDriver(async () => {
    submissions++;
    return { content: "", finish_reason: "stop", submissionConfirmed: true };
  }));
  const messages: ChatMessage[] = [
    { role: "user", content: "Find the result." },
    { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call-1", content: "42" },
  ];
  await assert.rejects(execute(ctx.router, messages, [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }]),
    /Web dispatch capacity exhausted/);
  assert.equal(submissions, 1, "the repair was blocked before a second browser dispatch");
  assert.equal(ctx.router.webDispatchLimiter.usage("deepseek_web"), 1);
});

test("a cancelled request queued behind the same profile is checked before dispatch", async (t) => {
  const ctx = setupRouter(5_000);
  t.after(ctx.cleanup);
  const limiter = ctx.router.webDispatchLimiter;
  const provider = ctx.store.get().webProviders.deepseek_web;
  let releaseFirst!: () => void;
  let firstStarted!: () => void;
  const gate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const started = new Promise<void>((resolve) => { firstStarted = resolve; });
  const first = ctx.router.resilience.enqueueWebTurn(provider.id, provider.antiBot, async () => {
    firstStarted();
    await gate;
  });
  await started;

  let cancelled = false;
  let submissions = 0;
  const queued = ctx.router.resilience.enqueueWebTurn(provider.id, provider.antiBot, () =>
    limiter.dispatch(provider.id, 12, () => cancelled, async () => { submissions++; }),
  );
  cancelled = true;
  releaseFirst();
  await first;
  await assert.rejects(queued, /cancelled before web provider dispatch/);
  assert.equal(submissions, 0);
  assert.equal(limiter.usage(provider.id), 0);
});

test("cancellation while waiting in PlaywrightDriver profile queue consumes no web capacity", async (t) => {
  const ctx = setupRouter(5_000);
  t.after(ctx.cleanup);
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const { HttpError } = await import("../src/validation");
  const driver = new PlaywrightDriver() as BrowserDriver & Record<string, any>;
  ctx.router.setBrowserDriver(driver);
  const cfg = ctx.store.get().webProviders.deepseek_web;
  let releaseActive!: () => void;
  let activeStarted!: () => void;
  let queuedInferStarted!: () => void;
  const activeGate = new Promise<void>((resolve) => { releaseActive = resolve; });
  const activeSignal = new Promise<void>((resolve) => { activeStarted = resolve; });
  const queuedSignal = new Promise<void>((resolve) => { queuedInferStarted = resolve; });
  let runCount = 0;
  let submissions = 0;
  driver.runChatTurn = async (...args: unknown[]) => {
    runCount++;
    if (runCount === 1) {
      activeStarted();
      await activeGate;
      return success("active chat finished");
    }
    const options = args[6] as { beforeDispatch?: () => void } | undefined;
    options?.beforeDispatch?.();
    submissions++;
    return success("queued chat dispatched");
  };
  const originalInfer = driver.infer.bind(driver);
  driver.infer = ((...args: Parameters<BrowserDriver["infer"]>) => {
    if (args[6]?.promptText?.includes("queued profile cancellation")) queuedInferStarted();
    return originalInfer(...args);
  }) as BrowserDriver["infer"];

  const activeChat = driver.infer(cfg, "deepseek-chat", [{ role: "user", content: "occupy profile" }], null);
  await activeSignal;
  const before = ctx.router.webDispatchLimiter.usage(cfg.id);
  const queuedChat = ctx.router.executeChat({
    jobId: "queued-profile-cancel",
    idempotencyKey: null,
    client: "API",
    chat: { model: "deepseek_web/deepseek-chat", messages: [{ role: "user", content: "queued profile cancellation" }] } as never,
    structuredOutput: null,
    conversationId: "queued-profile-cancel",
  });
  await queuedSignal;
  ctx.router.cancelJob("queued-profile-cancel");
  assert.equal(ctx.router.webDispatchLimiter.usage(cfg.id), before, "queued request must not consume capacity before profile ownership");
  releaseActive();
  await activeChat;
  await assert.rejects(queuedChat, (error: unknown) => error instanceof HttpError && /cancelled before web provider dispatch/.test(error.message));
  assert.equal(submissions, 0, "cancelled profile-queued request must not submit to the provider");
  assert.equal(ctx.router.webDispatchLimiter.usage(cfg.id), before);
});

test("combos using removed Qwen image generation models are not advertised", (t) => {
  const ctx = setupRouter(12_000);
  t.after(ctx.cleanup);
  ctx.store.update((draft) => {
    draft.combos.push({
      id: "legacy-image-combo", alias: "legacy/image", description: "old media combo", strategy: "priority_fallback",
      allowExperimentalWeb: true, enabled: true, steps: [{ id: "image-step", providerId: "qwen_web", providerName: "Qwen Web",
        modelId: "qwen-image-3.0", tosClass: "experimental/web" }], requestsToday: 0, avgLatencyMs: 0,
    });
  });
  assert.ok(!ctx.router.getAvailableModels().some((model) => model.id === "legacy/image"));
});
