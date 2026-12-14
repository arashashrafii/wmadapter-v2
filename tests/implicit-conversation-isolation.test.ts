/**
 * Issue #45 (iso-implicit): Chat Completions without an explicit
 * conversation_id must still isolate provider sessions/tabs by the implicit
 * identity derived from the first user message (fallbackConversationId),
 * matching the Python reference at 447d7e3. Explicit conversation_id and
 * `user` keep their existing precedence; title requests stay local; requests
 * with no usable user text (system-only / empty user) carry no tab identity.
 *
 * Collision semantics (documented in docs/PYTHON_PARITY.md): two requests
 * whose first non-empty user messages normalize to the same text share the
 * implicit identity — and therefore one tab/session. That is the intended
 * reuse for full-history continuations, and the accepted collision for
 * unrelated clients that merely start with the same text.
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
import { fallbackConversationId } from "../src/providers";
import { createApp, registerErrorHandler } from "../src/server/app";
import type { BrowserDriver, InferOptions } from "../src/server/browserDriver";
import { ResilienceManager } from "../src/server/resilience";
import { SmartGatewayRouter } from "../src/server/routerV2";
import { FileStoreRepository } from "../src/server/store";
import { GatewayState } from "../src/state";

const msg = (role: string, content: unknown) => ({ role, content }) as never;

test("fallbackConversationId: stable hash of the first non-empty user message", () => {
  const a = fallbackConversationId([msg("user", "alpha question")]);
  const b = fallbackConversationId([msg("user", "beta question")]);
  assert.ok(a && /^auto:[0-9a-f]{24}$/.test(a), a ?? "");
  assert.ok(b && a !== b);

  // Identical (after whitespace normalization) first messages reuse the identity.
  assert.equal(fallbackConversationId([msg("user", "hello   world\n")]), fallbackConversationId([msg("user", "hello world")]));
  assert.equal(fallbackConversationId([msg("user", "same opening")]), fallbackConversationId([msg("user", "same opening")]));

  // The FIRST non-empty user message anchors the identity, so a client that
  // resends full history keeps the same identity on later turns.
  assert.equal(
    fallbackConversationId([msg("system", "be helpful"), msg("user", "alpha question"), msg("assistant", "done"), msg("user", "follow up")]),
    a,
  );
  // Empty user messages are skipped.
  assert.equal(fallbackConversationId([msg("user", ""), msg("user", "alpha question")]), a);
  assert.equal(fallbackConversationId([msg("user", "   ")]), null);
  // No user message at all: no anchor.
  assert.equal(fallbackConversationId([msg("system", "be helpful")]), null);
  assert.equal(fallbackConversationId([]), null);
  // Structured (array) content is reduced to its text parts.
  assert.equal(
    fallbackConversationId([msg("user", [{ type: "text", text: "alpha question" }])]),
    a,
  );
});

interface CapturedCall {
  profileDir: string;
  model: string;
  conversationId?: string;
  promptText: string;
}

async function withGateway<T>(
  run: (ctx: {
    post: (body: Record<string, unknown>) => Promise<{ status: number; body: any }>;
    calls: CapturedCall[];
    sessions: () => Map<string, string[]>;
  }) => Promise<T>,
): Promise<T> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-implicit-"));
  const env = { data: process.env.WMADAPTER_DATA_DIR, profiles: process.env.WMADAPTER_PROFILES_DIR };
  process.env.WMADAPTER_DATA_DIR = path.join(root, "data");
  process.env.WMADAPTER_PROFILES_DIR = path.join(root, "profiles");
  fs.mkdirSync(process.env.WMADAPTER_DATA_DIR);
  fs.mkdirSync(process.env.WMADAPTER_PROFILES_DIR);
  const store = new FileStoreRepository();
  store.update((draft) => {
    for (const id of ["deepseek_web", "qwen_web"] as const) {
      draft.webProviders[id].enabled = true;
      draft.webProviders[id].antiBot.minJitterMs = 0;
      draft.webProviders[id].antiBot.maxJitterMs = 0;
      draft.webProviders[id].antiBot.maxRequestsPerMinute = 0;
    }
  });

  const calls: CapturedCall[] = [];
  const transcripts = new Map<string, string[]>();
  const driver = {
    mode: "simulated",
    infer: async (...args: unknown[]) => {
      const cfg = args[0] as { profileDir: string };
      const model = args[1] as string;
      const options = args[6] as InferOptions;
      options.onDispatch?.();
      const promptText = options.promptText ?? "";
      calls.push({ profileDir: cfg.profileDir, model, conversationId: options.conversationId, promptText });
      // Model a stateful provider tab using the identity actually forwarded
      // by the gateway (same convention as tests/python-parity.test.ts).
      const key = JSON.stringify([cfg.profileDir, options.conversationId ?? null]);
      const transcript = transcripts.get(key) ?? [];
      transcript.push(promptText);
      transcripts.set(key, transcript);
      return { content: "done", finish_reason: "stop", submissionConfirmed: true };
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
  const { port } = server.address() as { port: number };
  try {
    return await run({
      post: async (body) => {
        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${store.getGatewayApiKeyPlaintext()}`,
          },
          body: JSON.stringify({ model: "deepseek-chat", ...body }),
        });
        return { status: res.status, body: JSON.parse(await res.text()) };
      },
      calls,
      sessions: () => transcripts,
    });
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

const chat = (content: string) => ({ messages: [{ role: "user", content }] });

test("implicit isolation: distinct first user messages use distinct sessions with no transcript leak", async () => {
  await withGateway(async ({ post, calls, sessions }) => {
    const r1 = await post(chat("alpha question SECRET-A"));
    const r2 = await post(chat("beta question"));
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(calls.length, 2);
    assert.equal(sessions().size, 2, "distinct first messages must land on distinct provider sessions");
    const [c1, c2] = calls;
    assert.equal(c1.conversationId, fallbackConversationId([msg("user", "alpha question SECRET-A")]));
    assert.equal(c2.conversationId, fallbackConversationId([msg("user", "beta question")]));
    assert.notEqual(c1.conversationId, c2.conversationId);
    assert.ok(c1.conversationId!.startsWith("auto:"));
    const secondTranscript = sessions().get(JSON.stringify([c2.profileDir, c2.conversationId ?? null])) ?? [];
    assert.ok(!secondTranscript.some((p) => p.includes("SECRET-A")), "second session must not see the first transcript");
  });
});

test("implicit reuse: identical first user message reuses the same session (documented collision)", async () => {
  await withGateway(async ({ post, calls, sessions }) => {
    await post(chat("hello"));
    await post(chat("hello"));
    await post(chat("hello   ")); // whitespace-normalized identical
    assert.equal(calls.length, 3);
    assert.equal(sessions().size, 1);
    assert.equal(new Set(calls.map((c) => c.conversationId)).size, 1);
  });
});

test("implicit continuation: full-history resend keeps the same session via the first user message", async () => {
  await withGateway(async ({ post, calls, sessions }) => {
    await post(chat("alpha question"));
    await post({
      messages: [
        { role: "user", content: "alpha question" },
        { role: "assistant", content: "done" },
        { role: "user", content: "follow up" },
      ],
    });
    await post(chat("beta question"));
    assert.equal(calls.length, 3);
    assert.equal(calls[0].conversationId, calls[1].conversationId);
    assert.notEqual(calls[2].conversationId, calls[0].conversationId);
    assert.equal(sessions().size, 2);
  });
});

test("explicit conversation_id is unchanged and wins over user and the implicit fallback", async () => {
  await withGateway(async ({ post, calls, sessions }) => {
    await post({ ...chat("same opening"), conversation_id: "conv-a", user: "alice" });
    await post({ ...chat("same opening"), conversation_id: "conv-b" });
    await post({ ...chat("same opening"), conversation_id: "conv-a" });
    assert.deepEqual(calls.map((c) => c.conversationId), ["conv-a", "conv-b", "conv-a"]);
    assert.equal(sessions().size, 2);
  });
});

test("user field keeps its precedence and reaches the tab layer when no conversation_id is given", async () => {
  await withGateway(async ({ post, calls, sessions }) => {
    await post({ ...chat("anything"), user: "alice" });
    await post({ ...chat("different text"), user: "alice" });
    await post({ ...chat("anything"), user: "bob" });
    assert.deepEqual(calls.map((c) => c.conversationId), ["alice", "alice", "bob"]);
    assert.equal(sessions().size, 2);
  });
});

test("edge: system-only and empty-user requests dispatch without a tab identity", async () => {
  await withGateway(async ({ post, calls }) => {
    const r1 = await post({ messages: [{ role: "system", content: "You are helpful." }] });
    const r2 = await post({ messages: [{ role: "user", content: "   " }] });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].conversationId, undefined);
    assert.equal(calls[1].conversationId, undefined);
  });
});

test("edge: empty leading user messages are skipped when deriving the implicit identity", async () => {
  await withGateway(async ({ post, calls }) => {
    await post({ messages: [{ role: "user", content: "" }, { role: "user", content: "real opening" }] });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].conversationId, fallbackConversationId([msg("user", "real opening")]));
  });
});

test("edge: title requests are answered locally and never reach a provider tab", async () => {
  await withGateway(async ({ post, calls }) => {
    const res = await post({
      messages: [
        { role: "system", content: "Generate a concise session title for this conversation." },
        { role: "user", content: "Here is the first message of the conversation: <message>Quarterly budget planning</message> Reply with only the title." },
      ],
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.choices?.[0]?.message?.content, "Quarterly budget planning");
    assert.equal(calls.length, 0);
  });
});

test("provider separation (#22): the same implicit identity on another provider uses that provider's session", async () => {
  await withGateway(async ({ post, calls, sessions }) => {
    await post(chat("alpha question"));
    await post({ model: "qwen-chat", ...chat("alpha question") });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].conversationId, calls[1].conversationId, "same implicit conversation identity");
    assert.notEqual(calls[0].profileDir, calls[1].profileDir, "different provider profile");
    assert.equal(sessions().size, 2, "one tab per conversation AND provider");
  });
});
