import React, { useEffect, useRef, useState } from "react";
import { HelpCircle } from "lucide-react";

interface HelpTipProps {
  /** Short title shown at the top of the popover. */
  title: string;
  /** One or two plain sentences; keep it actionable. */
  children: React.ReactNode;
  /** Preferred side for the popover; defaults to below the icon. */
  align?: "left" | "right";
  className?: string;
}

/**
 * Small, dependency-free contextual help.
 *
 * Every screen exposes its purpose and the meaning of its numbers through this
 * control: a question-mark icon beside the section title that opens a short
 * explanation. It closes on Escape, outside click or a second click.
 */
export const HelpTip: React.FC<HelpTipProps> = ({ title, children, align = "left", className = "" }) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onPointer = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onPointer);
    };
  }, [open]);

  return (
    <span ref={rootRef} className={`relative inline-flex ${className}`}>
      <button
        type="button"
        aria-label={`Help: ${title}`}
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex h-5 w-5 items-center justify-center rounded-full border border-slate-600/70 text-slate-400 transition hover:border-blue-400/60 hover:text-blue-300 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
      >
        <HelpCircle className="h-3.5 w-3.5" />
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={title}
          className={`absolute top-7 z-40 w-72 rounded-lg border border-slate-700 bg-[#0B101B] p-3 text-left shadow-2xl ${
            align === "right" ? "right-0" : "left-0"
          }`}
        >
          <p className="text-xs font-semibold text-slate-100">{title}</p>
          <div className="mt-1 space-y-1 text-xs leading-relaxed text-slate-300">{children}</div>
        </div>
      )}
    </span>
  );
};
