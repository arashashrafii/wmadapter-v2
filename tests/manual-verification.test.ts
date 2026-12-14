import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import express from "express";

import { registerProviderRoutes } from "../src/server/app/routes/providers";
import { registerChallengeRoutes } from "../src/server/app/routes/challenge";
import { registerErrorHandler } from "../src/server/app/index";
import { ChallengeLinkManager } from "../src/server/resilience/challengeLinks";
import {
  classifyChallengeFailure,
  toManualVerificationState,
} from "../src/server/resilience/manualVerification";
import type { AppContext } from "../src/server/app/context";
import { encryptSecret } from "../src/server/crypto";
import { ResilienceManager } from "../src/server/resilience";
import { FileStoreRepository } from "../src/server/store";
import { SmartGatewayRouter } from "../src/server/routerV2";
import type { BrowserDriver } from "../src/server/browserDriver";

/* -------------------------------------------------------------------------- */
/* Pure contract: classification + state mapping                              */
/* -------------------------------------------------------------------------- */

test("classifyChallengeFailure extracts the driver classification only", () => {
  assert.deepEqual(
    classifyChallengeFailure(Object.assign(new Error("turnstile"), { challengeType: "cloudflare" })),
    { type: "cloudflare", detail: "turnstile" },
  );
  // Frozen-provider errors carry the same property.
  assert.deepEqual(
    classifyChallengeFailure(Object.assign(new Error("frozen"), { challengeType: "captcha" })),
    { type: "captcha", detail: "frozen" },
  );
  // The driver's failedChallenge snapshot is the fallback source.
  assert.deepEqual(
    classifyChallengeFailure(new Error("boom"), { type: "login_wall", detail: "sign in" }),
    { type: "login_wall", detail: "sign in" },
  );
  assert.deepEqual(
    classifyChallengeFailure(Object.assign(new Error("boom"), { challengeType: "captcha" }), {
      type: "cloudflare",
      detail: "edge",
    }),
    { type: "cloudflare", detail: "edge" },
  );
  // Unclassified failures stay unclassified.
  assert.equal(classifyChallengeFailure(new Error("plain failure")), null);
  assert.equal(classifyChallengeFailure(new Error("x"), { type: "nope", detail: "x" }), null);
  assert.equal(classifyChallengeFailure(null), null);
});

test("manual verification states map pending to waiting", () => {
  assert.equal(toManualVerificationState("pending"), "waiting");
  assert.equal(toManualVerificationState("resolved"), "resolved");
  assert.equal(toManualVerificationState("expired"), "expired");
  assert.equal(toManualVerificationState("cancelled"), "cancelled");
});

/* -------------------------------------------------------------------------- */
/* Manager lifecycle (generic attempts; cookie validation stays separate)     */
/* -------------------------------------------------------------------------- */

function manager() {
  const store = {
    get: () => ({ settings: { publicBaseUrl: "", challengePinEnabled: false, challengePinHash: "" }, webProviders: {} }),
    appendLog: () => undefined,
  } as never;
  return new ChallengeLinkManager(store);
}

test("generic attempt: waiting -> resolved once, single resume claim, result recorded once", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "deepseek_web", providerName: "DeepSeek", jobId: "job-1", challengeType: "captcha",
    driverMode: "simulated", purpose: "provider_test_chat",
  });
  assert.equal(links.getManualVerificationStatus(attempt.jti)?.state, "waiting");
  assert.equal(links.claimManualVerificationResume(attempt.jti), false, "cannot resume before verification");

  const waiter = links.waitForResolution(attempt.jti, 5_000);
  assert.ok(links.resolveToken(attempt.token));
  assert.equal(await waiter, "resolved");
  assert.equal(links.resolveToken(attempt.token), null, "token is one-time");

  assert.equal(links.claimManualVerificationResume(attempt.jti), true);
  assert.equal(links.claimManualVerificationResume(attempt.jti), false, "resume is exactly once");
  assert.equal(links.completeManualVerification(attempt.jti, { result: "OK" }), true);
  assert.equal(links.completeManualVerification(attempt.jti, { result: "again" }), false);

  const status = links.getManualVerificationStatus(attempt.jti);
  assert.equal(status?.state, "resolved");
  assert.equal(status?.result, "OK");
  assert.equal(status?.challengeType, "captcha");

  const pub = links.getPublicChallengeInfo(attempt.token);
  assert.equal(pub?.state, "resolved");
  assert.equal(pub?.attemptId, attempt.jti);
  assert.equal(pub?.purpose, "provider_test_chat");
});

