import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

import { PlaywrightDriver } from "../src/server/browserDriver";
import type { StoredWebProviderConfig } from "../src/server/store";

const hasXvfb = (() => {
  try {
    execFileSync("which", ["Xvfb"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

async function until(check: () => unknown, label: string) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test(
  "Qwen sign-in browser stays running and later work uses the same session",
  { skip: !process.env.WMADAPTER_BROWSER_EXECUTABLE, timeout: 60_000 },
  async (t) => {
    process.env.WMADAPTER_BROWSER_HEADLESS = hasXvfb ? "false" : "true";
    process.env.WMADAPTER_PAGE_SETTLE_MS = "1000";
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-browser-"));
    const requests: Array<{ cookie: string; agent: string }> = [];
    const reports: Array<{ loads: string; webdriver: boolean }> = [];
    const server = createServer(async (req, res) => {
      if (req.url === "/report") {
        let body = "";
        for await (const chunk of req) body += chunk;
        reports.push(JSON.parse(body));
        res.end();
        return;
      }
      if (req.url === "/") {
        requests.push({ cookie: req.headers.cookie ?? "", agent: String(req.headers["user-agent"]) });
      }
      res.setHeader("Content-Type", "text/html");
      // A click signs in with a session cookie, which dies with the browser process.
      res.end(`<textarea></textarea><script>
        sessionStorage.loads = Number(sessionStorage.loads || 0) + 1;
        addEventListener("click", () => {
          document.cookie = "signed_in=yes";
          fetch("/report", { method: "POST", body: JSON.stringify({ loads: sessionStorage.loads, webdriver: navigator.webdriver }) });
        });
      </script>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const cfg = {
      id: "qwen_web",
      name: "Qwen",
      enabled: true,
      profileDir,
      loginUrl: `http://127.0.0.1:${address.port}/`,
      encryptedStorageState: "",
      proxy: { enabled: false, url: "", username: "", encryptedPassword: "" },
      selectorProfile: { selectors: {} },
    } as unknown as StoredWebProviderConfig;
    const driver = new PlaywrightDriver();
    t.after(async () => {
      await driver.shutdown();
      server.close();
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
    });

    let frames = 0;
    const first = await driver.openInteractiveStream(cfg, () => (frames += 1));
    await until(() => frames > 0, "first frame");
    await first.click(200, 200);
    await until(() => reports.length === 1, "sign-in");
    assert.equal(reports[0].webdriver, false);
    await first.close();

    frames = 0;
    const second = await driver.openInteractiveStream(cfg, () => (frames += 1));
    await until(() => frames > 0, "frame after reconnect");
    await second.click(200, 200);
    await until(() => reports.length === 2, "click after reconnect");
    assert.equal(reports[1].loads, "1", "reopening the panel must not reload the page");
    await second.close();

    // A background task attaches to the same process, so the session cookie is still there.
    await driver.verifySelectors(cfg, { promptInput: ["textarea"] } as never);
    assert.match(requests.at(-1)!.cookie, /signed_in=yes/);
    if (hasXvfb) assert.doesNotMatch(requests[0].agent, /Headless/);

    await driver.closeProfile(profileDir);
    const afterStop = await driver.openInteractiveStream(cfg, () => {});
    assert.doesNotMatch(requests.at(-1)!.cookie, /signed_in=yes/);
    await afterStop.close();
  },
);
