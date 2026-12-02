import crypto from "node:crypto";

/**
 * Parses the textual tool-call protocol that web chat models emit.
 *
 * Port of the Python v1 `providers/protocol.py` extraction layer: a web console
 * cannot return native `tool_calls`, so the model is asked to reply with a
 * marker such as `<tool_call>{...}</tool_call>`. Real answers also contain
 * DeepSeek's token format, DSML invocations, Qwen's `<invoke>` XML, LangChain's
 * `Action:/Action Input:` shape, Markdown JSON code blocks and the occasional
 * unescaped-quote JSON. Everything below keeps the Python behavior so the same
 * conversations parse the same way.
 */

export type ToolProtocolStatus = "valid_tool_call" | "unresolved_marker" | "ordinary_text";

export interface ParsedToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface ToolSchemaEntry {
  function?: { name?: string; parameters?: Record<string, unknown> };
}

interface Marker {
  start: number;
  end: number;
  call: ParsedToolCall;
}

const CALL_ID = () => `call_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function allowedNames(tools: ToolSchemaEntry[] | undefined): Set<string> {
  return new Set(
    (tools ?? [])
      .map((tool) => tool?.function?.name)
      .filter((name): name is string => typeof name === "string"),
  );
}

function schemaFor(name: string, tools: ToolSchemaEntry[] | undefined): Record<string, unknown> {
  const match = (tools ?? []).find((tool) => tool?.function?.name === name);
  const parameters = match?.function?.parameters;
  return isPlainObject(parameters) ? parameters : {};
}

/**
 * Schema-guided repairs: a string field that received an object/array is
 * stringified, and known nested shapes are re-shaped for the client.
 */
export function normalizeToolArguments(
  name: string,
  args: Record<string, unknown>,
  tools?: ToolSchemaEntry[],
): Record<string, unknown> {
  if (!isPlainObject(args)) return {};
  const normalized = { ...args };
  const properties = schemaFor(name, tools).properties;
  if (isPlainObject(properties)) {
    for (const [key, value] of Object.entries(normalized)) {
      const expected = (properties as Record<string, unknown>)[key];
      if (
        isPlainObject(expected) &&
        expected.type === "string" &&
        (isPlainObject(value) || Array.isArray(value))
      ) {
        normalized[key] = JSON.stringify(value);
      }
    }
  }

  // Qwen/DeepSeek sometimes put the outer browser action vocabulary inside the
  // nested request; clients expect the nested discriminator to be `kind`.
  if (name === "browser" && normalized.action === "act") {
    const request = normalized.request;
    if (isPlainObject(request) && !("kind" in request)) {
      const actionKind = request.action ?? request.type;
      if (typeof actionKind === "string") {
        const { action: _action, type: _type, ...rest } = request as Record<string, unknown>;
        normalized.request = { kind: actionKind, ...rest };
      }
    }
  }
  return normalized;
}

function makeCall(name: string, args: Record<string, unknown>, tools?: ToolSchemaEntry[]): ParsedToolCall {
  return { name, arguments: normalizeToolArguments(name, args, tools) };
}

/** Recovers `{"name":"write","arguments":"{...unescaped quotes...}"}`. */
function recoverUnescapedArguments(payload: string, tools?: ToolSchemaEntry[]): ParsedToolCall | null {
  const nameMatch = /"name"\s*:\s*"([^"\\]+)"/.exec(payload);
  const argsPos = /"arguments"\s*:\s*/.exec(payload);
  if (!nameMatch || !argsPos) return null;
  const name = nameMatch[1];
  const objectStart = payload.indexOf("{", argsPos.index + argsPos[0].length);
  if (objectStart < 0) return null;
  const argsText = payload.slice(objectStart);
  try {
    const parsed: unknown = JSON.parse(argsText);
    if (!isPlainObject(parsed)) return null;
    return makeCall(name, parsed, tools);
  } catch {
    // Fall through to the conservative string-field recovery below.
  }

  const stringArgument = (field: string, endFields: string[] = []): string | null => {
    const fieldMatch = new RegExp(`"${field}"\\s*:\\s*"`).exec(argsText);
    if (!fieldMatch) return null;
    const start = fieldMatch.index + fieldMatch[0].length;
    let end = argsText.length;
    for (const endField of endFields) {
      const next = new RegExp(`"${endField}"\\s*:`).exec(argsText.slice(start));
      if (next) end = Math.min(end, start + next.index - 1);
    }
    if (end === argsText.length) {
      const closing = argsText.lastIndexOf('"}}');
      end = closing >= start ? closing : argsText.lastIndexOf('"}');
    }
    if (end < start) return null;
    return argsText
      .slice(start, end)
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\\\/g, "\\");
  };

  // Only the two well-known OpenClaw tools are recovered; arbitrary prose is
  // never turned into a command.
  if (name === "write") {
    const path = stringArgument("path", ["content"]);
    const content = stringArgument("content");
    if (path === null || content === null) return null;
    return makeCall(
      name,
      { path: path.replace(/["\s,}\]]+$/, ""), content: content.replace(/["\s,}\]]+$/, "") },
      tools,
    );
  }
  if (name === "exec") {
    const command = stringArgument("command", ["yieldMs", "timeout"]);
    if (command === null) return null;
    const args: Record<string, unknown> = { command };
    for (const numericField of ["yieldMs", "timeout"]) {
      const numericMatch = new RegExp(`"${numericField}"\\s*:\\s*(\\d+)`).exec(argsText);
      if (numericMatch) args[numericField] = Number(numericMatch[1]);
    }
    return makeCall(name, args, tools);
  }
  return null;
}

