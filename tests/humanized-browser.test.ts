import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

import {
  buildBrowserFingerprint,
  buildStealthInitScript,
  createSeededRandom,
  humanClick,
  humanMoveTo,
  planMousePath,
  planTyping,
  type HumanPointerPage,
} from "../src/server/browser/humanize";
import {
  attachResponseInterceptor,
  extractPlaywrightInteractiveSnapshot,
  proposeSelectorsDeterministically,
  responseRegionEvidenceSelectors,
  verifySelectorsAgainstSnapshot,
  waitForInteractiveSnapshot,
  type CompactDomSnapshot,
  type ResponseRegionCandidate,
} from "../src/server/browser/selectorHealer";
import type { PlaywrightLikePage } from "../src/server/browser/selectorHealer";
import { createDefaultSelectorProfile, type WebProviderId } from "../src/server/store";

test("selector snapshot waits for SPA hydration and captures once controls appear", async () => {
  let polls = 0;
  const readinessSource: string[] = [];
  const page = {
    url: () => "https://provider.example/chat",
    on: () => {},
    evaluate: async <T>(fn: () => unknown) => {
      readinessSource.push(String(fn));
      polls += 1;
      if (polls < 3) return { interactive: false, password: false, challenge: false } as T;
      if (polls === 3) return { interactive: true, password: false, challenge: false } as T;
      return { nodes: [], responseRegions: [] } as T;
    },
    locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false, isEnabled: async () => true, click: async () => {}, fill: async () => {}, innerText: async () => "" }) }),
  } as unknown as PlaywrightLikePage;
  const snapshot = await waitForInteractiveSnapshot(page, "ai_studio_web", { pollMs: 0 });
  assert.equal(polls, 4);
  assert.match(readinessSource[0], /textarea, \[contenteditable="true"\], \[role="textbox"\]/);
  assert.doesNotMatch(readinessSource[0], /, button|input:not/);
  assert.deepEqual(snapshot.nodes, []);
  assert.deepEqual(snapshot.responseRegions, { status: "not_observed", candidates: [] });
});

test("response-region selectors are proposed only from provider-specific observed evidence", () => {
  const fixtures: Array<{ providerId: WebProviderId; candidate: ResponseRegionCandidate; expected: string }> = [
    {
      providerId: "deepseek_web",
      candidate: {
        tag: "div", role: null, id: null, dataTestId: null, dataRole: null,
        dataMessageRole: null, dataMessageAuthorRole: "assistant", dataTurnRole: null,
        className: "ds-markdown", visible: true, hasContent: true,
        evidenceSelector: '[data-message-author-role="assistant"]',
      },
      expected: '[data-message-author-role="assistant"]',
    },
    {
      providerId: "qwen_web",
      candidate: {
        tag: "div", role: null, id: null, dataTestId: null, dataRole: "assistant",
        dataMessageRole: null, dataMessageAuthorRole: null, dataTurnRole: null,
        className: "qwen-markdown", visible: true, hasContent: true,
        evidenceSelector: '[data-role="assistant"]',
      },
      expected: '[data-role="assistant"]',
    },
    {
      providerId: "ai_studio_web",
      candidate: {
        tag: "ms-text-chunk", role: null, id: null, dataTestId: null, dataRole: null,
        dataMessageRole: null, dataMessageAuthorRole: null, dataTurnRole: "Model",
        className: null, visible: true, hasContent: true,
        evidenceSelector: '[data-turn-role="Model"]',
      },
      expected: '[data-turn-role="Model"]',
    },
    {
      providerId: "z_ai_web",
      candidate: {
        tag: "div", role: "article", id: null, dataTestId: null, dataRole: null,
        dataMessageRole: "assistant", dataMessageAuthorRole: null, dataTurnRole: null,
        className: "markdown-body", visible: true, hasContent: true,
        evidenceSelector: '[data-message-role="assistant"]',
      },
      expected: '[data-message-role="assistant"]',
    },
  ];
  for (const fixture of fixtures) {
    const profile = createDefaultSelectorProfile(fixture.providerId);
    profile.selectors.responseContainer = [".stale-response"];
    const snapshot: CompactDomSnapshot = {
      providerId: fixture.providerId, capturedAt: new Date(0).toISOString(),
      url: `https://${fixture.providerId}.example`, byteLength: 128, truncated: false,
      nodes: [], responseRegions: { status: "observed", candidates: [fixture.candidate] },
    };
    const proposed = proposeSelectorsDeterministically(snapshot, profile);
    assert.equal(proposed.responseContainer[0], fixture.expected, fixture.providerId);
    const verified = verifySelectorsAgainstSnapshot(snapshot, proposed)
      .find((item) => item.slot === "responseContainer");
    assert.equal(verified?.passed, true, fixture.providerId);
    assert.equal(verified?.observationStatus, "observed", fixture.providerId);
  }
});

test("empty response regions are not observed and leave configured selectors unchanged", () => {
  for (const providerId of ["deepseek_web", "qwen_web", "ai_studio_web", "z_ai_web"] as const) {
    const profile = createDefaultSelectorProfile(providerId);
    const snapshot: CompactDomSnapshot = {
      providerId, capturedAt: new Date(0).toISOString(), url: `https://${providerId}.example`,
      byteLength: 0, truncated: false, nodes: [],
      responseRegions: { status: "not_observed", candidates: [] },
    };
    const proposed = proposeSelectorsDeterministically(snapshot, profile);
    assert.deepEqual(proposed.responseContainer, profile.selectors.responseContainer, providerId);
    const result = verifySelectorsAgainstSnapshot(snapshot, proposed)
      .find((item) => item.slot === "responseContainer");
    assert.equal(result?.passed, false, providerId);
    assert.equal(result?.observationStatus, "not_observed", providerId);
  }
});

test("response metadata excludes content and session values and strips URL query data", async () => {
  const candidate = {
    tag: "div", role: null, id: null, dataTestId: "assistant-response", dataRole: null,
    dataMessageRole: "assistant", dataMessageAuthorRole: null, dataTurnRole: null,
    className: "assistant-message", visible: true, hasContent: true,
    evidenceSelector: '[data-testid="assistant-response"]',
    text: "PRIVATE_ASSISTANT_MESSAGE", ariaLabel: "PRIVATE_DYNAMIC_RESPONSE_LABEL",
    cookie: "PRIVATE_COOKIE", token: "PRIVATE_TOKEN", storageState: "PRIVATE_STORAGE_STATE",
  };
  let evaluatedSource = "";
  const page = {
    url: () => "https://provider.example/chat?session=PRIVATE_QUERY#token=PRIVATE_FRAGMENT",
    on: () => {},
    evaluate: async <T, Arg>(fn: (arg: Arg) => T, arg: Arg) => {
      evaluatedSource = String(fn);
      assert.deepEqual(arg, ['[data-message-author-role="assistant"]', ".ds-markdown", '[data-testid="assistant-response"]']);
      return { nodes: [], responseRegions: [candidate] } as T;
    },
    locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false, isEnabled: async () => false, click: async () => {}, fill: async () => {}, innerText: async () => "" }) }),
  } as unknown as PlaywrightLikePage;
  const snapshot = await extractPlaywrightInteractiveSnapshot(page, "deepseek_web", ['[data-testid="assistant-response"]']);
  const serialized = JSON.stringify(snapshot);
  for (const secret of ["PRIVATE_ASSISTANT_MESSAGE", "PRIVATE_DYNAMIC_RESPONSE_LABEL", "PRIVATE_COOKIE", "PRIVATE_TOKEN", "PRIVATE_STORAGE_STATE", "PRIVATE_QUERY", "PRIVATE_FRAGMENT"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  assert.equal(snapshot.url, "https://provider.example");
  assert.equal(snapshot.responseRegions.status, "observed");
  assert.equal("ariaLabel" in snapshot.responseRegions.candidates[0], false);
  assert.doesNotMatch(evaluatedSource, /document\.cookie|localStorage|sessionStorage/);
  assert.doesNotMatch(evaluatedSource.slice(evaluatedSource.indexOf("for (const selector of selectors)")), /innerText|ariaLabel:/);
  assert.match(evaluatedSource, /break scanResponseSelectors/);
});

test("response-region scan retains semantic candidates when configured selectors are stale", () => {
  const expected = {
    deepseek_web: ['[data-message-author-role="assistant"]', ".ds-markdown", ".stale-selector"],
    qwen_web: ['[data-role="assistant"]', ".qwen-markdown", ".stale-selector"],
    ai_studio_web: ['[data-turn-role="Model"]', '[data-message-role="model"]', "ms-text-chunk", ".stale-selector"],
    z_ai_web: ['[data-message-role="assistant"]', ".markdown-body", ".stale-selector"],
  } as const;
  for (const providerId of ["deepseek_web", "qwen_web", "ai_studio_web", "z_ai_web"] as const) {
    assert.deepEqual(responseRegionEvidenceSelectors(providerId, [".stale-selector"]), expected[providerId]);
  }
});

