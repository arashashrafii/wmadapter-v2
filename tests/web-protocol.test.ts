import { strict as assert } from "node:assert";
import test from "node:test";
import {
  cleanRendererArtifacts,
  extractToolCallStatus,
  extractToolCalls,
  normalizeTabularMarkdown,
  normalizeToolArguments,
  normalizeVisibleText,
  toOpenAIToolCall,
} from "../src/server/providers/webProtocol";

const BAR_ = String.fromCharCode(0xff5c);
const SEP_ = String.fromCharCode(0x2581);
const DS_BEGIN = `${BAR_}tool${SEP_}call${SEP_}begin${BAR_}>`;
const DS_END = `${BAR_}tool${SEP_}call${SEP_}end${BAR_}>`;
const DS_ARG_BEGIN = `<${BAR_}tool${SEP_}call${SEP_}argument${SEP_}begin${BAR_}>`;
const DS_ARG_END = `<${BAR_}tool${SEP_}call${SEP_}argument${SEP_}end${BAR_}>`;

const tools = [
  {
    type: "function",
    function: {
      name: "write",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: { name: "exec", parameters: { type: "object", properties: { command: { type: "string" } } } },
  },
  {
    type: "function",
    function: {
      name: "browser",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string" },
          request: { type: "object" },
          ref: { type: "string" },
          text: { type: "string" },
        },
      },
    },
  },
];

test("a plain <tool_call> marker becomes one OpenAI tool call", () => {
  const answer =
    'Sure.\n<tool_call>{"name":"write","arguments":{"path":"a.txt","content":"hi"}}</tool_call>\nDone.';
  const { status, call, visible } = extractToolCallStatus(answer, tools);
  assert.equal(status, "valid_tool_call");
  assert.equal(call?.name, "write");
  assert.deepEqual(call?.arguments, { path: "a.txt", content: "hi" });
  assert.equal(visible, "Sure.\n\nDone.");
});

test("DeepSeek token format is parsed and its wrapper tokens removed from text", () => {
  const answer = `<${BAR_}tool${SEP_}calls${SEP_}begin${BAR_}><${DS_BEGIN}write${DS_ARG_BEGIN}{"path":"x.py","content":"print(1)"}${DS_ARG_END}<${DS_END}<${BAR_}tool${SEP_}calls${SEP_}end${BAR_}>`;
  const { status, call, visible } = extractToolCallStatus(answer, tools);
  assert.equal(status, "valid_tool_call");
  assert.equal(call?.name, "write");
  assert.equal(visible, "");
});

const DSML_OPEN = `${BAR_}${SEP_}DSML${SEP_}${BAR_}`;

test("DSML invocations with parameters are parsed", () => {
  const answer = `<${DSML_OPEN} invoke name="exec"><${DSML_OPEN} parameter name="command">ls -1</${DSML_OPEN} parameter></${DSML_OPEN} invoke>`;
  const { call } = extractToolCallStatus(answer, tools);
  assert.equal(call?.name, "exec");
  assert.deepEqual(call?.arguments, { command: "ls -1" });
});

test("Action/Action Input prose is converted and surrounding text is kept", () => {
  const answer = 'Let me check.\nAction: exec\nAction Input: {"command":"pwd"}\nThanks.';
  const { status, call, visible } = extractToolCallStatus(answer, tools);
  assert.equal(status, "valid_tool_call");
  assert.equal(call?.name, "exec");
  assert.ok(visible.includes("Let me check."));
  assert.ok(visible.includes("Thanks."));
  assert.ok(!visible.includes("Action:"));
});

test("a fenced JSON block with the exact call shape is accepted", () => {
  const answer = '```json\n{"name":"write","arguments":{"path":"b.md","content":"# T"}}\n```';
  const { call } = extractToolCallStatus(answer, tools);
  assert.equal(call?.name, "write");
});

test("ordinary JSON answers are not executed as calls", () => {
  const answer = 'Here is the config: {"path":"a","content":"b"}';
  const { status } = extractToolCallStatus(answer, tools);
  assert.equal(status, "ordinary_text");
});

test("unknown tool names are never executed and stay visible", () => {
  const answer = '<tool_call>{"name":"rm_rf","arguments":{"path":"/"}}</tool_call>';
  const { status, call, visible } = extractToolCallStatus(answer, tools);
  assert.equal(call, null);
  assert.equal(status, "unresolved_marker");
  assert.ok(visible.includes("rm_rf"));
});

test("malformed JSON with unescaped quotes is rejected for declared tools", () => {
  const payload = '{"name":"write","arguments":"{"path":"a.js","content":"console.log(1)"}"}';
  const { call } = extractToolCallStatus(`<tool_call>${payload}</tool_call>`, tools);
  assert.equal(call, null);
});

test("multiple calls of the same turn are all returned in order", () => {
  const answer =
    '<tool_call>{"name":"write","arguments":{"path":"a","content":"1"}}</tool_call>' +
    '<tool_call>{"name":"exec","arguments":{"command":"ls"}}</tool_call>';
  const { calls } = extractToolCalls(answer, tools);
  assert.deepEqual(
    calls.map((call) => call.name),
    ["write", "exec"],
  );
});

test("browser.act flattens ref/text into fields and nested kind", () => {
  const args = normalizeToolArguments(
    "browser",
    { action: "act", ref: "e1", text: "hello", request: { action: "click" } },
    tools,
  );
  // Fields are kept; the nested discriminator is renamed to `kind`.
  assert.deepEqual(args.request, { kind: "click" });
});

