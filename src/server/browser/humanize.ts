import crypto from "node:crypto";

/**
 * Anti-detect humanization layer for provider chat UIs.
 *
 * Real DeepSeek/Qwen console traffic is produced by a human typing into a
 * focused composer and pressing Enter after a short pause. Playwright's
 * `fill()` + `click()` path produces neither keystrokes nor pointer events,
 * and the default Playwright browser leaks obvious automation markers
 * (`navigator.webdriver`, a fixed `HeadlessChrome` UA string, no plugins,
 * a single injected isolation world, perfectly linear typing).
 *
 * This module keeps every behavioral primitive deterministic enough to test
 * (seeded RNG) while looking like an ordinary desktop user to the upstream
 * bot-detection scripts. It never touches the prompt content itself.
 */

/* -------------------------------------------------------------------------- */
/* Seedable RNG                                                               */
/* -------------------------------------------------------------------------- */

export interface RandomSource {
  next(): number;
  int(min: number, max: number): number;
  float(min: number, max: number): number;
  pick<T>(items: readonly T[]): T;
}

/** Small, fast, fully deterministic PRNG (mulberry32) usable in tests. */
export function createSeededRandom(seed: number): RandomSource {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min, max) => Math.floor(next() * (max - min + 1)) + min,
    float: (min, max) => next() * (max - min) + min,
    pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T,
  };
}

export function systemRandom(): RandomSource {
  return {
    next: () => crypto.randomInt(0, 2 ** 32) / 2 ** 32,
    int: (min, max) => crypto.randomInt(min, max + 1),
    float: (min, max) => min + (crypto.randomInt(0, 2 ** 32) / 2 ** 32) * (max - min),
    pick: <T>(items: readonly T[]): T => items[crypto.randomInt(0, items.length)] as T,
  };
}

/* -------------------------------------------------------------------------- */
/* Pacing primitives                                                          */
/* -------------------------------------------------------------------------- */

export interface HumanizePacing {
  /** Multiplier applied to every delay. Tests set 0 for instant runs. */
  speed: number;
  /** Optional RNG override for deterministic tests. */
  random?: RandomSource;
}

const BASE_PACING: HumanizePacing = { speed: 1 };

export function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function humanPause(pacing: HumanizePacing, minMs: number, maxMs: number): Promise<number> {
  const rng = pacing.random ?? systemRandom();
  const ms = Math.round(rng.float(minMs, maxMs) * pacing.speed);
  await sleep(ms);
  return ms;
}

/* -------------------------------------------------------------------------- */
/* Typing profile                                                             */
/* -------------------------------------------------------------------------- */

export type TypingSegment =
  | { kind: "char"; value: string; delayMs: number; key: string }
  | { kind: "pause"; delayMs: number };

/**
 * Splits the prompt into human-sized typing segments.
 *
 * Humans type in bursts (30-140ms per key), pause mid-sentence to think,
 * make occasional slow keys (Shift for capitals / symbols) and sometimes
 * pause briefly before striking Enter. The prompt content is never altered.
 */
export function planTyping(text: string, pacing: HumanizePacing = BASE_PACING): TypingSegment[] {
  const rng = pacing.random ?? systemRandom();
  const segments: TypingSegment[] = [];
  const chars = Array.from(text);
  let burstCountdown = rng.int(3, 9);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const isShifted = /[A-Z]/.test(ch) || /[~!@#$%^&*()_+{}|:"<>?]/.test(ch);
    let delay = rng.float(isShifted ? 70 : 28, isShifted ? 190 : 120);
    if (ch === "\n") delay = rng.float(120, 420);
    segments.push({ kind: "char", value: ch, delayMs: Math.round(delay * pacing.speed), key: ch });

    burstCountdown -= 1;
    if (chars[i + 1] && chars[i + 1] === " " && burstCountdown <= 0) {
      // Word boundary: humans often re-read what they wrote between words.
      segments.push({ kind: "pause", delayMs: Math.round(rng.float(140, 620) * pacing.speed) });
      burstCountdown = rng.int(3, 9);
    } else if (chars[i + 1] && /[.,;:!?]/.test(ch)) {
      segments.push({ kind: "pause", delayMs: Math.round(rng.float(180, 900) * pacing.speed) });
    }
  }
  // Think before submitting.
  segments.push({ kind: "pause", delayMs: Math.round(rng.float(260, 1100) * pacing.speed) });
  return segments;
}

export interface HumanTypeResult {
  keystrokes: number;
  totalDelayMs: number;
}

