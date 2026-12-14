import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserDriver } from "../src/server/browserDriver";
import { encryptSecret } from "../src/server/crypto";
import { GeminiApiPoolService, ZAiApiPoolService } from "../src/server/providersV2";
import { ResilienceManager } from "../src/server/resilience";
import { SmartGatewayRouter } from "../src/server/routerV2";
import { currentUsage } from "../src/server/routing/apiQuota";
import {
  buildMaskedKeyRecord,
  type DistributionPolicy,
  FileStoreRepository,
  type TaskCategory,
} from "../src/server/store";

const FREE = "gemini_api::gemini-3.8-flash";
const WEB = "deepseek_web::deepseek-chat";

function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-api-priority-"));
  const previous = { data: process.env.WMADAPTER_DATA_DIR, profiles: process.env.WMADAPTER_PROFILES_DIR };
  process.env.WMADAPTER_DATA_DIR = path.join(root, "data");
  process.env.WMADAPTER_PROFILES_DIR = path.join(root, "profiles");
  fs.mkdirSync(process.env.WMADAPTER_DATA_DIR, { recursive: true });
  fs.mkdirSync(process.env.WMADAPTER_PROFILES_DIR, { recursive: true });
  const store = new FileStoreRepository();
  store.update((draft) => {
    draft.webProviders.deepseek_web.enabled = true;
    draft.webProviders.deepseek_web.antiBot.minJitterMs = 0;
    draft.webProviders.deepseek_web.antiBot.maxJitterMs = 0;
    draft.webProviders.deepseek_web.encryptedStorageState = encryptSecret("{}");
    draft.categories.fast.modelKeys = [WEB, FREE];
  });
  const calls = { api: 0, zai: 0, web: 0 };
  const apiState = { fail: false, fail429: false };
  const zaiState = { fail429: false };
  const driver = {
    mode: "simulated",
    infer: async () => {
      calls.web += 1;
      return { content: "web", finish_reason: "stop", usage: null };
    },
  } as unknown as BrowserDriver;
  const resilience = new ResilienceManager(store);
  const router = new SmartGatewayRouter(store, resilience, driver);
  const api = new GeminiApiPoolService({
    fetch: async () => {
      calls.api += 1;
      if (apiState.fail429) return new Response("RESOURCE_EXHAUSTED", { status: 429 });
      if (apiState.fail) return new Response("mock upstream down", { status: 500 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "api" }, finish_reason: "stop" }] }));
    },
  } as never);
  (router as unknown as { geminiService: GeminiApiPoolService }).geminiService = api;
  const zaiApi = new ZAiApiPoolService({
    fetch: async () => {
      calls.zai += 1;
      if (zaiState.fail429) return new Response("RATE_LIMIT", { status: 429 });
      return new Response(JSON.stringify({ choices: [{ message: { content: "zai" }, finish_reason: "stop" }] }));
    },
  } as never);
  (router as unknown as { zaiService: ZAiApiPoolService }).zaiService = zaiApi;
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    for (const [name, value] of [["WMADAPTER_DATA_DIR", previous.data], ["WMADAPTER_PROFILES_DIR", previous.profiles]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const addKey = (rpm = 10, rpd = 100) =>
    store.update((draft) => {
      const key = buildMaskedKeyRecord(`p${draft.geminiPool.keys.length}`, "test-key-0000000000", rpm, rpd);
      key.id = `k${draft.geminiPool.keys.length}`;
      draft.geminiPool.keys.push(key);
    });
  const order = (category: TaskCategory = "fast") =>
    router.loadDistributor
      .selectCandidatesForCategory(category, "c1")
      .candidates.map((c) => `${c.providerId}::${c.modelId}`);
  const chat = (model: string) =>
    router.executeChat({
      jobId: `job-${Math.random()}`,
      idempotencyKey: null,
      client: "API",
      chat: { model, messages: [{ role: "user", content: "hi" }] } as never,
      structuredOutput: null,
      conversationId: "c1",
    });
  return { store, router, resilience, calls, apiState, zaiState, addKey, order, chat };
}

for (const policy of ["least-loaded", "round-robin", "sticky-spillover", "api-first-then-web"] as DistributionPolicy[]) {
  test(`auto routing tries a free API model first under ${policy}`, (t) => {
    const { store, addKey, order } = setup(t);
    addKey();
    store.update((draft) => {
      draft.categories.fast.policy = policy;
      // Make the API model look busier than the web model.
      for (const m of draft.discoveredModels) {
        if (m.providerId === "gemini_api") {
          m.stats.requestsLastHour = 50;
          m.stats.requestsLastHourResetAt = Date.now();
        }
      }
    });
    for (let turn = 0; turn < 3; turn++) assert.deepEqual(order(), [FREE, WEB]);
  });
}

test("a sticky web pin yields to a free API that becomes available", (t) => {
  const { store, addKey, order } = setup(t);
  store.update((draft) => void (draft.categories.fast.policy = "sticky-spillover"));
  assert.deepEqual(order(), [WEB]);
  addKey();
  assert.deepEqual(order(), [FREE, WEB]);
});

test("custom APIs and pool models outside the free list get no priority", (t) => {
  const { store, addKey, order } = setup(t);
  addKey();
  store.update((draft) => {
    const paid = structuredClone(draft.discoveredModels.find((m) => m.providerId === "gemini_api")!);
    paid.id = "gemini-paid-model";
    draft.discoveredModels.push(paid);
    draft.geminiPool.keys[0].assignedModels = [];
    draft.categories.fast.modelKeys = ["gemini_api::gemini-paid-model", FREE];
  });
  assert.deepEqual(order(), [FREE, "gemini_api::gemini-paid-model"]);
});

test("auto falls back when configured quota is spent and returns when the window ends", async (t) => {
  const { store, calls, addKey, order, chat } = setup(t);
  addKey(1, 100);
  assert.equal((await chat("auto/fast")).resolvedProvider, "gemini_api");
  assert.deepEqual(order(), [WEB]);
  assert.equal((await chat("auto/fast")).resolvedProvider, "deepseek_web");
  assert.deepEqual(calls, { api: 1, zai: 0, web: 1 });
  store.update((draft) => void (draft.geminiPool.keys[0].rpmWindowStartedAt = Date.now() - 61_000));
  assert.deepEqual(order(), [FREE, WEB]);
});

test("daily quota, cooldown, disabled keys and unassigned models all remove the API route", (t) => {
  const { store, addKey, order } = setup(t);
  addKey(10, 1);
  const key = (change: (k: ReturnType<typeof buildMaskedKeyRecord>) => void) =>
    store.update((draft) => change(draft.geminiPool.keys[0]));
  key((k) => Object.assign(k, { rpdUsed: 1, rpdWindowStartedAt: Date.now() }));
  assert.deepEqual(order(), [WEB]);
  key((k) => Object.assign(k, { rpdWindowStartedAt: Date.now() - 86_400_001 }));
  assert.deepEqual(order(), [FREE, WEB]);
  key((k) => Object.assign(k, { status: "COOLDOWN", cooldownUntilMs: Date.now() + 60_000 }));
  assert.deepEqual(order(), [WEB]);
  key((k) => Object.assign(k, { status: "DISABLED", cooldownUntilMs: 0 }));
  assert.deepEqual(order(), [WEB]);
  key((k) => Object.assign(k, { status: "ACTIVE", assignedModels: ["another-model"] }));
  assert.deepEqual(order(), [WEB]);
});

test("explicit models and combos are not redirected or blocked by local quota", async (t) => {
  const { store, calls, addKey, chat } = setup(t);
  addKey(0, 0);
  assert.equal((await chat("deepseek_web/deepseek-chat")).resolvedProvider, "deepseek_web");
  assert.equal((await chat("gemini_api/gemini-3.8-flash")).resolvedProvider, "gemini_api");
  store.update((draft) => {
    draft.geminiPool.keys[0].rpmLimit = 10;
    draft.geminiPool.keys[0].rpdLimit = 10;
    draft.combos[0].enabled = true;
    draft.combos[0].strategy = "priority_fallback";
    draft.combos[0].allowExperimentalWeb = true;
    draft.combos[0].steps = [
      { providerId: "deepseek_web", modelId: "deepseek-chat", tosClass: "experimental/web" },
      { providerId: "gemini_api", modelId: "gemini-3.8-flash", tosClass: "safe" },
    ] as never;
  });
  assert.equal((await chat(store.get().combos[0].alias)).resolvedProvider, "deepseek_web");
  assert.deepEqual(calls, { api: 1, zai: 0, web: 2 });
});

test("an open circuit breaker removes the free API route until it is reset", async (t) => {
  const { store, resilience, calls, addKey, order, chat } = setup(t);
  addKey();
  assert.deepEqual(order(), [FREE, WEB]);
  const threshold = store.get().settings.failureThreshold;
  for (let i = 0; i < threshold; i++) resilience.recordFailure("gemini_api", "mock outage");
  assert.deepEqual(order(), [WEB]);
  assert.equal((await chat("auto/fast")).resolvedProvider, "deepseek_web");
  assert.equal(calls.api, 0);
  resilience.resetBreaker("gemini_api");
  assert.deepEqual(order(), [FREE, WEB]);
});

test("free priority follows category capability: fast-only free models are not reasoning candidates", (t) => {
  const { store, addKey, order } = setup(t);
  addKey();
  const caps = (id: string) =>
    store.get().discoveredModels.find((m) => m.providerId === "gemini_api" && m.id === id)?.capabilities;
  // The default reasoning bucket is seeded from model capabilities.
  assert.ok(caps("gemini-4-hydrogen")?.includes("reasoning"));
  assert.ok(!caps("gemini-3.8-flash")?.includes("reasoning"));
  assert.ok(!caps("gemini-3.5-flash-lite")?.includes("reasoning"));
  const reasoning = order("reasoning");
  assert.equal(reasoning[0], "gemini_api::gemini-4-hydrogen");
  assert.ok(!reasoning.includes(FREE));
  assert.ok(!reasoning.includes("gemini_api::gemini-3.5-flash-lite"));
});

test("grounded research preference still beats the free API priority", (t) => {
  const { store, addKey, order } = setup(t);
  addKey();
  store.update((draft) => {
    draft.webProviders.ai_studio_web.enabled = true;
    draft.webProviders.ai_studio_web.encryptedStorageState = encryptSecret("{}");
    draft.categories.research.modelKeys = [FREE, "ai_studio_web::gemini-3.8-flash-web"];
    draft.categories.research.preferGroundedSearch = true;
  });
  assert.deepEqual(order("research"), ["ai_studio_web::gemini-3.8-flash-web", FREE]);
});

test("Z.ai free models get the same priority and quota fallback", async (t) => {
  const { store, calls, order, chat } = setup(t);
  store.update((draft) => {
    const key = buildMaskedKeyRecord("z1", "test-key-0000000000", 1, 100, ["glm-4.7-flash"]);
    key.id = "zk1";
    draft.zaiPool.keys.push(key);
    draft.categories.fast.modelKeys = [WEB, "z_ai_api::glm-4.7-flash"];
  });
  assert.deepEqual(order(), ["z_ai_api::glm-4.7-flash", WEB]);
  assert.equal((await chat("auto/fast")).resolvedProvider, "z_ai_api");
  // The single configured rpm was counted at dispatch, so the next auto
  // request falls back to the web candidate without calling Z.ai again.
  assert.deepEqual(order(), [WEB]);
  assert.equal((await chat("auto/fast")).resolvedProvider, "deepseek_web");
  assert.deepEqual(calls, { api: 0, zai: 1, web: 1 });
});

test("a failing free API dispatch falls back to the next candidate and still counts at dispatch", async (t) => {
  const { store, calls, apiState, addKey, chat } = setup(t);
  addKey(10, 100);
  apiState.fail = true;
  const res = await chat("auto/fast");
  assert.equal(res.resolvedProvider, "deepseek_web");
  assert.deepEqual(calls, { api: 1, zai: 0, web: 1 });
  assert.ok(
    res.fallbackHops.some(
      (h) => h.providerId === "gemini_api" && (h.outcome === "failed_error" || h.outcome === "failed_429"),
    ),
  );
  const used = currentUsage(store.get().geminiPool.keys[0]);
  assert.equal(used.rpmUsed, 1);
  assert.equal(used.rpdUsed, 1);
});

test("the pool uses a key with quota left and drops stale counters", async (t) => {
  const { store, addKey, chat } = setup(t);
  addKey(10, 1);
  addKey(10, 100);
  // Counters stored before windows existed have no start time and are ignored.
  store.update((draft) => void Object.assign(draft.geminiPool.keys[1], { rpdUsed: 5000 }));
  for (let i = 0; i < 4; i++) await chat("auto/fast");
  const [first, second] = store.get().geminiPool.keys;
  assert.equal(currentUsage(first).rpdUsed, 1);
  assert.equal(currentUsage(second).rpdUsed, 3);
});

test("auto path rechecks quota after a Gemini 429 and never dispatches to a key with spent daily quota", async (t) => {
  const { store, calls, apiState, addKey, chat } = setup(t);
  addKey(10, 100); // k0: has quota, will be picked first and answer 429
  addKey(10, 1); // k1: daily quota already spent
  store.update((draft) => {
    const spent = draft.geminiPool.keys[1];
    spent.rpdUsed = spent.rpdLimit;
    spent.rpdWindowStartedAt = Date.now();
  });
  apiState.fail429 = true;
  const res = await chat("auto/fast");
  // Exactly one request went to the Gemini pool: the 429 on k0 must not
  // rotate onward to k1, which local accounting already knows is spent.
  assert.equal(calls.api, 1);
  assert.equal(res.resolvedProvider, "deepseek_web");
  assert.deepEqual(calls, { api: 1, zai: 0, web: 1 });
  assert.ok(
    res.fallbackHops.some(
      (h) => h.providerId === "gemini_api" && (h.outcome === "failed_429" || h.outcome === "failed_error"),
    ),
  );
  // The spent key was never dispatched to or charged.
  assert.equal(currentUsage(store.get().geminiPool.keys[1]).rpdUsed, 1);
});

test("auto path rechecks quota after a Z.ai 429 and never dispatches to a key with spent minute quota", async (t) => {
  const { store, calls, zaiState, chat } = setup(t);
  store.update((draft) => {
    const fresh = buildMaskedKeyRecord("z-first", "test-key-0000000000", 10, 100, ["glm-4.7-flash"]);
    fresh.id = "zk-first";
    const spent = buildMaskedKeyRecord("z-spent", "test-key-1111111111", 1, 100, ["glm-4.7-flash"]);
    spent.id = "zk-spent";
    spent.rpmUsed = spent.rpmLimit;
    spent.rpmWindowStartedAt = Date.now();
    draft.zaiPool.keys.push(fresh, spent);
    draft.categories.fast.modelKeys = [WEB, "z_ai_api::glm-4.7-flash"];
  });
  zaiState.fail429 = true;
  const res = await chat("auto/fast");
  // Exactly one request went to the Z.ai pool: after the 429 on the first
  // key, the minute-spent second key must be skipped, not dispatched to.
  assert.equal(calls.zai, 1);
  assert.equal(res.resolvedProvider, "deepseek_web");
  assert.deepEqual(calls, { api: 0, zai: 1, web: 1 });
  assert.ok(
    res.fallbackHops.some(
      (h) => h.providerId === "z_ai_api" && (h.outcome === "failed_429" || h.outcome === "failed_error"),
    ),
  );
  // The spent key was never dispatched to or charged.
  assert.equal(currentUsage(store.get().zaiPool.keys[1]).rpmUsed, 1);
});
