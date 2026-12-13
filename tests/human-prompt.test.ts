import { strict as assert } from "node:assert";
import test from "node:test";
import type { ChatMessage } from "../src/contract";
import { applyWebPromptBudget, buildHumanPrompt, injectWebToolBridge, stripNativeOnlyTools, WEB_TOOL_HINT } from "../src/server/prompt/humanPrompt";
import { detectClientFromHeaders, extractToolCallsFromText } from "../src/server/providersV2";

const user = (content: string): ChatMessage => ({ role: "user", content });

test("unconfigured client names use the generic API context", () => {
  assert.equal(
    detectClientFromHeaders({ "x-wmadapter-client": "openclaw", "user-agent": "openclaw/1.0" }),
    "API",
  );
});

test("a single plain turn is sent verbatim, exactly like a person typing", () => {
  const prompt = "چطور یک تابع در تایپ‌اسکریپت بنویسم؟";
  const result = buildHumanPrompt([user(prompt)]);
  assert.equal(result.mode, "verbatim");
  assert.equal(result.text, prompt);
});

test("plain chat history becomes quoted conversation, never role labels", () => {
  const messages: ChatMessage[] = [
    user("سلام"),
    { role: "assistant", content: "سلام! چه کمکی می‌توانم بکنم؟" },
    user("یک تابع جمع بنویس"),
  ];
  const result = buildHumanPrompt(messages);
  assert.equal(result.mode, "conversational");
  assert.ok(result.text.includes("You said:"), "earlier turns are quoted");
  assert.ok(result.text.includes("You replied:"), "assistant turns are quoted");
  assert.ok(result.text.trim().endsWith("یک تابع جمع بنویس"), "the real request stays last");
  for (const label of ["[USER]", "[ASSISTANT]", "[SYSTEM]", "[TOOL]", "USER:", "ASSISTANT:"]) {
    assert.ok(!result.text.includes(label), `plain chat must not contain ${label}`);
  }
});

test("tool turns keep structure so the bridge can parse them", () => {
  const messages: ChatMessage[] = [
    { role: "system", content: "<wmadapter_tools>[]</wmadapter_tools>" },
    user("فایل را بساز"),
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", function: { name: "write", arguments: '{"path":"a.txt"}' } }],
    },
    { role: "tool", tool_call_id: "c1", content: "ok" },
    user("حالا دوباره"),
  ];
  const result = buildHumanPrompt(messages, { hasTools: true });
  assert.equal(result.mode, "structured");
  assert.ok(result.text.includes("Tool call: write"));
  assert.ok(result.text.includes("Tool result: [tool_call_id=\"c1\"] ok"));
});

test("non-prose single turns (large dumps) still fall back to structured text", () => {
  const dump = "```json\n" + JSON.stringify({ nested: "a".repeat(400) }) + "\n```".repeat(1);
  const messages: ChatMessage[] = [
    user("explain this"),
    { role: "assistant", content: dump },
    user("and this: " + "{".repeat(10) + '"key":"value",'.repeat(40) + "}"),
  ];
  const result = buildHumanPrompt(messages);
  assert.equal(result.mode, "structured");
});

test("native-only tools are stripped before a browser turn", () => {
  const tools = [
    { type: "function", function: { name: "write" } },
    { type: "function", function: { name: "generate_image" } },
    { type: "function", function: { name: "generate_video" } },
    { type: "function", function: { name: "read" } },
  ];
  const kept = stripNativeOnlyTools(tools);
  assert.deepEqual(
    kept?.map((tool) => tool.function.name),
    ["write", "read"],
  );
});

test("tool instructions read like a sentence, keep the parseable tool list and round-trip", () => {
  const tools = [{ type: "function", function: { name: "write", parameters: {} } }];
  const bridged = injectWebToolBridge(
    { model: "deepseek-chat", messages: [user("فایل بساز")], tools },
    undefined,
  );
  const system = bridged.messages.find((message) => message.role === "system");
  assert.ok(system, "a system message carries the tool contract");
  const text = String(system.content);
  assert.ok(text.includes("You can use these commands: write."));
  assert.ok(text.includes("a separate <tool_call>"));
  assert.ok(text.includes("include all blocks in the same reply in the requested order"));
  assert.ok(text.includes("ordinary text outside the blocks"));
  assert.ok(!text.includes("and nothing else"));
  assert.ok(text.includes("<wmadapter_tools>"), "the machine list is still present for parsing");
  assert.ok(!text.includes("FINAL TOOL PROTOCOL"), "no verbose playbook");

  const parsed = extractToolCallsFromText(
    '<tool_call>{"name":"write","arguments":{"path":"a"}}</tool_call>',
    tools,
  );
  assert.equal(parsed?.[0]?.function.name, "write");
});

test("the tool hint is one sentence and appended only by the router for tool turns", () => {
  assert.ok(WEB_TOOL_HINT.length < 200);
  assert.equal(WEB_TOOL_HINT.split("\n").length, 1);
});


test("web prompt budgeting drops oversized history whole messages", () => {
  const messages = [
    { role: "system", content: "directive" },
    { role: "user", content: "old ".repeat(200) },
    { role: "user", content: "final request" },
  ];
  const result = applyWebPromptBudget(messages, 60);
  assert.ok(!result.text.includes("old old old"), "oversized history is dropped");
  assert.ok(result.text.includes("final request"), "final request is kept");
  assert.ok(result.text.length <= 60, "rendered prompt fits budget");
});

