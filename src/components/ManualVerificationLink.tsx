import React, { useState } from "react";
import { Check, Copy, ExternalLink } from "lucide-react";
import {
  copyVerificationUrl,
  detectSystemBrowserOpener,
  openVerificationLink,
  verificationLinkAnchorProps,
} from "./verificationLink";

/**
 * Verification link with a copyable-URL affordance (#25).
 *
 * Click behaviour:
 * - When a desktop/embedded host injected `window.wmadapterHost.openExternalUrl`,
 *   a plain click is routed to the system browser and the default anchor
 *   navigation is prevented, so the embedded view and any in-flight
 *   verification attempt (polled by `attemptId`) stay put. If the host opener
 *   fails, this falls back to opening a new tab.
 * - Otherwise (standalone dashboard) the native anchor applies:
 *   `target="_blank" rel="noopener noreferrer"` opens a new tab and leaves
 *   the dashboard view untouched.
 *
 * Opening the link never calls verify/resolve APIs — the one-time token is
 * consumed only by completing the challenge itself. Modified clicks
 * (Ctrl/Cmd/Shift/middle) keep their native new-tab behaviour.
 *
 * The copy button is always rendered; when neither the Clipboard API nor the
 * legacy textarea copy works, the URL is shown as selectable text instead.
 */
export const ManualVerificationLink: React.FC<{
  url: string;
  label?: string;
  className?: string;
}> = ({ url, label = "Open human verification", className }) => {
  const [copied, setCopied] = useState(false);
  const [showTextFallback, setShowTextFallback] = useState(false);

  const handleOpenClick = (event: React.MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    if (typeof window === "undefined") return;
    if (!detectSystemBrowserOpener(window)) return; // native _blank path
    event.preventDefault();
    void openVerificationLink(url, {
      host: window,
      openWindow: (u) => window.open(u, "_blank", "noopener,noreferrer"),
    }).then((route) => {
      if (route === "blocked" || route === "invalid-url") setShowTextFallback(true);
    });
  };

  const handleCopyClick = async () => {
    const route = await copyVerificationUrl(url, {
      clipboard:
        typeof navigator !== "undefined" && "clipboard" in navigator ? navigator.clipboard : null,
      legacyCopy: (text) => legacyCopyToClipboard(text),
    });
    if (route === "unavailable") {
      setShowTextFallback(true);
      return;
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <a
        {...verificationLinkAnchorProps(url)}
        onClick={handleOpenClick}
        className={`inline-flex items-center gap-1 ${className ?? "underline"}`.trim()}
      >
        <ExternalLink className="h-3 w-3" aria-hidden="true" />
        {label}
      </a>
      <button
        type="button"
        onClick={() => void handleCopyClick()}
        aria-label="Copy verification URL"
        title="Copy verification URL"
        className="inline-flex items-center gap-1 rounded border border-slate-600 px-1.5 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800"
      >
        {copied ? (
          <Check className="h-3 w-3" aria-hidden="true" />
        ) : (
          <Copy className="h-3 w-3" aria-hidden="true" />
        )}
        {copied ? "Copied" : "Copy URL"}
      </button>
      {showTextFallback && (
        <input
          type="text"
          readOnly
          value={url}
          aria-label="Verification URL (copy manually)"
          onFocus={(event) => event.currentTarget.select()}
          className="w-72 max-w-full rounded border border-slate-600 bg-[#0B101B] px-2 py-1 font-mono text-[11px] text-slate-200"
        />
      )}
    </span>
  );
};

/** Legacy copy path for contexts without the async Clipboard API. */
function legacyCopyToClipboard(text: string): boolean {
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}