test("response-region metadata is capped together with the control snapshot", async () => {
  const page = {
    url: () => "https://provider.example", on: () => {},
    evaluate: async <T>() => ({
      nodes: [],
      responseRegions: Array.from({ length: 24 }, (_, index) => ({
        tag: "div", role: null, id: `response-${index}`, dataTestId: null, dataRole: null,
        dataMessageRole: "assistant", dataMessageAuthorRole: null, dataTurnRole: null,
        className: "very-long-semantic-response-class-".repeat(3), visible: true, hasContent: true,
        evidenceSelector: `[data-message-role="assistant-${index}"]`,
      })),
    }) as T,
    locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false, isEnabled: async () => false, click: async () => {}, fill: async () => {}, innerText: async () => "" }) }),
  } as unknown as PlaywrightLikePage;
  const snapshot = await extractPlaywrightInteractiveSnapshot(page, "z_ai_web");
  assert.ok(snapshot.byteLength <= 4_300);
  assert.equal(snapshot.truncated, true);
});

test("selector snapshot classifies login wall, challenge, and readiness timeout", async () => {
  const makePage = (state: { interactive: boolean; password: boolean; challenge: boolean }) => ({
    url: () => "https://provider.example/chat",
    on: () => {},
    evaluate: async <T>() => state as T,
    locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false, isEnabled: async () => true, click: async () => {}, fill: async () => {}, innerText: async () => "" }) }),
  }) as unknown as PlaywrightLikePage;
  for (const [state, expected] of [
    [{ interactive: false, password: true, challenge: false }, "login_wall"],
    [{ interactive: false, password: false, challenge: true }, "challenge"],
    [{ interactive: false, password: false, challenge: false }, "timeout"],
  ] as const) {
    await assert.rejects(
      waitForInteractiveSnapshot(makePage(state), "z_ai_web", { timeoutMs: 1, pollMs: 0 }),
      (error: unknown) => (error as { selectorCaptureOutcome?: string }).selectorCaptureOutcome === expected,
    );
  }
});

