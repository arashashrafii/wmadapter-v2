import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WMAdapterClient, type AdminProvider, type BrowserDriverMode } from "../src/api/wmadapterClient";
import { ProvidersPage } from "../src/components/ProvidersPage";

function renderCard(
  id: string,
  kind: AdminProvider["kind"] = "browser_session",
  driverMode: BrowserDriverMode = "playwright",
  enabled = true,
) {
  const state = enabled ? "HEALTHY" : "DISABLED";
  const provider: AdminProvider = {
    id,
    name: id,
    kind,
    driverMode,
    enabled,
    state,
    tosClass: kind === "browser_session" ? "experimental/web" : "safe",
    reasonCode: "",
    models: [],
    activeRequests: 0,
    queueDepth: 0,
    queueCapacity: 1,
    requestsToday: 0,
    avgLatencyMs: 0,
    successRatePct: 100,
    resilience: {
      state,
      reasonCode: "",
      challengeType: null,
      cooldownRemainingSeconds: 0,
      cooldownReason: null,
      circuitBreaker: {
        state: "CLOSED",
        failureCount: 0,
        failureThreshold: 3,
        lastTrippedAt: null,
        resetAfterSeconds: 60,
      },
      modelLockouts: [],
      currentTurnStreak: 0,
      queueDepth: 0,
      activeRequests: 0,
    },
  };
  return renderToStaticMarkup(
    createElement(ProvidersPage, {
      providers: [provider],
      driverMode,
      busyProviderId: null,
      onOpenRemoteAuth: () => {},
      onProviderAction: async () => {},
      onRefresh: async () => {},
      onNotify: () => {},
    }),
  );
}

test("web providers expose direct actions without diagnostic or credential menus", () => {
  for (const id of ["deepseek_web", "qwen_web", "ai_studio_web", "z_ai_web"]) {
    const html = renderCard(id);
    for (const label of ["Discover Models", "Proxy", "Login", "Test", "Disable"]) {
      assert.ok(html.includes(`>${label}</button>`), `${id} missing ${label}`);
    }
    assert.doesNotMatch(
      html,
      /Doctor|Diagnostics|Reset Breaker|Test Challenge Freeze|Selectors &amp; Health/i,
    );
    assert.doesNotMatch(
      html,
      /Paste (the )?token|Import cookies|Import JSON|storageState|Session &amp; browser tools/i,
    );
    assert.doesNotMatch(html, /<button[^>]* disabled=""[^>]*>Login<\/button>/);
  }
});

test("disabled web provider can be enabled and simulated Login is unavailable", () => {
  const html = renderCard("deepseek_web", "browser_session", "simulated", false);
  assert.match(html, />Enable<\/button>/);
  assert.match(html, /<button[^>]* disabled=""[^>]*>Login<\/button>/);
});

test("API providers keep key management and custom connection controls", () => {
  assert.match(renderCard("gemini_api", "official_api_pool"), /Manage Gemini Keys/);
  assert.match(renderCard("z_ai_api", "official_api_pool"), /Manage Z\.ai Keys/);
  const custom = renderCard("custom", "custom_openai_api");
  assert.match(custom, />Test key<\/button>/);
  assert.match(custom, />Proxy<\/button>/);
  assert.doesNotMatch(custom, />Login<\/button>/);
});

test("Test chat calls only the selected browser provider and rejects blank responses", async (t) => {
  const client = new WMAdapterClient();
  const requests: string[] = [];
  let reply = " provider reply ";
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    requests.push(`${init.method} ${path}`);
    return Response.json({ reply });
  });
  const ids = ["deepseek_web", "qwen_web", "ai_studio_web", "z_ai_web"];
  for (const id of ids) {
    assert.equal(await client.runProviderChatTest(id, () => assert.fail()), "provider reply");
  }
  assert.deepEqual(requests, ids.map((id) => `POST /admin/providers/${id}/test-chat`));
  reply = "   ";
  await assert.rejects(client.runProviderChatTest(ids[0], () => assert.fail()), /No live reply/);
  assert.equal(requests.length, 5);
});

test("verification waits for the resumed provider reply without resubmitting the chat", async (t) => {
  const client = new WMAdapterClient();
  const reports: Array<string | null> = [];
  const requests: string[] = [];
  const verification = { attemptId: "one", providerId: "qwen_web", purpose: "provider_test_chat" };
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    requests.push(`${init.method ?? "GET"} ${path}`);
    if (requests.length === 1) {
      return Response.json({ ...verification, pending: true, challengeUrl: "/challenge/mock" }, { status: 202 });
    }
    return Response.json({ ...verification, state: "resolved", result: requests.length === 3 ? "OK" : undefined });
  });
  assert.equal(await client.runProviderChatTest("qwen_web", (url) => reports.push(url)), "OK");
  assert.deepEqual(requests, ["POST /admin/providers/qwen_web/test-chat", "GET /admin/manual-verification/one", "GET /admin/manual-verification/one"]);
  assert.deepEqual(reports, ["/challenge/mock", null]);
});

test("Test chat never accepts a different provider's manual verification result", async (t) => {
  const client = new WMAdapterClient();
  t.mock.method(client, "testProviderChat", async () => ({ pending: true, attemptId: "one", challengeUrl: "/challenge/mock" }));
  t.mock.method(client, "getManualVerificationStatus", async () => ({
    attemptId: "one", providerId: "z_ai_web", purpose: "provider_test_chat", state: "resolved", result: "OK",
  }));
  await assert.rejects(client.runProviderChatTest("deepseek_web", () => {}), /does not belong/);
});
