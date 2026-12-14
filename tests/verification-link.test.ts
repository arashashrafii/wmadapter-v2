import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  copyVerificationUrl,
  detectSystemBrowserOpener,
  isOpenableVerificationUrl,
  openVerificationLink,
  verificationLinkAnchorProps,
} from "../src/components/verificationLink";
import { ManualVerificationLink } from "../src/components/ManualVerificationLink";

const URL_OK = "https://gateway.example/challenge/one-time-token";

/* -------------------------------------------------------------------------- */
/* Host capability detection: opportunistic, never throws                     */
/* -------------------------------------------------------------------------- */

test("detects a host bridge exposing openExternalUrl", () => {
  const opener = detectSystemBrowserOpener({
    wmadapterHost: { openExternalUrl: (url: string) => url === URL_OK },
  });
  assert.equal(typeof opener, "function");
  assert.equal(opener?.(URL_OK), true);
});

test("no host capability -> null (standalone fallback stays active)", () => {
  assert.equal(detectSystemBrowserOpener(undefined), null);
  assert.equal(detectSystemBrowserOpener(null), null);
  assert.equal(detectSystemBrowserOpener({}), null);
  assert.equal(detectSystemBrowserOpener({ wmadapterHost: {} }), null);
  assert.equal(detectSystemBrowserOpener({ wmadapterHost: { openExternalUrl: "yes" } }), null);
  assert.equal(detectSystemBrowserOpener("window"), null);
  assert.equal(detectSystemBrowserOpener(42), null);
});

test("a throwing bridge getter is treated as no capability, not a crash", () => {
  const hostile = {};
  Object.defineProperty(hostile, "wmadapterHost", {
    get() {
      throw new Error("boom");
    },
  });
  assert.equal(detectSystemBrowserOpener(hostile), null);
});

/* -------------------------------------------------------------------------- */
/* URL gate + standalone anchor contract                                      */
/* -------------------------------------------------------------------------- */

test("only http(s) URLs are openable", () => {
  assert.equal(isOpenableVerificationUrl(URL_OK), true);
  assert.equal(isOpenableVerificationUrl("http://127.0.0.1:11555/challenge/t"), true);
  assert.equal(isOpenableVerificationUrl("javascript:alert(1)"), false);
  assert.equal(isOpenableVerificationUrl("data:text/html,hi"), false);
  assert.equal(isOpenableVerificationUrl("not a url"), false);
  assert.equal(isOpenableVerificationUrl(""), false);
});

test("standalone anchor opens a new tab without opener access to the dashboard", () => {
  assert.deepEqual(verificationLinkAnchorProps(URL_OK), {
    href: URL_OK,
    target: "_blank",
    rel: "noopener noreferrer",
  });
});

test("non-http(s) URLs never become a navigable anchor href", () => {
  for (const bad of ["javascript:alert(1)", "data:text/html,hi", "file:///etc/passwd", "not a url"]) {
    const props = verificationLinkAnchorProps(bad);
    assert.equal(props.href, "#", `href for ${bad} must be inert`);
    assert.equal(props.target, "_blank");
    assert.equal(props.rel, "noopener noreferrer");
  }
});

/* -------------------------------------------------------------------------- */
/* Open routing: host first, new-tab fallback, blocked signalling             */
/* -------------------------------------------------------------------------- */

test("host opener handles the click and window.open is not used", async () => {
  const opened: string[] = [];
  const route = await openVerificationLink(URL_OK, {
    host: { wmadapterHost: { openExternalUrl: (url) => opened.push(url) } },
    openWindow: () => {
      throw new Error("window.open must not be called when the host handles it");
    },
  });
  assert.equal(route, "system-browser");
  assert.deepEqual(opened, [URL_OK]);
});

test("host returning false or throwing falls back to a new tab", async () => {
  const windows: string[] = [];
  const openWindow = (url: string) => {
    windows.push(url);
    return { closed: false };
  };
  assert.equal(
    await openVerificationLink(URL_OK, {
      host: { wmadapterHost: { openExternalUrl: () => false } },
      openWindow,
    }),
    "new-tab",
  );
  assert.equal(
    await openVerificationLink(URL_OK, {
      host: {
        wmadapterHost: {
          openExternalUrl: () => {
            throw new Error("bridge down");
          },
        },
      },
      openWindow,
    }),
    "new-tab",
  );
  assert.deepEqual(windows, [URL_OK, URL_OK]);
});

test("standalone (no host) uses window.open; a blocked popup is reported", async () => {
  assert.equal(await openVerificationLink(URL_OK, { openWindow: () => ({}) }), "new-tab");
  assert.equal(await openVerificationLink(URL_OK, { openWindow: () => null }), "blocked");
  assert.equal(await openVerificationLink(URL_OK, {}), "blocked");
});

