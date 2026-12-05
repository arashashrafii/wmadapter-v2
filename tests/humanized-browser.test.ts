import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import {
  buildBrowserFingerprint,
  buildStealthInitScript,
  createSeededRandom,
  humanClick,
  humanMoveTo,
  planMousePath,
  planTyping,
  type HumanPointerPage,
} from "../src/server/browser/humanize";
import { attachResponseInterceptor } from "../src/server/browser/selectorHealer";
import type { PlaywrightLikePage } from "../src/server/browser/selectorHealer";

/* -------------------------------------------------------------------------- */
/* Pure planning logic                                                        */
/* -------------------------------------------------------------------------- */

test("typing plan keeps every character and inserts human pauses", () => {
  const text = "Write a function that adds two numbers.\nThen explain it briefly.";
  const segments = planTyping(text, { speed: 0, random: createSeededRandom(7) });
  const typed = segments
    .filter((s) => s.kind === "char")
    .map((s) => (s.kind === "char" ? s.value : ""))
    .join("");
  assert.equal(typed, text, "typing must never drop or reorder prompt characters");
  assert.ok(
    segments.some((s) => s.kind === "pause"),
    "expect think-pauses",
  );
  const last = segments[segments.length - 1];
  assert.equal(last.kind, "pause", "humans pause before pressing Enter");
  const shifted = segments.filter((s) => s.kind === "char" && /[A-Z]/.test(s.kind === "char" ? s.value : ""));
  assert.ok(shifted.length > 0);
  for (const segment of shifted) assert.ok((segment.delayMs ?? 0) >= 0);
});

test("typing plan is deterministic under a fixed seed and speed 0 has no delays", () => {
  const a = planTyping("hello world", { speed: 0, random: createSeededRandom(3) });
  const b = planTyping("hello world", { speed: 0, random: createSeededRandom(3) });
  assert.deepEqual(a, b);
  assert.ok(a.every((s) => s.delayMs === 0));
});

test("mouse path is curved rather than a straight interpolation", () => {
  const rng = createSeededRandom(11);
  const path = planMousePath({ x: 10, y: 600 }, { x: 600, y: 520 }, rng);
  assert.ok(path.length > 10, "expect many intermediate pointer events");
  const start = path[0];
  const end = path[path.length - 1];
  assert.deepEqual(end, { x: 600, y: 520 });
  const line = (p: { x: number; y: number }) =>
    ((end.x - start.x) * (p.y - start.y) - (end.y - start.y) * (p.x - start.x)) /
    Math.hypot(end.x - start.x, end.y - start.y);
  const maxDeviation = Math.max(...path.map((p) => Math.abs(line(p))));
  assert.ok(maxDeviation > 2, `path should bend off the straight line (max deviation ${maxDeviation})`);
});

test("humanClick moves along a path, hovers, then clicks with a hold delay", async () => {
  const events: string[] = [];
  const page: HumanPointerPage = {
    mouse: {
      move: async (x, y) => {
        events.push(`move:${x},${y}`);
      },
      click: async (x, y, opts) => {
        events.push(`click:${x},${y},delay=${opts?.delay ?? 0}`);
      },
    },
    keyboard: { type: async () => {}, press: async () => {} },
  };
  await humanClick(
    page,
    { x: 100, y: 200, width: 40, height: 20 },
    { speed: 0, random: createSeededRandom(5) },
  );
  assert.ok(events.filter((e) => e.startsWith("move:")).length >= 10);
  const click = events[events.length - 1];
  assert.match(click, /^click:\d+,\d+,delay=0$/);
});