/**
 * Types into a Playwright page using real key events (no fill()).
 * Optionally verifies that the composer received the full text.
 */
export async function humanTypeInto(
  page: HumanKeyboardPage,
  text: string,
  pacing: HumanizePacing = BASE_PACING,
  opts: { verify?: (expected: string) => Promise<boolean> } = {},
): Promise<HumanTypeResult> {
  const segments = planTyping(text, pacing);
  let keystrokes = 0;
  let totalDelayMs = 0;
  for (const segment of segments) {
    if (segment.delayMs > 0) await sleep(segment.delayMs);
    totalDelayMs += segment.delayMs;
    if (segment.kind === "pause") continue;
    if (segment.value === "\n") {
      await page.keyboard.press("Shift+Enter");
    } else {
      await page.keyboard.type(segment.value, { delay: 0 });
    }
    keystrokes += 1;
  }
  if (opts.verify && !(await opts.verify(text))) {
    throw new HumanTypingMismatchError(text.length);
  }
  return { keystrokes, totalDelayMs };
}

export class HumanTypingMismatchError extends Error {
  readonly expectedLength: number;
  constructor(expectedLength: number) {
    super("The chat composer did not receive the complete typed prompt.");
    this.name = "HumanTypingMismatchError";
    this.expectedLength = expectedLength;
  }
}

/* -------------------------------------------------------------------------- */
/* Pointer primitives                                                         */
/* -------------------------------------------------------------------------- */

export interface HumanPointerPage {
  mouse: {
    move: (x: number, y: number, opts?: { steps?: number }) => Promise<void>;
    click: (x: number, y: number, opts?: { delay?: number }) => Promise<void>;
    wheel?: (dx: number, dy: number) => Promise<void>;
  };
  keyboard: {
    type: (text: string, opts?: { delay?: number }) => Promise<void>;
    press: (key: string) => Promise<void>;
  };
}

export interface HumanKeyboardPage {
  keyboard: {
    type: (text: string, opts?: { delay?: number }) => Promise<void>;
    press: (key: string) => Promise<void>;
  };
}

interface Point {
  x: number;
  y: number;
}