test("generic cancel wakes the holder and burns the token", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "z_ai_web", providerName: "Z.ai", jobId: "job-2", challengeType: "cloudflare",
    driverMode: "simulated", purpose: "chat_stream",
  });
  const waiter = links.waitForResolution(attempt.jti, 5_000);
  assert.equal(links.cancelManualVerification(attempt.jti), true);
  assert.equal(await waiter, "cancelled");
  assert.equal(links.cancelManualVerification(attempt.jti), false);
  assert.equal(links.resolveToken(attempt.token), null);
  assert.equal(links.getManualVerificationStatus(attempt.jti)?.state, "cancelled");
});

test("generic attempt expires lazily and wakes the holder with a timeout", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "ai_studio_web", providerName: "AI Studio", jobId: "job-3", challengeType: "captcha",
    driverMode: "simulated", purpose: "provider_test_chat",
  });
  const waiter = links.waitForResolution(attempt.jti, 60_000);
  const now = Date.now;
  try {
    Date.now = () => now() + 700_000;
    assert.equal(links.getManualVerificationStatus(attempt.jti)?.state, "expired");
  } finally {
    Date.now = now;
  }
  assert.equal(await waiter, "timeout");
  assert.equal(links.resolveToken(attempt.token), null);
});

test("generic helpers refuse cookie-validation attempts (#23 lifecycle untouched)", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "validation-9", challengeType: "captcha",
    driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "candidate",
  });
  assert.equal(links.getManualVerificationStatus(attempt.jti), null);
  assert.equal(links.cancelManualVerification(attempt.jti), false);
  assert.equal(links.claimManualVerificationResume(attempt.jti), false);
  assert.equal(links.cookieValidationStatus(attempt.jti)?.status, "pending");
  assert.equal(await links.cancelCookieValidation(attempt.jti), true);
});

test("listActiveHolds carries attempt id and waiting state", () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "job-4", challengeType: "login_wall",
    driverMode: "playwright", purpose: "chat_stream",
  });
  const holds = links.listActiveHolds();
  assert.equal(holds.length, 1);
  assert.equal(holds[0].attemptId, attempt.jti);
  assert.equal(holds[0].state, "waiting");
  assert.equal(holds[0].challengeType, "login_wall");
});

test("two holders wake resolved but only the first claim resumes (axis 1)", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "deepseek_web", providerName: "DeepSeek", jobId: "job-two-holders", challengeType: "captcha",
    driverMode: "simulated", purpose: "provider_test_chat",
  });
  let reruns = 0;
  const holder = async () => {
    const outcome = await links.waitForResolution(attempt.jti, 5_000);
    if (outcome === "resolved" && links.claimManualVerificationResume(attempt.jti)) reruns += 1;
  };
  const first = holder();
  const second = holder();
  assert.ok(links.resolveToken(attempt.token));
  await Promise.all([first, second]);
  assert.equal(reruns, 1, "exactly one holder may resume the original operation");
});

test("waitForResolution on an already-expired attempt returns timeout immediately (axis 1)", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "deepseek_web", providerName: "DeepSeek", jobId: "job-late-waiter", challengeType: "captcha",
    driverMode: "simulated", purpose: "provider_test_chat",
  });
  assert.equal(await links.waitForResolution(attempt.jti, 1_000), "timeout");
  assert.equal(links.getManualVerificationStatus(attempt.jti)?.state, "expired");
  const late = await Promise.race([
    links.waitForResolution(attempt.jti, 60_000),
    new Promise((resolve) => setTimeout(() => resolve("still-waiting"), 300)),
  ]);
  assert.equal(late, "timeout", "an expired attempt must not hold a late waiter for the full timeout");
});

