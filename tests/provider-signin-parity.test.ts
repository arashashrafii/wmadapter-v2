import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";

import { PlaywrightDriver } from "../src/server/browserDriver";
import { registerProviderRoutes } from "../src/server/app/routes/providers";
import { attachWebSockets, classifyRemoteLoginOpenError } from "../src/server/app/websocket";
import { WEBGL_FALLBACK_ARGS } from "../src/server/browser/externalChrome";
import { encryptSecret, decryptSecret, signSessionToken } from "../src/server/crypto";
import { createDefaultSelectorProfile, type WebProviderId } from "../src/server/store";

/**
 * Issue #59: the Qwen interactive sign-in path works in Docker after PR #57
 * (headed interactive default) and PR #58 (software WebGL). These tests pin the
 * same guarantees for the other web providers without touching Qwen:
 * - interactive sign-in is headed and opens the provider's login URL,
 * - a saved storageState restores cookies (all providers) and origin
 *   localStorage (AI Studio / Z.ai) so a container restart can reuse it,
 * - a visible password field is reported as a login wall for health.
 */

process.env.WMADAPTER_MASTER_KEY ||= "provider-signin-parity-test-key";

test("remote login opening distinguishes sanitized navigation timeout and closed context", () => {
  const timeout = classifyRemoteLoginOpenError(
    new Error("page.goto: Navigation timeout at https://example.invalid/closed?token=secret"),
  );
  const closed = classifyRemoteLoginOpenError(new Error("Target page, context or browser has been closed"));
  const unknown = classifyRemoteLoginOpenError(new Error("private cookie and URL"));
  assert.match(timeout, /took too long to open/i);
  assert.match(closed, /session closed/i);
  assert.match(unknown, /Could not open the provider browser/i);
  for (const message of [timeout, closed, unknown]) {
    assert.doesNotMatch(message, /secret|private|cookie|token/i);
  }
});

