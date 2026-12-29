import { DomDriftError, type ResilienceManager } from "../resilience";
import {
  type EvolutionConfigSnapshot,
  type EvolutionProposalRecord,
  SELECTOR_SLOT_KEYS,
  type SelectorProfile,
  type SelectorSlotKey,
  type SelectorVerificationSummary,
  type StoreRepository,
  type StoredWebProviderConfig,
  type WebProviderId,
} from "../store";

export interface InteractiveDomNode {
  tag: string;
  role: string | null;
  type: string | null;
  ariaLabel: string | null;
  placeholder: string | null;
  id: string | null;
  dataTestId: string | null;
  text: string | null;
  x: number;
  y: number;
  visible: boolean;
  enabled: boolean;
}

/** Safe structural evidence for an output region. Never contains node text. */
export interface ResponseRegionCandidate {
  tag: string;
  role: string | null;
  id: string | null;
  dataTestId: string | null;
  dataRole: string | null;
  dataMessageRole: string | null;
  dataMessageAuthorRole: string | null;
  dataTurnRole: string | null;
  className: string | null;
  visible: boolean;
  hasContent: boolean;
  evidenceSelector: string;
}

export interface ResponseRegionSnapshot {
  status: "observed" | "not_observed";
  candidates: ResponseRegionCandidate[];
}

const PROVIDER_RESPONSE_EVIDENCE_SELECTORS: Record<WebProviderId, string[]> = {
  deepseek_web: ['[data-message-author-role="assistant"]', ".ds-markdown"],
  qwen_web: ['[data-role="assistant"]', ".qwen-markdown"],
  ai_studio_web: ['[data-turn-role="Model"]', '[data-message-role="model"]', "ms-text-chunk"],
  z_ai_web: ['[data-message-role="assistant"]', ".markdown-body"],
};

export function responseRegionEvidenceSelectors(
  providerId: WebProviderId,
  configuredSelectors: string[],
): string[] {
  return [...new Set([...PROVIDER_RESPONSE_EVIDENCE_SELECTORS[providerId], ...configuredSelectors])];
}

export interface CompactDomSnapshot {
  providerId: WebProviderId;
  capturedAt: string;
  url: string;
  byteLength: number;
  truncated: boolean;
  nodes: InteractiveDomNode[];
  responseRegions: ResponseRegionSnapshot;
}

export interface HealSelectorsResult {
  providerId: WebProviderId;
  mode: "require_approval" | "auto_apply_verified";
  applied: boolean;
  allVerified: boolean;
  usedModel: string;
  snapshot: CompactDomSnapshot;
  verifications: SelectorVerificationSummary[];
  proposedSelectors: Record<SelectorSlotKey, string[]>;
  proposal: EvolutionProposalRecord;
  snapshotId?: string;
}

export interface PlaywrightLikePage {
  url: () => string;
  on: (event: string, listener: (arg: unknown) => void) => void;
  off?: (event: string, listener: (arg: unknown) => void) => void;
  removeListener?: (event: string, listener: (arg: unknown) => void) => void;
  evaluate: <T, Arg = unknown>(fn: (arg: Arg) => T, arg?: Arg) => Promise<T>;
  locator: (selector: string) => {
    count: () => Promise<number>;
    first: () => {
      isVisible: (opts?: Record<string, unknown>) => Promise<boolean>;
      isEnabled: (opts?: Record<string, unknown>) => Promise<boolean>;
      click: (opts?: Record<string, unknown>) => Promise<void>;
      fill: (val: string, opts?: Record<string, unknown>) => Promise<void>;
      innerText: (opts?: Record<string, unknown>) => Promise<string>;
      evaluate?: <T, Arg = unknown>(fn: (element: Element, arg: Arg) => T, arg?: Arg) => Promise<T>;
      press?: (key: string) => Promise<void>;
    };
    nth?: (index: number) => {
      isVisible: (opts?: Record<string, unknown>) => Promise<boolean>;
      isEnabled: (opts?: Record<string, unknown>) => Promise<boolean>;
      evaluate?: <T, Arg = unknown>(fn: (element: Element, arg: Arg) => T, arg?: Arg) => Promise<T>;
    };
  };
}

export type SelectorCaptureOutcome = "login_wall" | "challenge" | "timeout";

/** Polls structural page state while a provider SPA hydrates, then captures DOM. */
export async function waitForInteractiveSnapshot(
  page: PlaywrightLikePage,
  providerId: WebProviderId,
  opts: {
    timeoutMs?: number;
    pollMs?: number;
    pause?: (ms: number) => Promise<void>;
    responseSelectors?: string[];
  } = {},
): Promise<CompactDomSnapshot> {
  const deadline = Date.now() + (opts.timeoutMs ?? 8_000);
  const pause = opts.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let sawLoginWall = false;
  let sawChallenge = false;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => ({
      // Wait for a chat composer, rather than generic controls such as the
      // account sign-in button or email field on a login page.
      interactive: Array.from(document.querySelectorAll(
        'textarea, [contenteditable="true"], [role="textbox"]',
      )).some((element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
      }),
      password: Boolean(document.querySelector('input[type="password"]')),
      challenge: Boolean(document.querySelector(
        '[class*="cf-turnstile"], iframe[src*="challenges.cloudflare.com"], [class*="captcha"], #captcha-container, #challenge-container',
      )),
    })).catch(() => ({ interactive: false, password: false, challenge: false }));
    if (state.interactive) return extractPlaywrightInteractiveSnapshot(page, providerId, opts.responseSelectors);
    sawLoginWall ||= state.password;
    sawChallenge ||= state.challenge;
    await pause(opts.pollMs ?? 250);
  }
  const outcome: SelectorCaptureOutcome = sawChallenge ? "challenge" : sawLoginWall ? "login_wall" : "timeout";
  const message = outcome === "challenge"
    ? "Provider challenge detected while waiting for chat controls"
    : outcome === "login_wall"
      ? "Provider login required before selector capture"
      : "Provider chat controls did not become ready before selector capture timed out";
  throw Object.assign(new Error(message), { selectorCaptureOutcome: outcome });
}