test("string schema fields receiving objects are stringified", () => {
  const args = normalizeToolArguments("write", { path: "p", content: { a: 1 } }, tools);
  assert.equal(args.content, '{"a":1}');
});

test("tab-separated renderer tables become Markdown tables outside fences", () => {
  const input = "a\tb\nc\td";
  const output = normalizeTabularMarkdown(input);
  assert.equal(output, "| a | b |\n| --- | --- |\n| c | d |");
});

test("tabs inside code fences are preserved verbatim", () => {
  const input = "```\na\tb\nc\td\n```";
  assert.equal(normalizeTabularMarkdown(input), input);
});

test("renderer toolbar labels are removed", () => {
  const answer = "Text\nCopy\nDownload\nhello world\n";
  const cleaned = cleanRendererArtifacts(answer);
  assert.equal(cleaned.trim(), "hello world");
});

test("visible text keeps mermaid fences intact", () => {
  const answer = "```mermaid\ngraph TD\nA-->B\n```";
  assert.equal(normalizeVisibleText(answer), answer);
});

test("OpenAI shape is produced with a stable id prefix", () => {
  const call = toOpenAIToolCall({ name: "exec", arguments: { command: "ls" } });
  assert.match(call.id, /^call_[0-9a-f]{14}$/);
  assert.equal(call.type, "function");
  assert.equal(call.function.arguments, '{"command":"ls"}');
});

test("DeepSeek marker with missing CALL_END does not consume a following complete call", () => {
  const answer =
    `${DS_BEGIN}write${DS_ARG_BEGIN}{"path":"a"}${DS_ARG_END}` +
    `\n${DS_BEGIN}exec${DS_ARG_BEGIN}{"command":"ls"}${DS_ARG_END}${DS_END}`;
  const { calls } = extractToolCalls(answer, tools);
  assert.deepEqual(
    calls.map((call) => call.name),
    ["exec"],
  );
});

test("two complete DeepSeek calls are preserved in order", () => {
  const answer =
    `${DS_BEGIN}write${DS_ARG_BEGIN}{"path":"a"}${DS_ARG_END}${DS_END}` +
    `\n${DS_BEGIN}exec${DS_ARG_BEGIN}{"command":"ls"}${DS_ARG_END}${DS_END}`;
  const { calls } = extractToolCalls(answer, tools);
  assert.deepEqual(
    calls.map((call) => call.name),
    ["write", "exec"],
  );
});

test("surrounding text is preserved around multiple calls", () => {
  const answer =
    "Before.\n" +
    '<tool_call>{"name":"write","arguments":{"path":"a","content":"1"}}</tool_call>' +
    "\nBetween.\n" +
    '<tool_call>{"name":"exec","arguments":{"command":"ls"}}</tool_call>' +
    "\nAfter.";
  const { calls, visible } = extractToolCalls(answer, tools);
  assert.equal(calls.length, 2);
  assert.ok(visible.includes("Before."));
  assert.ok(visible.includes("Between."));
  assert.ok(visible.includes("After."));
});

const lookupTools = [
  {
    type: "function",
    function: {
      name: "lookup",
      parameters: { type: "object", properties: { query: { type: "string" } } },
    },
  },
];

test("missing or null arguments produce no tool call", () => {
  assert.equal(extractToolCalls('<tool_call>{"name":"lookup"}</tool_call>', lookupTools).calls.length, 0);
  assert.equal(extractToolCalls('<tool_call>{"name":"lookup","arguments":null}</tool_call>', lookupTools).calls.length, 0);
});

test("empty arguments object is accepted", () => {
  const { calls } = extractToolCalls('<tool_call>{"name":"lookup","arguments":{}}</tool_call>', lookupTools);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].arguments, {});
});

test("unknown tool names are rejected for lookup", () => {
  const { calls } = extractToolCalls('<tool_call>{"name":"unknown","arguments":{}}</tool_call>', lookupTools);
  assert.equal(calls.length, 0);
});

test("malformed JSON recovery rejects undeclared tool names", () => {
  const broken = '{"name":"exec","arguments":"{"command":"run"}"}';
  const { calls } = extractToolCalls(`<tool_call>${broken}</tool_call>`, lookupTools);
  assert.deepEqual(calls, []);
});

test("bare JSON call removal uses its original source span", () => {
  const answer = '{ "name": "lookup", "arguments": {} }';
  const { calls, visible } = extractToolCalls(answer, lookupTools);
  assert.equal(calls.length, 1);
  assert.equal(visible, "");
});

test("function_calls XML preserves both declared invokes in source order", () => {
  const invoke = (name: string, query: string) =>
    `<invoke name="${name}"><parameter name="query">${query}</parameter></invoke>`;
  const answer = `<function_calls>${invoke("lookup", "first")}${invoke("other", "ignored")}${invoke("lookup", "second")}</function_calls>`;
  const calls = [
    { name: "lookup", arguments: { query: "first" } },
    { name: "lookup", arguments: { query: "second" } },
  ];
  assert.deepEqual(extractToolCalls(answer, lookupTools), { calls, visible: "" });
  assert.deepEqual(extractToolCalls(`Before.\n${answer}\nAfter.`, lookupTools), {
    calls, visible: "Before.\n\nAfter.",
  });
});


test("JSON call examples in prose stay visible", () => {
  const example = '{"name":"lookup","arguments":{}}';
  for (const answer of [`Example: ${example}`, `Example:\n\`\`\`json\n${example}\n\`\`\``]) {
    assert.deepEqual(extractToolCalls(answer, lookupTools), { calls: [], visible: answer });
  }
});
