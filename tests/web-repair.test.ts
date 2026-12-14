import { strict as assert } from "node:assert";
import test from "node:test";
import { buildWebProviderInferenceWrapper } from "../src/server/providersV2";

const tools = [{ function: { name: "lookup", parameters: { type: "object" } } }];
const cfg = { id: "deepseek_web", antiBot: {} } as never;
function run(first: () => Promise<any>, repair?: () => Promise<any>, afterTool = false) {
  let dispatches = 0;
  const resilience = {
    enqueueWebTurn: (_id: string, _cfg: unknown, fn: () => Promise<any>) => fn(),
    dispatchWindow: { assertCapacity() {} },
    markHalfOpenProbeStart() {}, recordSuccess() {}, recordFailure() {}, freezeOnChallenge() {}, markDomDrift() {},
  } as never;
  const store = { update() {} } as never;
  const wrapped = buildWebProviderInferenceWrapper(cfg, store, resilience, async () => {
    dispatches++;
    return first();
  }, tools, repair ? async () => { dispatches++; return repair(); } : undefined, afterTool);
  return wrapped.then((result) => ({ result, dispatches }));
}
const valid = { content: "Done.", finish_reason: "stop", submissionConfirmed: true };

test("one confirmed empty post-tool reply gets one repair and no tool execution", async () => {
  const { result, dispatches } = await run(async () => ({ ...valid, content: "" }), async () => valid, true);
  assert.equal(dispatches, 2);
  assert.equal(result.content, "Done.");
});

test("one confirmed invalid tool protocol gets one repair", async () => {
  const { result, dispatches } = await run(async () => ({ ...valid, content: '<tool_call>{oops}</tool_call>' }), async () => valid);
  assert.equal(dispatches, 2);
  assert.equal(result.content, "Done.");
  assert.equal(result.tool_calls, undefined);
});

test("uncertain submissions and provider errors never retry", async () => {
  let called = false;
  const { dispatches } = await run(async () => ({ ...valid, content: "", submissionConfirmed: false }), async () => { called = true; return valid; }, true);
  assert.equal(dispatches, 1);
  assert.equal(called, false);
  await assert.rejects(run(async () => { throw Object.assign(new Error("captcha"), { challengeType: "captcha" }); }, async () => valid, true));
});

test("a second invalid response fails explicitly after exactly one repair", async () => {
  const bad = { ...valid, content: "", submissionConfirmed: true };
  await assert.rejects(run(async () => bad, async () => bad, true), /one safe repair/);
});

test("repair responses cannot execute a tool call", async () => {
  const toolReply = { ...valid, content: '<tool_call>{"name":"lookup","arguments":{}}</tool_call>' };
  await assert.rejects(run(async () => ({ ...valid, content: '<tool_call>{oops}</tool_call>' }), async () => toolReply));
});
