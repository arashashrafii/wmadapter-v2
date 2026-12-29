import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { attachExternalChrome, stopExternalChrome } from "../src/server/browser/externalChrome";
import { PlaywrightDriver } from "../src/server/browserDriver";

/**
 * Issue #67: a container sends all egress through one env proxy, but that
 * proxy's exit IP is blocked by DeepSeek's CloudFront. NO_PROXY used to apply
 * only to the server-side fetch client, so the sign-in browser still used the
 * proxy (and showed the raw 403). The env proxy now honours NO_PROXY for
 * browser launches too; an explicit provider proxy still wins.
 */

const emptyProxy = { enabled: false, url: "", username: "", encryptedPassword: "" };

const saved = { ...process.env };
function clearProxyEnv(): void {
  for (const key of [
    "WMADAPTER_PROXY_URL",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ]) {
    delete process.env[key];
  }
}
function restoreEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in saved)) delete process.env[key];
  }
  Object.assign(process.env, saved);
}

function fakeChromium(captured: Array<Record<string, unknown>>) {
  return {
    chromium: {
      launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
        captured.push(options);
        return { close: async () => {} };
      },
    },
  };
}

function provider(id: string, profileDir: string, loginUrl: string, proxy = emptyProxy) {
  return { id, name: id, profileDir, loginUrl, encryptedStorageState: "", proxy };
}

test("browser launch honours NO_PROXY for the env proxy and keeps it for other hosts", async (t) => {
  t.after(restoreEnv);
  clearProxyEnv();
  process.env.WMADAPTER_PROXY_URL = "http://127.0.0.1:2080";
  process.env.NO_PROXY = "deepseek.com";
  process.env.WMADAPTER_BROWSER_HEADLESS = "true";
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-noproxy-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const captured: Array<Record<string, unknown>> = [];
  const driver = new PlaywrightDriver() as any;
  const pw = fakeChromium(captured);

  // deepseek.com is excluded from the env proxy: the browser connects directly.
  await driver.openContext(pw, {
    ...provider("deepseek_web", path.join(profileDir, "ds"), "https://chat.deepseek.com/"),
  });
  assert.equal(captured[0].proxy, undefined, "DeepSeek must bypass the env proxy");

  // Every other provider keeps the env proxy (NO_PROXY is forwarded as a
  // Chromium bypass list, so only the listed hosts skip it).
  await driver.openContext(pw, {
    ...provider("qwen_web", path.join(profileDir, "qwen"), "https://chat.qwen.ai/"),
  });
  assert.equal((captured[1].proxy as { server: string }).server, "http://127.0.0.1:2080");
});

test("an explicit provider proxy still wins over NO_PROXY in the browser launch", async (t) => {
  t.after(restoreEnv);
  clearProxyEnv();
  process.env.WMADAPTER_PROXY_URL = "http://127.0.0.1:2080";
  process.env.NO_PROXY = "deepseek.com,google.com,qwen.ai";
  process.env.WMADAPTER_BROWSER_HEADLESS = "true";
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-noproxy-explicit-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const captured: Array<Record<string, unknown>> = [];
  const driver = new PlaywrightDriver() as any;
  await driver.openContext(
    fakeChromium(captured),
    provider("deepseek_web", profileDir, "https://chat.deepseek.com/", {
      enabled: true,
      url: "http://provider-proxy:8080",
      username: "",
      encryptedPassword: "",
    }),
  );
  assert.deepEqual(captured[0].proxy, { server: "http://provider-proxy:8080" });
});

test("NO_PROXY reaches Playwright as a Chromium proxy bypass list", async (t) => {
  t.after(restoreEnv);
  clearProxyEnv();
  process.env.WMADAPTER_PROXY_URL = "http://127.0.0.1:2080";
  // Mix a host that is already bypassed by default with the DeepSeek domains.
  process.env.NO_PROXY = "localhost,127.0.0.1,deepseek.com,.api.deepseek.com";
  process.env.WMADAPTER_BROWSER_HEADLESS = "true";
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-noproxy-args-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const captured: Array<Record<string, unknown>> = [];
  const driver = new PlaywrightDriver() as any;
  await driver.openContext(fakeChromium(captured), provider("z_ai_web", profileDir, "https://chat.z.ai/"));

  const proxy = captured[0].proxy as { server: string; bypass?: string };
  assert.equal(proxy.server, "http://127.0.0.1:2080");
  const rules = String(proxy.bypass ?? "").split(",");
  // Chromium's own bypass grammar: a leading dot matches the domain and its subdomains.
  assert.ok(rules.includes(".deepseek.com"), `expected .deepseek.com in ${proxy.bypass}`);
  assert.ok(rules.includes(".api.deepseek.com"), `expected .api.deepseek.com in ${proxy.bypass}`);
  // localhost / 127.0.0.1 are already bypassed by default and must not be duplicated.
  assert.ok(!rules.includes(".localhost"));
  assert.ok(!rules.includes(".127.0.0.1"));
});

