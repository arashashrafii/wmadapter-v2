import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import net from "node:net";

import { classifyTask } from "../src/server/routing/taskClassifier";
import { LoadDistributor } from "../src/server/routing/loadDistributor";
import { ResilienceManager } from "../src/server/resilience";
import { FileStoreRepository } from "../src/server/store";
import { encryptSecret } from "../src/server/crypto";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to acquire free port"));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(baseUrl: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/health`);
      if (r.ok) return;
    } catch {
      // retry until healthy
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for server at ${baseUrl}`);
}

test("WMAdapter v2 full end-to-end audit suite", { timeout: 60_000 }, async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-audit-"));
  const dataDir = path.join(tmpRoot, "data");
  const profilesDir = path.join(tmpRoot, "profiles");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profilesDir, { recursive: true });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let child: ChildProcessWithoutNullStreams | null = null;
  let serverLogs = "";

  // Use compiled dist/server.js so we test exact production build artifact
  child = spawn(process.execPath, ["dist/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: "production",
      HOST: "127.0.0.1",
      PORT: String(port),
      WMADAPTER_DATA_DIR: dataDir,
      WMADAPTER_PROFILES_DIR: profilesDir,
      WMADAPTER_ADMIN_PASSWORD: "",
      WMADAPTER_API_KEY: "",
      WMADAPTER_MASTER_KEY: "",
      WMADAPTER_SESSION_SECRET: "",
      WMADAPTER_PUBLIC_BASE_URL: "",
      // Hermeticity: never inherit a deployment .env/config.yaml from the
      // checkout under test (a developer machine's real deployment files
      // change the provider catalog — e.g. glm-4.7-flash disappears — and
      // fail this suite locally while CI stays green). Point the server at a
      // nonexistent config in the temp dir (defaults apply, as in CI) and
      // force the DB provider-config source so env-sourced credentials from
      // any surrounding .env are ignored. Spawn-env values win over dotenv.
      WMADAPTER_CONFIG: path.join(tmpRoot, "config.yaml"),
      WMADAPTER_PROVIDER_CONFIG_SOURCE: "db",
      WMADAPTER_BROWSER_EXECUTABLE: path.join(tmpRoot, "no-browser"),
      // This suite exercises the simulated image flow on purpose.
      WMADAPTER_SIMULATE_MEDIA: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  child.stdout.on("data", (chunk) => {
    serverLogs += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    serverLogs += chunk.toString();
  });

  t.after(() => {
    if (child && !child.killed) {
      child.kill("SIGTERM");
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  try {
    await waitForHealth(baseUrl);
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nServer logs:\n${serverLogs}`);
  }

  let adminToken = "";
  let gatewayKey = "";

  const adminHeaders = (): Record<string, string> => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${adminToken}`,
  });

  await t.test("1. Auth gating, First-Run Onboarding, & SSRF protections", async () => {
    const st0 = await fetch(`${baseUrl}/api/auth/status`).then(
      (r) => r.json() as Promise<{ onboardingRequired: boolean; authenticated: boolean }>,
    );
    assert.equal(st0.onboardingRequired, true);
    assert.equal(st0.authenticated, false);

    const unauthAdmin = await fetch(`${baseUrl}/admin/overview`);
    assert.equal(unauthAdmin.status, 401);

    const onbRes = await fetch(`${baseUrl}/api/onboarding/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        adminPassword: "audit-pass-1234",
        geminiApiKeys: [{ projectLabel: "audit-gemini", apiKey: "AIzaAuditDummyKey12345678" }],
        zaiApiKeys: [{ projectLabel: "audit-zai", apiKey: "zai_audit_dummy_secret_key" }],
        enableDeepSeekWeb: true,
        enableQwenWeb: true,
        enableZaiWeb: true,
        enableAiStudioWeb: false,
      }),
    });
    assert.equal(onbRes.status, 200);
    const onbData = (await onbRes.json()) as { ok: boolean; token: string; gatewayApiKey: string };
    assert.equal(onbData.ok, true);
    assert.ok(onbData.gatewayApiKey.startsWith("wm_live_"));
    adminToken = onbData.token;
    gatewayKey = onbData.gatewayApiKey;

    const repeatOnb = await fetch(`${baseUrl}/api/onboarding/complete`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ adminPassword: "another-password" }),
    });
    assert.equal(repeatOnb.status, 409);

    // X-Forwarded-For must prevent localhost bypass
    const proxiedNoAuth = await fetch(`${baseUrl}/v1/models`, {
      headers: { "X-Forwarded-For": "203.0.113.10" },
    });
    assert.equal(proxiedNoAuth.status, 401);

    // SSRF guard rejects cloud metadata host
    const ssrfRes = await fetch(`${baseUrl}/admin/custom-apis`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        name: "BadMetadata",
        baseUrl: "http://169.254.169.254/latest/meta-data",
        apiKey: "test",
        models: ["m1"],
      }),
    });
    assert.equal(ssrfRes.status, 400);
  });

  await t.test("2. AES-256-GCM encryption at rest in the persistent store", async () => {
    // Save encrypted proxy password too
    const proxyRes = await fetch(`${baseUrl}/admin/providers/deepseek_web/proxy`, {
      method: "PUT",
      headers: adminHeaders(),
      body: JSON.stringify({
        enabled: true,
        url: "http://127.0.0.1:8888",
        username: "proxyuser",
        password: "super-secret-proxy-password",
      }),
    });
    assert.equal(proxyRes.status, 200);

    // Default store is SQLite (with a WAL sidecar); the JSON store remains a
    // supported fallback via WMADAPTER_STORE=json.
    const storeFiles = fs
      .readdirSync(dataDir)
      .filter((name) => name === "store.json" || name === "wmadapter.db" || name === "wmadapter.db-wal");
    assert.ok(storeFiles.length > 0, "a persistent store must exist on disk");
    const rawStore = storeFiles.map((name) => fs.readFileSync(path.join(dataDir, name), "utf8")).join("\n");
    assert.equal(
      rawStore.includes("AIzaAuditDummyKey12345678"),
      false,
      "Gemini key must not be plaintext on disk",
    );
    assert.equal(
      rawStore.includes("zai_audit_dummy_secret_key"),
      false,
      "Z.ai key must not be plaintext on disk",
    );
    assert.equal(rawStore.includes(gatewayKey), false, "Gateway key must not be plaintext on disk");
    assert.equal(
      rawStore.includes("super-secret-proxy-password"),
      false,
      "Proxy password must not be plaintext on disk",
    );
    assert.ok(rawStore.includes('"v2:'), "Secrets must use v2 AES-256-GCM envelope");

    // Disable proxy again so simulated health checks don't confuse
    await fetch(`${baseUrl}/admin/providers/deepseek_web/proxy`, {
      method: "PUT",
      headers: adminHeaders(),
      body: JSON.stringify({ enabled: false, url: "", username: "" }),
    });
  });

  await t.test("3. Task Classifier (<1ms) and Category Load Distributor unit verification", async () => {
    const start = performance.now();
    const c1 = classifyTask({
      requestedModel: "auto/smart",
      messages: [{ role: "user", content: "Fix this TypeScript stack trace: TypeError at src/app.ts:42" }],
      client: "opencode",
      endpoint: "chat",
    });
    const c2 = classifyTask({
      requestedModel: "auto/smart",
      messages: [{ role: "user", content: "hi" }],
      client: "generic",
      endpoint: "chat",
    });
    const c3 = classifyTask({
      requestedModel: "auto/smart",
      messages: [{ role: "user", content: "analyze" }],
      client: "generic",
      endpoint: "chat",
      taskHeader: "research",
    });
    const c4 = classifyTask({
      requestedModel: "auto/vision",
      messages: [{ role: "user", content: "describe" }],
      client: "generic",
      endpoint: "chat",
    });
    const c5 = classifyTask({
      requestedModel: "auto/smart",
      messages: [{ role: "user", content: "draw" }],
      client: "generic",
      endpoint: "images",
    });
    const c6 = classifyTask({
      requestedModel: "auto/smart",
      messages: [{ role: "user", content: "Prove theorem for NP completeness " + "x".repeat(6500) }],
      client: "generic",
      endpoint: "chat",
    });
    const elapsed = performance.now() - start;

    assert.equal(c1.category, "coding");
    assert.equal(c2.category, "fast");
    assert.equal(c3.category, "research");
    assert.equal(c4.category, "vision");
    assert.equal(c5.category, "image_gen");
    assert.equal(c6.category, "reasoning");
    assert.ok(elapsed < 20, `6 classifications took ${elapsed.toFixed(2)}ms (expected < 1ms each)`);

    // Test LoadDistributor policies cleanly with isolated FileStoreRepository
    const prevData = process.env.WMADAPTER_DATA_DIR;
    const prevProfiles = process.env.WMADAPTER_PROFILES_DIR;
    const unitTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-dist-"));
    process.env.WMADAPTER_DATA_DIR = unitTmp;
    process.env.WMADAPTER_PROFILES_DIR = path.join(unitTmp, "profiles");
    try {
      const unitStore = new FileStoreRepository();
      unitStore.update((d) => {
        d.geminiPool.keys.push({
          id: "k1",
          projectLabel: "p1",
          maskedKey: "AIza...1234",
          encryptedKey: encryptSecret("AIzaUnitTestKey"),
          status: "ACTIVE",
          rpmLimit: 15,
          rpdLimit: 1500,
          rpmUsed: 0,
          rpdUsed: 0,
          cooldownUntilMs: 0,
          lastUsedAt: null,
          assignedModels: ["gemini-4-hydrogen"],
        });
        d.webProviders.ai_studio_web.enabled = true;
      });
      const resMgr = new ResilienceManager(unitStore);
      const dist = new LoadDistributor(unitStore, resMgr);

      const apiFirst = dist.selectCandidatesForCategory("reasoning", "conv-1");
      assert.equal(apiFirst.policy, "api-first-then-web");
      assert.equal(apiFirst.candidates[0]?.providerId, "gemini_api");

      const researchGrounded = dist.selectCandidatesForCategory("research", "conv-res");
      assert.equal(researchGrounded.candidates[0]?.providerId, "ai_studio_web");

      unitStore.update((d) => {
        d.categories.fast.policy = "round-robin";
      });
      const rr1 = dist.selectCandidatesForCategory("fast", "conv-rr1");
      const rr2 = dist.selectCandidatesForCategory("fast", "conv-rr2");
      assert.notEqual(
        `${rr1.candidates[0]?.providerId}::${rr1.candidates[0]?.modelId}`,
        `${rr2.candidates[0]?.providerId}::${rr2.candidates[0]?.modelId}`,
      );
    } finally {
      if (prevData === undefined) delete process.env.WMADAPTER_DATA_DIR;
      else process.env.WMADAPTER_DATA_DIR = prevData;
      if (prevProfiles === undefined) delete process.env.WMADAPTER_PROFILES_DIR;
      else process.env.WMADAPTER_PROFILES_DIR = prevProfiles;
      fs.rmSync(unitTmp, { recursive: true, force: true });
    }
  });

  await t.test(
    "4. Gateway endpoints (/v1/models, combos, responses, completions, images resilience)",
    async () => {
      const modelsRes = await fetch(`${baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${gatewayKey}` },
      }).then((r) => r.json() as Promise<{ data: Array<{ id: string }> }>);
      const ids = modelsRes.data.map((m) => m.id);
      assert.ok(ids.includes("auto/smart"));
      assert.ok(ids.includes("coding/balanced"));
      assert.ok(ids.includes("reasoning/deep"));
      assert.ok(ids.includes("qwen-chat"));
      assert.ok(ids.includes("glm-4.7-flash"));

      // Disable gemini_api & z_ai_api dummy keys so combo tests route cleanly to simulated web providers without real upstream HTTP 400
      await fetch(`${baseUrl}/admin/providers/gemini_api/action`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ action: "toggle_enabled" }),
      });
      await fetch(`${baseUrl}/admin/providers/z_ai_api/action`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ action: "toggle_enabled" }),
      });

      // Test coding/balanced & reasoning/deep combos
      const chatRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${gatewayKey}`,
        },
        body: JSON.stringify({
          model: "coding/balanced",
          messages: [{ role: "user", content: "Return ok" }],
        }),
      });
      assert.equal(chatRes.status, 200);

      const resp1 = await fetch(`${baseUrl}/v1/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${gatewayKey}`,
        },
        body: JSON.stringify({
          model: "reasoning/deep",
          input: "Explain concurrency",
        }),
      }).then((r) => r.json() as Promise<{ id: string; conversation_id: string; output_text: string }>);
      assert.ok(resp1.id.startsWith("resp_"));
      assert.ok(resp1.output_text.length > 0);

      const cmpl = await fetch(`${baseUrl}/v1/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${gatewayKey}`,
        },
        body: JSON.stringify({
          model: "qwen-chat",
          prompt: "Write hello",
        }),
      });
      assert.equal(cmpl.status, 200);

      // Image generation succeeds when qwen_web healthy, then returns 503 when paused
      const imgOk = await fetch(`${baseUrl}/v1/images/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${gatewayKey}`,
        },
        body: JSON.stringify({ model: "qwen-image-3.0", prompt: "Server rack", size: "1024x1024" }),
      });
      assert.equal(imgOk.status, 200);

      await fetch(`${baseUrl}/admin/providers/qwen_web/action`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ action: "pause" }),
      });
      const imgPaused = await fetch(`${baseUrl}/v1/images/generations`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${gatewayKey}`,
        },
        body: JSON.stringify({ model: "qwen-image-3.0", prompt: "Server rack", size: "1024x1024" }),
      });
      assert.equal(imgPaused.status, 503);
      await fetch(`${baseUrl}/admin/providers/qwen_web/action`, {
        method: "POST",
        headers: adminHeaders(),
        body: JSON.stringify({ action: "resume" }),
      });
    },
  );

  await t.test("5. Async Job 202 + Idempotency-Key deduplication & 409 mismatch", async () => {
    const idemKey = `audit-idem-${Date.now()}`;
    const body1 = {
      model: "deepseek-chat",
      messages: [{ role: "user", content: "Async idempotency check" }],
    };
    const r1 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${gatewayKey}`,
        "X-WMAdapter-Async": "true",
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify(body1),
    });
    assert.equal(r1.status, 202);
    const j1 = (await r1.json()) as { id: string; poll_url: string };
    assert.ok(j1.poll_url.includes("/v1/jobs/"));

    // Identical retry deduplicates to same job id
    const r2 = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${gatewayKey}`,
        "X-WMAdapter-Async": "true",
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify(body1),
    });
    const j2 = (await r2.json()) as { id: string };
    assert.equal(j2.id, j1.id);

    // Payload mismatch triggers 409
    const rMismatch = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${gatewayKey}`,
        "X-WMAdapter-Async": "true",
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        messages: [{ role: "user", content: "DIFFERENT PAYLOAD" }],
      }),
    });
    assert.equal(rMismatch.status, 409);

    // Poll until completed
    let completed = false;
    for (let i = 0; i < 40; i++) {
      const p = await fetch(j1.poll_url, {
        headers: { Authorization: `Bearer ${gatewayKey}` },
      });
      if (p.status === 200) {
        const pj = (await p.json()) as { choices: Array<{ message: { content: string } }> };
        assert.ok(pj.choices[0]?.message?.content);
        completed = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(completed, true);
  });

  await t.test("6. Reconnect to a held SSE stream and verify using the replayed link", async () => {
    const curStg = await fetch(`${baseUrl}/admin/settings`, { headers: adminHeaders() }).then(
      (r) => r.json() as Promise<{ settings: Record<string, unknown> }>,
    );
    await fetch(`${baseUrl}/admin/settings`, {
      method: "PUT",
      headers: adminHeaders(),
      body: JSON.stringify({
        settings: {
          ...curStg.settings,
          challengePolicy: "hold_and_link",
          challengeHoldTimeoutSeconds: 30,
          streamHeartbeatSeconds: 1,
        },
      }),
    });

    const request = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${gatewayKey}`,
        "X-WMAdapter-Simulate-Challenge": "true",
        "Idempotency-Key": "challenge-reconnect",
      },
      body: JSON.stringify({
        model: "deepseek-chat",
        messages: [{ role: "user", content: "Hold stream test" }],
        stream: true,
      }),
    };
    const endpoint = `${baseUrl}/v1/chat/completions`;
    const initial = new AbortController();
    const first = await fetch(endpoint, { ...request, signal: initial.signal });
    assert.equal(first.status, 200);

    async function readChallenge(reader: ReadableStreamDefaultReader<string>): Promise<string> {
      let sse = "";
      while (true) {
        const { value, done } = await reader.read();
        assert.equal(done, false, "expected a challenge link before the stream ended");
        sse += value;
        const match = sse.match(/\/challenge\/([A-Za-z0-9._-]+)/);
        if (match) {
          assert.ok(sse.includes("reasoning_content"));
          return match[1];
        }
      }
    }

    let originalToken: string;
    try {
      originalToken = await readChallenge(first.body!.pipeThrough(new TextDecoderStream()).getReader());
    } finally {
      initial.abort();
    }

    const retry = await fetch(endpoint, { ...request, signal: AbortSignal.timeout(10_000) });
    assert.equal(retry.status, 200);
    const reader = retry.body!.pipeThrough(new TextDecoderStream()).getReader();
    try {
      const replayedToken = await readChallenge(reader);
      assert.equal(replayedToken, originalToken, "the same pending challenge must be replayed");
      const verifyRes = await fetch(`${baseUrl}/api/challenge/${encodeURIComponent(replayedToken)}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(verifyRes.status, 200);

      let remainingSse = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        remainingSse += value;
      }
      assert.doesNotMatch(remainingSse, /"error":/);
      assert.ok(remainingSse.includes("data: [DONE]"));
    } finally {
      await reader.cancel();
    }
  });

  await t.test("Qwen Test chat issues a verification link and resumes the same stream", async () => {
    const response = await fetch(`${baseUrl}/admin/playground/chat/stream`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ qwenTest: true, simulateChallenge: true }),
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);

    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let stream = "";
    let verified = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        stream += value;
        const challengeFrame = stream.match(/event: challenge_link\ndata: ([^\n]+)\n\n/);
        if (verified || !challengeFrame) continue;
        assert.doesNotMatch(stream, /event: result/);
        const challenge = JSON.parse(challengeFrame[1]);
        assert.equal(challenge.providerId, "qwen_web");
        const link = new URL(challenge.challengeUrl);
        assert.equal(link.origin, baseUrl);
        assert.match(link.pathname, /^\/challenge\//);
        const confirm = await fetch(`${baseUrl}/api${link.pathname}/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirmSolved: true }),
        });
        assert.equal(confirm.status, 200);
        verified = true;
      }
    } finally {
      await reader.cancel();
    }
    assert.equal(verified, true);
    assert.doesNotMatch(stream, /event: error/);
    const resultFrame = stream.match(/event: result\ndata: ([^\n]+)\n\n/);
    assert.ok(resultFrame);
    const result = JSON.parse(resultFrame[1]);
    assert.equal(result.resolvedProvider, "qwen_web");
    assert.ok(result.content.trim());
    assert.match(stream, /event: done/);
  });

  await t.test("Provider test stream generalizes the hold/resume flow beyond Qwen (#24)", async () => {
    const response = await fetch(`${baseUrl}/admin/playground/chat/stream`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({ providerTestId: "deepseek_web", simulateChallenge: true }),
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);

    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let stream = "";
    let verified = false;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        stream += value;
        const challengeFrame = stream.match(/event: challenge_link\ndata: ([^\n]+)\n\n/);
        if (verified || !challengeFrame) continue;
        assert.doesNotMatch(stream, /event: result/);
        const challenge = JSON.parse(challengeFrame[1]);
        assert.equal(challenge.providerId, "deepseek_web");
        assert.equal(challenge.state, "waiting");
        assert.equal(challenge.challengeType, "cloudflare");
        assert.ok(challenge.attemptId, "hold payload carries the attempt id");
        const link = new URL(challenge.challengeUrl);
        assert.equal(link.origin, baseUrl);
        assert.match(link.pathname, /^\/challenge\//);
        const confirm = await fetch(`${baseUrl}/api${link.pathname}/verify`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirmSolved: true }),
        });
        assert.equal(confirm.status, 200);
        verified = true;
      }
    } finally {
      await reader.cancel();
    }
    assert.equal(verified, true);
    assert.doesNotMatch(stream, /event: error/);
    const resultFrame = stream.match(/event: result\ndata: ([^\n]+)\n\n/);
    assert.ok(resultFrame);
    const result = JSON.parse(resultFrame[1]);
    assert.equal(result.resolvedProvider, "deepseek_web");
    assert.ok(result.content.trim());
    assert.match(stream, /event: done/);
  });

  await t.test("7. Simulated DOM_DRIFT -> SelectorHealer -> Evolution Approve & Rollback", async () => {
    const driftRes = await fetch(`${baseUrl}/admin/playground/chat`, {
      method: "POST",
      headers: adminHeaders(),
      body: JSON.stringify({
        model: "deepseek-chat",
        prompt: "Trigger simulated DOM drift",
        simulateDomDrift: true,
      }),
    });
    assert.equal(driftRes.status, 200);
    const driftJson = (await driftRes.json()) as {
      domDriftPaused?: boolean;
      domDriftHealReport?: {
        snapshot: { nodes: unknown[] };
        proposal: { id: string; tier: string };
      };
    };
    assert.equal(driftJson.domDriftPaused, true);
    assert.ok(driftJson.domDriftHealReport?.proposal?.id);
    const healProposalId = driftJson.domDriftHealReport!.proposal.id;
    assert.ok(
      Buffer.byteLength(JSON.stringify(driftJson.domDriftHealReport!.snapshot), "utf8") <= 4500,
      "Interactive DOM snapshot should remain compact (~<=4KB)",
    );

    const readyDrift = await fetch(`${baseUrl}/ready`).then(
      (r) => r.json() as Promise<{ providers: Record<string, { state: string }> }>,
    );
    assert.equal(readyDrift.providers.deepseek_web.state, "DOM_DRIFT");

    // Update Evolution Constitution (verifies minSafeApiSharePct persistence)
    const evoBefore = await fetch(`${baseUrl}/admin/evolution`, { headers: adminHeaders() }).then(
      (r) =>
        r.json() as Promise<{
          constitution: {
            weights: Record<string, number>;
            targets: {
              maxChallengeRatePct: number;
              minToolSuccessPct: number;
              targetMedianLatencyMs: number;
              minSafeApiSharePct: number;
            };
          };
        }>,
    );
    assert.equal(evoBefore.constitution.targets.minSafeApiSharePct, 70);

    const constRes = await fetch(`${baseUrl}/admin/evolution/constitution`, {
      method: "PUT",
      headers: adminHeaders(),
      body: JSON.stringify({
        constitution: {
          weights: evoBefore.constitution.weights,
          targets: {
            ...evoBefore.constitution.targets,
            minSafeApiSharePct: 80,
          },
        },
      }),
    }).then(
      (r) => r.json() as Promise<{ ok: boolean; constitution: { targets: { minSafeApiSharePct: number } } }>,
    );
    assert.equal(constRes.constitution.targets.minSafeApiSharePct, 80);

    // Approve Tier-1 selector_patch proposal -> restores deepseek_web health and creates snapshot
    const approveRes = await fetch(
      `${baseUrl}/admin/evolution/proposals/${encodeURIComponent(healProposalId)}/approve`,
      {
        method: "POST",
        headers: adminHeaders(),
      },
    );
    assert.equal(approveRes.status, 200);
    const approveJson = (await approveRes.json()) as {
      ok: boolean;
      snapshot: { id: string };
    };
    assert.ok(approveJson.snapshot?.id);

    const readyAfter = await fetch(`${baseUrl}/ready`).then(
      (r) => r.json() as Promise<{ providers: Record<string, { state: string }> }>,
    );
    assert.equal(readyAfter.providers.deepseek_web.state, "HEALTHY");

    // Analyze produces Tier-1 & Tier-2 code_patch proposals; verify Tier-2 cannot be auto-applied
    const analyzeRes = await fetch(`${baseUrl}/admin/evolution/analyze`, {
      method: "POST",
      headers: adminHeaders(),
    }).then((r) => r.json() as Promise<{ ok: boolean; newProposals: Array<{ id: string; tier: string }> }>);
    assert.ok(Array.isArray(analyzeRes.newProposals));
    const tier2 = analyzeRes.newProposals.find((p) => p.tier === "code_patch");
    if (tier2) {
      const tier2Approve = await fetch(
        `${baseUrl}/admin/evolution/proposals/${encodeURIComponent(tier2.id)}/approve`,
        { method: "POST", headers: adminHeaders() },
      );
      assert.equal(tier2Approve.status, 400, "Tier-2 code_patch must never be auto-applied");
    }

    // 1-Click Rollback restores pre-approval snapshot
    const rbRes = await fetch(
      `${baseUrl}/admin/evolution/rollback/${encodeURIComponent(approveJson.snapshot.id)}`,
      { method: "POST", headers: adminHeaders() },
    );
    assert.equal(rbRes.status, 200);
  });
});
