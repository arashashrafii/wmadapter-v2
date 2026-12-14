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
  return { providerId, request, tokenOf, pollStatus, log };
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