// DeepSeek renders tool tokens with wide custom characters. Building the
// constants from code points keeps them stable regardless of editor glyphs.
const BAR = String.fromCharCode(0xff5c);
const SEP = String.fromCharCode(0x2581);
const DEEPSEEK_CALL_BEGIN = `${BAR}tool${SEP}call${SEP}begin${BAR}>`;
const DEEPSEEK_CALL_END = `${BAR}tool${SEP}call${SEP}end${BAR}>`;
const DEEPSEEK_ARG_BEGIN = `<${BAR}tool${SEP}call${SEP}argument${SEP}begin${BAR}>`;
const DEEPSEEK_ARG_END = `<${BAR}tool${SEP}call${SEP}argument${SEP}end${BAR}>`;

/** DeepSeek token format, `<tool_call>`, and DSML invocations. */
function collectStructuredMarkers(
  answer: string,
  tools: ToolSchemaEntry[] | undefined,
  allowed: Set<string>,
): Marker[] {
  const markers: Marker[] = [];

  // DeepSeek token format first. The marker uses wide-toolbar characters and a
  // hyphen count that varies by renderer, so it is matched structurally.
  const beginAt: Array<{ start: number; after: number }> = [];
  for (
    let at = answer.indexOf(DEEPSEEK_CALL_BEGIN);
    at >= 0;
    at = answer.indexOf(DEEPSEEK_CALL_BEGIN, at + 1)
  ) {
    beginAt.push({ start: at, after: at + DEEPSEEK_CALL_BEGIN.length });
  }
  for (const { start, after: afterBegin } of beginAt) {
    const argBegin = answer.indexOf(DEEPSEEK_ARG_BEGIN, afterBegin);
    if (argBegin < 0) break;
    const argEnd = answer.indexOf(DEEPSEEK_ARG_END, argBegin + DEEPSEEK_ARG_BEGIN.length);
    if (argEnd < 0) break;
    const endIndex = answer.indexOf(DEEPSEEK_CALL_END, argEnd);
    if (endIndex < 0) break;
    const end = endIndex;
    const name = answer.slice(afterBegin, argBegin).trim();
    if (!allowed.has(name)) continue;
    try {
      const parsed: unknown = JSON.parse(answer.slice(argBegin + DEEPSEEK_ARG_BEGIN.length, argEnd).trim());
      if (!isPlainObject(parsed)) continue;
      markers.push({
        start,
        end: end + DEEPSEEK_CALL_END.length,
        call: makeCall(name, parsed, tools),
      });
    } catch {
      // Malformed JSON is never executed.
    }
  }

  for (const match of answer.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)) {
    try {
      const data: unknown = JSON.parse(match[1].trim());
      if (!isPlainObject(data) || typeof data.name !== "string" || !("arguments" in data)) continue;
      if (!allowed.has(data.name)) continue;
      let args: unknown = data.arguments;
      if (typeof args === "string") {
        try {
          args = JSON.parse(args);
        } catch {
          continue;
        }
      }
      if (!isPlainObject(args)) continue;
      markers.push({
        start: match.index ?? 0,
        end: (match.index ?? 0) + match[0].length,
        call: makeCall(data.name, args, tools),
      });
    } catch {
      // Malformed JSON is never executed.
    }
  }

  const dsml = `${BAR}${SEP}DSML${SEP}${BAR}`;
  const dsmlPattern = escapeRegExp(dsml);
  const invokeRe = new RegExp(
    `<${dsmlPattern}\\s*invoke\\s+name=["']([^"']+)["']\\s*>([\\s\\S]*?)</${dsmlPattern}\\s*invoke\\s*>`,
    "g",
  );
  for (const match of answer.matchAll(invokeRe)) {
    const name = match[1];
    if (!allowed.has(name)) continue;
    const args: Record<string, unknown> = {};
    const paramRe = new RegExp(
      `<${dsmlPattern}\\s*parameter\\s+name=["']([^"']+)["'](?:\\s+string=["'][^"']*["'])?\\s*>([\\s\\S]*?)</${dsmlPattern}\\s*parameter\\s*>`,
      "g",
    );
    for (const param of match[2].matchAll(paramRe)) {
      const value = param[2].trim();
      try {
        args[param[1]] = JSON.parse(value);
      } catch {
        args[param[1]] = value;
      }
    }
    markers.push({
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
      call: makeCall(name, args, tools),
    });
  }

  return markers;
}