test("hold timeout wakes every waiter, not only the timing-out holder (axis 1/2)", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "job-two-waiters-timeout", challengeType: "cloudflare",
    driverMode: "simulated", purpose: "chat_stream",
  });
  const short = links.waitForResolution(attempt.jti, 1_000);
  const long = links.waitForResolution(attempt.jti, 60_000);
  assert.equal(await short, "timeout");
  const longOutcome = await Promise.race([
    long,
    new Promise((resolve) => setTimeout(() => resolve("still-waiting"), 300)),
  ]);
  assert.equal(longOutcome, "timeout", "expiry must free every holder's slot/waiter");
  assert.equal(links.listActiveHolds().length, 0);
});

test("a cancelled attempt's token stays dead after the consumed-jti prune (axis 1/2)", () => {
  const links = manager();
  const victim = links.createChallengeSession({
    providerId: "z_ai_web", providerName: "Z.ai", jobId: "job-prune-victim", challengeType: "captcha",
    driverMode: "simulated", purpose: "provider_test_chat",
  });
  assert.equal(links.cancelManualVerification(victim.jti), true);
  // Push >1000 consumed jtis so pruneExpired drops the oldest 200 (victim included).
  for (let i = 0; i < 1100; i++) {
    const filler = links.createChallengeSession({
      providerId: "z_ai_web", providerName: "Z.ai", jobId: `job-prune-filler-${i}`, challengeType: "captcha",
      driverMode: "simulated", purpose: "provider_test_chat",
    });
    assert.ok(links.resolveToken(filler.token));
  }
  assert.equal(links.resolveToken(victim.token), null, "a cancelled token must never resolve again");
  assert.equal(links.getManualVerificationStatus(victim.jti)?.state, "cancelled");
});

test("cancelByJobId (chat job cancel) leaves cookie-validation attempts to #23 (axis 3)", async () => {
  const links = manager();
  const attempt = links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "cookie-check-1", challengeType: "captcha",
    driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "candidate",
  });
  links.cancelByJobId("cookie-check-1");
  assert.equal(links.getCookieValidationCandidate(attempt.token), "candidate");
  assert.equal(links.cookieValidationStatus(attempt.jti)?.status, "pending");
  assert.equal(await links.cancelCookieValidation(attempt.jti), true);
});

test("repeated cancelled/resolved attempts leave no active holds or live tokens (axis 2)", () => {
  const links = manager();
  const attempts: Array<{ jti: string; token: string }> = [];
  for (let i = 0; i < 25; i++) {
    const attempt = links.createChallengeSession({
      providerId: "ai_studio_web", providerName: "AI Studio", jobId: `job-repeat-${i}`, challengeType: "captcha",
      driverMode: "simulated", purpose: "provider_test_chat",
    });
    attempts.push(attempt);
    if (i % 2 === 0) {
      assert.equal(links.cancelManualVerification(attempt.jti), true);
    } else {
      assert.ok(links.resolveToken(attempt.token));
      assert.equal(links.claimManualVerificationResume(attempt.jti), true);
    }
  }
  assert.equal(links.listActiveHolds().length, 0, "no leaked active holds after repeated attempts");
  for (const [i, attempt] of attempts.entries()) {
    assert.equal(links.resolveToken(attempt.token), null, `attempt ${i} token must stay dead`);
    assert.equal(links.claimManualVerificationResume(attempt.jti), false, `attempt ${i} must not resume again`);
    assert.equal(
      links.getManualVerificationStatus(attempt.jti)?.state,
      i % 2 === 0 ? "cancelled" : "resolved",
    );
  }
});

/* -------------------------------------------------------------------------- */
/* Admin diagnostics routes: every browser-backed provider, mock driver       */
/* -------------------------------------------------------------------------- */

const WEB_PROVIDER_IDS = ["deepseek_web", "qwen_web", "ai_studio_web", "z_ai_web"] as const;

async function until(check: () => unknown, label: string) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

