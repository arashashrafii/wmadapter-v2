import { HttpError } from "../validation";
import {
  attachExternalChrome,
  ensureDisplay,
  removeStaleSingletonLock,
  stopAllExternalChrome,
  stopExternalChrome,
  WEBGL_FALLBACK_ARGS,
  type CdpBrowser,
} from "./browser/externalChrome";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChatMessage, ProviderResult, StructuredOutputSpec, ToolCall } from "../contract";
import { DispatchRefusedError } from "./resilience/dispatchWindow";
import {
  type AnchorInfo,
  attachResponseInterceptor,
  buildSimulatedDriftedSnapshot,
  type CompactDomSnapshot,
  extractPlaywrightInteractiveSnapshot,
  waitForInteractiveSnapshot,
  findVisibleAnchor,
  findVisibleAnchors,
  assertNoVisibleChallenge,
  pageLooksLikeLoginWall,
  type PlaywrightLikePage,
  resolveFallbackChain,
  verifySelectorsAgainstSnapshot,
} from "./browser/selectorHealer";
import {
  buildBrowserFingerprint,
  type BrowserFingerprint,
  buildStealthInitScript,
  createSeededRandom,
  humanClick,
  humanPause,
  humanTypeInto,
  type HumanizePacing,
  type HumanKeyboardPage,
  type HumanPointerPage,
  majorVersion,
  planTyping,
  readingPause,
  systemRandom,
} from "./browser/humanize";
import { decryptSecret } from "./crypto";
import { browserProxyFor, chromiumProxyBypass, parseProxyUrl } from "./outbound";
import { normalizeDeepSeekUserToken } from "./deepseekToken";
import { isBrowserTargetClosed } from "./browser/remoteLogin";
import {
  AI_STUDIO_WEB_PLAYGROUND_MODELS,
  AiStudioWebAdapter,
  buildGoogleHardenedLaunchArgs,
} from "./providers/aiStudioWeb";
import { buildHumanPrompt } from "./prompt/humanPrompt";
import type {
  ModelCapability,
  SelectorSlotKey,
  SelectorVerificationSummary,
  StoredWebProviderConfig,
} from "./store";

export interface DiscoveredModelCandidate {
  id: string;
  displayName: string;
  capabilities: ModelCapability[];
  /**
   * Where this candidate came from: "live" was observed on a provider page
   * during this discovery, "default" is the configured/simulated baseline
   * catalog, and "cached" is a previously persisted catalog row (assigned by
   * the discovery service, never by a driver).
   */
  source?: "live" | "default" | "cached";
}

export type BrowserDriverMode = "playwright" | "simulated";

export interface BrowserFrameEvent {
  type: "frame";
  driverMode: BrowserDriverMode;
  mime: "image/jpeg" | "image/svg+xml";
  dataBase64: string;
  width: number;
  height: number;
  url: string;
  title: string;
  challengeCleared: boolean;
  message?: string;
}

export interface InteractiveBrowserSession {
  driverMode: BrowserDriverMode;
  initialNavigationMessage?: string;
  click(x: number, y: number): Promise<void>;
  drag?(fromX: number, fromY: number, x: number, y: number): Promise<void>;
  pointer?(phase: "down" | "move" | "up" | "cancel", x: number, y: number): Promise<void>;
  scroll(deltaY: number): Promise<void>;
  typeText(text: string): Promise<void>;
  pressKey(key: string): Promise<void>;
  navigate(url: string): Promise<void>;
  exportStorageState(): Promise<string>;
  close(): Promise<void>;
}

export interface BrowserHealthResult {
  ok: boolean;
  driverMode: BrowserDriverMode;
  challengeType: "cloudflare" | "captcha" | "login_wall" | "abuse_banner" | null;
  detail: string;
  latencyMs: number;
}

export interface InferOptions {
  /** Dashboard probe, not a routed user conversation. */
  providerTest?: boolean;
  promptText?: string;
  conversationId?: string;
  /** Called right before the prompt is submitted; throwing stops the submission. */
  onDispatch?: () => void;
}

export interface InteractiveStreamOptions {
  /** Load cfg.encryptedStorageState into the profile before opening the provider page. */
  restoreSession?: boolean;
}

export interface BrowserDriver {
  /** Closes any warm browser session (graceful shutdown). */
  shutdown?(): Promise<void>;
  /** Closes a warm profile context before temporary profile storage is removed. */
  closeProfile?(profileDir: string): Promise<void>;
  readonly mode: BrowserDriverMode;
  /** True only when generateImage returns output this process may serve. */
  readonly supportsImageGeneration?: boolean;
  checkHealth(cfg: StoredWebProviderConfig): Promise<BrowserHealthResult>;
  discoverModels(cfg: StoredWebProviderConfig): Promise<DiscoveredModelCandidate[]>;
  extractInteractiveSnapshot(cfg: StoredWebProviderConfig): Promise<CompactDomSnapshot>;
  verifySelectors(
    cfg: StoredWebProviderConfig,
    selectors: Record<SelectorSlotKey, string[]>,
    snapshotHint?: CompactDomSnapshot,
  ): Promise<SelectorVerificationSummary[]>;
  infer(
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    structuredOutput: StructuredOutputSpec | null,
    requireLive?: boolean,
    keepTab?: boolean,
    options?: InferOptions,
  ): Promise<ProviderResult>;
  generateImage(cfg: StoredWebProviderConfig, prompt: string): Promise<{ buffer: Buffer; mimeType: string }>;
  openInteractiveStream(
    cfg: StoredWebProviderConfig,
    onFrame: (frame: BrowserFrameEvent) => void,
    options?: InteractiveStreamOptions,
  ): Promise<InteractiveBrowserSession>;
}

// 1x1 transparent PNG for simulated Qwen Image response
const MOCK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

export function classifyModelMenuEvidence(input: {
  clickSucceeded: boolean;
  openConfirmed: boolean;
  visibleRelevantOptionCount: number;
  selectorMatchedCount: number;
}): NonNullable<SelectorVerificationSummary["menuEvidence"]> {
  const outcome = !input.clickSucceeded ? "click_failed" : !input.openConfirmed ? "open_unconfirmed"
    : input.visibleRelevantOptionCount <= 0 ? "open_without_options"
      : input.selectorMatchedCount <= 0 ? "options_unmatched" : "options_matched";
  return { ...input, outcome, escapePressed: false };
}

interface ModelMenuStructuralRecord {
  token: string;
  tag: string;
  role: string | null;
  visible: boolean;
  expanded: string | null;
  controlsPresent: boolean;
  controlsResolves: boolean;
  labelledByPresent: boolean;
  labelledByMatchesTrigger: boolean;
  relationship: "trigger" | "parent" | "panel";
  ariaLinked: boolean;
  componentOwned: boolean;
  studioCarousel?: boolean;
  directlyControlled?: boolean;
  optionTokens: string[];
  visibleOptionCount: number;
  matOptionCount: number;
  visibleMatOptionCount: number;
}

interface ModelMenuStructuralSnapshot {
  trigger: ModelMenuStructuralRecord;
  parents: ModelMenuStructuralRecord[];
  panels: ModelMenuStructuralRecord[];
  truncated: boolean;
}

/**
 * Runs in the context of the verified trigger locator. Structural matching is
 * intentionally DOM-only and returns no labels, ids, classes, text, or values.
 */
function captureModelMenuStructure(trigger: Element): ModelMenuStructuralSnapshot {
  const maxVisited = 1_200;
  const maxCandidates = 80;
  const maxOptionsPerPanel = 160;
  const w = window as Window & { __wmModelMenuScan?: { refs: WeakMap<Element, string>; next: number } };
  const registry = w.__wmModelMenuScan ?? (w.__wmModelMenuScan = { refs: new WeakMap<Element, string>(), next: 0 });
  const tokenFor = (element: Element) => {
    let token = registry.refs.get(element);
    if (!token) {
      token = `n${++registry.next}`;
      registry.refs.set(element, token);
    }
    return token;
  };
  const visible = (element: Element) => {
    const node = element as HTMLElement;
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" &&
      element.getAttribute("aria-hidden") !== "true" && box.width > 0 && box.height > 0;
  };
  const nodes: Element[] = [];
  const root = trigger.getRootNode();
  const stack: Node[] = [document.documentElement];
  if (root instanceof ShadowRoot) stack.push(root);
  const visited = new Set<Node>();
  let truncated = false;
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);
    if (current.nodeType === 1) {
      nodes.push(current as Element);
      const shadow = (current as Element).shadowRoot;
      if (shadow) stack.push(shadow);
    }
    const children = current.childNodes;
    for (let index = children.length - 1; index >= 0; index--) {
      if (stack.length >= maxVisited) {
        truncated = true;
        break;
      }
      stack.push(children[index]);
    }
    if (nodes.length >= maxVisited) {
      truncated = stack.length > 0;
      break;
    }
  }
  const byId = new Map<string, Element>();
  const strongOptions: Element[] = [];
  const explicitPanels = new Set<Element>();
  for (const element of nodes) {
    const id = element.getAttribute("id");
    if (id) byId.set(id, element);
    const role = element.getAttribute("role");
    const tag = element.tagName.toLowerCase();
    const studioCarousel = element.matches('mat-dialog-container ms-model-carousel.in-model-selector');
    if (studioCarousel || role === "listbox" || role === "menu" || role === "dialog" || role === "tree" || role === "grid" ||
        tag === "mat-select-panel") explicitPanels.add(element);
       if ((tag === "ms-model-carousel-row" && element.closest('mat-dialog-container ms-model-carousel.in-model-selector')) || tag === "mat-option" || tag === "option" || role === "option" || role === "menuitem" ||
        element.hasAttribute("data-value") || element.hasAttribute("aria-selected") ||
        (element.hasAttribute("tabindex") && element.getAttribute("tabindex") !== "0")) strongOptions.push(element);
  }
  if (strongOptions.length > maxOptionsPerPanel) truncated = true;
  const triggerId = trigger.getAttribute("id");
  const triggerControls = trigger.getAttribute("aria-controls");
  const controlled = triggerControls ? byId.get(triggerControls) : undefined;
  if (controlled) explicitPanels.add(controlled);
  const candidateSet = new Set<Element>(explicitPanels);
  const optionLimit = Math.min(strongOptions.length, maxOptionsPerPanel);
  if (strongOptions.length > optionLimit) truncated = true;
  for (let index = 0; index < optionLimit; index++) {
    const option = strongOptions[index];
    for (let ancestor = option.parentElement, depth = 0; ancestor && depth < 8; ancestor = ancestor.parentElement, depth++) {
      const tag = ancestor.tagName.toLowerCase();
      if (tag !== "body" && tag !== "html" && tag !== "main") candidateSet.add(ancestor);
    }
  }
  const candidates: Element[] = [];
  for (const candidate of candidateSet) {
    const tag = candidate.tagName.toLowerCase();
    if (candidate === trigger || tag === "body" || tag === "html" || tag === "main") continue;
    if (candidates.length >= maxCandidates) {
      truncated = true;
      break;
    }
    candidates.push(candidate);
  }
  if (candidateSet.size > maxCandidates) truncated = true;
  const roleSummary = (element: Element): string | null => {
    const role = element.getAttribute("role");
    return role && ["menu", "listbox", "option", "menuitem", "dialog", "tree", "grid", "combobox", "button"].includes(role)
      ? role : null;
  };
  const tagSummary = (element: Element): string => {
    const tag = element.tagName.toLowerCase();
    return ["button", "div", "section", "ul", "ol", "li", "main", "nav", "aside", "dialog", "select", "option", "mat-option", "mat-select-panel", "body", "html"].includes(tag)
      ? tag : "custom-element";
  };
  const recordFor = (
    element: Element,
    relationship: ModelMenuStructuralRecord["relationship"],
    options: Element[] = [],
  ): ModelMenuStructuralRecord => {
    const labelled = element.getAttribute("aria-labelledby");
    const labelledByMatchesTrigger = Boolean(triggerId && labelled?.split(/\s+/).includes(triggerId));
    const isPanelLinked = Boolean(controlled && (controlled === element || element.contains(controlled))) ||
      labelledByMatchesTrigger;
    const triggerParent = trigger.parentElement;
    const componentOwned = element === trigger || element.contains(trigger) ||
      Boolean(triggerParent && triggerParent !== document.body && element === triggerParent);
    let visibleOptionCount = 0;
    let matOptionCount = 0;
    let visibleMatOptionCount = 0;
    const optionTokens: string[] = [];
    const optionCount = Math.min(options.length, maxOptionsPerPanel);
    if (options.length > optionCount) truncated = true;
    for (let index = 0; index < optionCount; index++) {
      const option = options[index];
      optionTokens.push(tokenFor(option));
      const isVisible = visible(option);
      if (isVisible) visibleOptionCount++;
      if (option.tagName.toLowerCase() === "mat-option") {
        matOptionCount++;
        if (isVisible) visibleMatOptionCount++;
      }
    }
    return {
      token: tokenFor(element),
      tag: tagSummary(element),
      role: roleSummary(element),
      visible: visible(element),
      expanded: ["true", "false"].includes(element.getAttribute("aria-expanded") ?? "")
        ? element.getAttribute("aria-expanded") : null,
      controlsPresent: Boolean(element.getAttribute("aria-controls")),
      controlsResolves: Boolean(element.getAttribute("aria-controls") && byId.has(element.getAttribute("aria-controls")!)),
      labelledByPresent: Boolean(labelled),
      labelledByMatchesTrigger,
      relationship,
      ariaLinked: isPanelLinked,
      componentOwned,
      studioCarousel: element.matches('mat-dialog-container ms-model-carousel.in-model-selector'),
      directlyControlled: element === controlled,
      optionTokens,
      visibleOptionCount,
      matOptionCount,
      visibleMatOptionCount,
    };
  };
  const triggerRecord = recordFor(trigger, "trigger");
  const parents: ModelMenuStructuralRecord[] = [];
  for (let ancestor = trigger.parentElement, depth = 0; ancestor && depth < 3; ancestor = ancestor.parentElement, depth++) {
    parents.push(recordFor(ancestor, "parent", strongOptions.filter((option) => ancestor!.contains(option))));
  }
  const panelRecords: ModelMenuStructuralRecord[] = [];
  const panelCandidateLimit = Math.min(candidates.length, maxCandidates);
  if (candidates.length > panelCandidateLimit) truncated = true;
  for (let candidateIndex = 0; candidateIndex < panelCandidateLimit; candidateIndex++) {
    const candidate = candidates[candidateIndex];
    const options: Element[] = [];
    for (const option of strongOptions) {
      if (option !== trigger && (candidate === option || candidate.contains(option))) options.push(option);
    }
    const record = recordFor(candidate, "panel", options);
    if (record.optionTokens.length > 0 || record.ariaLinked || record.role === "listbox" || record.role === "menu") panelRecords.push(record);
  }
  // Nested wrappers often wrap the same actual panel. Keep only the innermost
  // representative when the option identity set is identical.
  const dedupedPanels: ModelMenuStructuralRecord[] = [];
  for (const record of panelRecords) {
    let containsNestedPanel = false;
    for (const other of panelRecords) {
      if (other.token === record.token || record.studioCarousel || record.directlyControlled) continue;
      let sharesOption = false;
      for (const token of record.optionTokens) if (other.optionTokens.includes(token)) sharesOption = true;
      if (!sharesOption) continue;
      const recordElement = candidates.find((candidate) => registry.refs.get(candidate) === record.token);
      const otherElement = candidates.find((candidate) => registry.refs.get(candidate) === other.token);
      if (recordElement && otherElement && recordElement !== otherElement && recordElement.contains(otherElement)) {
        containsNestedPanel = true;
        break;
      }
    }
    if (!containsNestedPanel) dedupedPanels.push(record);
  }
  return { trigger: triggerRecord, parents, panels: dedupedPanels.slice(0, 24), truncated: truncated || dedupedPanels.length > 24 };
}

function errorType(error: unknown): string {
  const value = error as { name?: unknown; constructor?: { name?: unknown } } | null;
  const name = typeof value?.name === "string" ? value.name : typeof value?.constructor?.name === "string" ? value.constructor.name : "Error";
  return /^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name) ? name : "Error";
}

