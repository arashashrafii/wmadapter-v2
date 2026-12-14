/**
 * WM-07: replays tests/fixtures/parity/cases.json against v2 with a mock driver.
 * expected.json is what the Python gateway did (scripts/parity/run_python.py).
 * Known differences are checked against their recorded v2 behavior.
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

type Reply = { content?: string; error?: "rate_limit" | "timeout" | "crash"; delayMs?: number };
type Step = { method?: string; path: string; headers: Record<string, string>; body?: unknown; delayMs?: number };
type Case = {
  id: string;
  title: string;
  replies: Reply[];
  observe: string[];
  steps: Step[];
  webDispatchLimit?: number;
};

const read = (name: string) =>
  JSON.parse(fs.readFileSync(path.join(process.cwd(), "tests/fixtures/parity", name), "utf8"));
const cases: Case[] = read("cases.json");
const expected: Record<string, unknown> = read("expected.json");
const gaps: Record<string, { reason: string; v2: unknown }> = read("gaps.json");
const SECRET = "INTERNAL-DETAIL";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function sseEvents(text: string): string[] {
  const events: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") { events.push("done"); continue; }
    const body = JSON.parse(data);
    if (body.error) events.push("error");
    else if (!body.choices.length) events.push(body.usage ? "usage:object" : "usage:null");
    else {
      const [{ delta, finish_reason }] = body.choices;
      if (delta.content) events.push(`content:${delta.content}`);
      if (finish_reason) events.push(`finish:${finish_reason}`);
    }
  }
  return events;
}

async function run(item: Case) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-parity-"));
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
    draft.webProviders.deepseek_web.antiBot.maxRequestsPerMinute = item.webDispatchLimit ?? 0;
  });

  const replies = [...item.replies];
  const prompts: string[] = [];
  const transcripts = new Map<string, string[]>();
  let lastTranscript: string[] = [];
  const driver = {
    mode: "simulated",
    infer: async (...args: unknown[]) => {
      const options = args[6] as InferOptions;
      options.onDispatch?.();
      prompts.push(options.promptText ?? "");
      // Model a stateful provider tab using the identity actually forwarded by the gateway.
      const profile = (args[0] as { profileDir: string }).profileDir;
      const key = JSON.stringify([profile, options.conversationId ?? null]);
      lastTranscript = transcripts.get(key) ?? [];
      lastTranscript.push(options.promptText ?? "");
      transcripts.set(key, lastTranscript);
      const reply = replies.length > 1 ? replies.shift()! : replies[0];
      await wait(reply.delayMs ?? 0);
      if (reply.error === "rate_limit") throw new Error("Provider rate limited this submission (HTTP 429).");
      if (reply.error === "timeout") throw Object.assign(new Error(SECRET), { name: "TimeoutError" });
      if (reply.error) throw new Error(SECRET);
      return { content: reply.content!, finish_reason: "stop", submissionConfirmed: true };
    },
  } as unknown as BrowserDriver;

  const resilience = new ResilienceManager(store);
  const app = createApp({
    config: loadConfig(), store, resilience, router: new SmartGatewayRouter(store, resilience, driver),
    jobs: new InferenceJobStore(), state: new GatewayState(), startedAtMs: Date.now(),
  });
  registerErrorHandler(app);
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as { port: number };
    const steps: Array<Record<string, unknown>> = [];
    const ids: string[] = [];
    let raw = "";
    for (const step of item.steps) {
      await wait(step.delayMs ?? 0);
      const response = await fetch(`http://127.0.0.1:${port}${step.path.replace("{id}", ids[0] ?? "")}`, {
        method: step.method ?? "POST",
        headers: {
          ...step.headers,
          "Content-Type": "application/json",
          Authorization: `Bearer ${store.getGatewayApiKeyPlaintext()}`,
        },
        body: step.body ? JSON.stringify(step.body) : undefined,
      });
      raw = await response.text();
      const seen: Record<string, unknown> = { status: response.status };
      if (response.headers.get("content-type")?.startsWith("text/event-stream")) seen.events = sseEvents(raw);
      else {
        const body = JSON.parse(raw);
        ids.push(body.id);
        if (item.observe.includes("errorCode") && body.error) seen.errorCode = body.error.code ?? null;
        if (item.observe.includes("retryAfter")) seen.retryAfter = /^[1-9]\d*$/.test(response.headers.get("retry-after") ?? "");
        const choice = body.choices?.[0];
        if (response.status === 200 && choice) seen.content = choice.text || choice.message?.content;
      }
      steps.push(seen);
    }
    const observed: Record<string, unknown> = { steps };
    for (const key of item.observe) {
      if (key === "calls") observed[key] = prompts.length;
      else if (key === "sessions") observed[key] = transcripts.size;
      else if (key === "sameId") observed[key] = new Set(ids).size === 1;
      else if (key === "asksJson") observed[key] = prompts[0].includes("valid JSON");
      else if (key === "leak") observed[key] = item.id === "err-crash" ? raw.includes(SECRET) : prompts.at(-1)!.includes("SECRET-ALPHA");
      else if (key === "transcriptLeak") observed[key] = lastTranscript.some((prompt) => prompt.includes("SECRET-ALPHA"));
    }
    return observed;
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

test("parity fixture IDs and recorded differences are consistent", () => {
  assert.deepEqual(cases.map(({ id }) => id).sort(), Object.keys(expected).sort());
  for (const [id, gap] of Object.entries(gaps)) {
    assert.ok(Object.hasOwn(expected, id), `unknown gap: ${id}`);
    assert.ok(gap.reason, `missing explanation: ${id}`);
    assert.notDeepEqual(gap.v2, expected[id], `resolved gap: ${id}`);
  }
});

for (const item of cases) {
  const gap = gaps[item.id];
  test(`parity ${item.id}: ${item.title}${gap ? " (recorded difference)" : ""}`, async () => {
    const observed = await run(item);
    if (process.env.PARITY_PRINT === "1") console.log("PARITY", item.id, JSON.stringify(observed));
    assert.deepEqual(observed, gap ? gap.v2 : expected[item.id]);
  });
}