async function setup(
  t: import("node:test").TestContext,
  providerId: (typeof WEB_PROVIDER_IDS)[number],
  opts: { holdSeconds?: number; challengeViaSnapshotOnly?: boolean } = {},
) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "manual-verification-"));
  process.env.WMADAPTER_DATA_DIR = dataDir;
  process.env.WMADAPTER_MASTER_KEY = "manual-verification-test-key";
  process.env.WMADAPTER_SESSION_SECRET = "manual-verification-test-secret";

  const wp = (id: string) => ({
    id, name: id, models: ["m1"], enabled: true, loginUrl: "https://example.invalid/",
    profileDir: path.join(dataDir, id), encryptedStorageState: "saved",
    proxy: { enabled: false, url: "" }, antiBot: { maxRequestsPerMinute: 0 },
  });
  const store = {
    get: () => ({
      settings: {
        publicBaseUrl: "", challengePinEnabled: false, challengePinHash: "",
        challengeHoldTimeoutSeconds: opts.holdSeconds ?? 30, challengeFallbackStatus: 503,
      },
      webProviders: Object.fromEntries(WEB_PROVIDER_IDS.map((id) => [id, wp(id)])),
    }),
    update: () => undefined,
    appendLog: () => undefined,
  };
  const log = { inferCalls: 0, healthCalls: 0, resumed: [] as string[], frozen: [] as string[] };
  let challenged = true;
  let probeChallenged = true;
  const driver: Record<string, unknown> = {
    mode: "playwright",
    failedChallenge: null,
    async infer() {
      log.inferCalls += 1;
      if (challenged) {
        challenged = false;
        driver.failedChallenge = { type: "captcha", detail: "mock challenge" };
        if (opts.challengeViaSnapshotOnly) throw new Error("mock challenge");
        throw Object.assign(new Error("mock challenge"), { challengeType: "captcha" });
      }
      driver.failedChallenge = null;
      return { content: "OK" };
    },
    async checkHealth() {
      log.healthCalls += 1;
      if (probeChallenged) {
        probeChallenged = false;
        return { ok: false, challengeType: "captcha", detail: "mock probe challenge", driverMode: "playwright" };
      }
      return { ok: true, challengeType: null, detail: "healthy", driverMode: "playwright" };
    },
    async closeProfile() {},
  };
  const links = new ChallengeLinkManager(store as never);
  const ctx = {
    store, startedAtMs: Date.now(),
    resilience: {
      resumeProvider: (id: string) => { log.resumed.push(id); },
      freezeOnChallenge: (id: string) => { log.frozen.push(id); },
      dispatchWindow: { reserve: async () => undefined },
    },
    router: {
      getBrowserDriver: () => driver,
      challengeLinks: links,
      discovery: { discoverForProvider: async () => null },
    },
  } as unknown as AppContext;

  const app = express();
  app.use(express.json());
  registerProviderRoutes(app, ctx);
  registerChallengeRoutes(app, ctx);
  registerErrorHandler(app);
  const server = createServer(app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const host = `127.0.0.1:${address.port}`;
  const request = async (url: string, method = "GET", body?: unknown) => {
    const res = await fetch(`http://${host}${url}`, {
      method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  const tokenOf = (challengeUrl: string) => new URL(challengeUrl).pathname.split("/").pop()!;
  const pollStatus = async (attemptId: string) =>
    (await request(`/admin/manual-verification/${attemptId}`)).body;
  return { providerId, request, tokenOf, pollStatus, log, links };
}

for (const providerId of WEB_PROVIDER_IDS) {
  test(`test-chat holds on challenge and resumes exactly once (${providerId})`, async (t) => {
    const s = await setup(t, providerId, { challengeViaSnapshotOnly: providerId === "deepseek_web" });
    const started = await s.request(`/admin/providers/${providerId}/test-chat`, "POST");
    assert.equal(started.status, 202, JSON.stringify(started.body));
    assert.equal(started.body.pending, true);
    assert.equal(started.body.state, "waiting");
    assert.equal(started.body.challengeType, "captcha");
    assert.match(String(started.body.challengeUrl), /\/challenge\//);
    const attemptId = String(started.body.attemptId);
    assert.ok(attemptId);
    assert.equal(s.log.inferCalls, 1);

    // The provider slot stays owned by the held attempt.
    const blocked = await s.request(`/admin/providers/${providerId}/test-chat`, "POST");
    assert.equal(blocked.status, 409);

    assert.equal((await s.pollStatus(attemptId)).state, "waiting");

    const token = s.tokenOf(started.body.challengeUrl);
    const verified = await s.request(`/api/challenge/${token}/verify`, "POST", {});
    assert.equal(verified.status, 200);
    const reused = await s.request(`/api/challenge/${token}/verify`, "POST", {});
    assert.equal(reused.status, 410, "one-time link cannot verify twice");

    await until(async () => (await s.pollStatus(attemptId)).result === "OK", "resumed result");
    const done = await s.pollStatus(attemptId);
    assert.equal(done.state, "resolved");
    assert.equal(done.providerId, providerId);
    assert.equal(s.log.inferCalls, 2, "original turn re-ran exactly once");
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(s.log.inferCalls, 2, "polling never re-runs the turn");

    // Slot released after the attempt finished.
    const again = await s.request(`/admin/providers/${providerId}/test-chat`, "POST");
    assert.equal(again.status, 200);
    assert.equal(again.body.reply, "OK");
    assert.equal(s.log.inferCalls, 3);
  });
}

test("cancelling a held test-chat releases the slot without resuming", async (t) => {
  const s = await setup(t, "qwen_web");
  const started = await s.request("/admin/providers/qwen_web/test-chat", "POST");
  assert.equal(started.status, 202);
  const attemptId = String(started.body.attemptId);

  const cancelled = await s.request(`/admin/manual-verification/${attemptId}`, "DELETE");
  assert.equal(cancelled.body.cancelled, true);
  assert.equal((await s.pollStatus(attemptId)).state, "cancelled");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(s.log.inferCalls, 1, "cancelled attempt must not resume");

  const token = s.tokenOf(started.body.challengeUrl);
  assert.equal((await s.request(`/api/challenge/${token}/verify`, "POST", {})).status, 410);

  const again = await s.request("/admin/providers/qwen_web/test-chat", "POST");
  assert.equal(again.status, 200, "slot released after cancel");
});

test("an expired held test-chat reports expired and never resumes", async (t) => {
  const s = await setup(t, "deepseek_web", { holdSeconds: 1 });
  const started = await s.request("/admin/providers/deepseek_web/test-chat", "POST");
  assert.equal(started.status, 202);
  const attemptId = String(started.body.attemptId);

  await until(async () => (await s.pollStatus(attemptId)).state === "expired", "expiry");
  assert.equal(s.log.inferCalls, 1);

  const token = s.tokenOf(started.body.challengeUrl);
  assert.equal((await s.request(`/api/challenge/${token}/verify`, "POST", {})).status, 410);
});

for (const providerId of ["ai_studio_web", "z_ai_web"] as const) {
  test(`doctor probe exposes a waiting verification and re-runs once (${providerId})`, async (t) => {
    const s = await setup(t, providerId);
    const res = await s.request(`/admin/providers/${providerId}/action`, "POST", { action: "run_doctor" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, false);
    assert.equal(res.body.pending, true);
    assert.equal(res.body.verification.state, "waiting");
    assert.equal(res.body.verification.challengeType, "captcha");
    assert.match(String(res.body.verification.challengeUrl), /\/challenge\//);
    assert.deepEqual(s.log.frozen, [providerId]);
    assert.equal(s.log.healthCalls, 1);

    const token = s.tokenOf(res.body.verification.challengeUrl);
    assert.equal((await s.request(`/api/challenge/${token}/verify`, "POST", {})).status, 200);

    const attemptId = String(res.body.verification.attemptId);
    await until(async () => (await s.pollStatus(attemptId)).result === "healthy", "doctor resume");
    assert.equal(s.log.healthCalls, 2, "probe re-ran exactly once");
    assert.ok(s.log.resumed.includes(providerId));
  });
}

/* -------------------------------------------------------------------------- */
/* Race coverage: concurrent verify, verify-vs-cancel (axis 1)                */
/* -------------------------------------------------------------------------- */

test("concurrent duplicate verify calls succeed exactly once (second is 410)", async (t) => {
  const s = await setup(t, "qwen_web");
  const started = await s.request("/admin/providers/qwen_web/test-chat", "POST");
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const attemptId = String(started.body.attemptId);
  const token = s.tokenOf(started.body.challengeUrl);
  const [a, b] = await Promise.all([
    s.request(`/api/challenge/${token}/verify`, "POST", {}),
    s.request(`/api/challenge/${token}/verify`, "POST", {}),
  ]);
  assert.deepEqual(
    [a.status, b.status].sort((x, y) => x - y),
    [200, 410],
    "exactly one concurrent verify may consume the one-time token",
  );
  await until(async () => (await s.pollStatus(attemptId)).result === "OK", "resumed once");
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(s.log.inferCalls, 2, "the held turn re-ran exactly once despite concurrent verifies");
});

test("verify racing cancel has exactly one winner and a consistent outcome (axis 1)", async (t) => {
  const s = await setup(t, "z_ai_web");
  const started = await s.request("/admin/providers/z_ai_web/test-chat", "POST");
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const attemptId = String(started.body.attemptId);
  const token = s.tokenOf(started.body.challengeUrl);
  const [verified, cancelled] = await Promise.all([
    s.request(`/api/challenge/${token}/verify`, "POST", {}),
    s.request(`/admin/manual-verification/${attemptId}`, "DELETE"),
  ]);
  const verifyWon = verified.status === 200;
  const cancelWon = cancelled.body.cancelled === true;
  assert.notEqual(
    verifyWon,
    cancelWon,
    `verify status=${verified.status} cancel body=${JSON.stringify(cancelled.body)}`,
  );
  if (verifyWon) {
    await until(async () => (await s.pollStatus(attemptId)).result === "OK", "verify-won resume");
    assert.equal(s.log.inferCalls, 2);
  } else {
    assert.equal(verified.status, 410);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(s.log.inferCalls, 1, "cancelled attempt must not resume");
    assert.equal((await s.pollStatus(attemptId)).state, "cancelled");
  }
});

test("generic manual-verification endpoints refuse cookie-validation attempts (#23 separation)", async (t) => {
  const s = await setup(t, "qwen_web");
  const attempt = s.links.createChallengeSession({
    providerId: "qwen_web", providerName: "Qwen", jobId: "cookie-check-http", challengeType: "captcha",
    driverMode: "simulated", purpose: "cookie_validation", validationCandidate: "candidate",
  });
  const status = await s.request(`/admin/manual-verification/${attempt.jti}`);
  assert.equal(status.status, 404, "cookie-validation attempts are invisible to the generic status endpoint");
  const del = await s.request(`/admin/manual-verification/${attempt.jti}`, "DELETE");
  assert.equal(del.body.cancelled, false, "generic cancel must not consume a #23 attempt");
  assert.equal(s.links.cookieValidationStatus(attempt.jti)?.status, "pending");
  assert.equal(await s.links.cancelCookieValidation(attempt.jti), true);
});

/* -------------------------------------------------------------------------- */
/* Chat stream (router) races: snapshot classification + resumed failure     */
/* -------------------------------------------------------------------------- */

function setupChallengeRouter(driver: BrowserDriver) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "manual-verification-router-"));
  const prev = {
    data: process.env.WMADAPTER_DATA_DIR,
    profiles: process.env.WMADAPTER_PROFILES_DIR,
    key: process.env.WMADAPTER_MASTER_KEY,
    secret: process.env.WMADAPTER_SESSION_SECRET,
  };
  process.env.WMADAPTER_DATA_DIR = path.join(root, "data");
  process.env.WMADAPTER_PROFILES_DIR = path.join(root, "profiles");
  process.env.WMADAPTER_MASTER_KEY = "manual-verification-router-key";
  process.env.WMADAPTER_SESSION_SECRET = "manual-verification-router-secret";
  fs.mkdirSync(process.env.WMADAPTER_DATA_DIR, { recursive: true });
  fs.mkdirSync(process.env.WMADAPTER_PROFILES_DIR, { recursive: true });
  const store = new FileStoreRepository();
  store.update((draft) => {
    draft.webProviders.deepseek_web.enabled = true;
    draft.webProviders.deepseek_web.antiBot.minJitterMs = 0;
    draft.webProviders.deepseek_web.antiBot.maxJitterMs = 0;
    draft.webProviders.deepseek_web.encryptedStorageState = encryptSecret("{}");
    draft.settings.challengeHoldTimeoutSeconds = 30;
    draft.settings.challengeFallbackStatus = 503;
  });
  const resilience = new ResilienceManager(store);
  const router = new SmartGatewayRouter(store, resilience, driver);
  const cleanup = () => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    for (const [name, value] of [
      ["WMADAPTER_DATA_DIR", prev.data],
      ["WMADAPTER_PROFILES_DIR", prev.profiles],
      ["WMADAPTER_MASTER_KEY", prev.key],
      ["WMADAPTER_SESSION_SECRET", prev.secret],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  return { router, cleanup };
}

function challengeRouterDriver(infer: () => Promise<{ content: string; finish_reason: string }>) {
  const driver = {
    mode: "playwright",
    failedChallenge: null as { type: string; detail: string } | null,
    infer,
    checkHealth: async () => ({ ok: true, challengeType: null, detail: "ok", driverMode: "playwright" }),
    discoverModels: async () => [],
    verifySelectors: async () => [],
    extractInteractiveSnapshot: async () => ({ nodes: [], byteLength: 0 }),
    generateImage: async () => ({ buffer: Buffer.alloc(0), mimeType: "image/png" }),
    openInteractiveStream: async () => {
      throw new Error("not used");
    },
  };
  return driver as unknown as BrowserDriver & { failedChallenge: typeof driver.failedChallenge };
}

test("chat stream holds on a snapshot-only driver classification and resumes once (axis 4)", async (t) => {
  let calls = 0;
  const driver = challengeRouterDriver(async () => {
    calls += 1;
    if (calls === 1) {
      // Snapshot-only classification: the thrown error carries no challengeType.
      driver.failedChallenge = { type: "captcha", detail: "snapshot challenge" };
      throw new Error("snapshot challenge");
    }
    driver.failedChallenge = null;
    return { content: "OK", finish_reason: "stop" };
  });
  const { router, cleanup } = setupChallengeRouter(driver);
  t.after(cleanup);
  let linkInfo: { token: string; attemptId: string; state: string; challengeType: string } | undefined;
  const result = await router.executeChat({
    jobId: "job-snapshot-only",
    idempotencyKey: null,
    client: "API",
    chat: { model: "deepseek_web/deepseek-chat", messages: [{ role: "user", content: "hi" }] } as never,
    structuredOutput: null,
    conversationId: "conv-snapshot-only",
    onChallengeLink: (info) => {
      linkInfo = info;
      setTimeout(() => router.challengeLinks.resolveToken(info.token), 0);
    },
  });
  assert.equal(result.result.content, "OK");
  assert.equal(calls, 2, "original turn re-ran exactly once after verification");
  assert.equal(linkInfo?.state, "waiting");
  assert.equal(linkInfo?.challengeType, "captcha", "chat stream uses the same driver classification as diagnostics");
  assert.ok(linkInfo?.attemptId);
  assert.equal(router.challengeLinks.resolveToken(linkInfo!.token), null, "token stays one-time after resume");
});

test("a failing resumed chat turn marks the job failed, not stuck awaiting verification (axis 2)", async (t) => {
  let calls = 0;
  const driver = challengeRouterDriver(async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error("challenge"), { challengeType: "captcha" });
    throw new Error("resumed boom");
  });
  const { router, cleanup } = setupChallengeRouter(driver);
  t.after(cleanup);
  await assert.rejects(
    router.executeChat({
      jobId: "job-resumed-fails",
      idempotencyKey: null,
      client: "API",
      chat: { model: "deepseek_web/deepseek-chat", messages: [{ role: "user", content: "hi" }] } as never,
      structuredOutput: null,
      conversationId: "conv-resumed-fails",
      onChallengeLink: (info) => {
        setTimeout(() => router.challengeLinks.resolveToken(info.token), 0);
      },
    }),
    /resumed boom/,
  );
  assert.equal(calls, 2, "resume attempted the original turn exactly once");
  const job = router.listJobs().jobs.find((j) => j.id === "job-resumed-fails");
  assert.equal(job?.status, "failed", "job record must not stay active (awaiting/running) after a failed resume");
  assert.match(job?.errorMessage ?? "", /resumed boom/);
});