export interface ResponseTapHandle {
  waitForText: (timeoutMs: number) => Promise<string | null>;
  getLatestText: () => string | null;
  markSubmission: () => void;
  hasSubmissionRequest: () => boolean;
  waitForSubmissionResponse: (timeoutMs: number) => Promise<number | null>;
  getSubmissionResponseStatus: () => number | null;
  detach: () => void;
}

/** One resolved UI anchor: a selector plus the element's viewport box. */
export interface AnchorInfo {
  selector: string;
  box: { x: number; y: number; width: number; height: number } | null;
}

export interface AnchorLocator {
  count: () => Promise<number>;
  first: () => {
    isVisible: (opts?: Record<string, unknown>) => Promise<boolean>;
    isEnabled: (opts?: Record<string, unknown>) => Promise<boolean>;
    click: (opts?: Record<string, unknown>) => Promise<void>;
    fill: (val: string, opts?: Record<string, unknown>) => Promise<void>;
    innerText: (opts?: Record<string, unknown>) => Promise<string>;
    boundingBox?: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
    press?: (key: string) => Promise<void>;
  };
}

/**
 * Extracts strictly sanitized interactive DOM nodes (<= 4000 bytes).
 * Never reads cookies, localStorage, hidden tokens, or password/textarea values.
 */
export async function extractPlaywrightInteractiveSnapshot(
  page: PlaywrightLikePage,
  providerId: WebProviderId,
  responseSelectors: string[] = [],
): Promise<CompactDomSnapshot> {
  const scanSelectors = responseRegionEvidenceSelectors(providerId, responseSelectors);
  const rawSnapshot = await page.evaluate((selectors: string[]) => {
    const query =
      'textarea, input:not([type="password"]):not([type="hidden"]), [contenteditable="true"], button, [role="textbox"], [role="combobox"], [role="listbox"], [role="option"]';
    const els = Array.from(document.querySelectorAll(query));
    const list: InteractiveDomNode[] = [];
    for (const el of els) {
      if (list.length >= 42) break;
      const htmlEl = el as HTMLElement;
      const rect = htmlEl.getBoundingClientRect();
      const style = window.getComputedStyle(htmlEl);
      const visible =
        rect.width > 0 &&
        rect.height > 0 &&
        style.visibility !== "hidden" &&
        style.display !== "none";
      const isDisabled =
        Boolean((htmlEl as HTMLButtonElement).disabled) ||
        htmlEl.getAttribute("aria-disabled") === "true";
      const rawText = (htmlEl.innerText || htmlEl.textContent || "").replace(/\s+/g, " ").trim();
      list.push({
        tag: htmlEl.tagName.toLowerCase(),
        role: htmlEl.getAttribute("role"),
        type: htmlEl.getAttribute("type"),
        ariaLabel: htmlEl.getAttribute("aria-label")?.slice(0, 60) ?? null,
        placeholder: htmlEl.getAttribute("placeholder")?.slice(0, 60) ?? null,
        id: htmlEl.id ? htmlEl.id.slice(0, 48) : null,
        dataTestId: htmlEl.getAttribute("data-testid")?.slice(0, 48) ?? null,
        text: rawText ? rawText.slice(0, 40) : null,
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        visible,
        enabled: !isDisabled,
      });
    }
    const responseRegions: ResponseRegionCandidate[] = [];
    const seen = new Set<Element>();
    let responseRegionsTruncated = false;
    scanResponseSelectors: for (const selector of selectors) {
      let matches: Element[];
      try {
        matches = Array.from(document.querySelectorAll(selector));
      } catch {
        continue;
      }
      for (const element of matches) {
        if (seen.has(element)) continue;
        if (responseRegions.length >= 24) {
          responseRegionsTruncated = true;
          break scanResponseSelectors;
        }
        seen.add(element);
        const htmlEl = element as HTMLElement;
        const rect = htmlEl.getBoundingClientRect();
        const style = window.getComputedStyle(htmlEl);
        const visible = rect.width > 0 && rect.height > 0 &&
          style.visibility !== "hidden" && style.display !== "none";
        // Inspect presence only. Never serialize response text or session data.
        const hasContent = Boolean((htmlEl.textContent || "").trim());
        responseRegions.push({
          tag: htmlEl.tagName.toLowerCase(),
          role: htmlEl.getAttribute("role"),
          id: htmlEl.id ? htmlEl.id.slice(0, 48) : null,
          dataTestId: htmlEl.getAttribute("data-testid")?.slice(0, 48) ?? null,
          dataRole: htmlEl.getAttribute("data-role")?.slice(0, 48) ?? null,
          dataMessageRole: htmlEl.getAttribute("data-message-role")?.slice(0, 48) ?? null,
          dataMessageAuthorRole: htmlEl.getAttribute("data-message-author-role")?.slice(0, 48) ?? null,
          dataTurnRole: htmlEl.getAttribute("data-turn-role")?.slice(0, 48) ?? null,
          className: (htmlEl.getAttribute("class") || "").slice(0, 120) || null,
          visible,
          hasContent,
          evidenceSelector: selector,
        });
      }
    }
    return { nodes: list, responseRegions, responseRegionsTruncated };
  }, scanSelectors);

  const nodes: InteractiveDomNode[] = [];
  let truncated = false;
  for (const node of rawSnapshot.nodes) {
    const candidate = [...nodes, node];
    if (Buffer.byteLength(JSON.stringify(candidate), "utf8") > 3900) {
      truncated = true;
      break;
    }
    nodes.push(node);
  }

  const rawResponseRegions: ResponseRegionCandidate[] = (rawSnapshot.responseRegions ?? []).slice(0, 24).map((raw) => ({
    tag: String(raw.tag ?? "").slice(0, 24),
    role: typeof raw.role === "string" ? raw.role.slice(0, 40) : null,
    id: typeof raw.id === "string" ? raw.id.slice(0, 48) : null,
    dataTestId: typeof raw.dataTestId === "string" ? raw.dataTestId.slice(0, 48) : null,
    dataRole: typeof raw.dataRole === "string" ? raw.dataRole.slice(0, 48) : null,
    dataMessageRole: typeof raw.dataMessageRole === "string" ? raw.dataMessageRole.slice(0, 48) : null,
    dataMessageAuthorRole: typeof raw.dataMessageAuthorRole === "string" ? raw.dataMessageAuthorRole.slice(0, 48) : null,
    dataTurnRole: typeof raw.dataTurnRole === "string" ? raw.dataTurnRole.slice(0, 48) : null,
    className: typeof raw.className === "string" ? raw.className.slice(0, 120) : null,
    visible: raw.visible === true,
    hasContent: raw.hasContent === true,
    evidenceSelector: String(raw.evidenceSelector ?? "").slice(0, 180),
  }));
  const responseRegions: ResponseRegionCandidate[] = [];
  let truncatedResponseRegions = rawSnapshot.responseRegionsTruncated === true;
  for (const candidate of rawResponseRegions) {
    if (responseRegions.length >= 24) break;
    if (Buffer.byteLength(JSON.stringify({ nodes, responseRegions: [...responseRegions, candidate] }), "utf8") > 4_300) {
      truncatedResponseRegions = true;
      break;
    }
    responseRegions.push(candidate);
  }
  const serialized = JSON.stringify({ nodes, responseRegions });
  return {
    providerId,
    capturedAt: new Date().toISOString(),
    url: safeSnapshotUrl(page.url()),
    byteLength: Buffer.byteLength(serialized, "utf8"),
    truncated: truncated || truncatedResponseRegions,
    nodes,
    responseRegions: {
      status: responseRegions.some((candidate) => candidate.visible && candidate.hasContent)
        ? "observed"
        : "not_observed",
      candidates: responseRegions,
    },
  };
}

