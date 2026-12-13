import assert from "node:assert/strict";
import test from "node:test";
import { ConversationTabs } from "../src/server/browser/conversationTabs";

test("conversation tabs isolate parallel work and drain admitted operations", async () => {
  let opened = 0;
  const tabs = new ConversationTabs(async () => ({
    id: ++opened,
    closed: false,
    async close() { this.closed = true; },
  }));
  const [a, again, b] = await Promise.all(
    ["a", "a", "b"].map((id) => tabs.run(id, async (tab) => tab)),
  );
  assert.equal(opened, 2);
  assert.equal(a, again);
  assert.notEqual(a, b);
  await tabs.close("a");
  assert.equal(a.closed, true);
  assert.equal(b.closed, false);

  let finish!: () => void;
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const work = tabs.run("b", async (tab) => {
    await gate;
    assert.equal(tab, b);
    assert.equal(tab.closed, false);
  });
  const shutdown = tabs.shutdown();
  await assert.rejects(tabs.run("c", async () => {}), /shutting down/);
  finish();
  await Promise.all([work, shutdown]);
  assert.equal(b.closed, true);
});