test("live selector verification waits for a visible SPA composer before counting locators", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver() as any;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-selector-verify-"));
  let readinessChecks = 0;
  let locatorChecks = 0;
  let pickerOpen = false;
  let menuObservations = 0;
  const events: string[] = [];
  const page = {
    url: () => "https://provider.example/chat",
    on: () => {},
    goto: async () => {},
    evaluate: async <T, A = unknown>(fn: (arg: A) => unknown, _arg?: A) => {
      if (String(fn).includes("interactive:")) {
        readinessChecks++;
        if (readinessChecks < 3) return { interactive: false, password: false, challenge: false } as T;
        return { interactive: true, password: false, challenge: false } as T;
      }
      return { nodes: [], responseRegions: [] } as T;
    },
    locator: (selector: string) => ({
      count: async () => {
        locatorChecks++;
        events.push(`count:${selector}`);
        if (selector !== ".options") return 1;
        if (!pickerOpen) return 0;
        return 3;
      },
      first: () => ({
        isVisible: async () => selector !== ".options",
        isEnabled: async () => selector !== ".send",
        evaluate: async <T, A = unknown>() => {
          if (selector !== ".trigger") return false as T;
          if (pickerOpen) menuObservations++;
          return {
            trigger: { token: "trigger", tag: "button", role: "button", visible: true, expanded: pickerOpen ? "true" : "false", controlsPresent: false, controlsResolves: false, labelledByPresent: false, labelledByMatchesTrigger: false, relationship: "trigger", ariaLinked: false, componentOwned: true, optionTokens: [], visibleOptionCount: 0, matOptionCount: 0, visibleMatOptionCount: 0 },
            parents: [],
            panels: pickerOpen ? [{ token: "portal-menu", tag: "div", role: "listbox", visible: true, expanded: null, controlsPresent: false, controlsResolves: false, labelledByPresent: false, labelledByMatchesTrigger: false, relationship: "panel", ariaLinked: true, componentOwned: false, optionTokens: ["o0", "o1", "o2"], visibleOptionCount: 3, matOptionCount: 0, visibleMatOptionCount: 0 }] : [],
            truncated: false,
          } as T;
        },
        click: async () => { if (selector === ".trigger") { pickerOpen = true; events.push("open"); } },
        press: async (key: string) => { if (selector === ".trigger" && key === "Escape") { pickerOpen = false; events.push("escape"); } },
      }),
      nth: (index: number) => ({
        isVisible: async () => selector === ".options" ? index === 1 : true,
        isEnabled: async () => selector !== ".send",
        evaluate: async <T, A = unknown>() => (selector === ".options" && index === 1) as T,
      }),
    }),
  };
  driver.loadPlaywright = async () => ({});
  driver.prepareProfileMaintenance = async () => {};
  driver.restoreSession = async () => {};
  driver.openContext = async () => ({ pages: () => [page], newPage: async () => page, close: async () => {} });
  const selectors = { promptInput: [".prompt"], sendButton: [".send"], modelPickerTrigger: [".trigger"], modelOptionList: [".options"] };
  try {
    const results = await driver.verifySelectors(
      { id: "z_ai_web", name: "Z.ai", enabled: true, profileDir, loginUrl: "https://provider.example/chat" } as any,
      selectors,
    );
    assert.ok(readinessChecks >= 3, "verification waits for the composer to become visible");
    assert.ok(locatorChecks >= 3, "controls are checked after the composer is ready");
    assert.equal(results.length, 5);
    assert.ok(results.filter((result: { slot: string }) => result.slot !== "modelOptionList" && result.slot !== "responseContainer")
      .every((result: { passed: boolean; matchedCount: number }) => result.passed && result.matchedCount === 1));
    const options = results.find((result: { slot: string }) => result.slot === "modelOptionList");
    assert.equal(options?.matchedCount, 1, "matchedCount is scoped to visible options in the related portal");
    assert.equal(options?.passed, true);
    assert.equal(options?.menuEvidence?.clickSucceeded, true);
    assert.equal(options?.menuEvidence?.outcome, "options_matched");
    assert.equal(options?.menuEvidence?.openConfirmed, true);
    assert.equal(options?.menuEvidence?.visibleRelevantOptionCount, 3);
    assert.equal(options?.menuEvidence?.selectorMatchedCount, 1);
    assert.equal(options?.menuEvidence?.escapePressed, true);
    assert.equal(options?.menuEvidence?.diagnostic?.pageEvaluateErrorType, null);
    assert.equal(options?.menuEvidence?.diagnostic?.panelRelationship, "aria-linked");
    assert.equal(options?.menuEvidence?.diagnostic?.escapeClosed, true);
    assert.equal(results.find((result: { slot: string }) => result.slot === "responseContainer")?.observationStatus, "not_observed");
    assert.equal(results.find((result: { slot: string }) => result.slot === "sendButton")?.enabled, false);
    assert.ok(results.find((result: { slot: string }) => result.slot === "sendButton")?.passed);
    assert.ok(events.indexOf("open") < events.findIndex((event) => event === "count:.options"));
    assert.equal(events.at(-1), "escape");
    assert.equal(events.some((event) => event.includes("response")), false);
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

test("live selector verification reports real missing counts and distinct readiness failures", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const selectors = Object.fromEntries(
    ["promptInput", "sendButton", "modelPickerTrigger", "modelOptionList"].map((slot) => [slot, [".missing"]]),
  );
  const makeDriver = (state: { interactive: boolean; password: boolean; challenge: boolean }, count = 0) => {
    const driver = new PlaywrightDriver() as any;
    const page = {
      url: () => "https://provider.example/chat",
      on: () => {}, goto: async () => {}, evaluate: async <T>(fn: () => unknown) =>
        String(fn).includes("interactive:") ? state as T : { nodes: [], responseRegions: [] } as T,
      locator: () => ({ count: async () => count, first: () => ({ isVisible: async () => false, isEnabled: async () => false }) }),
    };
    driver.loadPlaywright = async () => ({});
    driver.prepareProfileMaintenance = async () => {};
    driver.restoreSession = async () => {};
    driver.openContext = async () => ({ pages: () => [page], newPage: async () => page, close: async () => {} });
    return driver;
  };
  const cfg = { id: "ai_studio_web", name: "AI Studio", enabled: true, profileDir: fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-selector-fail-")), loginUrl: "https://provider.example/chat" } as any;
  try {
    const missing = await makeDriver({ interactive: true, password: false, challenge: false }, 2).verifySelectors(cfg, selectors);
    assert.ok(missing.filter((result: { slot: string }) => result.slot !== "responseContainer" && result.slot !== "modelOptionList")
      .every((result: { matchedCount: number; passed: boolean }) => result.matchedCount === 2 && !result.passed));
    const missingOptions = missing.find((result: { slot: string }) => result.slot === "modelOptionList");
    assert.equal(missingOptions?.matchedCount, 0, "option counts are restricted to the opened related menu");
    assert.equal(missingOptions?.passed, false);
    assert.equal(missing.find((result: { slot: string }) => result.slot === "responseContainer")?.observationStatus, "not_observed");
    for (const [state, outcome] of [
      [{ interactive: false, password: true, challenge: false }, "login_wall"],
      [{ interactive: false, password: false, challenge: true }, "challenge"],
      [{ interactive: false, password: false, challenge: false }, "timeout"],
    ] as const) {
      await assert.rejects(
        makeDriver(state).verifySelectors(cfg, selectors),
        (error: Error & { selectorCaptureOutcome?: string }) => error.selectorCaptureOutcome === outcome,
      );
    }
    await assert.rejects(
      makeDriver({ interactive: true, password: false, challenge: false }).verifySelectors({ ...cfg, enabled: false }, selectors),
      (error: Error & { selectorVerificationOutcome?: string }) => error.selectorVerificationOutcome === "disabled",
    );
    const navigationFailure = makeDriver({ interactive: true, password: false, challenge: false });
    navigationFailure.openContext = async () => ({
      pages: () => [{ url: () => cfg.loginUrl, on: () => {}, goto: async () => { throw new Error("private network detail"); } }],
      newPage: async () => ({}), close: async () => {},
    });
    await assert.rejects(
      navigationFailure.verifySelectors(cfg, selectors),
      (error: Error & { selectorVerificationOutcome?: string }) =>
        error.selectorVerificationOutcome === "navigation_failure" && !error.message.includes("private network detail"),
    );
  } finally {
    fs.rmSync(cfg.profileDir, { recursive: true, force: true });
  }
});

test("model picker verification distinguishes click failure, unconfirmed open, empty menu, and stale selectors", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const verifyMenu = async (mode: "click-failed" | "unconfirmed" | "empty" | "unmatched" | "outside" | "hidden" | "success" | "success-multiple") => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-model-menu-"));
    const driver = new PlaywrightDriver() as any;
  let opened = false;
    let menuPolls = 0;
    let escapeSent = false;
    let optionClicks = 0;
    let triggerClicks = 0;
    let initialEvaluations = 0;
    const page = {
      url: () => "https://provider.example/chat", on: () => {}, goto: async () => {},
      evaluate: async <T, A = unknown>(fn: (arg: A) => unknown, arg?: A) => {
      if (initialEvaluations++ === 0) return { interactive: true, password: false, challenge: false } as T;
      if (initialEvaluations === 2) return { nodes: [], responseRegions: [] } as T;
      return { nodes: [], responseRegions: [] } as T;
      },
      locator: (selector: string) => {
        const optionSelector = selector === "text=Models" || selector === "text=Outside" || selector === "text=Hidden";
        return {
          count: async () => selector === "text=Missing" ? 0 : optionSelector ? 2 : 1,
          first: () => ({
            isVisible: async () => !optionSelector,
            isEnabled: async () => selector !== ".send",
            evaluate: async <T, A = unknown>() => {
              if (selector !== ".trigger") return false as T;
              menuPolls++;
              const isOpen = opened && mode !== "unconfirmed" && mode !== "empty";
              const panels = isOpen && menuPolls >= 3 ? [{
                token: "portal-menu", tag: "div", role: "listbox", visible: true, expanded: null,
                controlsPresent: false, controlsResolves: false, labelledByPresent: true, labelledByMatchesTrigger: true,
                relationship: "panel", ariaLinked: true, componentOwned: false,
                optionTokens: ["option-0", "option-1"], visibleOptionCount: 2, matOptionCount: 0, visibleMatOptionCount: 0,
              }] : [];
              return {
                trigger: { token: "trigger", tag: "button", role: "button", visible: true, expanded: opened && mode !== "unconfirmed" ? "true" : "false",
                  controlsPresent: false, controlsResolves: false, labelledByPresent: false, labelledByMatchesTrigger: false,
                  relationship: "trigger", ariaLinked: false, componentOwned: true, optionTokens: [], visibleOptionCount: 0, matOptionCount: 0, visibleMatOptionCount: 0 },
                parents: [], panels, truncated: false,
              } as T;
            },
              click: async () => {
                if (selector === ".trigger") {
                  triggerClicks++;
                  if (mode === "click-failed" && triggerClicks === 1) throw new Error("mock click failed");
                  opened = true;
                } else if (optionSelector) optionClicks++;
              },
            press: async (key: string) => { if (key === "Escape") { escapeSent = true; opened = false; } },
          }),
          nth: (index: number) => ({
            isVisible: async () => !optionSelector || (mode !== "hidden" && (index === 0 || mode === "success-multiple")),
            isEnabled: async () => true,
            evaluate: async <T, A = unknown>() => (mode === "outside" ? false : mode !== "hidden" && (index === 0 || mode === "success-multiple")) as T,
          }),
        };
      },
    };
    driver.loadPlaywright = async () => ({});
    driver.prepareProfileMaintenance = async () => {};
    driver.restoreSession = async () => {};
    driver.openContext = async () => ({ pages: () => [page], newPage: async () => page, close: async () => {} });
    const optionSelector = mode === "unmatched" || mode === "empty" || mode === "unconfirmed" ? "text=Missing"
      : mode === "outside" ? "text=Outside" : mode === "hidden" ? "text=Hidden" : "text=Models";
    try {
      const results = await driver.verifySelectors({ id: "ai_studio_web", enabled: true, profileDir, loginUrl: "https://provider.example/chat" } as any, {
        promptInput: [".prompt"], sendButton: [".send"], modelPickerTrigger: [".trigger"], modelOptionList: [optionSelector],
      });
      return { result: results.find((item: { slot: string }) => item.slot === "modelOptionList"), escapeSent, optionClicks, menuPolls };
    } finally { fs.rmSync(profileDir, { recursive: true, force: true }); }
  };
  const clickedFailure = await verifyMenu("click-failed");
  assert.equal(clickedFailure.result?.menuEvidence?.outcome, "click_failed", JSON.stringify(clickedFailure.result));
  assert.equal(clickedFailure.escapeSent, false);
  const unconfirmed = await verifyMenu("unconfirmed");
  assert.equal(unconfirmed.result?.menuEvidence?.outcome, "open_unconfirmed");
  assert.equal(unconfirmed.escapeSent, false, "Escape is not sent when the portal was not evidenced open");
  const empty = await verifyMenu("empty");
  assert.equal(empty.result?.menuEvidence?.outcome, "open_without_options");
  assert.ok(empty.menuPolls >= 20, "waits through the complete option-render timeout");
  const unmatched = await verifyMenu("unmatched");
  assert.equal(unmatched.result?.menuEvidence?.outcome, "options_unmatched");
  assert.equal(unmatched.result?.passed, false);
  const outside = await verifyMenu("outside");
  assert.equal(outside.result?.menuEvidence?.selectorMatchedCount, 0, "visible match outside the related portal is excluded");
  assert.equal(outside.result?.passed, false);
  const hidden = await verifyMenu("hidden");
  assert.equal(hidden.result?.menuEvidence?.selectorMatchedCount, 0, "hidden match is excluded");
  assert.equal(hidden.result?.passed, false);
  const success = await verifyMenu("success");
  assert.equal(success.result?.passed, true);
  assert.ok(success.menuPolls >= 3, "verification waits for the delayed related options before deciding");
  assert.equal(success.result?.menuEvidence?.visibleRelevantOptionCount, 2);
  assert.equal(success.result?.menuEvidence?.selectorMatchedCount, 1);
  const successMultiple = await verifyMenu("success-multiple");
  assert.equal(successMultiple.result?.passed, true);
  assert.equal(successMultiple.result?.menuEvidence?.visibleRelevantOptionCount, 2);
  assert.equal(successMultiple.result?.menuEvidence?.selectorMatchedCount, 2);
  for (const outcome of [empty, unmatched, outside, hidden, success, successMultiple]) {
    assert.equal(outcome.escapeSent, true);
    assert.equal(outcome.optionClicks, 0, "the verifier never clicks an option");
  }
});

