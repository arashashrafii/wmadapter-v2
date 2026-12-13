import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserDriver } from "../src/server/browserDriver";
import { encryptSecret } from "../src/server/crypto";
import { GeminiApiPoolService } from "../src/server/providersV2";
import { ResilienceManager } from "../src/server/resilience";
import { SmartGatewayRouter } from "../src/server/routerV2";
import { currentUsage } from "../src/server/routing/apiQuota";
import { buildMaskedKeyRecord, type DistributionPolicy, FileStoreRepository } from "../src/server/store";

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
  const calls = { api: 0, web: 0 };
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
      return new Response(JSON.stringify({ choices: [{ message: { content: "api" }, finish_reason: "stop" }] }));
    },
  } as never);
  (router as unknown as { geminiService: GeminiApiPoolService }).geminiService = api;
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
  const order = () =>
    router.loadDistributor.selectCandidatesForCategory("fast", "c1").candidates.map((c) => `${c.providerId}::${c.modelId}`);
  const chat = (model: string) =>
    router.executeChat({
      jobId: `job-${Math.random()}`,
      idempotencyKey: null,
      client: "API",
      chat: { model, messages: [{ role: "user", content: "hi" }] } as never,
      structuredOutput: null,
      conversationId: "c1",
    });
  return { store, router, calls, addKey, order, chat };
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
  assert.deepEqual(calls, { api: 1, web: 1 });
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
  assert.deepEqual(calls, { api: 1, web: 2 });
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
