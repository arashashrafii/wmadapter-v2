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
 * Issue #56 follow-up: in GPU-less environments (Docker/Xvfb) Chromium
 * returned null WebGL contexts because no ANGLE backend could initialize,
 * unlike any normal desktop Chrome. Provider verification pages probe
 * WebGL, so every launch must carry the software-rendering fallback flags
 * that restore a functional (SwiftShader) WebGL implementation.
 */

const WEBGL_FALLBACK_ARGS = ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"];
const unixOnly = process.platform === "win32";

test(
  "external (CDP) Chrome spawn carries the software WebGL fallback flags",
  { skip: unixOnly },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "webgl-args-"));
    const profileDir = join(dir, "profile");
    t.after(async () => {
      await stopExternalChrome(profileDir);
      await rm(dir, { recursive: true, force: true });
    });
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

    await attachExternalChrome({
      profileDir,
      executablePath: executable,
      headless: true,
      viewport: { width: 800, height: 600 },
      connect: async () =>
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
        }) as never,
    });

    const args = (await readFile(join(profileDir, "args.txt"), "utf8")).split("\n").filter(Boolean);
    for (const flag of WEBGL_FALLBACK_ARGS) {
      assert.ok(args.includes(flag), `external Chrome spawn must include ${flag} (got: ${args.join(" ")})`);
    }
    await stopExternalChrome(profileDir);
  },
);

test("Playwright-owned launches carry the software WebGL fallback flags (including hardened Google args)", async (t) => {
  const savedHeadless = process.env.WMADAPTER_BROWSER_HEADLESS;
  t.after(() => {
    if (savedHeadless === undefined) delete process.env.WMADAPTER_BROWSER_HEADLESS;
    else process.env.WMADAPTER_BROWSER_HEADLESS = savedHeadless;
  });
  delete process.env.WMADAPTER_BROWSER_HEADLESS;

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-webgl-args-"));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));

  const captured: Array<Record<string, unknown>> = [];
  const fakePw = {
    chromium: {
      launchPersistentContext: async (_dir: string, options: Record<string, unknown>) => {
        captured.push(options);
        return { close: async () => {} };
      },
    },
  };
  const driver = new PlaywrightDriver() as any;

  for (const id of ["deepseek_web", "ai_studio_web"]) {
    captured.length = 0;
    const cfg = {
      id,
      name: "Fake Web",
      profileDir: path.join(profileDir, id),
      loginUrl: "https://example.invalid/login",
      encryptedStorageState: "",
      proxy: { enabled: false, url: "", username: "", encryptedPassword: "" },
    };
    await driver.openContext(fakePw, cfg);
    assert.equal(captured.length, 1, `${id}: expected one persistent context launch`);
    const args = captured[0].args as string[];
    for (const flag of WEBGL_FALLBACK_ARGS) {
      assert.ok(args.includes(flag), `${id}: Playwright-owned args must include ${flag} (got: ${args.join(" ")})`);
    }
  }
});