/** Legacy single-call shapes, lossless around the matched span. */
function extractLegacy(
  answer: string,
  tools: ToolSchemaEntry[] | undefined,
  allowed: Set<string>,
): { call: ParsedToolCall; start: number; end: number } | null {
  if (!allowed.size) return null;

  const simple = /<tool_call>\s*(\{[\s\S]*\})\s*<\/tool_call>/.exec(answer);
  if (simple) {
    const parsed = parseCallShape(simple[1], tools, allowed);
    if (parsed) return { call: parsed, start: simple.index, end: simple.index + simple[0].length };
  }

  const actionProtocol = /(?:^|\n)\s*Action:\s*([A-Za-z_][\w.-]*)\s*\n\s*Action Input:\s*/.exec(answer);
  if (actionProtocol) {
    const name = actionProtocol[1];
    if (!allowed.has(name)) return null;
    const start = actionProtocol.index + actionProtocol[0].length;
    const payload = answer.slice(start);
    const lead = payload.length - payload.trimStart().length;
    // Match the balanced object so trailing prose stays visible.
    const objectStart = start + lead;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = objectStart; i < answer.length; i++) {
      const char = answer[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          try {
            const parsed: unknown = JSON.parse(answer.slice(objectStart, i + 1));
            if (!isPlainObject(parsed)) return null;
            return {
              call: makeCall(name, parsed, tools),
              start: actionProtocol.index,
              end: i + 1,
            };
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  const invoke = /<invoke\s+name=["']([^"']+)["']>([\s\S]*?)<\/invoke>/.exec(answer);
  if (invoke && allowed.has(invoke[1])) {
    const args: Record<string, unknown> = {};
    for (const param of invoke[2].matchAll(/<parameter\s+name=["']([^"']+)["']>([\s\S]*?)<\/parameter>/g)) {
      args[param[1]] = param[2].trim();
    }
    const wrapper = answer.lastIndexOf("<function_calls>", invoke.index);
    return {
      call: makeCall(invoke[1], args, tools),
      start: wrapper >= 0 ? wrapper : invoke.index,
      end: invoke.index + invoke[0].length,
    };
  }

  // A fenced JSON block, or a bare object, that has the exact call shape.
  const fenced = /```(?:json)?\s*(\{[\s\S]*?\})\s*```/i.exec(answer);
  if (fenced) {
    const parsed = parseCallShape(fenced[1], tools, allowed);
    if (parsed) return { call: parsed, start: fenced.index, end: fenced.index + fenced[0].length };
    return null;
  }
  for (const brace of answer.matchAll(/\{/g)) {
    const offset = brace.index ?? 0;
    const parsed = parseCallShape(answer.slice(offset), tools, allowed, true);
    if (parsed) {
      return { call: parsed, start: offset, end: offset + JSON.stringify(parsed).length };
    }
  }
  return null;
}

/** Parses `{"name","arguments"}` with the Python recovery ladder. */
function parseCallShape(
  text: string,
  tools: ToolSchemaEntry[] | undefined,
  allowed: Set<string>,
  bare = false,
): ParsedToolCall | null {
  const candidateText = bare ? text : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidateText);
  } catch {
    return recoverUnescapedArguments(candidateText, tools);
  }
  if (!isPlainObject(parsed) || typeof parsed.name !== "string") return null;
  if (!allowed.has(parsed.name)) return null;
  let args: unknown = parsed.arguments ?? {};
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      return recoverUnescapedArguments(candidateText, tools);
    }
  }
  if (!isPlainObject(args)) return null;
  return makeCall(parsed.name, args, tools);
}

export function hasKnownToolMarker(answer: string): boolean {
  return new RegExp(
    [
      "<tool_call\\b",
      escapeRegExp(DEEPSEEK_CALL_BEGIN),
      escapeRegExp(DEEPSEEK_ARG_BEGIN),
      `${escapeRegExp(BAR)}${escapeRegExp(SEP)}DSML${escapeRegExp(SEP)}${escapeRegExp(BAR)}\\s*invoke\\b`,
      `${escapeRegExp(BAR)}${escapeRegExp(SEP)}DSML${escapeRegExp(SEP)}${escapeRegExp(BAR)}\\s*parameter\\b`,
      "(?:^|\\n)\\s*Action\\s*:\\s*[A-Za-z_]\\w*",
      "(?:^|\\n)\\s*Action Input\\s*:",
    ].join("|"),
    "i",
  ).test(answer);
}

