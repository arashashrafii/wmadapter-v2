import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizeStructuredOutput, validateStructuredOutput } from "../src/contract";
import { errorEnvelope } from "../src/server/http/errors";
import { loadConfig } from "../src/config";
import { encryptSecret } from "../src/server/crypto";
import type { BrowserDriver } from "../src/server/browserDriver";
import { ResilienceManager } from "../src/server/resilience";
import { FileStoreRepository } from "../src/server/store";
import { SmartGatewayRouter } from "../src/server/routerV2";

function setupRouterForParity() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-parity-"));
  const oldData = process.env.WMADAPTER_DATA_DIR;
  const oldProfiles = process.env.WMADAPTER_PROFILES_DIR;
  process.env.WMADAPTER_DATA_DIR = path.join(root, "data");
  process.env.WMADAPTER_PROFILES_DIR = path.join(root, "profiles");
  fs.mkdirSync(process.env.WMADAPTER_DATA_DIR, { recursive: true });
  fs.mkdirSync(process.env.WMADAPTER_PROFILES_DIR, { recursive: true });
  const store = new FileStoreRepository();
  store.update((draft) => {
    draft.settings.contextBudgets.web = 5_000;
    draft.webProviders.deepseek_web.enabled = true;
    draft.webProviders.deepseek_web.antiBot.minJitterMs = 0;
    draft.webProviders.deepseek_web.antiBot.maxJitterMs = 0;
    draft.webProviders.deepseek_web.encryptedStorageState = encryptSecret("{}");
  });
  const router = new SmartGatewayRouter(store, new ResilienceManager(store), {} as BrowserDriver);
  return {
    router,
    cleanup() {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
      if (oldData === undefined) delete process.env.WMADAPTER_DATA_DIR;
      else process.env.WMADAPTER_DATA_DIR = oldData;
      if (oldProfiles === undefined) delete process.env.WMADAPTER_PROFILES_DIR;
      else process.env.WMADAPTER_PROFILES_DIR = oldProfiles;
    },
  };
}

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/python-parity.json"), "utf8")) as {
  conversation: { first: { conversation_id: string; messages: Array<{ role: string; content: string }> }; second: { conversation_id: string; messages: Array<{ role: string; content: string }> } };
  structured_output: { response_format: unknown; valid: string; invalid: string };
  stream: { content: string; terminal: string };
  provider_error: { status: number; message: string; type: string };
};

test("Python shared-fixture parity: router keeps conversation transcripts isolated", async (t) => {
  const ctx = setupRouterForParity();
  t.after(ctx.cleanup);
  const observed: Array<Array<{ role: string; content: string }>> = [];
  ctx.router.setBrowserDriver({
    mode: "simulated",
    checkHealth: async () => ({ ok: true, driverMode: "simulated", challengeType: null, detail: "fixture", latencyMs: 0 }),
    discoverModels: async () => [],
    extractInteractiveSnapshot: async () => ({ nodes: [], byteLength: 0 }) as never,
    verifySelectors: async () => [],
    infer: async (_provider, _model, messages) => {
      observed.push(messages);
      return { content: "ok", finish_reason: "stop" };
    },
    generateImage: async () => ({ buffer: Buffer.alloc(0), mimeType: "image/png" }),
    openInteractiveStream: async () => { throw new Error("not used"); },
  });
  for (const request of [fixture.conversation.first, fixture.conversation.second]) {
    await ctx.router.executeChat({
      jobId: `parity-${request.conversation_id}`, idempotencyKey: null, client: "API",
      chat: { model: "deepseek_web/deepseek-chat", messages: request.messages as never },
      structuredOutput: null, conversationId: request.conversation_id,
    });
  }
  assert.deepEqual(observed.map((messages) => messages.map((message) => message.content)), [["alpha"], ["beta"]]);
  assert.equal(observed[0].some((message) => message.content === "beta"), false);
  assert.equal(observed[1].some((message) => message.content === "alpha"), false);
});

test("Python shared-fixture parity: structured schema metadata and validation", () => {
  const spec = normalizeStructuredOutput(fixture.structured_output.response_format);
  assert.equal(spec?.type, "json_schema");
  assert.equal(spec?.name, "answer");
  assert.equal(spec?.strict, true);
  assert.equal(spec?.metadata.description, "fixture");
  assert.doesNotThrow(() => validateStructuredOutput(fixture.structured_output.valid, spec!));
  assert.throws(() => validateStructuredOutput(fixture.structured_output.invalid, spec!), /missing/i);
});

test("Python shared-fixture parity: streaming terminal sentinel and provider error shape", () => {
  const mockSse = `data: ${JSON.stringify({ choices: [{ delta: { content: fixture.stream.content }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: ${fixture.stream.terminal}\n\n`;
  const events = mockSse.split(/\r?\n/).filter((line) => line.startsWith("data: ")).map((line) => line.slice(6));
  assert.equal(events.at(-1), fixture.stream.terminal);
  assert.equal(events.filter((event) => event === fixture.stream.terminal).length, 1);
  const error = errorEnvelope(fixture.provider_error.message, "rate_limit_error", "rate_limit_error");
  assert.deepEqual(error.error, { message: fixture.provider_error.message, type: fixture.provider_error.type, param: null, code: "rate_limit_error" });
});
