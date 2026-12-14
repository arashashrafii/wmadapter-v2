import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Chromium processes that outlive individual Playwright connections.
 *
 * The gateway starts Chromium itself and Playwright attaches over CDP, so the
 * browser the user signed in to is the same one that later serves chat turns.
 * Closing an attachment only disconnects; `stop` is what ends the browser.
 */

export interface CdpBrowser {
  contexts(): Array<Record<string, any>>;
  close(): Promise<void>;
  on(event: "disconnected", listener: () => void): void;
}

export interface ExternalChromeOptions {
  profileDir: string;
  executablePath: string;
  headless: boolean;
  viewport: { width: number; height: number };
  proxyServer?: string;
  connect(endpoint: string): Promise<CdpBrowser>;
}

interface RunningChrome {
  process: ChildProcess;
  endpoint: Promise<string>;
  appliedStates: Set<string>;
}

const running = new Map<string, RunningChrome>();
let display: Promise<string> | undefined;
let displayProcess: ChildProcess | undefined;
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const chrome of running.values()) chrome.process.kill();
    displayProcess?.kill();
  });
}

/** Headed Chromium needs an X server; reuse DISPLAY or start a private Xvfb. */
function ensureDisplay(): Promise<string> {
  if (process.env.DISPLAY) return Promise.resolve(process.env.DISPLAY);
  display ??= new Promise((resolve, reject) => {
    const server = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1920x1080x24", "-nolisten", "tcp"], {
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    displayProcess = server;
    const fail = () => {
      display = undefined;
      reject(new Error("Headed sign-in needs Xvfb. Install it or set WMADAPTER_BROWSER_HEADLESS=true."));
    };
    server.once("error", fail);
    server.once("exit", fail);
    let output = "";
    const pipe = server.stdio[3] as NodeJS.ReadableStream & { unref?: () => void };
    pipe.on("data", (chunk) => {
      output += String(chunk);
      if (!output.includes("\n")) return;
      pipe.unref?.();
      server.unref();
      resolve(`:${output.trim()}`);
    });
  });
  return display;
}

async function start(options: ExternalChromeOptions): Promise<RunningChrome> {
  installExitHook();
  const env = { ...process.env };
  if (!options.headless) env.DISPLAY = await ensureDisplay();

  // Another caller may have started this profile while the display was starting.
  const existing = running.get(options.profileDir);
  if (existing) return existing;

  fs.mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
  const portFile = path.join(options.profileDir, "DevToolsActivePort");
  fs.rmSync(portFile, { force: true });
  const child = spawn(
    options.executablePath,
    [
      `--user-data-dir=${options.profileDir}`,
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      // Chromium reports navigator.webdriver for an ephemeral debugging port without this.
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--password-store=basic",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--lang=en-US",
      `--window-size=${options.viewport.width},${options.viewport.height}`,
      ...(options.proxyServer ? [`--proxy-server=${options.proxyServer}`] : []),
      ...(options.headless ? ["--headless=new"] : []),
      "about:blank",
    ],
    { stdio: "ignore", env },
  );
  child.unref();

  const endpoint = (async () => {
    let spawnError: Error | undefined;
    child.once("error", (error) => (spawnError = error));
    for (let attempt = 0; attempt < 200; attempt++) {
      if (spawnError || child.exitCode !== null || child.signalCode !== null) break;
      const port = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").split("\n")[0] : "";
      if (/^\d+$/.test(port)) return `http://127.0.0.1:${port}`;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    child.kill();
    throw new Error("Could not start Chromium for this profile. Close other browsers using it and retry.");
  })();

  const chrome: RunningChrome = { process: child, endpoint, appliedStates: new Set() };
  running.set(options.profileDir, chrome);
  const forget = () => {
    if (running.get(options.profileDir) === chrome) running.delete(options.profileDir);
  };
  child.once("exit", forget);
  child.once("error", forget);
  endpoint.catch(forget);
  return chrome;
}

/**
 * Connects to the profile's browser, starting it if needed. The result behaves
 * like a persistent context whose `close` only disconnects.
 */
export async function attachExternalChrome(options: ExternalChromeOptions) {
  const chrome = running.get(options.profileDir) ?? (await start(options));
  const browser = await options.connect(await chrome.endpoint);
  const context = browser.contexts()[0];
  return {
    external: true as const,
    pages: () => context.pages(),
    newPage: () => context.newPage(),
    newCDPSession: (page: unknown) => context.newCDPSession(page),
    addCookies: (cookies: unknown[]) => context.addCookies(cookies),
    addInitScript: (script: unknown, arg: unknown) => context.addInitScript(script, arg),
    storageState: () => context.storageState(),
    on: (_event: "close", listener: () => void) => browser.on("disconnected", listener),
    close: () => browser.close(),
    /**
     * True the first time a saved credential is seen by this browser process.
     * Re-importing it later would overwrite cookies the provider has rotated.
     */
    claimState(state: string): boolean {
      const key = crypto.createHash("sha256").update(state).digest("hex");
      if (chrome.appliedStates.has(key)) return false;
      chrome.appliedStates.add(key);
      return true;
    },
  };
}

export async function stopExternalChrome(profileDir: string): Promise<void> {
  const chrome = running.get(profileDir);
  if (!chrome) return;
  running.delete(profileDir);
  const child = chrome.process;
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.ref();
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill();
  });
}

export async function stopAllExternalChrome(): Promise<void> {
  await Promise.all([...running.keys()].map(stopExternalChrome));
}