test("web prompt budgeting rejects oversized required blocks", () => {
  const messages = [
    { role: "system", content: "x".repeat(100) },
    { role: "user", content: "y".repeat(100) },
  ];
  assert.throws(() => applyWebPromptBudget(messages, 50));
});

test("web prompt budgeting ignores tools when tool_choice is none", () => {
  const tools = [{ type: "function", function: { name: "write", parameters: { a: "b" } } }];
  const messages = [{ role: "user", content: "hello" }];
  const result = applyWebPromptBudget(messages, tools, "none", 1000);
  assert.ok(!result.text.includes("wmadapter_tools"));
});


test("tool instructions preserve full system directive and complete tool schema", () => {
  const tools = [{ type: "function", function: { name: "write", parameters: { path: "string", content: "string" } } }];
  const messages = [
    { role: "system", content: [{ type: "text", text: "SYSTEM DIRECTIVE FULL TEXT" }] },
    { role: "user", content: "do it" },
  ];
  const bridged = injectWebToolBridge({ model: "m", messages, tools }, undefined);
  const result = buildHumanPrompt(bridged.messages, { hasTools: true, truncate: false });
  assert.ok(result.text.includes("SYSTEM DIRECTIVE FULL TEXT"));
  assert.ok(result.text.includes('"path":"string"') || result.text.includes('"path": "string"'));
  assert.ok(result.text.includes("<wmadapter_tools>"));
});

test("a 2000-char history message is kept whole or dropped whole", () => {
  const big = "a".repeat(2000);
  const fits = applyWebPromptBudget(
    [{ role: "system", content: "d" }, { role: "user", content: big }, { role: "user", content: "final" }],
    2500,
  );
  if (fits.text.includes(big)) {
    assert.ok(fits.text.includes(big));
  } else {
    assert.ok(!fits.text.includes("aaa"));
  }
  assert.throws(() =>
    applyWebPromptBudget(
      [{ role: "system", content: "d" }, { role: "user", content: big }, { role: "user", content: "final" }],
      10,
    ),
  );
});

test("history assistant tool call and matching results are removed as one unit", () => {
  const messages = [
    user("original request"),
    { role: "assistant", tool_calls: [{ id: "old-call", function: { name: "write", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "old-call", content: "old result" },
    user("current request"),
  ];
  const complete = applyWebPromptBudget(messages, 10_000);
  assert.ok(complete.text.includes("Tool call: write"));
  assert.ok(complete.text.includes("Tool result: [tool_call_id=\"old-call\"] old result"));

  const compact = applyWebPromptBudget(messages, 40);
  assert.ok(!compact.text.includes("Tool call: write"));
  assert.ok(!compact.text.includes("Tool result: [tool_call_id=\"old-call\"] old result"));
  assert.ok(compact.text.includes("current request"));
});

test("reused tool-call IDs across turns do not group current results with old history", () => {
  const messages = [
    user("old request"),
    { role: "assistant", tool_calls: [{ id: "reused", function: { name: "old_tool", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "reused", content: "old result" },
    user("current request"),
    { role: "assistant", tool_calls: [{ id: "reused", function: { name: "current_tool", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "reused", content: "current result" },
  ];

  const full = applyWebPromptBudget(messages, 10_000);
  assert.ok(full.text.includes("Tool call: old_tool"));
  assert.ok(full.text.includes("Tool result: [tool_call_id=\"reused\"] old result"));
  assert.ok(full.text.includes("current request"));
  assert.ok(full.text.includes("Tool call: current_tool"));
  assert.ok(full.text.includes("Tool result: [tool_call_id=\"reused\"] current result"));

  const compact = applyWebPromptBudget(messages, 155);
  assert.ok(!compact.text.includes("Tool call: old_tool"));
  assert.ok(!compact.text.includes("Tool result: [tool_call_id=\"reused\"] old result"));
  assert.ok(compact.text.includes("current request"));
  assert.ok(compact.text.includes("Tool call: current_tool"));
  assert.ok(compact.text.includes("Tool result: [tool_call_id=\"reused\"] current result"));
});

test("tool turn continuation survives budget pressure after dropping old history", () => {
  const messages = [
    { role: "system", content: "directive" },
    user("old history ".repeat(50)),
    user("current request"),
    { role: "assistant", tool_calls: [{ id: "c1", function: { name: "write", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  ];
  const result = applyWebPromptBudget(messages, 250);
  assert.ok(!result.text.includes("old history"), "old history must be dropped under actual budget pressure");
  assert.ok(result.text.includes("current request"));
  assert.ok(result.text.includes("Tool call: write"));
  assert.ok(result.text.includes("Tool result: [tool_call_id=\"c1\"] ok"));
});

test("orphan tool result is rejected with 400", () => {
  const messages = [
    { role: "system", content: "directive" },
    { role: "tool", tool_call_id: "c1", content: "ok" },
  ];
  assert.throws(() => applyWebPromptBudget(messages, 10000), /400|Web prompt budget/);
});