test("model picker counts only real visible options in all trigger-related menus", async () => {
  const { PlaywrightDriver, collectVisibleModelMenuOptions } = await import("../src/server/browserDriver");
  type Node = { attrs: Record<string, string>; children: Node[]; visible: boolean; parent?: Node };
  const node = (attrs: Record<string, string> = {}, children: Node[] = [], visible = true): Node => {
    const result: Node = { attrs, children, visible };
    children.forEach((child) => { child.parent = result; });
    return result;
  };
  const fixtureMenuEvidence = (triggerId: string, menus: Node[], controls: string | null = null) => {
    const all = menus.flatMap((menu) => [menu, ...menu.children]);
    const element = (item: Node) => ({
      __node: item,
      getAttribute: (key: string) => item.attrs[key] ?? null,
      querySelectorAll: (selector: string) => {
        const parts = selector.split(", ");
        return item.children.filter((candidate) => parts.some((part) => part === '[role="option"]'
          ? candidate.attrs.role === "option" : part === '[role="menuitem"]' ? candidate.attrs.role === "menuitem"
            : part === "mat-option" ? candidate.attrs.tag === "mat-option" : candidate.attrs["data-value"] !== undefined)).map((candidate) => Object.assign(element(candidate), { __node: candidate }));
      },
    }) as unknown as Element;
    const byId = new Map(all.filter((item) => item.attrs.id).map((item) => [item.attrs.id, element(item)]));
    const collection = all.filter((item) => ["menu", "listbox"].includes(item.attrs.role ?? "")).map(element);
    return collectVisibleModelMenuOptions({
      controls, triggerId, expanded: "false",
      doc: { getElementById: (id) => byId.get(id) ?? null, querySelectorAll: () => collection } as any,
    isVisible: (item) => (item as any).__node?.visible ?? true,
    });
  };
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-model-trigger-"));
  const driver = new PlaywrightDriver() as any;
  let clickedLocator = "";
  let escapeSent = false;
  let pickerOpen = false;
  const triggerLocator = { count: async () => 1, first: () => ({
    isVisible: async () => true, isEnabled: async () => true,
    click: async () => { clickedLocator = ":has-text('Choose a model')"; pickerOpen = true; },
    press: async (key: string) => { escapeSent = key === "Escape"; pickerOpen = false; },
    evaluate: async <T>() => ({
      trigger: { token: "trigger", tag: "button", role: "button", visible: true, expanded: pickerOpen ? "true" : "false", controlsPresent: false, controlsResolves: false, labelledByPresent: false, labelledByMatchesTrigger: false, relationship: "trigger", ariaLinked: false, componentOwned: true, optionTokens: [], visibleOptionCount: 0, matOptionCount: 0, visibleMatOptionCount: 0 },
      parents: [], panels: [], truncated: false,
    }) as T,
  }) };
  const page = {
    url: () => "https://provider.example/chat", on: () => {}, goto: async () => {},
    evaluate: async <T>() => ({ interactive: true, password: false, challenge: false, nodes: [], responseRegions: [] }) as T,
    locator: (selector: string) => { assert.equal(selector, ":has-text('Choose a model')"); return triggerLocator; },
  };
  driver.loadPlaywright = async () => ({});
  driver.prepareProfileMaintenance = async () => {};
  driver.restoreSession = async () => {};
  driver.openContext = async () => ({ pages: () => [page], newPage: async () => page, close: async () => {} });
  try {
    const output = await driver.verifySelectors({ id: "z_ai_web", enabled: true, profileDir, loginUrl: "https://provider.example/chat" } as any, {
      promptInput: [], sendButton: [], modelPickerTrigger: [":has-text('Choose a model')"], modelOptionList: [],
    });
    assert.equal(output.find((result: { slot: string }) => result.slot === "modelPickerTrigger")?.passed, true);
    assert.equal(clickedLocator, ":has-text('Choose a model')");
    assert.equal(escapeSent, true);
  } finally { fs.rmSync(profileDir, { recursive: true, force: true }); }
  const option = node({ role: "option", "data-value": "real" });
  const titleNode = node({ role: "heading" });
  const hiddenOption = node({ role: "option", "data-value": "hidden" }, [], false);
  const relatedWithoutId = node({ role: "listbox", "aria-labelledby": "trigger" }, [option, titleNode, hiddenOption]);
  const unrelatedMenu = node({ role: "menu", "aria-labelledby": "other" }, [node({ role: "option", "data-value": "unrelated" })]);
  const evidence = fixtureMenuEvidence("trigger", [relatedWithoutId, unrelatedMenu]);
  assert.equal(evidence.open, true);
  assert.equal(evidence.options.length, 1);
  assert.equal((evidence.options[0] as any).__node, option);
  const second = node({ role: "menu", "aria-labelledby": "trigger" }, [node({ role: "menuitem", "data-value": "second" })]);
  const multi = fixtureMenuEvidence("trigger", [relatedWithoutId, second, unrelatedMenu]);
  assert.equal(multi.options.length, 2);
});

test("AI Studio opens Playground from Apps, waits for Run and returns only a fresh model turn", async (t) => {
  const { chromium } = await import("playwright");
  const { AiStudioWebAdapter } = await import("../src/server/providers/aiStudioWeb");
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const pages: string[] = [];
  await page.route("**/*", async (route) => {
    const path = new URL(route.request().url()).pathname;
    pages.push(path);
    const body = path === "/apps" ? `<textarea></textarea><button class="build-button">Send</button>` : `
      <ms-chat-turn data-turn-role="Model"><ms-text-chunk>stale</ms-text-chunk></ms-chat-turn>
      <textarea class="cdk-textarea-autosize textarea"></textarea>
      <button class="ctrl-enter-submits ms-button-primary" disabled>Run</button>
      <script>
        const send = document.querySelector('button');
        const input = document.querySelector('textarea');
        input.oninput = () => setTimeout(() => { send.disabled = false }, 150);
        send.onclick = () => {
          send.disabled = true;
          document.body.insertAdjacentHTML('beforeend', '<ms-chat-turn class="user-turn"><div class="markdown-wrapper">echo</div></ms-chat-turn><ms-chat-turn class="agent-turn"><div class="markdown-wrapper">partial</div></ms-chat-turn>');
          setTimeout(() => {document.querySelector('.agent-turn .markdown-wrapper').textContent = 'fresh';}, 600);
        };
      </script>`;
    await route.fulfill({ contentType: "text/html", body });
  });
  await page.goto("https://aistudio.google.com/apps");
  const adapter = new AiStudioWebAdapter();
  let sends = 0;
  const result = await adapter.inferOnPlaywrightPage(
    page as unknown as Parameters<typeof adapter.inferOnPlaywrightPage>[0],
    { selectorProfile: createDefaultSelectorProfile("ai_studio_web") } as never,
    "", [{ role: "user", content: "test" }], () => { sends++; },
  );
  assert.deepEqual(pages, ["/apps", "/prompts/new_chat"]);
  assert.equal(await page.locator("textarea").inputValue(), "test");
  assert.equal(sends, 1);
  assert.equal(result.content, "fresh");
  assert.equal(result.submissionConfirmed, true);

  // An error card also looks like an agent turn. Do not report it as an answer.
  await page.route("**/GenerateContent", (route) => route.fulfill({ status: 403, body: "permission denied" }));
  await page.evaluate(() => {
    document.querySelector("button")!.onclick = async () => {
      await fetch("/GenerateContent", { method: "POST" });
      document.body.insertAdjacentHTML("beforeend", '<ms-chat-turn class="agent-turn"><div class="markdown-wrapper">Rejected</div></ms-chat-turn>');
    };
  });
  await assert.rejects(adapter.inferOnPlaywrightPage(
    page as unknown as Parameters<typeof adapter.inferOnPlaywrightPage>[0],
    { selectorProfile: createDefaultSelectorProfile("ai_studio_web") } as never,
    "", [{ role: "user", content: "second test" }], () => { sends++; },
  ), /AI Studio rejected generation \(HTTP 403\)/);
  assert.equal(sends, 2);
});

