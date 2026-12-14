import test from "node:test";
import assert from "node:assert/strict";
import { ChallengeLinkManager } from "../src/server/resilience/challengeLinks";

function manager() {
  const store = {
    get: () => ({ settings: { publicBaseUrl: "", challengePinEnabled: false, challengePinHash: "" }, webProviders: {} }),
    appendLog: () => undefined,
  } as never;
  return new ChallengeLinkManager(store);
}

test("cookie validation completion is one-time and never resolves a second time", () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "validation-1", challengeType: "captcha",
    driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "encrypted-candidate",
  });
  assert.equal(links.getCookieValidationCandidate(attempt.token), "encrypted-candidate");
  assert.equal(links.claimCookieValidation(attempt.token), "encrypted-candidate");
  assert.equal(links.beginCookieValidationFinish(attempt.token), true);
  assert.equal(links.completeCookieValidation(attempt.token, "QWEN_OK"), true);
  assert.equal(links.completeCookieValidation(attempt.token, "again"), false);
  assert.deepEqual(links.cookieValidationStatus(attempt.jti), {
    status: "succeeded", challengeUrl: attempt.challengeUrl, result: "QWEN_OK",
  });
  assert.equal(links.getCookieValidationCandidate(attempt.token), null);
});

test("cancelled cookie validation releases its candidate and cannot complete", async () => {
  const links = manager();
  let cleanupCount = 0;
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "validation-2", challengeType: "captcha",
    driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "encrypted-candidate",
  });
  assert.equal(await links.cancelCookieValidation(attempt.jti), true);
  assert.equal(links.bindCookieValidationCleanup(attempt.token, () => { cleanupCount += 1; }), false);
  assert.equal(links.getCookieValidationCandidate(attempt.token), null);
  assert.equal(links.completeCookieValidation(attempt.token, "late"), false);
  assert.equal(links.cookieValidationStatus(attempt.jti)?.status, "cancelled");
});

test("only one challenge socket can claim and finish an attempt", () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "validation-4", challengeType: "captcha",
    driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "candidate",
  });
  assert.equal(links.claimCookieValidation(attempt.token), "candidate");
  assert.equal(links.claimCookieValidation(attempt.token), null);
  assert.equal(links.beginCookieValidationFinish(attempt.token), true);
  assert.equal(links.beginCookieValidationFinish(attempt.token), false);
  assert.equal(links.completeCookieValidation(attempt.token, "ok"), true);
});

test("failed validation records a result and awaits resource cleanup", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "validation-5", challengeType: "captcha",
    driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "candidate",
  });
  links.claimCookieValidation(attempt.token);
  links.beginCookieValidationFinish(attempt.token);
  let closed = false;
  links.bindCookieValidationCleanup(attempt.token, async () => { await Promise.resolve(); closed = true; });
  assert.equal(await links.failCookieValidation(attempt.token, "Validation failed: mock"), true);
  assert.equal(closed, true);
  assert.equal(links.cookieValidationStatus(attempt.jti)?.status, "failed");
  assert.equal(links.cookieValidationStatus(attempt.jti)?.result, "Validation failed: mock");
});

test("expired cookie validation releases its candidate", () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "validation-3", challengeType: "captcha",
    driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "encrypted-candidate",
  });
  const now = Date.now;
  try {
    Date.now = () => now() + 700_000;
    assert.equal(links.cookieValidationStatus(attempt.jti)?.status, "expired");
    assert.equal(links.getCookieValidationCandidate(attempt.token), null);
  } finally {
    Date.now = now;
  }
});

test("expiry closes and removes attempt resources without a WebSocket", async () => {
  const links = manager();
  let callback: (() => void) | undefined;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => {
    callback = fn;
    return { unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  try {
    const attempt = links.createChallengeSession({
      providerId: "qwen_web", providerName: "Qwen", jobId: "validation-6", challengeType: "captcha",
      driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "candidate",
    });
    let closed = false;
    links.bindCookieValidationCleanup(attempt.token, async () => { await Promise.resolve(); closed = true; });
    assert.ok(callback);
    await callback();
    assert.equal(closed, true);
    assert.equal(links.cookieValidationStatus(attempt.jti)?.status, "expired");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});