test("stealth script is syntactically valid, self-contained, and hides automation markers", async () => {
  const fingerprint = buildBrowserFingerprint(createSeededRandom(42));
  const script = buildStealthInitScript(fingerprint);
  assert.ok(!/\b__name\b/.test(script), "injected script must not reference Node-only helpers");
  assert.ok(!/require\(|import\s/.test(script));
  // Compile-only: executing it needs a real DOM (Node < 21 has no `navigator`).
  assert.doesNotThrow(() => {
    new Function(`return ${script}`);
  }, "IIFE body must compile in a plain JS context");
  assert.match(script, /webdriver/);
  assert.match(script, /hardwareConcurrency/);
});

test("browser fingerprint is internally consistent and desktop-like", () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const fp = buildBrowserFingerprint(createSeededRandom(seed));
    assert.match(fp.userAgent, /^Mozilla\/5\.0 \(X11; Linux x86_64\).*Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
    assert.ok(fp.screen.width >= fp.viewport.width, "screen must be at least as large as the viewport");
    assert.ok(fp.screen.height >= fp.viewport.height);
    assert.equal(fp.deviceScaleFactor, 1);
    assert.equal(fp.locale, "en-US");
    assert.ok(fp.languages.includes("en-US"));
  }
});

/* -------------------------------------------------------------------------- */
/* Streaming response tap                                                     */
/* -------------------------------------------------------------------------- */

function fakePageWithResponse(body: string): PlaywrightLikePage {
  let listener: ((res: unknown) => void) | null = null;
  const fakeResponse = {
    url: () => "https://chat.deepseek.com/api/v0/chat/completion",
    status: () => 200,
    text: async () => body,
  };
  const page = {
    url: () => "https://chat.deepseek.com/",
    evaluate: async () => {
      throw new Error("not implemented");
    },
    locator: () => {
      throw new Error("not implemented");
    },
    on: (_event: string, cb: (arg: unknown) => void) => {
      listener = cb;
    },
  } as unknown as PlaywrightLikePage;
  setImmediate(() => listener?.(fakeResponse));
  return page;
}