/**
 * Extracts every call from a web answer and the text that should stay visible.
 * Wrapper tokens are stripped after inner calls are found.
 */
export function extractToolCalls(
  answer: string,
  tools?: ToolSchemaEntry[],
): { calls: ParsedToolCall[]; visible: string } {
  const allowed = allowedNames(tools);
  if (!allowed.size) return { calls: [], visible: answer };
  const markers = collectStructuredMarkers(answer, tools, allowed).sort((a, b) => a.start - b.start);
  if (!markers.length) {
    const legacy = extractLegacy(answer, tools, allowed);
    if (!legacy) return { calls: [], visible: answer };
    const visible = (answer.slice(0, legacy.start) + answer.slice(legacy.end)).trim();
    return { calls: [legacy.call], visible };
  }
  const parts: string[] = [];
  const calls: ParsedToolCall[] = [];
  let cursor = 0;
  for (const marker of markers) {
    if (marker.start > cursor) parts.push(answer.slice(cursor, marker.start));
    calls.push(marker.call);
    cursor = marker.end;
  }
  if (cursor < answer.length) parts.push(answer.slice(cursor));
  const visible = parts.join("").replaceAll(DEEPSEEK_CALL_BEGIN, "").replaceAll(DEEPSEEK_CALL_END, "").trim();
  return { calls, visible };
}

export function extractToolCallStatus(
  answer: string,
  tools?: ToolSchemaEntry[],
): { status: ToolProtocolStatus; call: ParsedToolCall | null; visible: string } {
  const { calls, visible } = extractToolCalls(answer, tools);
  if (calls.length) return { status: "valid_tool_call", call: calls[0], visible };
  if (tools?.length && hasKnownToolMarker(answer)) {
    return { status: "unresolved_marker", call: null, visible };
  }
  return { status: "ordinary_text", call: null, visible };
}

/** DeepSeek's code renderer injects labels above blocks; drop them. */
export function cleanRendererArtifacts(answer: string): string {
  const toolbar = /^(?:copy|download|run|preview|fullscreen|diagram)$/i;
  const lines = answer.split("\n");
  const output: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (toolbar.test(line)) continue;
    // A language label is chrome only when "copy/download" follows it.
    const next = (lines[index + 1] ?? "").trim();
    const after = (lines[index + 2] ?? "").trim();
    if (/^[A-Za-z+#]{1,12}$/.test(line) && /^copy$/i.test(next) && /^download$/i.test(after)) {
      continue;
    }
    output.push(lines[index]);
  }
  return output.join("\n");
}

/** Renderer tabs in tables become portable Markdown tables (fences preserved). */
export function normalizeTabularMarkdown(text: string): string {
  const lines = text.split("\n");
  const output: string[] = [];
  let inFence = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trimStart().startsWith("```")) {
      inFence = !inFence;
      output.push(line);
      index += 1;
      continue;
    }
    if (!inFence && line.includes("\t")) {
      const block: string[] = [];
      while (
        index < lines.length &&
        lines[index].includes("\t") &&
        !lines[index].trimStart().startsWith("```")
      ) {
        block.push(lines[index]);
        index += 1;
      }
      if (block.length >= 2) {
        // Leading/trailing tabs are renderer padding, not empty cells.
        const rows = block.map((row) =>
          row
            .replace(/^\t+|\t+$/g, "")
            .split("\t")
            .map((cell) => cell.trim()),
        );
        const width = Math.max(...rows.map((row) => row.length));
        const padded = rows.map((row) => [...row, ...Array(width - row.length).fill("")]);
        output.push(`| ${padded[0].join(" | ")} |`);
        output.push(`| ${Array(width).fill("---").join(" | ")} |`);
        for (const row of padded.slice(1)) output.push(`| ${row.join(" | ")} |`);
        continue;
      }
      output.push(...block);
      continue;
    }
    output.push(line);
    index += 1;
  }
  return output.join("\n");
}

/** Final text shown to the client when no tool call was produced. */
export function normalizeVisibleText(answer: string): string {
  const cleaned = cleanRendererArtifacts(answer);
  return normalizeTabularMarkdown(cleaned);
}

/** Converts a parsed call into the OpenAI tool_call shape clients expect. */
export function toOpenAIToolCall(call: ParsedToolCall): {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
} {
  return {
    id: CALL_ID(),
    type: "function",
    function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  };
}
