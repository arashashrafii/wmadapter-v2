import type { ChatMessage } from "../../contract";

/**
 * Turns an OpenAI chat request into text a person would type into a chat box.
 *
 * A chat console expects a human conversation, not a transcript with technical
 * labels. Printing `[SYSTEM]`, `[USER]` and `[TOOL RESULT]` around every message
 * (plus a long English reliability playbook) makes it obvious that a machine is
 * driving the page, which is a strong signal for provider-side abuse detection.
 *
 * The rendering therefore follows the escalation ladder used by the Python v1
 * runtime:
 *
 *   1. One user message and nothing else -> the text is sent verbatim.
 *   2. Plain conversation (no tools, no tool results) -> the last user turn is
 *      natural prose and earlier turns are folded in as a short quoted
 *      transcript ("You said: …", "You replied: …").
 *   3. Tools or file edits are involved -> the role labels and the tool protocol
 *      come back, because that content genuinely needs structure.
 *
 * Native capabilities that should never leak into the prompt: `generate_image`,
 * `generate_video` and similar client-side generators.
 */

const NATIVE_CAPABILITY = /^(generate_image|generate_video|image_generation|video_generation)$/i;

const LABELLED_ROLE: Record<string, string> = {
  system: "System",
  user: "User",
  assistant: "You",
  tool: "Tool result",
  developer: "System",
};

/** Rough check that the text is written like a human sentence, not a dump. */
function looksLikeProse(text: string): boolean {
  if (text.length > 4_000) return false;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return false;
  // Long runs of JSON-ish punctuation or base64 indicate machine payloads.
  if (/(?:[{}[\]"=;:,\\/]{6,})/.test(text)) return false;
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length > 40) return false;
  return true;
}

/**
 * Short, client-neutral follow-up placed after the last user turn. The chat
 * console already received tools and history in the same message, so the
 * instruction stays one line and never becomes a long English playbook.
 */
export const WEB_TOOL_HINT =
  "For this turn, follow the tool instructions above and answer the user's request. If no tool is needed, answer directly.";

export interface HumanPromptOptions {
  /** True when the client declared tools (tool_choice !== "none"). */
  hasTools?: boolean;
  /** Keep the structured ladder even when no tools are declared. */
  forceStructured?: boolean;
}

export interface HumanPromptResult {
  text: string;
  mode: "verbatim" | "conversational" | "structured";
}

function contentText(message: ChatMessage): string {
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        typeof item === "string"
          ? item
          : item && typeof item === "object"
            ? String((item as Record<string, unknown>).text ?? "")
            : "",
      )
      .join("\n")
      .trim();
  }
  return content == null ? "" : String(content).trim();
}

function toolCallsText(message: ChatMessage): string {
  const calls = (message as unknown as { tool_calls?: unknown[] }).tool_calls;
  if (!Array.isArray(calls) || calls.length === 0) return "";
  return calls
    .map((call) => {
      const fn = (call as { function?: { name?: string; arguments?: unknown } })?.function;
      if (!fn?.name) return "";
      const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      return `Tool call: ${fn.name}(${args})`;
    })
    .filter(Boolean)
    .join("\n");
}

function toolNames(messages: ChatMessage[]): string[] {
  const names = new Set<string>();
  for (const message of messages) {
    const calls = (message as unknown as { tool_calls?: unknown[] }).tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      const name = (call as { function?: { name?: string } })?.function?.name;
      if (name) names.add(name);
    }
  }
  return [...names];
}

/** Quotes a block as a person would paste history into a chat. */
function quote(label: string, text: string): string {
  const body = text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
  if (!body) return "";
  if (body.length > 1_500) {
    return `${label}\n> ${body.slice(0, 1_500).split("\n").join("\n> ")} …(truncated)`;
  }
  return `${label}\n> ${body.split("\n").join("\n> ")}`;
}

export function buildHumanPrompt(
  messages: ChatMessage[],
  options: HumanPromptOptions = {},
): HumanPromptResult {
  const userTurns = messages.filter((m) => m.role === "user" && contentText(m));
  const lastUser = userTurns[userTurns.length - 1];
  const lastIndex = lastUser ? messages.lastIndexOf(lastUser) : -1;

  const hasToolTurn = messages.some((m) => m.role === "tool" || toolCallsText(m));
  const mentionsImages = toolNames(messages).some((name) => NATIVE_CAPABILITY.test(name));
  const structured =
    Boolean(options.forceStructured) || Boolean(options.hasTools) || hasToolTurn || mentionsImages;

  // 1. A single user message: send it exactly as written.
  if (!structured && messages.length === 1 && lastIndex === 0) {
    return { text: contentText(lastUser), mode: "verbatim" };
  }

  // 2. Plain conversation: natural closing turn, history as quoted context.
  const lastText = lastUser ? contentText(lastUser) : "";
  const history = lastIndex > 0 ? messages.slice(0, lastIndex) : [];
  const proseHistoryOk = !structured && looksLikeProse(lastText);
  const historyIsConversational = history.every((message) => {
    if (message.role === "system" || message.role === "developer") return false;
    if (message.role === "tool") return false;
    return looksLikeProse(contentText(message));
  });

  if (!structured && lastText && proseHistoryOk && historyIsConversational && history.length <= 12) {
    if (history.length === 0) return { text: lastText, mode: "verbatim" };
    const quoted = history
      .map((message) => {
        const text = contentText(message);
        if (!text) return "";
        if (message.role === "assistant") return quote("You replied:", text);
        return quote("You said:", text);
      })
      .filter(Boolean)
      .join("\n\n");
    return { text: `${quoted}\n\n${lastText}`, mode: "conversational" };
  }

  // 3. Structured ladder: tools, tool results, system instructions, non-prose.
  const lines: string[] = [];
  for (const message of messages) {
    const text = contentText(message);
    if (message.role === "system" || message.role === "developer") {
      if (text) lines.push(text);
      continue;
    }
    const label = LABELLED_ROLE[message.role] ?? "User";
    const calls = toolCallsText(message);
    if (calls) lines.push(calls);
    if (text) lines.push(`${label}: ${text}`);
  }
  return { text: lines.join("\n\n").trim(), mode: "structured" };
}

/**
 * Removes native-only tools (image/video generators) before a browser turn.
 * A web console has no such tool and the schema only bloats the prompt.
 */
export function stripNativeOnlyTools<T extends { function?: { name?: string } }>(
  tools: T[] | undefined,
): T[] | undefined {
  if (!tools?.length) return tools;
  return tools.filter((tool) => !NATIVE_CAPABILITY.test(tool.function?.name ?? ""));
}
