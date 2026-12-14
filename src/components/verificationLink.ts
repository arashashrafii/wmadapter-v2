/**
 * Opening a human-verification link from the dashboard (#25).
 *
 * There is no desktop/embedded host bridge in this repository today (no
 * `openExternal`, injected `window.*` host object, Electron/Tauri preload, or
 * similar mechanism exists under `src/`), so this module defines the minimal
 * capability-detection contract a future host may implement, and keeps a
 * standalone fallback when it is absent:
 *
 *   - Host capability: the host injects `window.wmadapterHost` with an
 *     `openExternalUrl(url)` function that opens the URL in the system
 *     (default) browser. Detection is purely opportunistic — a missing or
 *     non-function bridge means "no host opener", never an error.
 *   - Standalone fallback: the anchor uses `target="_blank"` with
 *     `rel="noopener noreferrer"`, so the main dashboard view (and any
 *     verification attempt being polled by `attemptId`) is left untouched and
 *     a copyable URL is always offered next to the link.
 *
 * Opening the link must never consume/verify the one-time challenge token:
 * resolution happens only when the challenge page itself is completed (remote
 * browser finish or `POST /api/challenge/:token/verify`). Clicking here only
 * navigates; it performs no API call.
 */

/** The optional host bridge a desktop/embedded host may inject. */
export interface SystemBrowserHostBridge {
  openExternalUrl?: (url: string) => boolean | void | Promise<boolean | void>;
}

export type VerificationOpenRoute = "system-browser" | "new-tab" | "blocked" | "invalid-url";

export interface VerificationOpenEnv {
  /** Window-like object probed for the host bridge (usually `window`). */
  host?: unknown;
  /** Standalone fallback opener, e.g. `(u) => window.open(u, "_blank", ...)`. */
  openWindow?: (url: string) => unknown;
}

/** Only http(s) URLs may be handed to a host bridge or a new tab. */
export function isOpenableVerificationUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Return the host's system-browser opener when the injected bridge exposes a
 * callable `openExternalUrl`, otherwise `null`. Never throws: a hostile or
 * half-initialised bridge (throwing getter, non-function member, primitives)
 * is treated as "no host capability".
 */
export function detectSystemBrowserOpener(
  win: unknown,
): ((url: string) => boolean | void | Promise<boolean | void>) | null {
  try {
    if (!win || (typeof win !== "object" && typeof win !== "function")) return null;
    const bridge = (win as { wmadapterHost?: SystemBrowserHostBridge }).wmadapterHost;
    if (!bridge || typeof bridge !== "object") return null;
    const opener = bridge.openExternalUrl;
    return typeof opener === "function" ? opener.bind(bridge) : null;
  } catch {
    return null;
  }
}

/**
 * Anchor attributes for the standalone path: new tab, opener isolated.
 * Non-http(s) URLs degrade to an inert `href="#"` so a hostile or malformed
 * challenge URL can never navigate (bridge, new tab, or same-tab script)
 * from the dashboard; the copy affordance still exposes the raw text.
 */
export function verificationLinkAnchorProps(url: string): {
  href: string;
  target: "_blank";
  rel: "noopener noreferrer";
} {
  return { href: isOpenableVerificationUrl(url) ? url : "#", target: "_blank", rel: "noopener noreferrer" };
}

/**
 * Open a verification URL, preferring the host system-browser opener and
 * falling back to a new tab. A bridge that throws or explicitly returns
 * `false` is treated as "not handled" and falls back. Returns `"blocked"`
 * when neither path opened anything (callers should surface a copyable URL).
 */
export async function openVerificationLink(
  url: string,
  env: VerificationOpenEnv,
): Promise<VerificationOpenRoute> {
  if (!isOpenableVerificationUrl(url)) return "invalid-url";

  const opener = detectSystemBrowserOpener(env.host);
  if (opener) {
    try {
      const handled = await opener(url);
      if (handled !== false) return "system-browser";
    } catch {
      // Fall through to the new-tab fallback below.
    }
  }

  if (env.openWindow) {
    try {
      return env.openWindow(url) ? "new-tab" : "blocked";
    } catch {
      return "blocked";
    }
  }
  return "blocked";
}

export type CopyVerificationRoute = "clipboard" | "legacy" | "unavailable";

export interface CopyVerificationDeps {
  clipboard?: { writeText: (text: string) => Promise<void> } | null;
  /** Legacy textarea/`execCommand` copy; returns true when it copied. */
  legacyCopy?: (text: string) => boolean;
}

/**
 * Copy a verification URL: async Clipboard API first, then the legacy
 * textarea fallback, else `"unavailable"` so the caller can show the URL as
 * selectable text for manual copying.
 */
export async function copyVerificationUrl(
  url: string,
  deps: CopyVerificationDeps,
): Promise<CopyVerificationRoute> {
  if (deps.clipboard && typeof deps.clipboard.writeText === "function") {
    try {
      await deps.clipboard.writeText(url);
      return "clipboard";
    } catch {
      // Permission denied / insecure context: try the legacy path.
    }
  }
  if (deps.legacyCopy) {
    try {
      if (deps.legacyCopy(url)) return "legacy";
    } catch {
      // Fall through to unavailable.
    }
  }
  return "unavailable";
}
