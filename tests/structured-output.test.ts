/**
 * Issue #44 (WM-07 follow-up): structured output on web providers.
 * - so-instruction: the web prompt asks for valid JSON (with the schema shape).
 * - so-repair: invalid output gets exactly one repair resend carrying the
 *   validation feedback; success returns HTTP 200. The repair dispatch goes
 *   through the #9 rolling dispatch window like any other submission.
 * - so-invalid: after the single repair still fails, HTTP 502 with the
 *   private provider detail suppressed.
 * Mock-based only; no live provider behavior is claimed.
 */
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
import type { BrowserDriver, InferOptions } from "../src/server/browserDriver";
import { ResilienceManager } from "../src/server/resilience";
import { SmartGatewayRouter } from "../src/server/routerV2";
import { FileStoreRepository } from "../src/server/store";
import { GatewayState } from "../src/state";

const SCHEMA_BODY = {
  model: "deepseek-chat",
  messages: [{ role: "user", content: "hello" }],
  response_format: {
    type: "json_schema",
    json_schema: {
      name: "answer",
      schema: {
        type: "object",
        required: ["answer"],
        properties: { answer: { type: "string" } },
      },
    },
  },
};

type HarnessResult = {
  status: number;
  raw: string;
  content?: string;
  prompts: string[];
  dispatches: number;
};

async function runOnce(opts: {
  replies: string[];
  body: Record<string, unknown>;
  webDispatchLimit?: number;
}): Promise<HarnessResult> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-structured-"));
  const env = { data: process.env.WMADAPTER_DATA_DIR, profiles: process.env.WMADAPTER_PROFILES_DIR };
  process.env.WMADAPTER_DATA_DIR = path.join(root, "data");
  process.env.WMADAPTER_PROFILES_DIR = path.join(root, "profiles");
  fs.mkdirSync(process.env.WMADAPTER_DATA_DIR);
  fs.mkdirSync(process.env.WMADAPTER_PROFILES_DIR);
  const store = new FileStoreRepository();
  store.update((draft) => {
    draft.webProviders.deepseek_web.enabled = true;
    draft.webProviders.deepseek_web.antiBot.minJitterMs = 0;
    draft.webProviders.deepseek_web.antiBot.maxJitterMs = 0;
    draft.webProviders.deepseek_web.antiBot.maxRequestsPerMinute = opts.webDispatchLimit ?? 0;
  });

  const replies = [...opts.replies];
  const prompts: string[] = [];
  let dispatches = 0;
  const driver = {
    mode: "simulated",
    infer: async (...args: unknown[]) => {
      const options = args[6] as InferOptions;
      // The limiter hook runs at submission time; a refused dispatch means
      // the provider never sees the prompt.
      dispatches += 1;
      options.onDispatch?.();
      prompts.push(options.promptText ?? "");
      const reply = replies.length > 1 ? replies.shift()! : replies[0];
      return { content: reply, finish_reason: "stop", submissionConfirmed: true };
    },
  } as unknown as BrowserDriver;

  const resilience = new ResilienceManager(store);
  const app = createApp({
    config: loadConfig(),
    store,
    resilience,
    router: new SmartGatewayRouter(store, resilience, driver),
    jobs: new InferenceJobStore(),
    state: new GatewayState(),
    startedAtMs: Date.now(),
  });
  registerErrorHandler(app);
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${store.getGatewayApiKeyPlaintext()}`,
      },
      body: JSON.stringify(opts.body),
    });
    const raw = await response.text();
    let content: string | undefined;
    try {
      content = JSON.parse(raw)?.choices?.[0]?.message?.content;
    } catch {
      // Error envelopes have no choices; content stays undefined.
    }
    return { status: response.status, raw, content, prompts, dispatches };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    if (env.data === undefined) delete process.env.WMADAPTER_DATA_DIR;
    else process.env.WMADAPTER_DATA_DIR = env.data;
    if (env.profiles === undefined) delete process.env.WMADAPTER_PROFILES_DIR;
    else process.env.WMADAPTER_PROFILES_DIR = env.profiles;
  }
}

test("so-instruction: web prompt asks for valid JSON matching the schema", async () => {
  const seen = await runOnce({ replies: ['{"answer":"ok"}'], body: SCHEMA_BODY });
  assert.equal(seen.status, 200);
  assert.equal(seen.content, '{"answer":"ok"}');
  assert.equal(seen.prompts.length, 1);
  assert.ok(seen.prompts[0].includes("valid JSON"), `prompt lacks JSON instruction: ${seen.prompts[0]}`);
  assert.ok(seen.prompts[0].includes('"answer"'), "prompt lacks the expected schema shape");
});

test("so-instruction: json_object prompts ask for one valid JSON object", async () => {
  const seen = await runOnce({
    replies: ['{"ok":true}'],
    body: {
      model: "deepseek-chat",
      messages: [{ role: "user", content: "hello" }],
      response_format: { type: "json_object" },
    },
  });
  assert.equal(seen.status, 200);
  assert.ok(seen.prompts[0].includes("valid JSON object"), `prompt: ${seen.prompts[0]}`);
});

test("so-repair: invalid output gets one repair with validation feedback, then 200", async () => {
  const seen = await runOnce({ replies: ["not json", '{"answer":"repaired"}'], body: SCHEMA_BODY });
  assert.equal(seen.status, 200);
  assert.equal(seen.content, '{"answer":"repaired"}');
  assert.equal(seen.prompts.length, 2, "exactly one repair dispatch");
  assert.equal(seen.dispatches, 2, "repair must pass through the dispatch hook");
  assert.ok(seen.prompts[1].includes("not valid JSON"), "repair prompt must carry validation feedback");
  assert.ok(seen.prompts[1].includes("not json"), "repair prompt must include the original output");
});

test("so-invalid: still invalid after one repair returns 502 without private detail", async () => {
  const seen = await runOnce({ replies: ["not json", "still not json"], body: SCHEMA_BODY });
  assert.equal(seen.status, 502);
  assert.equal(seen.prompts.length, 2, "exactly one repair dispatch, no loop");
  assert.ok(!seen.raw.includes("still not json"), "response must not echo provider output");
  assert.ok(!seen.raw.includes("Provider output"), "response must suppress validation detail");
});

test("so-repair counts toward the #9 dispatch window", async () => {
  const seen = await runOnce({
    replies: ["not json", '{"answer":"repaired"}'],
    body: SCHEMA_BODY,
    webDispatchLimit: 1,
  });
  assert.equal(seen.status, 429, "repair dispatch must be refused by the full window");
  assert.equal(seen.prompts.length, 1, "provider must not receive the repair prompt");
});

test("requests without response_format are unchanged (no instruction, no validation)", async () => {
  const seen = await runOnce({
    replies: ["not json"],
    body: { model: "deepseek-chat", messages: [{ role: "user", content: "hello" }] },
  });
  assert.equal(seen.status, 200);
  assert.equal(seen.content, "not json");
  assert.equal(seen.prompts.length, 1);
  assert.ok(!seen.prompts[0].includes("Return only one valid JSON"));
});