const MODEL_MENU_STRUCTURE_EVALUATOR = new Function(
  "element",
  // tsx/esbuild can wrap local functions in __name. The serialized callback
  // runs in Chrome, where the module's helper is not available.
  `const __name = (fn) => fn; return (${captureModelMenuStructure.toString()})(element);`,
) as (element: Element) => ModelMenuStructuralSnapshot;


export function collectVisibleModelMenuOptions(input: {
  controls: string | null;
  triggerId: string | null;
  expanded: string | null;
  doc: Pick<Document, "getElementById" | "querySelectorAll">;
  isVisible: (node: Element) => boolean;
}): { open: boolean; options: Element[] } {
  const controlled = input.controls ? input.doc.getElementById(input.controls) : null;
  const menus = controlled ? [controlled] : input.triggerId
    ? Array.from(input.doc.querySelectorAll('[role="listbox"], [role="menu"]'))
      .filter((node) => node.getAttribute("aria-labelledby")?.split(/\s+/).includes(input.triggerId!))
    : [];
  const open = input.expanded === "true" || menus.some((node) =>
    input.isVisible(node) && node.getAttribute("aria-hidden") !== "true");
  const options = Array.from(new Set(menus.flatMap((menu) =>
    Array.from(menu.querySelectorAll('[role="option"], [role="menuitem"], mat-option, [data-value]')).filter(input.isVisible))));
  return { open, options };
}

function msgText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        typeof item === "string"
          ? item
          : item && typeof item === "object"
            ? String((item as Record<string, unknown>).text ?? "")
            : "",
      )
      .join("\n");
  }
  return content == null ? "" : String(content);
}

function escapeXml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function synthesizeSchema(schema: Record<string, unknown> | undefined): unknown {
  if (!schema) return { ok: true };
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const t = schema.type as string | undefined;
  if (t === "string") return "ok";
  if (t === "number" || t === "integer") return 1;
  if (t === "boolean") return true;
  if (t === "array") {
    const items = schema.items as Record<string, unknown> | undefined;
    return items ? [synthesizeSchema(items)] : [];
  }
  const props = (schema.properties as Record<string, Record<string, unknown>> | undefined) ?? {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    out[k] = synthesizeSchema(v);
  }
  return out;
}

/**
 * SimulatedBrowserDriver provides full interactive WebSocket viewport streaming,
 * click/keyboard login simulation, and storageState export when Playwright /
 * Chromium binaries are unavailable (e.g. cloud preview sandboxes).
 */
export class SimulatedBrowserDriver implements BrowserDriver {
  readonly mode: BrowserDriverMode = "simulated";
  /** Placeholder images are off unless a simulated test asks for them. */
  readonly supportsImageGeneration: boolean;
  private readonly aiStudioAdapter = new AiStudioWebAdapter();

  constructor(options: { simulateMedia?: boolean } = {}) {
    this.supportsImageGeneration = options.simulateMedia === true;
  }

  async checkHealth(cfg: StoredWebProviderConfig): Promise<BrowserHealthResult> {
    const hasState = Boolean(cfg.encryptedStorageState);
    return {
      ok: true,
      driverMode: "simulated",
      challengeType: null,
      detail: hasState
        ? "Sandbox Simulation Mode: encrypted storageState loaded"
        : "Sandbox Simulation Mode: simulated persistent profile ready",
      latencyMs: 42,
    };
  }

  async discoverModels(cfg: StoredWebProviderConfig): Promise<DiscoveredModelCandidate[]> {
    await new Promise((r) => setTimeout(r, 90));
    if (cfg.id === "deepseek_web") {
      return ([
        {
          id: "deepseek-chat",
          displayName: "DeepSeek V3 Chat (Web)",
          capabilities: ["coding", "research", "fast"],
        },
        {
          id: "deepseek-reasoner",
          displayName: "DeepSeek R1 Reasoner (Web)",
          capabilities: ["reasoning", "coding"],
        },
        { id: "deepseek-v3.2-coder", displayName: "DeepSeek V3.2 Coder (Web)", capabilities: ["coding"] },
      ] as DiscoveredModelCandidate[]).map((m) => ({ ...m, source: "default" as const }));
    }
    if (cfg.id === "qwen_web") {
      return ([
        { id: "qwen-chat", displayName: "Qwen Chat (Web)", capabilities: ["coding", "research", "fast"] },
        {
          id: "qwen3.8-max",
          displayName: "Qwen 3.8 Max (Web)",
          capabilities: ["coding", "reasoning", "research"],
        },
        {
          id: "qwen3.7-plus",
          displayName: "Qwen 3.7 Plus (Web)",
          capabilities: ["coding", "research", "fast"],
        },
        { id: "qwen3.8-coder", displayName: "Qwen 3.8 Coder (Web)", capabilities: ["coding"] },
        {
          id: "qwen3.8-omni-flash",
          displayName: "Qwen 3.8 Omni Flash (Web)",
          capabilities: ["vision", "fast", "research"],
        },
        { id: "qwen-image-3.0", displayName: "Qwen Image 3.0 (Web)", capabilities: ["image_gen"] },
      ] as DiscoveredModelCandidate[]).map((m) => ({ ...m, source: "default" as const }));
    }
    if (cfg.id === "z_ai_web") {
      return ([
        {
          id: "glm-5.3",
          displayName: "GLM-5.3 (Z.ai Web)",
          capabilities: ["coding", "reasoning", "research"],
        },
        { id: "glm-5.3-flash", displayName: "GLM-5.3 Flash (Z.ai Web)", capabilities: ["fast", "coding"] },
        { id: "glm-5.2", displayName: "GLM-5.2 (Z.ai Web)", capabilities: ["coding", "research"] },
      ] as DiscoveredModelCandidate[]).map((m) => ({ ...m, source: "default" as const }));
    }
    return AI_STUDIO_WEB_PLAYGROUND_MODELS.map((m) => ({ ...m, source: "default" as const }));
  }

  async extractInteractiveSnapshot(cfg: StoredWebProviderConfig): Promise<CompactDomSnapshot> {
    await new Promise((r) => setTimeout(r, 50));
    return buildSimulatedDriftedSnapshot(cfg);
  }

  async verifySelectors(
    cfg: StoredWebProviderConfig,
    selectors: Record<SelectorSlotKey, string[]>,
    snapshotHint?: CompactDomSnapshot,
  ): Promise<SelectorVerificationSummary[]> {
    const snap = snapshotHint ?? buildSimulatedDriftedSnapshot(cfg);
    return verifySelectorsAgainstSnapshot(snap, selectors);
  }

  async infer(
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    structuredOutput: StructuredOutputSpec | null,
    _requireLive?: boolean,
    _keepTab?: boolean,
    options: InferOptions = {},
  ): Promise<ProviderResult> {
    options.onDispatch?.();
    await new Promise((r) => setTimeout(r, 180));

    if (
      cfg.id === "ai_studio_web" &&
      !messages.some((m) => m.role === "system" && msgText(m.content).includes("<wmadapter_tools>"))
    ) {
      return this.aiStudioAdapter.simulatePlaygroundResponse(cfg, model, messages, structuredOutput);
    }

    if (structuredOutput) {
      const payload =
        structuredOutput.type === "json_object"
          ? { ok: true, provider: cfg.id, model, driver: "simulated" }
          : synthesizeSchema(structuredOutput.schema);
      return { content: JSON.stringify(payload), finish_reason: "stop" };
    }

    const lastSystem = [...messages].reverse().find((m) => m.role === "system");
    const sysText = msgText(lastSystem?.content);
    const toolMatch = /<wmadapter_tools>\s*([\s\S]*?)<\/wmadapter_tools>/i.exec(sysText);
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const lastTool = [...messages].reverse().find((m) => m.role === "tool");
    const prompt = msgText(lastUser?.content ?? "").trim();

    if (toolMatch && !lastTool && /tool|function|call|weather|file|search|calc/i.test(prompt)) {
      try {
        const parsedTools = JSON.parse(toolMatch[1]) as Array<{
          function?: { name?: string; parameters?: Record<string, unknown> };
        }>;
        if (Array.isArray(parsedTools) && parsedTools.length > 0 && parsedTools[0]?.function?.name) {
          const fn = parsedTools[0].function;
          const args = fn.parameters ? synthesizeSchema(fn.parameters) : {};
          const call: ToolCall = {
            id: `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`,
            type: "function",
            function: {
              name: String(fn.name),
              arguments: JSON.stringify(args),
            },
          };
          return { content: null, tool_calls: [call], finish_reason: "tool_calls" };
        }
      } catch {
        // Fallback to plain reply if schema wasn't valid JSON
      }
    }

    if (cfg.id === "ai_studio_web") {
      return this.aiStudioAdapter.simulatePlaygroundResponse(cfg, model, messages, structuredOutput);
    }

    const reply = lastTool
      ? `[${cfg.name} · ${model} · Sandbox Sim] Completed after tool result: ${msgText(lastTool.content).slice(0, 140)}`
      : `[${cfg.name} · ${model} · Sandbox Sim] Response for: "${prompt.slice(0, 140)}"`;

    return { content: reply, finish_reason: "stop" };
  }

  async generateImage(
    _cfg: StoredWebProviderConfig,
    _prompt: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    if (!this.supportsImageGeneration) throw new Error("Simulated image output is disabled.");
    return { buffer: Buffer.from(MOCK_PNG_BASE64, "base64"), mimeType: "image/png" };
  }

  async openInteractiveStream(
    cfg: StoredWebProviderConfig,
    onFrame: (frame: BrowserFrameEvent) => void,
  ): Promise<InteractiveBrowserSession> {
    let stage: "challenge" | "login" | "authenticated" = "challenge";
    let email = "operator@wmadapter.local";
    let currentUrl = cfg.loginUrl;
    let scrollOffset = 0;
    let closed = false;

    const emitFrame = (note?: string) => {
      if (closed) return;
      const width = 960;
      const height = 560;
      const titleText =
        stage === "challenge"
          ? `${cfg.name} — Security Verification`
          : stage === "login"
            ? `${cfg.name} — Account Sign-In`
            : `${cfg.name} — Authenticated Workspace`;

      const svg = `
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="${width}" height="${height}" fill="#0B1120"/>
  <!-- Browser Chrome -->
  <rect x="0" y="0" width="${width}" height="44" fill="#111827"/>
  <circle cx="22" cy="22" r="6" fill="#EF4444"/>
  <circle cx="42" cy="22" r="6" fill="#F59E0B"/>
  <circle cx="62" cy="22" r="6" fill="#10B981"/>
  <rect x="92" y="10" width="700" height="24" rx="5" fill="#080B12" stroke="#1E293B"/>
  <text x="106" y="26" fill="#94A3B8" font-family="monospace" font-size="12">${escapeXml(currentUrl)}</text>
  <rect x="806" y="10" width="136" height="24" rx="4" fill="#1E293B"/>
  <text x="874" y="26" text-anchor="middle" fill="#38BDF8" font-family="monospace" font-size="11">SANDBOX STREAM</text>

  <!-- Main viewport card -->
  <g transform="translate(0, ${-Math.min(80, Math.max(-80, scrollOffset))})">
    <rect x="210" y="96" width="540" height="360" rx="10" fill="#111827" stroke="#334155"/>
    <text x="480" y="142" text-anchor="middle" fill="#F1F5F9" font-family="sans-serif" font-size="20" font-weight="bold">${escapeXml(titleText)}</text>
    <text x="480" y="168" text-anchor="middle" fill="#94A3B8" font-family="monospace" font-size="12">Provider: ${escapeXml(cfg.id)} | Proxy: ${cfg.proxy.enabled ? escapeXml(cfg.proxy.url) : "Direct"}</text>

    ${
      stage === "challenge"
        ? `
      <rect x="275" y="210" width="410" height="74" rx="8" fill="#0F172A" stroke="#475569"/>
      <rect x="298" y="232" width="28" height="28" rx="4" fill="#1E293B" stroke="#38BDF8" stroke-width="2"/>
      <text x="342" y="252" fill="#E2E8F0" font-family="sans-serif" font-size="15">Click checkbox to verify you are human</text>
      <text x="480" y="330" text-anchor="middle" fill="#94A3B8" font-family="sans-serif" font-size="12">Simulated Cloudflare Turnstile / Anti-Bot Verification</text>
      <rect x="360" y="365" width="240" height="42" rx="6" fill="#2563EB"/>
      <text x="480" y="391" text-anchor="middle" fill="#FFFFFF" font-family="sans-serif" font-size="14" font-weight="bold">Click Anywhere in Box to Pass</text>
    `
        : stage === "login"
          ? `
      <text x="275" y="214" fill="#94A3B8" font-family="sans-serif" font-size="12">Account Email (type directly to edit):</text>
      <rect x="275" y="224" width="410" height="40" rx="6" fill="#080B12" stroke="#3B82F6"/>
      <text x="290" y="249" fill="#F8FAFC" font-family="monospace" font-size="13">${escapeXml(email)}</text>
      <rect x="275" y="286" width="410" height="40" rx="6" fill="#080B12" stroke="#334155"/>
      <text x="290" y="311" fill="#64748B" font-family="monospace" font-size="13">•••••••••••• (session cookie auth ready)</text>
      <rect x="330" y="358" width="300" height="44" rx="6" fill="#10B981"/>
      <text x="480" y="385" text-anchor="middle" fill="#FFFFFF" font-family="sans-serif" font-size="14" font-weight="bold">Complete Login &amp; Save StorageState</text>
    `
          : `
      <rect x="275" y="210" width="410" height="120" rx="8" fill="#064E3B" fill-opacity="0.35" stroke="#10B981"/>
      <text x="480" y="258" text-anchor="middle" fill="#6EE7B7" font-family="sans-serif" font-size="18" font-weight="bold">Session Authenticated &amp; Ready</text>
      <text x="480" y="288" text-anchor="middle" fill="#A7F3D0" font-family="monospace" font-size="12">Cookies &amp; localStorage captured cleanly</text>
      <text x="480" y="384" text-anchor="middle" fill="#94A3B8" font-family="sans-serif" font-size="13">Click "Confirm &amp; Resume Provider" below to finalize</text>
    `
    }
  </g>
</svg>`.trim();

      onFrame({
        type: "frame",
        driverMode: "simulated",
        mime: "image/svg+xml",
        dataBase64: Buffer.from(svg, "utf8").toString("base64"),
        width,
        height,
        url: currentUrl,
        title: titleText,
        challengeCleared: stage === "authenticated",
        message: note,
      });
    };

    const timer = setInterval(() => emitFrame(), 900);
    setTimeout(() => emitFrame("Connected to remote browser viewport"), 60);

    return {
      driverMode: "simulated",
      async click(x: number, y: number) {
        if (stage === "challenge" && x >= 200 && x <= 760 && y >= 180 && y <= 430) {
          stage = "login";
          emitFrame("Human verification passed — complete session sign-in");
        } else if (stage === "login" && y >= 340) {
          stage = "authenticated";
          emitFrame("Session cookies captured");
        } else {
          emitFrame();
        }
      },
      async scroll(deltaY: number) {
        scrollOffset = Math.max(-80, Math.min(80, scrollOffset + deltaY * 0.25));
        emitFrame();
      },
      async typeText(text: string) {
        if (stage === "login") {
          email = email === "operator@wmadapter.local" ? text : email + text;
          emitFrame();
        }
      },
      async pressKey(key: string) {
        if (key === "Backspace" && stage === "login") {
          email = email.slice(0, -1);
          emitFrame();
        } else if (key === "Enter") {
          if (stage === "challenge") stage = "login";
          else if (stage === "login") stage = "authenticated";
          emitFrame();
        }
      },
      async navigate(url: string) {
        currentUrl = url;
        emitFrame(`Navigated to ${url}`);
      },
      async exportStorageState() {
        return JSON.stringify(
          {
            cookies: [
              {
                name: `${cfg.id}_session`,
                value: `sim_${crypto.randomBytes(12).toString("hex")}`,
                domain: new URL(cfg.loginUrl).hostname,
                path: "/",
                httpOnly: true,
                secure: true,
              },
            ],
            origins: [
              {
                origin: new URL(cfg.loginUrl).origin,
                localStorage: [{ name: "wmadapter_verified", value: "true" }],
              },
            ],
          },
          null,
          2,
        );
      },
      async close() {
        closed = true;
        clearInterval(timer);
      },
    };
  }
}