test("browser-auth WebSocket closes on a closed context and keeps a timeout retryable", async (t) => {
  process.env.WMADAPTER_SESSION_SECRET ||= "provider-signin-websocket-test-secret";
  const provider = cfgFor("deepseek_web", path.join(os.tmpdir(), "wmadapter-preview-websocket-profile"));
  const calls = { navigation: 0 };
  let closedContext = true;
  const driver = {
    async openInteractiveStream(
      _cfg: unknown,
      onFrame: (frame: Record<string, unknown>) => void,
    ) {
      if (closedContext) {
        throw new Error("Target page, context or browser has been closed: https://private.invalid/?token=secret");
      }
      onFrame({ type: "frame", driverMode: "playwright", mime: "image/jpeg", dataBase64: "frame" });
      return {
        initialNavigationMessage:
          "The provider page could not finish loading. Check the connection and try Go again.",
        navigate: async () => { calls.navigation += 1; },
        close: async () => {},
      };
    },
  };
  const store = { get: () => ({ webProviders: { deepseek_web: provider } }) };
  const ctx = {
    store,
    resilience: {},
    router: { getBrowserDriver: () => driver },
  };
  const server = createHttpServer();
  const sockets = attachWebSockets(server, ctx as never);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  t.after(() => {
    for (const socket of sockets) {
      for (const client of socket.clients) client.terminate();
      socket.close();
    }
    server.closeAllConnections();
    server.close();
  });

  const connect = async () => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${address.port}/ws/browser-auth/deepseek_web?token=${signSessionToken()}`,
    );
    const messages: Array<Record<string, unknown>> = [];
    ws.on("message", (raw) => messages.push(JSON.parse(raw.toString()) as Record<string, unknown>));
    const closed = once(ws, "close");
    await once(ws, "open");
    return { ws, messages, closed };
  };
  const waitFor = async (
    messages: Array<Record<string, unknown>>,
    predicate: (message: Record<string, unknown>) => boolean,
    label: string,
  ) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const message = messages.find(predicate);
      if (message) return message;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`timed out waiting for ${label}`);
  };

  const closed = await connect();
  const closedError = await waitFor(closed.messages, (message) => message.type === "error", "closed-context error");
  await closed.closed;
  assert.deepEqual(closed.messages.map((message) => message.type), ["error"]);
  assert.match(String(closedError.message), /browser session closed/i);
  assert.doesNotMatch(String(closedError.message), /private|token|secret|invalid/i);
  assert.equal(closed.messages.some((message) => message.type === "ready" || message.type === "frame"), false);

  closedContext = false;
  const timeout = await connect();
  const ready = await waitFor(timeout.messages, (message) => message.type === "ready", "timeout readiness warning");
  assert.ok(timeout.messages.some((message) => message.type === "frame"));
  assert.match(String(ready.message), /could not finish loading.*try Go again/i);
  assert.equal(timeout.ws.readyState, WebSocket.OPEN, "timeout preview remains connected");
  timeout.ws.send(JSON.stringify({ type: "navigate", url: "https://chat.deepseek.com/" }));
  for (let attempt = 0; calls.navigation === 0 && attempt < 200; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(calls.navigation, 1, "timeout preview accepts a retry navigation");
  timeout.ws.close();
  await timeout.closed;
});

const LOGIN_URLS: Record<WebProviderId, string> = {
  deepseek_web: "https://chat.deepseek.com/",
  qwen_web: "https://chat.qwen.ai/",
  ai_studio_web: "https://aistudio.google.com/",
  z_ai_web: "https://chat.z.ai/",
};

function cfgFor(id: WebProviderId, profileDir: string, encryptedStorageState = "") {
  return {
    id,
    name: id,
    enabled: true,
    loginUrl: LOGIN_URLS[id],
    models: [`${id}-model`],
    profileDir,
    proxy: { enabled: false, url: "", username: "", encryptedPassword: "" },
    encryptedStorageState,
    antiBot: {
      minJitterMs: 0,
      maxJitterMs: 0,
      maxConsecutiveTurns: 12,
      turnCooldownSeconds: 0,
    },
    selectorProfile: createDefaultSelectorProfile(id),
    requestsToday: 0,
    avgLatencyMs: 0,
    successRatePct: 100,
  };
}

test("AI Studio preserves an existing signed-in profile rather than overwriting rotated cookies", async () => {
  const driver = new PlaywrightDriver() as any;
  const cfg = cfgFor("ai_studio_web", "/mock/studio", encryptSecret(JSON.stringify({ cookies: [{ name: "SID", value: "fixture" }] })));
  const context = fakeRestoreContext();
  await driver.restoreSession(cfg, { ...context, cookies: async () => [{ name: "__Secure-1PSID" }] });
  assert.equal(context.cookieCalls.length, 0);
  await driver.restoreSession(cfg, { ...context, cookies: async () => [{ name: "CONSENT" }] });
  assert.equal(context.cookieCalls.length, 1);
});

test("Qwen proxy changes retire its cached CDP profile before acknowledging the save", async () => {
  const qwen = cfgFor("qwen_web", "/mock/qwen");
  const data = { webProviders: { qwen_web: qwen, ai_studio_web: cfgFor("ai_studio_web", "/mock/studio") } };
  const events: string[] = [];
  const driver = {
    async closeProfile(dir: string) {
      await Promise.resolve();
      events.push(`closed ${dir}`);
    },
    shutdown: () => assert.fail("a provider change must not shut down all browsers"),
  };
  const ctx = {
    store: {
      get: () => data,
      update: (mutate: (draft: typeof data) => void) => mutate(data),
      appendLog: () => {},
    },
    router: { getBrowserDriver: () => driver },
  };
  type Body = { enabled: boolean; url: string; username?: string; password?: string };
  type Handler = (req: { params: { id: string }; body: Body }, res: { json: () => void }) => Promise<void>;
  let handler!: Handler;
  const app = {
    get() {},
    post() {},
    delete() {},
    put(route: string, callback: Handler) {
      if (route === "/admin/providers/:id/proxy") handler = callback;
    },
  };
  registerProviderRoutes(app as never, ctx as never);
  const save = async (body: Body, id = "qwen_web") =>
    handler({ params: { id }, body }, { json: () => events.push("saved") });

  const first = { enabled: true, url: "http://first.invalid:8080" };
  const second = { enabled: true, url: "http://second.invalid:8080" };
  await save(first);
  await save({ ...first, url: ` ${first.url} ` });
  await save(second);
  const authenticated = { ...second, username: "proxy-user", password: "mock-password" };
  await save(authenticated);
  await save(authenticated);
  await save({ ...second, username: "proxy-user" });
  assert.equal(decryptSecret(qwen.proxy.encryptedPassword), "mock-password");
  await save({ ...authenticated, password: "changed-password" });
  await save({ ...second, enabled: false });
  assert.equal(qwen.proxy.enabled, false);
  await save(first, "ai_studio_web");
  await assert.rejects(save({ ...first, url: "bad" }), /Invalid proxy URL/);
  driver.closeProfile = async () => { throw new Error("profile stop failed"); };
  await assert.rejects(save(first), /profile stop failed/);
  assert.equal(qwen.proxy.enabled, false, "a failed close must leave the change retryable");
  assert.deepEqual(events, [
    "closed /mock/qwen", "saved", // enable
    "saved", // no change
    "closed /mock/qwen", "saved", // change server
    "closed /mock/qwen", "saved", // switch to authenticated Playwright
    "saved", // identical credentials
    "saved", // omitted password keeps the existing credential
    "closed /mock/qwen", "saved", // password-only change
    "closed /mock/qwen", "saved", // disable
    "saved", // unrelated provider
  ]);
});

/* -------------------------------------------------------------------------- */
/* Saved storageState -> new browser context (restart reuse)                  */
/* -------------------------------------------------------------------------- */

interface InitScriptCall {
  script: (arg: never) => void;
  arg: Record<string, unknown>;
}

function fakeRestoreContext() {
  const cookieCalls: unknown[][] = [];
  const scripts: InitScriptCall[] = [];
  return {
    cookieCalls,
    scripts,
    addCookies: async (cookies: unknown[]) => {
      cookieCalls.push(cookies);
    },
    addInitScript: async (script: (arg: never) => void, arg: Record<string, unknown>) => {
      scripts.push({ script, arg });
    },
  };
}

function runInitScript(call: InitScriptCall, origin: string, storage: Map<string, string>) {
  const windowObject: { top?: unknown } = {};
  windowObject.top = windowObject;
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = {
    window: globals.window,
    location: globals.location,
    localStorage: globals.localStorage,
  };
  globals.window = windowObject;
  globals.location = { origin };
  globals.localStorage = {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
  };
  try {
    (call.script as unknown as (arg: unknown) => void)(call.arg);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  }
}

test("saved storageState restores cookies everywhere and origin storage for AI Studio/Z.ai only", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-signin-parity-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const driver = new PlaywrightDriver() as any;

  for (const id of ["deepseek_web", "qwen_web", "ai_studio_web", "z_ai_web"] as WebProviderId[]) {
    const origin = new URL(LOGIN_URLS[id]).origin;
    const hostname = new URL(LOGIN_URLS[id]).hostname;
    const savedState = {
      cookies: [{ name: "sid", value: `cookie-${id}`, domain: hostname, path: "/" }],
      origins: [
        {
          origin,
          localStorage: [
            { name: "auth", value: `origin-${id}` },
            { name: "prefs", value: "compact" },
          ],
        },
      ],
    };
    const cfg = cfgFor(id, path.join(root, id), encryptSecret(JSON.stringify(savedState)));
    const context = fakeRestoreContext();
    await driver.restoreSession(cfg, context);

    assert.deepEqual(context.cookieCalls, [savedState.cookies], `${id}: saved cookies must be restored`);

    if (id === "qwen_web" || id === "deepseek_web") {
      // Qwen keeps its working CDP profile path unchanged, and DeepSeek only
      // imports userToken (covered by the dedicated test below) - not generic
      // origin keys.
      assert.equal(context.scripts.length, 0, `${id}: no generic origin-storage import`);
      continue;
    }
    assert.equal(context.scripts.length, 1, `${id}: expected one origin-storage init script`);
    const call = context.scripts[0];
    assert.equal(call.arg.origin, origin);
    assert.deepEqual(call.arg.entries, [
      { name: "auth", value: `origin-${id}` },
      { name: "prefs", value: "compact" },
    ]);

    // The init script applies the saved values once, then leaves the
    // provider's own rotated values alone on later navigations.
    const storage = new Map<string, string>();
    runInitScript(call, origin, storage);
    assert.equal(storage.get("auth"), `origin-${id}`);
    assert.equal(storage.get("prefs"), "compact");
    storage.set("auth", "rotated-by-provider");
    runInitScript(call, origin, storage);
    assert.equal(
      storage.get("auth"),
      "rotated-by-provider",
      `${id}: saved state must not overwrite once applied`,
    );

    // Another origin is never touched.
    const foreign = new Map<string, string>();
    runInitScript(call, "https://example.invalid", foreign);
    assert.equal(foreign.size, 0);
  }
});

test("a saved DeepSeek token is restored in the canonical envelope", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-signin-deepseek-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const driver = new PlaywrightDriver() as any;
  const origin = new URL(LOGIN_URLS.deepseek_web).origin;
  const cfg = cfgFor(
    "deepseek_web",
    path.join(root, "profile"),
    encryptSecret(
      JSON.stringify({
        cookies: [],
        origins: [{ origin, localStorage: [{ name: "userToken", value: "mock-" + "t".repeat(56) }] }],
      }),
    ),
  );
  const context = fakeRestoreContext();
  await driver.restoreSession(cfg, context);
  assert.equal(context.scripts.length, 1);
  const envelope = JSON.parse(String(context.scripts[0].arg.value)) as {
    value: string;
    __version: string;
  };
  assert.match(envelope.value, /^mock-t+$/);
  assert.equal(envelope.__version, "0");
});

/* -------------------------------------------------------------------------- */
/* Interactive sign-in: headed + provider start URL                           */
/* -------------------------------------------------------------------------- */

async function listenFakeDisplay(displayNumber: number): Promise<{ server: Server; socketPath: string }> {
  const socketPath = `/tmp/.X11-unix/X${displayNumber}`;
  await fs.promises.mkdir("/tmp/.X11-unix", { recursive: true });
  await fs.promises.rm(socketPath, { force: true });
  const server = createServer((socket) => socket.destroy());
  server.listen(socketPath);
  await once(server, "listening");
  return { server, socketPath };
}

function fakeInteractivePlaywright(
  captured: Array<Record<string, unknown>>,
  navigations: string[],
  navigationError?: Error,
) {
  const page = {
    goto: async (url: string) => {
      navigations.push(url);
      if (navigationError) throw navigationError;
      return { status: () => 200 };
    },
    url: () => navigations[navigations.length - 1] ?? "about:blank",
    title: async () => "Fake provider",
    viewportSize: () => ({ width: 1280, height: 800 }),
    mouse: {
      click: async () => {},
      move: async () => {},
      down: async () => {},
      up: async () => {},
      wheel: async () => {},
    },
    keyboard: { type: async () => {}, press: async () => {} },
  };
  return {
    chromium: {
      launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
        captured.push(options);
        return {
          pages: () => [page],
          newPage: async () => page,
          newCDPSession: async () => ({
            send: async (method: string) =>
              method === "Page.captureScreenshot" ? { data: "frame" } : undefined,
            on: () => {},
          }),
          addCookies: async () => {},
          addInitScript: async () => {},
          storageState: async () => ({ cookies: [], origins: [] }),
          close: async () => {},
        };
      },
      executablePath: () => "/nonexistent/fake-chromium",
    },
  };
}

test(
  "interactive sign-in for DeepSeek, AI Studio and Z.ai is headed and opens the provider login URL",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-signin-headed-"));
    const { server, socketPath } = await listenFakeDisplay(9881);
    const savedEnv = {
      display: process.env.DISPLAY,
      headless: process.env.WMADAPTER_BROWSER_HEADLESS,
    };
    t.after(async () => {
      if (savedEnv.display === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = savedEnv.display;
      if (savedEnv.headless === undefined) delete process.env.WMADAPTER_BROWSER_HEADLESS;
      else process.env.WMADAPTER_BROWSER_HEADLESS = savedEnv.headless;
      server.close();
      await fs.promises.rm(socketPath, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
    });
    // A reachable preset display keeps ensureDisplay() from spawning Xvfb.
    process.env.DISPLAY = ":9881";
    delete process.env.WMADAPTER_BROWSER_HEADLESS;

    const driver = new PlaywrightDriver();
    t.after(() => driver.shutdown());

    for (const id of ["deepseek_web", "ai_studio_web", "z_ai_web"] as WebProviderId[]) {
      const captured: Array<Record<string, unknown>> = [];
      const navigations: string[] = [];
      (driver as any).loadPlaywright = async () => fakeInteractivePlaywright(captured, navigations);
      const cfg = cfgFor(id, path.join(root, id));
      const session = await driver.openInteractiveStream(cfg as never, () => {});
      try {
        assert.equal(captured.length, 1, `${id}: expected one browser launch`);
        assert.equal(captured[0].headless, false, `${id}: interactive sign-in must be headed by default`);
        const args = captured[0].args as string[];
        for (const flag of WEBGL_FALLBACK_ARGS) {
          assert.ok(args.includes(flag), `${id}: sign-in launch must include ${flag}`);
        }
        if (id === "ai_studio_web") {
          assert.ok(
            args.includes("--disable-features=IsolateOrigins,site-per-process"),
            "AI Studio keeps its hardened Google launch args",
          );
        }
        assert.equal(navigations[0], LOGIN_URLS[id], `${id}: sign-in must start on the provider login URL`);
      } finally {
        await session.close();
      }
    }
  },
);

test("initial navigation fails when the context closes but keeps a timed-out preview available", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-signin-navigation-"));
  const driver = new PlaywrightDriver() as any;
  const cfg = cfgFor("deepseek_web", path.join(root, "profile"));
  t.after(async () => {
    await driver.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });

  let closeCount = 0;
  let frames = 0;
  function useBrowserWithNavigationError(error: Error) {
    const browser = fakeInteractivePlaywright([], [], error);
    driver.loadPlaywright = async () => browser;
    driver.openContext = async () => ({
      ...await browser.chromium.launchPersistentContext(cfg.profileDir, {}),
      close: async () => { closeCount++; },
    });
  }

  const contextClosed = new Error("Target page, context or browser has been closed");
  useBrowserWithNavigationError(contextClosed);
  await assert.rejects(driver.openInteractiveStream(cfg, () => { frames++; }), contextClosed);
  assert.equal(closeCount, 1, "The closed context should be cleaned up on failure");
  assert.equal(frames, 0, "A closed context cannot deliver a usable preview");

  useBrowserWithNavigationError(
    new Error("page.goto: Navigation timeout at https://example.invalid/closed"),
  );
  const session = await driver.openInteractiveStream(cfg, () => { frames++; });
  try {
    assert.match(session.initialNavigationMessage, /could not finish loading.*try Go again/i);
    assert.equal(frames, 1, "A timed-out navigation can still deliver a usable preview");
  } finally {
    await session.close();
  }
  assert.equal(closeCount, 2);
});

/* -------------------------------------------------------------------------- */
/* Health probe: visible password = login wall                               */
/* -------------------------------------------------------------------------- */

function fakeHealthPage(options: { password: boolean }) {
  const fakeDocument = {
    body: { innerText: "" },
    querySelectorAll: (selector: string) =>
      selector === 'input[type="password"]' && options.password ? [{ offsetParent: {} }] : [],
    querySelector: () => null,
  };
  return {
    goto: async () => ({ status: () => 200 }),
    waitForLoadState: async () => {},
    url: () => "https://example.invalid/",
    evaluate: async (fn: () => unknown) => {
      const globals = globalThis as unknown as Record<string, unknown>;
      globals.document = fakeDocument;
      try {
        return fn();
      } finally {
        delete globals.document;
      }
    },
  };
}

test("health reports a login wall for a visible password on DeepSeek, AI Studio and Z.ai", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-signin-health-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const driver = new PlaywrightDriver() as any;

  for (const id of ["deepseek_web", "ai_studio_web", "z_ai_web"] as WebProviderId[]) {
    const page = fakeHealthPage({ password: true });
    driver.loadPlaywright = async () => ({});
    driver.openContext = async () => ({
      newPage: async () => page,
      pages: () => [page],
      addCookies: async () => {},
      addInitScript: async () => {},
      close: async () => {},
    });
    const health = await driver.checkHealth(cfgFor(id, path.join(root, id)));
    assert.equal(health.ok, false, `${id}: a visible password field must not be reported healthy`);
    assert.equal(health.challengeType, "login_wall", `${id}: password field means login wall`);
  }
});

test("decryptSecret round-trips the saved storage state fixture", () => {
  const state = JSON.stringify({ cookies: [{ name: "sid", value: "1" }], origins: [] });
  assert.equal(decryptSecret(encryptSecret(state)), state);
});
