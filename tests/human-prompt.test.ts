import { strict as assert } from "node:assert";
import test from "node:test";
import type { ChatMessage } from "../src/contract";
import { buildHumanPrompt, stripNativeOnlyTools, WEB_TOOL_HINT } from "../src/server/prompt/humanPrompt";
import { extractToolCallsFromText, injectWebToolBridge } from "../src/server/providersV2";

const user = (content: string): ChatMessage => ({ role: "user", content });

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
  assert.ok(result.text.includes("Tool result: ok"));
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
