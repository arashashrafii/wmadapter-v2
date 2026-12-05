import { strict as assert } from "node:assert";
import test from "node:test";
import { WebDispatchLimiter } from "../src/server/routing/webDispatchLimiter";

test("web dispatch capacity rolls exactly at the 60-second boundary", async () => {
  let now = 1_000;
  const limiter = new WebDispatchLimiter(() => now);
  await limiter.dispatch("web-a", 2, () => false, async () => "sent");
  now += 1_000;
  await limiter.dispatch("web-a", 2, () => false, async () => "sent");
  await assert.rejects(limiter.dispatch("web-a", 2, () => false, async () => "must not send"),
    (error: unknown) => error instanceof Error && "statusCode" in error && error.statusCode === 429 &&
      error.message.includes("2/2") && "headers" in error && Boolean(error.headers));
  now = 61_000;
  await limiter.dispatch("web-a", 2, () => false, async () => "sent at boundary");
  assert.equal(limiter.usage("web-a"), 2);
});

test("cancellation before dispatch consumes no capacity", async () => {
  const limiter = new WebDispatchLimiter(() => 5_000);
  let submitted = false;
  await assert.rejects(limiter.dispatch("web-a", 1, () => true, async () => { submitted = true; }), /cancelled before web provider dispatch/);
  assert.equal(submitted, false);
  assert.equal(limiter.usage("web-a"), 0);
});

test("web capacity is isolated per provider", async () => {
  const limiter = new WebDispatchLimiter(() => 5_000);
  await limiter.dispatch("web-a", 1, () => false, async () => undefined);
  await limiter.dispatch("web-b", 1, () => false, async () => undefined);
  assert.equal(limiter.usage("web-a"), 1);
  assert.equal(limiter.usage("web-b"), 1);
});