/** Quadratic Bezier curve with an off-path control point -> curved pointer trail. */
export function planMousePath(from: Point, to: Point, rng: RandomSource = systemRandom()): Point[] {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  if (distance < 3) return [to];
  const mid = { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const normal = { x: -(to.y - from.y) / distance, y: (to.x - from.x) / distance };
  const bend = Math.min(60, distance * rng.float(0.06, 0.22)) * (rng.next() > 0.5 ? 1 : -1);
  const control = { x: mid.x + normal.x * bend, y: mid.y + normal.y * bend };
  const steps = Math.max(12, Math.min(40, Math.round(distance / 18)));
  const path: Point[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps;
    const eased = t * t * (3 - 2 * t); // ease-in-out
    const x = (1 - eased) ** 2 * from.x + 2 * (1 - eased) * eased * control.x + eased ** 2 * to.x;
    const y = (1 - eased) ** 2 * from.y + 2 * (1 - eased) * eased * control.y + eased ** 2 * to.y;
    const jitter = i === steps ? 0 : rng.float(-1.2, 1.2);
    path.push({ x: Math.round(x + jitter), y: Math.round(y + jitter) });
  }
  path.push(to);
  return path;
}

/**
 * Moves the pointer along a curved path and settles on the target box.
 * Several small idle moves are emitted on arrival, like a real user
 * re-centering before clicking.
 */
export async function humanMoveTo(
  page: HumanPointerPage,
  box: { x: number; y: number; width: number; height: number },
  from: Point = { x: 60, y: 620 },
  pacing: HumanizePacing = BASE_PACING,
): Promise<Point> {
  const rng = pacing.random ?? systemRandom();
  const target = {
    x: Math.round(box.x + box.width * rng.float(0.28, 0.72)),
    y: Math.round(box.y + box.height * rng.float(0.28, 0.72)),
  };
  for (const point of planMousePath(from, target, rng)) {
    await page.mouse.move(point.x, point.y, { steps: 2 });
    await sleep(Math.round(rng.float(6, 22) * pacing.speed));
  }
  for (let i = 0; i < rng.int(1, 3); i += 1) {
    await page.mouse.move(
      target.x + rng.int(-3, 3),
      target.y + rng.int(-2, 2),
      { steps: 1 },
    );
    await sleep(Math.round(rng.float(30, 110) * pacing.speed));
  }
  await sleep(Math.round(rng.float(90, 380) * pacing.speed));
  return target;
}

/**
 * Human click: move (curved path) -> hover dwell -> press with a hold delay
 * -> release. Playwright sends both press and release through `click`.
 */
export async function humanClick(
  page: HumanPointerPage,
  box: { x: number; y: number; width: number; height: number },
  pacing: HumanizePacing = BASE_PACING,
  from?: Point,
  shouldClick: () => boolean = () => true,
): Promise<Point> {
  const rng = pacing.random ?? systemRandom();
  const point = await humanMoveTo(page, box, from, pacing);
  if (!shouldClick()) return point;
  await page.mouse.click(point.x, point.y, { delay: Math.round(rng.float(45, 140) * pacing.speed) });
  return point;
}

/**
 * Reading pause proportional to the size of what the user just read,
 * capped so a gateway turn never stalls on cosmetics.
 */
export async function readingPause(chars: number, pacing: HumanizePacing = BASE_PACING): Promise<void> {
  const rng = pacing.random ?? systemRandom();
  // ~28-45 chars per second of gaze, clamped between 250ms and 2.5s.
  const perChar = rng.float(22, 36);
  const ms = Math.min(2500, Math.max(250, chars * perChar));
  await sleep(Math.round(ms * pacing.speed));
}

/* -------------------------------------------------------------------------- */
/* Browser fingerprint profile                                                */
/* -------------------------------------------------------------------------- */

export interface BrowserFingerprint {
  userAgent: string;
  viewport: { width: number; height: number };
  screen: { width: number; height: number };
  deviceScaleFactor: number;
  locale: string;
  timezoneId: string;
  colorScheme: "light" | "dark";
  hardwareConcurrency: number;
  deviceMemory: number;
  languages: string[];
}

const CHROME_VERSIONS = ["140.0.0.0", "141.0.0.0", "142.0.0.0"];
const LINUX_PLATFORMS = ['"Linux x86_64"', '"Arch Linux"', '"Ubuntu"'];

/**
 * Builds a coherent, *consistent* fingerprint. Internal consistency matters far
 * more than randomization: UA version == UA-CH version == `chrome` runtime
 * version, and screen >= viewport.
 */
export function buildBrowserFingerprint(rng: RandomSource = systemRandom()): BrowserFingerprint {
  const version = rng.pick(CHROME_VERSIONS);
  const major = version.split(".")[0];
  const platform = rng.pick(LINUX_PLATFORMS);
  const width = rng.int(1280, 1920);
  const height = rng.int(800, 1080);
  const viewportWidth = Math.min(width, Math.max(1280, width - rng.int(0, 120)));
  const viewportHeight = Math.min(height, Math.max(760, height - rng.int(60, 180)));
  return {
    userAgent:
      `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
      `Chrome/${version} Safari/537.36`,
    viewport: { width: viewportWidth, height: viewportHeight },
    screen: { width, height },
    deviceScaleFactor: 1,
    locale: "en-US",
    timezoneId: "Asia/Tehran",
    colorScheme: rng.pick(["light", "dark"]),
    hardwareConcurrency: rng.pick([4, 8, 12, 16]),
    deviceMemory: rng.pick([4, 8, 16]),
    languages: ["en-US", "en", "fa"],
  };
}

export function majorVersion(ua: string): string {
  const m = /Chrome\/(\d+)/.exec(ua);
  return m ? m[1] : "140";
}

/**
 * Init script injected into every document before any provider JS runs.
 * Removes the automation markers that the default Playwright launch leaves
 * behind. It does not spoof random APIs — only restores what a normal
 * desktop Chrome exposes in a non-automation session.
 *
 * Keep this dependency-free: it is serialized with `Function.prototype.toString()`
 * and evaluated inside the page, where Node globals do not exist.
 */
export function buildStealthInitScript(fingerprint: BrowserFingerprint): string {
  return `(() => {
  const fp = ${JSON.stringify(fingerprint)};
  const def = (obj, prop, value) => {
    try {
      Object.defineProperty(obj, prop, { get: () => value, configurable: true, enumerable: true });
    } catch (e) {}
  };
  // 1) navigator.webdriver — the single most common automation signal.
  try {
    Object.defineProperty(Navigator.prototype, "webdriver", {
      get: () => false, configurable: true, enumerable: true,
    });
  } catch (e) {}
  try { delete Object.getPrototypeOf(navigator).webdriver; } catch (e) {}
  // 2) Headless UAs expose zero plugins and mime types.
  try {
    const pluginData = [
      { name: "PDF Viewer", filename: "internal-pdf-viewer", description: "Portable Document Format" },
      { name: "Chrome PDF Viewer", filename: "internal-pdf-viewer", description: "Portable Document Format" },
      { name: "Chromium PDF Viewer", filename: "internal-pdf-viewer", description: "Portable Document Format" },
    ];
    const plugins = pluginData.map((p) => Object.assign(Object.create(Plugin.prototype), p));
    const pluginArray = Object.create(PluginArray.prototype);
    plugins.forEach((p, i) => { pluginArray[i] = p; });
    Object.defineProperty(pluginArray, "length", { get: () => plugins.length });
    pluginArray.item = (i) => plugins[i] || null;
    pluginArray.namedItem = (n) => plugins.find((p) => p.name === n) || null;
    Object.defineProperty(pluginArray, "refresh", { value: () => {} });
    def(navigator, "plugins", pluginArray);
    const mimeArray = Object.create(MimeTypeArray.prototype);
    Object.defineProperty(mimeArray, "length", { get: () => 2 });
    def(navigator, "mimeTypes", mimeArray);
  } catch (e) {}
  def(navigator, "hardwareConcurrency", fp.hardwareConcurrency);
  def(navigator, "deviceMemory", fp.deviceMemory);
  def(navigator, "languages", Object.freeze(fp.languages.slice()));
  def(navigator, "language", fp.languages[0]);
  // 3) Playwright injects utility-script objects into the isolated world only;
  //    expose a normal-looking marker-free runtime.
  try {
    if (!("chrome" in window)) {
      const chromeObj = {
        app: { isInstalled: false, InstallState: { DISABLED: "disabled", INSTALLED: "installed", NOT_INSTALLED: "not_installed" }, RunningState: { CANNOT_RUN: "cannot_run", READY_TO_RUN: "ready_to_run", RUNNING: "running" } },
        runtime: { OnInstalledReason: { CHROME_UPDATE: "chrome_update", INSTALL: "install", SHARED_MODULE_UPDATE: "shared_module_update", UPDATE: "update" }, OnRestartRequiredReason: { APP_UPDATE: "app_update", OS_UPDATE: "os_update", PERIODIC: "periodic" }, PlatformArch: { ARM: "arm", ARM64: "arm64", X86_32: "x86-32", X86_64: "x86-64", MIPS: "mips", MIPS64: "mips64" }, PlatformOs: { ANDROID: "android", CROS: "cros", LINUX: "linux", MAC: "mac", OPENBSD: "openbsd", WIN: "win" }, RequestUpdateCheckStatus: { NO_UPDATE: "no_update", THROTTLED: "throttled", UPDATE_AVAILABLE: "update_available" } },
        csi: () => ({ onloadT: Date.now(), startE: Date.now(), pageT: 100, tran: 15 }),
        loadTimes: () => ({ requestTime: Date.now() / 1000, startLoadTime: Date.now() / 1000, commitLoadTime: Date.now() / 1000, finishDocumentLoadTime: Date.now() / 1000, finishLoadTime: Date.now() / 1000, firstPaintTime: Date.now() / 1000, firstPaintAfterLoadTime: 0, navigationType: "Other", wasFetchedViaSpdy: true, wasNpnNegotiated: true, npnNegotiatedProtocol: "h2", wasAlternateProtocolAvailable: false, connectionInfo: "h2" }),
      };
      Object.defineProperty(window, "chrome", { value: chromeObj, configurable: false, enumerable: true, writable: false });
    }
  } catch (e) {}
  // 4) Permissions.query: headless returns "denied" for notifications even
  //    when a real user has not answered the prompt yet.
  try {
    const origQuery = window.Permissions && window.Permissions.prototype.query;
    if (origQuery) {
      window.Permissions.prototype.query = function (params) {
        if (params && params.name === "notifications") {
          return Promise.resolve({ state: Notification.permission, name: "notifications", onchange: null });
        }
        return origQuery.apply(this, arguments);
      };
    }
  } catch (e) {}
  // 5) Keep navigator/screen values coherent with the viewport so resize and
  //    DPR heuristics see a normal desktop monitor.
  try {
    const screenSize = { width: fp.screen.width, height: fp.screen.height };
    const curW = window.screen.width;
    if (curW === 0) {
      Object.defineProperty(window.screen, "width", { get: () => screenSize.width });
      Object.defineProperty(window.screen, "height", { get: () => screenSize.height });
    }
    if (window.screen.availWidth === 0) {
      Object.defineProperty(window.screen, "availWidth", { get: () => screenSize.width });
      Object.defineProperty(window.screen, "availHeight", { get: () => screenSize.height - 40 });
    }
  } catch (e) {}
})();`;
}
