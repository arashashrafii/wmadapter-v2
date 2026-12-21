import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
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
  /** Hosts that must skip `proxyServer` (Chromium `--proxy-bypass-list` rules). */
  proxyBypass?: string[];
  connect(endpoint: string): Promise<CdpBrowser>;
}

/**
 * Software WebGL fallback for GPU-less environments (containers/Xvfb):
 * without it Chromium has no ANGLE backend to initialize and WebGL
 * contexts come back null, unlike any normal desktop Chrome (issue #56).
 * Chromium accepts these flags generally; keeping a functional software
 * WebGL matters more than the renderer identity on such hosts.
 */
export const WEBGL_FALLBACK_ARGS = [
  "--use-gl=angle",
  "--use-angle=swiftshader",
  "--enable-unsafe-swiftshader",
] as const;

interface RunningChrome {
  process: ChildProcess;
  endpoint: Promise<string>;
  appliedStates: Set<string>;
}

const running = new Map<string, RunningChrome>();
let display: Promise<string> | undefined;
let displayProcess: ChildProcess | undefined;
let exitHookInstalled = false;

/** Local X11 socket for a display name, or null for displays we cannot probe (e.g. SSH X forwarding). */
export function x11SocketPath(display: string): string | null {
  const value = display.trim();
  const local =
    value.startsWith(":") ||
    value.startsWith("unix:") ||
    value.startsWith("unix/:") ||
    value.startsWith("localhost:") ||
    value.startsWith("127.0.0.1:");
  if (!local) return null;
  const match = /(\d+)(?:\.\d+)?$/.exec(value);
  if (!match) return null;
  return `/tmp/.X11-unix/X${match[1]}`;
}

export function canConnectUnixSocket(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(timeoutMs, () => done(false));
  });
}

/**
 * True when Chromium could actually use this display. A preset DISPLAY (the
 * Docker image exports :99 for its shell-started Xvfb) is not proof of a live
 * server: that Xvfb can die on its own, leaving a stale socket file that
 * accepts nothing, and headed Chromium then exits with "Missing X server".
 * Non-local displays cannot be probed this way and are trusted as before.
 */
export async function isDisplayReachable(display: string): Promise<boolean> {
  const socketPath = x11SocketPath(display);
  if (!socketPath) return true;
  return canConnectUnixSocket(socketPath);
}

/**
 * Removes a stale Chromium process-singleton lock from a profile directory.
 *
 * Chromium writes `SingletonLock -> <hostname>-<pid>` and refuses to relaunch
 * ("profile appears to be in use by another Chromium process ... on another
 * computer") when the lock names a different host — exactly what a bind-mounted
 * profile looks like after the container is recreated under a new hostname.
 * The lock is only removed when it cannot belong to a live local Chromium: a
 * different hostname, or a same-host pid that no longer exists (EPERM counts
 * as alive). Returns true when a stale lock was cleared.
 */
export function removeStaleSingletonLock(profileDir: string): boolean {
  const lockPath = path.join(profileDir, "SingletonLock");
  let target: string;
  try {
    target = fs.readlinkSync(lockPath);
  } catch {
    return false;
  }
  const match = /^(.+)-(\d+)$/.exec(target.trim());
  if (!match) return false;
  const [, hostname, pidText] = match;
  let stale = hostname !== os.hostname();
  if (!stale) {
    try {
      process.kill(Number(pidText), 0);
    } catch (error) {
      stale = (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  if (!stale) return false;
  for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
    try {
      fs.unlinkSync(path.join(profileDir, name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  console.error(
    `Removed stale Chromium SingletonLock in ${profileDir} (lock holder ${target} is not a live local process).`,
  );
  return true;
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const chrome of running.values()) chrome.process.kill();
    displayProcess?.kill();
  });
}

/**
 * Headed Chromium needs an X server; reuse DISPLAY when it is actually
 * reachable, otherwise start a private Xvfb (and reuse it for later calls).
 */
export async function ensureDisplay(): Promise<string> {
  const preset = process.env.DISPLAY;
  if (preset && (await isDisplayReachable(preset))) return preset;
  if (preset) console.error(`Display ${preset} is not reachable; starting a private Xvfb instead.`);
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
  removeStaleSingletonLock(options.profileDir);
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
      ...WEBGL_FALLBACK_ARGS,
      `--window-size=${options.viewport.width},${options.viewport.height}`,
      ...(options.proxyServer ? [`--proxy-server=${options.proxyServer}`] : []),
      // Chromium only accepts a bypass list together with a proxy; never pass
      // one otherwise (it would silently do nothing or confuse a later launch).
      ...(options.proxyServer && options.proxyBypass?.length
        ? [`--proxy-bypass-list=${options.proxyBypass.join(";")}`]
        : []),
      ...(options.headless ? ["--headless=new"] : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], env },
  );
  child.unref();

  // Chromium's own diagnosis (missing X server, profile lock, ...) lands on
  // stderr. Keep a bounded tail so a failed launch can report the real reason
  // instead of a generic guess (previously stdio was ignored entirely).
  let stderrTail = "";
  const stderr = child.stderr as (NodeJS.ReadableStream & { unref?: () => void }) | null;
  stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-8192);
  });
  stderr?.unref?.();
  // Resolves after the stdio streams flush, so the tail above is complete
  // even when the exit event wins the race against pending stderr data.
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));

  const endpoint = (async () => {
    let spawnError: Error | undefined;
    child.once("error", (error) => (spawnError = error));
    for (let attempt = 0; attempt < 200; attempt++) {
      if (spawnError || child.exitCode !== null || child.signalCode !== null) break;
      const port = fs.existsSync(portFile) ? fs.readFileSync(portFile, "utf8").split("\n")[0] : "";
      if (/^\d+$/.test(port)) return `http://127.0.0.1:${port}`;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (spawnError || child.exitCode !== null || child.signalCode !== null) {
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1000))]);
    } else {
      child.kill();
    }
    const detail = spawnError
      ? ` (${spawnError.message})`
      : child.exitCode !== null
        ? ` (exit ${child.exitCode}${child.signalCode ? `, signal ${child.signalCode}` : ""})`
        : "";
    const tail = stderrTail.trim();
    throw new Error(
      `Could not start Chromium for this profile. Close other browsers using it and retry.${detail}${tail ? `\n${tail}` : ""}`,
    );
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
