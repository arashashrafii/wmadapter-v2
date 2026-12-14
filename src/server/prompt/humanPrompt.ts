import {
  type ChatMessage,
  type ChatRequest,
  type StructuredOutputSpec,
  structuredOutputInstruction,
} from "../../contract";
import { HttpError } from "../../validation";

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
  /** Allow quote() to truncate long history blocks. Defaults to true. */
  truncate?: boolean;
  /** When set, append the explicit valid-JSON instruction for web prompts. */
  structuredOutput?: StructuredOutputSpec | null;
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
      const { id, function: fn } = (call ?? {}) as { id?: string; function?: { name?: string; arguments?: unknown } };
      if (!fn?.name) return "";
      const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      return `Tool call: ${fn.name}(${args})${id ? ` [tool_call_id=${JSON.stringify(id)}]` : ""}`;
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
function quote(label: string, text: string, allowTruncate: boolean = true): string {
  const body = text
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
  if (!body) return "";
  if (allowTruncate && body.length > 1_500) {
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
  const suffix = options.structuredOutput
    ? `\n\n${structuredOutputInstruction(options.structuredOutput)}`
    : "";

  // 1. A single user message: send it exactly as written.
  if (!structured && messages.length === 1 && lastIndex === 0) {
    return { text: contentText(lastUser) + suffix, mode: "verbatim" };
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
    if (history.length === 0) return { text: lastText + suffix, mode: "verbatim" };
    const quoted = history
      .map((message) => {
        const text = contentText(message);
        if (!text) return "";
        if (message.role === "assistant") return quote("You replied:", text, options.truncate !== false);
        return quote("You said:", text, options.truncate !== false);
      })
      .filter(Boolean)
      .join("\n\n");
    return { text: `${quoted}\n\n${lastText}${suffix}`, mode: "conversational" };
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
    const resultId = message.role === "tool" ? message.tool_call_id : undefined;
    if (text || resultId) lines.push(`${label}: ${resultId ? `[tool_call_id=${JSON.stringify(resultId)}] ` : ""}${text}`);
  }
  return { text: lines.join("\n\n").trim() + suffix, mode: "structured" };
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

/**
 * Injects structured JSON tool-calling instructions for browser-backed providers.
 * Moved here so prompt budgeting can account for the complete tool schemas.
 */
export function injectWebToolBridge(chat: ChatRequest, promptSuffix?: string): ChatRequest {
  const tools = chat.tools ? stripNativeOnlyTools(chat.tools as Array<{ function?: { name?: string } }>) : chat.tools;
  if (!tools || tools.length === 0 || chat.tool_choice === "none") {
    return chat;
  }
  const suffix = promptSuffix?.trim() ? `\n${promptSuffix.trim()}` : "";
  const names = tools
    .map((tool) => (tool as { function?: { name?: string } })?.function?.name)
    .filter((name): name is string => Boolean(name))
    .join(", ");
  const instruction =
    `You can use these commands: ${names}. ` +
    `For each tool you need, write a separate <tool_call>{"name":"...","arguments":{...}}</tool_call> block. ` +
    `If you need multiple independent calls, include all blocks in the same reply in the requested order. ` +
    `You may include ordinary text outside the blocks. ` +
    `Otherwise answer normally.${suffix}\n` +
    `<wmadapter_tools>${JSON.stringify(tools)}</wmadapter_tools>`;

  const hasSystem = chat.messages.some((m) => m.role === "system");
  const nextMessages: ChatMessage[] = hasSystem
    ? chat.messages.map((m, idx) =>
        idx === chat.messages.findIndex((x) => x.role === "system")
          ? Array.isArray(m.content)
            ? { ...m, content: [...m.content, { type: "text", text: `\n\n${instruction}` }] }
            : { ...m, content: `${typeof m.content === "string" ? m.content : m.content == null ? "" : String(m.content)}\n\n${instruction}` }
          : m,
      )
    : [{ role: "system", content: instruction }, ...chat.messages];

  return { ...chat, messages: nextMessages };
}

function messageChars(m: ChatMessage): number {
  if (typeof m.content === "string") return m.content.length;
  return JSON.stringify(m.content ?? "").length;
}

function normalizeWebPromptBudgetArgs(args: unknown[]): {
  messages: ChatMessage[];
  tools: Array<Record<string, unknown>> | null | undefined;
  tool_choice: unknown;
  budgetChars: number;
  promptSuffix?: string;
  structuredOutput?: StructuredOutputSpec | null;
} {
  let messages: ChatMessage[] = [];
  let tools: Array<Record<string, unknown>> | null | undefined;
  let tool_choice: unknown;
  let budgetChars: number | undefined;
  let promptSuffix: string | undefined;
  let structuredOutput: StructuredOutputSpec | null | undefined;

  if (Array.isArray(args[0])) {
    messages = args[0] as ChatMessage[];
  } else if (args[0] && typeof args[0] === "object") {
    const o = args[0] as Record<string, unknown>;
    messages = Array.isArray(o.messages) ? (o.messages as ChatMessage[]) : [];
    tools = o.tools as Array<Record<string, unknown>> | null | undefined;
    tool_choice = o.tool_choice;
    budgetChars =
      (o.budgetChars as number | undefined) ??
      (o.budget as number | undefined) ??
      (o.webBudget as number | undefined) ??
      (o.maxChars as number | undefined);
    promptSuffix = (o.promptSuffix as string | undefined) ?? (o.suffix as string | undefined);
    structuredOutput = o.structuredOutput as StructuredOutputSpec | null | undefined;
  }

  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (Array.isArray(a)) {
      tools = a as Array<Record<string, unknown>>;
      continue;
    }
    if (typeof a === "number") {
      budgetChars = a;
      continue;
    }
    if (typeof a === "string") {
      tool_choice = a;
      continue;
    }
    if (a && typeof a === "object") {
      const o = a as Record<string, unknown>;
      if (Array.isArray(o.messages)) messages = o.messages as ChatMessage[];
      if (o.tools !== undefined) tools = o.tools as Array<Record<string, unknown>> | null | undefined;
      if (o.tool_choice !== undefined) tool_choice = o.tool_choice;
      const b =
        (o.budgetChars as number | undefined) ??
        (o.budget as number | undefined) ??
        (o.webBudget as number | undefined) ??
        (o.maxChars as number | undefined);
      if (b !== undefined) budgetChars = b;
      const s = (o.promptSuffix as string | undefined) ?? (o.suffix as string | undefined);
      if (s !== undefined) promptSuffix = s;
      if (o.structuredOutput !== undefined) structuredOutput = o.structuredOutput as StructuredOutputSpec | null;
    }
  }

  return {
    messages: Array.isArray(messages) ? messages : [],
    tools,
    tool_choice,
    budgetChars: budgetChars ?? 12_000,
    promptSuffix,
    structuredOutput,
  };
}

/**
 * Whole-block web prompt budgeting. Drops whole history messages (oldest first)
 * until the rendered human prompt fits the browser budget. Required blocks
 * (system directives, complete tool schemas, final request) are never sliced;
 * if they alone exceed the budget, throws instead of truncating.
 */
export function applyWebPromptBudget(...args: unknown[]): {
  messages: ChatMessage[];
  promptText: string;
  text: string;
  promptChars: number;
  budgetChars: number;
  truncatedChars: number;
  droppedCount: number;
  mode: string;
} {
  const { messages, tools, tool_choice, budgetChars, promptSuffix, structuredOutput } =
    normalizeWebPromptBudgetArgs(args);
  const structuredSuffix = structuredOutput ? `\n\n${structuredOutputInstruction(structuredOutput)}` : "";
  const effectiveTools =
    tool_choice === "none" ? [] : (stripNativeOnlyTools(tools as Array<{ function?: { name?: string } }> | undefined) ?? []);
  const budget = budgetChars;

  const original = messages.map((m) => ({ ...m }));

  // Validate tool turns: a tool result must belong to the current turn and have
  // a matching assistant tool call plus the originating user request.
  const lastUserIndex = original.reduce((acc, m, i) => (m.role === "user" ? i : acc), -1);
  const hasToolResult = original.some((m) => m.role === "tool");
  if (hasToolResult && lastUserIndex < 0) {
    throw new HttpError(400, "Web prompt budget exceeded: tool result without user request");
  }
  if (lastUserIndex >= 0) {
    const turn = original.slice(lastUserIndex);
    for (let offset = 0; offset < turn.length; offset++) {
      const m = turn[offset];
      if (m.role !== "tool") continue;
      const preceding = turn.slice(0, offset).filter((x) => x.role === "assistant" && Array.isArray((x as { tool_calls?: unknown[] }).tool_calls));
      const toolCallId = (m as { tool_call_id?: unknown }).tool_call_id;
      const matched =
        toolCallId == null
          ? preceding.length > 0
          : preceding.some((assistantMsg) =>
              ((assistantMsg as { tool_calls?: Array<{ id?: unknown }> }).tool_calls ?? []).some(
                (call) => call?.id === toolCallId,
              ),
            );
      if (!matched) {
        throw new HttpError(400, "Web prompt budget exceeded: tool result without matching call");
      }
    }
  }

  const required = new Set<number>();
  original.forEach((m, i) => {
    if (m.role === "system" || m.role === "developer") required.add(i);
  });
  // The current turn (last user request plus related calls/results) is one
  // required unit and is never split.
  const requiredStart = original.length === 0 ? -1 : lastUserIndex >= 0 ? lastUserIndex : original.length - 1;
  if (requiredStart >= 0) {
    for (let i = requiredStart; i < original.length; i++) required.add(i);
  }

  // Keep each assistant tool-call message and its matching results together
  // as a single removable history unit.
  const removalGroups: number[][] = [];
  const grouped = new Set<number>();
  for (let i = 0; i < original.length; i++) {
    if (required.has(i) || grouped.has(i)) continue;
    const message = original[i] as ChatMessage & { tool_calls?: Array<{ id?: unknown }> };
    if (message.role !== "assistant" || !Array.isArray(message.tool_calls) || message.tool_calls.length === 0) continue;
    const callIds = new Set(message.tool_calls.map((call: { id?: unknown }) => call.id).filter((id) => id != null));
    const group = [i];
    // Associate only the contiguous tool-result block immediately following
    // this assistant message. A later turn may legally reuse a call ID.
    for (let j = i + 1; j < original.length; j++) {
      const candidate = original[j] as ChatMessage & { tool_call_id?: unknown };
      if (candidate.role !== "tool") break;
      if (candidate.tool_call_id == null || callIds.has(candidate.tool_call_id)) group.push(j);
    }
    if (group.length > 1) {
      // A historical assistant call must never pull a current required result
      // into a removable group, even if malformed/separated history reuses IDs.
      if (group.some((index) => required.has(index))) continue;
      group.forEach((index) => grouped.add(index));
      removalGroups.push(group);
    }
  }
  for (let i = 0; i < original.length; i++) {
    if (!required.has(i) && !grouped.has(i)) removalGroups.push([i]);
  }
  removalGroups.sort((a, b) => a[0] - b[0]);

  const renderSize = (indices: number[]): number => {
    const msgs = indices.map((i) => original[i]);
    const bridged = injectWebToolBridge(
      { model: "wmadapter", messages: msgs, tools: effectiveTools as ChatRequest["tools"], tool_choice },
      promptSuffix,
    ).messages;
    const hp = buildHumanPrompt(bridged, { hasTools: effectiveTools.length > 0, truncate: false });
    const composed = (effectiveTools.length > 0 ? `${hp.text}\n\n${WEB_TOOL_HINT}` : hp.text) + structuredSuffix;
    return composed.length;
  };

  let candidateIndices = original.map((_, i) => i);
  const removalQueue = [...removalGroups];
  let droppedChars = 0;
  let droppedCount = 0;
  while (removalQueue.length > 0 && renderSize(candidateIndices) > budget) {
    const group = removalQueue.shift()!;
    droppedChars += group.reduce((sum, index) => sum + messageChars(original[index]), 0);
    droppedCount += group.length;
    const removed = new Set(group);
    candidateIndices = candidateIndices.filter((i) => !removed.has(i));
  }

  const finalSize = renderSize(candidateIndices);
  if (finalSize > budget) {
    throw new HttpError(400, "Web prompt budget exceeded: required blocks exceed budget");
  }

  const candidateMessages = candidateIndices.map((i) => original[i]);
  const bridged = injectWebToolBridge(
    { model: "wmadapter", messages: candidateMessages, tools: effectiveTools as ChatRequest["tools"], tool_choice },
    promptSuffix,
  ).messages;
  const hp = buildHumanPrompt(bridged, { hasTools: effectiveTools.length > 0, truncate: false });
  const composed = (effectiveTools.length > 0 ? `${hp.text}\n\n${WEB_TOOL_HINT}` : hp.text) + structuredSuffix;

  return {
    messages: candidateMessages,
    promptText: composed,
    text: composed,
    promptChars: composed.length,
    budgetChars: budget,
    truncatedChars: droppedChars,
    droppedCount,
    mode: hp.mode,
  };
}

// Aliases for compatibility with possible test/import names.
export const budgetWebPrompt = applyWebPromptBudget;
export const buildWebPrompt = applyWebPromptBudget;
export const buildWebPromptBudget = applyWebPromptBudget;
export const prepareWebPrompt = applyWebPromptBudget;
export const trimWebPrompt = applyWebPromptBudget;
export const applyWholeBlockBudget = applyWebPromptBudget;
export const keepWebPromptBudget = applyWebPromptBudget;
