import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:net";
import { once } from "node:events";
import { PlaywrightDriver } from "../src/server/browserDriver";

/**
 * Issue #56: interactive remote sign-in streams must launch headed by
 * default. The trap was the Playwright-owned fallback (used when Qwen cannot
 * attach over CDP, e.g. an authenticated proxy): it defaulted to headless
 * unless WMADAPTER_BROWSER_HEADLESS=false was set explicitly, so simply
 * configuring a proxy silently regressed sign-in to the headless mode that
 * provider verification walls reject. Background launches keep their
 * historical headless default, and an explicit HEADLESS=true still wins.
 */

const unixOnly = process.platform === "win32";

function fakePage() {
  return {
    goto: async () => ({ status: () => 200 }),
    url: () => "https://example.invalid/login",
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
}

function fakePlaywright(captured: Array<Record<string, unknown>>) {
  const page = fakePage();
  return {
    chromium: {
      // No connectOverCDP on purpose: forces the Playwright-owned fallback
      // whose default this test pins.
      launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
        captured.push(options);
        return {
          pages: () => [page],
          newPage: async () => page,
          newCDPSession: async () => ({ send: async () => ({}), on: () => {} }),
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

async function listenFakeDisplay(displayNumber: number): Promise<{ server: Server; socketPath: string }> {
  const socketPath = `/tmp/.X11-unix/X${displayNumber}`;
  await fs.promises.mkdir("/tmp/.X11-unix", { recursive: true });
  await fs.promises.rm(socketPath, { force: true });
  const server = createServer((socket) => socket.destroy());
  server.listen(socketPath);
  await once(server, "listening");
  return { server, socketPath };
}

test(
  "interactive sign-in launches headed by default; background stays headless; explicit true wins",
  { skip: unixOnly },
  async (t) => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-interactive-headless-"));
    const { server, socketPath } = await listenFakeDisplay(9879);
    const savedEnv = {
      headless: process.env.WMADAPTER_BROWSER_HEADLESS,
      display: process.env.DISPLAY,
    };
    t.after(async () => {
      if (savedEnv.headless === undefined) delete process.env.WMADAPTER_BROWSER_HEADLESS;
      else process.env.WMADAPTER_BROWSER_HEADLESS = savedEnv.headless;
      if (savedEnv.display === undefined) delete process.env.DISPLAY;
      else process.env.DISPLAY = savedEnv.display;
      server.close();
      await fs.promises.rm(socketPath, { force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
    });
    // A reachable preset display keeps ensureDisplay() from spawning Xvfb.
    process.env.DISPLAY = ":9879";

    const cfg = {
      id: "deepseek_web",
      name: "Fake Web",
      profileDir,
      loginUrl: "https://example.invalid/login",
      encryptedStorageState: "",
      proxy: { enabled: false, url: "", username: "", encryptedPassword: "" },
    };

    delete process.env.WMADAPTER_BROWSER_HEADLESS;
    const captured: Array<Record<string, unknown>> = [];
    const driver = new PlaywrightDriver() as any;
    driver.loadPlaywright = async () => fakePlaywright(captured);

    // Interactive stream with no env configuration: headed.
    const session = await driver.openInteractiveStream(cfg, () => {});
    assert.equal(captured.length, 1);
    assert.equal(captured[0].headless, false, "interactive sign-in must default to headed");
    await session.close();

    // Background launch with no env configuration: unchanged headless default.
    captured.length = 0;
    await driver.openContext(fakePlaywright(captured), cfg);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].headless, true, "background launches keep the headless default");

    // Explicit WMADAPTER_BROWSER_HEADLESS=true still wins over the interactive default.
    process.env.WMADAPTER_BROWSER_HEADLESS = "true";
    captured.length = 0;
    const forced = await driver.openInteractiveStream(cfg, () => {});
    assert.equal(captured.length, 1);
    assert.equal(captured[0].headless, true, "explicit headless=true must be honored");
    await forced.close();
    await driver.shutdown();
  },
);