/**
 * PlaywrightDriver uses dynamic runtime import of 'playwright' so it never breaks
 * builds or sandboxes lacking native browser binaries. Supports persistent contexts,
 * HTTP/SOCKS5 proxies, CDP Page.screencast streaming, and challenge detection.
 */
type SessionPage = PlaywrightLikePage & {
  close(): Promise<void>;
  goto(url: string, options?: Record<string, unknown>): Promise<{ status(): number } | null>;
  isClosed?(): boolean;
  on?(event: "close", listener: () => void): void;
};

const EXTERNAL_VIEWPORT = { width: 1280, height: 800 };

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/**
 * Providers whose health probe treats a visible password field as a login
 * wall. Qwen is intentionally absent: its shared CDP sign-in profile is the
 * working path and issue #59 must not change its behavior.
 */
function reportsLoginWallForPassword(providerId: StoredWebProviderConfig["id"]): boolean {
  return (
    providerId === "deepseek_web" ||
    providerId === "ai_studio_web" ||
    providerId === "z_ai_web"
  );
}

export class PlaywrightDriver implements BrowserDriver {
  readonly mode: BrowserDriverMode = "playwright";
  /**
   * Set when the provider page itself contradicts configured selectors (new UI
   * release). The router heals the selector profile instead of treating this
   * as a generic provider failure.
   */
  lastDomDrift: { slot: SelectorSlotKey; reason: string } | null = null;
  /**
   * Set when a Cloudflare/captcha/login challenge surfaced mid-turn. The router
   * freezes the provider and (for streaming clients) emits the challenge link
   * instead of treating it as a generic page error.
   */
  failedChallenge: { type: "cloudflare" | "captcha" | "login_wall"; detail: string } | null = null;
  private readonly fallback = new SimulatedBrowserDriver();
  private readonly aiStudioAdapter = new AiStudioWebAdapter();
  private readonly fingerprints = new Map<string, BrowserFingerprint>();
  /**
   * Long-lived browser sessions, one per provider profile.
   *
   * The Python v1 adapter kept a single BrowserManager page per provider and
   * reused it for every conversation. Launching a fresh Chromium and creating a
   * new chat for every request (the first v2 implementation) produces a burst of
   * cold page loads, new chat sessions and repeated navigation that a provider
   * can distinguish from a person. Sessions now stay warm, are serialized per
   * profile, and expire after an idle period.
   */
  private readonly sessions = new Map<
    string,
    {
      context: Record<string, unknown> & { close(): Promise<void> };
      page: SessionPage;
      conversationPages: Map<string, SessionPage>;
      fingerprint: string;
      ready: boolean;
      lastUsedMs: number;
      idleTimer?: NodeJS.Timeout;
    }
  >();

  private readonly tabIdleTimers = new WeakMap<SessionPage, NodeJS.Timeout>();
  private readonly closingTabs = new WeakMap<SessionPage, Promise<void>>();

  private stopTabIdleTimer(page: SessionPage): void {
    clearTimeout(this.tabIdleTimers.get(page));
    this.tabIdleTimers.delete(page);
  }

  private closeConversationTab(pages: Map<string, SessionPage>, id: string, page: SessionPage): Promise<void> {
    const pending = this.closingTabs.get(page);
    if (pending) return pending;
    this.stopTabIdleTimer(page);
    const closing = page.close().then(() => {
      if (pages.get(id) === page) pages.delete(id);
    }).finally(() => this.closingTabs.delete(page));
    this.closingTabs.set(page, closing);
    return closing;
  }

  private scheduleTabExpiry(pages: Map<string, SessionPage>, id: string, page: SessionPage): void {
    this.stopTabIdleTimer(page);
    const configured = Number(process.env.WMADAPTER_CONVERSATION_TAB_IDLE_MS);
    const idleMs = Number.isSafeInteger(configured) && configured > 0 && configured <= 2_147_483_647
      ? configured
      : this.sessionIdleMs();
    const timer = setTimeout(() => {
      if (pages.get(id) === page) void this.closeConversationTab(pages, id, page).catch(() => {});
    }, idleMs);
    timer.unref();
    this.tabIdleTimers.set(page, timer);
  }

  private shutdownTask?: Promise<void>;

  private sessionIdleMs(): number {
    const raw = Number(process.env.WMADAPTER_SESSION_IDLE_MS ?? "");
    return Number.isFinite(raw) && raw > 0 ? raw : 5 * 60_000;
  }

