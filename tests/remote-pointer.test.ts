import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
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

test(
  "remote canvas forwards scaled movement and release to a local Chromium page",
  {
    skip: !process.env.WMADAPTER_BROWSER_EXECUTABLE,
    timeout: 30000,
  },
  async (t) => {
    process.env.WMADAPTER_SESSION_SECRET = "local-pointer-test-only";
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
      createRoot(document.querySelector("main")).render(<RemoteBrowserModal
        provider={{id:"qwen_web", name:"Local"}} onClose={()=>{}} onSessionSaved={async()=>{}}/>);
    `,
      },
      bundle: true,
      write: false,
    });
    const reports: Array<number[][]> = [];
    const server = createServer(async (req, res) => {
      if (req.url === "/events") {
        let body = "";
        for await (const chunk of req) body += chunk;
        reports.push(JSON.parse(body));
        res.end();
      } else if (req.url === "/app.js") {
        res.setHeader("Content-Type", "application/javascript");
        res.end(bundle.outputFiles[0].contents);
      } else if (req.url === "/target") {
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
        res.end(
          '<style>canvas{position:fixed;left:10px;top:10px;border:1px solid;width:993.328125px;height:589.78125px}</style><main></main><script src="/app.js"></script>',
        );
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const origin = "http://127.0.0.1:" + addr.port;
    const provider = { id: "qwen_web", profileDir, loginUrl: origin + "/target", proxy: { enabled: false } };
    const driver = new PlaywrightDriver();
    const sockets = attachWebSockets(server, {
      store: { get: () => ({ webProviders: { qwen_web: provider } }) },
      router: { getBrowserDriver: () => driver },
    } as unknown as AppContext);
    t.after(async () => {
      for (const socket of sockets) socket.close();
      server.close();
      await rm(profileDir, { recursive: true, force: true, maxRetries: 5 });
    });
    const browser = await chromium.launch({ executablePath: process.env.WMADAPTER_BROWSER_EXECUTABLE });
    try {
      const page = await browser.newPage();
      await page
        .context()
        .addCookies([{ url: origin, name: SESSION_COOKIE_NAME, value: signSessionToken() }]);
      await page.goto(origin);
      await page.getByText("Browser ready.", { exact: false }).waitFor({ timeout: 8000 });
      await page.getByText("Live provider page", { exact: false }).waitFor({ timeout: 5000 });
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