function safeSnapshotUrl(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return "";
  }
}

/**
 * Network Stream Tap hook for Playwright pages. Captures upstream SSE/JSON
 * completion payloads before falling back to DOM extraction.
 */
export function attachResponseInterceptor(
  page: PlaywrightLikePage,
  providerId: WebProviderId,
): ResponseTapHandle {
  let latestText: string | null = null;
  let submissionAttemptActive = false;
  const submissionRequests = new Set<unknown>();
  let submissionResponseStatus: number | null = null;
  let submissionResponseResolver: ((status: number) => void) | null = null;
  let resolver: ((text: string | null) => void) | null = null;
  const waiters = new Set<(text: string) => void>();

  const urlMatcher = (url: string): boolean => {
    const u = url.toLowerCase();
    // Chat creation and metadata updates also return 200 before the answer.
    if (providerId === "deepseek_web" || providerId === "qwen_web") return /\/chat\/completions?\/?(?:[?#]|$)/.test(u);
    if (providerId === "z_ai_web") return u.includes("/chat/completions") || u.includes("/api/chat");
    return u.includes("generatecontent");
  };

  const extractContentFromBody = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;

    // Handle SSE stream bodies ("data: {...}")
    if (trimmed.includes("data:")) {
      const chunks: string[] = [];
      let sawFinish = false;
      let deepSeekFragment = "";
      for (const line of trimmed.split("\n")) {
        const l = line.trim();
        if (!l.startsWith("data:")) continue;
        const payload = l.slice(5).trim();
        if (!payload || payload === "[DONE]") {
          sawFinish = true;
          continue;
        }
        try {
          const obj = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string; phase?: string; status?: string }; message?: { content?: string }; finish_reason?: string | null }>;
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
            type?: string;
            p?: string;
            v?: string | { response?: { fragments?: Array<{ type: string; content: string }> } };
          };
          if (providerId === "deepseek_web") {
            const fragments = typeof obj.v === "object" ? obj.v?.response?.fragments : undefined;
            if (Array.isArray(fragments)) {
              for (const fragment of fragments) {
                deepSeekFragment = fragment.type;
                if (fragment.type === "RESPONSE" && typeof fragment.content === "string") chunks.push(fragment.content);
              }
              continue;
            }
            if (obj.p === "response/status") {
              if (obj.v === "FINISHED") sawFinish = true;
              continue;
            }
            if (obj.p && !obj.p.endsWith("/content")) continue;
            if (deepSeekFragment && deepSeekFragment !== "RESPONSE" && typeof obj.v === "string") continue;
          }
          const delta = obj.choices?.[0]?.delta;
          if (providerId === "qwen_web" && delta?.phase) {
            if (delta.phase !== "answer") continue;
            if (delta.status === "finished") sawFinish = true;
          }
          if (obj.type === "close" || obj.type === "error") sawFinish = true;
          if (obj.choices?.[0]?.finish_reason) sawFinish = true;
          if (obj.candidates?.[0]?.finishReason) sawFinish = true;
          const c =
            obj.choices?.[0]?.delta?.content ??
            obj.choices?.[0]?.message?.content ??
            obj.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ??
            obj.v;
          if (typeof c === "string" && c) chunks.push(c);
        } catch {
          // ignore partial JSON frame
        }
      }
      // A streaming body whose last frame never finished is a partial answer;
      // let the caller wait for the complete response instead of truncating.
      if (chunks.length > 0 && (sawFinish || chunks.length > 1)) return chunks.join("");
      return null;
    }

    // Handle single JSON response
    try {
      const obj = JSON.parse(trimmed) as {
        choices?: Array<{ message?: { content?: string } }>;
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        text?: string;
      };
      const direct =
        obj.choices?.[0]?.message?.content ??
        obj.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ??
        obj.text;
      if (typeof direct === "string" && direct.trim()) return direct.trim();
    } catch {
      // Ignore non-JSON bodies
    }
    return null;
  };

  const onResponse = async (rawRes: unknown) => {
    const res = rawRes as {
      url?: () => string;
      status?: () => number;
      text?: () => Promise<string>;
      request?: () => unknown;
    };
    try {
      const url = res.url?.() ?? "";
      if (!urlMatcher(url)) return;
      const status = res.status?.() ?? 0;
      const request = res.request?.();
      const belongsToSubmission = submissionRequests.has(request);
      if (submissionAttemptActive && !belongsToSubmission) return;
      const publishStatus = () => {
        if (!belongsToSubmission) return;
        submissionResponseStatus = status;
        const resolve = submissionResponseResolver;
        submissionResponseResolver = null;
        resolve?.(status);
      };
      if (status < 200 || status >= 300) {
        publishStatus();
        return;
      }
      const body = await res.text?.();
      const parsed = body ? extractContentFromBody(body) : null;
      if (parsed) {
        latestText = parsed;
        for (const waiter of waiters) waiter(parsed);
        waiters.clear();
        if (resolver) {
          const r = resolver;
          resolver = null;
          r(parsed);
        }
      }
      publishStatus();
    } catch {
      // Non-fatal tap read error
    }
  };

  const onRequest = (rawRequest: unknown) => {
    if (!submissionAttemptActive) return;
    const request = rawRequest as {
      url?: () => string;
      method?: () => string;
      resourceType?: () => string;
    };
    if (!urlMatcher(request.url?.() ?? "")) return;
    if (request.method?.().toUpperCase() !== "POST") return;
    if (!["fetch", "xhr"].includes(request.resourceType?.() ?? "")) return;
    submissionRequests.add(rawRequest);
  };

  page.on("request", onRequest);
  page.on("response", onResponse);

  return {
    getLatestText: () => latestText,
    markSubmission: () => {
      submissionAttemptActive = true;
      submissionRequests.clear();
      latestText = null;
      submissionResponseStatus = null;
    },
    hasSubmissionRequest: () => submissionRequests.size > 0,
    waitForSubmissionResponse: (timeoutMs: number) => {
      if (submissionResponseStatus !== null) return Promise.resolve(submissionResponseStatus);
      if (timeoutMs <= 0) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          submissionResponseResolver = null;
          resolve(null);
        }, timeoutMs);
        submissionResponseResolver = (status) => {
          clearTimeout(timer);
          resolve(status);
        };
      });
    },
    getSubmissionResponseStatus: () => submissionResponseStatus,
    waitForText: (timeoutMs: number) => {
      if (latestText) return Promise.resolve(latestText);
      return new Promise((resolve) => {
        let settled = false;
        const finish = (value: string | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          waiters.delete(onReady);
          resolver = null;
          resolve(value);
        };
        const onReady = (value: string) => finish(value);
        const timer = setTimeout(() => finish(latestText), timeoutMs);
        waiters.add(onReady);
        resolver = (value) => finish(value);
      });
    },
    detach: () => {
      if (page.off) page.off("request", onRequest);
      else if (page.removeListener) page.removeListener("request", onRequest);
      if (page.off) page.off("response", onResponse);
      else if (page.removeListener) page.removeListener("response", onResponse);
    },
  };
}