  private touchSession(
    profileDir: string,
    session: { lastUsedMs: number; idleTimer?: NodeJS.Timeout },
  ): void {
    session.lastUsedMs = Date.now();
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      const current = this.sessions.get(profileDir);
      if (current !== session || this.shutdownTask) return;
      if (this.chatTurns.has(profileDir)) {
        this.touchSession(profileDir, session);
        return;
      }
      void this.queueProfileOperation(profileDir, () => this.closeSession(profileDir)).catch(() => {});
    }, this.sessionIdleMs());
    session.idleTimer.unref?.();
  }

  /** Closes one warm session so a one-off browser task can take the profile. */
  private async closeSession(profileDir: string): Promise<void> {
    const session = this.sessions.get(profileDir);
    if (!session) return;
    this.sessions.delete(profileDir);
    if (session.idleTimer) clearTimeout(session.idleTimer);
    for (const page of session.conversationPages.values()) this.stopTabIdleTimer(page);
    await session.context.close().catch(() => {});
  }

  /** Close a profile's browser before its temporary directory is removed. */
  async closeProfile(profileDir: string): Promise<void> {
    await this.closeSession(profileDir);
    await stopExternalChrome(profileDir);
  }

  /** Closes every warm session (graceful shutdown / tests). */
  shutdown(): Promise<void> {
    return this.shutdownTask ??= this.drainSessions().finally(() => {
      this.shutdownTask = undefined;
    });
  }

  private async drainSessions(): Promise<void> {
    await Promise.allSettled(this.chatTurns.values());
    await Promise.all([...this.sessions.keys()].map((dir) => this.closeSession(dir)));
    await stopAllExternalChrome();
  }

  private async loadPlaywright(): Promise<{
    chromium: {
      launchPersistentContext: (
        userDataDir: string,
        options: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
    };
  } | null> {
    try {
      const importer = new Function("specifier", "return import(specifier)") as (
        s: string,
      ) => Promise<Record<string, unknown>>;
      const mod = await importer("playwright");
      return mod as {
        chromium: {
          launchPersistentContext: (
            userDataDir: string,
            options: Record<string, unknown>,
          ) => Promise<Record<string, unknown>>;
        };
      };
    } catch {
      return null;
    }
  }

  /**
   * A coherent, stable-per-profile browser identity. Persisting it in the
   * profile directory means the same account never shows up as a different
   * device from one gateway restart to the next.
   */
  private fingerprintFor(cfg: StoredWebProviderConfig): BrowserFingerprint {
    const cached = this.fingerprints.get(cfg.id);
    if (cached) return cached;
    const file = path.join(cfg.profileDir, ".wmadapter-fingerprint.json");
    let fingerprint: BrowserFingerprint | null = null;
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<BrowserFingerprint>;
        if (parsed.userAgent && parsed.viewport && parsed.screen) fingerprint = parsed as BrowserFingerprint;
      }
    } catch {
      fingerprint = null;
    }
    if (!fingerprint) {
      fingerprint = buildBrowserFingerprint(systemRandom());
      try {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(file, JSON.stringify(fingerprint, null, 2), { mode: 0o600 });
      } catch {
        // Read-only profile directories fall back to an in-memory identity.
      }
    }
    this.fingerprints.set(cfg.id, fingerprint);
    return fingerprint;
  }

  /**
   * Qwen signs in and chats in one independently launched Chromium, reached over
   * CDP. Other providers, and authenticated proxies (Chromium has no flag for
   * proxy credentials), use a Playwright-owned persistent context.
   *
   * Interactive launches (remote sign-in / challenge streams) default to a
   * headed browser even when WMADAPTER_BROWSER_HEADLESS is unset: a person is
   * driving, and several provider login walls reject headless sessions. An
   * explicit WMADAPTER_BROWSER_HEADLESS=true still wins. Background launches
   * keep the historical default (headless unless the env vars say otherwise).
   */
  private async openContext(
    pw: unknown,
    cfg: StoredWebProviderConfig,
    launchOptions?: { interactive?: boolean },
  ): Promise<Record<string, unknown>> {
    const { chromium } = pw as {
      chromium: {
        launchPersistentContext(dir: string, options: Record<string, unknown>): Promise<Record<string, unknown>>;
        connectOverCDP?(endpoint: string): Promise<CdpBrowser>;
        executablePath?(): string;
      };
    };
    // NO_PROXY applies to the env proxy only (an explicit provider proxy wins),
    // so a host that cannot reach a provider through the proxy can be excluded
    // for that provider alone while every other host keeps the proxy.
    const proxyConfig = browserProxyFor(cfg.proxy, cfg.loginUrl);
    const proxy = proxyConfig?.url.trim() ?? "";
    const proxyUrl = proxy ? parseProxyUrl(proxy, { browserOnly: true }) : null;
    const proxyBypass = proxy && proxyConfig !== cfg.proxy ? chromiumProxyBypass() : [];
    // Chromium over CDP can be told the proxy server but not its credentials.
    const proxyNeedsCredentials = Boolean(
      proxyUrl &&
        (cfg.proxy.username.trim() ||
          proxyUrl.username ||
          proxyUrl.password ||
          cfg.proxy.encryptedPassword),
    );
    const attach =
      cfg.id === "qwen_web" &&
      typeof chromium.connectOverCDP === "function" &&
      !proxyNeedsCredentials &&
      process.env.WMADAPTER_QWEN_CDP !== "false";
    if (!attach) {
      const options = this.buildContextOptions(cfg, true, launchOptions?.interactive === true);
      // A profile bind-mounted across container recreations can carry a stale
      // SingletonLock from the previous container hostname; clear it when the
      // recorded holder is demonstrably not a live local Chromium.
      removeStaleSingletonLock(cfg.profileDir);
      // A headed Playwright-owned context inherits DISPLAY from this process;
      // point it at a live X server first (the preset display may be dead,
      // e.g. the Docker image's shell-backgrounded Xvfb). See ensureDisplay.
      if (options.headless === false) process.env.DISPLAY = await ensureDisplay();
      return chromium.launchPersistentContext(cfg.profileDir, options);
    }
    return attachExternalChrome({
      profileDir: cfg.profileDir,
      executablePath: process.env.WMADAPTER_BROWSER_EXECUTABLE?.trim() || chromium.executablePath!(),
      // Headed unless explicitly forced headless; interactive sign-in therefore
      // launches headed on Xvfb (issue #56) without any env configuration.
      headless: process.env.WMADAPTER_BROWSER_HEADLESS === "true",
      viewport: EXTERNAL_VIEWPORT,
      proxyServer: proxyUrl
        ? `${proxyUrl.protocol === "socks5h:" ? "socks5:" : proxyUrl.protocol}//${proxyUrl.host}`
        : undefined,
      proxyBypass,
      connect: (endpoint) => chromium.connectOverCDP!(endpoint),
    });
  }

  private buildContextOptions(
    cfg: StoredWebProviderConfig,
    headless: boolean,
    interactive = false,
  ): Record<string, unknown> {
    const envHeadless = process.env.WMADAPTER_BROWSER_HEADLESS;
    if (envHeadless === "true") headless = true;
    else if (envHeadless === "false" || interactive) headless = false;
    const fp = this.fingerprintFor(cfg);
    const baseArgs = [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--lang=en-US",
      // Software WebGL fallback so GPU-less launches (containers/Xvfb)
      // still expose a functional WebGL instead of null contexts (#56).
      ...WEBGL_FALLBACK_ARGS,
      `--window-size=${fp.screen.width},${fp.screen.height}`,
    ];
    const opts: Record<string, unknown> = {
      headless,
      viewport: fp.viewport,
      userAgent: fp.userAgent,
      locale: fp.locale,
      timezoneId: fp.timezoneId,
      colorScheme: fp.colorScheme,
      deviceScaleFactor: fp.deviceScaleFactor,
      // Playwright adds --enable-automation by default; real console browsers
      // and the Playwright launch flags used by the legacy adapter never had it.
      ignoreDefaultArgs: ["--enable-automation"],
      args: cfg.id === "ai_studio_web" ? buildGoogleHardenedLaunchArgs(baseArgs) : baseArgs,
    };
    const executablePath = process.env.WMADAPTER_BROWSER_EXECUTABLE?.trim();
    if (executablePath) opts.executablePath = executablePath;
    // Per-provider proxy wins; otherwise fall back to the process-wide env proxy
    // (e.g. HTTP_PROXY pointing the whole container at a host proxy), which
    // NO_PROXY can exclude for this provider's host.
    const proxyConfig = browserProxyFor(cfg.proxy, cfg.loginUrl);
    if (proxyConfig) {
      const url = parseProxyUrl(proxyConfig.url, { browserOnly: true });
      const scheme = url.protocol === "socks5h:" ? "socks5:" : url.protocol;
      const proxyCfg: Record<string, string> = { server: `${scheme}//${url.host}` };
      const username = proxyConfig.username.trim() || decodeURIComponent(url.username);
      if (username) proxyCfg.username = username;
      const embedded = url.password ? decodeURIComponent(url.password) : "";
      const pass = embedded || decryptSecret(proxyConfig.encryptedPassword);
      if (pass) proxyCfg.password = pass;
      // Chromium matches this itself; Playwright forwards it as
      // --proxy-bypass-list. Only the env proxy is affected (see above).
      const bypass = proxyConfig === cfg.proxy ? [] : chromiumProxyBypass();
      if (bypass.length) proxyCfg.bypass = bypass.join(",");
      opts.proxy = proxyCfg;
    }
    return opts;
  }

  /** Non-secret browser identity used for diagnostics and the health endpoint. */
  identitySummary(): { userAgent: string; viewport: { width: number; height: number } } {
    const fp = [...this.fingerprints.values()][0] ?? null;
    return { userAgent: fp?.userAgent ?? "unset", viewport: fp?.viewport ?? { width: 0, height: 0 } };
  }

  private pacingFor(cfg: StoredWebProviderConfig): HumanizePacing {
    const raw = process.env.WMADAPTER_HUMANIZE_SPEED?.trim();
    const speed = raw === undefined || raw === "" ? 1 : Number(raw);
    return { speed: Number.isFinite(speed) && speed >= 0 ? speed : 1 };
  }

  private async installStealth(
    context: { addInitScript: (script: string) => Promise<void> },
    cfg: StoredWebProviderConfig,
  ): Promise<void> {
    const fp = this.fingerprintFor(cfg);
    await context.addInitScript(buildStealthInitScript(fp)).catch(() => {});
    const major = majorVersion(fp.userAgent);
    await context
      .addInitScript(
        `(() => {
          // navigator.userAgentData must agree with the UA string, otherwise a
          // Client-Hints check exposes the inconsistency immediately.
          try {
            if (navigator.userAgentData) {
              Object.defineProperty(Navigator.prototype, "userAgentData", {
                configurable: true,
                get: () => ({
                  brands: [
                    { brand: "Chromium", version: "${major}" },
                    { brand: "Google Chrome", version: "${major}" },
                    { brand: "Not_A Brand", version: "24" },
                  ],
                  mobile: false,
                  platform: "Linux",
                  getHighEntropyValues: () => Promise.resolve({ platform: "Linux", platformVersion: "6.8.0", architecture: "x86", model: "", uaFullVersion: "${fp.userAgent.split("Chrome/")[1]?.split(" ")[0] ?? major + ".0.0.0"}", bitness: "64", wow64: false, brands: [{ brand: "Chromium", version: "${major}" }, { brand: "Google Chrome", version: "${major}" }, { brand: "Not_A Brand", version: "24" }] }),
                  toJSON() { return { brands: this.brands, mobile: false, platform: "Linux" }; },
                }),
              });
            }
          } catch (e) {}
        })();`,
      )
      .catch(() => {});
  }

  private async restoreSession(
    cfg: StoredWebProviderConfig,
    context: {
      cookies?: (urls: string[]) => Promise<Array<{ name: string }>>;
      addCookies?: (cookies: unknown[]) => Promise<void>;
      addInitScript: <T>(script: (entry: T) => void, entry: T) => Promise<void>;
    },
  ): Promise<void> {
    if (!cfg.encryptedStorageState) return;
    // A signed-in persistent Google profile rotates its session independently.
    // Replaying an older snapshot over it can leave Playground visible but
    // generation unauthorized. Restore the snapshot only for a cold profile.
    if (cfg.id === "ai_studio_web" && context.cookies) {
      const current = await context.cookies(["https://aistudio.google.com/"]);
      if (current.some(({ name }) => /^(?:__Secure-[13]P)?SID$/.test(name))) return;
    }
    const claim = (context as { claimState?: (state: string) => boolean }).claimState;
    if (claim && !claim(cfg.encryptedStorageState)) return;
    const state = JSON.parse(decryptSecret(cfg.encryptedStorageState)) as {
      cookies?: unknown[];
      origins?: Array<{ origin: string; localStorage?: Array<{ name: string; value: string }> }>;
    };
    if (Array.isArray(state.cookies) && state.cookies.length > 0) {
      await context.addCookies?.(state.cookies);
    }
    if (!Array.isArray(state.origins)) return;
    const origin = new URL(cfg.loginUrl).origin;
    const storage = state.origins.find((entry) => entry?.origin === origin)?.localStorage;
    if (!Array.isArray(storage)) return;
    if (cfg.id === "deepseek_web") {
      const stored = storage.find((entry) => entry?.name === "userToken")?.value;
      if (typeof stored !== "string" || !stored) return;
      // Always import the canonical envelope. DeepSeek rewrites a bare token or a
      // numeric `__version` to {"value":null,...} and then redirects to /sign_in.
      let token: string;
      try {
        token = normalizeDeepSeekUserToken(stored).storageValue;
      } catch {
        return;
      }
      const revision = crypto.createHash("sha256").update(token).digest("hex");
      await context.addInitScript<{ origin: string; value: string; revision: string }>(
        ({ origin, value, revision }) => {
          if (location.origin !== origin || window !== window.top) return;
          const marker = "wmadapter:imported-token-revision";
          const applied = localStorage.getItem(marker);
          if (applied === revision) return;
          // Apply each explicitly imported credential once per profile. Keep the
          // provider's subsequent token updates on ordinary navigation.
          localStorage.setItem("userToken", value);
          localStorage.setItem(marker, revision);
        },
        { origin, value: token, revision },
      );
      return;
    }
    // Qwen's shared CDP profile stays the source of truth for its sign-in
    // (issue #59: keep the working Qwen path unchanged). The other providers
    // are Playwright-owned, so origin storage from the saved session is part
    // of what a restart must be able to reuse.
    if (cfg.id !== "ai_studio_web" && cfg.id !== "z_ai_web") return;
    const entries = storage
      .filter(
        (entry): entry is { name: string; value: string } =>
          typeof entry?.name === "string" &&
          entry.name.length > 0 &&
          typeof entry?.value === "string",
      )
      .map(({ name, value }) => ({ name, value }));
    if (entries.length === 0) return;
    const revision = crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
    await context.addInitScript(
      ({ origin, entries, revision }) => {
        if (location.origin !== origin || window !== window.top) return;
        const marker = "wmadapter:imported-storage-revision";
        const applied = localStorage.getItem(marker);
        if (applied === revision) return;
        // Import the saved origin storage once per saved revision: the app may
        // rotate its own values afterwards and must not be overwritten again.
        for (const entry of entries) localStorage.setItem(entry.name, entry.value);
        localStorage.setItem(marker, revision);
      },
      { origin, entries, revision },
    );
  }

  /**
   * Waits until the provider tab stops bouncing between SPA routes and exposes
   * a real interface (composer, password field, or a captcha/block page).
   * Returns the settled state instead of guessing from the initial status code.
   */
  private async settleProviderPage(
    page: {
      url: () => string;
      evaluate: <T>(fn: () => T) => Promise<T>;
    },
    cfg: StoredWebProviderConfig,
  ): Promise<{ settled: boolean; finalStatus?: number; signedIn: boolean; edgeChallenge?: boolean }> {
    const rawBudget = Number(process.env.WMADAPTER_PAGE_SETTLE_MS ?? "");
    const deadline = Date.now() + (Number.isFinite(rawBudget) && rawBudget > 0 ? rawBudget : 25_000);
    let stableSince = Date.now();
    let lastUrl = "";
    let lastSignature = "";
    while (Date.now() < deadline) {
      // In-page functions must not declare inner helper arrows: tsx/esbuild
      // rewrites those through a `__name()` helper that exists only in Node.
      const snap = await page
        .evaluate(() => {
          const body = (document.body?.innerText || "").toLowerCase();
          const countOf = document.querySelectorAll.bind(document);
          return {
            ready:
              countOf("textarea").length > 0 ||
              countOf('input[type="password"]').length > 0 ||
              countOf('[contenteditable="true"]').length > 0 ||
              countOf('[role="textbox"]').length > 0,
            blocked: body.includes("request blocked") || body.includes("could not be satisfied"),
            captcha:
              Boolean(
                document.querySelector(
                  '[class*="cf-turnstile"], iframe[src*="challenges.cloudflare.com"], [class*="captcha"]',
                ),
              ) || body.includes("verify you are human"),
            password: countOf('input[type="password"]').length > 0,
            composer: countOf("textarea").length > 0 || countOf('[contenteditable="true"]').length > 0,
            textbox: countOf('[role="textbox"]').length > 0,
            // AWS WAF / CloudFront interstitial (x-amzn-waf-action: challenge).
            waf:
              Boolean(
                document.querySelector("#captcha-container, #challenge-container, [id*='waf-challenge']"),
              ) ||
              body.includes("verifying your connection") ||
              body.includes("checking your browser"),
          };
        })
        .catch(() => ({
          ready: false,
          blocked: false,
          captcha: false,
          password: false,
          composer: false,
          textbox: false,
          waf: false,
        }));
      const url = page.url();
      const signature = `${url}|${snap.ready}|${snap.blocked}|${snap.captcha}`;
      if (signature !== lastSignature || url !== lastUrl) {
        stableSince = Date.now();
        lastUrl = url;
        lastSignature = signature;
      }
      if (snap.waf) {
        return { settled: true, signedIn: false, edgeChallenge: true };
      }
      if (snap.blocked || snap.captcha) {
        return { settled: true, finalStatus: 403, signedIn: false };
      }
      if (snap.password && !snap.composer) {
        return { settled: true, signedIn: false };
      }
      // Real chat shells (and sign-in pages) settle in well under 2s. A page that
      // only exposes a bare composer is either a lightweight mock or a landing
      // shell whose app bundle failed to load; give it the longer window.
      const interactive = snap.password || snap.textbox || snap.waf;
      const settleWindow = interactive ? 500 : 2_500;
      if (snap.composer && Date.now() - stableSince >= settleWindow) {
        return { settled: true, finalStatus: 200, signedIn: true };
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return { settled: false, signedIn: false };
  }

  /* -------------------------- Humanized interaction ------------------------- */

  private challengeError(
    detail: string,
    type: "login_wall" | "captcha" | "cloudflare" = "login_wall",
  ): Error {
    return Object.assign(new Error(detail), { challengeType: type });
  }

  /**
   * Confirms the tab shows the signed-in chat shell (not the marketing landing
   * page, a Cloudflare interstitial, or a login redirect) before driving it.
   */
  private async assertProviderReady(
    page: PlaywrightLikePage,
    cfg: StoredWebProviderConfig,
    challengeSelectors: string[],
    keepTab: boolean,
  ): Promise<
    | { ok: true }
    | { ok: false; detail: string; challengeType?: "login_wall" | "captcha" | "cloudflare" }
  > {
    const budget = keepTab ? 15_000 : 8_000;
    const deadline = Date.now() + budget;
    let sawLogin = false;
    while (Date.now() < deadline) {
      const state = await page
        .evaluate(() => {
          const body = (document.body?.innerText || "").toLowerCase();
          return {
            blocked:
              body.includes("request blocked") ||
              body.includes("could not be satisfied") ||
              Boolean(
                document.querySelector('[class*="cf-turnstile"], iframe[src*="challenges.cloudflare.com"]'),
              ),
            composer:
              document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]').length > 0,
            password: Boolean(document.querySelector('input[type="password"]')),
          };
        })
        .catch(() => ({ blocked: false, composer: false, password: false }));
      if (state.blocked) return { ok: false, detail: "Provider edge blocked this browser (Cloudflare)." };
      if (state.composer) return { ok: true };
      if (state.password) sawLogin = true;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (sawLogin || (await pageLooksLikeLoginWall(page, cfg.id))) {
      return { ok: false, detail: "Provider login required" };
    }
    try {
      await assertNoVisibleChallenge(page, cfg.id, "promptInput", challengeSelectors);
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : "Challenge detected",
        challengeType: (error as { challengeType?: "captcha" | "cloudflare" })?.challengeType ?? "captcha",
      };
    }
    return { ok: false, detail: "Provider login required" };
  }

  /**
   * Clicks into the composer with a curved pointer path, then types the prompt
   * key by key with human cadence. The composer content is verified afterwards;
   * a mismatch falls back to a single `fill()` so long prompts never break.
   */
  private async typePromptLikeHuman(
    page: PlaywrightLikePage & HumanPointerPage & HumanKeyboardPage,
    humanPage: HumanPointerPage & HumanKeyboardPage,
    anchor: AnchorInfo,
    promptText: string,
    pacing: HumanizePacing,
  ): Promise<{ keystrokes: number; usedFallback: boolean }> {
    const composer = await this.composerLocator(page, anchor.selector);
    if (!composer) throw this.challengeError("Provider login required");
    if (anchor.box) {
      const start = {
        x: Math.round(anchor.box.x + anchor.box.width * 0.15),
        y: Math.round(anchor.box.y + anchor.box.height * 0.5),
      };
      await humanClick(humanPage, anchor.box, pacing);
      // Read what was typed, then re-enter the composer to keep the caret live.
      await humanPause(pacing, 180, 520);
      await humanPage.mouse.move(start.x + 6, start.y + 3, { steps: 4 }).catch(() => {});
    } else {
      await composer.first().click({ timeout: 5_000 });
      await humanPause(pacing, 180, 520);
    }

    const expectedLength = promptText.replace(/\s+/g, "").length;
    const readLength = async () =>
      composer
        .first()
        .evaluate(
          (el: Element) =>
            (typeof (el as HTMLTextAreaElement).value === "string"
              ? (el as HTMLTextAreaElement).value
              : ((el as HTMLElement).innerText ?? el.textContent ?? "")
            ).replace(/\s+/g, "").length,
        )
        .catch(() => -1);

    const before = await readLength();
    try {
      // Long agent prompts are pasted by people too: type the head of the
      // prompt and paste the remainder in one keystroke burst.
      const shouldPasteRemainder = promptText.length > 2_400;
      if (shouldPasteRemainder) {
        const head = promptText.slice(0, 600);
        const tailStart = promptText.lastIndexOf("\n", 600);
        const cut = tailStart > 240 ? tailStart : 600;
        await this.typeTextSegments(page, planTyping(promptText.slice(0, cut), pacing));
        if (!(await this.focusAndInsert(page, composer, promptText.slice(cut)))) {
          throw new Error("composer paste path unavailable");
        }
      } else {
        await this.typeTextSegments(page, planTyping(promptText, pacing));
      }
      const after = await readLength();
      if (after >= 0 && after >= expectedLength - 2)
        return { keystrokes: promptText.length, usedFallback: false };
      if (after >= 0 && before >= 0 && after > before)
        return { keystrokes: promptText.length, usedFallback: false };
      throw new Error(`composer length ${after} < ${expectedLength}`);
    } catch {
      await composer.first().fill(promptText, { timeout: 15_000 });
      await humanPause(pacing, 220, 600);
      return { keystrokes: 0, usedFallback: true };
    }
  }

  /**
   * Types the planned segments as real key events. Consecutive fast characters
   * are batched into one `keyboard.type()` call; think-pauses flush the batch so
   * the DOM sees the same idle gaps a human produces.
   */
  private async typeTextSegments(
    humanPage: HumanKeyboardPage,
    segments: ReturnType<typeof planTyping>,
  ): Promise<void> {
    let batch = "";
    const flush = async () => {
      if (!batch) return;
      await humanPage.keyboard.type(batch, { delay: 0 });
      batch = "";
    };
    for (const segment of segments) {
      if (segment.kind === "pause") {
        await flush();
        if (segment.delayMs > 0) await new Promise((r) => setTimeout(r, segment.delayMs));
        continue;
      }
      if (segment.value === "\n") {
        await flush();
        await humanPage.keyboard.press("Shift+Enter");
        continue;
      }
      batch += segment.value;
      if (segment.delayMs > 0) await new Promise((r) => setTimeout(r, Math.min(segment.delayMs, 45)));
      if (batch.length >= 24) await flush();
    }
    await flush();
  }

  /**
   * Inserts the tail of a long prompt through the clipboard paste path a person
   * would use (Ctrl+V after copying), then drops the scratch clipboard entry.
   */
  private async focusAndInsert(
    page: PlaywrightLikePage,
    composer: {
      first: () => {
        click: (o?: Record<string, unknown>) => Promise<void>;
        press?: (k: string) => Promise<void>;
      };
    },
    tail: string,
  ): Promise<boolean> {
    if (!tail) return true;
    try {
      await page.evaluate(async (text: string) => {
        await navigator.clipboard.writeText(text);
      }, tail);
      await composer.first().click({ timeout: 3_000 });
      const press = composer.first().press;
      if (!press) return false;
      await press.call(composer.first(), "Control+V");
      await new Promise((r) => setTimeout(r, 400));
      await page.evaluate(async () => {
        await navigator.clipboard.writeText("");
      });
      return true;
    } catch {
      return false;
    }
  }

  private async composerLocator(page: PlaywrightLikePage, visibleSelector: string) {
    const loc = page.locator(visibleSelector) as unknown as {
      count: () => Promise<number>;
      first: () => {
        isVisible: (opts?: Record<string, unknown>) => Promise<boolean>;
        isEnabled: (opts?: Record<string, unknown>) => Promise<boolean>;
        click: (opts?: Record<string, unknown>) => Promise<void>;
        fill: (val: string, opts?: Record<string, unknown>) => Promise<void>;
        innerText: (opts?: Record<string, unknown>) => Promise<string>;
        press?: (k: string) => Promise<void>;
        evaluate: <T, A = unknown>(fn: (el: Element, arg: A) => T, arg?: A) => Promise<T>;
        boundingBox?: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
      };
    };
    return loc;
  }

  /**
   * Presses Enter like a person: the exact key sequence, a double-guard against
   * the composer's disabled send button, and a click fallback only after a
   * short grace period. Never fires a programmatic `click()` first.
   */
  private async pressSendLikeHuman(
    page: PlaywrightLikePage & HumanPointerPage & HumanKeyboardPage,
    providerId: StoredWebProviderConfig["id"],
    humanPage: HumanPointerPage & HumanKeyboardPage,
    sendSelectors: string[],
    challengeSelectors: string[],
    _keystrokes: number,
    pacing: HumanizePacing,
    tap: ReturnType<typeof attachResponseInterceptor>,
    promptSelector: string,
    promptText: string,
    onDispatch?: () => void,
  ): Promise<AnchorInfo | null> {
    const visible = await findVisibleAnchors(page, sendSelectors);
    const sendAnchor =
      visible.length > 0
        ? await findVisibleAnchor(page, providerId, "sendButton", visible, challengeSelectors, {
            requireEnabled: false,
            preferLast: true,
            timeoutMs: 3_000,
          }).catch(() => null)
        : null;
    await humanPause(pacing, 120, 380);
    // Count/check capacity at the real dispatch point: Enter (and its click
    // fallback below) is one submission attempt. Throwing here stops both.
    onDispatch?.();
    await humanPage.keyboard.press("Enter");
    await humanPause(pacing, 700, 1_400);
    if (await this.turnStarted(page, sendAnchor)) return sendAnchor;
    // Click only with positive evidence that Enter did not submit: the exact
    // prompt remains in the composer, Send is enabled, and no correlated
    // provider request for this turn has started.
    if (
      sendAnchor?.box &&
      !tap.hasSubmissionRequest() &&
      await this.composerStillHasPrompt(page, promptSelector, promptText) &&
      await this.sendControlEnabled(page, sendAnchor.selector) &&
      !tap.hasSubmissionRequest()
    ) {
      await humanClick(humanPage, sendAnchor.box, pacing, undefined, () => !tap.hasSubmissionRequest());
      await humanPause(pacing, 700, 1_200);
      if (await this.turnStarted(page, sendAnchor)) return sendAnchor;
    }
    // Enter and its optional click fallback are one submission attempt. A
    // second click could duplicate a request accepted without a visible state.
    return sendAnchor;
  }

  private async composerStillHasPrompt(page: PlaywrightLikePage, selector: string, expected: string): Promise<boolean> {
    try {
      const locator = await this.composerLocator(page, selector);
      if ((await locator.count()) !== 1) return false;
      return await locator.first().evaluate((el: Element, prompt: string) => {
        const value = typeof (el as HTMLTextAreaElement).value === "string"
          ? (el as HTMLTextAreaElement).value
          : ((el as HTMLElement).innerText ?? el.textContent ?? "");
        return value.trim() === prompt.trim();
      }, expected);
    } catch {
      return false;
    }
  }

  private async sendControlEnabled(page: PlaywrightLikePage, selector: string): Promise<boolean> {
    try {
      const locator = await this.composerLocator(page, selector);
      return (await locator.count()) > 0 && await locator.first().isEnabled();
    } catch {
      return false;
    }
  }

  /** Heuristic: the send control flips to a stop control, or the DOM starts streaming. */
  private async turnStarted(page: PlaywrightLikePage, sendAnchor: AnchorInfo | null): Promise<boolean> {
    try {
      // Turn "started" when a stop/generating control is visible or the send
      // control flipped to its disabled state; the composer is busy either way.
      const state = await page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll('[role="button"], button'));
        const isBusy = nodes.some((b) => {
          const label = ((b.getAttribute("aria-label") ?? "") + " " + (b.textContent ?? "")).toLowerCase();
          return (
            (label.includes("stop") || label.includes("generating")) &&
            (b as HTMLElement).offsetParent !== null
          );
        });
        return { stop: isBusy };
      });
      if (state.stop) return true;
      if (sendAnchor?.selector) {
        const loc = page.locator(sendAnchor.selector);
        if ((await loc.count().catch(() => 0)) === 0) return true; // button disappeared -> turn running
      }
      return state.stop;
    } catch {
      return false;
    }
  }

  private async lastAnswerText(page: PlaywrightLikePage, selector: string): Promise<string> {
    return page
      .evaluate((sel: string) => {
        const blocks = document.querySelectorAll<HTMLElement>(sel);
        return blocks.length ? (blocks[blocks.length - 1].innerText || "").trim() : "";
      }, selector)
      .catch(() => "");
  }

  /**
   * Waits for DeepSeek to finish the turn.
   *
   * DeepSeek appends a new `.ds-markdown` block per answer, but after a tool
   * result it may rewrite the last block in place. Counting blocks alone then
   * looks like "no answer". The loop therefore accepts a new block OR a changed
   * last block, and only returns once the text is stable AND streaming stopped.
   */
  private async waitForDeepSeekAnswer(
    page: PlaywrightLikePage,
    selector: string,
    previousCount: number,
    previousText: string,
    sendAnchor: AnchorInfo | null,
    pacing: HumanizePacing,
  ): Promise<string> {
    const timeoutMs = Number(process.env.WMADAPTER_PROVIDER_TIMEOUT_MS ?? "") || 180_000;
    const deadline = Date.now() + timeoutMs;
    const startedAt = Date.now();
    let lastText = "";
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      const state = await page
        .evaluate((sel: string) => {
          const blocks = Array.from(document.querySelectorAll<HTMLElement>(sel));
          const last = blocks[blocks.length - 1];
          const buttons = Array.from(document.querySelectorAll('[role="button"], button'));
          const stopShown = buttons.some((b) => {
            const label = ((b.getAttribute("aria-label") ?? "") + " " + (b.textContent ?? "")).toLowerCase();
            return (
              (label.includes("stop") || label.includes("generating")) &&
              (b as HTMLElement).offsetParent !== null
            );
          });
          const bodyText = (document.body?.innerText || "").toLowerCase();
          return {
            count: blocks.length,
            text: last ? (last.innerText || "").trim() : "",
            stopVisible: stopShown,
            loginWall: Boolean(document.querySelector('input[type="password"]')),
            // DeepSeek answers a flagged turn with HTTP 200 +
            // {"code":40303,"msg":"CHALLENGE_REQUIRED"} and this banner.
            humanChallenge:
              bodyText.includes("verify you're human") ||
              bodyText.includes("verify you are human") ||
              Boolean(
                document.querySelector(
                  'iframe[src*="hcaptcha"], iframe[src*="recaptcha"], .h-captcha, #captcha-container, [id*="captcha"]',
                ),
              ),
          };
        }, selector)
        .catch(() => ({
          count: previousCount,
          text: "",
          stopVisible: false,
          loginWall: false,
          humanChallenge: false,
        }));

      if (state.loginWall) throw this.challengeError("Provider login required");
      if (state.humanChallenge) {
        throw this.challengeError(
          "DeepSeek requires human verification (hCaptcha) before it will answer. Open the provider page and complete the challenge.",
          "captcha",
        );
      }
      const isNew = state.count > previousCount || (Boolean(state.text) && state.text !== previousText);
      if (isNew && state.text) {
        if (state.text !== lastText) {
          lastText = state.text;
          stableSince = Date.now();
        }
        const stableMs = Date.now() - stableSince;
        const graceElapsed = Date.now() - startedAt > 6_000;
        if (!state.stopVisible && (stableMs >= 900 || (graceElapsed && stableMs >= 450))) {
          return lastText;
        }
      }
      await new Promise((r) => setTimeout(r, pacing.speed === 0 ? 20 : 500));
    }
    if (lastText) return lastText;
    const err = await this.turnDiagnostics(page);
    if (err) throw this.challengeError(err);
    throw new Error("DeepSeek did not render a new chat response.");
  }

  /** Reads the page for a challenge/login banner after a failed turn. */
  private async turnDiagnostics(page: PlaywrightLikePage): Promise<string | null> {
    try {
      const probe = await page.evaluate(() => {
        const body = (document.body?.innerText || "").toLowerCase();
        const password = Boolean(document.querySelector('input[type="password"]'));
        const blocked = Boolean(document.querySelector("#captcha-container, #challenge-container"));
        if (password) return "Provider login required";
        if (body.includes("request blocked") || body.includes("could not be satisfied") || blocked) {
          return "Provider edge blocked this browser (Cloudflare).";
        }
        if (body.includes("verify you're human") || body.includes("verify you are human")) {
          return "DeepSeek requires human verification (hCaptcha) before it will answer.";
        }
        if (document.querySelector('[class*="cf-turnstile"]')) {
          return "Cloudflare Turnstile challenge detected in Playwright DOM";
        }
        return null;
      });
      return probe;
    } catch {
      return null;
    }
  }

  async checkHealth(cfg: StoredWebProviderConfig): Promise<BrowserHealthResult> {
    return this.queueProfileOperation(cfg.profileDir, () => this.checkHealthOnProfile(cfg));
  }

  private async checkHealthOnProfile(cfg: StoredWebProviderConfig): Promise<BrowserHealthResult> {
    const start = Date.now();
    const pw = await this.loadPlaywright();
    if (!pw) {
      return this.fallback.checkHealth(cfg);
    }

    await this.prepareProfileMaintenance(cfg.profileDir);
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await this.openContext(pw, cfg)) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        addInitScript: Parameters<PlaywrightDriver["restoreSession"]>[1]["addInitScript"];
        close: () => Promise<void>;
      };
      try {
        await this.restoreSession(cfg, context);
        const page = (context.pages()[0] ?? (await context.newPage())) as {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<{ status(): number } | null>;
          waitForLoadState: (state: string, opts: { timeout: number }) => Promise<void>;
          evaluate: <T>(fn: () => T) => Promise<T>;
          url: () => string;
        };
        // DeepSeek's edge answers the bare navigation with a 202 loading shell and
        // only decides where to send the tab once React runs. Waiting only for
        // "commit" misreads that shell as a success, so settle on the real page.
        const response = await page
          .goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 30_000 })
          .catch(() => null);
        const status = response?.status();
        const settle = await this.settleProviderPage(page, cfg);
        const edgeBlocked = Boolean(
          await page
            .evaluate(() => {
              const bodyText = (document.body?.innerText || "").toLowerCase();
              return (
                bodyText.includes("request blocked") ||
                bodyText.includes("could not be satisfied") ||
                Boolean(
                  document.querySelector("#captcha-container, #challenge-container, [id*='waf-challenge']"),
                )
              );
            })
            .catch(() => false),
        );
        if (edgeBlocked || settle.edgeChallenge) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: "cloudflare",
            detail: settle.edgeChallenge
              ? "Provider edge presented a bot challenge (AWS WAF / CloudFront) for this browser and network."
              : "Provider edge blocked this browser (HTTP 403 / CloudFront).",
            latencyMs: Date.now() - start,
          };
        }
        const effectiveStatus = settle.settled && settle.finalStatus ? settle.finalStatus : status;
        if (settle.finalStatus === 403) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: "cloudflare",
            detail: "Provider edge blocked this browser (HTTP 403 / Cloudflare).",
            latencyMs: Date.now() - start,
          };
        }
        if (effectiveStatus && effectiveStatus >= 400) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: null,
            detail: `Provider page returned HTTP ${effectiveStatus}.`,
            latencyMs: Date.now() - start,
          };
        }
        if (!settle.settled) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: null,
            detail: "The provider page timed out in Chrome.",
            latencyMs: Date.now() - start,
          };
        }
        const probe = await page.evaluate(() => {
          const bodyText = (document.body?.innerText || "").toLowerCase();
          const passwordVisible = Array.from(document.querySelectorAll('input[type="password"]')).some(
            (el) => (el as HTMLElement).offsetParent !== null,
          );
          return {
            hasTurnstile:
              Boolean(
                document.querySelector('[class*="cf-turnstile"], iframe[src*="challenges.cloudflare.com"]'),
              ) || bodyText.includes("verify you are human"),
            hasCaptcha:
              Boolean(document.querySelector('[class*="captcha"], iframe[src*="captcha"]')) ||
              bodyText.includes("captcha"),
            password: passwordVisible,
            isBlocked:
              bodyText.includes("request blocked") ||
              bodyText.includes("error: the request could not be satisfied") ||
              bodyText.includes("too much traffic"),
          };
        });
        if (probe.hasTurnstile || probe.isBlocked) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: "cloudflare",
            detail: probe.isBlocked
              ? "Provider edge blocked this browser (Cloudflare)."
              : "Cloudflare Turnstile challenge detected in Playwright DOM",
            latencyMs: Date.now() - start,
          };
        }
        if (probe.hasCaptcha || (reportsLoginWallForPassword(cfg.id) && probe.password && !settle.signedIn)) {
          return {
            ok: false,
            driverMode: "playwright",
            challengeType: probe.hasCaptcha ? "captcha" : "login_wall",
            detail: probe.hasCaptcha
              ? "CAPTCHA verification detected in Playwright DOM"
              : "Provider login required",
            latencyMs: Date.now() - start,
          };
        }
        return {
          ok: true,
          driverMode: "playwright",
          challengeType: null,
          detail: "Playwright Chromium persistent session healthy",
          latencyMs: Date.now() - start,
        };
      } finally {
        await context.close();
      }
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      return {
        ok: false,
        driverMode: "playwright",
        challengeType: null,
        detail: timedOut
          ? "The provider page timed out in Chrome."
          : "Could not open the provider page in Chrome.",
        latencyMs: Date.now() - start,
      };
    }
  }

  async discoverModels(cfg: StoredWebProviderConfig): Promise<DiscoveredModelCandidate[]> {
    return this.queueProfileOperation(cfg.profileDir, () => this.discoverModelsOnProfile(cfg));
  }

  /**
   * A warm session discovery may inspect in place: it must match the current
   * config fingerprint, its page must be open and ready, and it must not own
   * conversation tabs (those stay protected by profile maintenance). Callers
   * already hold the per-profile queue slot, so no chat turn runs meanwhile.
   */
  private eligibleWarmSession(cfg: StoredWebProviderConfig) {
    const session = this.sessions.get(cfg.profileDir);
    if (!session || session.conversationPages.size > 0 || !session.ready) return undefined;
    const fingerprint = JSON.stringify([cfg.encryptedStorageState, cfg.loginUrl, cfg.proxy]);
    if (session.fingerprint !== fingerprint) return undefined;
    if ((session.page as { isClosed?: () => boolean }).isClosed?.()) return undefined;
    return session;
  }

  private async collectDomModelIds(
    page: { evaluate: <T>(fn: (providerId: string) => T, arg: string) => Promise<T> },
    providerId: string,
  ): Promise<string[]> {
    return page.evaluate((pid: string) => {
      const collected = new Set<string>();
      const selectors =
        pid === "deepseek_web"
          ? ["[data-model-id]", '[class*="model"]', "button"]
          : pid === "qwen_web"
            ? ["[data-model]", '[class*="model-selector"] *', "button"]
            : pid === "z_ai_web"
              ? ["[data-model-id]", '[class*="model-select"] *', "button"]
              : [
                  "ms-model-selector button",
                  '[data-test-id*="model"]',
                  "mat-option",
                  "[data-model-id]",
                  '[aria-label*="Gemini"]',
                ];
      for (const sel of selectors) {
        for (const el of Array.from(document.querySelectorAll(sel))) {
          const attr = el.getAttribute("data-model-id") || el.getAttribute("data-model") || "";
          const txt = (el.textContent || "").trim();
          const candidate = attr || txt;
          if (candidate && candidate.length < 48 && /deepseek|qwen|gemini|glm/i.test(candidate)) {
            collected.add(candidate.toLowerCase().replace(/\s+/g, "-"));
          }
        }
      }
      return Array.from(collected);
    }, providerId);
  }

  private mergeDiscoveredModels(
    cfg: StoredWebProviderConfig,
    baseFallback: DiscoveredModelCandidate[],
    domModels: string[],
  ): DiscoveredModelCandidate[] {
    const merged = new Map<string, DiscoveredModelCandidate>();
    for (const m of baseFallback) merged.set(m.id, { ...m, source: m.source ?? "default" });
    for (const rawId of domModels) {
      const existing = merged.get(rawId);
      if (existing) {
        merged.set(rawId, { ...existing, source: "live" });
      } else {
        const lower = rawId.toLowerCase();
        const caps: ModelCapability[] = [];
        if (lower.includes("image")) caps.push("image_gen");
        else {
          if (
            lower.includes("reason") ||
            lower.includes("r1") ||
            lower.includes("pro") ||
            lower.includes("hydrogen")
          ) {
            caps.push("reasoning");
          }
          if (
            lower.includes("vl") ||
            lower.includes("omni") ||
            lower.includes("vision") ||
            cfg.id === "ai_studio_web"
          ) {
            caps.push("vision");
          }
          if (lower.includes("flash") || lower.includes("lite")) caps.push("fast");
          caps.push("coding", "research");
        }
        merged.set(rawId, { id: rawId, displayName: `${rawId} (${cfg.name})`, capabilities: caps, source: "live" });
      }
    }
    return Array.from(merged.values());
  }

  private async defaultCatalog(cfg: StoredWebProviderConfig): Promise<DiscoveredModelCandidate[]> {
    const models = await this.fallback.discoverModels(cfg);
    return models.map((model) => ({ ...model, source: model.source ?? "default" as const }));
  }

  private async discoverModelsOnProfile(cfg: StoredWebProviderConfig): Promise<DiscoveredModelCandidate[]> {
    const pw = await this.loadPlaywright();
    if (!pw) {
      return this.defaultCatalog(cfg);
    }

    // Eligible warm session: inspect its active page in place. Discovery
    // already owns the per-profile queue slot, so no chat turn is running;
    // reading the DOM neither closes the context nor navigates the page.
    const warm = this.eligibleWarmSession(cfg);
    if (warm) {
      if (await pageLooksLikeLoginWall(warm.page, cfg.id)) {
        throw this.challengeError(`Provider login required for model discovery: ${cfg.name}`, "login_wall");
      }
      let observed: string[];
      try {
        observed = await this.collectDomModelIds(warm.page, cfg.id);
      } catch (error) {
        throw new Error(
          `Model discovery page evaluation failed for ${cfg.name}: ${error instanceof Error ? error.message : "page evaluation error"}`,
        );
      }
      this.touchSession(cfg.profileDir, warm);
      if (observed.length > 0) {
        return this.mergeDiscoveredModels(cfg, await this.fallback.discoverModels(cfg), observed);
      }
      return this.defaultCatalog(cfg);
    }

    await this.prepareProfileMaintenance(cfg.profileDir);
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await this.openContext(pw, cfg)) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        addInitScript: Parameters<PlaywrightDriver["restoreSession"]>[1]["addInitScript"];
        close: () => Promise<void>;
      };
      try {
        await this.restoreSession(cfg, context);
        const page = (context.pages()[0] ?? (await context.newPage())) as {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
          evaluate: <T>(fn: (providerId: string) => T, arg: string) => Promise<T>;
        };
        await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        if (await pageLooksLikeLoginWall(page as unknown as PlaywrightLikePage, cfg.id)) {
          throw this.challengeError(`Provider login required for model discovery: ${cfg.name}`, "login_wall");
        }
        const domModels = await this.collectDomModelIds(page, cfg.id);

        if (domModels.length > 0) {
          return this.mergeDiscoveredModels(cfg, await this.fallback.discoverModels(cfg), domModels);
        }
      } finally {
        await context.close();
      }
    } catch (error) {
      if ((error as { challengeType?: string } | null)?.challengeType) throw error;
      throw new Error(
        `Model discovery failed for ${cfg.name}: ${error instanceof Error ? error.message : "browser error"}`,
      );
    }
    return this.defaultCatalog(cfg);
  }

  async extractInteractiveSnapshot(cfg: StoredWebProviderConfig): Promise<CompactDomSnapshot> {
    return this.queueProfileOperation(cfg.profileDir, () => this.extractInteractiveSnapshotOnProfile(cfg));
  }

  private async extractInteractiveSnapshotOnProfile(cfg: StoredWebProviderConfig): Promise<CompactDomSnapshot> {
    const pw = await this.loadPlaywright();
    if (!pw) return this.fallback.extractInteractiveSnapshot(cfg);

    await this.prepareProfileMaintenance(cfg.profileDir);
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await this.openContext(pw, cfg)) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        addInitScript: Parameters<PlaywrightDriver["restoreSession"]>[1]["addInitScript"];
        close: () => Promise<void>;
      };
      try {
        await this.restoreSession(cfg, context);
        const page = (context.pages()[0] ?? (await context.newPage())) as unknown as PlaywrightLikePage & {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
        };
        await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        // AI Studio and Z.ai mount controls after the initial document event.
        return await waitForInteractiveSnapshot(page, cfg.id, {
          responseSelectors: cfg.selectorProfile.selectors.responseContainer,
        });
      } finally {
        await context.close();
      }
    } catch (error) {
      if ((error as { challengeType?: string; selectorCaptureOutcome?: string } | null)?.challengeType ||
          (error as { selectorCaptureOutcome?: string } | null)?.selectorCaptureOutcome) throw error;
      return this.fallback.extractInteractiveSnapshot(cfg);
    }
  }

  async verifySelectors(
    cfg: StoredWebProviderConfig,
    selectors: Record<SelectorSlotKey, string[]>,
    snapshotHint?: CompactDomSnapshot,
  ): Promise<SelectorVerificationSummary[]> {
    return this.queueProfileOperation(cfg.profileDir, () => this.verifySelectorsOnProfile(cfg, selectors, snapshotHint));
  }

  private async verifySelectorsOnProfile(
    cfg: StoredWebProviderConfig,
    selectors: Record<SelectorSlotKey, string[]>,
    snapshotHint?: CompactDomSnapshot,
  ): Promise<SelectorVerificationSummary[]> {
    if (!cfg.enabled) {
      throw Object.assign(new Error("Selector verification skipped because the provider is disabled"), {
        selectorVerificationOutcome: "disabled",
      });
    }
    const pw = await this.loadPlaywright();
    if (!pw) {
      return this.fallback.verifySelectors(cfg, selectors, snapshotHint);
    }

    await this.prepareProfileMaintenance(cfg.profileDir);
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await this.openContext(pw, cfg)) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        addCookies?: (cookies: unknown[]) => Promise<void>;
        addInitScript: Parameters<PlaywrightDriver["restoreSession"]>[1]["addInitScript"];
        close: () => Promise<void>;
      };
      try {
        await this.restoreSession(cfg, context);
        const page = (context.pages()[0] ?? (await context.newPage())) as unknown as PlaywrightLikePage & {
          goto: (url: string, opts?: Record<string, unknown>) => Promise<void>;
        };
        try {
          await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        } catch {
          throw Object.assign(new Error("Provider page navigation failed during selector verification"), {
            selectorVerificationOutcome: "navigation_failure",
          });
        }
        const snapshot = await waitForInteractiveSnapshot(page, cfg.id, {
          responseSelectors: selectors.responseContainer,
        });
        const slots: SelectorSlotKey[] = [
          "promptInput",
          "sendButton",
          "modelPickerTrigger",
          "modelOptionList",
        ];
        const findVisibleMatch = async (loc: ReturnType<PlaywrightLikePage["locator"]>, count: number) => {
          if (count <= 0) return null;
          for (let index = 0; index < count; index++) {
            const item = loc.nth?.(index) ?? (index === 0 ? loc.first() : null);
            if (!item) break;
            let visible = false;
            try { visible = await item.isVisible(); }
            catch (error) {
              if (locatorOperationErrors.length < 24) locatorOperationErrors.push({ operation: "control.isVisible", errorType: errorType(error) });
              continue;
            }
            if (visible) {
              let enabled = false;
              try { enabled = await item.isEnabled(); }
              catch (error) {
                if (locatorOperationErrors.length < 24) locatorOperationErrors.push({ operation: "control.isEnabled", errorType: errorType(error) });
              }
              return { visible: true, enabled };
            }
          }
          return null;
        };
        const results: SelectorVerificationSummary[] = [];
        let verifiedTriggerLocator: ReturnType<PlaywrightLikePage["locator"]> | null = null;
        const locatorOperationErrors: NonNullable<NonNullable<SelectorVerificationSummary["menuEvidence"]>["diagnostic"]>["locatorOperationErrors"] = [];
        for (const slot of slots) {
          let pickerClicked = false;
          let pickerOpenConfirmed = false;
          let pickerWasOpen = false;
          let pickerTriggerLocator: ReturnType<PlaywrightLikePage["locator"]> | null = null;
          let menuEvidence: SelectorVerificationSummary["menuEvidence"];
          let beforeStructure: ModelMenuStructuralSnapshot | null = null;
          let afterStructure: ModelMenuStructuralSnapshot | null = null;
          let afterEscapeStructure: ModelMenuStructuralSnapshot | null = null;
          let locatorEvaluateErrorType: string | null = null;
          let clickErrorType: string | null = null;
          let escapeErrorType: string | null = null;
          let panelRelationship: NonNullable<NonNullable<SelectorVerificationSummary["menuEvidence"]>["diagnostic"]>["panelRelationship"] = "none";
          let ambiguous = false;
          let selectedPanelTokens: string[] = [];
          const relatedOptionCounts = new Map<string, { count: number; enabled: boolean }>();
          const optionSelectors = [...(selectors.modelOptionList ?? [])];
          if (cfg.id === "ai_studio_web" && optionSelectors.includes('[data-testid="model-option-item"]')) {
            optionSelectors.push('mat-dialog-container ms-model-carousel.in-model-selector ms-model-carousel-row');
          }
          if (cfg.id === "z_ai_web" && optionSelectors.includes('[role="listbox"] [role="option"]')) {
            optionSelectors.push('[role="option"], [role="menuitem"], [data-value]');
          }
          if (slot === "modelOptionList") {
            const trigger = results.find((result) => result.slot === "modelPickerTrigger" && result.passed);
            if (trigger) {
              // Reuse the locator that was already verified. Re-resolving its
              // selector can escape the provider's Playwright/shadow-root scope.
              const triggerLocator = verifiedTriggerLocator;
              if (!triggerLocator) {
                clickErrorType = "LocatorUnavailable";
                menuEvidence = classifyModelMenuEvidence({
                  clickSucceeded: false,
                  openConfirmed: false,
                  visibleRelevantOptionCount: 0,
                  selectorMatchedCount: 0,
                });
              } else {
                pickerTriggerLocator = triggerLocator;
                try {
                  const triggerNode = triggerLocator.first();
                  if (!triggerNode.evaluate) throw Object.assign(new Error(), { name: "EvaluateUnavailable" });
                beforeStructure = await triggerNode.evaluate(MODEL_MENU_STRUCTURE_EVALUATOR, null);
                } catch (error) {
                  locatorEvaluateErrorType = errorType(error);
                }
                try {
                   if (cfg.id === "z_ai_web" && await triggerLocator.first().evaluate?.((el) => {
                     const rect = el.getBoundingClientRect();
                     const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                     return hit?.parentElement === document.body && hit.classList.contains("fixed") &&
                       hit.classList.contains("inset-0") && hit.classList.contains("backdrop-blur-[2px]");
                   }).then((result) => result === true).catch(() => false)) {
                     const close = page.locator('button[aria-label="Close" i]:visible, button:text-is("Close"):visible');
                     const next = page.locator('button[aria-label="Next" i]:visible, button:text-is("Next"):visible');
                     if (await close.count() === 1 && await next.count() === 1) await close.first().click({ timeout: 2_000 });
                   }
                   await triggerLocator.first().click({ timeout: 5_000 });
                  pickerClicked = true;
                } catch (error) {
                  clickErrorType = errorType(error);
                  menuEvidence = classifyModelMenuEvidence({
                    clickSucceeded: false,
                    openConfirmed: false,
                    visibleRelevantOptionCount: 0,
                    selectorMatchedCount: 0,
                  });
                }
              }
            }
          }
          if (slot === "modelOptionList" && pickerClicked && pickerTriggerLocator) {
            let visibleRelevantOptionCount = 0;
            let selectorMatchedCount = 0;
            let matchedEnabled = false;
            const beforePanelStates = new Map((beforeStructure?.panels ?? []).map((panel) => [panel.token, panel.visible]));
            for (let attempt = 0; attempt < 20; attempt++) {
              try {
                const triggerNode = pickerTriggerLocator.first();
                if (!triggerNode.evaluate) throw Object.assign(new Error(), { name: "EvaluateUnavailable" });
                afterStructure = await triggerNode.evaluate(MODEL_MENU_STRUCTURE_EVALUATOR, null);
              } catch (error) {
                locatorEvaluateErrorType ??= errorType(error);
                break;
              }
               const studioPanels = cfg.id === "ai_studio_web" ? afterStructure.panels.filter((panel) =>
                 panel.studioCarousel && panel.visible && panel.visibleOptionCount > 0 && beforePanelStates.get(panel.token) !== true) : [];
               const directPanels = afterStructure.panels.filter((panel) => panel.visible && panel.directlyControlled);
               const relatedPanels = directPanels.length > 0 ? directPanels : afterStructure.panels.filter((panel) => panel.visible &&
                (panel.ariaLinked || panel.componentOwned));
              const transitionedPanels = afterStructure.panels.filter((panel) => panel.visible && panel.visibleOptionCount > 0 &&
                beforePanelStates.get(panel.token) === false && !panel.ariaLinked && !panel.componentOwned);
              const freshPanels = afterStructure.panels.filter((panel) => panel.visible && panel.visibleOptionCount > 0 &&
                !beforePanelStates.has(panel.token) && !panel.ariaLinked && !panel.componentOwned);
              // An incomplete baseline cannot prove that a portal is new.
              const canComparePortals = beforeStructure && !beforeStructure.truncated && !afterStructure.truncated;
               const candidates = studioPanels.length > 0 ? studioPanels : relatedPanels.length > 0 ? relatedPanels
                : canComparePortals ? [...transitionedPanels, ...freshPanels] : [];
              const uniqueCandidates = [...new Map(candidates.map((panel) => [panel.token, panel])).values()];
               if (uniqueCandidates.length > 1 && (studioPanels.length > 0 || relatedPanels.length === 0)) {
                ambiguous = true;
                panelRelationship = "ambiguous";
                selectedPanelTokens = uniqueCandidates.map((panel) => panel.token);
                visibleRelevantOptionCount = uniqueCandidates.reduce((sum, panel) => sum + panel.visibleOptionCount, 0);
                pickerOpenConfirmed = true;
                pickerWasOpen = true;
                break;
              }
              const selectedPanels = uniqueCandidates;
              selectedPanelTokens = selectedPanels.map((panel) => panel.token);
              const optionTokens = [...new Set(selectedPanels.flatMap((panel) => panel.optionTokens))];
              visibleRelevantOptionCount = selectedPanels.reduce((sum, panel) => sum + panel.visibleOptionCount, 0);
              pickerOpenConfirmed = afterStructure.trigger.expanded === "true" ||
                selectedPanels.some((panel) => panel.visible);
              pickerWasOpen ||= pickerOpenConfirmed;
              panelRelationship = selectedPanels.length === 0 ? "none"
                : selectedPanels.some((panel) => panel.ariaLinked) ? "aria-linked"
                  : selectedPanels.some((panel) => panel.componentOwned) ? "component-owned" : "unique-fresh-portal";
              if (pickerOpenConfirmed && optionTokens.length > 0) {
                for (const selector of optionSelectors) {
                  try {
                    const locator = page.locator(selector);
                    const count = Math.min(await locator.count(), 200);
                    let visibleCount = 0;
                    for (let index = 0; index < count; index++) {
                      const option = locator.nth?.(index) ?? (index === 0 ? locator.first() : null);
                      if (!option) break;
                      let optionVisible = false;
                      try { optionVisible = await option.isVisible(); }
                      catch (error) { locatorOperationErrors.push({ operation: "option.isVisible", errorType: errorType(error) }); continue; }
                      if (!optionVisible) continue;
                      let related = false;
                      try {
                        if (!option.evaluate) throw Object.assign(new Error(), { name: "EvaluateUnavailable" });
                        related = await option.evaluate((element, tokens) => {
                          const registry = (window as Window & { __wmModelMenuScan?: { refs: WeakMap<Element, string>; next: number } }).__wmModelMenuScan;
                          return tokens.includes(registry?.refs.get(element) ?? "");
                        }, optionTokens);
                      } catch (error) {
                        locatorOperationErrors.push({ operation: "option.evaluate", errorType: errorType(error) });
                        continue;
                      }
                      if (!related) continue;
                      visibleCount++;
                      if (visibleCount === 1) {
                        try { matchedEnabled = await option.isEnabled(); }
                        catch (error) { locatorOperationErrors.push({ operation: "option.isEnabled", errorType: errorType(error) }); }
                      }
                    }
                    if (visibleCount > 0) {
                      selectorMatchedCount = visibleCount;
                    }
                    relatedOptionCounts.set(selector, { count: visibleCount, enabled: matchedEnabled });
                    if (visibleCount > 0) break;
                  } catch (error) {
                    locatorOperationErrors.push({ operation: "selector.count", errorType: errorType(error) });
                  }
                }
                break;
              }
              await new Promise((resolve) => setTimeout(resolve, 250));
            }
            if (ambiguous) {
              menuEvidence = { clickSucceeded: true, outcome: "ambiguous", openConfirmed: pickerOpenConfirmed,
                visibleRelevantOptionCount: 0, selectorMatchedCount: 0, escapePressed: false };
            } else if (locatorEvaluateErrorType && !afterStructure) {
              menuEvidence = { clickSucceeded: true, outcome: "evaluate_failed", openConfirmed: false,
                visibleRelevantOptionCount: 0, selectorMatchedCount: 0, escapePressed: false };
            } else {
              menuEvidence = classifyModelMenuEvidence({ clickSucceeded: true, openConfirmed: pickerOpenConfirmed,
                visibleRelevantOptionCount, selectorMatchedCount });
            }
          }
          let verified: SelectorVerificationSummary | null = null;
          let observed: SelectorVerificationSummary | null = null;
          try {
            if (slot === "modelOptionList" && menuEvidence?.outcome === "click_failed") {
              observed = { slot, selector: selectors[slot]?.[0] ?? "(none)", matchedCount: 0, visible: false, enabled: false, passed: false };
            } else {
             for (const sel of slot === "modelOptionList" ? optionSelectors : selectors[slot] ?? []) {
              try {
                const loc = page.locator(sel);
                const uniqueControl = slot !== "modelOptionList";
                const scopedOption = slot === "modelOptionList" ? relatedOptionCounts.get(sel) : undefined;
                let count = 0;
                if (slot === "modelOptionList") count = scopedOption?.count ?? 0;
                else {
                  try { count = await loc.count(); }
                  catch (error) {
                    if (slot === "modelPickerTrigger" && locatorOperationErrors.length < 24) {
                      locatorOperationErrors.push({ operation: "selector.count", errorType: errorType(error) });
                    }
                    continue;
                  }
                }
                const matchState = (uniqueControl ? count === 1 : count > 0)
                  ? slot === "modelOptionList"
                    ? { visible: true, enabled: scopedOption?.enabled ?? false }
                    : await findVisibleMatch(loc, 1)
                  : null;
                const visible = matchState !== null;
                const enabled = matchState?.enabled ?? false;
                if (!observed || count > observed.matchedCount) {
                  observed = { slot, selector: sel, matchedCount: count, visible, enabled, passed: false };
                }
                const menuCanPass = slot !== "modelOptionList" ||
                  (menuEvidence?.outcome === "options_matched" && count > 0);
                if ((uniqueControl ? count === 1 : count > 0) && visible && menuCanPass) {
                  // `passed` means the selector identifies the intended visible control.
                  // Enabled state is reported separately because an idle send button may
                  // be disabled until the user enters a prompt.
                  verified = { slot, selector: sel, matchedCount: count, visible, enabled, passed: true };
                  if (slot === "modelPickerTrigger") verifiedTriggerLocator = loc;
                  break;
                }
              } catch {
                // check next fallback selector
              }
            }
            }
          } finally {
            if (pickerClicked && pickerTriggerLocator) {
              if (pickerWasOpen) {
                try {
                  await pickerTriggerLocator.first().press?.("Escape");
                  if (menuEvidence) menuEvidence.escapePressed = true;
                } catch (error) {
                  escapeErrorType = errorType(error);
                  if (menuEvidence) menuEvidence.escapePressed = false;
                }
                try {
                  const triggerNode = pickerTriggerLocator.first();
                  if (triggerNode.evaluate) afterEscapeStructure = await triggerNode.evaluate(MODEL_MENU_STRUCTURE_EVALUATOR, null);
                } catch (error) {
                  locatorEvaluateErrorType ??= errorType(error);
                }
              }
            }
          }
          if (slot === "modelOptionList" && menuEvidence && !menuEvidence.diagnostic) {
            menuEvidence.diagnostic = {
              click: pickerClicked ? "ok" : "failed",
              clickErrorType,
              locatorEvaluateErrorType,
              pageEvaluateErrorType: null,
              locatorOperationErrors: locatorOperationErrors.slice(0, 24),
              panelRelationship,
              truncated: locatorOperationErrors.length > 24,
              before: [], after: [], afterEscape: [], escapeErrorType,
              escapeClosed: null,
              relatedVisiblePanelCount: 0,
              relatedVisibleOptionCount: 0,
              relatedMatOptionCount: 0,
              relatedVisibleMatOptionCount: 0,
            };
          }
          results.push(
            verified ?? observed ?? {
              slot,
              selector: selectors[slot]?.[0] ?? "(none)",
              matchedCount: 0,
              visible: false,
              enabled: false,
              passed: false,
            },
          );
          if (slot === "modelOptionList" && !menuEvidence) {
            results.pop();
            const missingOptionSelector = selectors[slot]?.[0] ?? "(none)";
            results.push({ slot, selector: missingOptionSelector, matchedCount: 0, visible: false, enabled: false, passed: false });
            menuEvidence = {
              clickSucceeded: pickerClicked,
              outcome: "open_unconfirmed",
              openConfirmed: false,
              visibleRelevantOptionCount: 0,
              selectorMatchedCount: 0,
              escapePressed: false,
            };
          }
          if (slot === "modelOptionList" && menuEvidence) {
            const evidenceIndex = results.length - 1;
            const structuralEntries = (structure: ModelMenuStructuralSnapshot | null) => {
              if (!structure) return [];
              const records = [structure.trigger, ...structure.parents, ...structure.panels];
              return [...new Map(records.map((record) => [record.token, record])).values()].slice(0, 48);
            };
            const mapStructure = (structure: ModelMenuStructuralSnapshot | null) => {
              const records = structuralEntries(structure);
              return records.map((record) => ({
                tag: record.tag,
                role: record.role,
                visible: record.visible,
                expanded: record.expanded,
                controlsPresent: record.controlsPresent,
                controlsResolves: record.controlsResolves,
                labelledByPresent: record.labelledByPresent,
                labelledByMatchesTrigger: record.labelledByMatchesTrigger,
                relationship: record.relationship,
                ...(record.relationship === "panel" ? {
                  fresh: !(beforeStructure?.panels.some((before) => before.token === record.token) ?? false),
                  becameVisible: record.visible && !(beforeStructure?.panels.some((before) => before.token === record.token && before.visible) ?? false),
                  visibleOptionCount: record.visibleOptionCount,
                  matOptionCount: record.matOptionCount,
                  visibleMatOptionCount: record.visibleMatOptionCount,
                } : {}),
              }));
            };
            const panelRecords = (afterStructure?.panels ?? []).filter((panel) => selectedPanelTokens.includes(panel.token));
            const diagnostic = {
              click: pickerClicked ? "ok" as const : "failed" as const,
              clickErrorType,
              locatorEvaluateErrorType,
              pageEvaluateErrorType: null,
              locatorOperationErrors: locatorOperationErrors.slice(0, 24),
              panelRelationship,
              truncated: Boolean(beforeStructure?.truncated || afterStructure?.truncated || afterEscapeStructure?.truncated ||
                locatorOperationErrors.length > 24 || structuralEntries(beforeStructure).length >= 48 ||
                structuralEntries(afterStructure).length >= 48 || structuralEntries(afterEscapeStructure).length >= 48),
              before: mapStructure(beforeStructure),
              after: mapStructure(afterStructure),
              afterEscape: mapStructure(afterEscapeStructure),
              escapeErrorType,
              escapeClosed: menuEvidence.escapePressed && pickerWasOpen && afterEscapeStructure && !afterEscapeStructure.truncated
                ? (afterEscapeStructure.trigger.expanded !== "true" && (panelRecords.length > 0
                  ? panelRecords.every((panel) => !afterEscapeStructure?.panels.some((afterPanel) => afterPanel.token === panel.token && afterPanel.visible))
                  : afterEscapeStructure.trigger.expanded === "false"))
                : null,
              relatedVisiblePanelCount: panelRecords.filter((panel) => panel.visible).length,
              relatedVisibleOptionCount: menuEvidence.visibleRelevantOptionCount,
              relatedMatOptionCount: panelRecords.reduce((sum, panel) => sum + panel.matOptionCount, 0),
              relatedVisibleMatOptionCount: panelRecords.reduce((sum, panel) => sum + panel.visibleMatOptionCount, 0),
            };
            menuEvidence.diagnostic = diagnostic;
            results[evidenceIndex].menuEvidence = menuEvidence;
          }
        }
        // Output evidence is separate from controls and never submits a prompt.
        const responseVerification = verifySelectorsAgainstSnapshot(snapshot, selectors)
          .find((result) => result.slot === "responseContainer");
        if (responseVerification) results.push(responseVerification);
        return results;
      } finally {
        await context.close();
      }
    } catch (error) {
      if ((error as { selectorVerificationOutcome?: string; selectorCaptureOutcome?: string } | null)?.selectorVerificationOutcome ||
          (error as { selectorCaptureOutcome?: string } | null)?.selectorCaptureOutcome) throw error;
      throw Object.assign(new Error("Selector verification could not complete in the live provider page"), {
        selectorVerificationOutcome: "navigation_failure",
      });
    }
  }

  private readonly chatTurns = new Map<string, Promise<unknown>>();

  async infer(
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    structuredOutput: StructuredOutputSpec | null,
    requireLive = false,
    keepTab = false,
    options: InferOptions = {},
  ): Promise<ProviderResult> {
    // One infer call is one submission, even if it later uses the fallback.
    let dispatched = false;
    const turnOptions: InferOptions = {
      ...options,
      onDispatch: () => {
        if (dispatched) return;
        options.onDispatch?.();
        dispatched = true;
      },
    };
    this.lastDomDrift = null;
    this.failedChallenge = null;
    return this.queueProfileOperation(cfg.profileDir, async () => {
      try {
        return await this.runChatTurn(cfg, model, messages, structuredOutput, requireLive, keepTab, turnOptions);
      } finally {
        const id = turnOptions.conversationId;
        const pages = this.sessions.get(cfg.profileDir)?.conversationPages;
        const page = id ? pages?.get(id) : undefined;
        if (id && pages && page && !this.closingTabs.has(page)) this.scheduleTabExpiry(pages, id, page);
      }
    });
  }

  private async prepareProfileMaintenance(profileDir: string): Promise<void> {
    if (this.sessions.get(profileDir)?.conversationPages.size) {
      throw new HttpError(409, "This profile has active conversations. Close their tabs or wait for idle cleanup.");
    }
    await this.closeSession(profileDir);
  }

  private async queueProfileOperation<T>(profileDir: string, run: () => Promise<T>): Promise<T> {
    if (this.shutdownTask) throw new Error("Browser driver is shutting down.");
    const previous = this.chatTurns.get(profileDir) ?? Promise.resolve();
    const turn = previous.catch(() => {}).then(run);
    this.chatTurns.set(profileDir, turn);
    try {
      return await turn;
    } finally {
      if (this.chatTurns.get(profileDir) === turn) this.chatTurns.delete(profileDir);
    }
  }

  private async runChatTurn(
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    structuredOutput: StructuredOutputSpec | null,
    requireLive = false,
    keepTab = false,
    options: InferOptions = {},
  ): Promise<ProviderResult> {
    const pw = await this.loadPlaywright();
    if (!pw) {
      if (requireLive) throw new Error("Chrome is unavailable.");
      return this.fallback.infer(cfg, model, messages, structuredOutput, false, false, options);
    }

    try {
      const profileDir = cfg.profileDir;
      const fingerprint = JSON.stringify([cfg.encryptedStorageState, cfg.loginUrl, cfg.proxy]);
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });

      let session = this.sessions.get(profileDir);
      if (session && session.fingerprint !== fingerprint) {
        await this.closeSession(profileDir);
        session = undefined;
      }
      if (session && !options.conversationId && session.conversationPages.size === 0) {
        const closed = (session.page as unknown as { isClosed?: () => boolean }).isClosed?.() ?? false;
        if (closed) {
          await this.closeSession(profileDir);
          session = undefined;
        }
      }

      const providerOrigin = new URL(cfg.loginUrl).origin;
      if (!session) {
        const context = (await this.openContext(pw, cfg)) as Record<string, unknown> & {
          on: (event: "close", listener: () => void) => void;
          newPage: () => Promise<Record<string, unknown>>;
          pages: () => Array<Record<string, unknown>>;
          addCookies?: (cookies: unknown[]) => Promise<void>;
          addInitScript: Parameters<PlaywrightDriver["restoreSession"]>[1]["addInitScript"];
          close: () => Promise<void>;
        };
        await this.restoreSession(cfg, context);
        const page = (context.pages()[0] ?? (await context.newPage())) as unknown as SessionPage;
        session = {
          context,
          page,
          conversationPages: new Map(),
          fingerprint,
          ready: false,
          lastUsedMs: Date.now(),
        };
        this.sessions.set(profileDir, session);
        context.on("close", () => {
          if (this.sessions.get(profileDir)?.context === context) this.sessions.delete(profileDir);
        });
      }
      const conversationId = options.conversationId;
      const pages = session.conversationPages;
      let page = conversationId ? pages.get(conversationId) : session.page;
      if (conversationId && page) {
        this.stopTabIdleTimer(page);
        const closing = this.closingTabs.get(page);
        if (closing) {
          await closing;
          page = undefined;
        } else {
          pages.delete(conversationId);
          if (!page.isClosed?.()) pages.set(conversationId, page);
        }
      }
      if (!page || page.isClosed?.()) {
        if (conversationId) {
          const configured = Number(process.env.WMADAPTER_MAX_CONVERSATION_TABS);
          const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 8;
          while (pages.size >= limit) {
            const oldest = pages.entries().next().value!;
            await this.closeConversationTab(pages, ...oldest);
          }
        }
        const context = session.context as typeof session.context & { newPage(): Promise<SessionPage> };
        page = await context.newPage();
        if (conversationId) {
          const ownedPage = page;
          pages.set(conversationId, page);
          page.on?.("close", () => {
            this.stopTabIdleTimer(ownedPage);
            if (pages.get(conversationId) === ownedPage) pages.delete(conversationId);
          });
        } else session.page = page;
      }
      let sameOrigin = false;
      try {
        sameOrigin = new URL(page.url()).origin === providerOrigin;
      } catch {
        // A page without a usable URL needs its initial navigation.
      }
      if (!session.ready || !sameOrigin || options.providerTest) {
        // Opening the Apps builder first can leave Playground with an invalid
        // generation context. Start the dashboard probe directly in chat.
        const chatUrl = options.providerTest && cfg.id === "ai_studio_web" &&
          providerOrigin === "https://aistudio.google.com"
          ? "https://aistudio.google.com/prompts/new_chat"
          : cfg.loginUrl;
        const response = await page.goto(chatUrl, {
          waitUntil: "domcontentloaded",
          timeout: 25_000,
        });
        const status = response?.status();
        if (status && status >= 400) throw new Error(`Provider page returned HTTP ${status}.`);
        session.ready = true;
      }
      this.touchSession(profileDir, session);

      try {
        if (cfg.id === "ai_studio_web") {
          return await this.aiStudioAdapter.inferOnPlaywrightPage(
            page,
            cfg,
            model,
            messages,
            options.onDispatch,
            structuredOutput,
          );
        }

        const selectors = cfg.selectorProfile.selectors;
        const guard = await this.assertProviderReady(page, cfg, selectors.challengeIndicator, keepTab);
        if (!guard.ok) throw this.challengeError(guard.detail, guard.challengeType ?? "login_wall");

        const zaiTest = cfg.id === "z_ai_web" && (options.providerTest || model === "glm-5.3-flash");
        if (zaiTest && cfg.models.includes("glm-5.3-flash")) {
          // The default model can have a much smaller daily allowance than Flash.
          const picker = page.locator('button[aria-label*="model" i][aria-haspopup="menu"]').first();
          if (await picker.isVisible().catch(() => false) && !/5\.3-flash/i.test(await picker.innerText())) {
            await picker.click();
            const flash = page.locator('[role="menuitemradio"]:text-is("GLM-5.3-Flash")').first();
            try { await flash.click({ timeout: 3000 }); }
            catch { await picker.press?.("Escape"); }
          }
        }

        // The prompt carries agent context (system/tool history). Long prompts are
        // typed humanly for a stretch and pasted for the remainder, like a person
        // working with a large clipboard payload.
        // Talk like a person: labels and tool protocol only appear when the turn
        // actually needs them (see prompt/humanPrompt.ts).
        const promptText =
          options.promptText?.trim() || buildHumanPrompt(messages, { structuredOutput }).text;
        const pacing = this.pacingFor(cfg);
        const humanPage = page as unknown as PlaywrightLikePage & HumanPointerPage & HumanKeyboardPage;

        const promptSelectors =
          cfg.id === "deepseek_web"
            ? ["textarea#chat-input", ...selectors.promptInput]
            : selectors.promptInput;
        const sendSelectors =
          cfg.id === "deepseek_web"
            ? [...selectors.sendButton, '[role="button"].ds-button--primary:not(.ds-button--disabled)']
            : selectors.sendButton;
        const anchorTimeout = keepTab ? 12_000 : 4_500;

        // DeepSeek streams state updates as well as text. Use its rendered answer.
        const deepseekAnswerSelector = ".ds-markdown";
        const previousAnswers =
          cfg.id === "deepseek_web"
            ? await page
                .locator(deepseekAnswerSelector)
                .count()
                .catch(() => 0)
            : 0;
        const previousText =
          cfg.id === "deepseek_web" && previousAnswers > 0
            ? await this.lastAnswerText(page, deepseekAnswerSelector)
            : "";
        const zaiSelector = ".chat-assistant .chat-markdown";
        const previousZai = zaiTest ? await page.locator(zaiSelector).count() : 0;
        const tap = attachResponseInterceptor(page, cfg.id);
        try {
          const promptAnchor = await findVisibleAnchor(
            page,
            cfg.id,
            "promptInput",
            promptSelectors,
            selectors.challengeIndicator,
            { timeoutMs: anchorTimeout },
          );
          const typed = await this.typePromptLikeHuman(
            humanPage,
            humanPage,
            promptAnchor,
            promptText,
            pacing,
          );

          // A person takes a breath before sending; DeepSeek disables the send
          // control until the composer's change handler has run.
          await humanPause(pacing, 320, 1250);
          tap.markSubmission();
          const sendAnchor = await this.pressSendLikeHuman(
            humanPage,
            cfg.id,
            humanPage,
            sendSelectors,
            selectors.challengeIndicator,
            typed.keystrokes,
            pacing,
            tap,
            promptAnchor.selector,
            promptText,
            options.onDispatch,
          );

          if (cfg.id === "deepseek_web") {
            let answer = "";
            try {
              answer = await this.waitForDeepSeekAnswer(
                page,
                deepseekAnswerSelector,
                previousAnswers,
                previousText,
                sendAnchor,
                pacing,
              );
            } catch (error) {
              if ((error as { challengeType?: string })?.challengeType) throw error;
              const status = await tap.waitForSubmissionResponse(0);
              if (status === 429) throw new Error("Provider rate limited this submission (HTTP 429).");
              if (status === null || status < 200 || status >= 300) throw error;
            }
            // DOM changes can be caused by a late prior turn. Only the body
            // from the exact request correlated by the response tap is trusted.
            const status = await tap.waitForSubmissionResponse(answer ? 30_000 : 0);
            if (status === 429) throw new Error("Provider rate limited this submission (HTTP 429).");
            if (status === null || status < 200 || status >= 300) {
              throw new Error("Provider submission acceptance could not be verified.");
            }
            const content = tap.getLatestText() ?? "";
            if (!content) return { content: "", finish_reason: "stop", submissionConfirmed: true };
            await readingPause(content.length, pacing);
            return { content, finish_reason: "stop", submissionConfirmed: true };
          }
          if (zaiTest) {
            // Current Z.ai uses a socket, not a fetch completion. Only read a
            // new assistant block, never the user's message or sidebar title.
            const deadline = Date.now() + (options.providerTest ? 60_000 : 180_000);
            let last = "";
            let since = 0;
            while (Date.now() < deadline) {
              const state = await page.evaluate((selector: string) => {
                const blocks = document.querySelectorAll<HTMLElement>(selector);
                const quota = Array.from(document.querySelectorAll('[role="dialog"], [role="alert"]'))
                  .some(el => /quota (?:has been )?exhausted/i.test(el.textContent ?? ""));
                return { quota, count: blocks.length, text: blocks[blocks.length - 1]?.innerText.trim() ?? "",
                  busy: Boolean(document.querySelector('button[aria-label*="stop" i]')) };
              }, zaiSelector);
              if (state.quota) throw new Error("Z.ai model quota exhausted.");
              if (state.text !== last) { last = state.text; since = Date.now(); }
              if (state.count > previousZai && last && !state.busy && Date.now() - since >= 1000) {
                return { content: last, finish_reason: "stop", submissionConfirmed: true };
              }
              const reply = await tap.waitForText(400);
              if (reply?.trim()) return { content: reply.trim(), finish_reason: "stop", submissionConfirmed: true };
            }
            throw new Error("Z.ai did not render a new assistant reply.");
          }
          const tapped = await tap.waitForText(options.providerTest ? 45_000 : 180_000);
          if (tapped && tapped.trim()) {
            return { content: tapped.trim(), finish_reason: "stop", submissionConfirmed: true };
          }
          const status = await tap.waitForSubmissionResponse(0);
          if (status === 429) throw new Error("Provider rate limited this submission (HTTP 429).");
          return { content: "", finish_reason: "stop", submissionConfirmed: status !== null && status >= 200 && status < 300 };
        } finally {
          tap.detach();
        }
      } finally {
        // The page stays warm for the next turn; idle eviction closes it.
        this.touchSession(profileDir, session);
      }
    } catch (err) {
      if (err instanceof Error && err.name === "DomDriftError") {
        const slot = (err as unknown as { failedSlot?: SelectorSlotKey }).failedSlot;
        this.lastDomDrift = { slot: slot ?? "promptInput", reason: err.message };
      }
      const challengeType = (err as { challengeType?: "cloudflare" | "captcha" | "login_wall" })
        ?.challengeType;
      if (challengeType) {
        this.failedChallenge = {
          type: challengeType,
          detail: err instanceof Error ? err.message : "Challenge detected",
        };
        // A challenge/login wall needs human interaction; free the profile so
        // the remote login viewport can open it.
        await this.closeSession(cfg.profileDir).catch(() => {});
      }
      if (requireLive || err instanceof DispatchRefusedError) throw err;
      if (
        err instanceof Error &&
        (err.name === "DomDriftError" || Boolean((err as { challengeType?: string }).challengeType))
      ) {
        throw err;
      }
      // Fall back to simulated turn only when Playwright Chromium cannot run in sandbox
    }
    if (requireLive) throw new Error("The provider did not return a chat response.");
    return this.fallback.infer(cfg, model, messages, structuredOutput, false, false, options);
  }

  async generateImage(
    cfg: StoredWebProviderConfig,
    _prompt: string,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    // Never return a placeholder image from a live driver: a fake 1x1 PNG looks
    // like a successful generation and hides the fact that no image flow ran.
    throw new Error(
      `${cfg.name} image generation is not available in this build. Enable a provider with a verified image flow or use the simulated driver for UI work.`,
    );
  }

  async openInteractiveStream(
    cfg: StoredWebProviderConfig,
    onFrame: (frame: BrowserFrameEvent) => void,
    options?: InteractiveStreamOptions,
  ): Promise<InteractiveBrowserSession> {
    return this.queueProfileOperation(cfg.profileDir, () =>
      this.openInteractiveStreamOnProfile(cfg, onFrame, options),
    );
  }

  private async openInteractiveStreamOnProfile(
    cfg: StoredWebProviderConfig,
    onFrame: (frame: BrowserFrameEvent) => void,
    options?: InteractiveStreamOptions,
  ): Promise<InteractiveBrowserSession> {
    const pw = await this.loadPlaywright();
    if (!pw) {
      throw new Error("Playwright is unavailable for live sign-in.");
    }

    await this.prepareProfileMaintenance(cfg.profileDir);
    let closeContext: (() => Promise<void>) | undefined;
    try {
      if (!fs.existsSync(cfg.profileDir)) {
        fs.mkdirSync(cfg.profileDir, { recursive: true, mode: 0o700 });
      }
      const context = (await this.openContext(pw, cfg, { interactive: true })) as {
        newPage: () => Promise<Record<string, unknown>>;
        pages: () => Array<Record<string, unknown>>;
        newCDPSession: (page: unknown) => Promise<{
          send: (method: string, params?: Record<string, unknown>) => Promise<void>;
          on: (event: string, cb: (payload: Record<string, unknown>) => void) => void;
        }>;
        storageState: () => Promise<Record<string, unknown>>;
        close: () => Promise<void>;
      };

      closeContext = () => context.close();
      if (options?.restoreSession) {
        await this.restoreSession(cfg, context as unknown as Parameters<PlaywrightDriver["restoreSession"]>[1]);
      }
      const page = (context.pages()[0] ?? (await context.newPage())) as {
        goto: (url: string, opts?: Record<string, unknown>) => Promise<{ status(): number } | null>;
        url: () => string;
        title: () => Promise<string>;
        evaluate: <T>(fn: () => T) => Promise<T>;
        mouse: {
          click: (x: number, y: number) => Promise<void>;
          wheel: (dx: number, dy: number) => Promise<void>;
          move: (x: number, y: number, options?: { steps: number }) => Promise<void>;
          down: () => Promise<void>;
          up: () => Promise<void>;
        };
        keyboard: { type: (t: string) => Promise<void>; press: (k: string) => Promise<void> };
      };

      const external = (context as { external?: boolean }).external === true;
      if (external) {
        const tab = page as typeof page & {
          setViewportSize(size: { width: number; height: number }): Promise<void>;
          bringToFront(): Promise<void>;
        };
        await tab.setViewportSize(EXTERNAL_VIEWPORT);
        await tab.bringToFront();
      }
      const viewport = (page as typeof page & {
        viewportSize(): { width: number; height: number } | null;
      }).viewportSize();
      const cdp = await context.newCDPSession(page);
      let frameSent = false;
      const publishFrame = async (data: string) => {
        const title = await page.title().catch(() => cfg.name);
        frameSent = true;
        onFrame({
          type: "frame",
          driverMode: "playwright",
          mime: "image/jpeg",
          dataBase64: data,
          width: viewport?.width ?? 1024,
          height: viewport?.height ?? 640,
          url: page.url(),
          title,
          challengeCleared: false,
        });
      };
      cdp.on("Page.screencastFrame", async (payload) => {
        const sessionId = payload.sessionId as number;
        await publishFrame(String(payload.data ?? ""));
        await cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      });

      await cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 65,
        maxWidth: viewport?.width ?? 1024,
        maxHeight: viewport?.height ?? 640,
      });
      let initialNavigationMessage: string | undefined;
      // Reopening the panel must not reload the page the user is signing in on.
      const keepPage =
        external && !options?.restoreSession && originOf(page.url()) === originOf(cfg.loginUrl);
      try {
        const response = keepPage
          ? null
          : await page.goto(cfg.loginUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
        const status = response?.status();
        const signInUrl = cfg.loginUrl;
        if (status && status >= 400) {
          initialNavigationMessage =
            status === 403
              ? `The provider edge refused this network with HTTP 403 (CloudFront/WAF "Request blocked"). The egress IP is blocked, not your account: set NO_PROXY for ${new URL(signInUrl).hostname} if direct access works, use a different proxy or VPN exit, or open the provider page in the preview once it loads.`
              : `Provider page returned HTTP ${status}.`;
        } else {
          // CloudFront serves the block page with a 200/403 body, so the status
          // alone would report success; read the text the owner would see.
          const edgeBlocked = await page
            .evaluate(() => {
              const body = (document.body?.innerText || "").toLowerCase();
              return body.includes("request blocked") || body.includes("could not be satisfied");
            })
            .catch(() => false);
          if (edgeBlocked) {
            initialNavigationMessage = `The provider edge blocked this network (CloudFront/WAF "Request blocked"), so the page in the preview is not the sign-in form. The egress IP is the problem, not your account: set NO_PROXY for ${new URL(signInUrl).hostname} if direct access works, or use a different proxy/VPN exit.`;
          }
        }
      } catch (error) {
        if (isBrowserTargetClosed(error)) throw error;
        initialNavigationMessage =
          "The provider page could not finish loading. Check the connection and try Go again.";
      }

      // An existing, unchanged tab may not emit a new screencast frame after reconnect.
      if (!frameSent) {
        const snapshot: unknown = await cdp.send("Page.captureScreenshot", {
          format: "jpeg", quality: 65,
        }).catch(() => undefined);
        const data = (snapshot as { data?: string } | undefined)?.data;
        if (data && !frameSent) await publishFrame(data);
      }

      return {
        driverMode: "playwright",
        initialNavigationMessage,
        async click(x: number, y: number) {
          await page.mouse.click(x, y);
        },
        async pointer(phase, x, y) {
          if (phase === "cancel") {
            await page.mouse.up();
            return;
          }
          await page.mouse.move(x, y);
          if (phase === "down") await page.mouse.down();
          if (phase === "up") {
            await page.mouse.up();
            if (cfg.id === "qwen_web" && process.env.WMADAPTER_QWEN_DOM_DEBUG === "true") {
              for (const delay of [150, 900, 2000]) {
                setTimeout(() => {
                  void cdp.send("Runtime.evaluate", {
                    expression: `(() => {
                      const text = document.body?.innerText ?? "";
                      return {
                        verificationVisible: /access verification/i.test(text),
                        rejectionVisible: /verification failed|please try again/i.test(text),
                        iframeCount: document.querySelectorAll("iframe").length
                      };
                    })()`,
                    returnByValue: true,
                  }).then((response: unknown) => {
                    const { result } = (response ?? {}) as { result?: { value?: unknown } };
                    const value = (result as { value?: unknown } | undefined)?.value;
                    if (value) console.info("[qwen-dom] after pointer release", delay, value);
                  }).catch(() => {});
                }, delay).unref();
              }
            }
          }
        },
        async drag(fromX: number, fromY: number, x: number, y: number) {
          await page.mouse.move(fromX, fromY);
          await page.mouse.down();
          try {
            await page.mouse.move(x, y, { steps: 12 });
          } finally {
            await page.mouse.up();
          }
        },
        async scroll(deltaY: number) {
          await page.mouse.wheel(0, deltaY);
        },
        async typeText(text: string) {
          await page.keyboard.type(text);
        },
        async pressKey(key: string) {
          await page.keyboard.press(key);
        },
        async navigate(url: string) {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
        },
        async exportStorageState() {
          const state = await context.storageState();
          return JSON.stringify(state, null, 2);
        },
        async close() {
          await cdp.send("Page.stopScreencast").catch(() => {});
          await context.close().catch(() => {});
        },
      };
    } catch (error) {
      await closeContext?.().catch(() => {});
      throw error;
    }
  }
}

export async function createAutoBrowserDriver(): Promise<BrowserDriver> {
  const simulated = () =>
    new SimulatedBrowserDriver({ simulateMedia: process.env.WMADAPTER_SIMULATE_MEDIA === "true" });
  try {
    const importer = new Function("specifier", "return import(specifier)") as (
      s: string,
    ) => Promise<{ chromium?: { executablePath?: () => string } }>;
    const pw = await importer("playwright");
    const exePath = process.env.WMADAPTER_BROWSER_EXECUTABLE?.trim() || pw?.chromium?.executablePath?.();
    if (exePath && fs.existsSync(exePath)) {
      return new PlaywrightDriver();
    }
    return simulated();
  } catch {
    return simulated();
  }
}
