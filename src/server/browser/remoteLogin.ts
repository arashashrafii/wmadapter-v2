export function isBrowserTargetClosed(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "TargetClosedError") return true;

  const firstLine = error.message.split("\n", 1)[0].trim();
  const reason = firstLine.replace(/^(?:[\w]+\.[\w.]+|Protocol error \([^)]+\)):\s*/, "");
  return /^(?:target closed|target page, context or browser has been closed|(?:browser(?: context)?|context|page) (?:(?:has been|was|is) )?closed)\b/i.test(reason);
}