test("real Playwright verifies options in related portal menus and closes with Escape", async () => {
  const { chromium } = await import("playwright");
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const browser = await chromium.launch({
    headless: process.env.WMADAPTER_TEST_HEADED !== "true",
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-real-menu-"));
  const page = await browser.newPage();
  const driver = new PlaywrightDriver() as any;
  driver.loadPlaywright = async () => ({ });
  driver.prepareProfileMaintenance = async () => {};
  driver.restoreSession = async () => {};
  driver.openContext = async () => ({ pages: () => [page], newPage: async () => page, close: async () => {} });
  const localPage = `data:text/html,${encodeURIComponent(`<button id="trigger">Models</button><textarea class="prompt"></textarea><button class="send">Send</button>
    <div role="listbox" id="baseline-menu"><mat-option>Unrelated baseline model</mat-option></div>
    <script>window.ambiguousMode = location.hash === '#ambiguous'; document.querySelector('#trigger').addEventListener('click', () => {
      if (document.querySelector('#portal')) return;
      const portal = document.createElement('div'); portal.id = 'portal';
      portal.innerHTML = '<div class="outer"><div class="inner"><mat-option tabindex="-1">Model Alpha</mat-option><mat-option tabindex="-1">Model Beta</mat-option><mat-option hidden>Hidden model</mat-option></div></div>';
      portal.querySelectorAll('mat-option').forEach(option => option.addEventListener('click', () => window.modelSelections++));
      document.body.append(portal);
      if (window.ambiguousMode) { const other = document.createElement('div'); other.className = 'unrelated'; other.innerHTML = '<section><mat-option tabindex="-1">Unrelated Alpha</mat-option></section>'; document.body.append(other); }
    }); window.modelSelections = 0; document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelectorAll('#portal, .unrelated').forEach(el => el.remove()); });</script>`)}`;
  await page.goto(localPage);
  const run = async (optionSelector: string, ambiguous = false) => {
    await page.locator("#portal").evaluateAll((nodes) => nodes.forEach((node) => node.remove()));
    await page.locator(".unrelated").evaluateAll((nodes) => nodes.forEach((node) => node.remove()));
    const output = await driver.verifySelectors({ id: "ai_studio_web", enabled: true, profileDir, loginUrl: ambiguous ? localPage.replace(encodeURIComponent("location.hash === '#ambiguous'"), 'true') : localPage } as any, {
      promptInput: [], sendButton: [], modelPickerTrigger: ["text=Models"], modelOptionList: [optionSelector],
    });
    return output.find((item: { slot: string }) => item.slot === "modelOptionList");
  };
  try {
    const pass = await run("mat-option");
    assert.equal(pass?.passed, true, JSON.stringify(pass));
    assert.equal(pass?.menuEvidence?.visibleRelevantOptionCount, 2);
    assert.equal(pass?.menuEvidence?.selectorMatchedCount, 2);
    assert.equal(pass?.menuEvidence?.escapePressed, true);
    assert.equal(pass?.menuEvidence?.diagnostic?.panelRelationship, "unique-fresh-portal");
    assert.equal(pass?.menuEvidence?.diagnostic?.relatedVisibleMatOptionCount, 2);
    assert.equal(pass?.menuEvidence?.diagnostic?.relatedMatOptionCount, 3);
    assert.equal(await page.locator("#baseline-menu mat-option").isVisible(), true);
    assert.equal(pass?.menuEvidence?.diagnostic?.escapeClosed, true);
    assert.equal(JSON.stringify(pass).includes("Model Alpha"), false, "evidence has no option text");
    assert.equal(JSON.stringify(pass).includes("trigger"), true);
    assert.equal(await page.locator("#portal").count(), 0, "Escape closes the portal");
    assert.equal(await page.evaluate(() => (window as any).modelSelections), 0);
    const unmatched = await run("text=Available models");
    assert.equal(unmatched?.passed, false, JSON.stringify(unmatched));
    assert.equal(unmatched?.menuEvidence?.outcome, "options_unmatched");
    assert.equal(unmatched?.menuEvidence?.visibleRelevantOptionCount, 2);
    assert.equal(unmatched?.menuEvidence?.selectorMatchedCount, 0);
    assert.equal(unmatched?.menuEvidence?.escapePressed, true);
    assert.equal(await page.locator("#portal").count(), 0);
    assert.equal(await page.evaluate(() => (window as any).modelSelections), 0);
    const ambiguous = await run("mat-option", true);
    assert.equal(ambiguous?.passed, false, JSON.stringify(ambiguous));
    assert.equal(ambiguous?.menuEvidence?.outcome, "ambiguous");
    assert.equal(ambiguous?.menuEvidence?.diagnostic?.panelRelationship, "ambiguous");
    assert.equal(ambiguous?.menuEvidence?.diagnostic?.escapeClosed, true);
    assert.equal(await page.evaluate(() => (window as any).modelSelections), 0);
  } finally {
    await browser.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Pure planning logic                                                        */
/* -------------------------------------------------------------------------- */

test("typing plan keeps every character and inserts human pauses", () => {
  const text = "Write a function that adds two numbers.\nThen explain it briefly.";
  const segments = planTyping(text, { speed: 0, random: createSeededRandom(7) });
  const typed = segments
    .filter((s) => s.kind === "char")
    .map((s) => (s.kind === "char" ? s.value : ""))
    .join("");
  assert.equal(typed, text, "typing must never drop or reorder prompt characters");
  assert.ok(
    segments.some((s) => s.kind === "pause"),
    "expect think-pauses",
  );
  const last = segments[segments.length - 1];
  assert.equal(last.kind, "pause", "humans pause before pressing Enter");
  const shifted = segments.filter((s) => s.kind === "char" && /[A-Z]/.test(s.kind === "char" ? s.value : ""));
  assert.ok(shifted.length > 0);
  for (const segment of shifted) assert.ok((segment.delayMs ?? 0) >= 0);
});

test("typing plan is deterministic under a fixed seed and speed 0 has no delays", () => {
  const a = planTyping("hello world", { speed: 0, random: createSeededRandom(3) });
  const b = planTyping("hello world", { speed: 0, random: createSeededRandom(3) });
  assert.deepEqual(a, b);
  assert.ok(a.every((s) => s.delayMs === 0));
});

test("mouse path is curved rather than a straight interpolation", () => {
  const rng = createSeededRandom(11);
  const path = planMousePath({ x: 10, y: 600 }, { x: 600, y: 520 }, rng);
  assert.ok(path.length > 10, "expect many intermediate pointer events");
  const start = path[0];
  const end = path[path.length - 1];
  assert.deepEqual(end, { x: 600, y: 520 });
  const line = (p: { x: number; y: number }) =>
    ((end.x - start.x) * (p.y - start.y) - (end.y - start.y) * (p.x - start.x)) /
    Math.hypot(end.x - start.x, end.y - start.y);
  const maxDeviation = Math.max(...path.map((p) => Math.abs(line(p))));
  assert.ok(maxDeviation > 2, `path should bend off the straight line (max deviation ${maxDeviation})`);
});

test("humanClick moves along a path, hovers, then clicks with a hold delay", async () => {
  const events: string[] = [];
  const page: HumanPointerPage = {
    mouse: {
      move: async (x, y) => {
        events.push(`move:${x},${y}`);
      },
      click: async (x, y, opts) => {
        events.push(`click:${x},${y},delay=${opts?.delay ?? 0}`);
      },
    },
    keyboard: { type: async () => {}, press: async () => {} },
  };
  await humanClick(
    page,
    { x: 100, y: 200, width: 40, height: 20 },
    { speed: 0, random: createSeededRandom(5) },
  );
  assert.ok(events.filter((e) => e.startsWith("move:")).length >= 10);
  const click = events[events.length - 1];
  assert.match(click, /^click:\d+,\d+,delay=0$/);
});

test("stealth script is syntactically valid, self-contained, and hides automation markers", async () => {
  const fingerprint = buildBrowserFingerprint(createSeededRandom(42));
  const script = buildStealthInitScript(fingerprint);
  assert.ok(!/\b__name\b/.test(script), "injected script must not reference Node-only helpers");
  assert.ok(!/require\(|import\s/.test(script));
  // Compile-only: executing it needs a real DOM (Node < 21 has no `navigator`).
  assert.doesNotThrow(() => {
    new Function(`return ${script}`);
  }, "IIFE body must compile in a plain JS context");
  assert.match(script, /webdriver/);
  assert.match(script, /hardwareConcurrency/);
});

test("browser fingerprint is internally consistent and desktop-like", () => {
  for (let seed = 1; seed <= 25; seed += 1) {
    const fp = buildBrowserFingerprint(createSeededRandom(seed));
    assert.match(fp.userAgent, /^Mozilla\/5\.0 \(X11; Linux x86_64\).*Chrome\/\d+\.0\.0\.0 Safari\/537\.36$/);
    assert.ok(fp.screen.width >= fp.viewport.width, "screen must be at least as large as the viewport");
    assert.ok(fp.screen.height >= fp.viewport.height);
    assert.equal(fp.deviceScaleFactor, 1);
    assert.equal(fp.locale, "en-US");
    assert.ok(fp.languages.includes("en-US"));
  }
});

/* -------------------------------------------------------------------------- */
/* Streaming response tap                                                     */
/* -------------------------------------------------------------------------- */

function fakePageWithResponse(body: string, url = "https://chat.deepseek.com/api/v0/chat/completion"): PlaywrightLikePage {
  let listener: ((res: unknown) => void) | null = null;
  const fakeResponse = {
    url: () => url,
    status: () => 200,
    text: async () => body,
  };
  const page = {
    url: () => "https://chat.deepseek.com/",
    evaluate: async () => {
      throw new Error("not implemented");
    },
    locator: () => {
      throw new Error("not implemented");
    },
    on: (_event: string, cb: (arg: unknown) => void) => {
      listener = cb;
    },
  } as unknown as PlaywrightLikePage;
  setImmediate(() => listener?.(fakeResponse));
  return page;
}

test("browser taps keep only DeepSeek response fragments and Qwen's final answer phase", async () => {
  const ds = attachResponseInterceptor(fakePageWithResponse([
    'data: {"v":{"response":{"fragments":[{"type":"THINK","content":"not an answer"},{"type":"RESPONSE","content":"OK"}]}}}',
    'data: {"p":"response/status","o":"SET","v":"FINISHED"}',
  ].join("\n")), "deepseek_web");
  assert.equal(await ds.waitForText(1000), "OK");
  ds.detach();
  const qwen = attachResponseInterceptor(fakePageWithResponse([
    'data: {"choices":[{"delta":{"phase":"thinking_summary","status":"finished","content":"ignore"}}]}',
    'data: {"choices":[{"delta":{"phase":"answer","status":"typing","content":"OK"}}]}',
    'data: {"choices":[{"delta":{"phase":"answer","status":"finished","content":""}}]}',
  ].join("\n"), "https://chat.qwen.ai/api/v2/chat/completions"), "qwen_web");
  assert.equal(await qwen.waitForText(1000), "OK");
  qwen.detach();
});

test("chat setup responses cannot complete a browser generation", async () => {
  for (const [provider, path] of [["deepseek_web", "/api/v0/chat_session/create"], ["qwen_web", "/api/v2/chats/new"]] as const) {
    const tap = attachResponseInterceptor(fakePageWithResponse('{"text":"setup"}', `https://example.test${path}`), provider);
    assert.equal(await tap.waitForText(50), null);
    tap.detach();
  }
});

test("response tap accepts fully-terminated SSE streams", async () => {
  const sse = [
    'data: {"v":"Hello"}',
    "",
    'data: {"v":" world"}',
    "",
    'data: {"type":"close"}',
    "",
    "data: [DONE]",
    "",
  ].join("\n");
  const tap = attachResponseInterceptor(fakePageWithResponse(sse), "deepseek_web");
  const text = await tap.waitForText(1_000);
  tap.detach();
  assert.equal(text, "Hello world");
});

test("response tap ignores truncated SSE bodies that never finished", async () => {
  const truncated = 'data: {"v":"partial answer only"}';
  const tap = attachResponseInterceptor(fakePageWithResponse(truncated), "deepseek_web");
  const text = await tap.waitForText(300);
  tap.detach();
  assert.equal(text, null, "a stream without a close/DONE frame must not be returned as a final answer");
});

/* -------------------------------------------------------------------------- */
/* Real browser: humanized turn against a local DeepSeek-like console         */
/* -------------------------------------------------------------------------- */

const CHROME = process.env.WMADAPTER_BROWSER_EXECUTABLE?.trim() || "/usr/bin/google-chrome";
const hasChrome = fs.existsSync(CHROME);

const MOCK_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Mock console</title></head>
<body><textarea id="chat-input" placeholder="Message DeepSeek"></textarea>
<button id="send" aria-label="Send" class="disabled">Send</button><div id="messages"></div>
<script type="text/javascript">
window.__probe = { keydowns: 0, keydownTrusted: false, mouseMoves: 0, mouseTrusted: false, answer: "", tokenRestored: Boolean(localStorage.getItem('userToken')) };
const ta = document.getElementById('chat-input'); const send = document.getElementById('send');
document.addEventListener('mousemove', (e) => { window.__probe.mouseMoves++; window.__probe.mouseTrusted = window.__probe.mouseTrusted || e.isTrusted; });
ta.addEventListener('keydown', (e) => { window.__probe.keydowns++; window.__probe.keydownTrusted = window.__probe.keydownTrusted || e.isTrusted;
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
async function submit(){
  const res = await fetch('/api/v0/chat/completion', { method: 'POST', body: JSON.stringify({ prompt: ta.value }) });
  const body = await res.text(); let answer = '';
  for (const line of body.split('\\n')) { if (!line.startsWith('data: ')) continue; const p = line.slice(6); if (p === '[DONE]') continue; answer += JSON.parse(p).v; }
  const div = document.createElement('div'); div.className = 'ds-markdown'; div.textContent = answer;
  document.getElementById('messages').appendChild(div); window.__probe.answer = answer;
  await fetch('/api/v0/__probe', { method: 'POST', body: JSON.stringify(window.__probe) });
}
</script></body></html>`;

test(
  "real browser: token restore, trusted typing, humanized submit, rendered answer",
  { skip: !hasChrome },
  async () => {
    const callbacks: Array<Record<string, unknown>> = [];
    let pageLoads = 0;
    let responseMode: "success" | "uncertain" | "empty" | "late-prior" = "success";
    let submissions = 0;
    let releaseLatePrior: (() => void) | null = null;
    const server = http.createServer((req, res) => {
      if (req.url === "/api/v0/__probe" && req.method === "POST") {
        let raw = "";
        req.on("data", (chunk) => (raw += chunk));
        req.on("end", () => {
          callbacks.push(JSON.parse(raw) as Record<string, unknown>);
          res.writeHead(204);
          res.end();
        });
        return;
      }
      if (req.url === "/api/v0/chat/completion") {
        submissions += 1;
        if (responseMode === "late-prior") {
          releaseLatePrior = () => {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end('data: {"v":"STALE"}\n\ndata: [DONE]\n\n');
          };
          return;
        }
        if (responseMode === "uncertain") {
          releaseLatePrior?.();
          releaseLatePrior = null;
          return;
        }
        if (responseMode === "empty") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('data: {"v":"OK"}\n\ndata: [DONE]\n\n');
        return;
      }
      if (req.url === "/" || req.url === "") pageLoads += 1;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(MOCK_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-humanized-"));
    const previousEnv = {
      data: process.env.WMADAPTER_DATA_DIR,
      profiles: process.env.WMADAPTER_PROFILES_DIR,
      exe: process.env.WMADAPTER_BROWSER_EXECUTABLE,
      speed: process.env.WMADAPTER_HUMANIZE_SPEED,
      timeout: process.env.WMADAPTER_PROVIDER_TIMEOUT_MS,
    };
    process.env.WMADAPTER_DATA_DIR = path.join(tmpRoot, "data");
    process.env.WMADAPTER_PROFILES_DIR = path.join(tmpRoot, "profiles");
    process.env.WMADAPTER_BROWSER_EXECUTABLE = CHROME;
    process.env.WMADAPTER_HUMANIZE_SPEED = "0.02";

    try {
      const { encryptSecret } = await import("../src/server/crypto");
      const { createDefaultSelectorProfile } = await import("../src/server/store");
      const { PlaywrightDriver } = await import("../src/server/browserDriver");
      const provider = {
        id: "deepseek_web" as const,
        name: "DeepSeek Web",
        enabled: true,
        loginUrl: `${origin}/`,
        models: ["deepseek-chat"],
        profileDir: path.join(tmpRoot, "profile"),
        proxy: { enabled: false, url: "", username: "", encryptedPassword: "" },
        encryptedStorageState: encryptSecret(
          JSON.stringify({
            cookies: [],
            origins: [{ origin, localStorage: [{ name: "userToken", value: "mock-" + "t".repeat(56) }] }],
          }),
        ),
        antiBot: {
          minJitterMs: 0,
          maxJitterMs: 0,
          maxConsecutiveTurns: 12,
          turnCooldownSeconds: 0,
        },
        selectorProfile: createDefaultSelectorProfile("deepseek_web"),
        requestsToday: 0,
        avgLatencyMs: 0,
        successRatePct: 100,
      };

      const driver = new PlaywrightDriver();
      try {
        const health = await driver.checkHealth(provider as never);
      assert.equal(health.ok, true, `health should settle on the chat shell (got: ${health.detail})`);

      const reply = await driver.infer(
        provider as never,
        "deepseek-chat",
        [{ role: "user", content: "Reply with OK" }],
        null,
        true,
        false,
        { conversationId: "fixture-a" },
      );
      assert.equal(reply.content, "OK");
      const second = await driver.infer(
        provider as never,
        "deepseek-chat",
        [{ role: "user", content: "Second turn" }],
        null,
        true,
        false,
        { conversationId: "fixture-a" },
      );
      assert.equal(second.content, "OK");
      // One load for checkHealth, one for the first turn; the second turn must
      // reuse the warm page instead of opening a new Chromium/chat.
      assert.equal(pageLoads, 2, `expected warm session reuse, saw ${pageLoads} page loads`);

      const run = (conversationId: string) => driver.infer(
        provider as never, "deepseek-chat", [{ role: "user", content: "Fixture turn" }],
        null, true, false, { conversationId },
      );
      await Promise.all([run("fixture-a"), run("fixture-b")]);
      const { sessions } = driver as unknown as {
        sessions: Map<string, { conversationPages: Map<string, { close(): Promise<void>; isClosed(): boolean }> }>;
      };
      const pages = sessions.get(provider.profileDir)!.conversationPages;
      const a = pages.get("fixture-a")!;
      const b = pages.get("fixture-b")!;
      assert.notEqual(a, b);
      assert.equal(pageLoads, 3);
      const busy = { statusCode: 409, message: /active conversations/i };
      for (const maintain of [
        () => driver.checkHealth(provider as never),
        () => driver.discoverModels(provider as never),
        () => driver.extractInteractiveSnapshot(provider as never),
        () => driver.verifySelectors(provider as never, provider.selectorProfile.selectors),
        () => driver.openInteractiveStream(provider as never, () => {}),
      ]) {
        await assert.rejects(maintain, busy);
      }

      // Preserve the old #22 branch's cross-profile isolation case using local health checks.
      const qwenProvider = {
        ...provider,
        id: "qwen_web" as const,
        name: "Qwen Web",
        loginUrl: `${origin}/qwen`,
        profileDir: path.join(tmpRoot, "qwen-profile"),
        selectorProfile: createDefaultSelectorProfile("qwen_web"),
        encryptedStorageState: "",
      };
      assert.equal((await driver.checkHealth(qwenProvider as never)).ok, true);
      assert.equal(a.isClosed(), false);
      assert.equal(b.isClosed(), false);
      assert.equal(pages.get("fixture-a"), a);
      assert.equal(pages.get("fixture-b"), b);

      await a.close();
      await run("fixture-b");
      assert.equal(pages.get("fixture-b"), b);
      assert.equal(b.isClosed(), false);
      assert.equal(pageLoads, 3);

      // UI submission alone is not acceptance evidence. The server receives
      // one request but deliberately never responds; there must be no second
      // click/send attempt and inference must fail without a repair response.
      responseMode = "uncertain";
      process.env.WMADAPTER_PROVIDER_TIMEOUT_MS = "100";
      responseMode = "late-prior";
      const beforeLatePrior = submissions;
      await assert.rejects(
        driver.infer(provider as never, "deepseek-chat", [{ role: "user", content: "previous turn" }], null, true),
      );
      assert.equal(submissions - beforeLatePrior, 1);

      // The first request responds only after the next turn starts. Its
      // response/request identity must not confirm the new submission.
      responseMode = "uncertain";
      const beforeUncertain = submissions;
      await assert.rejects(
        driver.infer(provider as never, "deepseek-chat", [{ role: "user", content: "uncertain turn" }], null, true),
      );
      assert.equal(submissions - beforeUncertain, 1, "uncertain acceptance must not trigger another send");

      // A fresh successful provider response can confirm an empty answer; the
      // web recovery layer may then apply its one bounded post-tool repair.
      responseMode = "empty";
      const empty = await driver.infer(provider as never, "deepseek-chat", [{ role: "user", content: "empty turn" }], null, true);
      assert.equal(empty.content, "");
      assert.equal(empty.submissionConfirmed, true);

      // What the page observed: real key events (not fill()), a curved pointer
      // trail, and the stored userToken restored on the provider origin.
      const deadline = Date.now() + 5_000;
      while (callbacks.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const probe = callbacks[0] ?? {};
      assert.ok(
        Number(probe.keydowns) >= "Reply with OK".length,
        `expected real keystrokes, got ${probe.keydowns}`,
      );
      assert.equal(probe.keydownTrusted, true, "keystrokes must be trusted browser key events");
      assert.ok(Number(probe.mouseMoves) > 10, `expected a pointer trail, got ${probe.mouseMoves} moves`);
      assert.equal(probe.mouseTrusted, true, "pointer events must be trusted");
      assert.equal(probe.tokenRestored, true, "saved userToken must be restored before the app boots");
      } finally {
        await driver.shutdown();
      }
    } finally {
      for (const [key, value] of Object.entries({
        WMADAPTER_DATA_DIR: previousEnv.data,
        WMADAPTER_PROFILES_DIR: previousEnv.profiles,
        WMADAPTER_BROWSER_EXECUTABLE: previousEnv.exe,
        WMADAPTER_HUMANIZE_SPEED: previousEnv.speed,
        WMADAPTER_PROVIDER_TIMEOUT_MS: previousEnv.timeout,
      })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  },
);
/* -------------------------------------------------------------------------- */
/* In-page widgets used by the driver                                         */
/* -------------------------------------------------------------------------- */

import { PageQuery } from "../src/server/browser/pageQuery";

test("pageQuery performs only helper-free DOM work from a Node callback", async () => {
  // The exact shape used inside the driver's in-page functions: closures over a
  // Node-side argument, no local function declarations that esbuild can rewrite.
  const query = new PageQuery(
    (needle: string) =>
      Array.from(document.querySelectorAll('textarea, [contenteditable="true"]'))
        // `innerText` is "" on detached nodes in some engines; prefer value.
        .map(
          (el) => (el as HTMLTextAreaElement).value || (el as HTMLElement).innerText || el.textContent || "",
        )
        .filter((text) => text.includes(needle)).length,
  );
  assert.ok(!/\b__name\b/.test(query.source), "page function source must not reference __name");
  const fakeDocument = {
    querySelectorAll: (sel: string) =>
      sel.includes("textarea")
        ? ([
            { innerText: "", value: "hello world", textContent: "hello world" },
            { value: "other", textContent: "other" },
          ] as unknown[])
        : [],
  };
  const count = await query.run(fakeDocument, "hello");
  assert.equal(count, 1);
});

/* -------------------------------------------------------------------------- */
/* DeepSeek session token envelope                                            */
/* -------------------------------------------------------------------------- */

test("DeepSeek token normalizer always emits the exact browser envelope", async () => {
  const { normalizeDeepSeekUserToken, InvalidDeepSeekTokenError } =
    await import("../src/server/deepseekToken");
  const bare = "synthetic-deepseek-user-token-for-tests-0001";

  const fromBare = normalizeDeepSeekUserToken(bare);
  assert.equal(fromBare.value, bare);
  assert.deepEqual(JSON.parse(fromBare.storageValue), { value: bare, __version: "0" });
  assert.equal(typeof JSON.parse(fromBare.storageValue).__version, "string");

  // DevTools shows the JSON form; a numeric __version makes DeepSeek log out.
  const fromJsonNumeric = normalizeDeepSeekUserToken(JSON.stringify({ value: bare, __version: 0 }));
  assert.equal(fromJsonNumeric.storageValue, fromBare.storageValue);
  const fromJsonString = normalizeDeepSeekUserToken(JSON.stringify({ value: bare, __version: "0" }));
  assert.equal(fromJsonString.storageValue, fromBare.storageValue);

  // Whitespace from copying the value is tolerated.
  assert.equal(normalizeDeepSeekUserToken(`  ${bare}\n`).value, bare);

  for (const bad of ["", "{}", '{"value":null}', '{"value":123}', "not json {"]) {
    assert.throws(() => normalizeDeepSeekUserToken(bad), InvalidDeepSeekTokenError, `should reject: ${bad}`);
  }
});

test("Enter request starting during the composer check suppresses fallback click", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver() as any;
  let entered!: () => void;
  let release!: () => void;
  const checking = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requests = 0;
  let clicks = 0;
  let onRequest!: (request: unknown) => void;
  const page = {
    on(event: string, handler: typeof onRequest) { if (event === "request") onRequest = handler; },
    locator: () => ({ count: async () => 1, first: () => ({
      isVisible: async () => true, isEnabled: async () => true,
      boundingBox: async () => ({ x: 1, y: 1, width: 20, height: 20 }),
    }) }),
    keyboard: { press: async () => {} },
    mouse: { move: async () => {}, click: async () => { clicks++; } },
  };
  driver.turnStarted = async () => false;
  driver.composerStillHasPrompt = async () => { entered(); await gate; return true; };
  const tap = attachResponseInterceptor(page as never, "deepseek_web");
  tap.markSubmission();
  const sending = driver.pressSendLikeHuman(page, "deepseek_web", page, ["button"], [], 0, { speed: 0 }, tap, "textarea", "hello");
  await checking;
  requests++;
  onRequest({ url: () => "http://localhost/api/v0/chat/completion", method: () => "POST", resourceType: () => "fetch" });
  release();
  await sending;
  tap.detach();
  assert.equal(clicks, 0);
  assert.equal(requests, 1);
});

/* -------------------------------------------------------------------------- */
/* Model discovery vs. per-profile ownership (issue #8)                       */
/* -------------------------------------------------------------------------- */

test("model discovery waits for the profile owner and reuses its active page without navigation", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver() as any;
  const profileDir = "/tmp/wmadapter-discovery-fixture";
  const cfg = {
    id: "qwen_web",
    name: "Qwen",
    profileDir,
    loginUrl: "https://example.invalid/qwen",
    encryptedStorageState: "",
    proxy: undefined,
  };
  const order: string[] = [];
  let evaluations = 0;
  let navigations = 0;
  let contextCloses = 0;
  driver.loadPlaywright = async () => ({});
  driver.fallback.discoverModels = async () => [
    { id: "qwen-chat", displayName: "Qwen Chat", capabilities: ["coding"] },
  ];
  driver.sessions.set(profileDir, {
    context: { close: async () => { contextCloses++; } },
    page: {
      goto: async () => { navigations++; throw new Error("active page must not navigate"); },
      evaluate: async () => { evaluations++; order.push("discovery"); return ["qwen3.8-max"]; },
      locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false }) }),
      isClosed: () => false,
      url: () => cfg.loginUrl,
    },
    conversationPages: new Map(),
    fingerprint: JSON.stringify([cfg.encryptedStorageState, cfg.loginUrl, cfg.proxy]),
    ready: true,
    lastUsedMs: Date.now(),
  });

  let releaseChat!: () => void;
  let startedChat!: () => void;
  const chatGate = new Promise<void>((resolve) => (releaseChat = resolve));
  const chatStarted = new Promise<void>((resolve) => (startedChat = resolve));
  const chat = driver.queueProfileOperation(profileDir, async () => {
    order.push("chat");
    startedChat();
    await chatGate;
  });
  await chatStarted;

  const discovery = driver.discoverModels(cfg);
  const followup = driver.queueProfileOperation(profileDir, async () => { order.push("followup"); });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(evaluations, 0, "discovery must wait while chat owns the profile");
  assert.deepEqual(order, ["chat"]);

  releaseChat();
  await chat;
  const result = await discovery;
  await followup;

  assert.equal(evaluations, 1);
  assert.equal(navigations, 0, "warm discovery must not navigate the active page");
  assert.equal(contextCloses, 0, "warm discovery must not close the active context");
  assert.ok(driver.sessions.has(profileDir), "warm profile remains open");
  assert.deepEqual(order, ["chat", "discovery", "followup"]);
  assert.ok(result.some((model: { id: string; source?: string }) => model.id === "qwen3.8-max" && model.source === "live"));
  assert.ok(result.some((model: { id: string; source?: string }) => model.id === "qwen-chat" && model.source === "default"));
});

test("failed discovery releases the profile queue and a retry succeeds on the warm page", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver() as any;
  const profileDir = "/tmp/wmadapter-discovery-retry-fixture";
  const cfg = {
    id: "qwen_web",
    name: "Qwen",
    profileDir,
    loginUrl: "https://example.invalid/qwen",
    encryptedStorageState: "",
    proxy: undefined,
  };
  let failEvaluation = true;
  let navigations = 0;
  let contextCloses = 0;
  driver.loadPlaywright = async () => ({});
  driver.fallback.discoverModels = async () => [
    { id: "qwen-chat", displayName: "Qwen Chat", capabilities: ["coding"] },
  ];
  driver.sessions.set(profileDir, {
    context: { close: async () => { contextCloses++; } },
    page: {
      goto: async () => { navigations++; },
      evaluate: async () => {
        if (failEvaluation) throw new Error("local evaluation fixture failed");
        return ["qwen3.8-max"];
      },
      locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false }) }),
      isClosed: () => false,
      url: () => cfg.loginUrl,
    },
    conversationPages: new Map(),
    fingerprint: JSON.stringify([cfg.encryptedStorageState, cfg.loginUrl, cfg.proxy]),
    ready: true,
    lastUsedMs: Date.now(),
  });

  await assert.rejects(
    driver.discoverModels(cfg),
    /page evaluation failed.*local evaluation fixture failed/i,
  );
  assert.equal(driver.chatTurns.has(profileDir), false, "failed discovery must release the profile queue slot");
  assert.ok(driver.sessions.has(profileDir), "warm session survives a failed discovery");

  const marker = await driver.queueProfileOperation(profileDir, async () => "ran-after-error");
  assert.equal(marker, "ran-after-error");

  failEvaluation = false;
  const retry = await driver.discoverModels(cfg);
  assert.ok(retry.some((model: { id: string; source?: string }) => model.id === "qwen3.8-max" && model.source === "live"));
  assert.equal(navigations, 0, "retry reuses the warm page without navigation");
  assert.equal(contextCloses, 0, "retry does not close the warm context");
});

test("warm-profile discovery reports login walls explicitly and releases the queue", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver() as any;
  const profileDir = "/tmp/wmadapter-discovery-login-fixture";
  const cfg = {
    id: "qwen_web",
    name: "Qwen",
    profileDir,
    loginUrl: "https://example.invalid/qwen",
    encryptedStorageState: "",
    proxy: undefined,
  };
  let evaluations = 0;
  driver.loadPlaywright = async () => ({});
  driver.sessions.set(profileDir, {
    context: { close: async () => {} },
    page: {
      evaluate: async () => { evaluations++; return []; },
      locator: () => ({ count: async () => 1, first: () => ({ isVisible: async () => true }) }),
      isClosed: () => false,
      url: () => cfg.loginUrl,
    },
    conversationPages: new Map(),
    fingerprint: JSON.stringify([cfg.encryptedStorageState, cfg.loginUrl, cfg.proxy]),
    ready: true,
    lastUsedMs: Date.now(),
  });

  await assert.rejects(driver.discoverModels(cfg), (error: Error & { challengeType?: string }) => {
    assert.match(error.message, /login required/i);
    assert.equal(error.challengeType, "login_wall");
    return true;
  });
  assert.equal(evaluations, 0, "login wall must stop discovery before page evaluation");
  assert.equal(driver.chatTurns.has(profileDir), false, "login-wall failure releases the profile queue");
  assert.equal(await driver.queueProfileOperation(profileDir, async () => "next"), "next");
});

test("cold discovery reports browser failures explicitly, releases the queue, and retries", async () => {
  const { PlaywrightDriver } = await import("../src/server/browserDriver");
  const driver = new PlaywrightDriver() as any;
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "wmadapter-discovery-cold-"));
  try {
    const cfg = {
      id: "qwen_web",
      name: "Qwen",
      profileDir,
      loginUrl: "https://example.invalid/qwen",
      encryptedStorageState: "",
      proxy: undefined,
    };
    let openAttempts = 0;
    let contextCloses = 0;
    driver.loadPlaywright = async () => ({});
    driver.restoreSession = async () => {};
    driver.fallback.discoverModels = async () => [
      { id: "qwen-chat", displayName: "Qwen Chat", capabilities: ["coding"] },
    ];
    driver.openContext = async () => {
      openAttempts++;
      if (openAttempts === 1) throw new Error("chromium launch fixture failed");
      return {
        pages: () => [{
          goto: async () => {},
          evaluate: async () => ["qwen3.8-max"],
          locator: () => ({ count: async () => 0, first: () => ({ isVisible: async () => false }) }),
        }],
        newPage: async () => { throw new Error("pages() must provide the cold page"); },
        close: async () => { contextCloses++; },
      };
    };

    await assert.rejects(driver.discoverModels(cfg), /Model discovery failed for Qwen: chromium launch fixture failed/);
    assert.equal(driver.chatTurns.has(profileDir), false, "cold failure releases the profile queue");

    const retry = await driver.discoverModels(cfg);
    assert.equal(openAttempts, 2);
    assert.equal(contextCloses, 1, "cold retry closes its one-off context");
    assert.ok(retry.some((model: { id: string; source?: string }) => model.id === "qwen3.8-max" && model.source === "live"));
    assert.ok(retry.some((model: { id: string; source?: string }) => model.id === "qwen-chat" && model.source === "default"));
  } finally {
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
});
