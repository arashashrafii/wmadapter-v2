import {
  type ChatMessage,
  type ProviderResult,
  type StructuredOutputSpec,
  structuredOutputInstruction,
} from "../../contract";
import {
  attachResponseInterceptor,
  findVisibleAnchor,
  type PlaywrightLikePage,
  resolveFallbackChain,
} from "../browser/selectorHealer";
import {
  type AiStudioPlaygroundConfig,
  createDefaultAiStudioPlaygroundConfig,
  type ModelCapability,
  type StoredWebProviderConfig,
} from "../store";

export interface DiscoveredAiStudioModel {
  id: string;
  displayName: string;
  capabilities: ModelCapability[];
}

export const AI_STUDIO_WEB_PLAYGROUND_MODELS: DiscoveredAiStudioModel[] = [
  {
    id: "gemini-4-hydrogen-web",
    displayName: "Gemini 4 Hydrogen (AI Studio Web)",
    capabilities: ["coding", "reasoning", "research", "vision"],
  },
  {
    id: "gemini-3.8-pro-web",
    displayName: "Gemini 3.8 Pro (AI Studio Web)",
    capabilities: ["reasoning", "research", "vision"],
  },
  {
    id: "gemini-3.8-flash-web",
    displayName: "Gemini 3.8 Flash (AI Studio Web)",
    capabilities: ["fast", "coding", "research", "vision"],
  },
  {
    id: "gemini-4-pro-preview-web",
    displayName: "Gemini 4 Pro Preview (AI Studio Web)",
    capabilities: ["reasoning", "research", "coding", "vision"],
  },
];

export function buildGoogleHardenedLaunchArgs(baseArgs: string[]): string[] {
  const extra = [
    "--disable-blink-features=AutomationControlled",
    "--disable-features=IsolateOrigins,site-per-process",
    "--lang=en-US,en",
    "--no-first-run",
    "--no-default-browser-check",
  ];
  return Array.from(new Set([...baseArgs, ...extra]));
}

export function getAiStudioVpsWarning(cfg: StoredWebProviderConfig): string | null {
  if (!cfg.proxy.enabled || !cfg.proxy.url.trim()) {
    return "VPS Safety Notice: Use a secondary Google account and configure a residential/clean HTTP or SOCKS5 proxy before enabling AI Studio Web on headless VPS IPs.";
  }
  return null;
}

