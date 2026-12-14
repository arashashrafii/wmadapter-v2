/**
 * #43: focused unit coverage for the Python-parity error/idempotency contract.
 * HTTP-level behavior for all six cases lives in tests/python-parity.test.ts
 * (fixtures now assert them as expected, not gaps).
 */
import test from "node:test";
import assert from "node:assert/strict";

import { InferenceJobStore, JobIdempotencyConflict } from "../src/jobs";
import { providerFailureHttpError } from "../src/server/http/errors";
import { canonicalJson, requestFingerprint } from "../src/server/http/helpers";
import { HttpError } from "../src/validation";

const SECRET = "INTERNAL-DETAIL";

test("err-rate: provider rate-limit message maps to 429 without inventing Retry-After", () => {
  const err = providerFailureHttpError(new Error("Provider rate limited this submission (HTTP 429)."));
  assert.equal(err.statusCode, 429);
  assert.equal(err.code, "provider_rate_limited");
  assert.equal(err.headers?.["Retry-After"], undefined);
});

test("err-rate: a known provider delay is surfaced as Retry-After", () => {
  const rateLimited = Object.assign(new Error("slow down"), { retryAfter: 42 });
  const err = providerFailureHttpError(rateLimited);
  assert.equal(err.statusCode, 429);
  assert.equal(err.headers?.["Retry-After"], "42");

  const headerCarried = providerFailureHttpError(
    Object.assign(new Error("429"), { headers: { "Retry-After": "7" } }),
  );
  assert.equal(headerCarried.statusCode, 429);
  assert.equal(headerCarried.headers?.["Retry-After"], "7");
});

test("err-rate: typed HttpError passes through with its own Retry-After (web dispatch cap)", () => {
  const capacity = new HttpError(429, "deepseek_web is at capacity", { "Retry-After": "30" });
  assert.equal(providerFailureHttpError(capacity), capacity);
});

test("err-timeout: TimeoutError maps to 504 and suppresses the internal detail", () => {
  const timeout = Object.assign(new Error(SECRET), { name: "TimeoutError" });
  const err = providerFailureHttpError(timeout);
  assert.equal(err.statusCode, 504);
  assert.equal(err.code, "provider_timeout");
  assert.ok(!err.message.includes(SECRET));
});

test("err-crash: unexpected provider failure maps to 502 with detail suppressed", () => {
  const err = providerFailureHttpError(new Error(SECRET));
  assert.equal(err.statusCode, 502);
  assert.equal(err.code, "provider_internal_error");
  assert.ok(!err.message.includes(SECRET));
});

test("providerFailureHttpError: unknown non-error values still map to a suppressed 502", () => {
  assert.equal(providerFailureHttpError("boom").statusCode, 502);
  assert.equal(providerFailureHttpError(undefined).statusCode, 502);
});

test("providerFailureHttpError: operator-actionable resilience failures keep 503 and their message", () => {
  const breaker = Object.assign(new Error("circuit open for deepseek_web"), { name: "BreakerOpenError" });
  const err = providerFailureHttpError(breaker);
  assert.equal(err.statusCode, 503);
  assert.equal(err.message, "circuit open for deepseek_web");
});

test("idem-order: fingerprint is canonical across JSON key order, including nested objects", () => {
  const first = { model: "deepseek-chat", messages: [{ role: "user", content: "hello" }] };
  const reordered = { messages: [{ content: "hello", role: "user" }], model: "deepseek-chat" };
  assert.equal(requestFingerprint(first), requestFingerprint(reordered));
  assert.equal(canonicalJson(first), canonicalJson(reordered));
});

test("idem-order: a genuinely different payload still produces a different fingerprint", () => {
  const first = { model: "deepseek-chat", messages: [{ role: "user", content: "one" }] };
  const different = { model: "deepseek-chat", messages: [{ role: "user", content: "two" }] };
  assert.notEqual(requestFingerprint(first), requestFingerprint(different));
  // Array order is significant and must not be canonicalized away.
  assert.notEqual(canonicalJson({ ids: [1, 2] }), canonicalJson({ ids: [2, 1] }));
});

test("idem-order + idem-conflict: job store replays reordered payloads and rejects different ones under one key", async () => {
  const store = new InferenceJobStore();
  let submissions = 0;
  const factory = async () => {
    submissions += 1;
    return "done";
  };
  const first = store.create("job-1", "deepseek-chat", requestFingerprint({ a: 1, b: { c: 2, d: 3 } }), factory, "k-order");
  const replay = store.create("job-2", "deepseek-chat", requestFingerprint({ b: { d: 3, c: 2 }, a: 1 }), factory, "k-order");
  assert.equal(first.created, true);
  assert.equal(replay.created, false);
  assert.equal(replay.job.jobId, first.job.jobId);
  assert.throws(
    () => store.create("job-3", "deepseek-chat", requestFingerprint({ a: 9 }), factory, "k-order"),
    JobIdempotencyConflict,
  );
  assert.equal(await first.job.wait(), "done");
  assert.equal(submissions, 1);
});
