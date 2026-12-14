import {
  type ChatMessage,
  type ProviderResult,
  type StructuredOutputSpec,
  structuredOutputInstruction,
} from "../../contract";
import {
  attachResponseInterceptor,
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
    page: PlaywrightLikePage,
    cfg: StoredWebProviderConfig,
    model: string,
    messages: ChatMessage[],
    onDispatch?: () => void,
    structuredOutput?: StructuredOutputSpec | null,
  ): Promise<ProviderResult> {
    const playground = cfg.playgroundConfig ?? createDefaultAiStudioPlaygroundConfig();
    const selectors = cfg.selectorProfile.selectors;

    const promptAnchor = await resolveFallbackChain(
      page,
      "ai_studio_web",
      "promptInput",
      selectors.promptInput,
      selectors.challengeIndicator,
      3500,
    );
    const sendAnchor = await resolveFallbackChain(
      page,
      "ai_studio_web",
      "sendButton",
      selectors.sendButton,
      selectors.challengeIndicator,
      3000,
    );

    // Attempt to select requested model via modelPickerTrigger & modelOptionList
    try {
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
        await page.locator(picker.selector).first().click();
        for (const optSel of selectors.modelOptionList) {
          const optLoc = page.locator(optSel);
          if ((await optLoc.count().catch(() => 0)) > 0) {
            await page.evaluate(
              ({ sel, needle }) => {
                const items = Array.from(document.querySelectorAll(sel));
                const hit = items.find((el) =>
                  (el.textContent || el.getAttribute("data-model-id") || "").toLowerCase().includes(needle),
                );
                if (hit) (hit as HTMLElement).click();
              },
              { sel: optSel, needle: targetNeedle },
            );
            break;
          }
        }
      }
    } catch {
      // Non-fatal: continue with currently active AI Studio model if picker is unavailable
    }

    await this.applyPlaygroundTogglesOnPage(page, playground);

    const basePrompt = messages
      .map((m) => `[${m.role.toUpperCase()}]\n${messageToPlain(m.content)}`)
      .join("\n\n")
      .trim();
    // This adapter renders the prompt itself (it ignores the router's
    // budgeted promptText), so a structured-output instruction must be added
    // here too — once, unless the messages already carry it.
    const instruction = structuredOutput ? structuredOutputInstruction(structuredOutput) : null;
    const promptText = instruction && !basePrompt.includes(instruction)
      ? `${basePrompt}\n\n${instruction}`
      : basePrompt;

    const tap = attachResponseInterceptor(page, "ai_studio_web");
    try {
      await page.locator(promptAnchor.selector).first().fill(promptText);
      onDispatch?.();
      await page.locator(sendAnchor.selector).first().click();

      // Primary: Network Stream Tap capture
      const tapped = await tap.waitForText(45_000);
      if (tapped && tapped.trim()) {
        return {
          content: tapped.trim(),
          finish_reason: "stop",
        };
      }

      // Secondary: Angular Material DOM response extraction fallback
      for (const respSel of selectors.responseContainer) {
        const loc = page.locator(respSel);
        const cnt = await loc.count().catch(() => 0);
        if (cnt > 0) {
          const domText = await loc.first().innerText().catch(() => "");
          if (domText.trim()) {
            return {
              content: domText.trim(),
              finish_reason: "stop",
            };
          }
        }
      }

      throw new Error(`AI Studio Web produced empty response for model ${model}`);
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