function messageToPlain(content: unknown): string {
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

type StudioPage = PlaywrightLikePage & {
  goto(url: string, options?: Record<string, unknown>): Promise<{ status(): number } | null>;
};

// Google also uses a prompt composer on the Apps builder. Never submit a chat
// there: it would request a new application rather than a model reply.
async function openStudioChat(page: StudioPage): Promise<void> {
  const current = new URL(page.url());
  if (current.origin === "https://aistudio.google.com" && /^\/(apps(?:\/.*)?)?$/.test(current.pathname)) {
    const response = await page.goto("https://aistudio.google.com/prompts/new_chat", {
      waitUntil: "domcontentloaded", timeout: 25_000,
    });
    if (response && response.status() >= 400) throw new Error(`Provider page returned HTTP ${response.status()}.`);
  }
  const target = new URL(page.url());
  if (target.hostname === "accounts.google.com") {
    throw Object.assign(new Error("Provider login required"), { challengeType: "login_wall" });
  }
  if (target.origin === "https://aistudio.google.com" && /^\/apps(?:\/|$)/.test(target.pathname)) {
    throw new Error("AI Studio opened the Apps builder instead of the chat playground.");
  }
}

// A generic ms-text-chunk may contain the user's own message or an earlier
// answer. Only read visible model turns added by this submission.
async function studioTurn(page: StudioPage, selectors: string[], previousCount?: number) {
  return page.evaluate(({ selectors, previousCount }) => {
    const turns = Array.from(document.querySelectorAll<HTMLElement>(
      'ms-chat-turn.agent-turn, [data-turn-role="model" i], [data-message-role="model" i], ms-chat-turn.model, ms-chat-turn .model-turn',
    )).filter((el) => el.getClientRects().length > 0 && !el.closest('ms-chat-turn.user-turn'));
    const count = turns.length;
    const turn = turns.at(-1);
    if (!turn || previousCount === undefined || count <= previousCount) return { count, text: "", busy: false };
    const busy = Boolean(document.querySelector('button[aria-label*="Stop" i]:not([disabled]), ms-run-button .stop-button'));
    if (turn.querySelector('[role="alert"], ms-error, ms-chat-error, .error-message')) {
      return { count, text: "", busy };
    }
    for (const selector of [".markdown-wrapper", "ms-text-chunk", ...selectors]) {
      try {
        const nodes = Array.from(turn.querySelectorAll<HTMLElement>(selector));
        const text = nodes.filter((el) => el.getClientRects().length && !el.closest('ms-thought-chunk, .thoughts'))
          .map((el) => el.innerText.trim()).filter(Boolean).join("\n");
        if (text) return { count, text, busy };
      } catch { /* The configured fallback may use non-CSS Playwright syntax. */ }
    }
    return { count, text: "", busy };
  }, { selectors, previousCount });
}

/**
 * Full Google AI Studio Web Provider adapter:
 * - Applies Playground toggles (Search Grounding, URL Context, Code Execution, Thinking Level)
 * - Uses SelectorProfile fallback chains + Network Stream Tap (`attachResponseInterceptor`)
 * - Falls back to Angular Material DOM extraction if SSE/XHR tap is unavailable
 */
export class AiStudioWebAdapter {
  async applyPlaygroundTogglesOnPage(
    page: PlaywrightLikePage,
    playgroundConfig: AiStudioPlaygroundConfig,
  ): Promise<void> {
    const toggleSwitch = async (labelPattern: string, desired: boolean) => {
      try {
        const switchLoc = page.locator(
          `button[aria-label*="${labelPattern}" i], mat-slide-toggle[aria-label*="${labelPattern}" i] button`,
        );
        if ((await switchLoc.count()) > 0) {
          const isVis = await switchLoc.first().isVisible().catch(() => false);
          if (isVis) {
            await page.evaluate(
              ({ pat, target }) => {
                const els = Array.from(
                  document.querySelectorAll(
                    'button[role="switch"], mat-slide-toggle button, [aria-label]',
                  ),
                );
                for (const el of els) {
                  const lbl = (el.getAttribute("aria-label") || el.textContent || "").toLowerCase();
                  if (!lbl.includes(pat.toLowerCase())) continue;
                  const checked = el.getAttribute("aria-checked");
                  if (checked === "true" && !target) (el as HTMLElement).click();
                  if (checked === "false" && target) (el as HTMLElement).click();
                  break;
                }
              },
              { pat: labelPattern, target: desired },
            );
          }
        }
      } catch {
        // Non-fatal: toggle may not be visible on compact viewports
      }
    };

    await toggleSwitch("grounding with google search", playgroundConfig.enableGoogleSearchGrounding);
    await toggleSwitch("url context", playgroundConfig.enableUrlContext);
    await toggleSwitch("code execution", playgroundConfig.enableCodeExecution);

    // Apply thinkingLevel (low | medium | high) when a thinking control is exposed in AI Studio
    try {
      const level = playgroundConfig.thinkingLevel;
      await page.evaluate(
        ({ targetLevel }) => {
          const controls = Array.from(
            document.querySelectorAll(
              'button[aria-label*="thinking" i], [role="combobox"][aria-label*="thinking" i], mat-select[aria-label*="thinking" i], [data-testid*="thinking"]',
            ),
          );
          if (controls.length === 0) return;
          const levelBtn = Array.from(document.querySelectorAll('[role="option"], [role="radio"], button')).find(
            (el) => {
              const txt = (el.getAttribute("aria-label") || el.textContent || "").trim().toLowerCase();
              return txt === targetLevel || txt.includes(`thinking ${targetLevel}`);
            },
          );
          if (levelBtn) {
            (levelBtn as HTMLElement).click();
          }
        },
        { targetLevel: level },
      );
    } catch {
      // Non-fatal: thinking control may be nested or model-specific
    }
  }

  async inferOnPlaywrightPage(
    page: StudioPage,
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    onDispatch?: () => void,
    structuredOutput?: StructuredOutputSpec | null,
  ): Promise<ProviderResult> {
    const playground = cfg.playgroundConfig ?? createDefaultAiStudioPlaygroundConfig();
    const selectors = cfg.selectorProfile.selectors;

    await openStudioChat(page);
    const promptAnchor = await resolveFallbackChain(
      page,
      "ai_studio_web",
      "promptInput",
      ['textarea.cdk-textarea-autosize.textarea', ...selectors.promptInput],
      selectors.challengeIndicator,
      25_000,
    );

    // Attempt to select requested model via modelPickerTrigger & modelOptionList
    if (model) try {
      const picker = await resolveFallbackChain(
        page,
        "ai_studio_web",
        "modelPickerTrigger",
        selectors.modelPickerTrigger,
        selectors.challengeIndicator,
        1500,
      );
      const currentLabel = (await page.locator(picker.selector).first().innerText().catch(() => "")).toLowerCase();
      const targetNeedle = model.replace(/-web$/i, "").toLowerCase();
      if (targetNeedle && !currentLabel.includes(targetNeedle)) {
        const trigger = page.locator(picker.selector).first();
        await trigger.click({ timeout: 2_000 });
        let selected = false;
        try {
          for (const optSel of selectors.modelOptionList) {
            selected = await page.evaluate(
              ({ sel, needle }) => {
                const items = Array.from(document.querySelectorAll(sel));
                const hit = items.find((el) =>
                  el.getClientRects().length > 0 &&
                  `${el.textContent} ${el.getAttribute("data-model-id") ?? ""}`.toLowerCase().includes(needle),
                );
                if (hit) (hit as HTMLElement).click();
                return Boolean(hit);
              },
              { sel: optSel, needle: targetNeedle },
            );
            if (selected) break;
          }
        } finally {
          if (!selected) await trigger.press?.("Escape");
        }
      }
    } catch {
      // Non-fatal: continue with currently active AI Studio model if picker is unavailable
    }

    if (model) await this.applyPlaygroundTogglesOnPage(page, playground);

    const basePrompt = !model && messages.length === 1 && messages[0].role === "user"
      ? messageToPlain(messages[0].content).trim()
      : messages.map((m) => `[${m.role.toUpperCase()}]\n${messageToPlain(m.content)}`).join("\n\n").trim();
    // This adapter renders the prompt itself (it ignores the router's
    // budgeted promptText), so a structured-output instruction must be added
    // here too — once, unless the messages already carry it.
    const instruction = structuredOutput ? structuredOutputInstruction(structuredOutput) : null;
    const promptText = instruction && !basePrompt.includes(instruction)
      ? `${basePrompt}\n\n${instruction}`
      : basePrompt;

    await page.locator(promptAnchor.selector).first().fill(promptText, { timeout: 5_000 });
    // The Run control can be hidden or disabled until Angular sees input.
    const sendAnchor = await findVisibleAnchor(
      page, "ai_studio_web", "sendButton", ['button.ctrl-enter-submits.ms-button-primary', ...selectors.sendButton], selectors.challengeIndicator,
      { requireEnabled: true, timeoutMs: 8_000 },
    );
    const before = await studioTurn(page, selectors.responseContainer);
    const tap = attachResponseInterceptor(page, "ai_studio_web");
    try {
      onDispatch?.();
      tap.markSubmission();
      await page.locator(sendAnchor.selector).first().click({ timeout: 5_000 });

      const deadline = Date.now() + 45_000;
      let stableText = "";
      let stableSince = 0;
      while (Date.now() < deadline) {
        const tapped = await tap.waitForText(350);
        const status = tap.getSubmissionResponseStatus();
        if (status === 403) throw new Error("AI Studio rejected generation (HTTP 403). Check Playground access for the signed-in account, selected model and region.");
        if (status === 429) throw new Error("Provider rate limited this submission (HTTP 429).");
        if (status && status >= 400) throw new Error(`AI Studio generation failed (HTTP ${status}).`);
        if (tapped?.trim()) return { content: tapped.trim(), finish_reason: "stop", submissionConfirmed: true };
        const turn = await studioTurn(page, selectors.responseContainer, before.count);
        if (turn.busy || !turn.text || turn.text === promptText || turn.text !== stableText) {
          stableText = turn.text;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= 1_000) {
          return { content: turn.text, finish_reason: "stop", submissionConfirmed: true };
        }
      }

      throw new Error("AI Studio did not return a new model response.");
    } finally {
      tap.detach();
    }
  }

  simulatePlaygroundResponse(
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    structuredOutput: StructuredOutputSpec | null,
  ): ProviderResult {
    const pg = cfg.playgroundConfig ?? createDefaultAiStudioPlaygroundConfig();
    if (structuredOutput) {
      return {
        content: JSON.stringify({
          ok: true,
          provider: "ai_studio_web",
          model,
          groundedSearch: pg.enableGoogleSearchGrounding,
          thinkingLevel: pg.thinkingLevel,
        }),
        finish_reason: "stop",
      };
    }

    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    const prompt = messageToPlain(lastUser?.content ?? "").trim();
    const activeFlags = [
      pg.enableGoogleSearchGrounding ? "GoogleSearchGrounding=ON" : "GoogleSearchGrounding=OFF",
      pg.enableUrlContext ? "URLContext=ON" : null,
      pg.enableCodeExecution ? "CodeExecution=ON" : null,
      `Thinking=${pg.thinkingLevel}`,
    ]
      .filter(Boolean)
      .join(" | ");

    const groundingNote = pg.enableGoogleSearchGrounding
      ? " [Sources: web-search-grounded]"
      : "";

    return {
      content: `[Google AI Studio Web · ${model} · ${activeFlags}]${groundingNote} Synthesized response for: "${prompt.slice(0, 140)}"`,
      finish_reason: "stop",
    };
  }
}