/**
 * Resolves the first matching visible selector from an ordered fallback chain.
 * Throws DomDriftError (distinct from Captcha/429) if all selectors fail and no challenge indicator is active.
 */
export async function resolveFallbackChain(
  page: PlaywrightLikePage,
  providerId: WebProviderId,
  slot: SelectorSlotKey,
  selectors: string[],
  challengeSelectors: string[],
  timeoutMs = 2500,
): Promise<{ selector: string }> {
  return resolveVisibleAnchor(page, providerId, slot, selectors, challengeSelectors, timeoutMs);
}

/** Every selector that currently matches a VISIBLE element (fallback order kept). */
export async function findVisibleAnchors(page: PlaywrightLikePage, selectors: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const sel of selectors) {
    try {
      const loc = (page.locator(sel) as unknown as AnchorLocator);
      if ((await loc.count()) > 0 && (await loc.first().isVisible().catch(() => false))) {
        found.push(sel);
      }
    } catch {
      // Unsupported selector shape; skip it.
    }
  }
  return found;
}

export interface FindAnchorOptions {
  /** Wait for an enabled element (send buttons disable while streaming). */
  requireEnabled?: boolean;
  /** Try the fallback chain in reverse so the newest/innermost match wins. */
  preferLast?: boolean;
  /** Poll budget for elements that render asynchronously. */
  timeoutMs?: number;
}

/**
 * Like resolveFallbackChain but returns the full anchor including its box so the
 * caller can drive it with human pointer events instead of `locator.click()`.
 */
