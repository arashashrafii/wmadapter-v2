import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { loadConfig } from "../src/config";
import { StubWebProvider } from "../src/providers";
import { InferenceJobStore } from "../src/jobs";
import { createApp, registerErrorHandler } from "../src/server/app";
import { SimulatedBrowserDriver } from "../src/server/browserDriver";
import { ResilienceManager } from "../src/server/resilience";
import { SmartGatewayRouter } from "../src/server/routerV2";
import { FileStoreRepository } from "../src/server/store";
import { GatewayState } from "../src/state";

async function gateway(simulateMedia: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-media-"));
  const env = { data: process.env.WMADAPTER_DATA_DIR, profiles: process.env.WMADAPTER_PROFILES_DIR };
  process.env.WMADAPTER_DATA_DIR = path.join(root, "data");
  process.env.WMADAPTER_PROFILES_DIR = path.join(root, "profiles");
  fs.mkdirSync(process.env.WMADAPTER_DATA_DIR);
  fs.mkdirSync(process.env.WMADAPTER_PROFILES_DIR);
  const store = new FileStoreRepository();
  store.update((draft) => {
    draft.webProviders.qwen_web.enabled = true;
    draft.webProviders.qwen_web.antiBot.minJitterMs = 0;
    draft.webProviders.qwen_web.antiBot.maxJitterMs = 0;
  });
  const resilience = new ResilienceManager(store);
  const router = new SmartGatewayRouter(store, resilience, new SimulatedBrowserDriver({ simulateMedia }));
  const app = createApp({
    config: loadConfig(), store, resilience, router,
    jobs: new InferenceJobStore(), state: new GatewayState(), startedAtMs: Date.now(),
  });
  registerErrorHandler(app);
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const call = async (route: string, body?: unknown, method = body ? "POST" : "GET") => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${store.getGatewayApiKeyPlaintext()}` },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  const models = async () => (await call("/v1/models")).body.data.map((m: { id: string }) => m.id) as string[];
  const cleanup = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    if (env.data === undefined) delete process.env.WMADAPTER_DATA_DIR;
    else process.env.WMADAPTER_DATA_DIR = env.data;
    if (env.profiles === undefined) delete process.env.WMADAPTER_PROFILES_DIR;
    else process.env.WMADAPTER_PROFILES_DIR = env.profiles;
  };
  return { call, models, resilience, cleanup };
}

const image = { model: "qwen-image-3.0", prompt: "Server rack" };
const chat = (model: string) => ({ model, messages: [{ role: "user", content: "a lantern" }] });

test("without live generation, image models are hidden and requests return 501", async (t) => {
  const ctx = await gateway(false);
  t.after(ctx.cleanup);
  const models = await ctx.models();
  assert.ok(!models.includes("qwen-image-3.0"));
  assert.ok(!models.includes("auto/image_gen"));
  assert.ok(models.includes("qwen3.8-omni-flash"), "vision models stay listed");
  for (const request of [
    ctx.call("/v1/images", image),
    ctx.call("/v1/images/generations", image),
    ctx.call("/v1/chat/completions", chat("qwen-image-3.0")),
    ctx.call("/v1/chat/completions", chat("auto/image_gen")),
  ]) {
    const response = await request;
    assert.equal(response.status, 501);
    assert.equal(response.body.error.code, "image_generation_not_supported");
  }
  const snapshot = ctx.resilience.getSnapshot("qwen_web", true, true);
  assert.equal(snapshot.circuitBreaker.failureCount, 0);
});

test("image editing and video return explicit 501 errors", async (t) => {
  const ctx = await gateway(false);
  t.after(ctx.cleanup);
  const edit = await ctx.call("/v1/images/edits", { model: "qwen-chat", prompt: "x", image: "data:," });
  assert.equal(edit.status, 501);
  assert.equal(edit.body.error.code, "image_editing_not_supported");
  for (const request of [
    ctx.call("/v1/videos", { model: "qwen-chat", prompt: "x" }),
    ctx.call("/v1/videos/abc"),
    ctx.call("/v1/videos/abc/content"),
    ctx.call("/v1/videos/abc", undefined, "DELETE"),
  ]) {
    const response = await request;
    assert.equal(response.status, 501);
    assert.equal(response.body.error.code, "video_generation_not_supported");
  }
});

test("image input stays a separate 400, not a generation error", async (t) => {
  const ctx = await gateway(false);
  t.after(ctx.cleanup);
  const response = await ctx.call("/v1/chat/completions", {
    model: "qwen3.8-omni-flash",
    messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }],
  });
  assert.equal(response.status, 400);
});

test("legacy stub provider never advertises or returns simulated image output", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-media-stub-"));
  const env = { data: process.env.WMADAPTER_DATA_DIR, profiles: process.env.WMADAPTER_PROFILES_DIR };
  process.env.WMADAPTER_DATA_DIR = path.join(root, "data");
  process.env.WMADAPTER_PROFILES_DIR = path.join(root, "profiles");
  fs.mkdirSync(process.env.WMADAPTER_DATA_DIR);
  fs.mkdirSync(process.env.WMADAPTER_PROFILES_DIR);
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (env.data === undefined) delete process.env.WMADAPTER_DATA_DIR;
    else process.env.WMADAPTER_DATA_DIR = env.data;
    if (env.profiles === undefined) delete process.env.WMADAPTER_PROFILES_DIR;
    else process.env.WMADAPTER_PROFILES_DIR = env.profiles;
  });
  for (const name of ["qwen", "deepseek"] as const) {
    const stub = new StubWebProvider(name, loadConfig());
    assert.equal(stub.capabilitiesForModel("qwen-image-3.0").image_generation, false);
    await assert.rejects(stub.generateImage(), /image_generation_unavailable/);
  }
});

test("an explicitly simulated test can still generate a placeholder", async (t) => {
  const ctx = await gateway(true);
  t.after(ctx.cleanup);
  assert.ok((await ctx.models()).includes("qwen-image-3.0"));
  const response = await ctx.call("/v1/images/generations", image);
  assert.equal(response.status, 200);
  assert.ok(response.body.data[0].b64_json);
});
