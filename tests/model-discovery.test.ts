import assert from "node:assert/strict";
import test from "node:test";

import { encryptSecret } from "../src/server/crypto";
import { ModelDiscoveryService } from "../src/server/discovery/modelDiscovery";

/* -------------------------------------------------------------------------- */
/* Live vs. cached vs. default catalog observation (issue #8)                 */
/* -------------------------------------------------------------------------- */

type FakeCandidate = {
  id: string;
  displayName: string;
  capabilities: string[];
  source?: "live" | "default" | "cached";
};

function cachedRow(id: string) {
  return {
    id,
    displayName: `${id} (cached)`,
    providerId: "qwen_web",
    capabilities: ["coding"],
    tosRisk: "experimental/web",
    isEnabled: true,
    source: "discovered" as const,
    lastDiscoveredAt: "2026-01-01T00:00:00.000Z",
    stats: {
      requestsLastHour: 0,
      requestsLastHourResetAt: 0,
      requestsToday: 0,
      consecutiveTurns: 0,
      avgLatencyMs: 2400,
    },
  };
}

function makeService(driverModels: FakeCandidate[], cachedRows: ReturnType<typeof cachedRow>[] = []) {
  const state: any = {
    webProviders: { qwen_web: { id: "qwen_web", avgLatencyMs: 2400, models: [] as string[] } },
    discoveredModels: cachedRows,
    categories: {},
    geminiPool: { keys: [], proxy: undefined },
    zaiPool: { keys: [], proxy: undefined },
    customApis: [],
  };
  const store: any = {
    get: () => state,
    update: (fn: (draft: any) => void) => fn(state),
    appendLog: () => {},
  };
  const driver: any = { discoverModels: async () => driverModels };
  const service = new ModelDiscoveryService(store, () => driver);
  return { service, state };
}

test("live+default discovery stamps only live rows as discovered", async () => {
  const { service, state } = makeService([
    { id: "qwen-live", displayName: "Qwen Live", capabilities: ["coding"], source: "live" },
    { id: "qwen-default", displayName: "Qwen Default", capabilities: ["research"], source: "default" },
  ]);

  const result = await service.discoverForProvider("qwen_web");

  assert.equal(result.observation, "live+default");
  assert.equal(result.newlyAddedCount, 2);
  const live = state.discoveredModels.find((m: any) => m.id === "qwen-live");
  const fallback = state.discoveredModels.find((m: any) => m.id === "qwen-default");
  assert.equal(live.source, "discovered");
  assert.equal(typeof live.lastDiscoveredAt, "string");
  assert.ok(live.lastDiscoveredAt.length > 0);
  assert.equal(fallback.source, "builtin");
  assert.equal(fallback.lastDiscoveredAt, null);
});

test("live-only and default-only observations are reported distinctly", async () => {
  const liveRun = makeService([
    { id: "qwen-live", displayName: "Qwen Live", capabilities: ["coding"], source: "live" },
  ]);
  assert.equal((await liveRun.service.discoverForProvider("qwen_web")).observation, "live");

  const defaultRun = makeService([
    { id: "qwen-default", displayName: "Qwen Default", capabilities: ["coding"], source: "default" },
  ]);
  const defaultResult = await defaultRun.service.discoverForProvider("qwen_web");
  assert.equal(defaultResult.observation, "default");
  assert.equal(defaultRun.state.discoveredModels[0].source, "builtin");
  assert.equal(defaultRun.state.discoveredModels[0].lastDiscoveredAt, null);
});

test("persisted defaults remain default across discovery runs", async () => {
  const { service, state } = makeService([
    { id: "qwen-default", displayName: "Qwen Default", capabilities: ["coding"], source: "default" },
  ]);

  assert.equal((await service.discoverForProvider("qwen_web")).observation, "default");
  assert.equal(state.discoveredModels[0].source, "builtin");

  const repeated = await service.discoverForProvider("qwen_web");
  assert.equal(repeated.observation, "default");
  assert.equal(repeated.newlyAddedCount, 0);
  assert.equal(repeated.discovered[0].lastDiscoveredAt, null);
});

test("unlabeled driver candidates are treated as the default catalog", async () => {
  const { service, state } = makeService([
    { id: "qwen-plain", displayName: "Qwen Plain", capabilities: ["coding"] },
  ]);

  const result = await service.discoverForProvider("qwen_web");

  assert.equal(result.observation, "default");
  assert.equal(state.discoveredModels[0].source, "builtin");
  assert.equal(state.discoveredModels[0].lastDiscoveredAt, null);
});

test("without a live observation the cached catalog is returned as cached", async () => {
  const { service, state } = makeService(
    [{ id: "qwen-default", displayName: "Qwen Default", capabilities: ["coding"], source: "default" }],
    [cachedRow("qwen-cached")],
  );

  const result = await service.discoverForProvider("qwen_web");

  assert.equal(result.observation, "cached");
  assert.deepEqual(
    result.discovered.map((m) => m.id),
    ["qwen-cached"],
  );
  assert.equal(result.newlyAddedCount, 0);
  assert.equal(state.discoveredModels.length, 1);
  assert.equal(state.discoveredModels[0].source, "discovered");
  assert.equal(state.discoveredModels[0].lastDiscoveredAt, "2026-01-01T00:00:00.000Z");
});

test("a live observation refreshes a builtin row to discovered with a timestamp", async () => {
  const seed = cachedRow("qwen-seen");
  seed.source = "builtin";
  seed.lastDiscoveredAt = null;
  const { service, state } = makeService(
    [{ id: "qwen-seen", displayName: "Qwen Seen", capabilities: ["coding"], source: "live" }],
    [seed],
  );

  const result = await service.discoverForProvider("qwen_web");

  assert.equal(result.observation, "live");
  assert.equal(state.discoveredModels[0].source, "discovered");
  assert.equal(typeof state.discoveredModels[0].lastDiscoveredAt, "string");
});

test("gemini_api discovery distinguishes fetched models from the fallback catalog", async () => {
  const state: any = {
    webProviders: {},
    discoveredModels: [],
    categories: {},
    geminiPool: {
      keys: [{ status: "ACTIVE", encryptedKey: encryptSecret("test-gemini-key") }],
      proxy: undefined,
    },
    zaiPool: { keys: [], proxy: undefined },
    customApis: [],
  };
  const store: any = {
    get: () => state,
    update: (fn: (draft: any) => void) => fn(state),
    appendLog: () => {},
  };
  const outbound: any = {
    fetch: async () => ({ ok: true, json: async () => ({ data: [{ id: "models/gemini-9-live" }] }) }),
  };
  const service = new ModelDiscoveryService(store, (() => ({})) as any, outbound);

  const result = await service.discoverForProvider("gemini_api");

  assert.equal(result.observation, "live+default");
  const live = state.discoveredModels.find((m: any) => m.id === "gemini-9-live");
  assert.equal(live.source, "discovered");
  assert.equal(typeof live.lastDiscoveredAt, "string");
  const fallback = state.discoveredModels.find((m: any) => m.id === "gemini-4-hydrogen");
  assert.equal(fallback.source, "builtin");
  assert.equal(fallback.lastDiscoveredAt, null);
});