export async function findVisibleAnchor(
  page: PlaywrightLikePage,
  providerId: WebProviderId,
  slot: SelectorSlotKey,
  selectors: string[],
  challengeSelectors: string[],
  opts: FindAnchorOptions = {},
): Promise<AnchorInfo> {
  const timeoutMs = opts.timeoutMs ?? 2500;
  const order = opts.preferLast ? [...selectors].reverse() : selectors;
  const deadline = Date.now() + timeoutMs;
  do {
    for (const sel of order) {
      try {
        const loc = page.locator(sel) as unknown as AnchorLocator;
        if ((await loc.count()) === 0) continue;
        const first = loc.first();
        if (!(await first.isVisible().catch(() => false))) continue;
        if (opts.requireEnabled && !(await first.isEnabled().catch(() => false))) continue;
        const box = await first.boundingBox?.().catch(() => null);
        return { selector: sel, box: box ?? null };
      } catch {
        // try next selector in chain
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 200));
  } while (true);

  await assertNoChallenge(page, providerId, slot, challengeSelectors, order.length);
  throw new DomDriftError(
    providerId,
    slot,
    order,
    `UI anchor '${slot}' failed across ${order.length} fallback selectors without any challenge indicator`,
  );
}

/** Throws a challenge-typed error when a captcha/login indicator is visible. */
export async function assertNoVisibleChallenge(
  page: PlaywrightLikePage,
  providerId: WebProviderId,
  slot: SelectorSlotKey,
  challengeSelectors: string[],
): Promise<void> {
  return assertNoChallenge(page, providerId, slot, challengeSelectors, challengeSelectors.length);
}

export async function resolveVisibleAnchor(
  page: PlaywrightLikePage,
  providerId: WebProviderId,
  slot: SelectorSlotKey,
  selectors: string[],
  challengeSelectors: string[],
  timeoutMs = 2500,
  opts: FindAnchorOptions = {},
): Promise<AnchorInfo> {
  return findVisibleAnchor(page, providerId, slot, selectors, challengeSelectors, { ...opts, timeoutMs });
}

async function assertNoChallenge(
  page: PlaywrightLikePage,
  _providerId: WebProviderId,
  _slot: SelectorSlotKey,
  challengeSelectors: string[],
  _count: number,
): Promise<void> {
  for (const cSel of challengeSelectors) {
    try {
      const cnt = await page.locator(cSel).count();
      if (cnt > 0) {
        const err = new Error(`Anti-bot or auth challenge matched (${cSel})`) as Error & {
          challengeType?: string;
        };
        err.challengeType = cSel.includes("accounts.google") || cSel.includes("password") ? "login_wall" : "captcha";
        throw err;
      }
    } catch (e) {
      if ((e as { challengeType?: string })?.challengeType) throw e;
    }
  }
}

/** True when the provider shows a password field (not signed in). */
export async function pageLooksLikeLoginWall(page: PlaywrightLikePage, providerId: WebProviderId): Promise<boolean> {
  try {
    const loc = page.locator('input[type="password"]');
    if ((await loc.count()) === 0) return false;
    return await (loc as unknown as AnchorLocator).first().isVisible().catch(() => false);
  } catch {
    return false;
  }
}