test("response tap accepts fully-terminated SSE streams", async () => {
  const sse = [
    'data: {"v":"Hello"}',
    "",
    'data: {"v":" world"}',
    "",
    'data: {"type":"close"}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const tap = attachResponseInterceptor(fakePageWithResponse(sse), "deepseek_web");
  const text = await tap.waitForText(1_000);
  tap.detach();
  assert.equal(text, "Hello world");
});

test("response tap ignores truncated SSE bodies that never finished", async () => {
  const truncated = 'data: {"v":"partial answer only"}';
  const tap = attachResponseInterceptor(fakePageWithResponse(truncated), "deepseek_web");
  const text = await tap.waitForText(300);
  tap.detach();
  assert.equal(text, null, "a stream without a close/DONE frame must not be returned as a final answer");
});

/* -------------------------------------------------------------------------- */
/* Real browser: humanized turn against a local DeepSeek-like console         */
/* -------------------------------------------------------------------------- */

const CHROME = process.env.WMADAPTER_BROWSER_EXECUTABLE?.trim() || "/usr/bin/google-chrome";
const hasChrome = fs.existsSync(CHROME);

const MOCK_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Mock console</title></head>
<body><textarea id="chat-input" placeholder="Message DeepSeek"></textarea>
<button id="send" aria-label="Send" class="disabled">Send</button><div id="messages"></div>
<script type="text/javascript">
window.__probe = { keydowns: 0, keydownTrusted: false, mouseMoves: 0, mouseTrusted: false, answer: "", tokenRestored: Boolean(localStorage.getItem('userToken')) };
const ta = document.getElementById('chat-input'); const send = document.getElementById('send');
document.addEventListener('mousemove', (e) => { window.__probe.mouseMoves++; window.__probe.mouseTrusted = window.__probe.mouseTrusted || e.isTrusted; });
ta.addEventListener('keydown', (e) => { window.__probe.keydowns++; window.__probe.keydownTrusted = window.__probe.keydownTrusted || e.isTrusted;
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
async function submit(){
  const res = await fetch('/api/v0/chat/completion', { method: 'POST', body: JSON.stringify({ prompt: ta.value }) });
  const body = await res.text(); let answer = '';
  for (const line of body.split('\\n')) { if (!line.startsWith('data: ')) continue; const p = line.slice(6); if (p === '[DONE]') continue; answer += JSON.parse(p).v; }
  const div = document.createElement('div'); div.className = 'ds-markdown'; div.textContent = answer;
  document.getElementById('messages').appendChild(div); window.__probe.answer = answer;
  await fetch('/api/v0/__probe', { method: 'POST', body: JSON.stringify(window.__probe) });
}
</script></body></html>`;

test(
  "real browser: token restore, trusted typing, humanized submit, rendered answer",
  { skip: !hasChrome },
  async () => {
    const callbacks: Array<Record<string, unknown>> = [];
    let pageLoads = 0;
    let responseMode: "success" | "uncertain" | "empty" | "late-prior" = "success";
    let submissions = 0;
    let releaseLatePrior: (() => void) | null = null;
    const server = http.createServer((req, res) => {
      if (req.url === "/api/v0/__probe" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          callbacks.push(JSON.parse(raw) as Record<string, unknown>);
          res.writeHead(204);
          res.end();
        });
        return;
      }
      if (req.url === "/api/v0/chat/completion") {
        submissions += 1;
        if (responseMode === "late-prior") {
          releaseLatePrior = () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end('data: {"v":"STALE"}\n\ndata: [DONE]\n\n');
          };
          return;
        }
        if (responseMode === "uncertain") {
          releaseLatePrior?.();
          releaseLatePrior = null;
          return;
        }
        if (responseMode === "empty") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"v":"OK"}\n\ndata: [DONE]\n\n');
        return;
      }
      if (req.url === "/" || req.url === "") pageLoads += 1;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(MOCK_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-humanized-"));
    const previousEnv = {
      data: process.env.WMADAPTER_DATA_DIR,
      profiles: process.env.WMADAPTER_PROFILES_DIR,
      exe: process.env.WMADAPTER_BROWSER_EXECUTABLE,
      speed: process.env.WMADAPTER_HUMANIZE_SPEED,
      timeout: process.env.WMADAPTER_PROVIDER_TIMEOUT_MS,
    };
    process.env.WMADAPTER_DATA_DIR = path.join(tmpRoot, "data");
    process.env.WMADAPTER_PROFILES_DIR = path.join(tmpRoot, "profiles");
    process.env.WMADAPTER_BROWSER_EXECUTABLE = CHROME;
    process.env.WMADAPTER_HUMANIZE_SPEED = "0.02";

    try {
      const { encryptSecret } = await import("../src/server/crypto");
      const { createDefaultSelectorProfile } = await import("../src/server/store");
      const { PlaywrightDriver } = await import("../src/server/browserDriver");
      const provider = {
        id: "deepseek_web" as const,
        name: "DeepSeek Web",
        enabled: true,
        loginUrl: `${origin}/`,
        models: ["deepseek-chat"],
        profileDir: path.join(tmpRoot, "profile"),
        proxy: { enabled: false, url: "", username: "", encryptedPassword: "" },
        encryptedStorageState: encryptSecret(
          JSON.stringify({
            cookies: [],
            origins: [{ origin, localStorage: [{ name: "userToken", value: "mock-" + "t".repeat(56) }] }],
          }),
        ),
        antiBot: {
          minJitterMs: 0,
          maxJitterMs: 0,
          maxConsecutiveTurns: 12,
          turnCooldownSeconds: 0,
        },
        selectorProfile: createDefaultSelectorProfile("deepseek_web"),
        requestsToday: 0,
        avgLatencyMs: 0,
        successRatePct: 100,
      };

      const driver = new PlaywrightDriver();
      try {
        const health = await driver.checkHealth(provider as never);
      assert.equal(health.ok, true, `health should settle on the chat shell (got: ${health.detail})`);

      const reply = await driver.infer(
        provider as never,
        "deepseek-chat",
        [{ role: "user", content: "Reply with OK" }],
        null,
        true,
      );
      assert.equal(reply.content, "OK");
      const second = await driver.infer(
        provider as never,
        "deepseek-chat",
        [{ role: "user", content: "Second turn" }],
        null,
        true,
      );
      assert.equal(second.content, "OK");
      // One load for checkHealth, one for the first turn; the second turn must
      // reuse the warm page instead of opening a new Chromium/chat.
      assert.equal(pageLoads, 2, `expected warm session reuse, saw ${pageLoads} page loads`);

      // UI submission alone is not acceptance evidence. The server receives
      // one request but deliberately never responds; there must be no second
      // click/send attempt and inference must fail without a repair response.
      responseMode = "uncertain";
      process.env.WMADAPTER_PROVIDER_TIMEOUT_MS = "100";
      responseMode = "late-prior";
      const beforeLatePrior = submissions;
      await assert.rejects(
        driver.infer(provider as never, "deepseek-chat", [{ role: "user", content: "previous turn" }], null, true),
      );
      assert.equal(submissions - beforeLatePrior, 1);

      // The first request responds only after the next turn starts. Its
      // response/request identity must not confirm the new submission.
      responseMode = "uncertain";
      const beforeUncertain = submissions;
      await assert.rejects(
        driver.infer(provider as never, "deepseek-chat", [{ role: "user", content: "uncertain turn" }], null, true),
      );
      assert.equal(submissions - beforeUncertain, 1, "uncertain acceptance must not trigger another send");

      // A fresh successful provider response can confirm an empty answer; the
      // web recovery layer may then apply its one bounded post-tool repair.
      responseMode = "empty";
      const empty = await driver.infer(provider as never, "deepseek-chat", [{ role: "user", content: "empty turn" }], null, true);
      assert.equal(empty.content, "");
      assert.equal(empty.submissionConfirmed, true);

      // What the page observed: real key events (not fill()), a curved pointer
      // trail, and the stored userToken restored on the provider origin.
      const deadline = Date.now() + 5_000;
      while (callbacks.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const probe = callbacks[0] ?? {};
      assert.ok(
        Number(probe.keydowns) >= "Reply with OK".length,
        `expected real keystrokes, got ${probe.keydowns}`,
      );
      assert.equal(probe.keydownTrusted, true, "keystrokes must be trusted browser key events");
      assert.ok(Number(probe.mouseMoves) > 10, `expected a pointer trail, got ${probe.mouseMoves} moves`);
      assert.equal(probe.mouseTrusted, true, "pointer events must be trusted");
      assert.equal(probe.tokenRestored, true, "saved userToken must be restored before the app boots");
      } finally {
        await driver.shutdown();
      }
    } finally {
      for (const [key, value] of Object.entries({
        WMADAPTER_DATA_DIR: previousEnv.data,
        WMADAPTER_PROFILES_DIR: previousEnv.profiles,
        WMADAPTER_BROWSER_EXECUTABLE: previousEnv.exe,
        WMADAPTER_HUMANIZE_SPEED: previousEnv.speed,
        WMADAPTER_PROVIDER_TIMEOUT_MS: previousEnv.timeout,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
);
/* -------------------------------------------------------------------------- */
/* In-page widgets used by the driver                                         */
/* -------------------------------------------------------------------------- */

import { PageQuery } from "../src/server/browser/pageQuery";

test("pageQuery performs only helper-free DOM work from a Node callback", async () => {
  // The exact shape used inside the driver's in-page functions: closures over a
  // Node-side argument, no local function declarations that esbuild can rewrite.
  const query = new PageQuery(
    (needle: string) =>
      Array.from(document.querySelectorAll('textarea, [contenteditable="true"]'))
        // `innerText` is "" on detached nodes in some engines; prefer value.
        .map(
          (el) => (el as HTMLTextAreaElement).value || (el as HTMLElement).innerText || el.textContent || "",
        )
        .filter((text) => text.includes(needle)).length,
  );
  assert.ok(!/\b__name\b/.test(query.source), "page function source must not reference __name");
  const fakeDocument = {
    querySelectorAll: (sel: string) =>
      sel.includes("textarea")
        ? ([
            { innerText: "", value: "hello world", textContent: "hello world" },
            { value: "other", textContent: "other" },
          ] as unknown[])
        : [],
  };
  const count = await query.run(fakeDocument, "hello");
  assert.equal(count, 1);
});

/* -------------------------------------------------------------------------- */
/* DeepSeek session token envelope                                            */
/* -------------------------------------------------------------------------- */

test("DeepSeek token normalizer always emits the exact browser envelope", async () => {
  const { normalizeDeepSeekUserToken, InvalidDeepSeekTokenError } =
    await import("../src/server/deepseekToken");
  const bare = "synthetic-deepseek-user-token-for-tests-0001";

  const fromBare = normalizeDeepSeekUserToken(bare);
  assert.equal(fromBare.value, bare);
  assert.deepEqual(JSON.parse(fromBare.storageValue), { value: bare, __version: "0" });
  assert.equal(typeof JSON.parse(fromBare.storageValue).__version, "string");

  // DevTools shows the JSON form; a numeric __version makes DeepSeek log out.
  const fromJsonNumeric = normalizeDeepSeekUserToken(JSON.stringify({ value: bare, __version: 0 }));
  assert.equal(fromJsonNumeric.storageValue, fromBare.storageValue);
  const fromJsonString = normalizeDeepSeekUserToken(JSON.stringify({ value: bare, __version: "0" }));
  assert.equal(fromJsonString.storageValue, fromBare.storageValue);

  // Whitespace from copying the value is tolerated.
  assert.equal(normalizeDeepSeekUserToken(`  ${bare}\n`).value, bare);

  for (const bad of ["", "{}", '{"value":null}', '{"value":123}', "not json {"]) {
    assert.throws(() => normalizeDeepSeekUserToken(bad), InvalidDeepSeekTokenError, `should reject: ${bad}`);
  }
});

test("model discovery waits for the profile owner and reuses its active page without navigation", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver() as any;
  const profileDir = "/tmp/wmadapter-discovery-fixture";
  let releaseChat!: () => void;
  let startedChat!: () => void;
  const chatGate = new Promise<void>((resolve) => (releaseChat = resolve));
  const chatStarted = new Promise<void>((resolve) => (startedChat = resolve));
  let evaluations = 0;
  let navigations = 0;
  driver.loadPlaywright = async () => ({});
  driver.fallback.discoverModels = async () => [{ id: "qwen-chat", displayName: "Qwen Chat", capabilities: ["chat"] }];
  driver.sessions.set(profileDir, {
    context: { close: async () => { throw new Error("active context must stay open"); } },
    page: {
      goto: async () => { navigations++; throw new Error("active page must not navigate"); },
      evaluate: async () => { evaluations++; return ["qwen3.8-max"]; },
    },
    fingerprint: "fixture", ready: true, lastUsedMs: Date.now(),
  });
  const chat = driver.withProfileTurn(profileDir, async () => { startedChat(); await chatGate; });
  await chatStarted;
  const cfg = { id: "qwen_web", name: "Qwen", profileDir };
  const discovery = driver.discoverModels(cfg);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(evaluations, 0, "discovery must wait while chat owns the profile");
  releaseChat();
  await chat;
  const result = await discovery;
  assert.equal(evaluations, 1);
  assert.equal(navigations, 0);
  assert.ok(driver.sessions.has(profileDir), "warm profile remains open");
  assert.ok(result.some((model: { id: string; source?: string }) => model.id === "qwen3.8-max" && model.source === "live"));
  assert.ok(result.some((model: { source?: string }) => model.source === "default"));
});

test("warm-profile discovery reports login walls and page evaluation failures", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const cfg = { id: "qwen_web", name: "Qwen", profileDir: "/tmp/wmadapter-discovery-errors" };
  const makeDriver = (page: Record<string, unknown>) => {
    const driver = new PlaywrightDriver() as any;
    driver.sessions.set(cfg.profileDir, { context: { close: async () => {} }, page, ready: true, lastUsedMs: Date.now() });
    return driver;
  };
  const login = makeDriver({ locator: () => ({ count: async () => 1, first: () => ({ isVisible: async () => true }) }) });
  await assert.rejects(login.discoverModels(cfg), (error: Error & { challengeType?: string }) => {
    assert.match(error.message, /login required/i);
    assert.equal(error.challengeType, "login_wall");
    return true;
  });

  const evaluationFailure = makeDriver({
    locator: () => ({ count: async () => 0 }),
    evaluate: async () => { throw new Error("local evaluation fixture failed"); },
  });
  await assert.rejects(evaluationFailure.discoverModels(cfg), /page evaluation failed.*local evaluation fixture failed/i);
});
test("Enter request starting during the composer check suppresses fallback click", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver() as any;
  let entered!: () => void;
  let release!: () => void;
  const checking = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requests = 0;
  let clicks = 0;
  let onRequest!: (request: unknown) => void;
  const page = {
    on(event: string, handler: typeof onRequest) { if (event === "request") onRequest = handler; },
    locator: () => ({ count: async () => 1, first: () => ({
      isVisible: async () => true, isEnabled: async () => true,
      boundingBox: async () => ({ x: 1, y: 1, width: 20, height: 20 }),
    }) }),
    keyboard: { press: async () => {} },
    mouse: { move: async () => {}, click: async () => { clicks++; } },
  };
  driver.turnStarted = async () => false;
  driver.composerStillHasPrompt = async () => { entered(); await gate; return true; };
  const tap = attachResponseInterceptor(page as never, "deepseek_web");
  tap.markSubmission();
  const sending = driver.pressSendLikeHuman(page, "deepseek_web", page, ["button"], [], 0, { speed: 0 }, tap, "textarea", "hello");
  await checking;
  requests++;
  onRequest({ url: () => "http://localhost/api/v0/chat/completion", method: () => "POST", resourceType: () => "fetch" });
  release();
  await sending;
  tap.detach();
  assert.equal(clicks, 0);
  assert.equal(requests, 1);
});

test("AI Studio checks web capacity at the adapter send after waiting for the profile", async (t) => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const { createDefaultSelectorProfile } = await import("../src/server/store");
  const { WebDispatchLimiter } = await import("../src/server/routing/webDispatchLimiter");
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wm-ai-studio-"));
  const driver = new PlaywrightDriver() as any;
  t.after(async () => { await driver.shutdown(); fs.rmSync(profileDir, { recursive: true, force: true }); });
  const cfg = {
    id: "ai_studio_web", profileDir, loginUrl: "http://localhost/",
    selectorProfile: createDefaultSelectorProfile("ai_studio_web"),
  };
  const listeners = new Map<string, (response: unknown) => void>();
  let sends = 0;
  let hold = false;
  let started!: () => void;
  let release!: () => void;
  const activeSend = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const page = {
    url: () => cfg.loginUrl,
    evaluate: async () => {},
    on: (event: string, handler: (response: unknown) => void) => listeners.set(event, handler),
    off: (event: string) => listeners.delete(event),
    locator: () => ({
      count: async () => 1,
      first: () => ({
        isVisible: async () => true, isEnabled: async () => true,
        fill: async () => {}, innerText: async () => "fixture-model",
        click: async () => {
          sends++;
          if (hold) { started(); await gate; }
          listeners.get("response")?.({
            url: () => "http://localhost/generateContent",
            status: () => 200, text: async () => '{"text":"fixture reply"}',
          });
        },
      }),
    }),
  };
  driver.loadPlaywright = async () => ({});
  driver.sessions.set(profileDir, {
    context: { close: async () => {} }, page, ready: true, lastUsedMs: Date.now(),
    fingerprint: JSON.stringify([null, cfg.loginUrl, null]),
  });
  const limiter = new WebDispatchLimiter(() => 0);
  const infer = (capacity: number, cancelled = () => false) =>
    driver.infer(cfg, "fixture-model", [{ role: "user", content: "fixture" }], null, true, false, {
      beforeDispatch: () => limiter.consume(cfg.id, capacity, cancelled),
    });

  assert.equal((await infer(1)).content, "fixture reply");
  assert.equal(sends, 1);
  assert.equal(limiter.usage(cfg.id), 1);
  await assert.rejects(infer(1), { statusCode: 429 });
  assert.equal(sends, 1);
  assert.equal(limiter.usage(cfg.id), 1);

  hold = true;
  const active = infer(3);
  await activeSend;
  const before = limiter.usage(cfg.id);
  let cancelled = false;
  const queued = infer(3, () => cancelled);
  cancelled = true;
  hold = false;
  release();
  await active;
  await assert.rejects(queued, { statusCode: 409 });
  assert.equal(sends, 2);
  assert.equal(limiter.usage(cfg.id), before);
});