test("external Chrome spawn gets --proxy-bypass-list only when a proxy is set", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "wmadapter-bypass-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const executable = join(dir, "fake-chrome");
  await writeFile(
    executable,
    [
      "#!/bin/sh",
      'for a in "$@"; do case "$a" in --user-data-dir=*) DIR="${a#--user-data-dir=}";; esac; done',
      'printf "%s\\n" "$@" > "$DIR/args.txt"',
      'printf "12345\\n/devtools/browser/fake\\n" > "$DIR/DevToolsActivePort"',
      "sleep 5",
      "",
    ].join("\n"),
  );
  await chmod(executable, 0o755);
  const connect = async () =>
    ({
      contexts: () => [
        {
          pages: () => [],
          newPage: async () => ({}),
          newCDPSession: async () => ({}),
          addCookies: async () => {},
          addInitScript: async () => {},
          storageState: async () => ({}),
        },
      ],
      close: async () => {},
      on: () => {},
    }) as never;

  const withoutProxy = join(dir, "without");
  await attachExternalChrome({
    profileDir: withoutProxy,
    executablePath: executable,
    headless: true,
    viewport: { width: 800, height: 600 },
    connect,
  });
  await stopExternalChrome(withoutProxy);
  const noProxyArgs = (await readFile(join(withoutProxy, "args.txt"), "utf8")).split("\n");
  assert.ok(!noProxyArgs.some((arg) => arg.startsWith("--proxy-bypass-list")), "no proxy, no bypass list");

  const withProxy = join(dir, "with");
  await attachExternalChrome({
    profileDir: withProxy,
    executablePath: executable,
    headless: true,
    viewport: { width: 800, height: 600 },
    proxyServer: "http://127.0.0.1:2080",
    proxyBypass: [".deepseek.com"],
    connect,
  });
  await stopExternalChrome(withProxy);
  const proxyArgs = (await readFile(join(withProxy, "args.txt"), "utf8")).split("\n");
  assert.ok(proxyArgs.includes("--proxy-server=http://127.0.0.1:2080"));
  assert.ok(
    proxyArgs.includes("--proxy-bypass-list=.deepseek.com"),
    `expected a bypass list (got: ${proxyArgs.join(" ")})`,
  );
});

test("sign-in panel reports a CloudFront block readably instead of the raw page", async (t) => {
  t.after(restoreEnv);
  clearProxyEnv();
  process.env.WMADAPTER_BROWSER_HEADLESS = "true";
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-signin-403-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const cloudfrontBody =
    "ERROR: The request could not be satisfied. Request blocked. We can't connect to the server for this app or website at this time.";
  const signInPage = (status: number, body: string) => ({
    goto: async () => ({ status: () => status }),
    url: () => "https://chat.deepseek.com/",
    title: async () => "ERROR: The request could not be satisfied",
    evaluate: async <T,>() => body as unknown as T,
    viewportSize: () => ({ width: 1280, height: 800 }),
    mouse: { click: async () => {}, move: async () => {}, down: async () => {}, up: async () => {}, wheel: async () => {} },
    keyboard: { type: async () => {}, press: async () => {} },
  });
  const fakePw = (page: ReturnType<typeof signInPage>) => ({
    chromium: {
      launchPersistentContext: async () => ({
        pages: () => [page],
        newPage: async () => page,
        newCDPSession: async () => ({
          send: async (method: string) =>
            method === "Page.captureScreenshot" ? { data: "aGVsbG8=" } : {},
          on: () => {},
        }),
        addCookies: async () => {},
        addInitScript: async () => {},
        storageState: async () => ({ cookies: [], origins: [] }),
        close: async () => {},
      }),
      executablePath: () => "/nonexistent/fake-chromium",
    },
  });

  const cfg = provider("deepseek_web", profileDir, "https://chat.deepseek.com/");

  // HTTP 403 from the edge.
  let driver = new PlaywrightDriver() as any;
  driver.loadPlaywright = async () => fakePw(signInPage(403, cloudfrontBody));
  let session = await driver.openInteractiveStream(cfg, () => {});
  assert.match(String(session.initialNavigationMessage), /403/);
  assert.match(String(session.initialNavigationMessage), /CloudFront|WAF/);
  assert.match(String(session.initialNavigationMessage), /NO_PROXY/);
  await session.close();
  await driver.shutdown();

  // CloudFront can serve the block page with a 2xx status: the body must still
  // be recognised, otherwise the owner sees a "successful" blank page.
  driver = new PlaywrightDriver() as any;
  driver.loadPlaywright = async () => fakePw(signInPage(200, cloudfrontBody));
  session = await driver.openInteractiveStream(cfg, () => {});
  assert.match(String(session.initialNavigationMessage), /Request blocked/);
  await session.close();
  await driver.shutdown();
});