test("async host opener resolving false or rejecting falls back to a new tab", async () => {
  const windows: string[] = [];
  const openWindow = (url: string) => {
    windows.push(url);
    return { closed: false };
  };
  assert.equal(
    await openVerificationLink(URL_OK, {
      host: { wmadapterHost: { openExternalUrl: async () => false } },
      openWindow,
    }),
    "new-tab",
  );
  assert.equal(
    await openVerificationLink(URL_OK, {
      host: {
        wmadapterHost: {
          openExternalUrl: async () => {
            throw new Error("async bridge down");
          },
        },
      },
      openWindow,
    }),
    "new-tab",
  );
  assert.deepEqual(windows, [URL_OK, URL_OK]);
});

test("only http(s) schemes open, including case and padding variants", async () => {
  assert.equal(isOpenableVerificationUrl("HTTPS://gateway.example/challenge/t"), true);
  assert.equal(isOpenableVerificationUrl("  https://gateway.example/challenge/t"), true);
  for (const bad of ["ftp://example.com/x", "file:///etc/passwd", "blob:https://example.com/id", "//evil.example/x"]) {
    assert.equal(isOpenableVerificationUrl(bad), false, bad);
  }
  let calls = 0;
  const track = () => {
    calls += 1;
    return {};
  };
  assert.equal(
    await openVerificationLink("file:///etc/passwd", {
      host: { wmadapterHost: { openExternalUrl: track } },
      openWindow: track,
    }),
    "invalid-url",
  );
  assert.equal(calls, 0);
});

test("opening and copying perform no fetch (attempt/token untouched)", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("open/copy must not call any API");
  }) as typeof fetch;
  try {
    assert.equal(
      await openVerificationLink(URL_OK, {
        host: { wmadapterHost: { openExternalUrl: () => true } },
        openWindow: () => ({}),
      }),
      "system-browser",
    );
    assert.equal(
      await copyVerificationUrl(URL_OK, {
        clipboard: { writeText: async () => undefined },
      }),
      "clipboard",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0);
});

test("invalid URLs never reach the host bridge or window.open", async () => {
  let hostCalls = 0;
  let windowCalls = 0;
  const route = await openVerificationLink("javascript:alert(1)", {
    host: {
      wmadapterHost: {
        openExternalUrl: () => {
          hostCalls += 1;
        },
      },
    },
    openWindow: () => {
      windowCalls += 1;
      return {};
    },
  });
  assert.equal(route, "invalid-url");
  assert.equal(hostCalls, 0);
  assert.equal(windowCalls, 0);
});

/* -------------------------------------------------------------------------- */
/* Copy routing: clipboard API, legacy text fallback, unavailable             */
/* -------------------------------------------------------------------------- */

test("copy prefers the async Clipboard API", async () => {
  const written: string[] = [];
  const route = await copyVerificationUrl(URL_OK, {
    clipboard: {
      writeText: async (text) => {
        written.push(text);
      },
    },
    legacyCopy: () => {
      throw new Error("legacy must not run when clipboard succeeds");
    },
  });
  assert.equal(route, "clipboard");
  assert.deepEqual(written, [URL_OK]);
});

test("copy falls back to legacy textarea copy when clipboard is unavailable or rejects", async () => {
  const legacy: string[] = [];
  const legacyCopy = (text: string) => {
    legacy.push(text);
    return true;
  };
  assert.equal(await copyVerificationUrl(URL_OK, { clipboard: null, legacyCopy }), "legacy");
  assert.equal(
    await copyVerificationUrl(URL_OK, {
      clipboard: {
        writeText: async () => {
          throw new Error("denied");
        },
      },
      legacyCopy,
    }),
    "legacy",
  );
  assert.deepEqual(legacy, [URL_OK, URL_OK]);
});

test("copy reports unavailable so the UI can show selectable text", async () => {
  assert.equal(await copyVerificationUrl(URL_OK, {}), "unavailable");
  assert.equal(
    await copyVerificationUrl(URL_OK, { clipboard: null, legacyCopy: () => false }),
    "unavailable",
  );
  assert.equal(
    await copyVerificationUrl(URL_OK, {
      legacyCopy: () => {
        throw new Error("no dom");
      },
    }),
    "unavailable",
  );
});

/* -------------------------------------------------------------------------- */
/* Component markup (SSR): new-tab anchor + always-available copy affordance  */
/* -------------------------------------------------------------------------- */

test("ManualVerificationLink renders a _blank noopener anchor and a copy button", () => {
  const html = renderToStaticMarkup(
    React.createElement(ManualVerificationLink, { url: URL_OK, label: "Open verification" }),
  );
  assert.match(html, /href="https:\/\/gateway\.example\/challenge\/one-time-token"/);
  assert.match(html, /target="_blank"/);
  assert.match(html, /rel="noopener noreferrer"/);
  assert.match(html, /Open verification/);
  assert.match(html, /aria-label="Copy verification URL"/);
  assert.match(html, /Copy URL/);
});
