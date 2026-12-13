import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { attachWebSockets } from "../src/server/app/websocket";
import { PlaywrightDriver } from "../src/server/browserDriver";
import { signSessionToken } from "../src/server/crypto";
import { SESSION_COOKIE_NAME } from "../src/server/http/auth";
import type { AppContext } from "../src/server/app/context";

const manual = process.env.WMADAPTER_TEST_POINTER_DEMO === "true";
const external = manual || process.env.WMADAPTER_TEST_EXTERNAL_CHROME === "true";
const externalHeadless = process.env.WMADAPTER_TEST_EXTERNAL_HEADLESS === "true";

test(
  "remote canvas forwards scaled movement and release to a local Chromium page",
  {
    skip: !process.env.WMADAPTER_BROWSER_EXECUTABLE,
    timeout: manual ? 0 : 30000,
  },
  async (t) => {
    process.env.WMADAPTER_SESSION_SECRET = (await import("node:crypto")).randomBytes(32).toString("hex");
    process.env.WMADAPTER_BROWSER_HEADLESS = "true";
    const profileDir = await mkdtemp(join(tmpdir(), "pointer-test-"));
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        loader: "tsx",
        contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { RemoteBrowserModal } from "./src/components/RemoteBrowserModal";
      function Demo() {
        const [open, setOpen] = React.useState(true);
        return open ? <RemoteBrowserModal
          provider={{id:"qwen_web", name:"Local Chrome demo"}} onClose={()=>setOpen(false)} onSessionSaved={async()=>{}}/>
          : <button onClick={()=>setOpen(true)}>Reconnect to local Chrome</button>;
      }
      createRoot(document.querySelector("main")).render(<Demo/>);
    `,
      },
      bundle: true,
      write: false,
    });
    const reports: Array<number[][]> = [];
    const assets = "dist/public/assets";
    const cssFile = manual ? (await readdir(assets)).find((file) => file.endsWith(".css")) : undefined;
    const css = cssFile ? await readFile(join(assets, cssFile)) : "";
    const server = createServer(async (req, res) => {
      if (req.url === "/events") {
        let body = "";
        for await (const chunk of req) body += chunk;
        reports.push(JSON.parse(body));
        res.end();
      } else if (req.url === "/panel.css") {
        res.setHeader("Content-Type", "text/css");
        res.end(css);
      } else if (req.url === "/app.js") {
        res.setHeader("Content-Type", "application/javascript");
        res.end(bundle.outputFiles[0].contents);
      } else if (req.url === "/target") {
        if (manual) {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(`<!doctype html><title>Local Chrome input demo</title>
            <style>
              body { margin: 24px; font: 20px system-ui; background: #e2e8f0; user-select: none }
              #handle { position: absolute; left: 80px; top: 210px; padding: 18px;
                background: #1d4ed8; color: white; border-radius: 12px; cursor: grab; touch-action: none }
            </style>
            <h1>Local Chrome input demo</h1>
            <p>Tab ID <strong id="id"></strong></p>
            <p id="status">Drag the blue box from inside the panel.</p>
            <div id="handle">Drag me</div>
            <script>
              document.querySelector('#id').textContent = crypto.randomUUID().slice(0, 8);
              const handle = document.querySelector('#handle');
              const status = document.querySelector('#status');
              let grab;
              handle.onpointerdown = e => {
                grab = [e.offsetX, e.offsetY];
                handle.setPointerCapture(e.pointerId);
                status.textContent = 'Pressed at ' + e.clientX + ', ' + e.clientY;
              };
              handle.onpointermove = e => {
                if (!grab) return;
                handle.style.left = (e.clientX - grab[0]) + 'px';
                handle.style.top = (e.clientY - grab[1]) + 'px';
                status.textContent = 'Moving at ' + e.clientX + ', ' + e.clientY;
              };
              handle.onpointerup = e => {
                grab = null;
                status.textContent = 'Released at ' + e.clientX + ', ' + e.clientY;
              };
              handle.onlostpointercapture = () => { grab = null; };
            </script>`);
          return;
        }
        res.end(`<body style="user-select:none">Local pointer test<script>
        let points = [];
        onpointerdown = e => points = [[e.clientX,e.clientY]];
        onpointermove = e => { if(e.buttons) points.push([e.clientX,e.clientY]); };
        onpointerup = e => {
          points.push([e.clientX,e.clientY]);
          fetch('/events',{method:'POST',body:JSON.stringify(points)});
        };
      </script>`);
      } else {
        if (manual) {
          res.setHeader(
            "Set-Cookie",
            `${SESSION_COOKIE_NAME}=${signSessionToken()}; HttpOnly; SameSite=Strict; Path=/`,
          );
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(
            '<!doctype html><title>Remote Chrome demo</title><link rel="stylesheet" href="/panel.css"><style>body{background:#0f172a;color:#fff}canvas{display:block;width:auto;height:auto;max-width:100%;max-height:100%}</style><main></main><script src="/app.js"></script>',
          );
          return;
        }
        res.end(
          '<style>canvas{position:fixed;left:10px;top:10px;border:1px solid;width:993.328125px;height:589.78125px}</style><main></main><script src="/app.js"></script>',
        );
      }
    });
    server.listen(manual ? 11557 : 0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const origin = "http://127.0.0.1:" + addr.port;
    const provider = { id: "qwen_web", profileDir, loginUrl: origin + "/target", proxy: { enabled: false } };
    const driver = new PlaywrightDriver();
    let assertSessionRetained = async () => {};
    if (external) {
      const chrome = spawn(
        process.env.WMADAPTER_BROWSER_EXECUTABLE!,
        [
          `--user-data-dir=${profileDir}`,
          "--remote-debugging-port=0",
          "--no-first-run",
          ...(externalHeadless ? ["--headless"] : []),
          provider.loginUrl,
        ],
        { stdio: "ignore" },
      );
      const done = once(chrome, "exit");
      t.after(async () => {
        chrome.kill();
        await done;
      });
      let port = "";
      for (let i = 0; i < 100 && !port; i++) {
        port = await readFile(join(profileDir, "DevToolsActivePort"), "utf8")
          .then((file) => file.split("\n")[0])
          .catch(() => "");
        if (!port) await delay(50);
      }
      assert.match(port, /^\d+$/);
      const connect = () => chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const initial = await connect();
      const page = initial.contexts()[0].pages()[0];
      await page.waitForURL(provider.loginUrl);
      await page.evaluate(() => {
        document.body.dataset.fixture = "retained";
      });
      await initial.close();
      assertSessionRetained = async () => {
        const connection = await connect();
        try {
          assert.equal(
            await connection.contexts()[0].pages()[0].locator("body").getAttribute("data-fixture"),
            "retained",
          );
        } finally {
          await connection.close();
        }
      };
      // Reuse the production screencast and pointer handlers with a local-only
      // fixture adapter. Closing it disconnects CDP without closing Chrome.
      t.mock.method(driver, "loadPlaywright" as keyof PlaywrightDriver, async () => ({
        chromium: {
          async launchPersistentContext() {
            const connection = await connect();
            const context = connection.contexts()[0];
            const tab = context.pages()[0];
            await tab.setViewportSize({ width: 1100, height: 700 });
            return {
              pages: () => [
                {
                  goto: async () => null,
                  url: () => tab.url(),
                  title: () => tab.title(),
                  mouse: tab.mouse,
                  keyboard: tab.keyboard,
                  viewportSize: () => tab.viewportSize(),
                },
              ],
              newCDPSession: () => context.newCDPSession(tab),
              close: () => connection.close(),
            };
          },
        },
      }));
    }
    const sockets = attachWebSockets(server, {
      store: { get: () => ({ webProviders: { qwen_web: provider } }) },
      router: { getBrowserDriver: () => driver },
    } as unknown as AppContext);
    t.after(async () => {
      for (const socket of sockets) socket.close();
      server.close();
      await driver.shutdown();
      await rm(profileDir, { recursive: true, force: true, maxRetries: 5 });
    });
    if (manual) {
      console.log(`Local Chrome demo ready at ${origin}/`);
      await once(process, "SIGINT");
      return;
    }
    const browser = await chromium.launch({ executablePath: process.env.WMADAPTER_BROWSER_EXECUTABLE });
    try {
      const page = await browser.newPage();
      await page
        .context()
        .addCookies([{ url: origin, name: SESSION_COOKIE_NAME, value: signSessionToken() }]);
      await page.goto(origin);
      await page.getByText("Browser ready.", { exact: false }).waitFor({ timeout: 8000 });
      await page.getByText("Live provider page", { exact: false }).waitFor({ timeout: 5000 });
      const waitForImage = () =>
        page.waitForFunction(
          () => {
            const canvas = document.querySelector("canvas");
            return canvas?.getContext("2d")?.getImageData(20, 20, 1, 1).data[3] === 255;
          },
          undefined,
          { timeout: 5000 },
        );
      await waitForImage();
      if (external) {
        await page.reload();
        await page.getByText("Browser ready.", { exact: false }).waitFor({ timeout: 8000 });
        await waitForImage();
        await assertSessionRetained();
      }
      const [w, h] = await page
        .locator("canvas")
        .evaluate((c) => [(c as HTMLCanvasElement).width, (c as HTMLCanvasElement).height]);
      for (const path of [
        [
          [2, 3],
          [214, 177],
          [503, 289],
          [991, 587],
        ],
        [
          [980, 550],
          [400, 200],
          [-5, -5],
        ],
      ]) {
        const [[x, y], ...moves] = path;
        await page.mouse.move(x + 11, y + 11);
        await page.mouse.down();
        for (const [mx, my] of moves) await page.mouse.move(mx + 11, my + 11);
        await page.mouse.up();
      }
      for (let i = 0; i < 100 && reports.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(reports.length, 2);
      const point = (x: number, y: number) => [
        Math.round((x * w) / 993.328125),
        Math.round((y * h) / 589.78125),
      ];
      assert.deepEqual(reports[0].slice(0, 4), [
        point(2, 3),
        point(214, 177),
        point(503, 289),
        point(991, 587),
      ]);
      assert.deepEqual(reports[0].at(-1), point(991, 587));
      assert.deepEqual(reports[1].at(-1), [0, 0]);
      t.diagnostic(JSON.stringify({ w, h, reports }));
    } finally {
      await browser.close();
    }
  },
);
