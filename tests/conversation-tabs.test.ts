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

test("driver shutdown waits for admitted profile work and rejects new work", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver();
  const internals = driver as unknown as {
    queueProfileOperation<T>(profile: string, run: () => Promise<T>): Promise<T>;
  };
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const completed: number[] = [];
  const first = internals.queueProfileOperation("local", async () => {
    await gate;
    completed.push(1);
  });
  const second = internals.queueProfileOperation("local", async () => {
    completed.push(2);
  });
  const shutdown = driver.shutdown();
  assert.equal(driver.shutdown(), shutdown);
  await assert.rejects(internals.queueProfileOperation("local", async () => {}), /shutting down/);
  assert.deepEqual(completed, []);
  release();
  await Promise.all([first, second, shutdown]);
  assert.deepEqual(completed, [1, 2]);
});
