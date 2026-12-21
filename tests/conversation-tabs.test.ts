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

test("driver evicts the least recently used tab and expires idle tabs during another turn", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const root = await mkdtemp(join(tmpdir(), "wmadapter-tab-limits-"));
  const oldLimit = process.env.WMADAPTER_MAX_CONVERSATION_TABS;
  const oldIdle = process.env.WMADAPTER_CONVERSATION_TAB_IDLE_MS;
  process.env.WMADAPTER_MAX_CONVERSATION_TABS = "2";
  process.env.WMADAPTER_CONVERSATION_TAB_IDLE_MS = "60000";

  const driver = new PlaywrightDriver() as any;
  let releaseTurn!: () => void;
  let startTurn!: () => void;
  const turnGate = new Promise<void>((resolve) => { releaseTurn = resolve; });
  const turnStarted = new Promise<void>((resolve) => { startTurn = resolve; });
  t.after(async () => {
    releaseTurn();
    await driver.shutdown();
    await rm(root, { recursive: true, force: true });
    if (oldLimit === undefined) delete process.env.WMADAPTER_MAX_CONVERSATION_TABS;
    else process.env.WMADAPTER_MAX_CONVERSATION_TABS = oldLimit;
    if (oldIdle === undefined) delete process.env.WMADAPTER_CONVERSATION_TAB_IDLE_MS;
    else process.env.WMADAPTER_CONVERSATION_TAB_IDLE_MS = oldIdle;
  });

  const loginUrl = "http://127.0.0.1/";
  const newPage = () => {
    let closed = false;
    let onClose: (() => void) | undefined;
    return {
      close: async () => { closed = true; onClose?.(); },
      on: (_event: string, callback: () => void) => { onClose = callback; },
      isClosed: () => closed,
      url: () => loginUrl,
      goto: async () => null,
    };
  };
  driver.loadPlaywright = async () => ({});
  driver.openContext = async () => ({
    pages: () => [newPage()],
    newPage: async () => newPage(),
    on: () => {},
    close: async () => {},
  });
  const cfg = { id: "ai_studio_web", profileDir: root, loginUrl, encryptedStorageState: "" };
  driver.aiStudioAdapter.inferOnPlaywrightPage = async (_page: unknown, _cfg: unknown, model: string) => {
    if (model === "held-turn") {
      startTurn();
      await turnGate;
    }
    return { content: "OK", finish_reason: "stop" };
  };
  const turn = (conversationId: string, model = "fixture") =>
    driver.infer(cfg, model, [{ role: "user", content: "Hello" }], null, true, false, { conversationId });

  await turn("a");
  await turn("b");
  const pages = driver.sessions.get(root).conversationPages;
  const b = pages.get("b");
  await turn("a");
  process.env.WMADAPTER_CONVERSATION_TAB_IDLE_MS = "100";
  await turn("c");
  assert.equal(b.isClosed(), true);
  assert.deepEqual([...pages.keys()], ["a", "c"]);

  const c = pages.get("c");
  await turn("a");
  const held = turn("a", "held-turn");
  await turnStarted;
  const a = pages.get("a");
  for (let attempt = 0; attempt < 50 && !c.isClosed(); attempt++) await sleep(20);
  assert.equal(c.isClosed(), true);
  assert.equal(a.isClosed(), false);
  assert.deepEqual([...pages.keys()], ["a"]);
  releaseTurn();
  await held;
});