export function sanitizeSelectorChain(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const out: string[] = [];
  for (const item of input) {
    const s = String(item ?? "").trim();
    if (!s || s.length > 180) continue;
    if (/[\r\n<>`]/.test(s)) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= 6) break;
  }
  return out;
}

export function sanitizeSelectorMap(
  raw: Record<string, unknown>,
  fallback: Record<SelectorSlotKey, string[]>,
): Record<SelectorSlotKey, string[]> {
  const next = { ...fallback };
  for (const slot of SELECTOR_SLOT_KEYS) {
    if (slot in raw) {
      const cleaned = sanitizeSelectorChain(raw[slot]);
      if (cleaned.length > 0) {
        next[slot] = cleaned;
      }
    }
  }
  return next;
}

export function buildSimulatedDriftedSnapshot(cfg: StoredWebProviderConfig): CompactDomSnapshot {
  const now = new Date().toISOString();
  if (cfg.id === "ai_studio_web") {
    return {
      providerId: cfg.id,
      capturedAt: now,
      url: safeSnapshotUrl(cfg.loginUrl),
      byteLength: 1420,
      truncated: false,
      nodes: [
        {
          tag: "textarea",
          role: "textbox",
          type: null,
          ariaLabel: "Start writing your prompt",
          placeholder: "Enter prompt or @ mention...",
          id: "aistudio-prompt-v2",
          dataTestId: "prompt-composer-input",
          text: null,
          x: 240,
          y: 520,
          visible: true,
          enabled: true,
        },
        {
          tag: "button",
          role: "button",
          type: "button",
          ariaLabel: "Run prompt",
          placeholder: null,
          id: "aistudio-run-btn",
          dataTestId: "run-prompt-submit",
          text: "Run Ctrl+Enter",
          x: 820,
          y: 520,
          visible: true,
          enabled: true,
        },
        {
          tag: "button",
          role: "combobox",
          type: "button",
          ariaLabel: "Select Gemini model",
          placeholder: null,
          id: "model-dropdown-v2",
          dataTestId: "model-picker-trigger",
          text: "Gemini 4 Hydrogen",
          x: 880,
          y: 84,
          visible: true,
          enabled: true,
        },
        {
          tag: "div",
          role: "option",
          type: null,
          ariaLabel: "Gemini 4 Hydrogen",
          placeholder: null,
          id: null,
          dataTestId: "model-option-item",
          text: "Gemini 4 Hydrogen",
          x: 880,
          y: 140,
          visible: true,
          enabled: true,
        },
      ],
      responseRegions: { status: "not_observed", candidates: [] },
    };
  }

  return {
    providerId: cfg.id,
    capturedAt: now,
    url: safeSnapshotUrl(cfg.loginUrl),
    byteLength: 1280,
    truncated: false,
    nodes: [
      {
        tag: "textarea",
        role: "textbox",
        type: null,
        ariaLabel: `Ask ${cfg.name} anything`,
        placeholder: `Message ${cfg.name} (new UI)...`,
        id: `${cfg.id}-composer`,
        dataTestId: "chat-input-box",
        text: null,
        x: 220,
        y: 540,
        visible: true,
        enabled: true,
      },
      {
        tag: "button",
        role: "button",
        type: "submit",
        ariaLabel: "Send message",
        placeholder: null,
        id: `${cfg.id}-submit`,
        dataTestId: "composer-send-btn",
        text: "Send",
        x: 860,
        y: 540,
        visible: true,
        enabled: true,
      },
      {
        tag: "button",
        role: "combobox",
        type: "button",
        ariaLabel: "Switch model",
        placeholder: null,
        id: `${cfg.id}-model-btn`,
        dataTestId: "model-switcher-btn",
        text: cfg.models[0] ?? "Default",
        x: 190,
        y: 90,
        visible: true,
        enabled: true,
      },
      {
        tag: "div",
        role: "option",
        type: null,
        ariaLabel: cfg.models[0] ?? "Model Option",
        placeholder: null,
        id: null,
        dataTestId: "model-option-row",
        text: cfg.models[0] ?? "Default",
        x: 190,
        y: 148,
        visible: true,
        enabled: true,
      },
    ],
    responseRegions: { status: "not_observed", candidates: [] },
  };
}

function buildSelectorFromNode(n: InteractiveDomNode): string {
  if (n.dataTestId) return `${n.tag}[data-testid="${n.dataTestId}"]`;
  if (n.ariaLabel) return `${n.tag}[aria-label="${n.ariaLabel}"]`;
  if (n.placeholder) return `${n.tag}[placeholder="${n.placeholder}"]`;
  if (n.id) return `#${n.id}`;
  if (n.role) return `${n.tag}[role="${n.role}"]`;
  return n.tag;
}

function buildSelectorFromResponseRegion(candidate: ResponseRegionCandidate): string | null {
  if (candidate.dataTestId) return `[data-testid="${candidate.dataTestId}"]`;
  if (candidate.dataMessageAuthorRole) return `[data-message-author-role="${candidate.dataMessageAuthorRole}"]`;
  if (candidate.dataMessageRole) return `[data-message-role="${candidate.dataMessageRole}"]`;
  if (candidate.dataTurnRole) return `[data-turn-role="${candidate.dataTurnRole}"]`;
  if (candidate.dataRole) return `[data-role="${candidate.dataRole}"]`;
  if (candidate.id) return `#${candidate.id}`;
  const stableClass = candidate.className
    ?.split(/\s+/)
    .find((name) => /^[a-z][a-z0-9_-]{2,40}$/i.test(name) && !/\d{5,}/.test(name));
  if (stableClass) return `.${stableClass}`;
  return candidate.evidenceSelector || null;
}

export function proposeSelectorsDeterministically(
  snapshot: CompactDomSnapshot,
  current: SelectorProfile,
): Record<SelectorSlotKey, string[]> {
  const next: Record<SelectorSlotKey, string[]> = {
    promptInput: [...current.selectors.promptInput],
    sendButton: [...current.selectors.sendButton],
    modelPickerTrigger: [...current.selectors.modelPickerTrigger],
    modelOptionList: [...current.selectors.modelOptionList],
    stopButton: [...current.selectors.stopButton],
    responseContainer: [...current.selectors.responseContainer],
    challengeIndicator: [...current.selectors.challengeIndicator],
  };

  const visibleNodes = snapshot.nodes.filter((n) => n.visible && n.enabled);
  const promptNode = visibleNodes.find(
    (n) =>
      n.tag === "textarea" ||
      n.role === "textbox" ||
      /prompt|message|ask|write|type/i.test(`${n.ariaLabel ?? ""} ${n.placeholder ?? ""}`),
  );
  if (promptNode) {
    const sel = buildSelectorFromNode(promptNode);
    next.promptInput = [sel, ...next.promptInput.filter((x) => x !== sel)].slice(0, 5);
  }

  const sendNode = visibleNodes.find(
    (n) =>
      n.tag === "button" &&
      /send|run|submit/i.test(`${n.ariaLabel ?? ""} ${n.dataTestId ?? ""} ${n.text ?? ""}`),
  );
  if (sendNode) {
    const sel = buildSelectorFromNode(sendNode);
    next.sendButton = [sel, ...next.sendButton.filter((x) => x !== sel)].slice(0, 5);
  }

  const pickerNode = visibleNodes.find(
    (n) =>
      n.role === "combobox" ||
      /model|switch/i.test(`${n.ariaLabel ?? ""} ${n.dataTestId ?? ""}`),
  );
  if (pickerNode) {
    const sel = buildSelectorFromNode(pickerNode);
    next.modelPickerTrigger = [sel, ...next.modelPickerTrigger.filter((x) => x !== sel)].slice(0, 5);
  }

  const optionNode = visibleNodes.find((n) => n.role === "option");
  if (optionNode) {
    const sel = optionNode.dataTestId
      ? `[data-testid="${optionNode.dataTestId}"]`
      : '[role="option"]';
    next.modelOptionList = [sel, ...next.modelOptionList.filter((x) => x !== sel)].slice(0, 5);
  }

  if (snapshot.responseRegions?.status === "observed") {
    const candidate = snapshot.responseRegions.candidates.find((region) => region.visible && region.hasContent);
    const selector = candidate ? buildSelectorFromResponseRegion(candidate) : null;
    if (selector) {
      next.responseContainer = [selector, ...next.responseContainer.filter((item) => item !== selector)].slice(0, 5);
    }
  }

  return next;
}

/**
 * Evaluates a selector profile against a CompactDomSnapshot when Playwright Chromium
 * is unavailable (e.g. sandbox simulation) or augments live Playwright verification.
 */
export function verifySelectorsAgainstSnapshot(
  snapshot: CompactDomSnapshot,
  selectors: Record<SelectorSlotKey, string[]>,
): SelectorVerificationSummary[] {
  const slotsToCheck: SelectorSlotKey[] = [
    "promptInput",
    "sendButton",
    "modelPickerTrigger",
    "modelOptionList",
    "responseContainer",
  ];

  const matchesNode = (sel: string, n: InteractiveDomNode): boolean => {
    const lowerSel = sel.toLowerCase();
    if (n.dataTestId && lowerSel.includes(`data-testid="${n.dataTestId.toLowerCase()}"`)) return true;
    if (n.ariaLabel && lowerSel.includes(`aria-label="${n.ariaLabel.toLowerCase()}"`)) return true;
    if (n.placeholder && lowerSel.includes(`placeholder="${n.placeholder.toLowerCase()}"`)) return true;
    if (n.id && lowerSel === `#${n.id.toLowerCase()}`) return true;
    if (n.role && lowerSel.includes(`role="${n.role.toLowerCase()}"`) && (!lowerSel.startsWith("textarea") || n.tag === "textarea")) {
      return true;
    }
    const attrContains = /\[([a-z-]+)\*="([^"]+)"/i.exec(sel);
    if (attrContains) {
      const attr = attrContains[1].toLowerCase();
      const needle = attrContains[2].toLowerCase();
      const hay =
        attr === "aria-label"
          ? n.ariaLabel ?? ""
          : attr === "placeholder"
            ? n.placeholder ?? ""
            : attr === "data-testid"
              ? n.dataTestId ?? ""
              : "";
      if (hay.toLowerCase().includes(needle)) return true;
    }
    return false;
  };

  return slotsToCheck.map((slot) => {
    const chain = selectors[slot] ?? [];
    if (slot === "responseContainer") {
      const observationStatus = snapshot.responseRegions?.status ?? "not_observed";
      if (observationStatus === "not_observed") {
        return {
          slot,
          selector: chain[0] ?? "(none)",
          matchedCount: 0,
          visible: false,
          enabled: false,
          passed: false,
          observationStatus,
        };
      }
      for (const sel of chain) {
        const matched = (snapshot.responseRegions?.candidates ?? []).filter(
          (candidate) =>
            (candidate.evidenceSelector === sel || buildSelectorFromResponseRegion(candidate) === sel) &&
            candidate.visible &&
            candidate.hasContent,
        );
        if (matched.length > 0) {
          return {
            slot,
            selector: sel,
            matchedCount: matched.length,
            visible: true,
            enabled: true,
            passed: true,
            observationStatus: "observed" as const,
          };
        }
      }
      return {
        slot,
        selector: chain[0] ?? "(none)",
        matchedCount: 0,
        visible: false,
        enabled: false,
        passed: false,
        observationStatus: "observed" as const,
      };
    }
    for (const sel of chain) {
      const matched = snapshot.nodes.filter((n) => matchesNode(sel, n));
      if (matched.length === 1 && matched[0].visible && matched[0].enabled) {
        return {
          slot,
          selector: sel,
          matchedCount: 1,
          visible: true,
          enabled: true,
          passed: true,
        };
      }
    }
    return {
      slot,
      selector: chain[0] ?? "(none)",
      matchedCount: 0,
      visible: false,
      enabled: false,
      passed: false,
    };
  });
}

export class SelectorHealerService {
  private readonly store: StoreRepository;
  private readonly resilience: ResilienceManager;

  constructor(store: StoreRepository, resilience: ResilienceManager) {
    this.store = store;
    this.resilience = resilience;
  }

  async healProviderSelectors(params: {
    providerId: WebProviderId;
    snapshot: CompactDomSnapshot;
    verifyLive: (
      selectors: Record<SelectorSlotKey, string[]>,
    ) => Promise<SelectorVerificationSummary[]>;
    invokeModel?: (modelId: string, prompt: string) => Promise<string | null>;
    reason?: string;
  }): Promise<HealSelectorsResult> {
    const data = this.store.get();
    const wp = data.webProviders[params.providerId];
    if (!wp) {
      throw new Error(`Unknown web provider: ${params.providerId}`);
    }

    const currentProfile = wp.selectorProfile;
    let proposedSelectors = proposeSelectorsDeterministically(params.snapshot, currentProfile);
    let usedModel = "deterministic-dom-analyzer";

    if (params.invokeModel) {
      const healModel = data.settings.selectorHealModel || "gemini-4-hydrogen";
      const prompt = [
        `You are a Playwright selector healing assistant for ${wp.name} (${wp.id}).`,
        `Reason: ${params.reason ?? "DOM_DRIFT detected on UI anchor"}.`,
        `Current selectors: ${JSON.stringify(currentProfile.selectors)}`,
        `Sanitized interactive DOM snapshot: ${JSON.stringify(params.snapshot.nodes)}`,
        `Return ONLY a JSON object with keys promptInput, sendButton, modelPickerTrigger, modelOptionList mapping to arrays of 2-4 CSS/ARIA selectors prioritizing [data-testid], [aria-label], [placeholder], and [role]. Do not return responseContainer.`,
      ].join("\n");

      try {
        const rawOut = await params.invokeModel(healModel, prompt);
        if (rawOut) {
          const cleaned = rawOut
            .replace(/^```(?:json)?\s*/i, "")
            .replace(/\s*```$/i, "")
            .trim();
          const parsed = JSON.parse(cleaned) as Record<string, unknown>;
          proposedSelectors = sanitizeSelectorMap(parsed, proposedSelectors);
          // Response selectors are evidence-only. A model cannot invent a
          // response region or override an explicit not-observed result.
          proposedSelectors.responseContainer = proposeSelectorsDeterministically(
            params.snapshot,
            currentProfile,
          ).responseContainer;
          usedModel = healModel;
        }
      } catch {
        // Keep deterministic snapshot proposal if LLM call fails or keys absent
      }
    }

    const verifications = await params.verifyLive(proposedSelectors);
    const allVerified = verifications.length > 0 && verifications.every((v) => v.passed);
    const mode = data.settings.selectorHealMode || "require_approval";
    const shouldAutoApply = mode === "auto_apply_verified" && allVerified;

    const nowIso = new Date().toISOString();
    const proposalId = `prop-${Date.now()}-selector-${params.providerId}`;
    let snapshotId: string | undefined;

    const proposal: EvolutionProposalRecord = {
      id: proposalId,
      createdAt: nowIso,
      ...(shouldAutoApply ? { resolvedAt: nowIso } : {}),
      tier: "selector_patch",
      title: `Heal ${wp.name} DOM selectors (${verifications.filter((v) => v.passed).length}/${verifications.length} verified)`,
      summary:
        `${params.reason ?? "UI DOM drift detected"}. Analyzed ${params.snapshot.nodes.length} interactive DOM nodes (${params.snapshot.byteLength}B) via ${usedModel} and verified fallback chains.`,
      evidence: [
        `Drift reason: ${params.reason ?? "Primary anchor selector did not resolve"}`,
        `Interactive snapshot: ${params.snapshot.nodes.length} nodes (${params.snapshot.byteLength} bytes)`,
        `Response regions: ${params.snapshot.responseRegions.status} (${params.snapshot.responseRegions.candidates.length} sanitized structural candidates; response text omitted)`,
        `Live verification: ${verifications.filter((v) => v.passed).length}/${verifications.length} slots passed; controls require one visible match and response regions require visible content`,
      ],
      beforeState: currentProfile.selectors,
      afterState: proposedSelectors,
      predictedImpact: "Restores browser turn reliability without triggering anti-bot retries",
      riskLevel: "low",
      status: shouldAutoApply ? "applied" : "pending",
      patchPayload: {
        kind: "selector_patch",
        targetId: wp.id,
        patch: { selectors: proposedSelectors },
      },
      selectorVerification: verifications,
      generatedByModel: usedModel,
    };

    if (shouldAutoApply) {
      const snap: EvolutionConfigSnapshot = {
        id: `snap-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        createdAt: nowIso,
        proposalId,
        proposalTitle: proposal.title,
        settings: JSON.parse(JSON.stringify(data.settings)),
        categories: JSON.parse(JSON.stringify(data.categories)),
        webAntiBot: {
          deepseek_web: JSON.parse(JSON.stringify(data.webProviders.deepseek_web.antiBot)),
          qwen_web: JSON.parse(JSON.stringify(data.webProviders.qwen_web.antiBot)),
          ai_studio_web: JSON.parse(JSON.stringify(data.webProviders.ai_studio_web.antiBot)),
          z_ai_web: JSON.parse(JSON.stringify(data.webProviders.z_ai_web.antiBot)),
        },
        webSelectorProfiles: {
          deepseek_web: JSON.parse(JSON.stringify(data.webProviders.deepseek_web.selectorProfile)),
          qwen_web: JSON.parse(JSON.stringify(data.webProviders.qwen_web.selectorProfile)),
          ai_studio_web: JSON.parse(JSON.stringify(data.webProviders.ai_studio_web.selectorProfile)),
          z_ai_web: JSON.parse(JSON.stringify(data.webProviders.z_ai_web.selectorProfile)),
        },
      };
      snapshotId = snap.id;

      this.store.update((draft) => {
        draft.evolutionSnapshots.unshift(snap);
        if (draft.evolutionSnapshots.length > 20) draft.evolutionSnapshots.length = 20;
        const target = draft.webProviders[params.providerId];
        target.selectorProfile = {
          ...target.selectorProfile,
          version: (target.selectorProfile.version || 1) + 1,
          updatedAt: nowIso,
          lastVerifiedAt: nowIso,
          source: "healed",
          lastDriftReason: params.reason ?? null,
          lastSnapshotPreview: JSON.stringify(params.snapshot.nodes.slice(0, 6)),
          selectors: proposedSelectors,
        };
        draft.evolutionProposals.unshift(proposal);
        if (draft.evolutionProposals.length > 50) draft.evolutionProposals.length = 50;
      });
      this.resilience.resumeProvider(params.providerId);
      this.store.appendLog(
        "dom_drift",
        params.providerId,
        "selectors_auto_healed",
        `Auto-applied live-verified selector patch v${this.store.get().webProviders[params.providerId].selectorProfile.version} on ${wp.name} via ${usedModel}`,
      );
    } else {
      this.store.update((draft) => {
        const target = draft.webProviders[params.providerId];
        target.selectorProfile.driftCount += 1;
        target.selectorProfile.lastDriftReason = params.reason ?? "DOM_DRIFT detected";
        target.selectorProfile.lastSnapshotPreview = JSON.stringify(params.snapshot.nodes.slice(0, 6));
        draft.evolutionProposals.unshift(proposal);
        if (draft.evolutionProposals.length > 50) draft.evolutionProposals.length = 50;
      });
      this.store.appendLog(
        "dom_drift",
        params.providerId,
        "selector_patch_proposed",
        `Created Tier-1 selector_patch proposal for ${wp.name} (${verifications.filter((v) => v.passed).length}/${verifications.length} verified; awaiting Creator approval)`,
      );
    }

    return {
      providerId: params.providerId,
      mode,
      applied: shouldAutoApply,
      allVerified,
      usedModel,
      snapshot: params.snapshot,
      verifications,
      proposedSelectors,
      proposal,
      snapshotId,
    };
  }
}
